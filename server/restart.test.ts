import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

/** 启动真实的服务进程，返回访问方法和强制结束方法。 */
async function start(t: TestContext, db: string) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./main.ts', import.meta.url))], {
    env: { ...process.env, FELLOWRY_DB: db, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'],
  })
  const exited = once(child, 'exit')
  const kill = async () => { child.kill('SIGKILL'); await exited }
  t.after(kill)
  const url = await new Promise<string>((resolve, reject) => {
    let output = ''
    child.stdout.on('data', (chunk) => {
      const match = /http:\/\/\S+/.exec(output += chunk)
      if (match) resolve(match[0])
    })
    child.on('exit', () => reject(new Error('服务未能启动')))
  })
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    })
    return { status: response.status, body: await response.json() as any }
  }
  return { url, api, kill }
}

function tempDb(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'fellowry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'test.db')
}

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
    const { turnVersion } = (await server.api('GET', `/api/threads/${id}`)).body
    return server.api('POST', `/api/threads/${id}/turns`, {
      operationId: crypto.randomUUID(), expectedVersion: turnVersion,
      targets: [{ agentId: agent.id, configVersion: agent.configVersion }], ...input,
    })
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
})
