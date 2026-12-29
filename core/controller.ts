/**
 * 发言调度策略。纯函数，不访问数据库、网络或模型。
 * next  根据一轮的已知状态给出下一步。
 * accept 校验决策模型返回的不可信内容。
 */

export const MAX_REPLIES = 3
export const MAX_DECISIONS = 4

export type Turn = {
  /** answer：用户已指定成员（单人或点名）。auto：由决策模型选人。 */
  mode: 'answer' | 'auto'
  /** 已加入本讨论、可以发言的成员 ID。 */
  candidates: readonly string[]
  /** answer 模式下用户指定的成员。 */
  target?: string
  /** 已用的成员请求次数，调用前预扣。 */
  replies: number
  /** 已用的决策次数，调用前预扣。 */
  decisions: number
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
  | { do: 'wait'; reason: 'answered' | 'asked_user' | 'stopped' | 'budget' | 'invalid_target' }

export function next(turn: Turn): Step {
  const reply = (id: string | undefined): Step => {
    if (id === undefined || !turn.candidates.includes(id)) return { do: 'wait', reason: 'invalid_target' }
    if (turn.replies >= MAX_REPLIES) return { do: 'wait', reason: 'budget' }
    return { do: 'reply', agentId: id }
  }

  if (turn.mode === 'answer') {
    return turn.last.kind === 'start' ? reply(turn.target) : { do: 'wait', reason: 'answered' }
  }

  // 发言次数用尽就直接收尾，不再为“要不要结束”多花一次决策。
  if (turn.last.kind === 'reply' && turn.replies >= MAX_REPLIES) return { do: 'wait', reason: 'budget' }
  if (turn.last.kind === 'decision') {
    const { action } = turn.last
    if (action.action === 'agent') return reply(action.id)
    return { do: 'wait', reason: action.action === 'user' ? 'asked_user' : 'stopped' }
  }
  return turn.decisions >= MAX_DECISIONS ? { do: 'wait', reason: 'budget' } : { do: 'decide' }
}

export type Accepted =
  | { ok: true; action: Action }
  | { ok: false; error: 'malformed' | 'not_a_candidate' | 'reply_budget' }

const MAX_TEXT = 500

export function accept(raw: unknown, turn: Pick<Turn, 'candidates' | 'replies'>): Accepted {
  const malformed: Accepted = { ok: false, error: 'malformed' }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return malformed
  const value = raw as Record<string, unknown>
  if (typeof value.text !== 'string') return malformed
  const text = value.text.trim()
  if (text === '' || text.length > MAX_TEXT) return malformed

  const keys = Object.keys(value).sort().join()
  if (value.action === 'user' || value.action === 'stop') {
    return keys === 'action,text' ? { ok: true, action: { action: value.action, text } } : malformed
  }
  if (value.action !== 'agent' || typeof value.id !== 'string' || keys !== 'action,id,text') return malformed
  if (!turn.candidates.includes(value.id)) return { ok: false, error: 'not_a_candidate' }
  if (turn.replies >= MAX_REPLIES) return { ok: false, error: 'reply_budget' }
  return { ok: true, action: { action: 'agent', id: value.id, text } }
}
