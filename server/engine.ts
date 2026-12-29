import type { Live } from './live.ts'
import { ProviderError, isSpoken, type Call, type ModelResult, type Provider, type ProviderFailure, type Usage } from './provider.ts'
import type { Store } from './store.ts'

const DEFAULT_TIMEOUTS: Record<Call['kind'], number> = { reply: 180_000, speak: 60_000, check: 12_000, decide: 12_000, reflect: 60_000 }
/** setTimeout 的上限约 24 天，这里取短一些，到时再算。 */
const MAX_WAIT_MS = 60 * 60_000

type Failure = { error: 'timeout' | 'empty_reply' | ProviderFailure; usage: Usage | null; detail?: string }

/** 把数据库里登记的步骤和总结交给供应商执行。状态判断全部由 Store 的事务完成。 */
export class Engine {
  readonly #store: Store
  readonly #provider: Provider
  readonly #live: Live | null
  readonly #timeouts: Record<Call['kind'], number>
  readonly #inFlight = new Map<string, { controller: AbortController; wanted: () => boolean }>()
  #timer: NodeJS.Timeout | undefined

  constructor(store: Store, provider: Provider, live: Live | null = null, timeouts: Partial<Record<Call['kind'], number>> = {}) {
    this.#store = store
    this.#provider = provider
    this.#live = live
    this.#timeouts = { ...DEFAULT_TIMEOUTS, ...timeouts }
  }

  /** 每次改动后调用：取消已失效的请求，启动新登记的步骤，并安排下一次总结。 */
  sync(): void {
    for (const { controller, wanted } of this.#inFlight.values()) {
      if (!wanted()) controller.abort()
    }
    for (const id of this.#store.queuedRuns()) this.#start(id, () => this.#reply(id))
    for (const id of this.#store.queuedChecks()) this.#start(id, () => this.#check(id))
    for (const id of this.#store.dueReflections()) this.#start(id, () => this.#reflect(id))
    clearTimeout(this.#timer)
    const next = this.#store.nextReflectionAt()
    if (next !== null) {
      this.#timer = setTimeout(() => this.sync(), Math.min(Math.max(next - Date.now(), 0) + 1, MAX_WAIT_MS))
      this.#timer.unref()
    }
    this.#live?.changed()
  }

  /** 停止安排新的总结。 */
  close(): void {
    clearTimeout(this.#timer)
  }

  #start(id: string, work: () => Promise<void>): void {
    work().catch((error: unknown) => {
      // 日志只记 ID 和错误类型，不带正文。
      console.error(`${id} 执行异常：${error instanceof Error ? error.name : 'unknown'}`)
    })
  }

  async #reply(runId: string): Promise<void> {
    const claimed = this.#store.claim(runId)
    if (!claimed) return
    const onText = isSpoken(claimed.call)
      ? (delta: string) => { if (this.#store.draft(runId, delta)) this.#live?.text(runId, delta) }
      : undefined
    const result = await this.#call(runId, claimed.model, claimed.call, () => this.#store.isRunning(runId), onText)
    if ('error' in result) this.#store.fail(runId, result.error, result.usage)
    else this.#store.publish(runId, result)
    this.sync()
  }

  /** 与会控同时进行，互不等待。出错或超时只当作没有举手，不影响讨论。 */
  async #check(id: string): Promise<void> {
    const claimed = this.#store.claimCheck(id)
    if (!claimed) return
    const result = await this.#call(id, claimed.model, claimed.call, () => this.#store.isChecking(id))
    this.#store.finishCheck(id, result)
    this.sync()
  }

  async #reflect(threadId: string): Promise<void> {
    const begun = this.#store.beginReflection(threadId)
    if (!begun) return
    this.#live?.changed()
    const result = await this.#call(begun.id, begun.model, begun.call, () => this.#store.isReflecting(begun.id))
    this.#store.finishReflection(begun.id, result)
    this.sync()
  }

  async #call(
    id: string, model: string, call: Call, wanted: () => boolean, onText?: (delta: string) => void,
  ): Promise<ModelResult | Failure> {
    const controller = new AbortController()
    this.#inFlight.set(id, { controller, wanted })
    const result = await this.#attempt(id, model, call, controller, onText)
    // 只记类型和状态码，不带正文。用户自己停下或改了内容的不算失败。
    if ('error' in result && wanted()) console.error(`${call.kind} ${id} 失败：${[result.error, result.detail].filter(Boolean).join(' ')}`)
    return result
  }

  async #attempt(
    id: string, model: string, call: Call, controller: AbortController, onText?: (delta: string) => void,
  ): Promise<ModelResult | Failure> {
    let timer: NodeJS.Timeout | undefined
    try {
      const timeout = new Promise<Failure>((resolve) => {
        timer = setTimeout(() => resolve({ error: 'timeout', usage: null }), this.#timeouts[call.kind])
        timer.unref()
      })
      // 取消只是尽力而为：供应商即使忽略信号、照常返回，也会在写入时被拒绝。
      const result = await Promise.race([this.#provider.complete(model, call, controller.signal, onText), timeout])
      return !('error' in result) && result.text.trim() === '' ? { error: 'empty_reply', usage: result.usage } : result
    } catch (error) {
      return error instanceof ProviderError ? { error: error.failure, usage: error.usage, detail: error.detail } : { error: 'provider_error', usage: null }
    } finally {
      clearTimeout(timer)
      controller.abort()
      this.#inFlight.delete(id)
    }
  }
}
