import { useSyncExternalStore } from 'react'

export type Draft = { readonly text: string }
const EMPTY: Draft = { text: '' }

/** 各讨论未发送的内容，切换讨论时保留。每次编辑都是一个新对象，用来判断发送期间有没有改过。 */
const drafts = new Map<string, Draft>()
const listeners = new Set<() => void>()

export function setDraft(threadId: string, text: string): void {
  drafts.set(threadId, { text })
  for (const notify of listeners) notify()
}

/** 发送成功后调用。用户在等待期间改过草稿时保留新内容。 */
export function clearSentDraft(threadId: string, sent: Draft): void {
  if (drafts.get(threadId) === sent) setDraft(threadId, '')
}

export function useDraft(threadId: string): Draft {
  return useSyncExternalStore(
    (notify) => { listeners.add(notify); return () => listeners.delete(notify) },
    () => drafts.get(threadId) ?? EMPTY,
  )
}

export const currentDraft = (threadId: string): Draft => drafts.get(threadId) ?? EMPTY
