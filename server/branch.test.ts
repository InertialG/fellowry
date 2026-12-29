import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { ABSORB, PARALLEL, SILENT } from '../core/trunk.ts'
import { Engine } from './engine.ts'
import { chatOf, ProviderError, type Call, type Provider } from './provider.ts'
import { openDatabase } from './schema.ts'
import { Store, type Room } from './store.ts'

type Reply = string | Error | Promise<string>
let store: Store
let engine: Engine
let calls: Call[]
/** 按要做的事给出结果。默认：会控请第一位，其他人不开口。 */
let answer: (call: Call, onText?: (text: string) => void) => Reply | undefined
let operation = 0

const quiet = (extra: object = {}) => JSON.stringify({ thought: '没什么', source: '', said: false, speak: false, weight: 0, point: '', hold: '与我无关', ...extra })
const raise = (point: string, extra: object = {}) => quiet({ thought: point, fact: '旧设备升级会丢数据', breaks: '会出错', speak: true, weight: 8, point, hold: '', ...extra })
const scores = (...values: number[]) => JSON.stringify({ scores: Object.fromEntries(values.map((score, index) => [`m${index + 1}`, { score, text: '' }])), question: '' })
const lastOf = (call: Call) => chatOf(call).at(-1)!.content
const nameOf = (call: Call) => /你是「(.+?)」/.exec(chatOf(call)[0]!.content)?.[1]

beforeEach(() => {
  store = new Store(openDatabase(':memory:'))
  calls = []
  answer = () => undefined
  const provider: Provider = {
    async complete(_model, call, signal, onText) {
      calls.push(call)
      const custom = answer(call, onText)
      const value = custom instanceof Promise
        ? await Promise.race([custom, new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))])
        : custom
      if (value instanceof Error) throw value
      const text = value ?? { judge: quiet(), record: '{"add":[],"drop":[]}', fold: '笔记', speak: `${nameOf(call)}的回答`, decide: '' }[call.kind]
      return { text: text || decideFirst(call), usage: { input: 100, cached: 90, output: 5 } }
    },
  }
  engine = new Engine(store, provider)
})
/** 还没人说过就请第一位，之后结束。 */
const decideFirst = (call: Call) => call.kind === 'decide' ? scores(...call.request.candidates.map((_, index) => (call.request.replies.length === 0 && index === 0 ? 4 : 0))) : ''

const open = (title: string, ...names: string[]) => store.createRoom({ title, members: names.map((name) => {
  const known = store.agents().find((item) => item.name === name)
  return known ? { agentId: known.id } : { name }
}) })
const idOf = (name: string) => store.agents().find((item) => item.name === name)!.id
const begin = (room: Room, text: string, target?: string, wide = false) => {
  engine.stop(room.id, 'superseded')
  return engine.start(store.say(room.id, { operationId: `${++operation}`, text, ...(target ? { targetId: idOf(target) } : {}), wide }))
}
const say = async (...input: Parameters<typeof begin>) => { begin(...input); await engine.idle(); await pause(1) }
/** 让这几位先在别处知道一件事，举手才有依据。 */
const teach = async (...names: string[]) => { for (const name of names) await say(open(`${name}的事`, name), '旧设备升级会丢数据'); calls = [] }
const said = (room: Room) => store.posts(room.id).map((item) => `${item.author ?? '用户'}：${item.text}`)
const forks = (room: Room, name: string) => store.detail(room.id).forks.filter((item) => item.agentId === idOf(name))
const gate = () => Promise.withResolvers<string>()

test('在一个讨论里知道的事，在另一个讨论里会带着；没点名也能自己开口，并说得出来源', async () => {
  await say(open('迁移', '乙'), '旧设备升级会丢数据')
  const release = open('发布', '甲', '乙')
  answer = (call) => (call.kind === 'judge' && nameOf(call) === '乙' && chatOf(call).some((item) => item.content.includes('丢数据')) ? raise('会丢数据', { source: '迁移' }) : undefined)
  await say(release, '周五推送给所有人')
  assert.deepEqual(said(release), ['用户：周五推送给所有人', '甲：甲的回答', '乙：乙的回答'])
  assert.match(lastOf(calls.findLast((call) => call.kind === 'speak')!), /甲：甲的回答[\s\S]*〔发言〕说出你自己想到的这件事：会丢数据/)
  const [judge, speak] = forks(release, '乙')
  assert.deepEqual([judge!.status, speak!.status, store.room(speak!.sourceRoomId!).title], ['raised', 'merged', '迁移'])
  // 会控看不到成员在别处知道的事。
  assert.ok(calls.filter((call) => call.kind === 'decide').every((call) => !JSON.stringify(call).includes('丢数据')))
})

test('没开口的一支丢掉，主干不变，没读进去的下次再给；开口后才并回', async () => {
  const room = open('讨论', '甲', '乙')
  await say(room, '第一句')
  assert.deepEqual([store.trunk(idOf('甲')).length, store.trunk(idOf('乙')).length], [1, 0])
  assert.deepEqual(forks(room, '乙').map((item) => [item.status, item.thought, item.hold]), [['quiet', '没什么', '与我无关']])
  await say(room, '第二句', '乙')
  const input = store.trunk(idOf('乙'))[0]!.input
  assert.match(input, /用户：第一句\n甲：甲的回答\n用户：第二句/)
  await say(room, '第三句', '乙')
  const [first, second] = calls.filter((call) => call.kind === 'speak' && nameOf(call) === '乙').map(chatOf)
  assert.deepEqual(second!.slice(0, first!.length), first)
  assert.ok(!lastOf(calls.findLast((call) => call.kind === 'speak')!).includes('第一句'))
})

test('一直不开口的成员，读到的内容攒多了就并回，不再每次重读', async () => {
  const room = open('讨论', '甲', '乙')
  await say(room, '长'.repeat(ABSORB))
  assert.deepEqual([forks(room, '乙')[0]!.absorbed, store.trunk(idOf('乙')).length], [1, 1])
  await say(room, '下一句')
  assert.ok(!lastOf(calls.findLast((call) => call.kind === 'judge')!).includes('长'))
})

test('一直不开口的成员，记忆太长时也会自动整理', async () => {
  const room = open('讨论', '甲', '乙')
  answer = (call) => (call.kind === 'fold' ? `${nameOf(call)}的笔记` : undefined)
  for (let index = 0; index < 40 && !store.trunk(idOf('乙')).some((item) => item.kind === 'note'); index++) await say(room, '长'.repeat(ABSORB * 4))
  assert.equal(store.trunk(idOf('乙'))[0]!.output, '乙的笔记')
})

test('同一位成员同时在两个讨论里说话：互不影响，先后并回，并注明当时还不知道', async () => {
  const [a, b] = [open('A', '甲'), open('B', '甲')]
  const gates = { A: gate(), B: gate() }
  answer = (call) => (call.kind === 'speak' ? gates[lastOf(call).includes('「A」') ? 'A' : 'B'].promise : undefined)
  begin(a, '问A'); begin(b, '问B')
  gates.B.resolve('答B'); await pause(1); gates.A.resolve('答A')
  await engine.idle()
  assert.deepEqual([said(a)[1], said(b)[1]], ['甲：答A', '甲：答B'])
  const trunk = store.trunk(idOf('甲'))
  assert.deepEqual(trunk.map((item) => [item.output, item.input.startsWith(PARALLEL)]), [['答B', false], ['答A', true]])
  assert.deepEqual(forks(a, '甲')[0]!.base, forks(b, '甲')[0]!.base)
})

test('用户插话时，说到一半的先留下，排在新的话前面；迟到的结果不再写入', async () => {
  const room = open('讨论', '甲')
  const late = gate()
  answer = (call, onText) => {
    if (call.kind !== 'speak' || !lastOf(call).includes('第一句') || lastOf(call).includes('第二句')) return undefined
    onText?.('说到一半')
    return late.promise
  }
  begin(room, '第一句')
  await pause(1)
  begin(room, '第二句')
  late.resolve('完整的回答')
  await engine.idle()
  assert.deepEqual(store.posts(room.id).map((item) => [item.text, item.kind]), [['第一句', 'chat'], ['说到一半', 'partial'], ['第二句', 'chat'], ['甲的回答', 'chat']])
  assert.deepEqual(store.detail(room.id).rounds.map((item) => item.status), ['stopped', 'done'])
  assert.match(store.trunk(idOf('甲'))[0]!.output, /说到这里被打断/)
})

test('会控说停时，举手的仍能说；同一句话最多三次发言，每人只判断一次', async () => {
  await teach('甲', '乙', '丙', '丁')
  const room = open('讨论', '甲', '乙', '丙', '丁')
  answer = (call) => (call.kind === 'judge' ? raise('我有话说', { weight: nameOf(call) === '丁' ? 9 : 7 }) : undefined)
  await say(room, '问题')
  assert.deepEqual(store.posts(room.id).map((item) => item.author), [null, '甲', '丁', '乙'])
  assert.equal(calls.filter((call) => call.kind === 'judge').length, 4)
  assert.equal(forks(room, '丙').at(-1)!.status, 'raised')
})

test('轮到时发现别人说过了，可以不说，不留下发言', async () => {
  await teach('甲', '乙')
  const room = open('讨论', '甲', '乙')
  answer = (call) => (call.kind === 'judge' ? raise('想法') : call.kind === 'speak' && nameOf(call) === '乙' ? SILENT : undefined)
  await say(room, '问题')
  assert.equal(said(room).length, 2)
  assert.equal(forks(room, '乙').at(-1)!.status, 'dropped')
})

test('没说出口的想法可以捡回来：在这里说，或回到当时另开一个讨论', async () => {
  const room = open('讨论', '甲', '乙')
  answer = (call) => (call.kind === 'judge' ? quiet({ thought: '我觉得太急了' }) : undefined)
  await say(room, '第一句')
  const fork = forks(room, '乙')[0]!
  await say(room, '第二句')

  engine.start(store.pick(fork.id, 'pick'))
  await engine.idle()
  assert.match(lastOf(calls.findLast((call) => call.kind === 'speak')!), /我觉得太急了/)
  assert.equal(said(room).at(-1), '乙：乙的回答')

  const round = engine.start(store.branchAtFork(fork.id, 'branch'))
  await engine.idle()
  const branch = store.room(round.roomId)
  // 另开的讨论停在 TA 判断的那一刻：只有第一句，加上 TA 的话。
  assert.deepEqual(said(branch), ['用户：第一句', '乙：乙的回答'])
  assert.deepEqual([branch.parentId, said(room).length], [room.id, 5])
  assert.match(store.trunk(idOf('乙')).at(-1)!.input, /从「讨论」分出来/)
  // 没收到回应而重新提交，不会再开一个。
  assert.equal(engine.start(store.branchAtFork(fork.id, 'branch')).id, round.id)
  assert.equal(store.rooms().length, 2)
})

test('请一位成员多想几种：从同一处分三支，挑中的并回，其余丢掉；讨论往前走后不能再挑', async () => {
  const room = open('讨论', '甲', '乙')
  answer = (call) => (call.kind === 'speak' ? `想法${calls.filter((item) => item.kind === 'speak').length}` : undefined)
  await say(room, '起个名字', '甲', true)
  const offered = forks(room, '甲')
  assert.deepEqual(offered.map((item) => [item.status, item.angle, item.base]), [['offered', '第一反应', 0], ['offered', '换条路', 0], ['offered', '唱反调', 0]])
  assert.deepEqual([said(room).length, store.trunk(idOf('甲')).length, forks(room, '乙').length], [1, 0, 0])
  engine.choose(offered[1]!.id)
  assert.deepEqual(said(room), ['用户：起个名字', '甲：想法2'])
  assert.deepEqual(forks(room, '甲').map((item) => item.status), ['dropped', 'merged', 'dropped'])
  // 挑中的也会整理进公共记录。
  await pause(1)
  assert.match(lastOf(calls.findLast((call) => call.kind === 'record')!), /想法2/)
  assert.throws(() => engine.choose(offered[0]!.id), /不能再直接发出来/)

  await say(room, '再来', '甲', true)
  await say(room, '算了')
  assert.throws(() => engine.choose(forks(room, '甲').find((item) => item.draft !== '' && item.status === 'dropped')!.id), /不能再直接发出来/)
})

test('整理：笔记取代旧段落，期间并回的不受影响；忘掉笔记时原文一起删', async () => {
  const room = open('讨论', '甲')
  await say(room, '一'); await say(room, '二')
  const slow = gate()
  answer = (call) => (call.kind === 'fold' ? slow.promise : undefined)
  const folding = engine.fold(idOf('甲'), true)
  await say(room, '三')
  slow.resolve('前两段的笔记')
  assert.equal(await folding, true)
  const trunk = store.trunk(idOf('甲'))
  assert.deepEqual(trunk.map((item) => [item.kind, item.output]), [['note', '前两段的笔记'], ['talk', '甲的回答']])
  store.forget(trunk[0]!.id)
  assert.equal(store.tree(idOf('甲')).segments.length, 1)
})

test('整理期间忘掉的内容不会通过笔记回来', async () => {
  const room = open('讨论', '甲')
  await say(room, '一'); await say(room, '二')
  const slow = gate()
  answer = (call) => (call.kind === 'fold' ? slow.promise : undefined)
  const folding = engine.fold(idOf('甲'), true)
  store.forget(store.trunk(idOf('甲'))[0]!.id)
  slow.resolve('含有第一段的笔记')
  await folding
  assert.deepEqual(store.trunk(idOf('甲')).map((item) => item.kind), ['talk'])
})

test('判断或说话期间删掉记忆，这一支作废，删掉的内容不会再说出来或写回', async () => {
  await teach('乙')
  const source = store.rooms()[0]!
  const room = open('发布', '甲', '乙')
  const slow = gate()
  answer = (call) => (call.kind === 'judge' && nameOf(call) === '乙' ? slow.promise : undefined)
  begin(room, '周五推送'); await pause(1)
  store.deleteRoom(source.id)
  slow.resolve(raise('会丢数据'))
  await engine.idle()
  assert.deepEqual([said(room), store.trunk(idOf('乙'))], [['用户：周五推送', '甲：甲的回答'], []])

  await say(room, '乙说说', '乙')
  const speaking = gate()
  answer = (call) => (call.kind === 'speak' ? speaking.promise : undefined)
  begin(room, '再说说', '乙'); await pause(1)
  store.forget(store.trunk(idOf('乙'))[0]!.id)
  speaking.resolve('带着旧内容')
  await engine.idle()
  assert.ok(!said(room).join().includes('带着旧内容'))
  assert.deepEqual([store.trunk(idOf('乙')).length, store.detail(room.id).rounds.at(-1)!.reason], [0, 'memory_changed'])
})

test('公共记录自动更新，成员下次开口时看得到', async () => {
  const room = open('讨论', '甲', '乙')
  answer = (call) => (call.kind === 'record' ? '{"add":["周五发布"],"drop":[]}' : undefined)
  await say(room, '就周五')
  assert.deepEqual(store.facts(room.id).map((item) => item.text), ['周五发布'])
  await say(room, '继续', '甲')
  assert.match(lastOf(calls.findLast((call) => call.kind === 'speak')!), /公共记录：\n- 周五发布/)
})

test('会控和判断失败都不会让讨论卡住；供应商报忙时重试一次，仍失败可以重来', async () => {
  const room = open('讨论', '甲', '乙')
  answer = (call) => (call.kind === 'decide' || call.kind === 'judge' ? new ProviderError('provider_error') : undefined)
  await say(room, '问题')
  assert.deepEqual(said(room), ['用户：问题', '甲：甲的回答'])
  let failures = 1
  answer = (call) => (call.kind === 'speak' && failures-- > 0 ? new ProviderError('provider_busy') : undefined)
  await say(room, '再问', '甲')
  assert.equal(said(room).at(-1), '甲：甲的回答')
  failures = 9
  await say(room, '又问', '甲')
  assert.deepEqual([store.detail(room.id).rounds.at(-1)!.status, store.detail(room.id).rounds.at(-1)!.reason], ['failed', 'provider_busy'])
})

test('讨论进行中被删除或成员离开，不再写入，也不报错', async () => {
  const [a, b] = [open('A', '甲'), open('B', '甲')]
  const slow = gate()
  answer = (call) => (call.kind === 'speak' ? slow.promise : undefined)
  begin(a, '问'); begin(b, '问')
  engine.stop(a.id); store.deleteRoom(a.id)
  store.leave(b.id, idOf('甲'))
  slow.resolve('答')
  await engine.idle()
  assert.deepEqual([said(b).length, store.trunk(idOf('甲')).length], [1, 0])
})

test('示例只建一次，用自己的成员，删除后不留痕迹', () => {
  const mine = open('我的', '甲')
  const room = store.createDemo()
  assert.equal(store.createDemo().id, room.id)
  const engineer = store.agents().find((item) => item.name === '阿拓')!
  assert.ok(store.trunk(engineer.id).some((item) => item.output.includes('丢数据')))
  assert.ok(!JSON.stringify(store.posts(room.id)).includes('丢数据'))
  assert.equal(store.join(room.id, { name: '新来的' }).demo, 1)
  store.deleteDemo()
  assert.deepEqual([store.agents().map((item) => item.name), store.rooms().map((item) => item.id)], [['甲'], [mine.id]])
})

test('举手之后被移出讨论的成员不再发言，这一轮照常结束', async () => {
  await teach('乙')
  const room = open('讨论', '甲', '乙')
  answer = (call) => {
    if (call.kind === 'judge') return raise('想法')
    if (call.kind === 'speak') store.leave(room.id, idOf('乙'))
    return undefined
  }
  await say(room, '问题')
  assert.deepEqual([said(room).length, store.detail(room.id).rounds[0]!.status], [2, 'done'])
})

test('会控请的人在决定期间被移出，就从剩下的人里重新请', async () => {
  const room = open('讨论', '甲', '乙')
  const slow = gate()
  answer = (call) => (call.kind === 'decide' && call.request.candidates.length === 2 ? slow.promise : undefined)
  begin(room, '问题'); await pause(1)
  store.leave(room.id, idOf('甲'))
  slow.resolve(scores(4, 0))
  await engine.idle()
  assert.deepEqual(said(room), ['用户：问题', '乙：乙的回答'])
})

test('决定期间成员全部换了人，由新来的回答', async () => {
  const room = open('讨论', '甲', '乙')
  const slow = gate()
  answer = (call) => (call.kind === 'decide' && calls.filter((item) => item.kind === 'decide').length === 1 ? slow.promise : undefined)
  begin(room, '问题'); await pause(1)
  store.join(room.id, { name: '丙' })
  store.leave(room.id, idOf('甲')); store.leave(room.id, idOf('乙'))
  slow.resolve(scores(4, 0))
  await engine.idle()
  assert.deepEqual(said(room), ['用户：问题', '丙：丙的回答'])
})

test('公共记录还没整理完就另开讨论，剩下的在新讨论里接着整理', async () => {
  const room = open('讨论', '甲')
  const slow = gate()
  answer = (call) => (call.kind === 'record' ? slow.promise : undefined)
  await say(room, '预算是三万')
  const branch = store.branchRoom(room.id, 2, '另一条路')
  answer = (call) => (call.kind === 'record' && lastOf(call).includes('三万') ? '{"add":["预算三万"],"drop":[]}' : undefined)
  engine.tidy(branch.id); await pause(1)
  assert.deepEqual(store.facts(branch.id).map((item) => item.text), ['预算三万'])
  slow.resolve('{"add":[],"drop":[]}')
})

test('从较早的地方分出去，不带后来才定下的事', async () => {
  const room = open('讨论', '甲')
  answer = (call) => (call.kind === 'record' ? JSON.stringify({ add: [/200/.test(lastOf(call)) ? '预算 200' : '预算 100'], drop: /200/.test(lastOf(call)) ? ['f2'] : [] }) : undefined)
  store.addFact(room.id, '用户写的'); await pause(5)
  await say(room, '预算 100'); await pause(5)
  await say(room, '改成 200')
  const facts = (id: string) => store.facts(id).map((item) => item.text)
  assert.deepEqual(facts(room.id), ['用户写的', '预算 200'])
  const branch = store.branchRoom(room.id, 2, '另一条路')
  assert.deepEqual(facts(branch.id), ['用户写的'])
  engine.tidy(branch.id); await pause(1)
  assert.deepEqual(facts(branch.id), ['用户写的', '预算 100'])
})

test('删掉原来的讨论后，分出去的讨论里成员会重新读到带过来的发言', async () => {
  const first = open('一', '甲')
  await say(first, '口令是蓝鲸')
  const second = store.branchRoom(first.id, 2, '二')
  const third = store.branchRoom(second.id, 2, '三')
  store.deleteRoom(second.id)
  assert.deepEqual([store.room(third.id).parentId, store.room(third.id).parentSeq], [first.id, 2])
  store.deleteRoom(first.id)
  assert.equal(store.trunk(idOf('甲')).length, 0)
  await say(third, '口令是什么')
  assert.match(store.trunk(idOf('甲'))[0]!.input, /口令是蓝鲸[\s\S]*甲的回答[\s\S]*口令是什么/)
})

test('说到一半被停下，留下的部分也会整理', async () => {
  const room = open('讨论', '甲')
  answer = (call, onText) => {
    if (call.kind !== 'speak') return undefined
    onText?.('说到一半')
    return gate().promise
  }
  begin(room, '问题'); await pause(1)
  engine.stop(room.id); await pause(1)
  assert.match(lastOf(calls.find((call) => call.kind === 'record')!), /说到一半/)
})

test('两轮挨得很近时，公共记录一份一份整理，改掉的决定不会被旧结果写回来', async () => {
  const room = open('发布', '甲')
  const slow = gate()
  let records = 0
  answer = (call) => {
    if (call.kind !== 'record') return undefined
    return ++records === 1 ? slow.promise : JSON.stringify({ add: ['周一发布'], drop: /周五发布/.test(lastOf(call)) ? ['f1'] : [] })
  }
  await say(room, '周五发布')
  await say(room, '改到周一')
  assert.equal(records, 1)
  slow.resolve('{"add":["周五发布"],"drop":[]}')
  await pause(5)
  assert.equal(records, 2)
  assert.deepEqual(store.facts(room.id).map((item) => item.text), ['周一发布'])
})

test('连续两次插话，每次说到一半的都排在新的话前面', async () => {
  const room = open('讨论', '甲')
  answer = (call, onText) => {
    if (call.kind !== 'speak' || lastOf(call).includes('第三句')) return undefined
    onText?.(lastOf(call).includes('第二句') ? '二说到一半' : '一说到一半')
    return gate().promise
  }
  begin(room, '第一句'); await pause(1)
  begin(room, '第二句'); await pause(5)
  begin(room, '第三句')
  await engine.idle()
  assert.deepEqual(store.posts(room.id).map((item) => item.text), ['第一句', '一说到一半', '第二句', '二说到一半', '第三句', '甲的回答'])
})

test('先写好的一支被挑中后，还没写完的几支不能再挑', async () => {
  const room = open('起名', '甲')
  const gates = [gate(), gate(), gate()]
  let index = 0
  answer = (call) => (call.kind === 'speak' ? gates[index++]!.promise : undefined)
  begin(room, '起个名字', '甲', true)
  gates[0]!.resolve('想法一'); await pause(5)
  engine.choose(forks(room, '甲').find((item) => item.status === 'offered')!.id)
  gates[1]!.resolve('想法二'); gates[2]!.resolve('想法三')
  await engine.idle()
  assert.deepEqual(forks(room, '甲').map((item) => item.status).toSorted(), ['dropped', 'dropped', 'merged'])
  assert.equal(said(room).length, 2)
})
