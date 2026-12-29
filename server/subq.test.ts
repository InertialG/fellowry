import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { accept } from '../core/controller.ts'
import type { DecideRequest } from '../core/decide.ts'
import { parseJson } from '../core/text.ts'
import { readConfig } from './config.ts'
import { ProviderError } from './provider.ts'
import { subqProvider } from './subq.ts'

const request: DecideRequest = {
  candidates: [{ id: 'm1', name: '甲', intro: '工程师' }, { id: 'm2', name: '乙', intro: '' }],
  background: '公告', notes: ['决定：周五发布'], history: [], question: '发布吗', replies: [], remaining: 3,
}

test('按打分模型的格式提问，要求不保存；分数转成会控的格式', async (t) => {
  let status = 200
  let sent: any
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const part of request) body += part
    sent = { url: request.url, key: request.headers.authorization, body: JSON.parse(body) }
    response.writeHead(status).end(JSON.stringify({
      answers: { m1: { type: 'score', score: 3.2 }, m2: { type: 'score', score: 0.4 }, ask: { type: 'noul', noul: 0.1 } }, usage: { input_tokens: 200, output_tokens: 0 },
    }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const provider = subqProvider('key', `http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  const ask = () => provider.complete('subq-snap-latest', { kind: 'decide', request }, AbortSignal.timeout(2000))

  const { text, usage } = await ask()
  assert.deepEqual(accept(parseJson(text), ['m1', 'm2']), { scores: [{ id: 'm1', score: 0.8, text: '' }, { id: 'm2', score: 0.1, text: '' }], ask: 0.1, question: '' })
  assert.deepEqual(usage, { input: 200, output: 0 })
  assert.deepEqual([sent.url, sent.key, sent.body.store, Object.keys(sent.body.questions)], ['/v1/systemone', 'Bearer key', false, ['m1', 'm2', 'ask']])
  assert.equal(sent.body.questions.m1.criteria.length, 5)

  status = 402
  await assert.rejects(ask(), (error) => error instanceof ProviderError && error.failure === 'provider_balance')
})

test('没有密钥时不启用，密钥不合格时拒绝启动且不泄露内容', () => {
  assert.equal(readConfig({}).subqKey, null)
  assert.throws(() => readConfig({ SUBQ_API_KEY: 'secret a' }), (error: Error) => !error.message.includes('secret'))
})
