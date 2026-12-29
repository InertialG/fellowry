/**
 * 发言调度策略。纯函数，不访问数据库、网络或模型。
 * 两路判断各看各的：会控只看公开内容，给每位候选打分；成员带着自己在别处的经历，判断要不要举手。
 * accept 校验会控返回的不可信内容，settle 由分数得出结果，next 把两路合在一起给出下一步。
 */

export const MAX_REPLIES = 3
export const MAX_DECISIONS = 4
/** 已经有人回答后，分数到这个程度才值得再请一位。分数在 0 到 1 之间。 */
export const WORTH_ADDING = 0.6
/** 会控有多确定缺少用户的信息，才停下来问用户。 */
export const MUST_ASK = 0.7

export type Turn = {
  /** answer：用户已指定成员（单人或点名），之后只听举手的，不再由会控请人。auto：由会控和举手决定。 */
  mode: 'answer' | 'auto'
  /** 已加入本讨论、可以发言的成员 ID。 */
  candidates: readonly string[]
  /** answer 模式下用户指定的成员。 */
  target?: string
  /** 已用的成员请求次数，调用前预扣。 */
  replies: number
  /** 已用的决策次数，调用前预扣。 */
  decisions: number
  /** 举了手还没轮到的成员，最要紧的在前。 */
  hands?: readonly string[]
  /** 还在判断要不要举手的成员。 */
  thinking?: readonly string[]
  /** 刚刚完成的一步。 */
  last: { kind: 'start' } | { kind: 'reply' } | { kind: 'decision'; action: Action }
}

export type Action =
  | { action: 'agent'; id: string; text: string }
  | { action: 'user'; text: string }
  | { action: 'stop'; text: string }

export type Step =
  | { do: 'reply'; agentId: string }
  | { do: 'decide' }
  /** 等成员判断完再继续，不发新请求。 */
  | { do: 'hold' }
  | { do: 'wait'; reason: 'answered' | 'asked_user' | 'stopped' | 'budget' | 'invalid_target' }

export function next(turn: Turn): Step {
  const { hands = [], thinking = [] } = turn
  const reply = (id: string | undefined): Step => {
    if (id === undefined || !turn.candidates.includes(id)) return { do: 'wait', reason: 'invalid_target' }
    if (turn.replies >= MAX_REPLIES) return { do: 'wait', reason: 'budget' }
    return { do: 'reply', agentId: id }
  }
  const hand = hands.find((id) => turn.candidates.includes(id))
  /** 没有人被请时，仍要听完想说的人：会控看不到成员在别处知道的事。 */
  const listen = (reason: 'answered' | 'asked_user' | 'stopped'): Step =>
    hand !== undefined ? reply(hand) : thinking.length > 0 ? { do: 'hold' } : { do: 'wait', reason }

  if (turn.last.kind === 'start' && turn.mode === 'answer') return reply(turn.target)
  // 发言次数用尽就直接收尾，不再为“要不要结束”多花一次决策。
  if (turn.last.kind === 'reply' && turn.replies >= MAX_REPLIES) return { do: 'wait', reason: 'budget' }
  if (turn.mode === 'answer') return listen('answered')
  if (turn.last.kind === 'decision') {
    const { action } = turn.last
    return action.action === 'agent' ? reply(action.id) : listen(action.action === 'user' ? 'asked_user' : 'stopped')
  }
  if (turn.last.kind === 'reply' && hand !== undefined) return reply(hand)
  // 有人还在想，等一下：TA 可能知道别人不知道的事，应该排在补充的人前面。
  if (turn.last.kind === 'reply' && thinking.length > 0) return { do: 'hold' }
  return turn.decisions >= MAX_DECISIONS ? listen('stopped') : { do: 'decide' }
}

/** 会控的判断：每位候选现在开口有多大价值，以及要不要停下来问用户。 */
export type Verdict = {
  scores: readonly { id: string; score: number; text: string }[]
  /** 缺少只有用户才知道的信息的把握。 */
  ask: number
  /** 要问用户的话。只会打分的模型给不出，留空。 */
  question: string
}

const MAX_TEXT = 500
const clip = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, MAX_TEXT) : '')
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const within = (value: unknown, max: number): value is number => typeof value === 'number' && value >= 0 && value <= max

/** 分数在模型一侧是 0 到 4。每位候选都要有合格的分数，否则整体不合格。 */
export const LEVELS = 5
export function accept(raw: unknown, candidates: readonly string[]): Verdict | undefined {
  if (!isObject(raw) || !isObject(raw.scores)) return undefined
  const scores: { id: string; score: number; text: string }[] = []
  for (const id of candidates) {
    const item = raw.scores[id]
    if (!isObject(item) || !within(item.score, LEVELS - 1)) return undefined
    scores.push({ id, score: item.score / (LEVELS - 1), text: clip(item.text) })
  }
  const question = clip(raw.question)
  const ask = raw.ask === undefined ? (question === '' ? 0 : 1) : raw.ask
  return within(ask, 1) ? { scores, ask, question } : undefined
}

/** 由分数得出三个出口之一：请某位成员、问用户、结束。 */
export function settle(verdict: Verdict, replies: number): Action {
  const top = verdict.scores.toSorted((a, b) => b.score - a.score)[0]
  if (verdict.ask >= MUST_ASK) {
    if (verdict.question !== '') return { action: 'user', text: verdict.question }
    if (replies === 0 && top) return { action: 'agent', id: top.id, text: '还缺只有用户知道的信息，请只问用户最关键的一个问题。' }
    return { action: 'stop', text: '在等用户补充信息' }
  }
  // 用户的问题总要有人回答，所以第一位只比高低，不看够不够分。
  if (top && (replies === 0 || top.score >= WORTH_ADDING)) return { action: 'agent', id: top.id, text: top.text }
  return { action: 'stop', text: '再说只会重复' }
}
