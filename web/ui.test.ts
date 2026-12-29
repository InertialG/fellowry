import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, test } from 'node:test'
import { chromium, type Browser, type Page, type Route } from 'playwright-core'
import { start, tempDb } from '../server/test-server.ts'

let browser: Browser
let page: Page
const executablePath = process.env.CHROME_PATH
before(async () => { browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' }) })
after(() => browser.close())

beforeEach(async (t) => {
  const server = await start(t as never, tempDb(t as never))
  page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.goto(server.url)
})

const question = () => page.getByLabel('问题', { exact: true })
const sendButton = () => page.getByRole('button', { name: '发送', exact: true })
const member = (name: string) => page.locator('.chips li', { hasText: name })

async function newThread(title: string) {
  await page.getByLabel('新讨论的主题').fill(title)
  await page.getByRole('button', { name: '新建' }).click()
  await page.getByRole('heading', { name: title }).waitFor()
}
async function openThread(title: string) {
  await page.locator('nav a', { hasText: title }).click()
  await page.getByRole('heading', { name: title }).waitFor()
}
/** 扣住下一次写请求的响应，返回放行方法。 */
async function holdNext(url: string, method = 'POST') {
  const gate = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  let held = false
  await page.route(url, async (route) => {
    if (held || route.request().method() !== method) return route.fallback()
    held = true
    const response = await route.fetch()
    reached.resolve()
    await gate.promise
    await route.fulfill({ response })
  })
  return { reached: reached.promise, release: gate.resolve }
}

test('等待发送结果时写的新草稿不会被清掉，切换讨论后再编辑也一样', async () => {
  await newThread('讨论B')
  await newThread('讨论A')
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await member('成员 1').waitFor()

  let held = await holdNext('**/turns')
  await question().fill('[延迟 0] 问题一')
  await sendButton().click()
  await held.reached
  await question().fill('草稿二')
  held.release()
  await page.getByText('（模拟回复）').waitFor()
  assert.equal(await question().inputValue(), '草稿二')

  held = await holdNext('**/turns')
  await sendButton().click()
  await held.reached
  await openThread('讨论B')
  await openThread('讨论A')
  await question().fill('草稿三')
  const settled = page.waitForResponse('**/turns')
  held.release()
  await settled
  await page.getByText('「草稿二」').waitFor()
  assert.equal(await question().inputValue(), '草稿三')

  // 没有改过草稿时照常清空。
  await sendButton().click()
  await page.getByText('「草稿三」').waitFor()
  assert.equal(await question().inputValue(), '')
})

test('重发前展示原问题的接收人和历史范围，确认后才发送，草稿保留', async () => {
  await newThread('讨论')
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await member('成员 1').waitFor()
  await question().fill('[延迟 0][失败] 原问题')
  await sendButton().click()
  await page.getByText('模型服务返回错误').waitFor()

  // 原回答者离开，只剩另一位成员。
  await page.getByRole('button', { name: '邀请成员' }).click()
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await member('成员 2').waitFor()
  await page.getByRole('button', { name: '移出 成员 1' }).click()
  await page.getByRole('button', { name: '确认移出' }).click()
  await member('成员 1').waitFor({ state: 'detached' })
  await question().fill('另一个草稿')

  const sent: unknown[] = []
  page.on('request', (request) => { if (request.url().endsWith('/turns')) sent.push(request.postDataJSON()) })
  await page.getByRole('button', { name: '重新发送上一个问题' }).click()
  assert.match(await page.getByLabel('重新发送的问题').innerText(), /原问题/)
  await page.getByText('将发给成员 2').filter({ hasText: '此前 0 条消息' }).waitFor()
  assert.equal(sent.length, 0)

  await page.getByRole('button', { name: '确认重新发送' }).click()
  await page.getByText('模型服务返回错误').waitFor()
  await question().waitFor()
  assert.equal(sent.length, 1)
  assert.equal(await page.locator('.messages .message').count(), 1)
  assert.equal(await question().inputValue(), '另一个草稿')
})

test('保存成员资料期间的新编辑保持未保存状态，再次保存后刷新能读到', async () => {
  await newThread('讨论')
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await page.locator('nav a', { hasText: '成员 1' }).click()
  const intro = page.getByLabel('简介')
  const save = page.getByRole('button', { name: '保存' })
  const saved = page.getByText('已保存')

  const held = await holdNext('**/api/agents/*', 'PATCH')
  await intro.fill('简介A')
  await save.click()
  await held.reached
  await intro.fill('简介B')
  // 保存成功后页面会立刻刷新一次状态，以此判断响应已处理完。
  const settled = page.waitForResponse('**/api/agents/*').then(() => page.waitForResponse('**/api/state'))
  held.release()
  await settled
  assert.equal(await intro.inputValue(), '简介B')
  await page.waitForTimeout(200)
  assert.equal(await saved.count(), 0)

  await save.click()
  await saved.waitFor()
  await page.reload()
  await intro.waitFor()
  assert.equal(await intro.inputValue(), '简介B')
})

test('登录过期时提示重新登录，未保存的内容保留，恢复后提示消失', async () => {
  await newThread('讨论')
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await page.locator('nav a', { hasText: '成员 1' }).click()
  const intro = page.getByLabel('简介')
  await intro.fill('还没保存')

  const notice = page.getByText('登录已过期')
  for (const response of [{ status: 401, body: '' }, { status: 302, headers: { location: 'https://team.example/login' } }]) {
    await page.route('**/api/**', (route) => route.fulfill(response))
    await notice.waitFor()
    assert.equal(await intro.inputValue(), '还没保存')
    await page.unroute('**/api/**')
    await notice.waitFor({ state: 'detached' })
  }
  assert.equal(await intro.inputValue(), '还没保存')
})

test('登录过期或断线期间写的问题，恢复后不用再改动就能发送', async () => {
  await newThread('讨论')
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await member('成员 1').waitFor()

  for (const [index, fail] of [
    (route: Route) => route.fulfill({ status: 401, body: '' }),
    (route: Route) => route.abort(),
  ].entries()) {
    await page.route('**/api/**', fail)
    const failed = page.waitForEvent('requestfinished', (request) => request.url().endsWith('/preview')).catch(() => {})
    const aborted = page.waitForEvent('requestfailed', (request) => request.url().endsWith('/preview')).catch(() => {})
    await question().fill(`[延迟 0] 问题${index}`)
    await Promise.race([failed, aborted])
    await page.locator('button:disabled', { hasText: '发送' }).waitFor()
    await page.unroute('**/api/**')
    await sendButton().click()
    await page.getByText(`「[延迟 0] 问题${index}」`).waitFor()
  }
})

test('经验从保存、带入、查看来源到随讨论删除', async () => {
  await newThread('讨论A')
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await member('成员 1').waitFor()
  await question().fill('[延迟 0] 先描述想法')
  await sendButton().click()
  await page.getByText('（模拟回复）').waitFor()

  // 归属没有预选，不选不能保存。
  const messages = page.locator('.messages .message')
  const save = page.getByRole('button', { name: '保存经验' })
  await messages.first().getByRole('button', { name: '保存经验' }).click()
  const editor = page.getByRole('form', { name: '保存经验' })
  const submit = editor.getByRole('button', { name: '保存经验' })
  await editor.getByLabel('经验内容').fill('共享的做法')
  assert.equal(await submit.isDisabled(), true)
  await editor.getByLabel('所有成员').check()
  await submit.click()
  await editor.waitFor({ state: 'detached' })
  await save.last().click()
  await editor.getByLabel('经验内容').fill('个人的做法')
  await editor.getByLabel('仅一位成员').check()
  assert.equal(await editor.getByLabel('哪位成员').locator('option:checked').innerText(), '成员 1')
  await submit.click()
  await editor.waitFor({ state: 'detached' })

  // 新成员只看到共享的一条，旧成员看到两条，可以取消其中一条。
  await newThread('讨论B')
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await member('成员 2').waitFor()
  await page.getByText('本次带入的经验：1 / 1 条').waitFor()
  await page.getByRole('button', { name: '＋ 邀请成员' }).click()
  await page.getByRole('button', { name: /邀请成员 1/ }).filter({ hasText: '个人经验 1 条' }).click()
  await page.getByRole('radio', { name: '成员 1' }).check()
  await page.getByText('本次带入的经验：2 / 2 条').click()
  await page.getByRole('checkbox', { name: /共享的做法/ }).uncheck()
  await question().fill('[延迟 0] 问题')
  await page.getByText('此前 0 条消息、1 条经验').waitFor()
  await sendButton().click()
  const provided = messages.last().locator('details')
  await provided.getByText('本次提供了 1 条经验').click()
  assert.match(await provided.innerText(), /个人的做法/)
  assert.doesNotMatch(await provided.innerText(), /共享的做法/)
  await page.getByText('本次带入的经验：2 / 2 条').waitFor()

  // 从经验页回到来源，删除讨论时保留一条。
  await page.locator('nav a', { hasText: '经验（2）' }).click()
  await page.locator('.cards li', { hasText: '共享的做法' }).getByRole('link', { name: '「讨论A」' }).click()
  await page.locator('.message.found', { hasText: '先描述想法' }).waitFor()
  await page.getByText('更多').click()
  await page.getByRole('button', { name: '删除讨论', exact: true }).click()
  await page.locator('.panel li', { hasText: '共享的做法' }).getByRole('checkbox').check()
  await page.getByRole('button', { name: '确认删除讨论' }).click()
  await page.locator('nav a', { hasText: '讨论A' }).waitFor({ state: 'detached' })
  await page.locator('nav a', { hasText: '经验（1）' }).click()
  await page.locator('.cards li', { hasText: '共享的做法' }).filter({ hasText: '来源已删除' }).waitFor()
})

test('经验超限时不能发送，取消一部分后可以；归档后只读，恢复后继续', async () => {
  await page.locator('nav a', { hasText: '经验（0）' }).click()
  for (const text of ['长'.repeat(1500), '短'.repeat(600)]) {
    await page.getByRole('button', { name: '新增经验' }).click()
    await page.getByLabel('经验内容').fill(text)
    await page.getByLabel('所有成员', { exact: true }).check()
    await page.getByRole('button', { name: '保存经验' }).click()
    await page.getByRole('button', { name: '新增经验' }).waitFor()
  }
  await newThread('讨论')
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await question().fill('问题')
  await page.getByText('带入的经验超过上限').waitFor()
  assert.equal(await sendButton().isDisabled(), true)
  await page.getByRole('checkbox', { name: /短短/ }).uncheck()
  await page.getByText('1 条经验').waitFor()
  assert.equal(await sendButton().isDisabled(), false)

  await page.getByText('更多').click()
  await page.getByRole('button', { name: '归档' }).click()
  await page.getByText('已归档，恢复后才能继续提问').waitFor()
  assert.equal(await question().count(), 0)
  await page.getByRole('main').getByRole('button', { name: '恢复讨论' }).click()
  assert.equal(await question().inputValue(), '问题')
})

test('删除成员前列出个人经验，删除后消息仍署原名', async () => {
  await newThread('讨论')
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await question().fill('[延迟 0] 问题')
  await sendButton().click()
  await page.getByText('（模拟回复）').waitFor()
  await page.locator('nav a', { hasText: '成员 1' }).click()
  await page.getByRole('button', { name: '新增经验' }).click()
  await page.getByLabel('经验内容').fill('个人的做法')
  await page.getByLabel('仅一位成员').check()
  await page.getByRole('button', { name: '保存经验' }).click()
  await page.getByRole('button', { name: '删除这位成员' }).click()
  const panel = page.getByRole('group', { name: '确认删除成员' })
  assert.match(await panel.innerText(), /个人的做法/)
  await panel.getByRole('button', { name: '确认删除成员' }).click()
  await page.locator('nav a', { hasText: '成员 1' }).waitFor({ state: 'detached' })
  await page.locator('nav a', { hasText: '经验（0）' }).waitFor()
  await openThread('讨论')
  assert.equal(await page.locator('.messages .message').last().locator('strong').first().innerText(), '成员 1')
})

test('回车立即发送并等说明更新，输入法选词和 Shift+回车不发送', async () => {
  await newThread('讨论')
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await page.getByText('将发给成员 1').waitFor()
  const mine = page.locator('.message.mine')

  await question().fill('[延迟 0] 第一行')
  await question().dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })
  await question().press('Shift+Enter')
  await question().pressSequentially('第二行')
  await page.waitForTimeout(500)
  assert.equal(await mine.count(), 0)

  // 打完字马上回车，此时预览还没跟上。
  await question().pressSequentially('。')
  await question().press('Enter')
  await mine.waitFor()
  assert.match(await mine.innerText(), /第一行\n第二行。/)
  assert.equal(await question().inputValue(), '')
})

test('等待发送期间要带入的内容有变化，就停下让用户确认', async () => {
  await newThread('讨论')
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await page.getByText('将发给成员 1').waitFor()
  const gate = Promise.withResolvers<void>()
  await page.route('**/preview', async (route) => { await gate.promise; await route.continue().catch(() => {}) })
  await question().fill('问题')
  await question().press('Enter')
  await page.evaluate(() => fetch('/api/experiences', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '新的做法', scope: 'all' }),
  }))
  await page.getByText('还没有发送').waitFor()
  gate.resolve()
  await page.getByText('0 条消息、1 条经验').waitFor()
  assert.equal(await page.locator('.message').count(), 0)
  await sendButton().click()
  await page.locator('.message.mine').waitFor()
})

test('连点两下只新建一个讨论、一位成员', async () => {
  await page.getByLabel('新讨论的主题').fill('讨论')
  await page.getByRole('button', { name: '新建' }).dblclick()
  await page.getByRole('heading', { name: '讨论', exact: true, level: 2 }).last().waitFor()
  const held = await holdNext('**/members')
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await held.reached
  assert.equal(await page.getByRole('button', { name: /邀请新成员/ }).isDisabled(), true)
  held.release()
  await member('成员 1').waitFor()
  assert.equal(await page.locator('nav a').count(), 3)
})

test('手机上列表和内容分开显示，输入框和停止按钮始终在屏幕内，出错提示看得到', async () => {
  await page.setViewportSize({ width: 360, height: 640 })
  await newThread('手机讨论')
  assert.equal(await page.locator('nav').isVisible(), false)
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await member('成员 1').waitFor()
  const inView = (selector: string) => page.locator(selector).evaluate((element) => {
    const { top, bottom, left, right } = element.getBoundingClientRect()
    return top >= 0 && bottom <= innerHeight && left >= 0 && right <= innerWidth
  })
  for (let index = 1; index <= 3; index++) {
    await question().fill(`[延迟 0] 问题${index}\n${'很长的内容。'.repeat(60)}`)
    await sendButton().click()
    await page.locator('.message').nth(index * 2 - 1).waitFor()
  }
  // 停下来翻旧消息时不会被拉走，点提示才过去。
  await question().fill('[延迟 1] 最后一问')
  await sendButton().click()
  const stop = page.getByRole('button', { name: '停止' })
  await stop.waitFor()
  assert.equal(await inView('.composer .status button'), true)
  await page.evaluate(() => scrollTo(0, 0))
  await page.getByRole('button', { name: /有新回答/ }).click()
  assert.equal(await inView('.message:last-child strong'), true)
  assert.equal(await inView('.ask'), true)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360)

  await page.route('**/turns', (route) => route.fulfill({ status: 409, contentType: 'application/json', body: '{"message":"讨论已有新的改动"}' }))
  await question().fill('再问')
  await sendButton().click()
  await page.getByText('讨论已有新的改动').waitFor()
  assert.equal(await inView('.notices'), true)

  await page.getByRole('link', { name: '返回列表' }).click()
  await page.getByLabel('新讨论的主题').waitFor()
  assert.equal(await page.locator('main').isVisible(), false)
})

test('回答按 Markdown 显示，不执行 HTML，也不加载外部图片', async () => {
  await newThread('讨论')
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await question().fill('[延迟 0]\n\n**重点**\n\n| 甲 | 乙 |\n|---|---|\n| 1 | 2 |\n\n![图](https://a.example/x.png) <img src=x> [坏](javascript:alert(1))')
  await sendButton().click()
  const reply = page.locator('.reply')
  await reply.locator('strong', { hasText: '重点' }).waitFor()
  assert.equal(await reply.locator('td').count(), 2)
  assert.equal(await reply.locator('img').count(), 0)
  assert.equal(await reply.locator('a[href^="javascript"]').count(), 0)
})

test('首次使用真实模型前显示发送说明，同意后才能发送，再次发送不再询问', async (t) => {
  const bodies: string[] = []
  const deepseek = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    bodies.push(body)
    response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: `真实回答${bodies.length}` } }] }))
  })
  await new Promise<void>((resolve) => deepseek.listen(0, '127.0.0.1', resolve))
  t.after(() => { deepseek.closeAllConnections(); deepseek.close() })
  const { port } = deepseek.address() as AddressInfo
  const server = await start(t, tempDb(t), { DEEPSEEK_API_KEY: 'sk-test', DEEPSEEK_BASE_URL: `http://127.0.0.1:${port}` })
  await page.goto(server.url)

  await newThread('讨论')
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await question().fill('问题一')
  await page.getByText('首次使用 DeepSeek 前请确认').waitFor()
  assert.equal(await sendButton().isDisabled(), true)
  await page.getByRole('button', { name: '同意发送给 DeepSeek' }).click()
  await page.getByText('将发给成员 1（DeepSeek，deepseek-flash）').waitFor()
  assert.equal(await page.getByText('这是模拟模型').count(), 0)
  assert.equal(bodies.length, 0)
  await sendButton().click()
  await page.getByText('真实回答1').waitFor()

  await question().fill('问题二')
  await sendButton().click()
  await page.getByText('真实回答2').waitFor()
  assert.equal(await page.getByText('首次使用 DeepSeek 前请确认').count(), 0)
})
