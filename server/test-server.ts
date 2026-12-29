import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

/** 启动真实的服务进程，返回访问方法和强制结束方法。默认不带密钥，避免测试误用开发者环境里的真实密钥。 */
export async function start(t: TestContext, db: string, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./main.ts', import.meta.url))], {
    env: { ...process.env, FELLOWRY_DB: db, PORT: '0', DEEPSEEK_API_KEY: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = once(child, 'exit')
  const kill = async () => { child.kill('SIGKILL'); await exited }
  /** 发出正常停止信号，返回退出码。 */
  const stop = async () => { child.kill('SIGTERM'); return (await exited)[0] as number | null }
  t.after(kill)
  const url = await new Promise<string>((resolve, reject) => {
    let output = ''
    child.stdout.on('data', (chunk) => {
      const match = /http:\/\/\S+/.exec(output += chunk)
      if (match) resolve(match[0])
    })
    let errors = ''
    child.stderr.on('data', (chunk) => { errors += chunk })
    child.on('close', () => reject(new Error(`服务已退出：${errors}`)))
  })
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    })
    return { status: response.status, body: await response.json() as any }
  }
  return { url, api, kill, stop }
}

export function tempDb(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'fellowry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'test.db')
}
