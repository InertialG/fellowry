import type { ModelProfile } from '../server/provider.ts'
import type { Agent, Experience, Provided, Store, Turn } from '../server/store.ts'

export type { Agent, Experience, Provided, Turn }
export type State = { models: ModelProfile[]; agents: Agent[]; threads: ReturnType<Store['listThreads']>; experiences: Experience[] }
/** 执行一次用户操作，返回是否成功。 */
export type Act = (work: () => Promise<unknown>) => Promise<boolean>
export type ThreadDetail = ReturnType<Store['threadDetail']>
export type Preview = ReturnType<Store['preview']>

export class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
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
  if (!response.ok) throw new ApiError(response.status, value.message)
  return value as T
}
