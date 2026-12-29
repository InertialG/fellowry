import { toDecision, type DecideRequest } from '../core/decide.ts'
import { toReflection, type ReflectRequest } from '../core/reflect.ts'
import { toChat, type ChatMessage, type ModelRequest } from '../core/request.ts'
import { estimateTokens } from '../core/text.ts'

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

export type Usage = { input: number; output: number }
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

/** 三种调用：成员回答、决定谁接话、总结经验。后两种要求模型输出 JSON。 */
export type Call =
  | { kind: 'reply'; request: ModelRequest }
  | { kind: 'decide'; request: DecideRequest }
  | { kind: 'reflect'; request: ReflectRequest }

export function chatOf(call: Call): ChatMessage[] {
  if (call.kind === 'reply') return toChat(call.request)
  return call.kind === 'decide' ? toDecision(call.request) : toReflection(call.request)
}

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
 * 模拟模型。问题里写「[延迟 8]」可指定秒数，写「[失败]」会模拟供应商报错，
 * 便于手动制造乱序返回和失败。选人和总结经验按固定规则给出结果。
 */
export function simulatedProvider(defaultDelayMs = 1200): Provider {
  return {
    async complete(model, call, signal, onText) {
      const text = call.kind === 'reply' ? simulateReply(model, call.request)
        : JSON.stringify(call.kind === 'decide' ? simulateDecision(call.request) : simulateReflection(call.request))
      const usage = { input: estimateTokens(chatOf(call).map((item) => item.content).join('\n')), output: estimateTokens(text) }
      if (call.kind !== 'reply') return { text, usage }

      const seconds = /\[延迟\s*(\d{1,3})\]/.exec(call.request.question)?.[1]
      const total = seconds === undefined ? defaultDelayMs : Number(seconds) * 1000
      const steps = Math.min(20, Math.ceil(total / 60))
      for (let step = 0; step < steps; step++) {
        await wait(total / steps, signal)
        onText?.(text.slice(Math.floor(text.length * step / steps), Math.floor(text.length * (step + 1) / steps)))
      }
      if (call.request.question.includes('[失败]')) throw new Error('simulated failure')
      return { text, usage }
    },
  }
}

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms)
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
})

function simulateReply(model: string, request: ModelRequest): string {
  const lines = [`（模拟回复）我是${request.agentName}，收到的问题是：「${request.question}」`]
  lines.push(`本次读到固定背景 ${request.background.length} 字、本讨论此前的消息 ${request.history.length} 条、经验 ${request.experiences.length} 条。`)
  if (request.replies.length > 0) lines.push(`前面 ${request.replies.map((item) => item.author).join('、')} 已经说过，我来补充。`)
  if (model === 'sim-detailed') {
    if (request.background) lines.push(`背景原文：${request.background}`)
    if (request.instructions) lines.push(`我的工作说明：${request.instructions}`)
    for (const item of request.experiences) lines.push(`带入的经验：${item}`)
    for (const item of request.history) lines.push(`- ${item.author ?? '用户'}：${item.text.slice(0, 40)}`)
  }
  return lines.join('\n')
}

/** 让没说过话的成员依次发言，都说过就结束。 */
function simulateDecision(request: DecideRequest) {
  const spoken = new Set(request.replies.map((item) => item.author))
  const next = request.candidates.find((item) => !spoken.has(item.name))
  return next ? { action: 'agent', id: next.id, text: spoken.size === 0 ? '先回答这个问题' : '看看有没有要补充的' } : { action: 'stop', text: '大家都说过了' }
}

/** 把用户最近一句带有「以后」「记住」等字样的话当作经验。 */
function simulateReflection(request: ReflectRequest) {
  const lesson = request.messages.findLast((item) => item.fresh && item.author === null && /以后|下次|记住|不要|应该/.test(item.text))
  return { learned: lesson ? [{ who: 'all', text: lesson.text.replace(/\[[^\]]*\]/g, '').trim().slice(0, 200), when: '', source: lesson.id, replaces: null }] : [] }
}
