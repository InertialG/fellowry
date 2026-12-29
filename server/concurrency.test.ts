import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { beforeEach, test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import { Engine } from './engine.ts'
import { acceptLearned } from '../core/reflect.ts'
import type { ModelRequest } from '../core/request.ts'
import { ProviderError, SIMULATED_MODELS, chatOf, type Call, type ModelResult, type Provider } from './provider.ts'
import { openDatabase } from './schema.ts'
import { AppError, Store, type Agent, type ExperienceRef, type Thread } from './store.ts'

/** 可暂停的供应商：由测试决定每个请求何时返回，并且故意忽略取消信号。 */
class PausedProvider implements Provider {
  readonly all: { call: Call; signal: AbortSignal; stream(delta: string): void; resolve(text: string): Promise<void>; reject(): Promise<void> }[] = []
  /** 只看成员的回答请求。 */
  get calls() {
    return this.all.flatMap(({ call, ...rest }) => (call.kind === 'reply' ? [{ ...rest, request: call.request as ModelRequest }] : []))
  }
  complete(_model: string, call: Call, signal: AbortSignal, onText?: (delta: string) => void): Promise<ModelResult> {
    return new Promise((resolve, reject) => {
      this.all.push({
        call, signal, stream: (delta) => onText?.(delta),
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
  store.invite(a.id, { agentId: jia.id })
  store.invite(b.id, { agentId: jia.id })
})

/** 点名发送。适用的经验默认全部带入，可指定取消哪些。 */
function send(thread: Thread, text: string, options: { excluded?: string[]; operationId?: string; agent?: Agent; retryOf?: string } = {}) {
  const turn = store.createTurn(thread.id, {
    operationId: options.operationId ?? randomUUID(), targetId: (options.agent ?? jia).id, excluded: options.excluded ?? [],
    ...(options.retryOf === undefined ? { text } : { retryOf: options.retryOf }),
  })
  engine.sync()
  return turn
}
/** 不点名，由服务端安排谁来说。 */
function sendAuto(thread: Thread, text: string) {
  const turn = store.createTurn(thread.id, { operationId: randomUUID(), excluded: [], text })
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
  ['移除后重新邀请', () => { store.removeMember(a.id, jia.id); store.invite(a.id, { agentId: jia.id }) }],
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
  store.invite(b.id, { agentId: other.id })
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

test('背景编辑冲突时拒绝保存；只能点名讨论内的成员；没有成员时不能提问', () => {
  const stale = store.thread(a.id).turnVersion
  store.updateBackground(a.id, { expectedVersion: stale, background: '新背景' })
  assert.throws(() => store.updateBackground(a.id, { expectedVersion: stale, background: 'x' }), code('version_conflict'))
  assert.throws(() => send(a, '问', { agent: store.createAgent() }), code('not_a_member'))
  assert.throws(() => sendAuto(store.createThread({ title: '空' }), '问'), code('no_members'))
  assert.deepEqual(texts(a), [])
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
  engine = new Engine(store, provider, null, { reply: 5 })
  const turn = send(a, '问题A')
  await new Promise((resolve) => setTimeout(resolve, 30))
  await provider.calls[0]!.resolve('太晚了')
  assert.equal(store.turn(turn.id).reason, 'timeout')
  assert.equal(provider.calls[0]!.signal.aborted, true)
  assert.equal(stored('太晚了'), false)
})

test('消息过多时从最近的往前取', async () => {
  for (const mark of ['一', '二', '三']) {
    send(a, mark.repeat(7000))
    await provider.calls.at(-1)!.reject()
  }
  send(a, '新问题')
  assert.deepEqual(provider.calls.at(-1)!.request.history.map((item) => item.text[0]), ['二', '三'])
})

test('重复邀请无副作用，不打断在途回答', async () => {
  const turn = send(a, '问题A')
  store.invite(a.id, { agentId: jia.id })
  await provider.calls[0]!.resolve('回答A')
  assert.equal(status(turn), 'done')
  assert.equal(store.threadDetail(a.id).members.length, 1)
})

test('重发沿用原问题，不把它算进历史', async () => {
  send(a, '第一问')
  await provider.calls[0]!.resolve('回答一')
  const failed = send(a, '第二问')
  await provider.calls[1]!.reject()
  send(a, '', { retryOf: failed.id })
  assert.deepEqual(provider.calls[2]!.request.history.map((item) => item.text), ['第一问', '回答一'])
  assert.equal(provider.calls[2]!.request.question, '第二问')
})

// ---- 经验 ----

const share = (text: string, ownerId: string | null = null, sourceMessageId?: string) =>
  store.createExperience({ text, ownerId, ...(sourceMessageId ? { sourceMessageId } : {}) })
const ref = ({ id, version }: ExperienceRef) => ({ id, version })
const sent = () => provider.calls.at(-1)!.request.experiences

test('混合范围的经验：成员收到共享项和自己的，新成员只收到共享项', () => {
  const other = store.createAgent({ name: '乙' })
  share('共享一'); share('甲一', jia.id); share('共享二'); share('乙一', other.id)
  store.createExperience({ text: '甲二', condition: '核对数据时', ownerId: jia.id })
  send(a, '问')
  assert.deepEqual(new Set(sent()), new Set(['共享一', '共享二', '甲一', '适用条件：核对数据时\n甲二']))
  const fresh = store.invite(a.id)
  send(a, '问', { agent: fresh })
  assert.deepEqual(new Set(sent()), new Set(['共享一', '共享二']))
  store.invite(b.id, { agentId: other.id })
  send(b, '问', { agent: other })
  assert.deepEqual(new Set(sent()), new Set(['共享一', '共享二', '乙一']))
})

test('取消带入只影响这一次', async () => {
  const one = share('一'); const two = share('二')
  send(a, '问', { excluded: [one.id] })
  assert.deepEqual(sent(), ['二'])
  send(a, '问', { excluded: [one.id, two.id] })
  assert.deepEqual(sent(), [])
  send(a, '问')
  assert.deepEqual(new Set(sent()), new Set(['一', '二']))
})

test('经验放不下时优先带与问题相关的，回答旁如实显示带了哪些', async () => {
  share('核对数据时先列分母。'.repeat(150)); share('写文案要口语化。'.repeat(150))
  send(a, '帮我核对数据的分母')
  assert.equal(sent().length, 1)
  assert.match(sent()[0]!, /分母/)
  await provider.calls[0]!.resolve('回答')
  assert.equal(store.threadDetail(a.id).messages[1]!.provided!.length, 1)
  assert.throws(() => share('长'.repeat(2001)), code('experience_too_long'))
})

const revocations: [string, (id: string) => void][] = [
  ['删除', (id) => store.deleteExperience(id, 1)],
  ['停用', (id) => { store.updateExperience(id, { expectedVersion: 1, enabled: false }) }],
  ['停用后重新启用', (id) => {
    store.updateExperience(id, { expectedVersion: 1, enabled: false })
    store.updateExperience(id, { expectedVersion: 2, enabled: true })
  }],
  ['修改正文', (id) => { store.updateExperience(id, { expectedVersion: 1, text: '改过' }) }],
  ['改为仅另一位成员', (id) => { store.updateExperience(id, { expectedVersion: 1, ownerId: store.createAgent().id }) }],
]
for (const [name, revoke] of revocations) {
  test(`提交前${name}已带入的经验，两处引用它的回答失效，未引用的正常`, async () => {
    const item = share('会被撤销')
    const c = store.createThread({ title: 'C' })
    store.invite(c.id, { agentId: jia.id })
    const turns = [send(a, '问A'), send(b, '问B'), send(c, '问C', { excluded: [item.id] })]
    revoke(item.id)
    engine.sync()
    assert.deepEqual(provider.calls.map((call) => call.signal.aborted), [true, true, false])
    for (const [index, call] of provider.calls.entries()) await call.resolve(`回答${index}`)
    assert.deepEqual(turns.map(status), ['superseded', 'superseded', 'done'])
    assert.equal(store.turn(turns[0]!.id).reason, 'experience_changed')
    assert.equal(stored('回答0') || stored('回答1'), false)
    assert.deepEqual(texts(c), ['问C', '回答2'])
  })
}

test('新增经验不影响在途回答，下一次才带入', async () => {
  const turn = send(a, '问')
  share('新的')
  await provider.calls[0]!.resolve('回答')
  assert.equal(status(turn), 'done')
  assert.deepEqual(provider.calls[0]!.request.experiences, [])
  send(a, '再问')
  assert.deepEqual(sent(), ['新的'])
})

test('编辑或删除经验时版本不符则拒绝', () => {
  const item = share('原文')
  store.updateExperience(item.id, { expectedVersion: 1, text: '新文' })
  assert.throws(() => store.updateExperience(item.id, { expectedVersion: 1, text: 'x' }), code('version_conflict'))
  assert.throws(() => store.deleteExperience(item.id, 1), code('version_conflict'))
})

test('回答旁展示实际提供的经验，之后改动或删除不会显示成别的内容', async () => {
  const kept = share('不变'); const edited = share('原文'); const removed = share('删掉', jia.id)
  send(a, '问')
  await provider.calls[0]!.resolve('回答')
  store.updateExperience(edited.id, { expectedVersion: 1, text: '新文' })
  store.deleteExperience(removed.id, 1)
  const [question, answer] = store.threadDetail(a.id).messages
  assert.equal(question!.provided, null)
  assert.deepEqual(answer!.provided, [
    { id: kept.id, shared: true, state: 'same', text: '不变' },
    { id: edited.id, shared: true, state: 'changed', text: null },
    { id: removed.id, shared: false, state: 'deleted', text: null },
  ])
  assert.equal(stored('删掉') || stored('原文'), false)
})

test('删除讨论：派生经验默认删除，选择保留的断开来源；清单不符则拒绝', async () => {
  send(a, '反馈')
  await provider.calls[0]!.resolve('总结')
  const [question, answer] = store.threadDetail(a.id).messages
  const drop = share('随讨论删除', null, question!.id)
  const keep = share('保留下来', jia.id, answer!.id)
  const unrelated = share('无关')
  assert.throws(() => store.deleteThread(a.id, [{ ...ref(drop), keep: false }]), code('experiences_changed'))
  assert.equal(texts(a).length, 2)

  const turnA = send(a, '在途')
  const turnB = send(b, '问B')
  store.deleteThread(a.id, [{ ...ref(drop), keep: false }, { ...ref(keep), keep: true }])
  engine.sync()
  await provider.calls[1]!.resolve('迟到')
  assert.throws(() => store.turn(turnA.id), code('turn_not_found'))
  assert.equal(store.turn(turnB.id).reason, 'experience_changed')
  assert.throws(() => store.thread(a.id), code('thread_not_found'))
  for (const text of ['反馈', '总结', '在途', '迟到', '随讨论删除']) assert.equal(stored(text), false, text)
  assert.deepEqual(store.listExperiences().map((item) => item.id), [unrelated.id, keep.id])
  const { sourceThreadId, sourceMessageId, sourceDeleted, version } = store.experience(keep.id)
  assert.deepEqual([sourceThreadId, sourceMessageId, sourceDeleted, version], [null, null, 1, 2])
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('删除成员：个人经验一并删除，共享经验和历史署名保留，同名新成员不继承', async () => {
  const personal = share('甲的方法', jia.id); share('共享')
  store.updateAgent(jia.id, { expectedVersion: 1, instructions: '私有说明' })
  send(a, '问')
  await provider.calls[0]!.resolve('回答')
  const pending = send(b, '在途')
  assert.throws(() => store.deleteAgent(jia.id, []), code('experiences_changed'))
  store.deleteAgent(jia.id, [ref(personal)])
  engine.sync()
  await provider.calls[1]!.resolve('迟到')
  assert.equal(status(pending), 'superseded')
  assert.equal(stored('迟到') || stored('甲的方法') || stored('私有说明'), false)
  assert.deepEqual(store.listAgents(), [])
  assert.deepEqual(store.threadDetail(a.id).members, [])
  assert.equal(store.threadDetail(a.id).messages[1]!.author, '甲')
  assert.throws(() => store.invite(a.id, { agentId: jia.id }), code('agent_not_found'))
  assert.throws(() => share('给已删除成员', jia.id), code('agent_not_found'))

  const namesake = store.createAgent({ name: '甲' })
  store.invite(a.id, { agentId: namesake.id })
  send(a, '新问题', { agent: namesake })
  assert.deepEqual(sent(), ['共享'])
  assert.deepEqual(provider.calls.at(-1)!.request.history.map((item) => [item.author, item.own]), [[null, false], ['甲', false]])
})

test('移出讨论保留个人经验；归档使在途回答作废，恢复后可继续', async () => {
  share('甲的方法', jia.id)
  const turn = send(a, '问')
  store.setArchived(a.id, true)
  engine.sync()
  await provider.calls[0]!.resolve('迟到')
  assert.deepEqual([status(turn), store.turn(turn.id).reason], ['superseded', 'thread_archived'])
  assert.throws(() => send(a, '再问'), code('thread_archived'))
  assert.throws(() => store.invite(a.id), code('thread_archived'))
  assert.equal(store.listExperiences().length, 1)
  store.setArchived(a.id, false)
  store.removeMember(a.id, jia.id)
  store.invite(a.id, { agentId: jia.id })
  send(a, '再问')
  assert.deepEqual(sent(), ['甲的方法'])
})

test('失败或作废的回答若带有用量，照样记录，但不留下正文', async () => {
  const usage = { input: 7, output: 3 }
  const results: (() => ModelResult)[] = [
    () => { throw new ProviderError('content_filtered', usage) },
    () => ({ text: '作废的回答', usage }),
  ]
  const gate = Promise.withResolvers<void>()
  engine = new Engine(store, { complete: async () => { const result = results.shift()!; await gate.promise; return result() } })
  const failed = send(a, '问题A')
  const dropped = send(b, '问题B')
  store.stopTurn(dropped.id)
  gate.resolve()
  await settle()
  assert.deepEqual([store.turn(failed.id).reason, status(dropped)], ['content_filtered', 'stopped'])
  const rows = db.prepare('SELECT input_tokens AS input, output_tokens AS output FROM runs').all().map((row) => ({ ...row }))
  assert.deepEqual(rows, [usage, usage])
  assert.equal(stored('作废的回答'), false)
})

// ---- 停下和插话 ----

test('停下时保留已经说出的部分，之后迟到的完整回答不入库', async () => {
  const turn = send(a, '问题')
  provider.all[0]!.stream('说到一')
  provider.all[0]!.stream('半')
  assert.deepEqual(store.drafts().map((item) => item.text), ['说到一半'])
  store.stopTurn(turn.id)
  engine.sync()
  await provider.calls[0]!.resolve('说到一半，以及后面的内容')
  assert.deepEqual(store.threadDetail(a.id).messages.map((item) => [item.text, item.kind]), [['问题', 'chat'], ['说到一半', 'partial']])
  assert.deepEqual(store.drafts(), [])
  assert.equal(stored('后面的内容'), false)

  send(a, '接着说')
  assert.deepEqual(provider.calls[1]!.request.history.map((item) => [item.text, item.cut]), [['问题', false], ['说到一半', true]])
})

test('插话保留已经说出的部分；改背景则整段作废', async () => {
  send(a, '第一问')
  provider.all[0]!.stream('先说一点')
  send(a, '第二问')
  assert.deepEqual(texts(a), ['第一问', '先说一点', '第二问'])
  provider.all[1]!.stream('作废的部分')
  store.updateBackground(a.id, { expectedVersion: store.thread(a.id).turnVersion, background: '新' })
  assert.deepEqual(texts(a), ['第一问', '先说一点', '第二问'])
  assert.equal(stored('作废的部分'), false)
})

// ---- 多人自动接话 ----

/** 回应最近一次打分请求。pick 给选中的人满分、其他人零分，over 给所有人零分。 */
const decide = (value: string | ((ids: string[]) => object)) => {
  const last = provider.all.findLast((item) => item.call.kind === 'decide')!
  return last.resolve(typeof value === 'string' ? value : JSON.stringify(value(last.call.kind === 'decide' ? last.call.request.candidates.map((item) => item.id) : [])))
}
const pick = (id: string, text = '请说') => (ids: string[]) => ({ scores: Object.fromEntries(ids.map((item) => [item, { score: item === id ? 4 : 0, text }])) })
const over = pick('')
const kinds = () => provider.all.map((item) => item.call.kind)

test('自动接话：第二位看得到前一位的回答，经验各带各的，主持人结束后等用户', async () => {
  const yi = store.invite(a.id, { name: '乙', intro: '负责挑刺' })
  share('甲的方法', jia.id); share('乙的方法', yi.id)
  const turn = sendAuto(a, '问题')
  assert.deepEqual(kinds(), ['decide'])
  await decide(pick('m1'))
  assert.deepEqual(sent(), ['甲的方法'])
  await provider.calls[0]!.resolve('甲的回答')
  const second = provider.all.at(-1)!.call
  assert.equal(second.kind, 'decide')
  // 刚说完的甲不再是候选。
  assert.deepEqual(second.kind === 'decide' && second.request.candidates.map((item) => item.name), ['乙'])
  await decide(pick('m1', '核对一下'))
  const { request } = provider.calls[1]!
  assert.deepEqual([request.replies.map((item) => item.text), request.handoff, request.experiences], [['甲的回答'], '核对一下', ['乙的方法']])
  await provider.calls[1]!.resolve('乙的补充')
  await decide(over)
  assert.equal(status(turn), 'done')
  assert.deepEqual(texts(a), ['问题', '甲的回答', '乙的补充'])
  assert.equal(store.threadDetail(a.id).messages[2]!.note, '核对一下')
})

test('自动接话：最多三次发言；中途停止后不再安排下一位', async () => {
  store.invite(a.id, { name: '乙' })
  const turn = sendAuto(a, '问题')
  for (let index = 0; index < 3; index++) {
    await decide(pick('m1'))
    await provider.calls[index]!.resolve(`回答${index}`)
  }
  assert.equal(status(turn), 'done')
  assert.equal(kinds().filter((kind) => kind === 'decide').length, 3)

  const next = sendAuto(a, '再问')
  await decide(pick('m1'))
  store.stopTurn(next.id)
  engine.sync()
  const before = provider.all.length
  await provider.calls.at(-1)!.resolve('迟到')
  assert.equal(provider.all.length, before)
  assert.equal(stored('迟到'), false)
})

test('自动接话：主持人的提问显示为消息；选人结果不合格时请第一位回答，已有回答则到此为止', async () => {
  store.invite(a.id, { name: '乙' })
  let turn = sendAuto(a, '问题')
  await decide((ids) => ({ ...over(ids), question: '比较哪个时间段？' }))
  assert.deepEqual([status(turn), store.threadDetail(a.id).messages[1]!.kind], ['done', 'host'])

  turn = sendAuto(a, '去年')
  await decide('不是 JSON')
  assert.equal(provider.calls[0]!.request.agentName, '甲')
  assert.equal(provider.calls[0]!.request.history.at(-1)!.host, true)
  await provider.calls[0]!.resolve('回答')
  await provider.all.at(-1)!.reject()
  assert.equal(status(turn), 'done')
  assert.deepEqual(texts(a), ['问题', '比较哪个时间段？', '去年', '回答'])
})

test('选人期间候选有变化时，代号仍按发出时的对应；选中的人不能用就换第一位', async () => {
  const profile = { id: 'ext', provider: '外部', model: 'ext', label: '外部', disclosure: { version: '1', scope: '', text: '', links: [] } }
  store = new Store(db, [...SIMULATED_MODELS, profile])
  engine = new Engine(store, provider)
  const yi = store.invite(a.id, { name: '乙' })
  store.invite(a.id, { name: '丙' })
  sendAuto(a, '问题')
  // 乙换成还没确认过的供应商，不再是候选。
  store.updateAgent(yi.id, { expectedVersion: 1, modelId: 'ext' })
  await decide(pick('m3'))
  assert.equal(provider.calls[0]!.request.agentName, '丙')
  store.updateAgent(yi.id, { expectedVersion: 2, modelId: 'sim-brief' })
  sendAuto(a, '再问')
  store.updateAgent(yi.id, { expectedVersion: 3, modelId: 'ext' })
  await decide(pick('m2'))
  assert.equal(provider.calls[1]!.request.agentName, '甲')
})

test('只有一位成员或点名时不经过主持人', async () => {
  sendAuto(a, '问题')
  assert.deepEqual(kinds(), ['reply'])
  await provider.calls[0]!.resolve('回答')
  store.invite(a.id, { name: '乙' })
  send(a, '甲来说')
  assert.deepEqual(kinds(), ['reply', 'reply'])
})

// ---- 自动形成经验 ----

/** 答完一问，再到该总结的时候。返回总结请求。 */
async function reflect(thread: Thread) {
  store.requestReflection(thread.id)
  engine.sync()
  const last = provider.all.at(-1)!
  assert.equal(last.call.kind, 'reflect')
  return { request: last.call.kind === 'reflect' ? last.call.request : undefined!, resolve: last.resolve, reject: last.reject }
}
const lesson = (change: object = {}) => ({ who: 'm1', text: '先确认需求再谈技术', when: '讨论产品时', source: 's3', replaces: null, ...change })

async function corrected() {
  send(a, '帮我想方向')
  await provider.calls.at(-1)!.resolve('先选技术栈')
  send(a, '下次先别谈技术')
  await provider.calls.at(-1)!.resolve('好的')
}

test('讨论安静一段时间后自动总结：看得到前后文，经验记下来源，下次带入', async () => {
  store = new Store(db, undefined, 20)
  engine = new Engine(store, provider)
  await corrected()
  assert.equal(kinds().includes('reflect'), false)
  await new Promise((resolve) => setTimeout(resolve, 60))
  const { call } = provider.all.at(-1)!
  assert.ok(call.kind === 'reflect')
  assert.deepEqual(call.request.messages.map((item) => [item.id, item.author, item.text, item.fresh]), [
    ['s1', null, '帮我想方向', true], ['s2', '甲', '先选技术栈', true], ['s3', null, '下次先别谈技术', true], ['s4', '甲', '好的', true],
  ])
  await provider.all.at(-1)!.resolve(JSON.stringify({ learned: [lesson()] }))
  const [item] = store.describeExperiences()
  assert.deepEqual([item!.text, item!.ownerId, item!.origin, item!.sourceThreadId, item!.sourceText], ['先确认需求再谈技术', jia.id, 'auto', a.id, '下次先别谈技术'])
  assert.equal(store.threadDetail(a.id).reflections[0]!.learned, 1)
  send(b, '新讨论')
  assert.deepEqual(sent(), ['适用条件：讨论产品时\n先确认需求再谈技术'])
  // 没有新内容就不再总结。
  assert.throws(() => store.requestReflection(a.id), code('nothing_new'))
})

test('来源不是用户的新消息、归属不明或重复的条目都不保存', async () => {
  share('已有的做法')
  await corrected()
  const { resolve } = await reflect(a)
  await resolve(JSON.stringify({ learned: [
    lesson({ source: 's2' }), lesson({ source: 's99' }), lesson({ who: 'm9' }), lesson({ text: '已有的做法。', when: '' }), lesson({ text: ' ' }), '乱写',
    lesson({ who: 'all', text: '有效的一条' }),
  ] }))
  assert.deepEqual(store.listExperiences().map((item) => item.text), ['已有的做法', '有效的一条'])
})

test('新经验取代旧的自动经验，在途回答不受影响；撤回新的，旧的恢复。用户写的不会被取代', async () => {
  await corrected()
  await (await reflect(a)).resolve(JSON.stringify({ learned: [lesson({ text: '旧做法' })] }))
  share('用户写的', jia.id)
  send(a, '改一下')
  await provider.calls.at(-1)!.resolve('好')
  const { request, resolve } = await reflect(a)
  assert.deepEqual(request.known.map((item) => [item.text, item.replaceable]), [['旧做法', true], ['用户写的', false]])
  assert.deepEqual(request.messages.map((item) => item.fresh), [false, false, false, false, true, true])
  const turnB = send(b, '在途')
  await resolve(JSON.stringify({ learned: [lesson({ text: '新做法', source: 's5', replaces: 'e1' }), lesson({ text: '另一条', source: 's5', replaces: 'e2' })] }))
  await provider.calls.at(-1)!.resolve('回答B')
  assert.equal(status(turnB), 'done')
  send(b, '问')
  assert.equal(sent().some((item) => item.includes('旧做法')), false)
  assert.equal(sent().some((item) => item.includes('用户写的')), true)
  const fresh = store.listExperiences().find((item) => item.text === '新做法')!
  store.deleteExperience(fresh.id, fresh.version)
  send(b, '再问')
  assert.equal(sent().some((item) => item.includes('旧做法')), true)
})

test('早先整段存下的回答不会被自动取代，但会指出同一处已有提炼后的经验', async () => {
  await corrected()
  const [, answer, , after] = store.threadDetail(a.id).messages
  const raw = store.createExperience({ text: after!.text, ownerId: jia.id, sourceMessageId: after!.id })
  store.createExperience({ text: '改过的说法', ownerId: jia.id, sourceMessageId: answer!.id })
  const { request, resolve } = await reflect(a)
  assert.deepEqual(request.known.map((item) => [item.text, item.raw, item.replaceable]), [['好的', true, false], ['改过的说法', false, false]])
  await resolve(JSON.stringify({ learned: [lesson({ replaces: 'e1' })] }))
  const learned = store.listExperiences().find((item) => item.origin === 'auto')!
  assert.deepEqual(store.describeExperiences().map((item) => [item.text, item.replacedBy, item.refinedBy]), [
    ['好的', null, learned.id], ['改过的说法', null, null], [learned.text, null, null],
  ])
  // 归属不覆盖原来那位成员的，不能当作替代。
  const yi = store.createAgent({ name: '乙' })
  store.updateExperience(learned.id, { expectedVersion: 1, ownerId: yi.id })
  assert.equal(store.describeExperiences().find((item) => item.id === raw.id)!.refinedBy, null)
  store.updateExperience(learned.id, { expectedVersion: 2, ownerId: null })
  assert.equal(store.describeExperiences().find((item) => item.id === raw.id)!.refinedBy, learned.id)
  store.updateExperience(raw.id, { expectedVersion: 1, enabled: false })
  assert.equal(store.experience(raw.id).enabled, 0)
})

test('总结失败后自动再试，次数有限；余额不足这类失败不重试', async () => {
  const retryNow = () => { db.exec('UPDATE threads SET reflect_at = 1 WHERE reflect_at IS NOT NULL'); engine.sync() }
  const reflections = () => provider.all.filter((item) => item.call.kind === 'reflect')
  // 内容超出一次总结的篇幅，新消息不改变这一批的范围。
  send(a, '长'.repeat(13_000))
  await provider.calls.at(-1)!.resolve('收到')
  await (await reflect(a)).reject()
  assert.ok(store.nextReflectionAt()! > Date.now())
  for (const count of [2, 3, 4]) {
    retryNow()
    assert.equal(reflections().length, count)
    await reflections().at(-1)!.reject()
  }
  assert.equal(store.nextReflectionAt(), null)
  store.requestReflection(a.id)
  const begun = store.beginReflection(a.id)!
  store.finishReflection(begun.id, { error: 'provider_balance', usage: null })
  assert.equal(store.nextReflectionAt(), null)
  // 有新的讨论后重新开始计。
  await new Promise((resolve) => setTimeout(resolve, 5))
  send(a, '再问')
  await provider.calls.at(-1)!.resolve('答')
  await (await reflect(a)).reject()
  assert.notEqual(store.nextReflectionAt(), null)
})

test('选人失败时直接请问题里提到的成员，没提到就请第一位', async () => {
  const yi = store.invite(a.id, { name: '乙' })
  const turn = sendAuto(a, '乙怎么看')
  await provider.all.at(-1)!.reject()
  assert.equal(provider.calls.at(-1)!.request.agentName, yi.name)
  await provider.calls.at(-1)!.resolve('回答')
  await provider.all.at(-1)!.reject()
  assert.equal(status(turn), 'done')
  sendAuto(a, '都可以说')
  await provider.all.at(-1)!.reject()
  assert.equal(provider.calls.at(-1)!.request.agentName, '甲')
})

test('同样的做法可以扩大到全体成员，或只修正适用情况', () => {
  const request = {
    members: [{ id: 'm1', name: '甲', intro: '' }], messages: [{ id: 's1', author: null, text: '大家都要', fresh: true }], notes: [],
    known: [{ id: 'e1', owner: 'm1', text: '先列分母', condition: '核对时', replaceable: true }],
  }
  const accept = (change: object) => acceptLearned({ learned: [{ who: 'm1', text: '先列分母', when: '核对时', source: 's1', replaces: 'e1', ...change }] }, request)
  assert.deepEqual(accept({}), [])
  assert.deepEqual(accept({ who: 'all' })!.map((item) => [item.owner, item.replaces]), [['all', 'e1']])
  assert.deepEqual(accept({ when: '写报告时' })!.map((item) => [item.condition, item.replaces]), [['写报告时', 'e1']])
  // 反过来，全体成员已有的不必再记到个人名下。
  const shared = { ...request, known: [{ ...request.known[0]!, owner: 'all' }] }
  assert.deepEqual(acceptLearned({ learned: [{ who: 'm1', text: '先列分母', when: '核对时', source: 's1' }] }, shared), [])
})

test('总结期间可以继续提问；成员或讨论被删除时不留下相应的经验', async () => {
  await corrected()
  const { resolve } = await reflect(a)
  send(a, '继续')
  store.deleteAgent(jia.id, [])
  await resolve(JSON.stringify({ learned: [lesson(), lesson({ who: 'all', text: '共享做法' })] }))
  assert.deepEqual(store.listExperiences().map((item) => item.text), ['共享做法'])

  const other = store.invite(b.id, { name: '乙' })
  send(b, '问', { agent: other })
  await provider.calls.at(-1)!.resolve('答')
  const second = await reflect(b)
  store.deleteThread(b.id, [])
  engine.sync()
  await second.resolve(JSON.stringify({ learned: [lesson({ source: 's1', text: '不该留下' })] }))
  assert.equal(stored('不该留下'), false)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('总结期间新一轮也到了该总结的时候，等这次结束后接着总结', async () => {
  store = new Store(db, undefined, 0)
  engine = new Engine(store, provider)
  const reflections = () => provider.all.filter((item) => item.call.kind === 'reflect')
  send(a, '第一问')
  await provider.calls.at(-1)!.resolve('答')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(reflections().length, 1)
  send(a, '总结期间的反馈')
  await provider.calls.at(-1)!.resolve('好')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(reflections().length, 1)
  await reflections()[0]!.resolve('{"learned":[]}')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const { call } = reflections()[1]!
  assert.ok(call.kind === 'reflect')
  assert.deepEqual(call.request.messages.filter((item) => item.fresh).map((item) => item.text), ['总结期间的反馈', '好'])
})

test('新内容一次装不下时分几次总结，用户的话都会送到', async () => {
  const long = '长'.repeat(20_000)
  send(a, long)
  await provider.calls.at(-1)!.resolve('收到')
  send(a, '第二条反馈')
  await provider.calls.at(-1)!.resolve('好')
  const { request, resolve } = await reflect(a)
  assert.deepEqual(request.messages.map((item) => [item.text, item.fresh]), [[long, true]])
  await resolve('{"learned":[]}')
  const { call, resolve: finish } = provider.all.at(-1)!
  assert.ok(call.kind === 'reflect')
  assert.deepEqual(call.request.messages.map((item) => [item.text, item.fresh]), [[long, false], ['收到', true], ['第二条反馈', true], ['好', true]])
  await finish('{"learned":[]}')
  assert.deepEqual(store.threadDetail(a.id).reflections.map((item) => [item.status, item.uptoSeq]), [['done', 1], ['done', 4]])
  assert.equal(store.nextReflectionAt(), null)
})

test('总结失败不影响讨论，内容留到下次再总结', async () => {
  await corrected()
  await (await reflect(a)).resolve('不是 JSON')
  assert.equal(store.threadDetail(a.id).reflections[0]!.status, 'failed')
  await (await reflect(a)).resolve('{"learned":[]}')
  assert.deepEqual(store.threadDetail(a.id).reflections.map((item) => [item.status, item.learned]), [['failed', 0], ['done', 0]])
})

test('成员的经历：参与的讨论、发言次数和带着经验回答的次数', async () => {
  share('做法', jia.id)
  send(a, '问')
  await provider.calls[0]!.resolve('答')
  const { threads, carried } = store.agentHistory(jia.id)
  assert.deepEqual([threads.map((item) => [item.title, item.replies, item.joined]).sort(), carried], [[['核查评审数据', 0, 1], ['研究产品方向', 1, 1]], 1])
  assert.equal(store.describeExperiences()[0]!.uses, 1)
})

// ---- 举手、公共状态和补课 ----

const checks = () => provider.all.filter((item) => item.call.kind === 'check')
const prompt = (call: Call) => chatOf(call)
const RAISE = { deciding: '发布范围', fact: '会丢数据', applies: true, said: false, raise: true, weight: 9, point: '旧设备会丢数据' }
const floor = (thread: Thread) => store.threadDetail(thread.id).floors.at(-1)!.entries

/** 甲在 b 里说过一件事，a 里另有乙和丙。返回 a 的发送。 */
async function twoThreads(question = '数据都没问题吧，那就发布') {
  send(b, '数据核查得怎么样')
  await provider.calls.at(-1)!.resolve('旧设备的数据会丢')
  store.invite(a.id, { name: '乙' })
  return sendAuto(a, question)
}

test('会控没请的成员，因为在别处知道的事主动开口；接着原来的上下文往下写；没有别处经历的不问', async () => {
  const turn = await twoThreads()
  // 乙没参加过别的讨论，知道的不比会控多，所以只问甲。会控和甲同时判断。
  assert.equal(checks().length, 1)
  const before = prompt(provider.all.find((item) => item.call.kind === 'reply')!.call)
  const branch = prompt(checks()[0]!.call)
  assert.deepEqual(branch.slice(0, before.length), before)
  assert.deepEqual(branch[before.length], { role: 'assistant', content: '旧设备的数据会丢' })
  // 会控看不到甲在别处的经历。
  assert.ok(!JSON.stringify(provider.all.find((item) => item.call.kind === 'decide')!.call).includes('旧设备'))

  await decide(pick('m2'))
  await provider.calls.at(-1)!.resolve('乙：可以发布')
  await checks()[0]!.resolve(JSON.stringify(RAISE))
  await decide(over)
  const spoken = provider.all.at(-1)!
  assert.equal(spoken.call.kind, 'speak')
  assert.deepEqual(prompt(spoken.call).slice(0, branch.length), branch)
  assert.match(prompt(spoken.call).at(-1)!.content, /乙：可以发布/)
  spoken.stream('先别')
  await spoken.resolve('先别全量发布')
  await decide(over)
  assert.equal(status(turn), 'done')
  const last = store.threadDetail(a.id).messages.at(-1)!
  assert.deepEqual([last.text, last.author, last.raised, last.becauseId], ['先别全量发布', '甲', 1, b.id])
  assert.deepEqual(floor(a).map((item) => [item.name, item.spoke, item.check?.status]).toSorted(), [['乙', true, undefined], ['甲', true, 'raised']].toSorted())
})

test('没有要说的就保持安静；自相矛盾、不合格、超时和报错都不算举手，也不影响讨论', async () => {
  for (const value of [{ ...RAISE, raise: false }, { ...RAISE, applies: false }, { ...RAISE, said: true }, { ...RAISE, fact: '' }, '不是 JSON', null]) {
    const turn = await twoThreads()
    await decide(pick('m2'))
    await provider.calls.at(-1)!.resolve('回答')
    await decide(over)
    // 会控认为可以结束，但还要等甲判断完。
    assert.equal(status(turn), 'active')
    const check = checks().at(-1)!
    await (value === null ? check.reject() : check.resolve(typeof value === 'string' ? value : JSON.stringify(value)))
    assert.equal(status(turn), 'done')
    assert.equal(provider.all.some((item) => item.call.kind === 'speak'), false)
    assert.equal(floor(a).find((item) => item.name === '甲')!.spoke, false)
    for (const agent of store.threadDetail(a.id).members.slice(1)) store.removeMember(a.id, agent.id)
  }
})

test('会控正好选中还在判断的成员时，等 TA 想起来再开口', async () => {
  await twoThreads()
  await decide(pick('m1'))
  assert.equal(kinds().filter((kind) => kind === 'reply' || kind === 'speak').length, 1)
  await checks()[0]!.resolve(JSON.stringify(RAISE))
  assert.equal(provider.all.at(-1)!.call.kind, 'speak')
})

test('判断后又在依据的讨论里用新经验回答过，发言时一并核对，删掉就作废', async () => {
  const turn = await twoThreads()
  const item = share('判断后才有的经验', jia.id)
  send(b, '再说说', { agent: jia })
  await provider.calls.at(-1)!.resolve('再答一次')
  await checks()[0]!.resolve(JSON.stringify(RAISE))
  await decide(pick('m1'))
  const speak = provider.all.at(-1)!
  assert.equal(speak.call.kind, 'speak')
  assert.match(JSON.stringify(prompt(speak.call)), /判断后才有的经验/)
  store.deleteExperience(item.id, item.version)
  engine.sync()
  assert.equal(speak.signal.aborted, true)
  await speak.resolve('迟到的提醒')
  assert.equal(stored('迟到的提醒'), false)
  assert.equal(status(turn), 'superseded')
})

test('插话、停止、把依据设为不外传或删除后，举手作废，不留下内容', async () => {
  const turn = await twoThreads()
  store.stopTurn(turn.id)
  engine.sync()
  assert.equal(checks()[0]!.signal.aborted, true)
  await checks()[0]!.resolve(JSON.stringify(RAISE))
  assert.equal(stored(RAISE.point), false)

  const next = sendAuto(a, '数据没问题就发布')
  await checks()[1]!.resolve(JSON.stringify(RAISE))
  await decide(pick('m1'))
  assert.equal(provider.all.at(-1)!.call.kind, 'speak')
  store.setSealed(b.id, true)
  engine.sync()
  assert.deepEqual([status(next), store.turn(next.id).reason], ['superseded', 'source_changed'])
  await provider.all.at(-1)!.resolve('迟到的提醒')
  assert.equal(stored('迟到的提醒'), false)
  // 之后不再依据它判断。
  sendAuto(a, '数据没问题就发布')
  assert.equal(checks().length, 2)
  store.deleteThread(b.id, [])
  assert.equal(stored(RAISE.point), false)
})

test('示例讨论与真实讨论互不影响，也不会从示例里学到经验', async () => {
  const demo = store.createDemo()
  assert.equal(store.threadDetail(demo.id).messages.length, 3)
  sendAuto(demo, '周五给所有用户推送升级')
  assert.deepEqual(checks().map((item) => item.call.kind === 'check' && item.call.request.from), ['旧设备迁移排查', '会员页改版'])
  const engineer = store.listAgents().find((agent) => agent.name === '十一')!
  store.invite(a.id, { agentId: engineer.id })
  sendAuto(a, '升级以后旧设备的记录会不会丢')
  assert.equal(checks().length, 2)
})

test('上下文凉了之后，仍带着成员自己的工作说明', () => {
  const demo = store.createDemo()
  sendAuto(demo, '周五给所有用户推送升级')
  assert.match(prompt(checks()[0]!.call)[0]!.content, /从能用的最简单做法说起/)
})

test('专门的决策模型失败时，改由成员所在的供应商打分；第一次使用前要确认', async () => {
  const decider = { id: 'd', provider: '打分', model: 'd', label: '', disclosure: { version: '1', scope: '', text: '', links: [] } }
  store = new Store(db, SIMULATED_MODELS, 90_000, decider)
  const models: string[] = []
  engine = new Engine(store, { complete: (model, ...rest) => { models.push(model); return provider.complete(model, ...rest) } })
  store.invite(a.id, { name: '乙' })
  assert.throws(() => sendAuto(a, '问题'), code('consent_required'))
  store.consent('打分', '1')
  sendAuto(a, '问题')
  await provider.all.at(-1)!.reject()
  assert.deepEqual(models, ['d', 'sim-brief'])
  await decide(pick('m2'))
  assert.equal(provider.calls[0]!.request.agentName, '乙')
})

test('总结时记下事实和决定；成员的话不能算决定；用户确认过的不会被取代', async () => {
  send(a, '周五发布')
  await provider.calls[0]!.resolve('好')
  const first = await reflect(a)
  await first.resolve(JSON.stringify({ learned: [], notes: [
    { kind: 'decision', text: '周五发布', source: 's1', replaces: null }, { kind: 'decision', text: '成员自己定的', source: 's2', replaces: null },
    { kind: 'fact', text: '来源不存在', source: 's9', replaces: null },
  ] }))
  const [note] = store.threadDetail(a.id).notes
  assert.deepEqual(store.threadDetail(a.id).notes.map((item) => [item.kind, item.text]), [['decision', '周五发布']])

  send(a, '改成周六')
  await provider.calls[1]!.resolve('好')
  await (await reflect(a)).resolve(JSON.stringify({ learned: [], notes: [{ kind: 'decision', text: '周六发布', source: 's3', replaces: 'n1' }] }))
  const now = store.threadDetail(a.id).notes
  assert.deepEqual(now.map((item) => item.text), ['周六发布'])
  assert.notEqual(now[0]!.id, note!.id)

  store.confirmNote(now[0]!.id)
  send(a, '再改成周日')
  // 用户确认过的，每位成员每次都看得到。
  assert.deepEqual(provider.calls[2]!.request.confirmed, ['周六发布'])
  await provider.calls[2]!.resolve('好')
  await (await reflect(a)).resolve(JSON.stringify({ learned: [], notes: [{ kind: 'decision', text: '周日发布', source: 's5', replaces: 'n1' }] }))
  assert.deepEqual(store.threadDetail(a.id).notes.map((item) => item.text), ['周六发布', '周日发布'])
  store.deleteNote(now[0]!.id)
  assert.equal(stored('周六发布'), false)
})

test('久睡的成员醒来只看要点和最近几条；没记成要点的内容仍给原文；一直在的成员照旧', async () => {
  const yi = store.invite(a.id, { name: '乙' })
  const long = '长'.repeat(1500)
  for (let index = 0; index < 4; index++) {
    send(a, `第${index}段${long}`)
    await provider.calls.at(-1)!.resolve(`答${index}`)
  }
  const wake = () => { send(a, '乙来说', { agent: yi }); return provider.calls.at(-1)!.request }
  assert.equal(wake().catchup, null)
  await provider.calls.at(-1)!.reject()
  await (await reflect(a)).resolve(JSON.stringify({ learned: [], notes: [{ kind: 'fact', text: '要点一', source: 's1', replaces: null }] }))
  const { catchup, history } = wake()
  assert.deepEqual(catchup?.notes, ['事实：要点一'])
  assert.ok(catchup!.missed > 0 && catchup!.missed + history.length === store.threadDetail(a.id).messages.length - 1)
  send(a, '甲来说')
  assert.equal(provider.calls.at(-1)!.request.catchup, null)
})

/** 甲已举手，乙还在说。 */
async function raisedWhileOtherSpeaks() {
  const turn = await twoThreads()
  await decide(pick('m2'))
  await checks()[0]!.resolve(JSON.stringify(RAISE))
  return { turn, finish: async () => { await provider.calls.at(-1)!.resolve('乙说完了'); await decide(over) } }
}
const revoked: [string, () => void][] = [
  ['删除依据的讨论', () => store.deleteThread(b.id, [])],
  ['依据的讨论设为不外传', () => { store.setSealed(b.id, true) }],
  ['改动依据讨论的公告', () => { store.updateBackground(b.id, { expectedVersion: store.thread(b.id).turnVersion, background: '问题已修复' }) }],
  ['在依据的讨论里写下新要点', () => { store.addNote(b.id, '问题已修复') }],
  ['删除依据讨论里的要点', () => store.deleteNote(store.threadDetail(b.id).notes[0]!.id)],
  ['改动这位成员的工作说明', () => { store.updateAgent(jia.id, { expectedVersion: 1, instructions: '新的说明' }) }],
  ['删除用到的经验', () => { const [item] = store.listExperiences(); store.deleteExperience(item!.id, item!.version) }],
  ['停用用到的经验', () => { const [item] = store.listExperiences(); store.updateExperience(item!.id, { expectedVersion: item!.version, enabled: false }) }],
]
for (const [name, change] of revoked) {
  test(`${name}后，已经举手或正在判断的都作废，别人的发言不受影响`, async () => {
    share('甲的经验', jia.id)
    store.addNote(b.id, '旧设备的要点')
    const { turn, finish } = await raisedWhileOtherSpeaks()
    change()
    engine.sync()
    assert.equal(stored(RAISE.point), false)
    await finish()
    assert.equal(status(turn), 'done')
    assert.deepEqual(texts(a).at(-1), '乙说完了')
    assert.equal(provider.all.some((item) => item.call.kind === 'speak'), false)
  })
}

test('会控已说结束、只等成员判断时，用到的经验被删，讨论正常收尾', async () => {
  const item = share('甲的经验', jia.id)
  const turn = await twoThreads()
  await decide(pick('m2'))
  await provider.calls.at(-1)!.resolve('乙说完了')
  await decide(over)
  assert.equal(status(turn), 'active')
  store.deleteExperience(item.id, item.version)
  engine.sync()
  assert.equal(status(turn), 'done')
  await checks()[0]!.resolve(JSON.stringify(RAISE))
  assert.equal(stored(RAISE.point), false)
})
