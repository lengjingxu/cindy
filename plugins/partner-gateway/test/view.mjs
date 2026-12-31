import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { mkdirSync, readFileSync } from 'node:fs'
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const errors = []
const out = resolve('dist-test')
mkdirSync(out, { recursive: true })
try {
  const page = await browser.newPage({ viewport: { width: 1080, height: 740 } })
  page.setDefaultTimeout(5000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('https://test.local/**', (route) => {
    const file = new URL(route.request().url()).pathname.slice(1)
    if (['view.js', 'index.html', 'style.css'].includes(file))
      return route.fulfill({ path: resolve('dist', file) })
    if (file === 'wake') return route.fulfill({ json: { state: 'running' } })
    return route.abort()
  })
  await page.addInitScript(() => {
    window.calls = []
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (value) => {
          window.copied = value
        },
      },
    })
    const ch = new BroadcastChannel('gateway-v1')
    const app = {
      id: '1',
      enabled: true,
      bot: 'a',
      name: '门店运营',
      platform: 'wecom',
      status: 'online',
      external: 'demo',
    }
    const chat = {
      id: 'room-001',
      app: '1',
      chat: 'group1',
      name: '上海门店协作群',
      last: '请整理周报',
      topic: 't-1',
      access: 'members',
      members: ['member-a'],
      senders: ['member-a', 'member-b'],
      version: 1,
      folder: '/Projects/门店周报',
      alias: '',
      kind: 'group',
    }
    ch.onmessage = ({ data: { method, params, id } }) => {
      window.calls.push({ method, params })
      if (method === 'config' && params.grant) {
        Object.assign(chat, params, {
          version: chat.version + 1,
          audit: [
            {
              ...params.grant,
              version: chat.version + 1,
              time: Date.now(),
              reason: 'granted',
              access: params.access,
              count: params.members.length,
              topic: params.topic,
              files: params.files,
            },
          ],
        })
      }
      if (method === 'suspend') {
        Object.assign(chat, {
          access: 'off',
          grant: undefined,
          files: false,
          version: chat.version + 1,
        })
        chat.audit.unshift({
          version: chat.version,
          time: Date.now(),
          reason: 'revoked',
          access: 'off',
          topic: chat.topic,
        })
      }
      const data = {
        view: {
          apps: window.demo ? [app] : [],
          chats: params.app
            ? [
                chat,
                {
                  ...chat,
                  id: 'room-002',
                  version: 1,
                  grant: undefined,
                  files: false,
                  audit: [],
                  chat: 'member-b',
                  name: '王晨',
                  last: '你好',
                  topic: 't-2',
                  mode: 'ask',
                  kind: 'dm',
                  access: 'off',
                },
              ]
            : [],
          messages:
            params.chat === 'room-002'
              ? [
                  {
                    sender: 'member-b',
                    time: 1,
                    text: '你好',
                    status: 'paused',
                  },
                ]
              : params.chat
                ? [
                    {
                      sender: 'member-a',
                      time: Date.now(),
                      text: '请整理周报',
                      status: 'done',
                    },
                    {
                      time: Date.now(),
                      text: '已整理本周门店销售和库存数据，周五更新的两项已标注。',
                      status: 'sent',
                    },
                  ]
                : [],
          more: false,
        },
        'voice-addresses': ['192.168.0.23'],
        bots: [{ id: 'a', name: '运营伙伴' }],
        topics: [{ id: 't-1', title: '门店运营话题' }],
        runtime: { mode: window.mode || 'ask', generation: 1 },
        begin: {
          id: 'qr',
          interval: 6,
          url: 'https://work.weixin.qq.com/ai/qr',
          ...(params.transport === 'relay'
            ? { manualCode: 'TEST-C0DE-0000-0000-0000' }
            : {}),
        },
        config: { id: chat.id },
      }
      ch.postMessage({ id, result: data[method] })
    }
  })
  await page.goto('https://test.local/index.html')
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await button('添加应用').click()
  await page.getByLabel('应用名称').fill('运营')
  await page.getByLabel('关联伙伴').selectOption('a')
  await button('获取二维码').click()
  await page.locator('canvas').waitFor()
  const manifest = JSON.parse(readFileSync('dist/ghost.json', 'utf8'))
  await page.setViewportSize({ width: 692, height: manifest.settingsHeight })
  const dialog = page.getByRole('dialog')
  assert.equal(
    await dialog.evaluate((el) => getComputedStyle(el).backgroundColor),
    'rgb(255, 255, 255)',
  )
  const hostTheme = await page.addStyleTag({
    content: ':root { color-scheme: dark } body { color: #f1f3f4 }',
  })
  const scan = await page.locator('canvas').evaluate((el) => {
    const dialog = el.closest('[role=dialog]')
    const rect = el.getBoundingClientRect()
    const close = dialog.querySelector('.center button')
    return {
      visible:
        rect.top >=
          dialog.querySelector('header').getBoundingClientRect().bottom &&
        rect.bottom <= dialog.getBoundingClientRect().bottom &&
        rect.height >= 200,
      background: getComputedStyle(dialog).backgroundColor,
      foreground: getComputedStyle(close).color,
      cancelVisible: close.getBoundingClientRect().bottom <= innerHeight,
    }
  })
  console.log('Settings QR', scan)
  await page.screenshot({
    path: out + '/settings-qr.png',
    animations: 'disabled',
  })
  assert.equal(scan.visible, true)
  assert.equal(scan.cancelVisible, true)
  assert.equal(scan.background, 'rgb(22, 23, 25)')
  assert.equal(scan.foreground, 'rgb(241, 243, 244)')
  await hostTheme.evaluate((el) => el.remove())
  await page.setViewportSize({ width: 1080, height: 740 })
  await button('取消扫码').click()
  await button('小伴').click()
  await page.getByLabel('本机局域网地址').selectOption('192.168.0.23')
  await page.getByText(/附近的人都能唤醒手机/).waitFor()
  assert.equal(await button('关联已有').count(), 0)
  await page.screenshot({ path: out + '/voice.png', animations: 'disabled' })
  await button('获取二维码').click()
  await page.getByText(/小伴中长按小脸/).waitFor()
  await button('复制完整配对信息').click()
  assert.equal(
    await page.evaluate(() => window.copied),
    'https://work.weixin.qq.com/ai/qr',
  )
  assert.deepEqual(
    await page.evaluate(
      () => window.calls.filter((x) => x.method === 'begin').at(-1).params,
    ),
    { platform: 'voice', host: '192.168.0.23', bot: 'a', name: '运营' },
  )
  await button('取消扫码').click()
  await page.getByLabel('连接方式').selectOption('relay')
  await page.getByLabel('中转域名').fill('devices.example.com')
  await page.setViewportSize({ width: 320, height: 640 })
  await page.getByLabel('中转域名').blur()
  await page.setViewportSize({ width: 320, height: 760 })
  await page.screenshot({ path: out + '/relay.png', animations: 'disabled' })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.screenshot({
    path: out + '/relay-dark.png',
    animations: 'disabled',
  })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.setViewportSize({ width: 320, height: 640 })
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  )
  await button('获取二维码').click()
  await page.getByText(/小伴中长按小脸/).waitFor()
  const code = page.getByLabel('手动配对码')
  await code.waitFor()
  assert.equal(await code.textContent(), 'TEST-C0DE-0000-0000-0000')
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await page.screenshot({ path: out + '/manual.png', animations: 'disabled' })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.screenshot({
    path: out + '/manual-dark.png',
    animations: 'disabled',
  })
  await page.emulateMedia({ colorScheme: 'light' })
  await button('复制配对码').click()
  await button('已复制').waitFor()
  assert.equal(
    await page.evaluate(() => window.copied),
    await code.textContent(),
  )
  assert.deepEqual(
    await page.evaluate(
      () => window.calls.filter((x) => x.method === 'begin').at(-1).params,
    ),
    {
      platform: 'voice',
      transport: 'relay',
      host: 'devices.example.com',
      bot: 'a',
      name: '运营',
    },
  )
  await button('取消扫码').click()
  await page.setViewportSize({ width: 1080, height: 740 })
  await button('企业微信').click()
  await button('关联已有').click()
  assert.equal(await page.locator('input[type=password]').count(), 1)
  await button('取消').click()
  await page.evaluate(() => {
    window.demo = true
  })
  await button('刷新').click()
  await page.getByText('上海门店协作群', { exact: true }).first().click()
  await page.getByText('已整理本周', { exact: false }).waitFor()
  assert.equal(await button('测试私聊回传').count(), 0)
  await page.screenshot({ path: out + '/desktop.png' })
  await button('会话设置').click()
  await page.getByText('话题执行权限', { exact: false }).waitFor()
  await page.getByLabel('允许发起任务的人').selectOption('off')
  await button('保存会话').click()
  await page.locator('[role=dialog]').waitFor({ state: 'detached' })
  assert.equal(
    await page.evaluate(
      () => window.calls.find((x) => x.method === 'config').params.access,
    ),
    'off',
  )
  await page.setViewportSize({ width: 320, height: 640 })
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.screenshot({ path: out + '/mobile.png' })
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth),
    320,
  )
  await button('会话设置').click()
  await page.getByText('话题执行权限', { exact: false }).waitFor()
  assert.equal(
    await page
      .locator('[role=dialog]')
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
    true,
  )
  await page.screenshot({ path: out + '/dialog.png' })
  await page.getByText('话题执行权限 · 逐次询问').waitFor()
  const profile = page.getByLabel('授权方案')
  await profile.selectOption('answer')
  assert.equal(await page.getByRole('switch').count(), 0)
  assert.ok(
    await profile.locator('option[value=full]').evaluate((el) => el.disabled),
  )
  await profile.selectOption('custom')
  const toggle = (name) => page.getByRole('switch', { name })
  await toggle('创建和跟进子任务').click()
  await toggle('允许伙伴回传文件').click()
  await page.getByLabel('有效期').selectOption('7')
  await page.getByLabel('添加最近发言人').selectOption('member-b')
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await page
    .getByText('交给伙伴的工作', { exact: true })
    .evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.screenshot({
    path: out + '/grant-dark.png',
    animations: 'disabled',
  })
  await button('保存会话').click()
  await dialog.waitFor({ state: 'detached' })
  const grant = await page.evaluate(
    () => window.calls.filter((c) => c.method === 'config').at(-1).params,
  )
  assert.deepEqual(grant.members, ['member-a', 'member-b'])
  assert.deepEqual(grant.grant.actions, ['delegate'])
  assert.ok(grant.files && !grant.images && grant.grant.profile === 'custom')
  assert.ok(Math.abs(grant.grant.expiresAt - Date.now() - 7 * 86400000) < 30000)
  await button('撤销授权').waitFor()
  assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= 320),
  )
  await button('撤销授权').click()
  await button('撤销授权').waitFor({ state: 'detached' })
  assert.deepEqual(
    await page.evaluate(() =>
      window.calls.filter((c) => c.method === 'suspend').map((c) => c.params),
    ),
    [{ id: 'room-001' }],
  )
  await page.evaluate(() => {
    window.mode = 'auto'
  })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 692, height: 620 })
  await button('会话设置').click()
  await page.getByText('话题执行权限 · 自动审批').waitFor()
  const history = dialog.locator('summary').filter({ hasText: '授权记录' })
  await history.click()
  await dialog.getByText('撤销 · 第 3 版').waitFor()
  await dialog.getByText('授权 · 第 2 版').waitFor()
  await history.click()
  await page.getByLabel('允许发起任务的人').selectOption('members')
  await profile.selectOption('auto')
  await profile.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.screenshot({
    path: out + '/grant-light.png',
    animations: 'disabled',
  })
  assert.ok(await button('保存会话').isEnabled())
  assert.ok(
    await profile.locator('option[value=answer]').evaluate((el) => el.disabled),
  )
  await page.evaluate(() => {
    window.mode = 'ask'
  })
  await button('取消').click()
  await page.setViewportSize({ width: 320, height: 640 })
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await button('会话列表').click()
  await button('私聊').click()
  await page.getByText('王晨', { exact: true }).waitFor()
  assert.equal(
    await page.getByText('上海门店协作群', { exact: true }).count(),
    0,
  )
  await page.getByText('王晨', { exact: true }).click()
  const testReply = button('测试私聊回传')
  await testReply.click()
  const confirm = button('仅发一次「联调成功」')
  await confirm.waitFor()
  assert.ok((await confirm.boundingBox()).height >= 44)
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await page.screenshot({ path: out + '/private-dark.png' })
  await button('取消').click()
  assert.equal(
    await page.evaluate(() =>
      window.calls.some((c) => c.method === 'testReply'),
    ),
    false,
  )
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 692, height: 620 })
  await testReply.focus()
  await page.keyboard.press('Enter')
  await confirm.waitFor()
  await page.screenshot({ path: out + '/private-light.png' })
  await confirm.evaluate((el) => {
    el.click()
    el.click()
  })
  await dialog.waitFor({ state: 'detached' })
  assert.deepEqual(
    await page.evaluate(() =>
      window.calls.filter((c) => c.method === 'testReply').map((c) => c.params),
    ),
    [
      {
        id: 'room-002',
        version: 1,
        bot: 'a',
        topic: 't-2',
        mode: 'ask',
        sender: 'member-b',
        time: 1,
      },
    ],
  )
  // Simulate the host SDK envelope; the card only receives the user's private metadata.
  const card = await browser.newPage({ viewport: { width: 320, height: 610 } })
  card.on('pageerror', (error) => errors.push(error.message))
  card.setDefaultTimeout(4500)
  await card.route('https://test.local/pair.html', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: readFileSync('dist/pair.html', 'utf8').replace(
        "import('@modelcontextprotocol/ext-apps')",
        'Promise.resolve({App:window.TestApp})',
      ),
    }),
  )
  await card.addInitScript(() => {
    const result = () => ({
      _meta: {
        pair: {
          name: '小伴',
          partner: '工程伙伴',
          bot: 'a',
          domain: 'devices.example.com',
          modules: '01'.repeat(220) + '1',
          manualCode: 'TEST-C0DE-0000-0000-0000',
          expires: Date.now() + 180000,
        },
      },
    })
    window.TestApp = class {
      async connect() {
        window.app = this
        this.ontoolresult(result())
      }
      async callServerTool(args) {
        window.renewCall = args
        return result()
      }
    }
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (value) => (window.clip = value) },
    })
  })
  await card.goto('https://test.local/pair.html')
  await card.getByText('TEST-C0DE-0000-0000-0000').waitFor()
  await card.getByText('复制配对码').click()
  assert.equal(
    await card.evaluate(() => window.clip),
    'TEST-C0DE-0000-0000-0000',
  )
  assert.ok(
    await card.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  )
  await card.evaluate(() =>
    window.app.ontoolresult({
      _meta: { pair: { bot: 'a', name: '小伴', expires: 1 } },
    }),
  )
  await card.getByText('获取新配对码').click()
  assert.equal(
    await card.evaluate(() => window.renewCall.name),
    'refresh_xiaoban',
  )
  await card.getByText('TEST-C0DE-0000-0000-0000').waitFor()
  await card.close()
  assert.deepEqual(errors, [])
  console.log(
    'Passed desktop and 320px dark: setup, QR, manual, chat policy, history, navigation',
  )
} finally {
  await browser.close()
}
