import assert from 'node:assert/strict'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { branch } from '../core/trunk.ts'
import { readConfig } from './config.ts'
import { deepseekProvider } from './deepseek.ts'
import { ProviderError } from './provider.ts'
import { start, tempDb } from './test-server.ts'

const KEY = 'sk-test-secret'

/** 假的 DeepSeek 服务。返回内容按官方接口文档编写，没有对真实接口验证过。 */
async function fake(t: TestContext, reply: () => { status?: number; body: string; headers?: Record<string, string> } | null) {
  const calls: { url: string; headers: IncomingHttpHeaders; body: any }[] = []
  const closed: Promise<void>[] = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    calls.push({ url: request.url!, headers: request.headers, body: JSON.parse(body) })
    closed.push(new Promise((resolve) => response.on('close', resolve)))
    const answer = reply()
    if (answer) response.writeHead(answer.status ?? 200, answer.headers).end(answer.body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, closed }
}
const chunk = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
/** 流式回答：正文逐字发送，最后一段带结束原因和用量。 */
const answer = (content: string, finish_reason: string | null = 'stop', usage: unknown = { prompt_tokens: 12, completion_tokens: 5 }) =>
  [...content].map((text) => chunk({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }], usage: null })).join('') +
  (finish_reason === null ? '' : `${chunk({ choices: [{ index: 0, delta: { content: '' }, finish_reason }], usage })}data: [DONE]\n\n`)

const messages = branch({ name: '甲', intro: '负责数据', instructions: '先给结论' }, [{ input: '旧问题', output: '我的旧回答' }], '现在的问题')
const ask = (url: string, onText?: (delta: string) => void) => deepseekProvider(KEY, url).complete('deepseek-flash', { kind: 'speak', messages }, new AbortController().signal, onText)

test('按官方格式发送一次请求，逐段给出正文，保持连接的内容不影响解析，并取得用量', async (t) => {
  const server = await fake(t, () => ({ body: `: keep-alive\n\n\n${answer('回答')}` }))
  const deltas: string[] = []
  assert.deepEqual(await ask(server.url, (delta) => deltas.push(delta)), { text: '回答', usage: { input: 12, output: 5 } })
  assert.deepEqual(deltas, ['回', '答'])
  assert.equal(server.calls.length, 1)
  const { url, headers, body } = server.calls[0]!
  assert.deepEqual([url, headers.authorization], ['/chat/completions', `Bearer ${KEY}`])
  assert.deepEqual(body, {
    model: 'deepseek-flash', messages, stream: true, stream_options: { include_usage: true },
    max_tokens: 4096, thinking: { type: 'disabled' },
  })
})

test('达到长度上限时保留内容并注明，用量不合格时记为未知', async (t) => {
  const server = await fake(t, () => ({ body: answer('写了一半', 'length', { prompt_tokens: -1 }) }))
  const result = await ask(server.url)
  assert.match(result.text, /^写了一半\n\n（回答达到长度上限/)
  assert.equal(result.usage, null)
})

const failures: [string, { status?: number; body: string; headers?: Record<string, string> }, string][] = [
  ['密钥无效', { status: 401, body: '{}' }, 'provider_auth'],
  ['余额不足', { status: 402, body: '{}' }, 'provider_balance'],
  ['请求过多', { status: 429, body: '{}' }, 'provider_busy'],
  ['服务过载', { status: 503, body: '<html>' }, 'provider_busy'],
  ['参数错误', { status: 422, body: '{}' }, 'provider_error'],
  ['跳转到别处', { status: 307, body: '', headers: { location: 'http://127.0.0.1:1/' } }, 'provider_unreachable'],
  ['返回的不是推送格式', { body: '<html>' }, 'provider_error'],
  ['推送内容不是 JSON', { body: 'data: <html>\n\n' }, 'provider_error'],
  ['中途断开', { body: answer('半截', null) }, 'provider_unreachable'],
  ['内容审核', { body: answer('', 'content_filter') }, 'content_filtered'],
  ['推理资源不足', { body: answer('半截', 'insufficient_system_resource') }, 'provider_busy'],
]
for (const [name, reply, failure] of failures) {
  test(`${name}归类为 ${failure}，不重试`, async (t) => {
    const server = await fake(t, () => reply)
    await assert.rejects(ask(server.url), (error) => error instanceof ProviderError && error.failure === failure)
    assert.equal(server.calls.length, 1)
  })
}

test('密钥不合格时拒绝启动且不泄露内容，地址只能是官方接口或本机', () => {
  assert.equal(readConfig({}).deepseek, null)
  assert.deepEqual(readConfig({ DEEPSEEK_API_KEY: `${KEY}\n` }).deepseek, { apiKey: KEY, baseUrl: 'https://api.deepseek.com' })
  assert.throws(() => readConfig({ DEEPSEEK_API_KEY: 'sk-a b' }), (error: Error) => !error.message.includes('sk-a'))
  for (const url of ['https://evil.example', 'http://api.deepseek.com', 'http://127.0.0.1:1/path']) {
    assert.throws(() => readConfig({ DEEPSEEK_API_KEY: KEY, DEEPSEEK_BASE_URL: url }), /DEEPSEEK_BASE_URL/)
  }
})

/** 建一个讨论，邀请一位默认模型的成员。 */
async function setUp(server: Awaited<ReturnType<typeof start>>) {
  const room = (await server.api('POST', '/api/rooms', { title: '讨论', members: [{ name: '甲' }] })).body
  const detail = async () => (await server.api('GET', `/api/rooms/${room.id}`)).body
  const send = () => server.api('POST', `/api/rooms/${room.id}/say`, { operationId: crypto.randomUUID(), text: '问题' })
  const finished = async () => {
    for (;;) {
      const now = await detail()
      if (now.rounds.at(-1).status !== 'active') return now
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  return { room, send, detail, finished }
}

test('确认前不发送任何内容；确认后得到回答，失败后可重来；接口不返回密钥', async (t) => {
  let reply: { status?: number; body: string } = { body: answer('来自假服务的回答') }
  const deepseek = await fake(t, () => reply)
  const db = tempDb(t)
  let server = await start(t, db, { DEEPSEEK_API_KEY: KEY, DEEPSEEK_BASE_URL: deepseek.url })
  const { room, send, detail, finished } = await setUp(server)
  const agent = (await detail()).members[0]
  assert.equal(agent.modelId, 'deepseek-flash')

  const refused = (await send()).body
  assert.equal(refused.error, 'consent_required')
  const { disclosure, provider } = refused
  assert.match(disclosure.scope, /其他讨论里读到和说过的话/)
  assert.equal((await server.api('POST', '/api/consents', { provider, disclosure: '旧版本' })).status, 409)
  assert.deepEqual([deepseek.calls.length, (await detail()).posts.length], [0, 0])

  assert.equal((await server.api('POST', '/api/consents', { provider, disclosure: disclosure.version })).status, 200)
  assert.equal((await send()).status, 200)
  assert.deepEqual((await finished()).posts.map((item: any) => item.text), ['问题', '来自假服务的回答'])

  reply = { status: 402, body: '{}' }
  await send()
  assert.deepEqual((({ status, reason }) => [status, reason])((await finished()).rounds.at(-1)), ['failed', 'provider_balance'])
  reply = { body: answer('重来成功') }
  await server.api('POST', `/api/rooms/${room.id}/retry`, { operationId: 'again' })
  assert.deepEqual((await finished()).posts.map((item: any) => item.text).slice(2), ['问题', '重来成功'])
  assert.ok(!JSON.stringify((await server.api('GET', '/api/state')).body).includes(KEY))

  // 去掉密钥后服务仍能启动，换成模拟模型后恢复。
  await server.stop()
  server = await start(t, db)
  const say = () => server.api('POST', `/api/rooms/${room.id}/say`, { operationId: crypto.randomUUID(), text: '问题' })
  assert.equal((await say()).body.error, 'unknown_model')
  await server.api('PATCH', `/api/agents/${agent.id}`, { expectedVersion: agent.version, modelId: 'sim-brief' })
  assert.equal((await say()).status, 200)
})

test('用模拟模型攒下的记忆，换成真实模型后也要先确认才能发去整理', async (t) => {
  const deepseek = await fake(t, () => ({ body: answer('笔记') }))
  const server = await start(t, tempDb(t), { DEEPSEEK_API_KEY: KEY, DEEPSEEK_BASE_URL: deepseek.url })
  const { send, detail, finished } = await setUp(server)
  const change = async (modelId: string) => {
    const [{ id, version }] = (await detail()).members
    await server.api('PATCH', `/api/agents/${id}`, { expectedVersion: version, modelId })
    return id
  }
  await change('sim-brief')
  await send()
  await finished()
  const id = await change('deepseek-flash')
  const fold = () => server.api('POST', `/api/agents/${id}/fold`, {})
  const refused = (await fold()).body
  assert.deepEqual([refused.error, deepseek.calls.length], ['consent_required', 0])
  await server.api('POST', '/api/consents', { provider: refused.provider, disclosure: refused.disclosure.version })
  assert.equal((await fold()).status, 200)
})

test('停止后断开与供应商的连接，不发布回答', async (t) => {
  const deepseek = await fake(t, () => null)
  const server = await start(t, tempDb(t), { DEEPSEEK_API_KEY: KEY, DEEPSEEK_BASE_URL: deepseek.url })
  const { room, send, detail } = await setUp(server)
  const { provider, disclosure } = (await send()).body
  await server.api('POST', '/api/consents', { provider, disclosure: disclosure.version })
  await send()
  while (deepseek.closed.length === 0) await new Promise((resolve) => setTimeout(resolve, 10))
  await server.api('POST', `/api/rooms/${room.id}/stop`, {})
  await deepseek.closed[0]
  const { rounds, posts } = await detail()
  assert.deepEqual([rounds.at(-1).status, posts.length], ['stopped', 1])
})
