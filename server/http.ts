import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extname, join, normalize, sep } from 'node:path'
import { KeysUnavailable, type Access } from './access.ts'
import type { Engine } from './engine.ts'
import type { Live } from './live.ts'
import { AppError, type Store } from './store.ts'

const MAX_BODY = 256 * 1024
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
}

/** 页面只加载自身资源，且不允许被其他网站嵌入。组件库会在页面里插入样式，因此放行内联样式，脚本不放行。 */
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
}

export type Gate = { publicHostname: string | null; access: Pick<Access, 'verify'> | null }

type Handler = (params: string[], body: Fields) => unknown

export function createApp(store: Store, engine: Engine, live: Live, staticDir: string, { publicHostname, access }: Gate): Server {
  const routes: [method: string, pattern: RegExp, handler: Handler][] = [
    ['GET', /^\/api\/state$/, () => ({
      models: store.models, agents: store.listAgents(), threads: store.listThreads(), experiences: store.describeExperiences(),
    })],
    ['POST', /^\/api\/agents$/, (_, body) => store.createAgent(agentFields(body))],
    ['GET', /^\/api\/agents\/([^/]+)\/history$/, ([id]) => store.agentHistory(id!)],
    ['PATCH', /^\/api\/agents\/([^/]+)$/, ([id], body) =>
      store.updateAgent(id!, { expectedVersion: body.integer('expectedVersion'), ...agentFields(body) })],
    ['DELETE', /^\/api\/agents\/([^/]+)$/, ([id], body) => {
      store.deleteAgent(id!, body.objects('experiences').map(experienceRef))
      return {}
    }],
    ['POST', /^\/api\/experiences$/, (_, body) =>
      store.createExperience({
        text: body.text('text', 20_000), condition: body.optionalString('condition', 500)?.trim(),
        ownerId: owner(body), sourceMessageId: body.optionalText('sourceMessageId', 100),
      })],
    ['PATCH', /^\/api\/experiences\/([^/]+)$/, ([id], body) =>
      store.updateExperience(id!, {
        expectedVersion: body.integer('expectedVersion'),
        text: body.optionalText('text', 20_000), condition: body.optionalString('condition', 500)?.trim(),
        ownerId: body.has('scope') ? owner(body) : undefined,
        enabled: body.has('enabled') ? body.boolean('enabled') : undefined,
      })],
    ['DELETE', /^\/api\/experiences\/([^/]+)$/, ([id], body) => {
      store.deleteExperience(id!, body.integer('expectedVersion'))
      return {}
    }],
    ['POST', /^\/api\/consents$/, (_, body) => {
      store.consent(body.text('provider', 100), body.text('disclosure', 100))
      return {}
    }],
    ['POST', /^\/api\/threads$/, (_, body) =>
      store.createThread({
        title: body.text('title', 100), background: body.optionalText('background', 20_000),
        members: body.has('members') ? body.objects('members').map(memberFields) : [],
      })],
    ['POST', /^\/api\/demo$/, () => store.createDemo()],
    ['POST', /^\/api\/threads\/([^/]+)\/notes$/, ([id], body) => store.addNote(id!, body.text('text', 500))],
    ['POST', /^\/api\/notes\/([^/]+)\/confirm$/, ([id]) => store.confirmNote(id!)],
    ['DELETE', /^\/api\/notes\/([^/]+)$/, ([id]) => {
      store.deleteNote(id!)
      return {}
    }],
    ['POST', /^\/api\/threads\/([^/]+)\/sealed$/, ([id], body) => store.setSealed(id!, body.boolean('sealed'))],
    ['GET', /^\/api\/threads\/([^/]+)$/, ([id]) => store.threadDetail(id!)],
    ['PATCH', /^\/api\/threads\/([^/]+)$/, ([id], body) => (body.has('title')
      ? store.renameThread(id!, body.text('title', 100))
      : store.updateBackground(id!, {
        expectedVersion: body.integer('expectedVersion'), background: body.string('background', 20_000),
      }))],
    ['DELETE', /^\/api\/threads\/([^/]+)$/, ([id], body) => {
      store.deleteThread(id!, body.objects('experiences').map((item) => ({ ...experienceRef(item), keep: item.boolean('keep') })))
      return {}
    }],
    ['POST', /^\/api\/threads\/([^/]+)\/archive$/, ([id], body) => store.setArchived(id!, body.boolean('archived'))],
    ['POST', /^\/api\/threads\/([^/]+)\/members$/, ([id], body) => store.invite(id!, memberFields(body))],
    ['DELETE', /^\/api\/threads\/([^/]+)\/members\/([^/]+)$/, ([id, agentId]) => {
      store.removeMember(id!, agentId!)
      return {}
    }],
    ['POST', /^\/api\/threads\/([^/]+)\/reflect$/, ([id]) => {
      store.requestReflection(id!)
      return {}
    }],
    ['POST', /^\/api\/threads\/([^/]+)\/turns$/, ([id], body) =>
      store.createTurn(id!, {
        operationId: body.text('operationId', 100),
        targetId: body.optionalText('targetId', 100),
        excluded: body.objects('excluded').map((item) => item.text('id', 100)),
        text: body.optionalText('text', 20_000),
        retryOf: body.optionalText('retryOf', 100),
      })],
    ['GET', /^\/api\/turns\/([^/]+)$/, ([id]) => store.turn(id!)],
    ['POST', /^\/api\/turns\/([^/]+)\/stop$/, ([id]) => store.stopTurn(id!)],
  ]

  return createServer(async (request, response) => {
    try {
      const path = (request.url ?? '/').split('?')[0]!
      // 探测方用容器 IP 访问，因此不核对 Host，也不返回任何数据。
      if (path === '/healthz' && request.method === 'GET') return send(response, 200, { ok: true })

      // 只接受本机地址和配置的域名，防止外部网页借域名重绑定读取内容。
      const hostname = hostnameOf(request.headers.host)
      if (hostname === undefined || (hostname !== publicHostname && !LOCAL_HOSTS.has(hostname))) {
        throw new AppError(403, 'host_not_allowed', '不接受从这个地址访问')
      }
      // Host 可以伪造，所以启用身份核对后，本机地址和静态页面也不例外。
      if (access) await authenticate(access, request)
      if (!path.startsWith('/api/')) return await serveStatic(staticDir, path, request, response)

      if (path === '/api/events' && request.method === 'GET') return live.connect(response, store.drafts(), SECURITY_HEADERS)
      const matches = routes.filter(([, pattern]) => pattern.test(path))
      if (matches.length === 0) throw new AppError(404, 'not_found', '没有这个接口')
      const route = matches.find(([method]) => method === request.method)
      if (!route) throw new AppError(405, 'method_not_allowed', '不支持的请求方法')
      const body = request.method === 'GET' ? new Fields({}) : await readBody(request)
      const result = route[2](route[1].exec(path)!.slice(1), body)
      if (request.method !== 'GET') engine.sync()
      send(response, 200, result)
    } catch (error) {
      if (response.headersSent) return void response.destroy()
      if (error instanceof AppError) {
        return send(response, error.status, { error: error.code, message: error.message, ...error.details })
      }
      console.error(`请求处理异常：${error instanceof Error ? error.stack : 'unknown'}`)
      send(response, 500, { error: 'internal', message: '服务内部错误' })
    }
  })
}

function agentFields(body: Fields) {
  return {
    name: body.optionalText('name', 50),
    intro: body.optionalString('intro', 500),
    instructions: body.optionalString('instructions', 10_000),
    modelId: body.optionalText('modelId', 100),
  }
}

function memberFields(body: Fields) {
  return { agentId: body.optionalText('agentId', 100), ...agentFields(body) }
}

function experienceRef(item: Fields) {
  return { id: item.text('id', 100), version: item.integer('version') }
}

/** 归属必须明说，缺失时不能默认成所有成员。 */
function owner(body: Fields): string | null {
  const scope = body.text('scope', 10)
  if (scope === 'all') return null
  if (scope === 'agent') return body.text('agentId', 100)
  throw invalid('scope')
}

/** 逐字段校验不可信输入。text 要求非空，string 允许空字符串。 */
class Fields {
  readonly #values: Record<string, unknown>
  constructor(values: Record<string, unknown>) {
    this.#values = values
  }
  string(key: string, max: number): string {
    const value = this.#values[key]
    if (typeof value !== 'string' || value.length > max) throw invalid(key)
    return value
  }
  text(key: string, max: number): string {
    const value = this.string(key, max).trim()
    if (value === '') throw invalid(key)
    return value
  }
  optionalString(key: string, max: number): string | undefined {
    return this.#values[key] === undefined ? undefined : this.string(key, max)
  }
  optionalText(key: string, max: number): string | undefined {
    return this.#values[key] === undefined ? undefined : this.text(key, max)
  }
  integer(key: string): number {
    const value = this.#values[key]
    if (!Number.isSafeInteger(value)) throw invalid(key)
    return value as number
  }
  has(key: string): boolean {
    return this.#values[key] !== undefined
  }
  boolean(key: string): boolean {
    const value = this.#values[key]
    if (typeof value !== 'boolean') throw invalid(key)
    return value
  }
  objects(key: string): Fields[] {
    const value = this.#values[key]
    if (!Array.isArray(value) || !value.every(isObject)) throw invalid(key)
    return value.map((item) => new Fields(item))
  }
}

function invalid(key: string): AppError {
  return new AppError(400, 'invalid_field', `字段 ${key} 缺失、为空或超出长度`, { field: key })
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readBody(request: IncomingMessage): Promise<Fields> {
  // 要求 JSON 类型，使其他网站的跨域写请求必须先过预检，而本服务不应答预检。
  if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
    throw new AppError(415, 'json_required', '请求需为 JSON')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY) throw new AppError(413, 'body_too_large', '内容过长')
    chunks.push(chunk)
  }
  let value: unknown
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    throw new AppError(400, 'invalid_json', 'JSON 格式有误')
  }
  if (!isObject(value)) throw new AppError(400, 'invalid_json', '请求内容需为对象')
  return new Fields(value)
}

function hostnameOf(host: string | undefined): string | undefined {
  return host?.replace(/:\d+$/, '').toLowerCase()
}

async function authenticate(access: NonNullable<Gate['access']>, request: IncomingMessage): Promise<void> {
  const token = request.headers['cf-access-jwt-assertion']
  const verdict = await access.verify(typeof token === 'string' ? token : undefined).catch((error: unknown) => {
    if (error instanceof KeysUnavailable) throw new AppError(503, 'access_keys_unavailable', '暂时无法核对登录身份，请稍后再试')
    throw error
  })
  if (verdict === 'invalid') throw new AppError(401, 'login_required', '登录已失效，请重新登录')
  if (verdict === 'email_not_allowed') throw new AppError(403, 'email_not_allowed', '这个邮箱不在允许名单中')
}

function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}

async function serveStatic(root: string, path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== 'GET') throw new AppError(405, 'method_not_allowed', '不支持的请求方法')
  let relative: string
  try {
    relative = path === '/' ? 'index.html' : normalize(decodeURIComponent(path)).replace(/^[/\\]+/, '')
  } catch {
    throw new AppError(400, 'invalid_path', '路径有误')
  }
  const type = TYPES[extname(relative)]
  if (!type || relative.split(sep).includes('..')) throw new AppError(404, 'not_found', '找不到页面')
  const content = await readFile(join(root, relative)).catch(() => {
    throw new AppError(404, 'not_found', path === '/' ? '页面尚未构建，请先运行 npm run build' : '找不到页面')
  })
  // 每次都重新读取，更新版本后不会继续使用旧页面。
  response.writeHead(200, { ...SECURITY_HEADERS, 'content-type': type, 'cache-control': 'no-cache' })
  response.end(content)
}
