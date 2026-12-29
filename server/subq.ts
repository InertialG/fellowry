import { fromAnswers, toQuestions } from '../core/decide.ts'
import { ProviderError, failureOf, type Disclosure, type ModelProfile, type Provider } from './provider.ts'

const SUBQ_URL = 'https://api.subq.ai'

const DISCLOSURE: Disclosure = {
  version: '2026-12-29',
  scope: '有多位成员时，每次发言前会发送问题、公告、记下的事实和决定、本讨论此前的消息，以及成员的名字和简介，用来给谁该接着说打分。不发送成员的工作说明和成员在其他讨论里的记忆。',
  text: '它的文档写明，请求内容默认最多保留 60 天，也可以要求不保存。我们每次都要求不保存。' +
    '是否用于训练，我们没有查到明确说明。请只发送非敏感内容，已发送的内容无法从这里撤回。',
  links: [{ label: '接口文档', url: 'https://docs.subq.ai/endpoints/decisions-api/' }],
}

/** 只会打分的决策模型，给不出文字，因此只用来做会控，不能当成员的模型。 */
export const SUBQ_DECIDER: ModelProfile = { id: 'subq-snap', provider: 'SubQ', model: 'subq-snap-latest', label: 'SubQ Snap', disclosure: DISCLOSURE }

/** 接口说明见 https://docs.subq.ai/endpoints/decisions-api/ 。返回统一转成会控的 JSON 格式。 */
export function subqProvider(apiKey: string, baseUrl = SUBQ_URL): Provider {
  return {
    async complete(model, call, signal) {
      if (call.kind !== 'decide') throw new ProviderError('provider_error')
      let response: Response
      let body: any
      try {
        response = await fetch(`${baseUrl}/v1/systemone`, {
          method: 'POST', redirect: 'error', signal,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model, ...toQuestions(call.request), store: false }),
        })
        body = await response.json().catch(() => undefined)
      } catch {
        throw new ProviderError('provider_unreachable')
      }
      if (response.status !== 200) throw new ProviderError(failureOf(response.status), null, `HTTP ${response.status}`)
      const input: unknown = body?.usage?.input_tokens
      return { text: JSON.stringify(fromAnswers(body?.answers) ?? null), usage: Number.isSafeInteger(input) ? { input: input as number, output: 0 } : null }
    },
  }
}
