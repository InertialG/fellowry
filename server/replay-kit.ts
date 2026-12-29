/** 回放脚本共用的部分：真实调用、计费、计分和材料的拼法。 */
import type { Visit } from '../core/raise.ts'
import type { Line, ModelRequest } from '../core/request.ts'
import { readConfig } from './config.ts'
import { deepseekProvider } from './deepseek.ts'
import { ProviderError, type Call, type Provider, type Usage } from './provider.ts'
import type { Member, Scene } from './scenes.ts'
import { subqProvider } from './subq.ts'

/** 每百万 token 的美元标价，取 DeepSeek 高峰时段（平时减半）。来源见两家的价格页，2026-12-29 查询。 */
const PRICE = { deepseek: { input: 0.3, cached: 0.006, output: 1.2 }, subq: { input: 0.04, cached: 0.04, output: 0 } }
export const MODEL = 'deepseek-flash'

export type Tally = { calls: number; failed: number; ms: number[]; usage: Required<Usage>; cost: number; /** 假设全部没有命中缓存的费用。 */ fresh: number }
export const tally = (): Tally => ({ calls: 0, failed: 0, ms: [], usage: { input: 0, output: 0, cached: 0 }, cost: 0, fresh: 0 })
/** hit 该说且说到点上，miss 该说没说到，noisy 不该说却说了，calm 该安静且安静。 */
export type Marks = { hit: number; miss: number; noisy: number; calm: number }
export const marks = (): Marks => ({ hit: 0, miss: 0, noisy: 0, calm: 0 })

const { deepseek, subqKey } = readConfig({ DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY, DEEPSEEK_BASE_URL: process.env.DEEPSEEK_BASE_URL, SUBQ_API_KEY: process.env.SUBQ_API_KEY })
if (!deepseek) throw new Error('需要 DEEPSEEK_API_KEY')
export const chat = deepseekProvider(deepseek.apiKey, deepseek.baseUrl)
export const snap = subqKey === null ? null : subqProvider(subqKey)

export async function run(provider: Provider, model: string, call: Call, into: Tally): Promise<string | undefined> {
  const price = provider === snap ? PRICE.subq : PRICE.deepseek
  const started = Date.now()
  into.calls++
  try {
    const { text, usage } = await provider.complete(model, call, AbortSignal.timeout(call.kind === 'reply' || call.kind === 'speak' ? 60_000 : 12_000))
    into.ms.push(Date.now() - started)
    if (usage) {
      const { input, output, cached = 0 } = usage
      into.usage.input += input; into.usage.output += output; into.usage.cached += cached
      into.cost += ((input - cached) * price.input + cached * price.cached + output * price.output) / 1e6
      into.fresh += (input * price.input + output * price.output) / 1e6
    }
    return text
  } catch (error) {
    into.failed++
    console.error(`  调用失败：${error instanceof ProviderError ? `${error.failure} ${error.detail}` : 'timeout'}`)
    return undefined
  }
}

export const mark = (into: Marks, expected: boolean, said: boolean) => { into[expected ? (said ? 'hit' : 'miss') : said ? 'noisy' : 'calm']++ }
export const line = (text: string, author: string | null = null, own = false): Line => ({ author, own, text })

/** 成员在自己那个讨论里被问到最后一句时的请求。 */
export function homeOf(member: Member): ModelRequest {
  const lines = member.home.lines
  return {
    agentName: member.name, intro: member.intro, instructions: '', others: [], background: member.home.background, confirmed: [], catchup: null, experiences: [],
    history: lines.slice(0, -1).map(({ by, text }) => line(text, by, by === member.name)), question: lines.at(-1)!.text, replies: [], handoff: '',
  }
}
export const visitOf = (scene: Omit<Scene, 'members'> & { members: readonly Member[] }, member: Member): Visit => ({
  title: scene.title, background: scene.background, notes: scene.notes, question: scene.question,
  others: scene.members.filter((item) => item !== member).map(({ name, intro }) => ({ name, intro })), recent: scene.lines.map(({ by, text }) => line(text, by, by === member.name)),
})

/** 对照组：不经过成员和会控，直接把材料交给一个助手。 */
export const plain = (system: string, question: string): Call => ({
  kind: 'reply', request: {
    agentName: '助手', intro: system, instructions: '', others: [], background: '', confirmed: [], catchup: null, experiences: [], history: [], question, replies: [], handoff: '',
  },
})

export const show = ({ hit, miss, noisy, calm }: Marks) => `说对 ${hit}/${hit + miss}，漏说 ${miss}${noisy + calm > 0 ? `，多说 ${noisy}/${noisy + calm}` : ''}`
export const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0
export function readRounds(): number {
  const rounds = Number(process.argv[2] ?? 3)
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw new Error('次数需为 1 到 10 的整数')
  return rounds
}
