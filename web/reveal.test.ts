import assert from 'node:assert/strict'
import { test } from 'node:test'
import { advance } from './reveal.ts'

test('文字一阵一阵地到，显示的速度仍然平稳，写完后很快显示完', () => {
  const frame = 0.032
  let state = { at: 0, speed: 25 }
  let total = 0
  const steps: number[] = []
  for (let index = 0; index < 150; index++) {
    // 平均每秒约 180 字，每 0.32 秒到一批。
    if (index % 10 === 0) total += 58
    const next = advance(state.at, state.speed, total, frame, false)
    steps.push(next.at - state.at)
    state = next
  }
  const steady = steps.slice(60)
  assert.ok(Math.min(...steady) > 0, '中途没有停住')
  assert.ok(Math.max(...steady) / Math.min(...steady) < 2, `${Math.min(...steady)} ${Math.max(...steady)}`)
  assert.ok(total - state.at < 180, '落后不到一秒')
  let frames = 0
  while (state.at < total) { state = advance(state.at, state.speed, total, frame, true); frames++ }
  assert.ok(frames * frame < 1, `${frames}`)
})
