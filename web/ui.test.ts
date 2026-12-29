import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { chromium, type Browser, type Page } from 'playwright-core'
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
  await page.getByRole('button', { name: /邀请新成员/ }).click()
  await member('成员 2').waitFor()
  await page.getByRole('button', { name: '移出 成员 1' }).click()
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
