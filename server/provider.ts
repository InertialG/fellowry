import type { ModelRequest } from '../core/request.ts'

/** 首次把内容发给某个供应商前，用户须确认的说明。内容有实质变化时更换 version，会重新要求确认。 */
export type Disclosure = { version: string; text: string; links: readonly { label: string; url: string }[] }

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
  constructor(failure: ProviderFailure, usage: Usage | null = null) {
    super(failure)
    this.failure = failure
    this.usage = usage
  }
}

export interface Provider {
  complete(model: string, request: ModelRequest, signal: AbortSignal): Promise<ModelResult>
}

/** 按模型名称分派给对应的供应商。 */
export function routeByModel(routes: readonly { models: readonly ModelProfile[]; provider: Provider }[]): Provider {
  return {
    async complete(model, request, signal) {
      const route = routes.find(({ models }) => models.some((item) => item.model === model))
      if (!route) throw new ProviderError('provider_error')
      return route.provider.complete(model, request, signal)
    },
  }
}

/** 粗略估计：ASCII 约 4 字符一个 token，其余按每字符一个。只用于发送前控制长度，实际用量以供应商返回为准。 */
export function estimateTokens(text: string): number {
  let ascii = 0
  let other = 0
  for (const char of text) char.charCodeAt(0) < 128 ? ascii++ : other++
  return Math.ceil(ascii / 4) + other
}

/**
 * 模拟模型。问题里写「[延迟 8]」可指定秒数，写「[失败]」会模拟供应商报错，
 * 便于手动制造乱序返回和失败。
 */
export function simulatedProvider(defaultDelayMs = 1500): Provider {
  return {
    async complete(model, request, signal) {
      const seconds = /\[延迟\s*(\d{1,3})\]/.exec(request.question)?.[1]
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, seconds === undefined ? defaultDelayMs : Number(seconds) * 1000)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new Error('aborted'))
        }, { once: true })
      })
      if (request.question.includes('[失败]')) throw new Error('simulated failure')

      const lines = [`（模拟回复）我是${request.agentName}，收到的问题是：「${request.question}」`]
      lines.push(`本次读到固定背景 ${request.background.length} 字、本讨论此前的消息 ${request.history.length} 条、经验 ${request.experiences.length} 条。`)
      if (model === 'sim-detailed') {
        if (request.background) lines.push(`背景原文：${request.background}`)
        if (request.instructions) lines.push(`我的工作说明：${request.instructions}`)
        for (const item of request.experiences) lines.push(`带入的经验：${item}`)
        for (const item of request.history) lines.push(`- ${item.author ?? '用户'}：${item.text.slice(0, 40)}`)
      }
      const text = lines.join('\n')
      const input = [request.instructions, request.background, ...request.experiences, request.question, ...request.history.map((item) => item.text)]
      return { text, usage: { input: estimateTokens(input.join('\n')), output: estimateTokens(text) } }
    },
  }
}
