import { useEffect, useRef, useState } from 'react'

/** 供应商的文字一阵一阵地到。显示时比收到的稍慢一点，用这段时间把速度抹平。 */
const LAG_S = 0.6
/** 回答已经写完后，剩下的在这段时间内显示完。 */
const TAIL_S = 0.35
const MIN_SPEED = 25
const FRAME_MS = 30

/** 每次回答已经显示到第几个字。写完后换成正式消息时，从这里接着显示。 */
const shown = new Map<string, number>()

/** 根据积压的字数，算出这一帧之后显示到哪里。speed 逐渐变化，不突然加速或停住。 */
export function advance(at: number, speed: number, total: number, seconds: number, done: boolean): { at: number; speed: number } {
  const target = Math.max((total - at) / (done ? TAIL_S : LAG_S), MIN_SPEED)
  const next = done ? Math.max(target, speed) : speed + (target - speed) * Math.min(1, seconds * 4)
  return { at: Math.min(total, at + next * seconds), speed: next }
}

/** 逐步显示正文。done 表示正文不会再变；不是刚刚写完的正文直接全部显示。 */
export function useReveal(runId: string | null, text: string, done: boolean): string {
  const [at, setAt] = useState(() => (runId === null ? text.length : shown.get(runId) ?? text.length))
  const now = useRef({ at, speed: MIN_SPEED, total: text.length })
  now.current.total = text.length
  const waiting = at < text.length

  useEffect(() => {
    if (runId === null || !waiting) return
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      now.current.at = text.length
      setAt(text.length)
      return
    }
    let last = performance.now()
    let frame = requestAnimationFrame(function step(time) {
      frame = requestAnimationFrame(step)
      if (time - last < FRAME_MS) return
      const { at, speed, total } = now.current
      Object.assign(now.current, advance(at, speed, total, Math.min(time - last, 250) / 1000, done))
      last = time
      shown.set(runId, now.current.at)
      setAt(now.current.at)
    })
    return () => cancelAnimationFrame(frame)
  }, [runId, waiting, done])

  // 正式消息显示完后不再需要记录。
  useEffect(() => {
    if (runId !== null && done && !waiting) shown.delete(runId)
    else if (runId !== null && !done) shown.set(runId, now.current.at)
  }, [runId, done, waiting])

  if (!waiting) return text
  const end = Math.floor(at)
  // 不把一个表情符号切成两半。
  return text.slice(0, /[\uD800-\uDBFF]/.test(text[end - 1] ?? '') ? end - 1 : end)
}
