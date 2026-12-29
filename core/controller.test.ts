import assert from 'node:assert/strict'
import { test } from 'node:test'
import { accept, next, settle, type Turn } from './controller.ts'

const base: Turn = { mode: 'answer', candidates: ['a', 'b'], replies: 0, decisions: 0, last: { kind: 'start' } }

test('点名只请求该成员一次，全程不经过决策模型，但其他人举手仍能说', () => {
  assert.deepEqual(next({ ...base, target: 'b' }), { do: 'reply', agentId: 'b' })
  assert.deepEqual(next({ ...base, target: 'b', replies: 1, last: { kind: 'reply' }, thinking: ['a'] }), { do: 'hold' })
  assert.deepEqual(next({ ...base, target: 'b', replies: 1, last: { kind: 'reply' }, hands: ['a'] }), { do: 'reply', agentId: 'a' })
  assert.deepEqual(next({ ...base, target: 'b', replies: 1, last: { kind: 'reply' } }), { do: 'wait', reason: 'answered' })
})

test('未指定成员或指定了讨论外的成员时不发请求', () => {
  assert.deepEqual(next(base), { do: 'wait', reason: 'invalid_target' })
  assert.deepEqual(next({ ...base, target: 'x' }), { do: 'wait', reason: 'invalid_target' })
})

const scores = (a: number, b = 0) => ({ scores: { a: { score: a, text: '请继续' }, b: { score: b, text: '' } } })

/** 用固定的打分结果回放一整轮，返回实际发生的步骤。 */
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
    const verdict = accept(outputs[Math.min(turn.decisions, outputs.length - 1)], turn.candidates)
    turn.decisions++
    if (!verdict) return [...trace, 'malformed']
    turn.last = { kind: 'decision', action: settle(verdict, turn.replies) }
  }
}

test('自动模式：第一位只比高低，之后分数够高才再请人', () => {
  assert.deepEqual(replay([scores(1, 0), scores(0, 3), scores(2, 2)]), ['a', 'b', 'stopped'])
})

test('自动模式：缺用户的信息时停下来问；只会打分的模型写不出问题，就请成员来问', () => {
  assert.deepEqual(replay([{ ...scores(3), question: '比较哪个时间段？' }]), ['asked_user'])
  assert.deepEqual(replay([{ ...scores(1, 3), ask: 0.9 }]), ['b', 'stopped'])
  assert.deepEqual(replay([{ ...scores(3), ask: 0.3 }, scores(0)]), ['a', 'stopped'])
})

test('自动模式：第三条回复后直接收尾，不再请求决策', () => {
  assert.deepEqual(replay([scores(4)]), ['a', 'a', 'a', 'budget'])
  assert.deepEqual(next({ ...base, mode: 'auto', replies: 3, decisions: 3, last: { kind: 'reply' } }), { do: 'wait', reason: 'budget' })
})

const stop: Turn['last'] = { kind: 'decision', action: { action: 'stop', text: '' } }
const auto: Turn = { ...base, mode: 'auto', replies: 1, decisions: 2 }

test('会控说可以结束时，举手的成员仍然能说；还有人没判断完就先等', () => {
  assert.deepEqual(next({ ...auto, last: stop, hands: ['b'] }), { do: 'reply', agentId: 'b' })
  assert.deepEqual(next({ ...auto, last: stop, thinking: ['b'] }), { do: 'hold' })
  assert.deepEqual(next({ ...auto, last: stop }), { do: 'wait', reason: 'stopped' })
  // 刚有人说完，有人举手就直接轮到 TA，省一次打分。
  assert.deepEqual(next({ ...auto, last: { kind: 'reply' }, hands: ['x', 'b'] }), { do: 'reply', agentId: 'b' })
  // 还有人在想就等一下，不先请别人来补充。
  assert.deepEqual(next({ ...auto, last: { kind: 'reply' }, thinking: ['b'] }), { do: 'hold' })
})

test('会控选中的成员不用等 TA 判断完，直接开口', () => {
  const last: Turn['last'] = { kind: 'decision', action: { action: 'agent', id: 'b', text: '' } }
  assert.deepEqual(next({ ...auto, last, thinking: ['b'] }), { do: 'reply', agentId: 'b' })
})

test('举手也受发言次数限制', () => {
  assert.deepEqual(next({ ...auto, replies: 3, last: { kind: 'reply' }, hands: ['b'] }), { do: 'wait', reason: 'budget' })
})

test('决策次数用尽后不再请求决策', () => {
  assert.deepEqual(next({ ...base, mode: 'auto', decisions: 4, last: { kind: 'reply' } }), { do: 'wait', reason: 'stopped' })
})

test('拒绝不合格式的打分', () => {
  for (const raw of [
    null, 'stop', [], {}, { scores: [] }, { scores: { a: { score: 3 } } }, { scores: { a: { score: 5 }, b: { score: 0 } } },
    { scores: { a: { score: '3' }, b: { score: 0 } } }, { ...scores(3), ask: 2 }, { ...scores(3), ask: null },
  ]) assert.equal(accept(raw, base.candidates), undefined)
  // 多出来的候选直接忽略。
  assert.deepEqual(accept({ scores: { a: { score: 4 }, b: { score: 0 }, x: { score: 4 } } }, base.candidates)!.scores.map((item) => item.id), ['a', 'b'])
})
