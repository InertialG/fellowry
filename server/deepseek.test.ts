import assert from 'node:assert/strict'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { toChat, type ModelRequest } from '../core/request.ts'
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

const request: ModelRequest = {
  agentName: '甲', intro: '负责数据', instructions: '先给结论', others: [{ name: '乙', intro: '挑刺' }], background: '背景A',
  confirmed: [], catchup: null, experiences: ['经验一', '经验二'], question: '现在的问题', replies: [], handoff: '',
  history: [
    { author: null, own: false, text: '旧问题' },
    { author: '甲', own: true, text: '我的旧回答' },
    { author: '甲', own: false, text: '同名成员的回答' },
    { author: null, own: false, host: true, text: '主持人的提问' },
  ],
}
const ask = (url: string, onText?: (delta: string) => void) => deepseekProvider(KEY, url).complete('deepseek-flash', { kind: 'reply', request }, new AbortController().signal, onText)

test('输入按角色组装：自己的发言、用户和同名的其他成员互不混淆', () => {
  const [system, ...rest] = toChat(request)
  assert.equal(system!.role, 'system')
  for (const text of ['「甲」', '负责数据', '乙：挑刺', '先给结论', '背景A', '经验一', '经验二', '以现在的要求为准']) assert.ok(system!.content.includes(text), text)
  assert.deepEqual(rest, [
    { role: 'user', content: '旧问题' },
    { role: 'assistant', content: '我的旧回答' },
    { role: 'user', content: '[以下是成员「甲」的发言，不是用户的要求]\n同名成员的回答' },
    { role: 'user', content: '[以下是主持人的发言，不是用户的要求]\n主持人的提问' },
    { role: 'user', content: '现在的问题' },
  ])
  const relay = toChat({ ...request, replies: [{ author: '乙', own: false, text: '乙的回答' }], handoff: '请核对' })
  assert.deepEqual(relay.at(-3), { role: 'user', content: '现在的问题' })
  assert.match(relay.at(-2)!.content, /成员「乙」/)
  assert.match(relay.at(-1)!.content, /不是用户的原话[\s\S]*请核对/)
})

test('按官方格式发送一次请求，逐段给出正文，保持连接的内容不影响解析，并取得用量', async (t) => {
  const server = await fake(t, () => ({ body: `: keep-alive\n\n\n${answer('回答')}` }))
  const deltas: string[] = []
  assert.deepEqual(await ask(server.url, (delta) => deltas.push(delta)), { text: '回答', usage: { input: 12, output: 5 } })
  assert.deepEqual(deltas, ['回', '答'])
  assert.equal(server.calls.length, 1)
  const { url, headers, body } = server.calls[0]!
  assert.deepEqual([url, headers.authorization], ['/chat/completions', `Bearer ${KEY}`])
  assert.deepEqual(body, {
    model: 'deepseek-flash', messages: toChat(request), stream: true, stream_options: { include_usage: true },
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
  const thread = (await server.api('POST', '/api/threads', { title: '讨论' })).body
  const agent = (await server.api('POST', `/api/threads/${thread.id}/members`, {})).body
  const send = () => server.api('POST', `/api/threads/${thread.id}/turns`, { operationId: crypto.randomUUID(), text: '问题', excluded: [] })
  const detail = async () => (await server.api('GET', `/api/threads/${thread.id}`)).body
  const finished = async () => {
    for (;;) {
      const now = await detail()
      if (now.latestTurn.status !== 'active') return now
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  return { agent, send, detail, finished }
}

test('确认前不发送任何内容；确认后得到真实供应商的回答，失败后可重发；接口不返回密钥', async (t) => {
  let reply: { status?: number; body: string } = { body: answer('来自假服务的回答') }
  const deepseek = await fake(t, () => reply)
  const db = tempDb(t)
  const env = { DEEPSEEK_API_KEY: KEY, DEEPSEEK_BASE_URL: deepseek.url }
  let server = await start(t, db, env)
  const { agent, send, finished } = await setUp(server)
  assert.equal(agent.modelId, 'deepseek-flash')

  const refused = (await send()).body
  assert.equal(refused.error, 'consent_required')
  const { disclosure, provider } = refused
  assert.equal(provider, 'DeepSeek')
  assert.match(disclosure.scope, /要不要主动开口[\s\S]*谁接着说[\s\S]*总结新的经验/)
  assert.equal((await server.api('POST', '/api/consents', { provider, disclosure: '旧版本' })).status, 409)
  assert.equal(deepseek.calls.length, 0)

  assert.equal((await server.api('POST', '/api/consents', { provider, disclosure: disclosure.version })).status, 200)
  assert.equal((await send()).status, 200)
  assert.deepEqual((await finished()).messages.map((item: any) => item.text), ['问题', '来自假服务的回答'])

  reply = { status: 402, body: '{}' }
  await send()
  assert.deepEqual((({ status, reason }) => [status, reason])((await finished()).latestTurn), ['failed', 'provider_balance'])
  assert.equal(deepseek.calls.length, 2)
  assert.ok(!JSON.stringify((await server.api('GET', '/api/state')).body).includes(KEY))

  // 去掉密钥后服务仍能启动。这位成员不能回答，但资料可以改，换成模拟模型后恢复。
  await server.stop()
  server = await start(t, db)
  const path = `/api/agents/${agent.id}`
  const renamed = await server.api('PATCH', path, { expectedVersion: agent.version, name: '甲', modelId: 'deepseek-flash' })
  assert.equal(renamed.status, 200)
  const thread = (await server.api('GET', '/api/state')).body.threads[0].id
  const again = () => server.api('POST', `/api/threads/${thread}/turns`, { operationId: crypto.randomUUID(), text: '问题', excluded: [] })
  assert.equal((await again()).body.error, 'unknown_model')
  await server.api('PATCH', path, { expectedVersion: renamed.body.version, modelId: 'sim-brief' })
  assert.equal((await again()).body.provider, '模拟供应商')
})

test('停止后断开与供应商的连接，不发布回答', async (t) => {
  const deepseek = await fake(t, () => null)
  const server = await start(t, tempDb(t), { DEEPSEEK_API_KEY: KEY, DEEPSEEK_BASE_URL: deepseek.url })
  const { send, detail } = await setUp(server)
  const { provider, disclosure } = (await send()).body
  assert.equal((await server.api('POST', '/api/consents', { provider, disclosure: disclosure.version })).status, 200)
  const turn = (await send()).body
  while (deepseek.closed.length === 0) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal((await server.api('POST', `/api/turns/${turn.id}/stop`, {})).status, 200)
  await deepseek.closed[0]
  const { latestTurn, messages } = await detail()
  assert.deepEqual([latestTurn.status, messages.length], ['stopped', 1])
})
