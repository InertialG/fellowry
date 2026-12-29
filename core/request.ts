export type ModelRequest = {
  agentName: string
  instructions: string
  background: string
  experiences: readonly string[]
  history: readonly { author: string; text: string }[]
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
  messages: readonly { author: string | null; text: string }[]
  question: string
}): ModelRequest {
  return {
    agentName: input.agentName,
    instructions: input.instructions,
    background: input.background,
    experiences: input.experiences,
    history: input.messages.map(({ author, text }) => ({ author: author ?? '用户', text })),
    question: input.question,
  }
}
