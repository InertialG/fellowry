import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { beforeEach, test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import { Engine } from './engine.ts'
import type { ModelRequest } from '../core/request.ts'
import type { ModelResult, Provider } from './provider.ts'
import { openDatabase } from './schema.ts'
import { AppError, Store, type Agent, type Thread } from './store.ts'

/** 可暂停的供应商：由测试决定每个请求何时返回，并且故意忽略取消信号。 */
class PausedProvider implements Provider {
  readonly calls: { request: ModelRequest; signal: AbortSignal; resolve(text: string): Promise<void>; reject(): Promise<void> }[] = []
  complete(_model: string, request: ModelRequest, signal: AbortSignal): Promise<ModelResult> {
    return new Promise((resolve, reject) => {
      this.calls.push({
        request, signal,
        resolve: async (text) => { resolve({ text, usage: null }); await settle() },
        reject: async () => { reject(new Error('provider down')); await settle() },
      })
    })
  }
}

let db: DatabaseSync
let store: Store
let provider: PausedProvider
let engine: Engine
let jia: Agent
let a: Thread
let b: Thread

beforeEach(() => {
  db = openDatabase(':memory:')
  store = new Store(db)
  provider = new PausedProvider()
  engine = new Engine(store, provider)
  jia = store.createAgent({ name: '甲' })
  a = store.createThread({ title: '研究产品方向', background: '背景A' })
  b = store.createThread({ title: '核查评审数据', background: '背景B' })
  store.invite(a.id, jia.id)
  store.invite(b.id, jia.id)
})

function send(thread: Thread, text: string, options: { operationId?: string; agent?: Agent; retryOf?: string; lastSeq?: number } = {}) {
  const agent = store.agent((options.agent ?? jia).id)
  const turn = store.createTurn(thread.id, {
    operationId: options.operationId ?? randomUUID(),
    expectedVersion: store.thread(thread.id).turnVersion,
    expectedLastSeq: options.lastSeq ?? store.threadDetail(thread.id).messages.length,
    targets: [{ agentId: agent.id, configVersion: agent.configVersion }],
    ...(options.retryOf === undefined ? { text } : { retryOf: options.retryOf }),
  })
  engine.sync()
  return turn
}
const texts = (thread: Thread) => store.threadDetail(thread.id).messages.map((message) => message.text)
const status = (turn: { id: string }) => store.turn(turn.id).status
const code = (expected: string) => (error: unknown) => error instanceof AppError && error.code === expected
/** 旧正文不得以任何形式入库。 */
const stored = (text: string) => {
  const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'`).all() as { name: string }[]
  return tables.some(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM ${name}`).all()).includes(text))
}

test('同一成员同时在两个讨论工作，后发先回，内容互不串场', async () => {
  const turnA = send(a, '问题A')
  const turnB = send(b, '问题B')
  assert.equal(provider.calls.length, 2)
  await provider.calls[1]!.resolve('回答B')
  assert.deepEqual([status(turnA), status(turnB)], ['active', 'done'])
  await provider.calls[0]!.resolve('回答A')
  assert.deepEqual(texts(a), ['问题A', '回答A'])
  assert.deepEqual(texts(b), ['问题B', '回答B'])

  send(a, '追问A')
  const { request } = provider.calls[2]!
  assert.equal(request.background, '背景A')
  assert.deepEqual(request.history.map((item) => item.text), ['问题A', '回答A'])
})

test('停止 A 后迟到的回答不入库，B 正常完成', async () => {
  const turnA = send(a, '问题A')
  send(b, '问题B')
  store.stopTurn(turnA.id)
  engine.sync()
  assert.equal(provider.calls[0]!.signal.aborted, true)
  assert.equal(provider.calls[1]!.signal.aborted, false)
  await provider.calls[0]!.resolve('迟到的回答')
  await provider.calls[1]!.resolve('回答B')
  assert.equal(status(turnA), 'stopped')
  assert.equal(stored('迟到的回答'), false)
  assert.deepEqual(texts(b), ['问题B', '回答B'])
})

const invalidations: [string, () => void][] = [
  ['修改固定背景', () => store.updateBackground(a.id, { expectedVersion: store.thread(a.id).turnVersion, background: '新背景' })],
  ['插话', () => { send(a, '补充要求') }],
  ['移除成员', () => store.removeMember(a.id, jia.id)],
  ['移除后重新邀请', () => { store.removeMember(a.id, jia.id); store.invite(a.id, jia.id) }],
  ['邀请新成员', () => { store.invite(a.id) }],
]
for (const [name, change] of invalidations) {
  test(`${name}使 A 的在途回答失效，B 不受影响`, async () => {
    const turnA = send(a, '问题A')
    send(b, '问题B')
    change()
    engine.sync()
    await provider.calls[0]!.resolve('过期的回答')
    await provider.calls[1]!.resolve('回答B')
    assert.equal(status(turnA), 'superseded')
    assert.equal(stored('过期的回答'), false)
    assert.deepEqual(texts(b), ['问题B', '回答B'])
  })
}

test('插话后，旧回答先到或后到都不影响新一轮', async () => {
  send(a, '第一问')
  const second = send(a, '第二问')
  await provider.calls[0]!.resolve('旧回答')
  assert.equal(status(second), 'active')
  await provider.calls[1]!.resolve('新回答')
  assert.deepEqual(texts(a), ['第一问', '第二问', '新回答'])
})

test('修改成员的工作说明，两处在途回答都失效；改回原样也不恢复', async () => {
  const turns = [send(a, '问题A'), send(b, '问题B')]
  store.updateAgent(jia.id, { expectedVersion: 1, instructions: '先列分母' })
  store.updateAgent(jia.id, { expectedVersion: 2, instructions: '' })
  await provider.calls[0]!.resolve('过期一')
  await provider.calls[1]!.resolve('过期二')
  assert.deepEqual(turns.map(status), ['superseded', 'superseded'])
  assert.equal(stored('过期一') || stored('过期二'), false)
})

test('只改名不影响在途回答，身份不变', async () => {
  const turn = send(a, '问题A')
  store.updateAgent(jia.id, { expectedVersion: 1, name: '甲甲' })
  await provider.calls[0]!.resolve('回答A')
  assert.equal(status(turn), 'done')
  assert.equal(store.threadDetail(a.id).messages[1]!.agentId, jia.id)
})

test('同名成员互不相干', async () => {
  const other = store.createAgent({ name: '甲' })
  store.invite(b.id, other.id)
  send(a, '问题A')
  const turnB = send(b, '问题B', { agent: other })
  store.updateAgent(jia.id, { expectedVersion: 1, instructions: '改动' })
  await provider.calls[1]!.resolve('回答B')
  assert.equal(status(turnB), 'done')
  assert.equal(store.threadDetail(b.id).messages[1]!.agentId, other.id)
})

test('重复提交同一操作只发一次，换了内容则拒绝', () => {
  const first = send(a, '问题A', { operationId: 'op' })
  assert.equal(send(a, '问题A', { operationId: 'op' }).id, first.id)
  assert.equal(provider.calls.length, 1)
  assert.deepEqual(texts(a), ['问题A'])
  assert.throws(() => send(a, '别的问题', { operationId: 'op' }), code('operation_reused'))
})

test('同一结果重复回调只写入一次', async () => {
  send(a, '问题A')
  const { id } = db.prepare('SELECT id FROM runs').get() as { id: string }
  await provider.calls[0]!.resolve('回答A')
  assert.equal(store.publish(id, { text: '回答A', usage: null }), 'duplicate')
  assert.deepEqual(texts(a), ['问题A', '回答A'])
})

test('针对旧一轮的重复停止不会取消新一轮', async () => {
  const old = send(a, '第一问')
  const current = send(a, '第二问')
  store.stopTurn(old.id)
  store.stopTurn(old.id)
  engine.sync()
  assert.equal(status(current), 'active')
  await provider.calls[1]!.resolve('新回答')
  store.stopTurn(current.id)
  assert.equal(status(current), 'done')
})

test('页面版本过旧时拒绝发送，且不留下消息', () => {
  const agent = store.agent(jia.id)
  const targets = [{ agentId: agent.id, configVersion: agent.configVersion }]
  const stale = store.thread(a.id).turnVersion
  store.updateBackground(a.id, { expectedVersion: stale, background: '新背景' })
  assert.throws(() => store.createTurn(a.id, { operationId: '1', expectedVersion: stale, expectedLastSeq: 0, targets, text: '问' }), code('version_conflict'))
  assert.throws(() => store.updateBackground(a.id, { expectedVersion: stale, background: 'x' }), code('version_conflict'))
  store.updateAgent(jia.id, { expectedVersion: 1, modelId: 'sim-detailed' })
  const now = store.thread(a.id).turnVersion
  assert.throws(() => store.createTurn(a.id, { operationId: '2', expectedVersion: now, expectedLastSeq: 0, targets, text: '问' }), code('agent_changed'))
  assert.deepEqual(texts(a), [])
})

test('必须指定一位讨论内的成员', () => {
  const outsider = store.createAgent()
  assert.throws(() => send(a, '问', { agent: outsider }), code('not_a_member'))
  const base = { operationId: 'x', expectedLastSeq: 0, expectedVersion: store.thread(a.id).turnVersion, text: '问' }
  assert.throws(() => store.createTurn(a.id, { ...base, targets: [] }), code('one_target_required'))
  const both = [jia, outsider].map((agent) => ({ agentId: agent.id, configVersion: 1 }))
  assert.throws(() => store.createTurn(a.id, { ...base, targets: both }), code('one_target_required'))
})

test('供应商失败后不自动重试，可手动重发且不重复写入问题', async () => {
  const failed = send(a, '问题A')
  await provider.calls[0]!.reject()
  assert.deepEqual([store.turn(failed.id).status, store.turn(failed.id).reason], ['failed', 'provider_error'])
  assert.equal(provider.calls.length, 1)
  const retry = send(a, '', { retryOf: failed.id })
  await provider.calls[1]!.resolve('回答A')
  assert.deepEqual(texts(a), ['问题A', '回答A'])
  assert.throws(() => send(a, '', { retryOf: retry.id }), code('not_retryable'))
})

test('超时后转为失败，迟到的结果不发布', async () => {
  engine = new Engine(store, provider, 5)
  const turn = send(a, '问题A')
  await new Promise((resolve) => setTimeout(resolve, 30))
  await provider.calls[0]!.resolve('太晚了')
  assert.equal(store.turn(turn.id).reason, 'timeout')
  assert.equal(provider.calls[0]!.signal.aborted, true)
  assert.equal(stored('太晚了'), false)
})

test('消息过多时从最近的往前取，预览与实际发送一致；必要内容过长则拒绝', async () => {
  for (const mark of ['一', '二', '三']) {
    send(a, mark.repeat(3500))
    await provider.calls.at(-1)!.reject()
  }
  const preview = store.preview(a.id, { agentId: jia.id, text: '新问题' })
  assert.deepEqual([preview.historyCount, preview.omittedCount], [2, 1])
  send(a, '新问题')
  assert.deepEqual(provider.calls.at(-1)!.request.history.map((item) => item.text[0]), ['二', '三'])
  assert.throws(() => send(a, '长'.repeat(8000)), code('input_too_long'))
})

test('重复邀请无副作用，不打断在途回答', async () => {
  const turn = send(a, '问题A')
  store.invite(a.id, jia.id)
  await provider.calls[0]!.resolve('回答A')
  assert.equal(status(turn), 'done')
  assert.equal(store.threadDetail(a.id).members.length, 1)
})

test('预览之后有回答发布时拒绝发送，重新预览后可以发送', async () => {
  send(a, '第一问', { operationId: 'op' })
  const before = store.preview(a.id, { agentId: jia.id, text: '第二问' })
  await provider.calls[0]!.resolve('回答一')
  const after = store.preview(a.id, { agentId: jia.id, text: '第二问' })
  assert.equal(after.turnVersion, before.turnVersion)
  assert.throws(() => send(a, '第二问', { lastSeq: before.lastSeq }), code('history_changed'))
  assert.deepEqual(texts(a), ['第一问', '回答一'])
  // 同一操作的重复提交先去重，不受后来的消息影响。
  assert.equal(send(a, '第一问', { operationId: 'op', lastSeq: 0 }).status, 'done')

  send(a, '第二问', { lastSeq: after.lastSeq })
  assert.equal(provider.calls[1]!.request.history.length, after.historyCount)
})

test('重发的预览不把原问题算进历史，并与实际发送一致', async () => {
  send(a, '第一问')
  await provider.calls[0]!.resolve('回答一')
  const failed = send(a, '第二问')
  await provider.calls[1]!.reject()
  const preview = store.preview(a.id, { agentId: jia.id, retryOf: failed.id })
  assert.equal(preview.historyCount, 2)
  send(a, '', { retryOf: failed.id, lastSeq: preview.lastSeq })
  assert.deepEqual(provider.calls[2]!.request.history.map((item) => item.text), ['第一问', '回答一'])
  assert.equal(provider.calls[2]!.request.question, '第二问')
})
