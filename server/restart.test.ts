import assert from 'node:assert/strict'
import { existsSync, symlinkSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { test } from 'node:test'
import { start, tempDb } from './test-server.ts'

type Server = Awaited<ReturnType<typeof start>>
const open = async (server: Server, title: string, members: object[]) => (await server.api('POST', '/api/rooms', { title, members })).body
const say = async (server: Server, id: string, text: string) => (await server.api('POST', `/api/rooms/${id}/say`, { operationId: crypto.randomUUID(), text })).body
const detail = async (server: Server, id: string) => (await server.api('GET', `/api/rooms/${id}`)).body
const last = async (server: Server, id: string) => (({ status, reason }) => [status, reason])((await detail(server, id)).rounds.at(-1))
async function finished(server: Server, id: string) {
  while ((await last(server, id))[0] === 'active') await new Promise((resolve) => setTimeout(resolve, 20))
}

test('进程被强制结束后重启：说过的话和主干都在，未完成的标为中断，可以重来', async (t) => {
  const db = tempDb(t)
  let server = await start(t, db)
  const a = await open(server, '讨论A', [{ name: '甲' }])
  const agent = (await detail(server, a.id)).members[0]
  const b = await open(server, '讨论B', [{ agentId: agent.id }])
  await say(server, a.id, '[延迟 0] 先答完一条')
  await finished(server, a.id)
  for (const { id } of [a, b]) assert.equal((await say(server, id, '[延迟 60] 等很久')).status, 'active')

  await server.kill()
  server = await start(t, db)
  for (const { id } of [a, b]) assert.deepEqual(await last(server, id), ['stopped', 'server_restarted'])
  assert.equal((await detail(server, a.id)).posts.length, 3)
  assert.equal((await server.api('GET', `/api/agents/${agent.id}/tree`)).body.segments.length, 1)
  assert.equal((await server.api('POST', `/api/rooms/${b.id}/retry`, { operationId: 'x' })).body.status, 'active')
  assert.equal((await detail(server, b.id)).posts.length, 1)
})

test('接口拒绝非本机 Host、非 JSON 写入和不合格字段', async (t) => {
  const server = await start(t, tempDb(t))
  // fetch 不允许改 Host，这里直接用 http 请求。
  const response = await new Promise<number | undefined>((resolve, reject) => {
    httpRequest(`${server.url}/api/state`, { headers: { host: 'evil.example' } }, (res) => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject).end()
  })
  assert.equal(response, 403)
  assert.equal((await fetch(`${server.url}/api/rooms`, { method: 'POST', body: '{"title":"x"}' })).status, 415)
  assert.equal((await server.api('POST', '/api/rooms', { title: ' ' })).body.field, 'title')
  assert.equal((await server.api('GET', '/api/rooms/none')).status, 404)
})

test('同一数据库不能同时启动第二个进程，换端口或换路径都不行，且不影响正在进行的回答', async (t) => {
  const db = tempDb(t)
  const first = await start(t, db)
  const room = await open(first, '讨论', [{ name: '甲' }])
  await say(first, room.id, '[延迟 60] 问题')
  symlinkSync(db, `${db}.link`)
  // PORT=0 让系统分配端口，两个进程的端口必然不同。
  await Promise.all([db, `${db}.link`].map((path) => assert.rejects(start(t, path), /正被另一个 Fellowry 进程使用/)))
  assert.deepEqual(await last(first, room.id), ['active', ''])
})

test('收到停止信号后正常退出，说到一半的保留下来，打开的页面不拖住退出', async (t) => {
  const db = tempDb(t)
  const first = await start(t, db)
  const room = await open(first, '讨论', [{ name: '甲' }])
  const response = await fetch(`${first.url}/api/events`)
  assert.match(response.headers.get('content-type')!, /event-stream/)
  await say(first, room.id, '[延迟 20] 问题')
  let received = ''
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    received += chunk
    if ((received.match(/event: text/g) ?? []).length >= 2) break
  }
  assert.match(received, /event: drafts\ndata: \[\]/)
  void fetch(`${first.url}/api/events`).then((item) => item.text()).catch(() => {})
  const began = Date.now()
  assert.equal(await first.stop(), 0)
  assert.ok(Date.now() - began < 3500)
  // 数据已全部并入主文件，此时复制单个文件即为完整备份。
  assert.equal(existsSync(`${db}-wal`), false)

  const second = await start(t, db)
  assert.deepEqual(await last(second, room.id), ['stopped', 'server_restarted'])
  assert.deepEqual((await detail(second, room.id)).posts.map((item: any) => item.kind), ['chat', 'partial'])
})
