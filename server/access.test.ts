import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { Access, KeysUnavailable } from './access.ts'
import { readConfig } from './config.ts'
import { Engine } from './engine.ts'
import { createApp } from './http.ts'
import { Live } from './live.ts'
import { simulatedProvider } from './provider.ts'
import { openDatabase } from './schema.ts'
import { Store } from './store.ts'

const ISSUER = 'https://team.example'
const AUD = 'app-aud'
const EMAIL = 'me@example.com'
const NOW = Date.UTC(2027, 0, 1)
const seconds = NOW / 1000

const pair = () => generateKeyPairSync('rsa', { modulusLength: 2048 })
const first = pair()
const second = pair()
const jwk = (kid: string, key: ReturnType<typeof pair>) => ({ ...key.publicKey.export({ format: 'jwk' }), kid })
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

function token(claims: object = {}, { kid = 'k1', alg = 'RS256', key = first } = {}) {
  const content = `${part({ alg, kid })}.${part({ iss: ISSUER, aud: [AUD], email: EMAIL, nbf: seconds - 1, exp: seconds + 60, ...claims })}`
  return `${content}.${sign('RSA-SHA256', Buffer.from(content), key.privateKey).toString('base64url')}`
}

function setup() {
  const state = { now: NOW, keys: [jwk('k1', first)] as object[] | null, downloads: 0 }
  const access = new Access({ issuer: ISSUER, audience: AUD, emails: [EMAIL] }, {
    now: () => state.now,
    download: async () => {
      state.downloads++
      if (!state.keys) throw new Error('offline')
      return { keys: state.keys }
    },
  })
  return { state, access }
}

test('只接受本应用、未过期、签名正确的凭据', async () => {
  const { access } = setup()
  assert.equal(await access.verify(token()), 'ok')
  const [head, , signature] = token().split('.')
  const rejected: Record<string, string | undefined> = {
    缺失: undefined,
    格式不对: 'a.b',
    内容不是JSON: 'a.b.c',
    内容被改: `${head}.${part({ iss: ISSUER, aud: [AUD], exp: seconds + 9999 })}.${signature}`,
    其他密钥签名: token({}, { key: second }),
    其他应用: token({ aud: ['other'] }),
    其他签发方: token({ iss: 'https://evil.example' }),
    已过期: token({ exp: seconds }),
    没有到期时间: token({ exp: undefined }),
    尚未生效: token({ nbf: seconds + 600 }),
    无签名算法: token({}, { alg: 'none' }),
    对称算法: token({}, { alg: 'HS256' }),
  }
  for (const [name, value] of Object.entries(rejected)) assert.equal(await access.verify(value), 'invalid', name)
  assert.equal(await access.verify(token({ email: 'Me@Example.com' })), 'ok')
  for (const email of ['other@example.com', undefined]) assert.equal(await access.verify(token({ email })), 'email_not_allowed')
})

test('Access 更换公钥后能跟上，伪造的编号不会引发大量下载', async () => {
  const { state, access } = setup()
  await Promise.all([access.verify(token()), access.verify(token())])
  assert.equal(state.downloads, 1)

  state.keys = [jwk('k1', first), jwk('k2', second)]
  const rotated = token({}, { kid: 'k2', key: second })
  for (let i = 0; i < 5; i++) assert.equal(await access.verify(rotated), 'invalid')
  assert.equal(state.downloads, 1)
  state.now += 10_000
  assert.equal(await access.verify(rotated), 'ok')
  assert.equal(state.downloads, 2)
})

test('取不到公钥时报告暂不可用而不是放行，已有公钥继续有效', async () => {
  const { state, access } = setup()
  state.keys = null
  await assert.rejects(access.verify(token()), KeysUnavailable)
  await assert.rejects(access.verify(token()), KeysUnavailable)
  assert.equal(state.downloads, 1)

  state.now += 10_000
  state.keys = [jwk('k1', first)]
  assert.equal(await access.verify(token()), 'ok')
  state.now += 10_000
  state.keys = null
  await assert.rejects(access.verify(token({}, { kid: 'k2', key: second })), KeysUnavailable)
  assert.equal(await access.verify(token()), 'ok')
})

test('启用身份核对后，除健康检查外都要凭据，伪造 Host 也不能绕过', async (t) => {
  const { state, access } = setup()
  const db = openDatabase(':memory:')
  const store = new Store(db)
  const app = createApp(store, new Engine(store, simulatedProvider()), new Live(), '/nonexistent', { publicHostname: 'app.example', access })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => { app.close(); db.close() })
  const { port } = app.address() as AddressInfo
  const get = (path: string, host: string, assertion?: string) => new Promise<number | undefined>((resolve, reject) => {
    const headers = { host, connection: 'close', ...(assertion && { 'cf-access-jwt-assertion': assertion }) }
    httpRequest({ port, host: '127.0.0.1', path, headers }, (response) => {
      response.resume()
      resolve(response.statusCode)
    }).on('error', reject).end()
  })

  assert.equal(await get('/healthz', '10.0.0.9:4310'), 200)
  for (const host of ['app.example', 'localhost', '127.0.0.1:4310']) {
    assert.equal(await get('/api/state', host), 401)
    assert.equal(await get('/api/events', host), 401)
    assert.equal(await get('/', host), 401)
  }
  assert.equal(await get('/api/state', 'app.example', token()), 200)
  assert.equal(await get('/api/state', 'APP.example:443', token()), 200)
  assert.equal(await get('/api/state', 'evil.example', token()), 403)
  assert.equal(await get('/api/state', 'app.example', token({ email: 'other@example.com' })), 403)

  state.now += 10_000
  state.keys = null
  assert.equal(await get('/api/state', 'app.example', token({}, { kid: 'k9' })), 503)
})

test('允许本机以外的访问却没有配置身份核对时，拒绝读取配置', () => {
  const access = { FELLOWRY_ACCESS_TEAM_URL: 'https://team.example', FELLOWRY_ACCESS_AUD: AUD, FELLOWRY_ACCESS_EMAILS: ' Me@Example.com, ' }
  assert.equal(readConfig({}).access, null)
  assert.throws(() => readConfig({ FELLOWRY_HOST: '0.0.0.0' }), /必须设置/)
  assert.throws(() => readConfig({ FELLOWRY_PUBLIC_URL: 'https://app.example' }), /必须设置/)
  for (const name of Object.keys(access)) assert.throws(() => readConfig({ ...access, [name]: '' }), /同时设置/)
  assert.throws(() => readConfig({ ...access, FELLOWRY_PUBLIC_URL: 'http://app.example' }), /https/)
  assert.throws(() => readConfig({ PORT: 'tcp://10.0.0.1:80' }), /PORT/)
  const config = readConfig({ ...access, FELLOWRY_HOST: '0.0.0.0', FELLOWRY_PUBLIC_URL: 'https://app.example/' })
  assert.deepEqual([config.publicHostname, config.access], ['app.example', { issuer: ISSUER, audience: AUD, emails: [EMAIL] }])
})
