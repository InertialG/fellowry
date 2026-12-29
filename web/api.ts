import type { ModelProfile } from '../server/provider.ts'
import type { Agent, Store, Turn } from '../server/store.ts'

export type { Agent, Turn }
export type State = { models: ModelProfile[]; agents: Agent[]; threads: ReturnType<Store['listThreads']> }
export type ThreadDetail = ReturnType<Store['threadDetail']>
export type Preview = ReturnType<Store['preview']>

export class ApiError extends Error {}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api${path}`, method === 'GET' ? {} : {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
  })
  const value = await response.json()
  if (!response.ok) throw new ApiError(value.message)
  return value as T
}
