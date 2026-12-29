import { toChat } from '../core/request.ts'
import { ProviderError, type Disclosure, type ModelProfile, type Provider, type ProviderFailure, type Usage } from './provider.ts'

export const DEEPSEEK_URL = 'https://api.deepseek.com'
/** 单次回答的长度上限。非思考模式下全部用于正文。 */
const MAX_OUTPUT_TOKENS = 4096
const CUT_OFF = '\n\n（回答达到长度上限，在此中断。需要的话可以让我接着写。）'

const DISCLOSURE: Disclosure = {
  version: '2026-02-10',
  text: '内容将发送给 DeepSeek（深度求索）。其隐私政策写明：数据存放在中国境内，按提供服务所需的时间保留，没有给出固定期限；' +
    '数据可能用于改进模型，可以向其申请退出。开放平台条款没有单独说明接口内容的保留期限。请只发送非敏感内容，已发送的内容无法从这里撤回。',
  links: [
    { label: '隐私政策', url: 'https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html' },
    { label: '开放平台条款', url: 'https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html' },
  ],
}

export const DEEPSEEK_MODELS: readonly ModelProfile[] = [
  { id: 'deepseek-flash', provider: 'DeepSeek', model: 'deepseek-flash', label: 'DeepSeek Flash · 较快，费用低', disclosure: DISCLOSURE },
  { id: 'deepseek-v4-pro', provider: 'DeepSeek', model: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro · 能力更强，费用较高', disclosure: DISCLOSURE },
]

/** 接口说明见 https://api-docs.deepseek.com/api/create-chat-completion/ 。不重试，密钥只出现在请求头里。 */
export function deepseekProvider(apiKey: string, baseUrl = DEEPSEEK_URL): Provider {
  return {
    async complete(model, request, signal) {
      let status: number
      let body: string
      try {
        const response = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          // 不跟随跳转，避免把内容带到别的地址。
          redirect: 'error',
          signal,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model, messages: toChat(request), stream: false, max_tokens: MAX_OUTPUT_TOKENS, thinking: { type: 'disabled' },
          }),
        })
        status = response.status
        body = await response.text()
      } catch {
        throw new ProviderError('provider_unreachable')
      }
      if (status !== 200) throw new ProviderError(failureOf(status))
      return parse(body)
    },
  }
}

function failureOf(status: number): ProviderFailure {
  if (status === 401 || status === 403) return 'provider_auth'
  if (status === 402) return 'provider_balance'
  if (status === 429 || status >= 500) return 'provider_busy'
  return 'provider_error'
}

/** 等待期间 DeepSeek 会先发空行，JSON.parse 会忽略它们。 */
function parse(body: string) {
  let value: any
  try {
    value = JSON.parse(body)
  } catch {
    throw new ProviderError('provider_error')
  }
  const usage = usageOf(value?.usage)
  const choice = value?.choices?.[0]
  const reason = choice?.finish_reason
  if (reason === 'content_filter') throw new ProviderError('content_filtered', usage)
  if (reason === 'insufficient_system_resource' || reason === 'aborted') throw new ProviderError('provider_busy', usage)
  if (reason !== 'stop' && reason !== 'length') throw new ProviderError('provider_error', usage)
  const text: unknown = choice.message?.content ?? ''
  if (typeof text !== 'string') throw new ProviderError('provider_error', usage)
  return { text: reason === 'length' && text.trim() !== '' ? text + CUT_OFF : text, usage }
}

/** 用量缺失或不合格时记为未知，不影响回答。 */
function usageOf(value: any): Usage | null {
  const input: unknown = value?.prompt_tokens
  const output: unknown = value?.completion_tokens
  const valid = (count: unknown): count is number => Number.isSafeInteger(count) && (count as number) >= 0
  return valid(input) && valid(output) ? { input, output } : null
}
