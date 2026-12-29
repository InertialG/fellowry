import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'

/** 与服务端保持一条推送连接。断开时浏览器会自动重连，另有定时读取兜底。 */
const texts = new Map<string, string>()
const textListeners = new Set<() => void>()
const changeListeners = new Set<() => void>()
const POLL_MS = 5000

let frame = 0
/** 同一帧内到达的多段文字合并成一次刷新。 */
function notifyText(): void {
  frame ||= requestAnimationFrame(() => {
    frame = 0
    for (const listener of textListeners) listener()
  })
}

export function connect(): () => void {
  const changed = () => { for (const listener of changeListeners) listener() }
  let source = open(changed)
  const timer = setInterval(() => {
    // 更新部署或登录过期时，浏览器会放弃重连，需要重新建立。
    if (source.readyState === EventSource.CLOSED) source = open(changed)
    changed()
  }, POLL_MS)
  document.addEventListener('visibilitychange', changed)
  return () => {
    source.close()
    clearInterval(timer)
    document.removeEventListener('visibilitychange', changed)
  }
}

function open(changed: () => void): EventSource {
  const source = new EventSource('/api/events')
  source.addEventListener('drafts', (event) => {
    texts.clear()
    for (const { runId, text } of JSON.parse(event.data) as { runId: string; text: string }[]) texts.set(runId, text)
    notifyText()
    changed()
  })
  source.addEventListener('text', (event) => {
    const { runId, delta } = JSON.parse(event.data) as { runId: string; delta: string }
    texts.set(runId, (texts.get(runId) ?? '') + delta)
    notifyText()
  })
  source.addEventListener('changed', changed)
  return source
}

/** 正在生成的正文。 */
export function useText(runId: string | undefined): string {
  return useSyncExternalStore(
    (notify) => { textListeners.add(notify); return () => textListeners.delete(notify) },
    () => (runId === undefined ? '' : texts.get(runId) ?? ''),
  )
}

/** 读取一份数据，并在服务端有变化时重新读取。较早发出、较晚返回的结果会被丢弃。 */
export function useServer<T>(read: () => Promise<T>, onError: (cause: unknown) => void) {
  const [value, setValue] = useState<T | null>(null)
  const order = useRef({ sent: 0, shown: 0 })
  const refresh = useCallback(async () => {
    const turn = ++order.current.sent
    try {
      const next = await read()
      if (turn < order.current.shown) return
      order.current.shown = turn
      setValue(next)
    } catch (cause) {
      onError(cause)
    }
  }, [read, onError])
  useEffect(() => {
    void refresh()
    const listener = () => void refresh()
    changeListeners.add(listener)
    return () => { changeListeners.delete(listener) }
  }, [refresh])
  return [value, refresh] as const
}
