import assert from 'node:assert/strict'
import { test } from 'node:test'
import { accept, next, type Action, type Turn } from './controller.ts'

const base: Turn = { mode: 'answer', candidates: ['a', 'b'], replies: 0, decisions: 0, last: { kind: 'start' } }

test('点名只请求该成员一次，全程不经过决策模型', () => {
  assert.deepEqual(next({ ...base, target: 'b' }), { do: 'reply', agentId: 'b' })
  assert.deepEqual(next({ ...base, target: 'b', replies: 1, last: { kind: 'reply' } }), { do: 'wait', reason: 'answered' })
})

test('未指定成员或指定了讨论外的成员时不发请求', () => {
  assert.deepEqual(next(base), { do: 'wait', reason: 'invalid_target' })
  assert.deepEqual(next({ ...base, target: 'x' }), { do: 'wait', reason: 'invalid_target' })
})

/** 用固定的决策输出回放一整轮，返回实际发生的步骤。 */
function replay(outputs: unknown[]) {
  const turn: Turn = { ...base, mode: 'auto' }
  const trace: string[] = []
  for (;;) {
    const step = next(turn)
    if (step.do === 'wait') return [...trace, step.reason]
    if (step.do === 'reply') {
      turn.replies++
      trace.push(step.agentId)
      turn.last = { kind: 'reply' }
      continue
    }
    const result = accept(outputs[Math.min(turn.decisions, outputs.length - 1)], turn)
    turn.decisions++
    if (!result.ok) return [...trace, result.error]
    turn.last = { kind: 'decision', action: result.action }
  }
}

const pick = (id: string): Action => ({ action: 'agent', id, text: '请继续' })

test('自动模式：两人发言后向用户提问', () => {
  assert.deepEqual(replay([pick('a'), pick('b'), { action: 'user', text: '比较哪个时间段？' }]), ['a', 'b', 'asked_user'])
})

test('自动模式：首轮可以直接结束', () => {
  assert.deepEqual(replay([{ action: 'stop', text: '问题已答完' }]), ['stopped'])
})

test('自动模式：一直选人时，第三条回复后不能再选', () => {
  assert.deepEqual(replay([pick('a')]), ['a', 'a', 'a', 'reply_budget'])
})

test('自动模式：第三条回复后仍可提问或结束', () => {
  assert.deepEqual(replay([pick('a'), pick('b'), pick('a'), { action: 'stop', text: '完成' }]), ['a', 'b', 'a', 'stopped'])
})

test('决策次数用尽后不再请求决策', () => {
  assert.deepEqual(next({ ...base, mode: 'auto', decisions: 4, last: { kind: 'reply' } }), { do: 'wait', reason: 'budget' })
})

test('拒绝越界成员和不合格式的决策输出', () => {
  assert.deepEqual(accept(pick('x'), base), { ok: false, error: 'not_a_candidate' })
  for (const raw of [
    null, 'stop', [], {}, { action: 'stop' }, { action: 'stop', text: '  ' }, { action: 'invite', text: 'x' },
    { action: 'agent', text: '缺 ID' }, { action: 'agent', id: 1, text: 'x' }, { action: 'stop', text: 'x', id: 'a' },
    { action: 'user', text: '长'.repeat(501) },
  ]) assert.deepEqual(accept(raw, base), { ok: false, error: 'malformed' })
})
