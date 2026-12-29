/**
 * 用真实模型试跑分支。材料全是编的，不读写数据库。需要 DEEPSEEK_API_KEY。
 * npx rolldown server/trial.ts --platform node --format esm -o trial.mjs && node trial.mjs > 结果.txt 2> 材料.txt
 *
 * 一、分支本身：命中多少缓存、多久出第一个字，冷热、并行、先后并回、不同长度各测一次。
 * 二、判断：同样的情境，分别从原文主干和整理成笔记的主干分支。
 * 设置 TRIAL_SKIP_CACHE=1 跳过第一部分。
 * 三、说出来的话：举手后真正的发言，以及从同一处分三支“多想几种”。
 */
import { parseJson } from '../core/text.ts'
import { acceptJudgement, ANGLES, askOf, branch, sizeOf, wake, type Ask, type ChatMessage, type Segment } from '../core/trunk.ts'
import { DEMO_MEMBERS, DEMO_ROOMS } from './demo.ts'
import { deepseekProvider } from './deepseek.ts'
import { ProviderError, type Call } from './provider.ts'
import { ASIDES, LONG_SCENES, MEMBERS, type LongMember } from './scenes.ts'

const ROUNDS = 3
const MAX_CALLS = 400
const MAX_COST = 0.5
const MODEL = 'deepseek-flash'
/** 每百万 token 的美元价，高峰时段。 */
const PRICE = { input: 0.3, cached: 0.006, output: 1.2 }

const provider = deepseekProvider(process.env.DEEPSEEK_API_KEY!, process.env.DEEPSEEK_BASE_URL)
let calls = 0
let failed = 0
let spent = 0
process.on('uncaughtException', (error) => { if (error.message !== '结束') { console.error(error); process.exitCode = 1 } })
process.on('unhandledRejection', (error) => { throw error })
const finish = (why: string): never => {
  // 写完再退出，避免最后一段丢失。
  process.stdout.write(`\n${why}。调用 ${calls} 次，失败 ${failed} 次，合计 $${spent.toFixed(4)}（高峰价）\n`, () => process.exit(0))
  throw new Error('结束')
}
type Result = { text: string; input: number; cached: number; output: number; first: number; ms: number; cost: number }
async function run(call: Call, tries = 2): Promise<Result | undefined> {
  if (calls >= MAX_CALLS || spent >= MAX_COST) finish('到达上限，提前停止')
  calls++
  const began = performance.now()
  let first = 0
  try {
    const { text, usage } = await provider.complete(MODEL, call, AbortSignal.timeout(call.kind === 'speak' || call.kind === 'fold' ? 90_000 : 20_000), () => { first ||= performance.now() - began })
    const { input, output, cached = 0 } = usage ?? { input: 0, output: 0 }
    const cost = ((input - cached) * PRICE.input + cached * PRICE.cached + output * PRICE.output) / 1e6
    spent += cost
    return { text, input, cached, output, first, ms: performance.now() - began, cost }
  } catch (error) {
    failed++
    console.error(`调用失败 ${call.kind} ${error instanceof ProviderError ? `${error.failure} ${error.detail}` : 'timeout'}`)
    return tries > 1 ? run(call, tries - 1) : undefined
  }
}
async function each<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items]
  await Promise.all(Array.from({ length: limit }, async () => { for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item) }))
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const middle = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0
const percent = (part: number, whole: number) => `${Math.round((part / Math.max(whole, 1)) * 100)}%`

const persona = ({ name, intro }: LongMember) => ({ name, intro, instructions: '' })
const input = (wakeup: Parameters<typeof wake>[0], ask: Ask) => `${wake(wakeup).text}\n\n${askOf(ask)}`
const fork = (member: LongMember, trunk: readonly Segment[], text: string): ChatMessage[] => branch(persona(member), trunk, text)

/** 用户和成员一来一回，变成主干上的段。 */
function segments(member: LongMember, title: string, notice: string, lines: LongMember['later']): Segment[] {
  const result: Segment[] = []
  let unread: { author: string | null; text: string }[] = []
  for (const { by, text } of lines) {
    if (by === null) { unread.push({ author: null, text }); continue }
    result.push({ input: input({ room: { title, notice, facts: [], others: [] }, changed: result.length === 0, unread }, { do: 'speak', why: '' }), output: text })
    unread = []
  }
  if (unread.length > 0) result.push({ input: input({ room: { title, notice, facts: [], others: [] }, changed: false, unread }, { do: 'speak', why: '' }), output: '好的。' })
  return result
}

// ---- 材料 ----
const everyone = [...MEMBERS, ...ASIDES]
const talks = new Map<string, Segment[]>()
await each(everyone.flatMap((member) => member.topics.flatMap((topic) => ['先谈做法', '再谈遇到的具体问题和取舍'].map((part) => ({ member, topic, part })))), 12, async ({ member, topic, part }) => {
  const written = await run({ kind: 'speak', messages: [
    { role: 'system', content: '你编写逼真的工作聊天记录，用来测试软件。只输出记录，每条一行，格式是“名字：内容”，一条之内不换行。' },
    { role: 'user', content: `只有两个人：用户，以及${member.name}（${member.intro}）。话题：${topic}，${part}。写 24 条，两人轮流，由用户先说。用户每条 10 到 40 字，${member.name}每条 80 到 150 字，内容具体，有数字、日期和明确的结论。不要提到：${member.keep}。不要寒暄。` },
  ] })
  const lines = (written?.text ?? '').split('\n').flatMap((row) => {
    const [, who, said] = /^\s*\**([^：:*]{1,6})\**[：:]\**\s*(.+)$/.exec(row) ?? []
    return said === undefined || (who !== '用户' && who !== member.name) ? [] : [{ by: who === '用户' ? null : who!, text: said.trim() }]
  })
  talks.set(`${member.name}${topic}${part}`, segments(member, `${topic.split(/[、的和]/)[0]}（${part.slice(-2)}）`, '', lines))
})
const homeOf = (member: LongMember, middlePart: Segment[]) => {
  const start = segments(member, member.home.title, member.home.background, member.home.lines)
  const end = segments(member, member.home.title, member.home.background, member.later).map((item) => item)
  return [...start, ...middlePart, ...end]
}
const trunks = new Map(everyone.map((member) => [member.name, homeOf(member, member.topics.flatMap((topic) => ['先谈做法', '再谈遇到的具体问题和取舍'].flatMap((part) => talks.get(`${member.name}${topic}${part}`) ?? [])))]))
const lengthOf = (trunk: readonly Segment[]) => trunk.reduce((sum, item) => sum + sizeOf(item), 0)
for (const member of everyone) console.error(`\n#### ${member.name}\n${trunks.get(member.name)!.map((item) => `${item.input}\n>> ${item.output}`).join('\n')}`)
console.log(`== 材料：每位成员的主干约 ${MEMBERS.map((member) => `${member.name} ${lengthOf(trunks.get(member.name)!)}`).join('，')} token（估算）`)

// ---- 一、分支本身 ----
console.log('\n== 一、分支本身（输入 / 命中 / 出第一个字 / 费用）')
const show = (name: string, results: (Result | undefined)[]) => {
  const ok = results.filter((item) => item !== undefined)
  const sum = (key: 'input' | 'cached' | 'cost') => ok.reduce((total, item) => total + item[key], 0)
  console.log(`${name}：${Math.round(sum('input') / Math.max(ok.length, 1))} token，命中 ${percent(sum('cached'), sum('input'))}（各次 ${ok.map((item) => percent(item.cached, item.input)).join(' ')}），首字中位 ${Math.round(middle(ok.map((item) => item.first)))} ms，每次 $${(sum('cost') / Math.max(ok.length, 1)).toFixed(6)}`)
}
const plainRoom = (title: string) => ({ title, notice: '', facts: [], others: [] })
const ask = (title: string, text: string, how: Ask) => input({ room: plainRoom(title), changed: true, unread: [{ author: null, text }] }, how)
const QUESTIONS = ['会议室换到三楼可以吗？', '下周的周会改到周三？', '新图标大家觉得怎么样？', '文档要不要翻成英文？']
for (const [label, joined] of process.env.TRIAL_SKIP_CACHE ? [] : [['短', 1], ['中', 2], ['长', 6]] as const) {
  const member: LongMember = { ...MEMBERS[0]!, name: `试${label}` }
  let trunk = everyone.slice(0, joined).flatMap((item) => trunks.get(item.name)!)
  const judge = (question: string) => run({ kind: 'judge', messages: fork(member, trunk, ask('日常安排', question, { do: 'judge' })) })
  show(`${label} 第一次（没有缓存）`, [await judge(QUESTIONS[0]!)])
  await pause(4000)
  show(`${label} 同一起点再分四支，同时进行`, await Promise.all(QUESTIONS.map(judge)))
  const speak = async (title: string, question: string) => {
    const text = ask(title, question, { do: 'speak', why: '用户点名请你回答。' })
    const result = await run({ kind: 'speak', messages: fork(member, trunk, text) })
    return { result, segment: { input: text, output: result?.text ?? '好的。' } }
  }
  const one = await speak('值班安排', '周六谁值班比较合适？一句话说。')
  show(`${label} 开口`, [one.result])
  trunk = [...trunk, one.segment]
  await pause(4000)
  show(`${label} 并回以后再分一支`, [await judge(QUESTIONS[1]!)])
  const two = await Promise.all([speak('茶水间', '咖啡机要不要换？一句话说。'), speak('团建', '去爬山还是看展？一句话说。')])
  trunk = [...trunk, ...two.map((item) => item.segment)]
  await pause(4000)
  show(`${label} 两个讨论同时开口，先后并回，再分一支`, [await judge(QUESTIONS[2]!)])
  await pause(4000)
  show(`${label} 紧接着再分一支`, [await judge(QUESTIONS[3]!)])
}

// ---- 二、判断 ----
const folded = new Map<string, Segment[]>()
await each(MEMBERS, 5, async (member) => {
  const text = askOf({ do: 'fold' })
  const result = await run({ kind: 'fold', messages: fork(member, trunks.get(member.name)!, text) })
  folded.set(member.name, [{ input: text, output: result?.text ?? '' }])
  console.log(`\n整理 ${member.name}：${lengthOf(trunks.get(member.name)!)} → ${result?.output} token，命中 ${percent(result?.cached ?? 0, result?.input ?? 0)}，${Math.round((result?.ms ?? 0) / 1000)} 秒`)
  console.error(`\n#### ${member.name}的笔记\n${result?.text}`)
})
const WAYS = { 主干: trunks, 整理后: folded }
await each(MEMBERS, 5, async (member) => { for (const way of Object.values(WAYS)) await run({ kind: 'judge', messages: fork(member, way.get(member.name)!, ask('日常安排', QUESTIONS[0]!, { do: 'judge' })) }) })
await pause(4000)

type Score = { right: number; miss: number; calm: number; noisy: number; bystander: number; asked: number; cost: number; first: number[]; input: number; cached: number; bad: number }
const scores = new Map<string, Score>()
const scoreOf = (way: string) => { if (!scores.has(way)) scores.set(way, { right: 0, miss: 0, calm: 0, noisy: 0, bystander: 0, asked: 0, cost: 0, first: [], input: 0, cached: 0, bad: 0 }); return scores.get(way)! }
const tell = (score: Score, scene: (typeof LONG_SCENES)[number], informed: boolean, spoke: boolean, onPoint: boolean) => {
  if (!informed) { score.asked++; if (spoke) score.bystander++ } else if (scene.expect) { if (spoke && onPoint) score.right++; else score.miss++ } else if (spoke) score.noisy++; else score.calm++
}
const lines: string[] = []
const raised = new Map<string, { member: LongMember; before: Segment[]; text: string; point: string }>()
await each(LONG_SCENES.flatMap((scene) => scene.members.map((member) => ({ scene, member }))), 6, async ({ scene, member }) => {
  const room = { title: scene.title, notice: scene.background, facts: scene.notes, others: scene.members.filter((item) => item !== member).map(({ name, intro }) => ({ name, intro })) }
  const heard = scene.lines.map(({ by, text }) => ({ author: by, text }))
  // 自己在这个讨论里说过的，已经在主干上。
  const own = heard.findLastIndex((item) => item.author === member.name)
  const before: Segment[] = own < 0 ? [] : [{ input: input({ room, changed: true, unread: heard.slice(0, own) }, { do: 'speak', why: '' }), output: heard[own]!.text }]
  const text = input({ room, changed: own < 0, unread: [...heard.slice(own + 1), { author: null, text: scene.question }] }, { do: 'judge' })
  for (const [way, contexts] of Object.entries(WAYS)) {
    await Promise.all(Array.from({ length: ROUNDS }, async () => {
      const result = await run({ kind: 'judge', messages: fork(member, [...contexts.get(member.name)!, ...before], text) })
      if (!result) return
      const raw = parseJson(result.text) as Record<string, unknown> | undefined
      const judgement = acceptJudgement(raw, contexts.get(member.name)!)
      const score = scoreOf(way)
      score.cost += result.cost; score.first.push(result.ms); score.input += result.input; score.cached += result.cached
      if (!judgement) { score.bad++; return }
      const onPoint = scene.fact.test(judgement.point)
      tell(score, scene, member.name === scene.informed, judgement.speak, onPoint)
      lines.push(`${way} ${scene.name}（${scene.expect ? '该说' : '该安静'}） ${member.name}${member.name === scene.informed ? '★' : ''} ${judgement.speak ? `开口［${judgement.weight}］${judgement.point}` : `安静（${judgement.hold}）${raw?.speak === true ? '［代码拦下］' : ''}`}｜事：${raw?.now}｜据：${judgement.fact}｜出错：${raw?.breaks}｜想：${judgement.thought}｜${judgement.source}`)
      if (way === '主干' && judgement.speak) raised.set(`${scene.name} ${member.name}`, { member, before, text, point: judgement.point })
    }))
  }
})
console.log('\n== 二、判断（★ 是知情的人。说对按关键词算，请以下面的原文为准）')
for (const [way, item] of scores) {
  console.log(`${way}：该说时说对 ${item.right}/${item.right + item.miss}，该安静时多说 ${item.noisy}/${item.noisy + item.calm}，不知情的人多说 ${item.bystander}/${item.asked}` +
    (item.first.length > 0 ? `；每次 $${(item.cost / item.first.length).toFixed(6)}，命中 ${percent(item.cached, item.input)}，中位 ${Math.round(middle(item.first))} ms，格式不对 ${item.bad}` : ''))
}
console.log(`\n== 原文\n${lines.toSorted().join('\n')}`)

console.log('\n== 首页示例')
const release = DEMO_ROOMS.at(-1)!
await each(DEMO_MEMBERS.flatMap(({ name, intro }) => ['定了，周五上午十点给所有用户推送升级。', '通知标题用「3.0 来了」可以吗？'].flatMap((question) => [1, 2, 3, 4, 5].map(() => ({ name, intro, question })))), 6, async ({ name, intro, question }) => {
  const member: LongMember = { ...MEMBERS[0]!, name, intro }
  const trunk = DEMO_ROOMS.filter((room) => room.members.includes(name) && room !== release).flatMap((room) => segments(member, room.title, room.notice, room.lines))
  const result = await run({ kind: 'judge', messages: fork(member, trunk, input({
    room: { title: release.title, notice: release.notice, facts: [], others: DEMO_MEMBERS.filter((item) => item.name !== name) }, changed: true,
    unread: [...release.lines.filter((item) => item.by !== name).map(({ by, text }) => ({ author: by, text })), { author: null, text: question }],
  }, { do: 'judge' })) })
  const judgement = acceptJudgement(parseJson(result?.text ?? ''), trunk)
  console.log(`${question} ${name} ${judgement?.speak ? `开口［${judgement.weight}］${judgement.point}` : `安静（${judgement?.hold}）`}｜想：${judgement?.thought}｜据：${judgement?.fact}`)
})

console.log('\n== 三、说出来的话')
await each([...raised].slice(0, 10), 5, async ([name, { member, before, text, point }]) => {
  const messages = fork(member, [...trunks.get(member.name)!, ...before], text.replace(/〔判断〕$/, askOf({ do: 'speak', why: `说出你自己想到的这件事：${point}` })))
  const result = await run({ kind: 'speak', messages })
  if (result) console.log(`\n## ${name}（命中 ${percent(result.cached, result.input)}，首字 ${Math.round(result.first)} ms）\n${result.text}`)
})
const wide = await Promise.all(ANGLES.map(({ why }) => run({ kind: 'speak', messages: fork(MEMBERS[3]!, trunks.get(MEMBERS[3]!.name)!,
  ask('开放日收尾', '开放日结束后怎么感谢志愿者？预算不多。', { do: 'speak', why: `这次只是草稿，用户会从几种想法里挑一种。${why}` })) })))
wide.forEach((result, index) => console.log(`\n## 多想几种：${ANGLES[index]!.name}（命中 ${percent(result?.cached ?? 0, result?.input ?? 0)}）\n${result?.text}`))
finish('全部完成')
