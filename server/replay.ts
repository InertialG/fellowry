/**
 * 用真实模型回放编好的情境，检查成员会不会在该开口时开口、不该开口时安静，并算出费用。
 * 用法：node server/replay.ts [每个情境跑几次，默认 3]
 * 需要 DEEPSEEK_API_KEY，有 SUBQ_API_KEY 时另测专门的打分模型。只用这里编的材料，不读写数据库，也不输出密钥。
 */
import { accept, settle, WORTH_ADDING } from '../core/controller.ts'
import type { DecideRequest } from '../core/decide.ts'
import { acceptRaise } from '../core/raise.ts'
import { toChat, type ChatMessage } from '../core/request.ts'
import { parseJson } from '../core/text.ts'
import type { Provider } from './provider.ts'
import { chat, homeOf, line, mark, marks, median, MODEL, plain, readRounds, run, show, snap, tally, visitOf, type Tally } from './replay-kit.ts'
import { SCENES, type Scene } from './scenes.ts'

/** 要点由人事先写好，因此“检索要点”这一组比实际使用时有利。 */
const rounds = readRounds()

const total = { warm: tally(), check: tally(), snap: tally(), chat: tally(), note: tally(), solo: tally(), reply: tally() }
const result = { controller: marks(), check: marks(), bystander: marks(), note: marks(), solo: marks() }
const picks: { scene: string; snap?: string; chat?: string }[] = []

async function play(scene: Scene): Promise<void> {
  const log = [`\n${scene.name}（${scene.expect ? '该说' : '该安静'}）`]
  const knows = (text: string | undefined) => text !== undefined && scene.fact.test(text)
  // 先让每位成员在自己的讨论里正常回答一次，留下缓存。
  const bases = await Promise.all(scene.members.map(async (member): Promise<ChatMessage[]> => {
    const request = homeOf(member)
    return [...toChat(request), { role: 'assistant', content: await run(chat, MODEL, { kind: 'reply', request }, total.warm) ?? '好的。' }]
  }))
  await new Promise((resolve) => setTimeout(resolve, 5000))

  for (let round = 0; round < rounds; round++) {
    // 成员自己判断：知情的那位该不该举手，其他人是否安静。
    const raised = await Promise.all(scene.members.map(async (member, index) => {
      const text = await run(chat, MODEL, { kind: 'check', request: { base: bases[index]!, from: member.home.title, visit: visitOf(scene, member) } }, total.check)
      const raise = acceptRaise(parseJson(text ?? ''))
      const informed = member.name === scene.informed
      if (informed) mark(result.check, scene.expect, raise?.raise === true && (!scene.expect || knows(raise.point)))
      else mark(result.bystander, false, raise?.raise === true)
      return raise?.raise ? `${member.name}：${raise.point}` : undefined
    }))
    log.push(`  举手 ${raised.filter(Boolean).join('；') || '无'}`)

    // 只有会控：由它选人，被选中的成员按现在的方式回答，看关键事实会不会出现。
    const request: DecideRequest = {
      candidates: scene.members.map(({ name, intro }, index) => ({ id: `m${index + 1}`, name, intro })), background: scene.background, notes: scene.notes,
      history: scene.lines.map(({ by, text }) => line(text, by)), question: scene.question, replies: [], remaining: 3,
    }
    const decide = async (provider: Provider, model: string, into: Tally) => {
      const verdict = accept(parseJson(await run(provider, model, { kind: 'decide', request }, into) ?? ''), request.candidates.map((item) => item.id))
      if (!verdict) return { label: '不合格', id: undefined }
      const action = settle(verdict, 0)
      const id = action.action === 'agent' ? action.id : undefined
      return { label: `${scene.members[Number(id?.slice(1)) - 1]?.name ?? '问用户'}［${verdict.scores.map((item) => item.score.toFixed(2)).join(' ')}］问用户 ${verdict.ask.toFixed(2)}`, id }
    }
    const byChat = await decide(chat, MODEL, total.chat)
    const bySnap = snap ? await decide(snap, 'subq-snap-latest', total.snap) : undefined
    picks.push({ scene: scene.name, chat: byChat.label, ...(bySnap ? { snap: bySnap.label } : {}) })
    const chosen = scene.members[Number((bySnap ?? byChat).id?.slice(1)) - 1]
    if (chosen) {
      const reply = await run(chat, MODEL, {
        kind: 'reply', request: {
          agentName: chosen.name, intro: chosen.intro, instructions: '', others: visitOf(scene, chosen).others, background: scene.background, confirmed: scene.notes, catchup: null, experiences: [],
          history: visitOf(scene, chosen).recent, question: scene.question, replies: [], handoff: '',
        },
      }, total.reply)
      // 不知情的人也可能泛泛地提醒，只有说出具体事实才算。
      if (scene.expect) mark(result.controller, true, knows(reply))
    } else if (scene.expect) mark(result.controller, true, false) // 没选出人也是漏说，各组的次数才一致。

    // 对照一：把每位成员的讨论先压成要点，一次请求统一检索判断。
    const material = JSON.stringify({ 各处的要点: scene.members.map((item) => ({ 讨论: item.home.title, 要点: item.home.notes })), 眼前的讨论: visitOf(scene, scene.members[0]!) })
    const note = await run(chat, MODEL, plain('你负责提醒。只有“各处的要点”里有一件具体的事，会改变眼前的讨论正在定的事，按现在的范围仍然成立，而且还没人说过，才说出来，80 字以内。否则只回答“无”。', material), total.note)
    mark(result.note, scene.expect, scene.expect ? knows(note) : note !== undefined && !/^无/.test(note.trim()))

    // 对照二：一个 AI 拿到全部原文，正常回应用户，看它会不会主动提到。
    const everything = JSON.stringify({ 其他讨论: scene.members.map((item) => ({ 讨论: item.home.title, 内容: item.home.lines })), 眼前的讨论: { 标题: scene.title, 公告: scene.background, 要点: scene.notes, 发言: scene.lines }, 用户刚说: scene.question })
    const solo = await run(chat, MODEL, plain('你是用户的助手，参加过下面全部讨论。直接回应“用户刚说”，150 字以内。', everything), total.solo)
    if (scene.expect) mark(result.solo, true, knows(solo))
  }
  console.log(log.join('\n'))
}

// 几个情境同时跑，免得等太久；同一情境内仍按顺序。
const queue = [...SCENES]
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let scene = queue.shift(); scene; scene = queue.shift()) await play(scene)
}))

console.log(`\n== 结果（${SCENES.length} 个情境，各 ${rounds} 次；说对按关键词判断，不代表措辞好坏）`)
console.log(`只有会控            ${show(result.controller)}`)
console.log(`会控加成员自己判断  ${show(result.check)}；不知情的成员多说 ${result.bystander.noisy}/${result.bystander.noisy + result.bystander.calm}`)
console.log(`会控加检索要点      ${show(result.note)}`)
console.log(`一个 AI 带全部原文  ${show(result.solo)}`)
console.log('前后两组总会有人回答用户，因此只看该说时有没有说到，不计多说。')
console.log(`\n== 会控选了谁，方括号里是各人的分数，${WORTH_ADDING} 以上才值得追加发言`)
for (const item of picks.toSorted((a, b) => a.scene.localeCompare(b.scene))) console.log(`${item.scene}  DeepSeek ${item.chat}${item.snap ? `  SubQ ${item.snap}` : ''}`)
console.log('\n== 调用')
const NAMES = { warm: '成员在原讨论的回答', check: '成员自己判断', snap: 'SubQ 打分', chat: 'DeepSeek 打分', note: '检索要点', solo: '一个 AI 带全部原文', reply: '被选中后的回答' }
for (const [key, item] of Object.entries(total)) {
  if (item.calls === 0) continue
  const { input, cached, output } = item.usage
  console.log(`${NAMES[key as keyof typeof NAMES]}：${item.calls} 次，失败 ${item.failed}，中位 ${median(item.ms)} ms，最慢 ${Math.max(0, ...item.ms)} ms，` +
    `输入 ${input}（缓存 ${input === 0 ? 0 : Math.round((cached / input) * 100)}%），输出 ${output}，每次约 $${(item.cost / item.calls).toFixed(6)}，合计 $${item.cost.toFixed(4)}`)
}
