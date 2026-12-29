import { ProviderError, chatOf, type Call, type Disclosure, type ModelProfile, type Provider, type ProviderFailure, type Usage } from './provider.ts'

export const DEEPSEEK_URL = 'https://api.deepseek.com'
/** 单次输出的长度上限。非思考模式下全部用于正文。 */
const MAX_OUTPUT_TOKENS: Record<Call['kind'], number> = { reply: 4096, decide: 256, reflect: 1024 }
const CUT_OFF = '\n\n（回答达到长度上限，在此中断。需要的话可以让我接着写。）'

const DISCLOSURE: Disclosure = {
  version: '2026-12-29',
  scope: '每次提问会发送问题、固定背景、本讨论此前的消息，成员的名字、简介和工作说明，以及带入的经验。' +
    '有多位成员时，会另外发送一次讨论内容，用来决定谁接着说。讨论停下来后，会再发送一次讨论内容和已有经验，用来总结新的经验。',
  text: '其隐私政策写明：数据存放在中国境内，按提供服务所需的时间保留，没有给出固定期限；' +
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
    async complete(model, call, signal, onText) {
      let response: Response
      try {
        response = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          // 不跟随跳转，避免把内容带到别的地址。
          redirect: 'error',
          signal,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model, messages: chatOf(call), stream: true, stream_options: { include_usage: true },
            max_tokens: MAX_OUTPUT_TOKENS[call.kind], thinking: { type: 'disabled' },
            ...(call.kind === 'reply' ? {} : { response_format: { type: 'json_object' } }),
          }),
        })
      } catch {
        throw new ProviderError('provider_unreachable')
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {})
        throw new ProviderError(failureOf(response.status), null, `HTTP ${response.status}`)
      }
      return read(response, onText)
    },
  }
}

function failureOf(status: number): ProviderFailure {
  if (status === 401 || status === 403) return 'provider_auth'
  if (status === 402) return 'provider_balance'
  if (status === 429 || status >= 500) return 'provider_busy'
  return 'provider_error'
}

/** 逐段读取回答。没有等到结束原因就断开的，视为失败，不把半截内容当成完整回答。 */
async function read(response: Response, onText?: (delta: string) => void) {
  let text = ''
  let reason: unknown = null
  let usage: Usage | null = null
  for await (const data of events(response)) {
    if (data === '[DONE]') break
    let chunk: any
    try {
      chunk = JSON.parse(data)
    } catch {
      throw new ProviderError('provider_error', usage)
    }
    usage = usageOf(chunk?.usage) ?? usage
    const choice = chunk?.choices?.[0]
    const delta: unknown = choice?.delta?.content
    if (typeof delta === 'string' && delta !== '') {
      text += delta
      onText?.(delta)
    }
    reason = choice?.finish_reason ?? reason
  }
  if (reason === 'content_filter') throw new ProviderError('content_filtered', usage)
  if (reason === 'insufficient_system_resource' || reason === 'aborted') throw new ProviderError('provider_busy', usage, reason)
  if (reason === null && text !== '') throw new ProviderError('provider_unreachable', usage)
  if (reason !== 'stop' && reason !== 'length') throw new ProviderError('provider_error', usage)
  return { text: reason === 'length' && text.trim() !== '' ? text + CUT_OFF : text, usage }
}

/** 取出服务端推送里每行 data 的内容。注释和空行用来保持连接，直接忽略。 */
async function* events(response: Response): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let rest = ''
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n')
      rest = lines.pop()!
      for (const line of lines) if (line.startsWith('data:')) yield line.slice(5).trim()
    }
  } catch {
    throw new ProviderError('provider_unreachable')
  }
  if (rest.startsWith('data:')) yield rest.slice(5).trim()
}

/** 用量缺失或不合格时记为未知，不影响回答。 */
function usageOf(value: any): Usage | null {
  const input: unknown = value?.prompt_tokens
  const output: unknown = value?.completion_tokens
  const valid = (count: unknown): count is number => Number.isSafeInteger(count) && (count as number) >= 0
  return valid(input) && valid(output) ? { input, output } : null
}
