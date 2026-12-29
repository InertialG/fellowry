import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto'

const REFETCH_MS = 10_000
const FETCH_TIMEOUT_MS = 5000
const LEEWAY_SECONDS = 30

/** 暂时取不到公钥，无法判断凭据真伪。 */
export class KeysUnavailable extends Error {}

type PublicKey = JsonWebKey & { kid?: unknown }

async function download(issuer: string): Promise<unknown> {
  const response = await fetch(`${issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: 'error' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}

export type AccessConfig = {
  issuer: string
  audience: string
  /** 允许的邮箱，小写。 */
  emails: readonly string[]
}
export type Verdict = 'ok' | 'invalid' | 'email_not_allowed'

/**
 * 核对 Cloudflare Access 附在每个请求上的签名凭据。
 * 谁能登录由 Access 的策略决定；这里确认请求确实经过了它，
 * 并再核对一次邮箱，绕过它直连服务的请求会被拒绝。
 */
export class Access {
  readonly #config: AccessConfig
  readonly #download: (issuer: string) => Promise<unknown>
  readonly #now: () => number
  #keys = new Map<string, KeyObject>()
  #loading: Promise<void> | null = null
  #lastAttempt = -Infinity
  #lastFailed = false

  constructor(config: AccessConfig, options: { download?: typeof download; now?: () => number } = {}) {
    this.#config = config
    this.#download = options.download ?? download
    this.#now = options.now ?? Date.now
  }

  /** 取不到公钥时抛出 KeysUnavailable。 */
  async verify(token: string | undefined): Promise<Verdict> {
    const parts = token?.split('.') ?? []
    if (parts.length !== 3) return 'invalid'
    const [head, payload, signature] = parts as [string, string, string]
    const header = decode(head)
    // 只接受 RS256，不能由凭据自己决定算法。
    if (header?.alg !== 'RS256' || typeof header.kid !== 'string') return 'invalid'

    const key = await this.#key(header.kid)
    if (!key || !verify('RSA-SHA256', Buffer.from(`${head}.${payload}`), key, Buffer.from(signature, 'base64url'))) return 'invalid'

    const claims = decode(payload)
    if (!claims) return 'invalid'
    const now = this.#now() / 1000
    const valid = claims.iss === this.#config.issuer &&
      (Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(this.#config.audience) &&
      typeof claims.exp === 'number' && claims.exp > now &&
      (claims.nbf === undefined || (typeof claims.nbf === 'number' && claims.nbf <= now + LEEWAY_SECONDS))
    if (!valid) return 'invalid'
    return typeof claims.email === 'string' && this.#config.emails.includes(claims.email.toLowerCase()) ? 'ok' : 'email_not_allowed'
  }

  /** 遇到没见过的公钥编号时重新下载，以跟上 Access 的定期更换。限制频率，避免伪造的编号引发大量下载。 */
  async #key(kid: string): Promise<KeyObject | undefined> {
    if (!this.#keys.has(kid)) {
      if (!this.#loading && this.#now() - this.#lastAttempt >= REFETCH_MS) {
        this.#lastAttempt = this.#now()
        this.#loading = this.#load().finally(() => { this.#loading = null })
      }
      await this.#loading
      if (!this.#keys.has(kid) && this.#lastFailed) throw new KeysUnavailable()
    }
    return this.#keys.get(kid)
  }

  async #load(): Promise<void> {
    try {
      const { keys } = await this.#download(this.#config.issuer) as { keys: PublicKey[] }
      const loaded = new Map<string, KeyObject>()
      for (const jwk of keys) {
        if (jwk.kty === 'RSA' && typeof jwk.kid === 'string') loaded.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }))
      }
      this.#keys = loaded
      this.#lastFailed = false
    } catch (error) {
      // 保留已有公钥，已登录的访问不受影响。
      this.#lastFailed = true
      console.error(`读取 Access 公钥失败：${error instanceof Error ? error.message : 'unknown'}`)
    }
  }
}

function decode(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}
