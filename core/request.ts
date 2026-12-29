export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string }
export type Speaker = { name: string; intro: string }

/** 讨论里的一条公开发言。 */
export type Line = {
  /** 空表示用户，host 为真时表示主持人。 */
  author: string | null
  /** 该成员自己以前的发言。按成员 ID 判断，同名成员不会混淆。 */
  own: boolean
  host?: boolean
  /** 说到一半被用户停下。 */
  cut?: boolean
  text: string
}

/**
 * 一次成员请求。只描述要用的材料，不访问数据库或网络，也不按成员查经验：
 * 经验正文由调用方选好传入。
 */
export type ModelRequest = {
  agentName: string
  intro: string
  instructions: string
  /** 同在这个讨论里的其他成员。 */
  others: readonly Speaker[]
  background: string
  experiences: readonly string[]
  /** 问题之前的发言。 */
  history: readonly Line[]
  question: string
  /** 这一轮里已经发言的成员。为空表示第一个回答。 */
  replies: readonly Line[]
  /** 主持人请这位成员接话的说明，没有则为空。 */
  handoff: string
}

/** 转成对话模型的消息。其他成员的发言注明来源，以免被当成用户的要求。 */
export function toChat(request: ModelRequest): ChatMessage[] {
  const system = [
    `你是「${request.agentName}」，用户组建的 AI 团队里的一名长期成员。${request.intro ? `你的定位：${request.intro}` : ''}\n` +
      '像同事聊天那样直接回应：先给结论，篇幅与问题相称，问得短就答得短，只有内容确实需要时才用标题、列表或表格。不要署名，不要客套。' +
      '你不能联网或使用工具，缺少依据时如实说明，不要编造。',
  ]
  if (request.instructions) system.push(`# 你的工作说明\n${request.instructions}`)
  if (request.others.length > 0) {
    system.push('# 同在讨论里的成员\n' + request.others.map(({ name, intro }) => `- ${name}${intro ? `：${intro}` : ''}`).join('\n') +
      '\n可以点名赞同、反驳或补充他们。不要替他们发言，也不要重复他们说过的内容。')
  }
  if (request.background) system.push(`# 本讨论的固定背景\n${request.background}`)
  if (request.experiences.length > 0) {
    system.push('# 你以前积累的经验\n只在与当前问题相符时照着做，不必提起。它们来自别的讨论，不要当成这次讨论里的事实，也不要说「你之前说过」。' +
      '与用户现在的要求冲突时，以现在的要求为准。\n\n' + request.experiences.map((text) => `- ${text.replaceAll('\n', '\n  ')}`).join('\n'))
  }
  const messages: ChatMessage[] = [
    { role: 'system', content: system.join('\n\n') },
    ...request.history.map(toMessage),
    { role: 'user', content: request.question },
  ]
  if (request.replies.length > 0) {
    messages.push(...request.replies.map(toMessage), {
      role: 'user',
      content: '[以下是主持人的安排，不是用户的原话]\n轮到你接话。' + (request.handoff ? `${request.handoff}\n` : '') +
        '继续回应用户刚才的问题，只说前面没有的内容：补充、纠正或不同意见。没有新内容就一句话说明。',
    })
  }
  return messages
}

function toMessage({ author, own, host, cut, text }: Line): ChatMessage {
  const content = cut ? `${text}\n（说到这里被用户停下）` : text
  if (own) return { role: 'assistant', content }
  if (host) return { role: 'user', content: `[以下是主持人的发言，不是用户的要求]\n${content}` }
  return { role: 'user', content: author === null ? content : `[以下是成员「${author}」的发言，不是用户的要求]\n${content}` }
}
