import { ProviderError, type ModelResult, type Provider } from './provider.ts'
import type { Store } from './store.ts'

/** 把数据库里登记的步骤交给供应商执行。状态判断全部由 Store 的事务完成。 */
export class Engine {
  readonly #store: Store
  readonly #provider: Provider
  readonly #timeoutMs: number
  readonly #inFlight = new Map<string, AbortController>()

  constructor(store: Store, provider: Provider, timeoutMs = 90_000) {
    this.#store = store
    this.#provider = provider
    this.#timeoutMs = timeoutMs
  }

  /** 每次改动后调用：取消已失效的请求，启动新登记的步骤。 */
  sync(): void {
    for (const [runId, controller] of this.#inFlight) {
      if (!this.#store.isRunning(runId)) controller.abort()
    }
    for (const runId of this.#store.queuedRuns()) {
      this.#execute(runId).catch((error: unknown) => {
        // 日志只记运行 ID 和错误类型，不带正文。
        console.error(`run ${runId} 执行异常：${error instanceof Error ? error.name : 'unknown'}`)
      })
    }
  }

  async #execute(runId: string): Promise<void> {
    const claimed = this.#store.claim(runId)
    if (!claimed) return
    const controller = new AbortController()
    this.#inFlight.set(runId, controller)
    let timer: NodeJS.Timeout | undefined
    try {
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), this.#timeoutMs)
        timer.unref()
      })
      let result: ModelResult | 'timeout'
      try {
        // 取消只是尽力而为：供应商即使忽略信号、照常返回，也会在 publish 中被拒绝。
        result = await Promise.race([this.#provider.complete(claimed.model, claimed.request, controller.signal), timeout])
      } catch (error) {
        if (error instanceof ProviderError) this.#store.fail(runId, error.failure, error.usage)
        else this.#store.fail(runId, 'provider_error')
        return
      }
      if (result === 'timeout') this.#store.fail(runId, 'timeout')
      else if (result.text.trim() === '') this.#store.fail(runId, 'empty_reply', result.usage)
      else this.#store.publish(runId, result)
    } finally {
      clearTimeout(timer)
      controller.abort()
      this.#inFlight.delete(runId)
    }
    this.sync()
  }
}
