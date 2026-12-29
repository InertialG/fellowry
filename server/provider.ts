import { toDecision, type DecideRequest } from '../core/decide.ts'
import { estimateTokens } from '../core/text.ts'
import { SILENT, type ChatMessage } from '../core/trunk.ts'

/** 首次把内容发给某个供应商前，用户须确认的说明。内容有实质变化时更换 version，会重新要求确认。 */
export type Disclosure = {
  version: string
  /** 会发送哪些内容。 */
  scope: string
  /** 供应商的数据政策。 */
  text: string
  links: readonly { label: string; url: string }[]
}

export type ModelProfile = {
  id: string; provider: string; model: string; label: string
  /** 为空表示不会把内容发到外部。 */
  disclosure: Disclosure | null
}

/** 模拟模型，不发出任何网络请求。 */
export const SIMULATED_MODELS: readonly ModelProfile[] = [
  { id: 'sim-brief', provider: '模拟供应商', model: 'sim-brief', label: '模拟模型 · 简短', disclosure: null },
  { id: 'sim-detailed', provider: '模拟供应商', model: 'sim-detailed', label: '模拟模型 · 详细', disclosure: null },
]

/** cached 是输入里命中供应商缓存的部分，供应商没有给出时省略。 */
export type Usage = { input: number; output: number; cached?: number }
export type ModelResult = { text: string; usage: Usage | null }

/** 供应商调用失败的分类，只用于告诉用户该怎么办。 */
export type ProviderFailure =
  | 'provider_error' | 'provider_auth' | 'provider_balance' | 'provider_busy' | 'provider_unreachable' | 'content_filtered'

/** 不携带供应商返回的原文，其中可能复述输入。 */
export class ProviderError extends Error {
  readonly failure: ProviderFailure
  readonly usage: Usage | null
  /** 状态码或结束原因，只写进日志。 */
  readonly detail: string
  constructor(failure: ProviderFailure, usage: Usage | null = null, detail = '') {
    super(failure)
    this.failure = failure
    this.usage = usage
    this.detail = detail
  }
}

export function failureOf(status: number): ProviderFailure {
  if (status === 401 || status === 403) return 'provider_auth'
  if (status === 402) return 'provider_balance'
  if (status === 429 || status >= 500) return 'provider_busy'
  return 'provider_error'
}

/**
 * speak 输出要发到讨论里的正文，fold 输出整理后的笔记。
 * 其余输出 JSON：judge 是成员自己的判断，decide 是会控给候选打分，record 是整理公共记录。
 */
export type Call =
  | { kind: 'judge' | 'speak' | 'fold' | 'record'; messages: readonly ChatMessage[] }
  | { kind: 'decide'; request: DecideRequest }

export const chatOf = (call: Call): readonly ChatMessage[] => (call.kind === 'decide' ? toDecision(call.request) : call.messages)
/** 成员自己的几种调用要用同样的设置，才能共用同一份前缀缓存，所以判断不用 JSON 模式，靠格式说明和解析兜底。 */
export const isJson = (call: Call) => call.kind === 'decide' || call.kind === 'record'

export interface Provider {
  /** onText 收到逐段生成的正文，只用于显示。最终内容以返回值为准。 */
  complete(model: string, call: Call, signal: AbortSignal, onText?: (delta: string) => void): Promise<ModelResult>
}

/** 按模型名称分派给对应的供应商。 */
export function routeByModel(routes: readonly { models: readonly ModelProfile[]; provider: Provider }[]): Provider {
  return {
    async complete(model, call, signal, onText) {
      const route = routes.find(({ models }) => models.some((item) => item.model === model))
      if (!route) throw new ProviderError('provider_error')
      return route.provider.complete(model, call, signal, onText)
    },
  }
}

/**
 * 模拟模型。用户的话里写「[延迟 8]」可指定秒数，写「[失败]」会模拟供应商报错。
 * 判断、打分和整理按固定规则给出结果，只用来试流程，看不出回答质量。
 */
export function simulatedProvider(defaultDelayMs = 1200): Provider {
  return {
    async complete(model, call, signal, onText) {
      const messages = chatOf(call)
      const last = messages.at(-1)!.content
      const text = simulate(model, call, last)
      const input = estimateTokens(messages.map((item) => item.content).join('\n'))
      // 除最后一条外都当作命中缓存，与真实供应商在主干上的表现一致。
      const cached = messages.length > 2 ? input - estimateTokens(last) : 0
      const usage = { input, cached, output: estimateTokens(text) }
      if (call.kind !== 'speak') return { text, usage }

      const said = saidLast(last)
      const seconds = /\[延迟\s*(\d{1,3})\]/.exec(said)?.[1]
      const total = seconds === undefined ? defaultDelayMs : Number(seconds) * 1000
      const steps = Math.min(20, Math.ceil(total / 60))
      for (let step = 0; step < steps; step++) {
        await wait(total / steps, signal)
        onText?.(text.slice(Math.floor(text.length * step / steps), Math.floor(text.length * (step + 1) / steps)))
      }
      if (said.includes('[失败]')) throw new Error('simulated failure')
      return { text, usage }
    },
  }
}

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms)
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
})

/** 用户最后一次说的话，含缩进的后续行。 */
const saidLast = (text: string) => [...text.matchAll(/^用户：(.*(?:\n  .*)*)/gm)].at(-1)?.[1]?.replaceAll('\n  ', '\n') ?? ''

function simulate(model: string, call: Call, last: string): string {
  switch (call.kind) {
    case 'decide': return JSON.stringify(simulateDecision(call.request))
    case 'judge': {
      const knows = call.messages.slice(1, -1).some((item) => item.content.includes('丢数据'))
      const speak = knows && /所有|全部|全量/.test(saidLast(last))
      return JSON.stringify({
        thought: speak ? '等等，旧设备升级会丢数据，这事还没修' : knows ? '旧设备的事我记得，不过和这句无关' : '我没有要补充的', fact: speak ? '没有同步过云端的记录会直接丢掉，也就是会丢数据' : '', source: speak ? '旧设备迁移排查' : '',
        breaks: speak ? '老用户升级会丢记录' : '', avoided: false, said: false, speak, weight: speak ? 9 : 0, point: speak ? '旧设备升级会丢数据，先不要给所有人推送' : '', hold: speak ? '' : '与我无关',
      })
    }
    case 'record': {
      const { 新的发言: lines } = JSON.parse(last) as { 新的发言: { 谁: string; 说: string }[] }
      const decided = lines.findLast((item) => item.谁 === '用户' && /定了|就这么办/.test(item.说))
      return JSON.stringify({ add: decided ? [decided.说.slice(0, 200)] : [], drop: [] })
    }
    case 'fold': return `（模拟笔记）整理了 ${(call.messages.length - 2) / 2} 段经历。${call.messages.some((item) => item.content.includes('丢数据')) ? '旧设备升级会丢数据。' : ''}`
    case 'speak': {
      if (saidLast(last).includes('[不说]')) return SILENT
      const why = /〔发言〕(.*)$/s.exec(last)?.[1] ?? ''
      const lines = [`（模拟回复）收到：「${saidLast(last)}」`, `主干上有 ${(call.messages.length - 2) / 2} 段经历。${why}`]
      if (model === 'sim-detailed') lines.push(`这次读到的内容：\n${last}`)
      return lines.join('\n')
    }
  }
}

/** 请两位没说过话的成员依次发言，然后结束。 */
function simulateDecision(request: DecideRequest) {
  const spoken = new Set(request.replies.map((item) => item.author))
  const text = spoken.size === 0 ? '先回答这个问题' : '看看有没有要补充的'
  return { scores: Object.fromEntries(request.candidates.map((item) => [item.id, { score: spoken.has(item.name) || spoken.size >= 2 ? 0 : 3, text }])), question: '' }
}
