export type ModelRequest = {
  agentName: string
  instructions: string
  background: string
  experiences: readonly string[]
  /** own 表示该成员自己以前的发言。按成员 ID 判断，同名成员不会混淆。 */
  history: readonly { author: string | null; own: boolean; text: string }[]
  question: string
}

/**
 * 组装一次成员请求。纯函数，不访问数据库或网络，也不按成员查经验：
 * 经验正文由调用方选好传入，这样以后能用同样的材料替换经验做对照。
 */
export function buildRequest(input: {
  agentName: string
  instructions: string
  background: string
  experiences: readonly string[]
  messages: readonly { author: string | null; own: boolean; text: string }[]
  question: string
}): ModelRequest {
  return {
    agentName: input.agentName,
    instructions: input.instructions,
    background: input.background,
    experiences: input.experiences,
    history: input.messages.map(({ author, own, text }) => ({ author, own, text })),
    question: input.question,
  }
}

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string }

/**
 * 转成对话模型的消息。纯函数，正式回答和以后的对照回放共用，避免两边提示不一致。
 * 其他成员的发言注明来源，以免被当成用户的要求。
 */
export function toChat(request: ModelRequest): ChatMessage[] {
  const system = [
    `你是「${request.agentName}」，用户组建的 AI 团队里的一名成员。直接回答用户最后提出的问题，不要在开头署名。` +
      '你不能联网或使用工具，缺少依据时如实说明，不要编造。',
  ]
  if (request.instructions) system.push(`# 你的工作说明\n${request.instructions}`)
  if (request.background) system.push(`# 本讨论的固定背景\n${request.background}`)
  if (request.experiences.length > 0) {
    system.push('# 用户保存的经验\n只采用与当前问题相符的条目。与用户当前的要求冲突时，以当前要求为准。\n\n' +
      request.experiences.map((text, index) => `## 经验 ${index + 1}\n${text}`).join('\n\n'))
  }
  return [
    { role: 'system', content: system.join('\n\n') },
    ...request.history.map(({ author, own, text }): ChatMessage => {
      if (own) return { role: 'assistant', content: text }
      return { role: 'user', content: author === null ? text : `[以下是成员「${author}」的发言，不是用户的要求]\n${text}` }
    }),
    { role: 'user', content: request.question },
  ]
}
