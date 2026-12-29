import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { beforeEach, test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import { Engine } from './engine.ts'
import type { ModelRequest } from '../core/request.ts'
import { ProviderError, type ModelResult, type Provider } from './provider.ts'
import { openDatabase } from './schema.ts'
import { AppError, Store, type Agent, type ExperienceRef, type Thread } from './store.ts'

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

/** 按预览发送：适用的经验默认全部带入，可指定取消哪些或直接给出引用。 */
function send(thread: Thread, text: string, options: { excluded?: string[]; experiences?: ExperienceRef[]; operationId?: string; agent?: Agent; retryOf?: string; lastSeq?: number } = {}) {
  const agent = store.agent((options.agent ?? jia).id)
  const experiences = options.experiences ?? store.listExperiences()
    .filter((item) => item.enabled && (item.ownerId ?? agent.id) === agent.id && !options.excluded?.includes(item.id))
    .map(({ id, version }) => ({ id, version }))
  const turn = store.createTurn(thread.id, {
    experiences,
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
  assert.throws(() => store.createTurn(a.id, { operationId: '1', expectedVersion: stale, expectedLastSeq: 0, targets, experiences: [], text: '问' }), code('version_conflict'))
  assert.throws(() => store.updateBackground(a.id, { expectedVersion: stale, background: 'x' }), code('version_conflict'))
  store.updateAgent(jia.id, { expectedVersion: 1, modelId: 'sim-detailed' })
  const now = store.thread(a.id).turnVersion
  assert.throws(() => store.createTurn(a.id, { operationId: '2', expectedVersion: now, expectedLastSeq: 0, targets, experiences: [], text: '问' }), code('agent_changed'))
  assert.deepEqual(texts(a), [])
})

test('必须指定一位讨论内的成员', () => {
  const outsider = store.createAgent()
  assert.throws(() => send(a, '问', { agent: outsider }), code('not_a_member'))
  const base = { experiences: [], operationId: 'x', expectedLastSeq: 0, expectedVersion: store.thread(a.id).turnVersion, text: '问' }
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

// ---- 经验 ----

const share = (text: string, ownerId: string | null = null, sourceMessageId?: string) =>
  store.createExperience({ text, ownerId, ...(sourceMessageId ? { sourceMessageId } : {}) })
const ref = ({ id, version }: ExperienceRef) => ({ id, version })
const sent = () => provider.calls.at(-1)!.request.experiences

test('五条混合范围经验：发送清单与真实输入一致，新成员只收到共享项', () => {
  const other = store.createAgent({ name: '乙' })
  share('共享一'); share('甲一', jia.id); share('共享二'); share('乙一', other.id)
  store.createExperience({ text: '甲二', condition: '核对数据时', ownerId: jia.id })
  const plan = (agent: Agent) => store.preview(a.id, { agentId: agent.id, text: '问' }).experiences.map((item) => item.text)

  assert.deepEqual(plan(jia), ['共享一', '共享二', '甲一', '甲二'])
  send(a, '问')
  assert.deepEqual(sent(), ['共享一', '共享二', '甲一', '适用条件：核对数据时\n甲二'])

  const fresh = store.invite(a.id)
  assert.deepEqual(plan(fresh), ['共享一', '共享二'])
  send(a, '问', { agent: fresh })
  assert.deepEqual(sent(), ['共享一', '共享二'])

  store.invite(b.id, other.id)
  send(b, '问', { agent: other })
  assert.deepEqual(sent(), ['共享一', '共享二', '乙一'])
})

test('取消带入只影响这一次，全部取消时不提供任何经验', async () => {
  const one = share('一'); const two = share('二')
  const plan = store.preview(a.id, { agentId: jia.id, text: '问', excluded: [one.id] })
  assert.deepEqual(plan.experiences.map((item) => item.selected), [false, true])
  send(a, '问', { excluded: [one.id] })
  assert.deepEqual(sent(), ['二'])
  send(a, '问', { excluded: [one.id, two.id] })
  assert.deepEqual(sent(), [])
  send(a, '问')
  assert.deepEqual(sent(), ['一', '二'])
})

test('经验合计超限时拒绝发送，由用户取舍，不截断', () => {
  const long = share('长'.repeat(1500)); share('短'.repeat(600))
  const over = store.preview(a.id, { agentId: jia.id, text: '问' })
  assert.match(over.problem!, /超过上限/)
  assert.deepEqual([over.experiences.length, over.experienceTokens], [2, 2100])
  assert.throws(() => send(a, '问'), code('too_many_experiences'))
  assert.deepEqual(texts(a), [])
  assert.equal(store.preview(a.id, { agentId: jia.id, text: '问', excluded: [long.id] }).problem, null)
  assert.throws(() => share('长'.repeat(2001)), code('experience_too_long'))
})

test('经验占用输入预算，历史相应减少', async () => {
  send(a, '旧'.repeat(7000))
  await provider.calls[0]!.reject()
  assert.equal(store.preview(a.id, { agentId: jia.id, text: '问' }).historyCount, 1)
  const item = share('长'.repeat(1500))
  assert.equal(store.preview(a.id, { agentId: jia.id, text: '问' }).historyCount, 0)
  assert.equal(store.preview(a.id, { agentId: jia.id, text: '问', excluded: [item.id] }).historyCount, 1)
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
    store.invite(c.id, jia.id)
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

test('确认之后经验有改动、停用或不属于该成员时拒绝发送', () => {
  const item = share('原文')
  store.updateExperience(item.id, { expectedVersion: 1, text: '新文' })
  assert.throws(() => send(a, '问', { experiences: [ref(item)] }), code('experience_changed'))
  const off = store.updateExperience(item.id, { expectedVersion: 2, enabled: false })
  assert.throws(() => send(a, '问', { experiences: [ref(off)] }), code('experience_changed'))
  const others = share('别人的', store.createAgent().id)
  assert.throws(() => send(a, '问', { experiences: [ref(others)] }), code('experience_changed'))
  assert.deepEqual(texts(a), [])
  assert.throws(() => store.updateExperience(item.id, { expectedVersion: 1, text: 'x' }), code('version_conflict'))
  assert.throws(() => store.deleteExperience(item.id, 1), code('version_conflict'))
})

test('同一操作编号换了带入清单视为另一次发送', () => {
  const item = share('一')
  const first = send(a, '问', { operationId: 'op' })
  assert.equal(send(a, '问', { operationId: 'op' }).id, first.id)
  assert.throws(() => send(a, '问', { operationId: 'op', excluded: [item.id] }), code('operation_reused'))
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
  assert.throws(() => store.invite(a.id, jia.id), code('agent_not_found'))
  assert.throws(() => share('给已删除成员', jia.id), code('agent_not_found'))

  const namesake = store.createAgent({ name: '甲' })
  store.invite(a.id, namesake.id)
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
  store.invite(a.id, jia.id)
  send(a, '再问')
  assert.deepEqual(sent(), ['甲的方法'])
})

test('试用记录区分邀请新旧成员和经验归属，不含任何正文，删除讨论后仍在', async () => {
  share('私密正文', jia.id); share('共享正文')
  const c = store.createThread({ title: '私密标题' })
  store.invite(c.id)
  store.invite(c.id, jia.id)
  send(c, '私密问题')
  await provider.calls[0]!.resolve('私密回答')
  store.deleteThread(c.id, [])
  const events = store.trialEvents().filter((event) => event.threadId === c.id)
  assert.deepEqual(events.map((event) => event.kind), ['invited', 'invited', 'sent', 'answered'])
  const pick = ({ isNew, personal, shared, choicesWithPersonal }: Record<string, unknown>) => [isNew, personal, shared, choicesWithPersonal]
  assert.deepEqual(pick(events[0]!.data), [true, 0, 1, 1])
  assert.deepEqual(pick(events[1]!.data), [false, 1, 1, 1])
  assert.deepEqual([events[2]!.data.shared, events[2]!.data.personal], [1, 1])
  assert.doesNotMatch(JSON.stringify(store.trialEvents()), /私密|共享正文/)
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
