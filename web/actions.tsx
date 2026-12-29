import { useSyncExternalStore } from 'react'
import { api, ApiError, type Disclosure, type Turn } from './api.ts'
import { Button, Modal } from './components/ui.tsx'

type Pending = { provider: string; disclosure: Disclosure; answer: (agreed: boolean) => void }
let pending: Pending | null = null
const listeners = new Set<() => void>()
function setPending(value: Pending | null): void {
  pending = value
  for (const listener of listeners) listener()
}

/** 服务端要求先确认供应商说明时，弹出说明，同意后重做一次原来的操作。用户拒绝则返回 undefined。 */
export async function withConsent<T>(work: () => Promise<T>): Promise<T | undefined> {
  for (;;) {
    try {
      return await work()
    } catch (cause) {
      if (!(cause instanceof ApiError) || cause.body.error !== 'consent_required') throw cause
      const { provider, disclosure } = cause.body as unknown as Pending
      const agreed = await new Promise<boolean>((answer) => setPending({ provider, disclosure, answer }))
      setPending(null)
      if (!agreed) return undefined
      await api('POST', '/consents', { provider, disclosure: disclosure.version })
    }
  }
}

export function ConsentDialog() {
  const value = useSyncExternalStore((notify) => { listeners.add(notify); return () => listeners.delete(notify) }, () => pending)
  if (!value) return null
  const { provider, disclosure, answer } = value
  return (
    <Modal open onClose={() => answer(false)} title={`内容将发送给 ${provider}`} description="确认一次后不再询问，说明有变化时会重新确认。">
      <div className="grid gap-3 text-sm leading-6">
        <p>{disclosure.scope}</p>
        <p className="text-muted-foreground">{disclosure.text}</p>
        <p className="flex gap-4">
          {disclosure.links.map((link) => <a key={link.url} className="text-primary underline underline-offset-4" href={link.url} target="_blank" rel="noreferrer">{link.label}</a>)}
        </p>
        <div className="mt-2 flex justify-end gap-2">
          <Button onClick={() => answer(false)}>先不发送</Button>
          <Button variant="primary" onClick={() => answer(true)}>同意并发送</Button>
        </div>
      </div>
    </Modal>
  )
}

export type Ask = { targetId?: string; excluded: readonly string[]; text?: string; retryOf?: string }

/** 网络中断时不知道是否已送达，同样的内容再次发送须沿用同一编号，避免重复提问。 */
const operations = new Map<string, { key: string; id: string }>()

/** 发送问题。返回是否已送达。 */
export async function ask(threadId: string, input: Ask): Promise<boolean> {
  const key = JSON.stringify(input)
  let operation = operations.get(threadId)
  if (operation?.key !== key) operations.set(threadId, operation = { key, id: crypto.randomUUID() })
  const turn = await withConsent(() => api<Turn>('POST', `/threads/${threadId}/turns`, {
    ...input, excluded: input.excluded.map((id) => ({ id })), operationId: operation.id,
  }))
  if (!turn) return false
  operations.delete(threadId)
  return true
}
