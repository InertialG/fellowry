import type { ModelProfile } from '../server/provider.ts'
import type { Agent, Provided, Store, Turn } from '../server/store.ts'

export type { Agent, Provided, Turn }
export type Experience = ReturnType<Store['describeExperiences']>[number]
export type ThreadItem = ReturnType<Store['listThreads']>[number]
export type State = { models: ModelProfile[]; agents: Agent[]; threads: ThreadItem[]; experiences: Experience[] }
export type ThreadDetail = ReturnType<Store['threadDetail']>
export type AgentHistory = ReturnType<Store['agentHistory']>
export type Disclosure = NonNullable<ModelProfile['disclosure']>
/** 执行一次用户操作，失败时提示原因。返回是否成功。 */
export type Act = (work: () => Promise<unknown>) => Promise<boolean>

export class ApiError extends Error {
  readonly status: number
  readonly body: Record<string, unknown>
  constructor(status: number, message: string, body: Record<string, unknown> = {}) {
    super(message)
    this.status = status
    this.body = body
  }
}

/** 登录过期。Access 会拦下请求，此时返回的不是本服务的内容。 */
export class LoginExpired extends ApiError {
  constructor() {
    super(401, '登录已过期')
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    // 带上这个标记后，Access 在登录过期时返回 401，而不是跳转到登录页。
    headers: { 'x-requested-with': 'XMLHttpRequest', ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
    redirect: 'manual',
  })
  if (response.status === 401 || response.type === 'opaqueredirect') throw new LoginExpired()
  const value = await response.json()
  if (!response.ok) throw new ApiError(response.status, value.message, value)
  return value as T
}
