const { randomUUID } = require('node:crypto')
const { realpathSync, statSync } = require('node:fs')
const { isAbsolute } = require('node:path')
class Refusal extends Error {}
function requireValue(value, message = '请求无效') {
  if (!value) throw new Refusal(message)
  return value
}
const identifier = (s) =>
  typeof s === 'string' &&
  s.length > 0 &&
  s.length <= 256 &&
  !/[\x00-\x20]/.test(s)
const permitted = (c, sender) =>
  !c.left &&
  c.topic &&
  (c.access === 'all' || (c.access === 'members' && c.members.includes(sender)))
const fresh = (m) => m.time + (m.testVersion ? 300000 : 3600000) > Date.now()
const eligible = (c, m) =>
  m.testVersion
    ? c.kind === 'dm' &&
      !c.left &&
      c.access === 'off' &&
      c.version === m.testVersion
    : permitted(c, m.sender)
const pendingTest = (c) =>
  c.messages.some(
    (m) =>
      m.testVersion &&
      fresh(m) &&
      ['queued', 'dispatching', 'waiting', 'sending'].includes(m.status),
  )
class Router {
  constructor(vault, channels, notify) {
    this.vault = vault
    this.data = vault.read()
    this.channels = channels
    this.notify = notify
    this.live = new Map()
    for (const c of this.data.chats)
      for (const m of c.messages) {
        if (['dispatching', 'sending'].includes(m.status)) m.status = 'unknown'
        if (m.testVersion && ['queued', 'waiting'].includes(m.status))
          m.status = 'revoked'
      }
    for (const app of this.data.apps) if (app.enabled) this.start(app)
  }
  save() {
    this.vault.save(this.data)
    this.notify()
  }
  app(id) {
    return requireValue(
      this.data.apps.find((a) => a.id === id),
      '应用已失效',
    )
  }
  chat(id) {
    return requireValue(
      this.data.chats.find((c) => c.id === id),
      '会话已失效',
    )
  }
  associate({ platform, name, external, bot }, secret) {
    requireValue(
      ['feishu', 'wecom'].includes(platform) &&
        identifier(external) &&
        identifier(bot) &&
        secret?.trim() &&
        name?.trim(),
      '请填写完整的应用信息',
    )
    const a = this.data.apps.find(
      (x) => x.platform === platform && x.external === external,
    )
    requireValue(!a, '应用已关联，请在应用设置中管理')
    const app = {
      id: randomUUID(),
      platform,
      name: name.trim().slice(0, 60),
      external,
      bot,
      secret: secret.trim(),
      enabled: true,
      version: 1,
    }
    this.data.apps.push(app)
    this.save()
    this.start(app)
    return { id: app.id }
  }
  start(a) {
    this.stop(a.id)
    const live = { status: 'connecting', sync: 'idle' }
    this.live.set(a.id, live)
    const active = () => this.live.get(a.id) === live
    const guard =
      (fn) =>
      (...args) => {
        if (!active()) return
        try {
          fn(...args)
        } catch {
          this.stop(a.id)
          this.notify()
        }
      }
    live.client = this.channels.connect(a, {
      status: guard((s) => {
        live.status = s
        this.notify()
        if (s === 'online' && a.platform === 'feishu') void this.sync({ id: a.id })
      }),
      receive: guard((m) => this.receive(a, m)),
      join: guard((chat, name) => {
        if (identifier(chat)) {
          this.discover(a, 'group', chat, name)
          this.save()
        }
      }),
      leave: guard((chat) => {
        const c = this.data.chats.find(
          (x) => x.app === a.id && x.kind === 'group' && x.chat === chat,
        )
        if (c) {
          c.left = true
          this.pause(c)
          this.save()
        }
      }),
    })
    live.client.start().catch(
      guard(() => {
        live.status = 'failed'
        this.notify()
      }),
    )
  }
  async sync({ id }) {
    const live = requireValue(this.live.get(id), '应用未连接')
    const app = this.app(id)
    requireValue(live.client.groups, '企微仅显示收到消息的会话')
    if (live.sync === 'loading') return
    live.sync = 'loading'
    try {
      const groups = await live.client.groups()
      if (this.live.get(id) !== live) return
      const ids = new Set(groups.map((x) => x.chat))
      for (const g of groups)
        if (identifier(g.chat)) this.discover(app, 'group', g.chat, g.name)
      for (const c of this.data.chats)
        if (c.app === id && c.kind === 'group' && !ids.has(c.chat) && !c.left) {
          c.left = true
          this.pause(c)
        }
      live.sync = 'done'
      this.save()
    } catch {
      live.sync = 'failed'
      this.notify()
    }
  }
  stop(id) {
    const channel = this.live.get(id)
    this.live.delete(id)
    channel?.client?.close()
  }
  pause(c) {
    c.version++
    c.access = 'off'
    for (const m of c.messages)
      if (['queued', 'dispatching', 'waiting'].includes(m.status))
        m.status = 'revoked'
  }
  suspend({ id }) {
    const c = this.chat(id)
    this.pause(c)
    this.save()
    return { id }
  }
  rotate({ id, version }, secret) {
    const a = this.app(id)
    requireValue(a.version === version && secret?.trim(), '密钥或版本无效')
    for (const c of this.data.chats) if (c.app === id) this.pause(c)
    a.secret = secret.trim()
    a.version++
    a.enabled = true
    this.save()
    this.start(a)
    return { id }
  }
  update({ id, version, bot, name, enabled }) {
    const a = this.app(id)
    requireValue(
      version === a.version &&
        identifier(bot) &&
        name?.trim() &&
        typeof enabled === 'boolean',
      '应用已更新，请刷新后重试',
    )
    if (!enabled || bot !== a.bot)
      for (const c of this.data.chats)
        if (c.app === a.id) {
          this.pause(c)
          if (bot !== a.bot) c.topic = ''
        }
    Object.assign(a, {
      bot,
      name: name.trim().slice(0, 60),
      enabled,
      version: version + 1,
    })
    this.save()
    if (!enabled) this.stop(id)
    else if (this.live.get(id)?.status !== 'online') this.start(a)
    return { id }
  }
  discover(a, kind, chat, name) {
    let c = this.data.chats.find(
      (x) => x.app === a.id && x.kind === kind && x.chat === chat,
    )
    if (!c) {
      c = {
        id: randomUUID(),
        app: a.id,
        kind,
        chat,
        name: '',
        alias: '',
        access: 'off',
        images: false,
        mode: '',
        members: [],
        topic: '',
        folder: '',
        version: 1,
        updated: Date.now(),
        messages: [],
      }
      this.data.chats.push(c)
    }
    if (name) c.name = name.slice(0, 100)
    c.left = false
    return c
  }
  config({
    id,
    version,
    bot,
    access,
    topic,
    folder,
    members,
    alias,
    images,
    mode,
  }) {
    const c = this.chat(id),
      a = this.app(c.app)
    requireValue(
      a.bot === bot && version === c.version,
      '配置已变化，请刷新后重试',
    )
    requireValue(
      ['off', 'members', 'all'].includes(access) &&
        Array.isArray(members) &&
        members.every(identifier),
      '请检查成员 ID',
    )
    requireValue(
      access === 'off' || (a.enabled && !c.left && identifier(topic)),
      '请启用应用并选择专属话题',
    )
    requireValue(
      access === 'off' || ['ask', 'auto', 'bypassPermissions'].includes(mode),
      '请核对当前伙伴权限',
    )
    requireValue(access !== 'members' || members.length, '请至少指定一个成员')
    if (topic) {
      requireValue(identifier(topic) && !topic.includes('::'))
      const used = this.data.bound[topic]
      requireValue(
        !used || used === id,
        '该话题已被其他会话使用，请新建独立话题',
      )
    }
    let dir = ''
    if (folder?.trim()) {
      try {
        if (!isAbsolute(folder.trim())) throw Error()
        dir = realpathSync(folder.trim())
        if (!statSync(dir).isDirectory()) throw Error()
      } catch {
        throw new Refusal('项目目录需要是本机已有的绝对路径')
      }
    }
    this.pause(c)
    Object.assign(c, {
      access,
      images: images === true,
      mode: mode || '',
      topic,
      folder: dir,
      members: [...new Set(members)],
      alias: alias.trim().slice(0, 100),
    })
    if (topic) this.data.bound[topic] = id
    this.save()
    return { id }
  }
  receive(a, m) {
    if (
      !m ||
      !a.enabled ||
      ![m.chat, m.mid, m.sender].every(identifier) ||
      !['dm', 'group'].includes(m.kind) ||
      !m.text?.trim()
    )
      return
    const key = JSON.stringify([a.id, m.mid])
    if (this.data.seen.includes(key)) return
    const c = this.discover(a, m.kind, m.chat)
    const time = Date.now()
    const status =
      m.text.length > 12000
        ? 'oversize'
        : permitted(c, m.sender)
          ? 'queued'
          : c.access === 'off'
            ? 'paused'
            : 'blocked'
    this.data.seen.push(key)
    if (this.data.seen.length > 10000) this.data.seen.shift()
    c.updated = time
    c.messages.push({
      time,
      sender: m.sender,
      text: m.text.slice(0, 12000),
      status,
      receipt: randomUUID(),
    })
    this.trim(c)
    this.save()
  }
  testReply({ id, version, bot, topic, mode, sender, time }) {
    const c = this.chat(id)
    const a = this.app(c.app)
    const last = c.messages.at(-1)
    requireValue(
      c.kind === 'dm' &&
        !c.left &&
        c.access === 'off' &&
        a.enabled &&
        this.live.get(a.id)?.status === 'online' &&
        c.version === version &&
        a.bot === bot &&
        c.topic === topic &&
        identifier(topic) &&
        this.data.bound[topic] === id &&
        c.mode === mode &&
        ['ask', 'auto', 'bypassPermissions'].includes(mode) &&
        last?.status === 'paused' &&
        last.sender === sender &&
        last.time === time &&
        !pendingTest(c),
      '私聊或绑定已变化，请刷新后核对',
    )
    c.version++
    c.updated = Date.now()
    c.messages.push({
      time: c.updated,
      sender: '本机联调',
      text: '仅回传一次「联调成功」',
      status: 'queued',
      receipt: randomUUID(),
      testVersion: c.version,
    })
    this.trim(c)
    this.save()
    return { id }
  }
  trim(c) {
    if (c.messages.length > 200)
      c.messages = c.messages.filter(
        (m, i) =>
          i >= c.messages.length - 200 ||
          (['dispatching', 'waiting', 'queued', 'sending'].includes(m.status) &&
            fresh(m)),
      )
  }
  locate(receipt) {
    for (const c of this.data.chats) {
      const m = c.messages.find((m) => receipt && m.receipt === receipt)
      if (m) return { c, m, a: this.app(c.app) }
    }
    throw new Refusal('回执不存在')
  }
  candidate() {
    for (const c of this.data.chats) {
      const m = c.messages.find((x) => x.status === 'queued' && fresh(x))
      if (m)
        return {
          receipt: m.receipt,
          bot: this.app(c.app).bot,
          topic: c.topic,
          mode: c.mode,
        }
    }
    return null
  }
  claim({ receipt, bot, topic, mode }) {
    const { c, m, a } = this.locate(receipt)
    requireValue(
      m.status === 'queued' &&
        fresh(m) &&
        a.enabled &&
        a.bot === bot &&
        c.topic === topic &&
        c.mode === mode &&
        eligible(c, m),
      '投递权限已变更',
    )
    m.status = 'dispatching'
    this.save()
    if (m.testVersion) return { receipt, topic, testReply: true }
    return {
      receipt,
      topic,
      images: c.images,
      folder: c.folder,
      platform: a.platform,
      kind: c.kind,
      sender: m.sender,
      text: m.text,
    }
  }
  record({ receipt, status }) {
    const { c, m } = this.locate(receipt)
    if (m.status === 'queued' && status === 'invalid') {
      m.status = status
      this.pause(c)
    } else if (
      m.status === 'dispatching' &&
      ['waiting', 'unknown'].includes(status)
    )
      m.status = status
    this.save()
  }
  check({ receipt, session }) {
    const { c, m, a } = this.locate(receipt)
    requireValue(
      session &&
        session === c.topic &&
        this.data.bound[session] === c.id &&
        fresh(m) &&
        ['waiting', 'dispatching'].includes(m.status) &&
        eligible(c, m) &&
        a.enabled,
      '回执已失效或不属于当前话题',
    )
    return {
      bot: a.bot,
      topic: c.topic,
      images: !m.testVersion && c.images,
      mode: c.mode,
    }
  }
  async reply(p, image) {
    this.check(p)
    const { c, m, a } = this.locate(p.receipt)
    const live = this.live.get(a.id)
    requireValue(live?.status === 'online', '应用未连接')
    if (m.testVersion)
      requireValue(!image && p.text === '联调成功', '测试仅允许回传固定文字')
    if (image) requireValue(c.images, '会话未开启图片回传')
    else {
      requireValue(
        typeof p.text === 'string' &&
          p.text.trim() &&
          Buffer.byteLength(p.text) <= 3800,
        '请将回复控制在 3800 字节内',
      )
      requireValue(
        !p.text.includes(p.receipt) && !/<(?:at\b|@)/i.test(p.text),
        '回复中不能包含回执或群提醒标记',
      )
    }
    const version = c.version
    const valid = () =>
      c.version === version &&
      this.live.get(a.id) === live &&
      fresh(m) &&
      eligible(c, m)
    m.status = 'sending'
    this.save()
    try {
      if (image) await live.client.image(c.chat, image, valid)
      else await live.client.reply(c.chat, p.text)
    } catch {
      m.status = 'unknown'
      this.save()
      throw new Refusal('发送结果未确认，已停止重发')
    }
    m.status = 'done'
    c.updated = Date.now()
    c.messages.push({
      time: c.updated,
      text: image ? '[图片]' : p.text,
      status: 'sent',
    })
    this.trim(c)
    this.save()
    return { delivered: true }
  }
  view({ app, chat, before }) {
    const apps = this.data.apps.map(
      ({ id, platform, name, external, enabled, bot, version }) => {
        const live = this.live.get(id)
        return {
          id,
          platform,
          name,
          external,
          enabled,
          bot,
          version,
          status: live?.status || 'offline',
          sync: live?.sync,
        }
      },
    )
    const chats = this.data.chats
      .filter((c) => c.app === app)
      .map((chat) => {
        const { messages, ...c } = chat
        return {
          ...c,
          testing: pendingTest(chat),
          last: messages.at(-1)?.text.slice(0, 60),
        }
      })
      .sort((a, b) => b.updated - a.updated)
    const c = chats.find((c) => c.id === chat)
    const list = c ? this.chat(c.id).messages : []
    const end = Math.max(0, list.length - (before || 0))
    const messages = list
      .slice(Math.max(0, end - 12), end)
      .map(({ sender, time, text, status, testVersion }) => ({
        sender,
        time,
        text,
        status:
          !fresh({ time, testVersion }) &&
          ['queued', 'waiting'].includes(status)
            ? 'expired'
            : status,
      }))
    return { apps, chats, messages, more: end > 12 }
  }
}
module.exports = { Router, requireValue, Refusal }
