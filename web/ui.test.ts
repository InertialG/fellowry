import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, test } from 'node:test'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { start, tempDb } from '../server/test-server.ts'

let browser: Browser
let page: Page
let url: string
const executablePath = process.env.CHROME_PATH
before(async () => { browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' }) })
after(() => browser.close())

beforeEach(async (t) => {
  const server = await start(t as never, tempDb(t as never))
  url = server.url
  page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.goto(url)
})

const button = (name: string | RegExp, root: Page | Locator = page) => root.getByRole('button', { name, exact: true })
const question = () => page.getByLabel('问题', { exact: true })
const messages = () => page.locator('.message')
const dialog = () => page.getByRole('dialog')
const post = (path: string, body: object) => page.evaluate(async ([path, body]) => {
  const response = await fetch(`/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return response.json()
}, [path, body] as const)

/** 从首页开始一个讨论。members 是要请的成员名字。 */
async function begin(text: string, members: string[]) {
  await page.goto(`${url}/#`)
  await page.getByLabel('想聊的内容').fill(text)
  for (const choice of await page.getByRole('checkbox').all()) {
    if (await choice.isChecked() !== members.includes(await choice.getAttribute('aria-label') ?? '')) await choice.click()
  }
  await button('开始讨论').click()
  await messages().first().waitFor()
}
/** 等这一轮说完。 */
const settled = () => button('停止').waitFor({ state: 'detached' })
async function say(text: string) {
  await question().fill(text)
  await button('发送').click()
  await page.locator('.message.mine', { hasText: text }).waitFor()
}

test('从首页一步开始：多位成员依次接话，逐字显示，看得到主持人的安排', async () => {
  await begin('[延迟 1] 从哪里切入？', ['青川', '老周'])
  await page.locator('.streaming').waitFor()
  await settled()
  assert.equal(await messages().count(), 3)
  assert.match(await messages().nth(1).innerText(), /青川[\s\S]*先回答这个问题/)
  // 写完后，最后一小段还要片刻才显示完。
  await messages().nth(2).filter({ hasText: /老周[\s\S]*我来补充/ }).waitFor()
  // 只 @ 一位时只由 TA 回答。
  await say('@老周 [延迟 0] 你怎么看')
  await messages().nth(4).waitFor()
  await settled()
  assert.equal(await messages().count(), 5)
  assert.match(await messages().nth(4).innerText(), /老周/)
})

test('停下时保留已经说出的部分，可以重新回答；插话打断当前的回答', async () => {
  await begin('[延迟 30] 问题', ['青川'])
  await page.locator('.streaming', { hasText: '模拟' }).waitFor()
  await button('停止').click()
  await page.getByText('说到这里停下了').waitFor()
  await button('重新回答').click()
  await page.locator('.streaming', { hasText: '模拟' }).waitFor()
  await say('[延迟 0] 换个问题')
  await page.getByText('「[延迟 0] 换个问题」').waitFor()
  assert.equal(await page.getByText('说到这里停下了').count(), 2)
})

test('总结经验：在讨论里显示学到了什么，可看来源、修改、撤回，下次讨论自动带上', async () => {
  await begin('[延迟 0] 以后先给结论', ['青川', '老周'])
  await settled()
  await button('现在总结').click()
  const learned = page.getByRole('region', { name: '学到的经验' })
  await learned.getByText('以后先给结论').waitFor()
  await button('修改', learned).click()
  await dialog().getByLabel('做法').fill('回答先给结论')
  await button('保存', dialog()).click()
  await learned.getByText('回答先给结论').waitFor()

  await begin('[延迟 0] 新话题', ['青川'])
  await button('带着 1 条经验').click()
  await page.getByText('这次回答带着的经验').waitFor()
  await page.keyboard.press('Escape')

  await page.goto(`${url}/#experiences`)
  await page.getByText('用在 1 次回答里').waitFor()
  await page.getByRole('link', { name: /你在「.*」里说的/ }).click()
  await learned.waitFor()
  await button('撤回', learned).click()
  await page.getByText('已撤回').waitFor()
  await learned.waitFor({ state: 'detached' })
  await page.goto(`${url}/#experiences`)
  await page.getByText('这里还没有经验').waitFor()
})

test('讨论安静下来后自动总结，不用点任何按钮', async (t) => {
  const server = await start(t, tempDb(t), { FELLOWRY_QUIET_SECONDS: '0.3' })
  url = server.url
  await begin('[延迟 0] 下次请短一点', ['青川'])
  await page.getByRole('region', { name: '学到的经验' }).getByText('下次请短一点').waitFor()
})

test('自动总结没有新经验时也说明结果，可以自己写一条', async (t) => {
  const server = await start(t, tempDb(t), { FELLOWRY_QUIET_SECONDS: '0.3' })
  url = server.url
  await begin('[延迟 0] 今天天气如何', ['青川'])
  await page.getByText('回顾过这段讨论，没有总结出新经验。').waitFor()
  await button('自己写一条').click()
  await dialog().getByLabel('做法').waitFor()
})

test('早先整段保存的回答，在同一处总结出新经验后由用户决定要不要换', async () => {
  await begin('[延迟 0] 以后先给结论', ['青川'])
  await settled()
  const id = await messages().nth(1).getAttribute('id')
  const text = await page.evaluate(async () => {
    const thread = location.hash.split('/')[1]
    return (await (await fetch(`/api/threads/${thread}`)).json()).messages[1].text as string
  })
  await post('/experiences', { text, scope: 'all', sourceMessageId: id })
  await button('现在总结').click()
  await page.getByRole('region', { name: '学到的经验' }).getByText('你早先在同一处整段保存过一条回答。').waitFor()
  await page.goto(`${url}/#experiences`)
  await page.getByText('整段保存', { exact: true }).waitFor()
  await button('用新的，停用这条').click()
  await page.getByText('已停用', { exact: true }).waitFor()
})

test('这次不带某条经验只影响一次', async () => {
  await post('/experiences', { text: '共享的做法', scope: 'all' })
  await begin('[延迟 0] 一', ['青川'])
  await button('带着 1 条经验').waitFor()
  await button('带入的经验：1 条').click()
  await page.getByRole('checkbox', { name: /共享的做法/ }).uncheck()
  await page.keyboard.press('Escape')
  await say('[延迟 0] 二')
  await messages().nth(3).waitFor()
  assert.equal(await button('带着 1 条经验').count(), 1)
  await button('带入的经验：1 条').waitFor()
})

test('邀请老成员时看到会带来什么；成员页展示经历', async () => {
  await begin('[延迟 0] 旧讨论', ['老周'])
  await settled()
  const { agents } = await page.evaluate(() => fetch('/api/state').then((response) => response.json()))
  await post('/experiences', { text: '先核对分母', scope: 'agent', agentId: agents[0].id })
  await begin('[延迟 0] 新讨论', ['青川'])
  await settled()
  await button('邀请成员').click()
  const old = button('邀请老周', dialog())
  assert.match(await old.innerText(), /会带来 1 条自己的经验[\s\S]*先核对分母/)
  await old.click()
  await dialog().waitFor({ state: 'detached' })
  await page.getByRole('navigation').getByRole('link', { name: /老周/ }).click()
  await page.locator('ol li', { hasText: '先核对分母' }).waitFor()
  await page.locator('ol li', { hasText: '旧讨论' }).filter({ hasText: '发言 1 次' }).waitFor()
})

test('发送期间写的新草稿不会被清掉', async () => {
  await begin('[延迟 0] 一', ['青川'])
  await settled()
  const gate = Promise.withResolvers<void>()
  await page.route('**/turns', async (route) => { const response = await route.fetch(); await gate.promise; await route.fulfill({ response }) })
  await question().fill('[延迟 0] 二')
  await button('发送').click()
  await question().fill('草稿')
  gate.resolve()
  await page.getByText('「[延迟 0] 二」').waitFor()
  assert.equal(await question().inputValue(), '草稿')
})

test('断线时内容没有送达，恢复后再发不会重复提问', async () => {
  await begin('[延迟 0] 一', ['青川'])
  await settled()
  // 请求已送达但响应丢失。
  await page.route('**/turns', async (route) => { await route.fetch(); await route.abort() }, { times: 1 })
  await question().fill('[延迟 0] 二')
  await button('发送').click()
  await page.getByText('连接不上服务，请稍后再试').waitFor()
  assert.equal(await question().inputValue(), '[延迟 0] 二')
  await button('发送').click()
  await page.waitForFunction(() => (document.querySelector('[aria-label="问题"]') as HTMLTextAreaElement).value === '')
  assert.equal(await page.locator('.message.mine').count(), 2)
})

test('推送连接被拒绝后会重新建立，恢复逐字显示', async () => {
  await page.route('**/api/events', (route) => route.fulfill({ status: 502, body: '' }), { times: 1 })
  // 等到被接受的那一次，而不是最初被拒绝的请求。
  const accepted = page.waitForResponse((response) => response.url().endsWith('/api/events') && response.status() === 200, { timeout: 10_000 })
  await page.reload()
  await accepted
  await begin('[延迟 2] 问题', ['青川'])
  await page.locator('.streaming', { hasText: '模拟' }).waitFor()
})

test('登录过期时提示重新登录，未保存的内容保留，恢复后提示消失', async () => {
  await begin('[延迟 0] 一', ['青川'])
  await page.getByRole('navigation').getByRole('link', { name: /青川/ }).click()
  await page.getByRole('tab', { name: '设定' }).click()
  const intro = page.getByLabel('定位')
  await intro.fill('还没保存')
  await page.route('**/api/**', (route) => route.fulfill({ status: 401, body: '' }))
  await button('保存').click()
  await page.getByText('登录已过期').waitFor()
  await page.unroute('**/api/**')
  await page.getByText('登录已过期').waitFor({ state: 'detached', timeout: 8000 })
  assert.equal(await intro.inputValue(), '还没保存')
  await button('保存').click()
  await page.getByText('已保存').waitFor()
})

test('回车发送，输入法选词和 Shift+回车不发送', async () => {
  await begin('[延迟 0] 一', ['青川'])
  await settled()
  await question().fill('[延迟 0] 第一行')
  await question().dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })
  await question().press('Shift+Enter')
  await question().pressSequentially('第二行')
  assert.equal(await page.locator('.message.mine').count(), 1)
  await question().press('Enter')
  await page.locator('.message.mine').nth(1).waitFor()
  assert.match(await page.locator('.message.mine').nth(1).innerText(), /第一行\n第二行/)
})

test('删除讨论时可以留下经验；删除成员时列出个人经验，说过的话仍署原名', async () => {
  await begin('[延迟 0] 以后先给结论', ['青川'])
  await settled()
  await button('现在总结').click()
  await page.getByRole('region', { name: '学到的经验' }).waitFor()
  await begin('[延迟 0] 另一个', ['青川'])
  await settled()
  await page.getByRole('navigation').getByRole('link', { name: /以后先给结论/ }).click()
  await page.getByRole('region', { name: '学到的经验' }).waitFor()
  await button('更多').click()
  await page.getByRole('menuitem', { name: '删除讨论' }).click()
  await dialog().getByRole('checkbox').check()
  await button('删除讨论', dialog()).click()
  await page.getByLabel('想聊的内容').waitFor()
  await page.goto(`${url}/#experiences`)
  await page.getByText('来源已删除').waitFor()

  await page.getByRole('navigation').getByRole('link', { name: /青川/ }).click()
  await page.getByRole('tab', { name: '设定' }).click()
  await button('删除这位成员').click()
  await button('删除成员', dialog()).click()
  await page.getByRole('navigation').getByRole('link', { name: /另一个/ }).click()
  assert.match(await messages().nth(1).innerText(), /^川?\s*青川/)
  await button('邀请成员').first().waitFor()
})

test('归档后只读，恢复后继续；背景和标题可以改', async () => {
  await begin('[延迟 0] 一', ['青川'])
  await settled()
  await button('更多').click()
  await page.getByRole('menuitem', { name: '改标题' }).click()
  await dialog().getByLabel('标题').fill('新标题')
  await button('保存', dialog()).click()
  await page.getByRole('heading', { name: '新标题' }).waitFor()
  await button(/成员和公告/).click()
  await dialog().getByLabel('公告').fill('只讨论国内')
  await button('保存公告', dialog()).click()
  await button('保存公告', dialog()).waitFor({ state: 'detached' })
  await page.keyboard.press('Escape')
  await say('[延迟 0] 二')
  await page.getByText('公告 5 字').waitFor()
  await button('更多').click()
  await page.getByRole('menuitem', { name: '归档' }).click()
  await button('恢复讨论').waitFor()
  assert.equal(await question().count(), 0)
  await button('恢复讨论').click()
  await question().waitFor()
})

test('手机上输入框始终在屏幕内，翻看旧消息时不被拉走，不出现横向滚动', async (t) => {
  const phone = await browser.newPage({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true })
  t.after(() => phone.close())
  page = phone
  page.setDefaultTimeout(5000)
  await begin(`[延迟 0] ${'很长的内容。'.repeat(60)}`, ['青川'])
  await settled()
  const inView = (target: Locator) => target.evaluate((element) => {
    const { top, bottom, left, right } = element.getBoundingClientRect()
    return top >= 0 && bottom <= innerHeight && left >= 0 && right <= innerWidth
  })
  await say('[延迟 0] 二')
  await messages().nth(3).waitFor()
  await settled()
  await say('[延迟 1] 三')
  assert.equal(await inView(question()), true)
  assert.equal(await inView(button('停止')), true)
  await messages().first().evaluate((element) => { element.closest('.overflow-y-auto')!.scrollTop = 0 })
  await settled()
  await button('看最新的').click()
  await page.waitForTimeout(100)
  assert.equal(await inView(messages().nth(5).getByRole('link', { name: '青川' })), true)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360)
  await button('打开菜单').click()
  await dialog().getByRole('link', { name: '经验库' }).click()
  await page.getByRole('heading', { name: '经验库' }).waitFor()
  await dialog().waitFor({ state: 'detached' })
})

test('回答按 Markdown 显示，不执行 HTML，也不加载外部图片', async () => {
  await begin('[延迟 0]\n\n**重点**\n\n| 甲 | 乙 |\n|---|---|\n| 1 | 2 |\n\n![图](https://a.example/x.png) <img src=x> [坏](javascript:alert(1))', ['青川'])
  const reply = page.locator('.message .reply')
  await reply.locator('strong', { hasText: '重点' }).waitFor()
  assert.equal(await reply.locator('td').count(), 2)
  assert.equal(await reply.locator('img').count(), 0)
  assert.equal(await reply.locator('a[href^="javascript"]').count(), 0)
})

test('首次使用真实模型前显示发送说明，拒绝则不发送且内容保留，同意后不再询问', async (t) => {
  let calls = 0
  const deepseek = createServer(async (request, response) => {
    for await (const _ of request) { /* 读完即可 */ }
    calls++
    response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: `真实回答${calls}` }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise<void>((resolve) => deepseek.listen(0, '127.0.0.1', resolve))
  t.after(() => { deepseek.closeAllConnections(); deepseek.close() })
  const { port } = deepseek.address() as AddressInfo
  const server = await start(t, tempDb(t), { DEEPSEEK_API_KEY: 'sk-test', DEEPSEEK_BASE_URL: `http://127.0.0.1:${port}` })
  await page.goto(server.url)
  for (const name of ['阿禾', '老周']) await page.getByRole('checkbox', { name }).click()
  await page.getByLabel('想聊的内容').fill('问题一')
  await button('开始讨论').click()
  await dialog().getByText('总结新的经验').waitFor()
  await button('先不发送').click()
  await dialog().waitFor({ state: 'detached' })
  assert.equal(calls, 0)
  assert.equal(await question().inputValue(), '问题一')
  await button('发送').click()
  await button('同意并发送').click()
  await page.getByText('真实回答1').waitFor()
  await say('问题二')
  await page.getByText('真实回答2').waitFor()
  assert.equal(await dialog().count(), 0)
})

test('示例：沉默的成员在方案定下来时主动开口，点得回依据；范围改掉后保持安静', async () => {
  await button(/看一个示例/).click()
  await button(/给所有用户推送升级/).click()
  await page.getByText('主动开口：').waitFor()
  await settled()
  await page.getByText('这是我在「旧设备迁移排查」里知道的').waitFor()
  await button(/先只给新买设备的用户推送/).click()
  await settled()
  assert.equal(await page.getByText('主动开口：').count(), 1)
  await button(/十一没有开口/).click()
  await page.getByText(/想过「旧设备迁移排查」，没有要说的/).waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('link', { name: '「旧设备迁移排查」' }).first().click()
  await page.getByText('迁移脚本会在第二步中断').waitFor()
})

test('事实和决定：写下、删除；可以不让这里的事带到别处', async () => {
  await begin('[延迟 0] 预算怎么定', ['青川'])
  await settled()
  await button(/成员和公告/).click()
  await dialog().getByLabel('写一条事实或决定').fill('预算两万')
  await button('记下', dialog()).click()
  await dialog().getByText('决定，已确认').waitFor()
  await dialog().getByLabel(/这里的事不带到别处/).click()
  await button('删除：预算两万', dialog()).click()
  await dialog().getByText('决定，已确认').waitFor({ state: 'detached' })
  assert.equal(await dialog().getByLabel(/这里的事不带到别处/).isChecked(), true)
})
