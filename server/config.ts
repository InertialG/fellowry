import { fileURLToPath } from 'node:url'
import type { AccessConfig } from './access.ts'

export type Config = {
  database: string
  port: number
  /** 监听地址。 */
  host: string
  /** 除本机地址外，允许用来访问的域名。 */
  publicHostname: string | null
  /** 为空时不核对身份，仅允许纯本机使用。 */
  access: AccessConfig | null
}

const ACCESS_NAMES = 'FELLOWRY_ACCESS_TEAM_URL、FELLOWRY_ACCESS_AUD 和 FELLOWRY_ACCESS_EMAILS'
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])

/** 读取并核对环境变量。别的机器能访问到时必须核对身份，否则拒绝启动。 */
export function readConfig(env: NodeJS.ProcessEnv): Config {
  // 空字符串按未设置处理，方便在部署文件里留空。
  const value = (name: string) => env[name] || undefined

  const port = Number(value('PORT') ?? 4310)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT 需为 0 到 65535 的整数')

  const host = value('FELLOWRY_HOST') ?? '127.0.0.1'
  const publicUrl = value('FELLOWRY_PUBLIC_URL')
  const publicHostname = publicUrl === undefined ? null : httpsUrl('FELLOWRY_PUBLIC_URL', publicUrl).hostname

  const team = value('FELLOWRY_ACCESS_TEAM_URL')
  const audience = value('FELLOWRY_ACCESS_AUD')
  const emails = (value('FELLOWRY_ACCESS_EMAILS') ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean)
  let access: AccessConfig | null = null
  if (team !== undefined || audience !== undefined || emails.length > 0) {
    if (team === undefined || audience === undefined || emails.length === 0) throw new Error(`${ACCESS_NAMES} 需同时设置`)
    access = { issuer: httpsUrl('FELLOWRY_ACCESS_TEAM_URL', team).origin, audience, emails }
  }
  if (access === null && (!LOOPBACK.has(host) || publicHostname !== null)) {
    throw new Error(`允许本机以外的访问时，必须设置 ${ACCESS_NAMES}`)
  }

  const database = value('FELLOWRY_DB') ?? fileURLToPath(new URL('../data/fellowry.db', import.meta.url))
  return { database, port, host, publicHostname, access }
}

function httpsUrl(name: string, value: string): URL {
  const url = URL.parse(value)
  if (url?.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error(`${name} 需为 https:// 开头、不带路径的地址`)
  }
  return url
}
