import assert from 'node:assert/strict'
import { existsSync, symlinkSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { test } from 'node:test'
import { start, tempDb } from './test-server.ts'

test('进程被强制结束后重启：已发布内容还在，两处未完成的都标为中断，可手动重发', async (t) => {
  const db = tempDb(t)
  let server = await start(t, db)
  const threads = []
  let agent: any
  for (const title of ['讨论A', '讨论B']) {
    const thread = (await server.api('POST', '/api/threads', { title, background: `${title}的背景` })).body
    agent = (await server.api('POST', `/api/threads/${thread.id}/members`, agent ? { agentId: agent.id } : {})).body
    threads.push(thread.id)
  }
  const ask = async (id: string, input: object) => {
    return server.api('POST', `/api/threads/${id}/turns`, { operationId: crypto.randomUUID(), excluded: [], ...input })
  }
  const finished = async (turnId: string) => {
    for (;;) {
      const { body } = await server.api('GET', `/api/turns/${turnId}`)
      if (body.status !== 'active') return body.status
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  assert.equal(await finished((await ask(threads[0], { text: '[延迟 0] 先答完一条' })).body.id), 'done')
  for (const id of threads) assert.equal((await ask(id, { text: '[延迟 60] 等很久' })).body.status, 'active')

  await server.kill()
  server = await start(t, db)

  const [detailA, detailB] = await Promise.all(threads.map(async (id) => (await server.api('GET', `/api/threads/${id}`)).body))
  assert.equal(detailA.background, '讨论A的背景')
  assert.equal(detailA.messages.length, 3)
  assert.equal(detailB.members[0].id, agent.id)
  for (const detail of [detailA, detailB]) {
    assert.deepEqual([detail.latestTurn.status, detail.latestTurn.reason], ['interrupted', 'server_restarted'])
  }
  const retry = await ask(threads[1], { retryOf: detailB.latestTurn.id })
  assert.equal(retry.body.status, 'active')
  assert.equal((await server.api('GET', `/api/threads/${threads[1]}`)).body.messages.length, 1)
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
  assert.equal((await fetch(`${server.url}/api/threads`, { method: 'POST', body: '{"title":"x"}' })).status, 415)
  assert.equal((await server.api('POST', '/api/threads', { title: ' ' })).body.field, 'title')
  assert.equal((await server.api('GET', '/api/threads/none')).status, 404)
  // 归属必须明说，不能默认共享。
  assert.equal((await server.api('POST', '/api/experiences', { text: '经验' })).body.field, 'scope')
  assert.equal((await server.api('POST', '/api/experiences', { text: '经验', scope: 'agent' })).body.field, 'agentId')
})

test('同一数据库不能同时启动第二个进程，换端口或换路径都不行，且不影响正在进行的回答', async (t) => {
  const db = tempDb(t)
  const first = await start(t, db)
  const thread = (await first.api('POST', '/api/threads', { title: '讨论' })).body
  await first.api('POST', `/api/threads/${thread.id}/members`, {})
  const turn = (await first.api('POST', `/api/threads/${thread.id}/turns`, {
    operationId: 'op', text: '[延迟 60] 问题', excluded: [],
  })).body
  assert.equal(turn.status, 'active')

  symlinkSync(db, `${db}.link`)
  // PORT=0 让系统分配端口，两个进程的端口必然不同。
  for (const path of [db, `${db}.link`]) await assert.rejects(start(t, path), /正被另一个 Fellowry 进程使用/)
  assert.equal((await first.api('GET', `/api/turns/${turn.id}`)).body.status, 'active')

  await first.kill()
  const second = await start(t, db)
  assert.equal((await second.api('GET', `/api/turns/${turn.id}`)).body.status, 'interrupted')
})

test('收到停止信号后正常退出，未完成的回答标为中断，重启后可继续使用', async (t) => {
  const db = tempDb(t)
  const first = await start(t, db)
  const thread = (await first.api('POST', '/api/threads', { title: '讨论' })).body
  await first.api('POST', `/api/threads/${thread.id}/members`, {})
  await first.api('POST', `/api/threads/${thread.id}/turns`, {
    operationId: 'op', text: '[延迟 60] 问题', excluded: [],
  })
  assert.equal(await first.stop(), 0)
  // 数据已全部并入主文件，此时复制单个文件即为完整备份。
  assert.equal(existsSync(`${db}-wal`), false)

  const second = await start(t, db)
  const { latestTurn, messages } = (await second.api('GET', `/api/threads/${thread.id}`)).body
  assert.deepEqual([latestTurn.status, latestTurn.reason, messages.length], ['interrupted', 'server_restarted', 1])
})

test('页面连上后收到变化通知和逐段生成的正文；服务停止时连接不拖住退出', async (t) => {
  const server = await start(t, tempDb(t))
  const thread = (await server.api('POST', '/api/threads', { title: '讨论', members: [{ name: '甲', intro: '写作' }] })).body
  const response = await fetch(`${server.url}/api/events`)
  assert.match(response.headers.get('content-type')!, /event-stream/)
  await server.api('POST', `/api/threads/${thread.id}/turns`, { operationId: 'op', text: '[延迟 1] 问题', excluded: [] })
  let received = ''
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    received += chunk
    if ((received.match(/event: text/g) ?? []).length >= 3) break
  }
  assert.match(received, /event: drafts\ndata: \[\]/)
  assert.match(received, /event: changed/)
  void fetch(`${server.url}/api/events`).then((item) => item.text()).catch(() => {})
  const began = Date.now()
  assert.equal(await server.stop(), 0)
  assert.ok(Date.now() - began < 3500)
})
