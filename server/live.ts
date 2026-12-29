import type { ServerResponse } from 'node:http'

/** 定期断开让浏览器重连，使登录身份得到重新核对。 */
const MAX_AGE_MS = 10 * 60_000
/** 中间的代理会断开长时间没有数据的连接。 */
const KEEP_ALIVE_MS = 20_000

/** 向打开的页面推送两种消息：内容有变化（页面重新读取），以及正在生成的正文。 */
export class Live {
  readonly #clients = new Set<ServerResponse>()

  connect(response: ServerResponse, drafts: { runId: string; text: string }[], headers: Record<string, string>): void {
    response.writeHead(200, {
      ...headers, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no',
    })
    response.write(`retry: 1000\n${event('drafts', drafts)}`)
    this.#clients.add(response)
    const keepAlive = setInterval(() => response.write(':\n\n'), KEEP_ALIVE_MS)
    const expire = setTimeout(() => response.end(), MAX_AGE_MS)
    response.on('close', () => {
      clearInterval(keepAlive)
      clearTimeout(expire)
      this.#clients.delete(response)
    })
  }

  changed(): void {
    this.#send(event('changed', null))
  }

  text(runId: string, delta: string): void {
    this.#send(event('text', { runId, delta }))
  }

  /** 服务停止时断开所有页面，否则这些长连接会拖住退出。 */
  close(): void {
    for (const client of this.#clients) client.end()
  }

  #send(data: string): void {
    for (const client of this.#clients) client.write(data)
  }
}

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
