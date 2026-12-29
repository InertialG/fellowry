import type { ModelRequest } from '../core/request.ts'

export type ModelProfile = { id: string; provider: string; model: string; label: string }

/** 首版只有模拟模型，不发出任何网络请求。 */
export const MODELS: readonly ModelProfile[] = [
  { id: 'sim-brief', provider: '模拟供应商', model: 'sim-brief', label: '模拟模型 · 简短' },
  { id: 'sim-detailed', provider: '模拟供应商', model: 'sim-detailed', label: '模拟模型 · 详细' },
]

export type ModelResult = { text: string; usage: { input: number; output: number } | null }

export interface Provider {
  complete(model: string, request: ModelRequest, signal: AbortSignal): Promise<ModelResult>
}

/** 粗略估计：ASCII 约 4 字符一个 token，其余按每字符一个。接入真实模型时换成对应的计数。 */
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
        for (const item of request.history) lines.push(`- ${item.author}：${item.text.slice(0, 40)}`)
      }
      const text = lines.join('\n')
      const input = [request.instructions, request.background, ...request.experiences, request.question, ...request.history.map((item) => item.text)]
      return { text, usage: { input: estimateTokens(input.join('\n')), output: estimateTokens(text) } }
    },
  }
}
