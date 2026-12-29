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
const question = () => page.getByLabel('要说的话')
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

test('从首页一步开始：请谁说谁就逐字说，没说的人在想什么也看得到', async () => {
  await begin('[延迟 1] 从哪里切入？', ['青川', '老周', '小满'])
  await page.locator('.streaming').waitFor()
  await settled()
  assert.equal(await messages().count(), 3)
  assert.match(await messages().nth(1).innerText(), /青川[\s\S]*收到/)
  const thought = page.getByRole('region', { name: '没说出口的' })
  assert.match(await thought.innerText(), /我没有要补充的[\s\S]*没说：与我无关/)
  assert.equal(await page.locator('.thought').count(), 1)

  // 只 @ 一位时只由 TA 回答，其他人不必想；上一轮的想法收起来。
  await say('@老周 [延迟 0] 你怎么看')
  await messages().nth(4).waitFor()
  await settled()
  assert.match(await messages().nth(4).innerText(), /老周/)
  assert.equal(await messages().count(), 5)
  await page.getByText('小满想过，没说').click()
  await button('让 TA 说').first().click()
  await messages().nth(5).filter({ hasText: '你请 TA 把刚才没说的说出来' }).waitFor()
})

test('回到没说出口的那一刻另开讨论；也能从任意一条发言分出去，两边互不影响', async () => {
  await begin('[延迟 0] 先做哪个', ['青川', '老周', '小满'])
  await settled()
  await button('回到这里另开').click()
  await page.getByRole('heading', { name: /如果小满说了/ }).waitFor()
  await page.getByText('从这里分开').waitFor()
  await messages().nth(1).filter({ hasText: '小满' }).waitFor()
  await settled()
  await page.getByRole('main').getByRole('link', { name: '「[延迟 0] 先做哪个」' }).click()
  await page.getByRole('link', { name: /从这里分出「.*如果小满说了」/ }).waitFor()
  assert.equal(await messages().count(), 3)

  await button('从这里另开一个讨论', messages().nth(1)).click()
  await dialog().getByLabel('标题').fill('另一条路')
  await button('分出去', dialog()).click()
  await page.getByRole('heading', { name: '另一条路' }).waitFor()
  assert.equal(await messages().count(), 2)
  await say('[延迟 0] 接着这条走')
  await messages().nth(3).waitFor()
  await settled()
  // 侧栏里挂在原来的讨论下面。
  assert.equal(await page.getByRole('navigation').getByLabel('分出的讨论').count(), 2)
})

test('多想几种：从同一处给出三支，挑中的并回对话，其余收起', async () => {
  await begin('[延迟 0] 起个名字', ['青川'])
  await settled()
  await button('多想几种').click()
  await say('[延迟 0] 再想几个')
  const offers = page.getByRole('region', { name: '几种想法' })
  assert.equal(await offers.locator('.offer').count(), 3)
  await button('用「换条路」').click()
  await messages().nth(3).filter({ hasText: '你挑了「换条路」' }).waitFor()
  await offers.waitFor({ state: 'detached' })
  await page.getByText('另外 2 种没选的想法').click()
  await page.getByText('唱反调').waitFor()
})

test('成员页：主干上是说过的，旁枝是想过没说的；可以忘掉一段，也可以整理成笔记', async () => {
  await begin('[延迟 0] 第一件事', ['青川', '老周', '小满'])
  await settled()
  await page.getByRole('navigation').getByRole('link', { name: '小满' }).click()
  await page.locator('.twig', { hasText: '我没有要补充的' }).waitFor()
  assert.equal(await page.locator('.segment').count(), 0)
  assert.equal(await button('整理成笔记').isDisabled(), true)

  await page.getByRole('navigation').getByRole('link', { name: '青川' }).click()
  await page.locator('.segment summary').click()
  await page.getByText('当时读到的').waitFor()
  await button('整理成笔记').click()
  await page.getByText('笔记，由前面 1 段整理而成').waitFor()
  await page.locator('.segment summary').click()
  await button('让 TA 忘掉').click()
  await button('忘掉', dialog()).click()
  await page.locator('.segment').waitFor({ state: 'detached' })

  await button('设定').click()
  await dialog().getByLabel('姓名').fill('青山')
  await button('保存', dialog()).click()
  await page.getByRole('heading', { name: '青山', level: 1 }).waitFor()
})

test('停下时保留已经说出的部分，可以重来；插话打断当前的回答', async () => {
  await begin('[延迟 30] 问题', ['青川'])
  await page.locator('.streaming', { hasText: '模拟' }).waitFor()
  await button('停止').click()
  await page.getByText('说到这里停下了').waitFor()
  await button('重来').click()
  await page.locator('.streaming', { hasText: '模拟' }).waitFor()
  await say('[延迟 0] 换个问题')
  await page.getByText('「[延迟 0] 换个问题」').waitFor()
  assert.equal(await page.getByText('说到这里停下了').count(), 2)
})

test('发送期间写的新草稿不会被清掉', async () => {
  await begin('[延迟 0] 一', ['青川'])
  await settled()
  const gate = Promise.withResolvers<void>()
  await page.route('**/say', async (route) => { const response = await route.fetch(); await gate.promise; await route.fulfill({ response }) })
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
  await page.route('**/say', async (route) => { await route.fetch(); await route.abort() }, { times: 1 })
  await question().fill('[延迟 0] 二')
  await button('发送').click()
  await page.getByText('连接不上服务，请稍后再试').waitFor()
  assert.equal(await question().inputValue(), '[延迟 0] 二')
  await button('发送').click()
  await page.waitForFunction(() => (document.querySelector('[aria-label="要说的话"]') as HTMLTextAreaElement).value === '')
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
  await button('设定').click()
  const intro = page.getByRole('textbox', { name: /^定位/ })
  await intro.fill('还没保存')
  await page.route('**/api/**', (route) => route.fulfill({ status: 401, body: '' }))
  await button('保存').click()
  await page.getByText('登录已过期').waitFor()
  // 对话框开着也点得到登录链接，点了不会关掉对话框。
  await page.locator('p[role=alert] a').evaluate((link) => link.addEventListener('click', (event) => event.preventDefault()))
  await page.locator('p[role=alert] a').click()
  assert.equal(await intro.inputValue(), '还没保存')
  await page.unroute('**/api/**')
  await page.getByText('登录已过期').waitFor({ state: 'detached', timeout: 8000 })
  assert.equal(await intro.inputValue(), '还没保存')
  await button('保存').click()
  await dialog().waitFor({ state: 'detached' })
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
    let body = ''
    for await (const chunk of request) body += chunk
    // 整理公共记录也会调用，不计入回答。
    if (body.includes('json_object')) return response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: '{}' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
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
  await dialog().getByText('要不要开口时').waitFor()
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

test('删除讨论和成员：说过的话仍署原名，公告、公共记录和标题可以改', async () => {
  await begin('[延迟 0] 预算怎么定', ['青川', '老周'])
  await settled()
  await button(/成员和公告/).click()
  await dialog().getByLabel('公告').fill('月底前定下来')
  await button('保存公告').click()
  await button('保存公告').waitFor({ state: 'detached' })
  await dialog().getByLabel('写一条记录').fill('预算两万')
  await button('记下', dialog()).click()
  await button('删除：预算两万', dialog()).click()
  await dialog().getByText('预算两万').waitFor({ state: 'detached' })
  await button('移出 老周', dialog()).click()
  await button('移出').click()
  await button('移出 老周').waitFor({ state: 'detached' })
  await button('关闭').click()
  await button('更多').click()
  await page.getByRole('menuitem', { name: '改标题' }).click()
  await dialog().getByLabel('标题').fill('定预算')
  await button('保存', dialog()).click()
  await page.getByRole('heading', { name: '定预算' }).waitFor()

  await page.getByRole('navigation').getByRole('link', { name: '青川' }).click()
  await button('设定').click()
  await button('删除这位成员').click()
  await button('删除', dialog()).click()
  await page.getByRole('heading', { name: '今天想和团队聊什么？' }).waitFor()
  await page.getByRole('link', { name: '定预算' }).click()
  assert.match(await messages().nth(1).innerText(), /青川/)
  assert.equal(await messages().getByRole('link', { name: '青川' }).count(), 0)
  await button('更多').click()
  await page.getByRole('menuitem', { name: '删除讨论' }).click()
  await button('删除', dialog()).click()
  await page.getByText('还没有讨论。').waitFor()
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
  await dialog().getByRole('link', { name: '青川' }).click()
  await page.getByRole('heading', { name: '青川的记忆' }).waitFor()
  await dialog().waitFor({ state: 'detached' })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360)
})

test('示例：沉默的成员在方案定下来时自己开口，点得回依据；范围改掉后保持安静；示例可以整个删掉', async () => {
  await button(/看一个示例/).click()
  await button(/给所有用户推送升级/).click()
  await page.getByText('没人点名，自己开口').waitFor()
  await settled()
  await button(/先只给新买设备的用户推送/).click()
  await settled()
  assert.equal(await page.getByText('没人点名，自己开口').count(), 1)
  await page.locator('.thought', { hasText: '旧设备的事我记得，不过和这句无关' }).waitFor()
  await page.getByRole('link', { name: '「旧设备迁移排查」' }).first().click()
  await page.getByText('迁移脚本会在第二步中断').waitFor()
  await button('删除示例').click()
  await button('删除', dialog()).click()
  await button(/看一个示例/).waitFor()
})
