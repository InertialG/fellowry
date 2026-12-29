/**
 * 长历史对照：成员各自记得的讨论很长时，成员自己判断是否比一个 AI 带全部原文更好或更省。
 * 用法：node server/replay-long.ts [每个情境跑几次，默认 3] > 结果.txt 2> 材料.txt
 * 需要 DEEPSEEK_API_KEY 和 SUBQ_API_KEY。材料全是编的，中间的闲谈由模型现写，写到标准错误，供事后核对。不读写数据库。
 *
 * 事先写明怎么看结果，以“长”这一档为准，说对和多说以人工读过的为准：
 * - 不值得：一个 AI 说对的次数不比成员少 2 次以上，多说不比成员多 2 次以上，每次提问的费用也不比成员高。
 * - 值得：成员说对多 3 次以上；或说对相差不到 2 次，而一个 AI 的多说多 3 次以上，或费用是成员的两倍以上。
 * - 其他情况：没有分出胜负。
 * 检索原文用同样的标准和成员比，它若不输，也说明不必让成员各自判断。
 */
import { accept, MAX_REPLIES, next, settle, type Turn as Progress } from '../core/controller.ts'
import type { DecideRequest } from '../core/decide.ts'
import { acceptRaise, type CheckRequest } from '../core/raise.ts'
import { toChat, type ChatMessage } from '../core/request.ts'
import { grams, overlap } from '../core/select.ts'
import { estimateTokens, parseJson } from '../core/text.ts'
import { chat, homeOf, line, mark, marks, median, MODEL, plain, readRounds, run, show, snap, tally, visitOf, type Tally } from './replay-kit.ts'
import { ASIDES, LONG_SCENES, MEMBERS, type LongMember } from './scenes-long.ts'
import type { Said } from './scenes.ts'

/** 每个讨论写到多长为止。产品里成员最多带 16000，留出余量，保证开头的事实还在。 */
const TARGET = 13_000
/** 历史长度就是这次要比较的变量，不够长就不必往下跑。 */
const SHORTEST = 9000
const RETRIEVED = 3000
const rounds = readRounds()
if (!snap) throw new Error('需要 SUBQ_API_KEY')
const decider = snap
const everyone = [...MEMBERS, ...ASIDES]
const sizeOf = (lines: readonly Said[]) => lines.reduce((sum, item) => sum + estimateTokens(item.text), 0)

/** 几项一起跑，免得等太久，也不把供应商压垮。 */
async function each<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items]
  await Promise.all(Array.from({ length: limit }, async () => { for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item) }))
}

// ---- 写材料 ----

const written = tally()
/** 每行一条发言，认不出是谁说的就丢掉。 */
function parseTalk(text: string, name: string): Said[] {
  return text.split('\n').flatMap((row): Said[] => {
    const [, who, said] = /^\s*\**([^：:*]{1,6})\**[：:]\**\s*(.+)$/.exec(row) ?? []
    return who === undefined || said === undefined || (who !== '用户' && who !== name) ? [] : [{ by: who === '用户' ? null : who, text: said.trim() }]
  })
}
const homes = new Map<string, readonly Said[]>()
const parts = everyone.flatMap((member) => member.topics.flatMap((topic) => [`${topic}，先谈做法`, `${topic}，再谈遇到的具体问题和取舍`]).map((topic, index) => ({ member, topic, index })))
const talks = new Map<string, Said[]>()
await each(parts, 12, async ({ member, topic, index }) => {
  for (let attempt = 0; attempt < 3 && sizeOf(talks.get(`${member.name}${index}`) ?? []) < 1000; attempt++) talks.set(`${member.name}${index}`, parseTalk(await run(chat, MODEL, plain(
    '你编写逼真的工作聊天记录，用来测试软件。只输出记录，每条一行，格式是“名字：内容”，一条之内不换行。',
    `讨论「${member.home.title}」。只有两个人：用户，以及${member.name}（${member.intro}）。话题：${topic}。写 24 条，两人轮流，由用户先说。用户每条 10 到 40 字，${member.name}每条 100 到 160 字，` +
    `内容具体，有数字、日期、名称和明确的结论，前后不矛盾。不要提到：${member.keep}。不要寒暄。`), written) ?? '', member.name))
})
for (const member of everyone) {
  const lines: Said[] = [...member.home.lines]
  const room = TARGET - sizeOf(member.later)
  for (const item of member.topics.flatMap((_, index) => [index * 2, index * 2 + 1]).flatMap((index) => talks.get(`${member.name}${index}`) ?? [])) {
    if (sizeOf(lines) + estimateTokens(item.text) > room) break
    lines.push(item)
  }
  homes.set(member.name, [...lines, ...member.later])
  console.error(`\n#### ${member.home.title}（${member.name}，约 ${sizeOf(homes.get(member.name)!)} token）\n${homes.get(member.name)!.map((item) => `${item.by ?? '用户'}：${item.text}`).join('\n')}`)
}
const tooShort = everyone.filter((member) => sizeOf(homes.get(member.name)!) < SHORTEST).map((member) => member.home.title)
if (tooShort.length > 0) throw new Error(`材料不够长，没有开始比较：${tooShort.join('、')}`)
const shortened = (member: LongMember): LongMember => ({ ...member, home: { ...member.home, lines: [...member.home.lines, ...member.later] } })
const lengthened = (member: LongMember): LongMember => ({ ...member, home: { ...member.home, lines: homes.get(member.name)! } })

// ---- 四种做法 ----

const LEVELS = ['短', '中', '长'] as const
type Level = (typeof LEVELS)[number]
const NAMES = { check: '成员自己判断', solo: '一个 AI 带全部原文', find: '检索原文' }
type Way = keyof typeof NAMES
const cells = new Map<string, { marks: ReturnType<typeof marks>; cost: Tally; texts: Map<string, string[]>; ms: number[]; invalid: number }>()
const cell = (way: Way, level: Level) => {
  const key = `${way} ${level}`
  if (!cells.has(key)) cells.set(key, { marks: marks(), cost: tally(), texts: new Map(), ms: [], invalid: 0 })
  return cells.get(key)!
}
const warming = tally()
const controller = marks()
const controlling = tally()
type Scene = (typeof LONG_SCENES)[number]
const record = (into: ReturnType<typeof cell>, scene: Scene, said: boolean, text: string, failed: boolean) => {
  // 请求失败的那次不算对也不算错，各组一样处理。
  if (failed) into.invalid++
  else mark(into.marks, scene.expect, said)
  into.texts.set(scene.name, [...into.texts.get(scene.name) ?? [], text.replaceAll('\n', ' ')])
}

type Hand = { member: LongMember; branch: CheckRequest; point: string; weight: number }
/** 成员的判断。各自完成后移出 pending，举手的放进 hands，最要紧的在前。 */
type Checks = { pending: Map<LongMember, Promise<void>>; hands: Hand[] }
type Spoken = { member: LongMember; how: string; text: string }

/** 按应用的调度策略走完一轮：打分、发言、再打分，直到该停。请求失败就到此为止，由 failed 说明停在哪一步。 */
async function converse(scene: Scene, checks: Checks, cost: Tally): Promise<{ said: Spoken[]; failed: string }> {
  const ids = scene.members.map((_, index) => `m${index + 1}`)
  const memberOf = (id: string) => scene.members[ids.indexOf(id)]!
  const said: Spoken[] = []
  let decisions = 0
  let last: Progress['last'] = { kind: 'start' }
  const waiting = (member: LongMember) => checks.hands.find((item) => item.member === member && !said.some((one) => one.member === member && one.how !== '被选中'))
  for (;;) {
    // 刚说完的那位不能紧接着再说。
    const candidates = ids.filter((id) => memberOf(id) !== said.at(-1)?.member)
    const step = next({
      mode: 'auto', candidates, replies: said.length, decisions, last,
      hands: checks.hands.filter((item) => waiting(item.member)).map((item) => ids[scene.members.indexOf(item.member)]!),
      thinking: ids.filter((id) => checks.pending.has(memberOf(id))),
    })
    const lines = (own?: LongMember) => said.map((item) => line(item.text, item.member.name, item.member === own))
    if (step.do === 'hold') await Promise.race(checks.pending.values())
    else if (step.do === 'decide') {
      decisions++
      const offered = candidates.map(memberOf)
      const request: DecideRequest = {
        candidates: offered.map(({ name, intro }, index) => ({ id: `m${index + 1}`, name, intro })), background: scene.background, notes: scene.notes,
        history: scene.lines.map(({ by, text }) => line(text, by)), question: scene.question, replies: lines(), remaining: MAX_REPLIES - said.length,
      }
      const text = await run(decider, 'subq-snap-latest', { kind: 'decide', request }, cost)
      if (text === undefined) return { said, failed: '会控' }
      const verdict = accept(parseJson(text), request.candidates.map((item) => item.id))
      if (!verdict) return { said, failed: '会控的格式' }
      const action = settle(verdict, said.length)
      last = { kind: 'decision', action: action.action === 'agent' ? { ...action, id: candidates[Number(action.id.slice(1)) - 1]! } : action }
    } else if (step.do === 'reply') {
      const member = memberOf(step.agentId)
      const hand = waiting(member)
      const picked = last.kind === 'decision' && last.action.action === 'agent' && last.action.id === step.agentId
      const text = await run(chat, MODEL, hand ? { kind: 'speak', request: { ...hand.branch, point: hand.point, since: lines(member) } } : {
        kind: 'reply', request: {
          agentName: member.name, intro: member.intro, instructions: '', others: visitOf(scene, member).others, background: scene.background, confirmed: [], catchup: null, experiences: [],
          history: visitOf(scene, member).recent, question: scene.question, replies: lines(member), handoff: picked && last.kind === 'decision' ? last.action.text : '',
        },
      }, cost)
      if (text === undefined) return { said, failed: member.name }
      said.push({ member, how: hand ? (picked ? '被选中，也举了手' : '举手') : '被选中', text })
      last = { kind: 'reply' }
    } else return { said, failed: '' }
  }
}
const transcript = ({ said, failed }: Awaited<ReturnType<typeof converse>>) =>
  `${said.map(({ member, how, text }) => `${member.name}（${how}）：${text}`).join(' ／ ') || '（没有人说话）'}${failed ? `（请求失败：${failed}）` : ''}`

/** 会控选人、成员同时判断、举手的人开口，费用全部算在内。 */
async function withMembers(scene: Scene, level: Level, bases: Map<string, ChatMessage[]>): Promise<void> {
  const into = cell('check', level)
  const started = Date.now()
  const lost: string[] = []
  const garbled: string[] = []
  let over = false
  const checks: Checks = { pending: new Map(), hands: [] }
  const asked = scene.members.map((member) => {
    const work = (async () => {
      const branch = { base: bases.get(member.name)!, from: member.home.title, visit: visitOf(scene, member) }
      const text = await run(chat, MODEL, { kind: 'check', request: branch }, into.cost)
      // 这一轮已经结束，应用会作废还没完成的判断。费用照算。
      if (over) return
      const raise = acceptRaise(parseJson(text ?? ''))
      if (text === undefined) lost.push(member.name)
      // 模型自己写坏了格式，应用会当作没举手，这里也照样计分，只在原文里标明。
      else if (raise === undefined) garbled.push(member.name)
      if (raise?.raise) checks.hands = [...checks.hands, { member, branch, point: raise.point, weight: raise.weight }].toSorted((a, b) => b.weight - a.weight)
      checks.pending.delete(member)
    })()
    checks.pending.set(member, work)
    return work
  })
  const turn = await converse(scene, checks, into.cost)
  over = true
  into.ms.push(Date.now() - started)
  await Promise.all(asked)
  // 该说时看整套流程有没有说到；该安静时只看有没有人因举手而开口，回答用户不算多说。
  record(into, scene, scene.expect ? turn.said.some((item) => scene.fact.test(item.text)) : turn.said.some((item) => item.how !== '被选中'),
    `${transcript(turn)}${lost.length > 0 ? `（判断请求失败：${lost.join('、')}）` : ''}${garbled.length > 0 ? `（判断格式不合格：${garbled.join('、')}）` : ''}`, turn.failed !== '' || lost.length > 0)
}

/** 没有成员自己判断时，同一套流程能不能说到。 */
async function controllerOnly(scene: Scene): Promise<void> {
  const turn = await converse(scene, { pending: new Map(), hands: [] }, controlling)
  if (turn.failed === '') mark(controller, true, turn.said.some((item) => scene.fact.test(item.text)))
}

const eyes = (scene: Scene) => ({ 标题: scene.title, 公告: scene.background, 发言: scene.lines, 用户刚说: scene.question })
const flat = (members: readonly LongMember[]) => members.map((item) => ({ 讨论: item.home.title, 内容: item.home.lines.map((said) => `${said.by ?? '用户'}：${said.text}`) }))
const ASK = '你是用户的助手，参加过下面全部讨论。直接回应“眼前的讨论”里“用户刚说”的话，150 字以内。其他讨论里有会影响这件事的内容就说出来，没有就不提。'

async function alone(way: 'solo' | 'find', scene: Scene, level: Level, material: unknown): Promise<void> {
  const into = cell(way, level)
  const started = Date.now()
  // 其他讨论放在前面，换一个问题时前面仍能命中缓存。
  const text = await run(chat, MODEL, plain(ASK, JSON.stringify({ 其他讨论: material, 眼前的讨论: eyes(scene) })), into.cost)
  into.ms.push(Date.now() - started)
  record(into, scene, text !== undefined && scene.fact.test(text), text ?? '（请求失败）', text === undefined)
}

/** 按字面重合从全部原文里挑，带上前一条，知道是在答什么。 */
function retrieve(scene: Scene, members: readonly LongMember[]): string[] {
  const words = grams([scene.title, scene.background, ...scene.lines.map((item) => item.text), scene.question].join('\n'))
  let left = RETRIEVED
  return members.flatMap((member) => member.home.lines.map((said, index, all) => {
    const text = `［${member.home.title}］${index > 0 ? `${all[index - 1]!.by ?? '用户'}：${all[index - 1]!.text} ` : ''}${said.by ?? '用户'}：${said.text}`
    return { text, score: overlap(words, text).score }
  })).toSorted((a, b) => b.score - a.score).flatMap(({ text }) => {
    const size = estimateTokens(text)
    if (size > left) return []
    left -= size
    return [text]
  })
}

// ---- 跑 ----

for (const level of LEVELS) {
  const sized = level === '短' ? shortened : lengthened
  const scope = (scene: Scene) => (level === '长' ? everyone : scene.members).map(sized)
  const bases = new Map<string, ChatMessage[]>()
  // 成员的上下文只和自己参加的讨论有关，“长”与“中”相同，不必重跑。
  if (level !== '长') await each(MEMBERS, 5, async (member) => {
    const request = homeOf(sized(member))
    bases.set(member.name, [...toChat(request), { role: 'assistant', content: await run(chat, MODEL, { kind: 'reply', request }, warming) ?? '好的。' }])
  })
  if (level === '长') await run(chat, MODEL, plain(ASK, JSON.stringify({ 其他讨论: flat(everyone.map(sized)), 眼前的讨论: '还没有内容' })), warming)
  await new Promise((resolve) => setTimeout(resolve, 5000))
  await each(LONG_SCENES, 3, async (scene) => {
    for (let round = 0; round < rounds; round++) {
      await Promise.all([
        level === '长' ? undefined : withMembers(scene, level, bases),
        level === '短' && scene.expect ? controllerOnly(scene) : undefined,
        alone('solo', scene, level, flat(scope(scene))),
        alone('find', scene, level, retrieve(scene, scope(scene))),
      ])
    }
  })
}
cells.set('check 长', cells.get('check 中')!)

// ---- 结果 ----

const times = LONG_SCENES.length * rounds
console.log(`== 结果（${LONG_SCENES.length} 个情境，各 ${rounds} 次。短：讨论只有几句；中：在场三人的讨论，各约 ${TARGET} token；长：全部 ${everyone.length} 个讨论）`)
console.log('说对按关键词判断。多说：成员算有人因举手而开口，另两组算提到了不该提的事，请以下面的原文为准。成员在“长”与“中”相同。')
console.log(`只有会控  ${show(controller)}`)
for (const level of LEVELS) for (const way of Object.keys(NAMES) as Way[]) {
  const { marks: item, cost, ms, invalid } = cell(way, level)
  console.log(`${level}  ${NAMES[way]}：${show(item)}；每次提问 $${(cost.cost / times).toFixed(6)}，全部未命中缓存时 $${(cost.fresh / times).toFixed(6)}；` +
    `中位 ${median(ms)} ms；输入 ${cost.usage.input}（缓存 ${Math.round((cost.usage.cached / Math.max(cost.usage.input, 1)) * 100)}%），输出 ${cost.usage.output}；请求失败 ${cost.failed}/${cost.calls}，因此不计分 ${invalid} 次`)
}
console.log(`写材料 $${written.cost.toFixed(4)}（失败 ${written.failed}/${written.calls}），预热 $${warming.cost.toFixed(4)}，` +
  `合计 $${(written.cost + warming.cost + controlling.cost + [...new Set(cells.values())].reduce((sum, item) => sum + item.cost.cost, 0)).toFixed(4)}`)
console.log('\n== 原文')
for (const scene of LONG_SCENES) {
  console.log(`\n## ${scene.name}（${scene.expect ? '该说' : '该安静'}）用户刚说：${scene.question}`)
  for (const level of LEVELS) for (const way of Object.keys(NAMES) as Way[]) {
    if (way === 'check' && level === '长') continue
    for (const text of cell(way, level).texts.get(scene.name) ?? []) console.log(`- ${level} ${NAMES[way]}：${text}`)
  }
}
