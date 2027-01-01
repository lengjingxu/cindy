const { randomUUID } = require('node:crypto')
const { realpathSync, statSync } = require('node:fs')
const { isAbsolute } = require('node:path')
const { validateGrant, formats } = require('../grants.cjs')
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
const expired = (c) => !!c.grant?.expiresAt && c.grant.expiresAt <= Date.now()
const permitted = (c, sender) =>
  !c.left &&
  !expired(c) &&
  c.topic &&
  (c.access === 'all' || (c.access === 'members' && c.members.includes(sender)))
const fresh = (m) => m.time + (m.testVersion ? 300000 : 3600000) > Date.now()
const eligible = (c, m) =>
  m.testVersion
    ? c.kind === 'dm' &&
      !c.left &&
      c.access === 'off' &&
      c.version === m.testVersion
    : permitted(c, m.sender) && (!c.grant || m.grantVersion === c.version)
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
        if (
          (m.testVersion || this.app(c.app).platform === 'voice') &&
          ['queued', 'waiting'].includes(m.status)
        )
          m.status = 'revoked'
      }
    this.expireGrants()
    for (const app of this.data.apps) if (app.enabled) this.start(app)
  }
  audit(c, reason) {
    c.audit ??= []
    c.audit.unshift({
      time: Date.now(),
      version: c.version,
      reason,
      access: c.access,
      count: c.access === 'members' ? c.members.length : 0,
      members: c.access === 'members' ? [...c.members] : undefined,
      profile: c.grant?.profile,
      topic: c.topic?.slice(0, 8),
      images: c.images,
      files: !!c.files,
      expiresAt: c.grant?.expiresAt,
      actions: c.grant?.actions,
    })
    c.audit.length = Math.min(20, c.audit.length)
  }
  expireGrants() {
    clearTimeout(this.expiryTimer)
    let changed = false,
      earliest = Infinity
    for (const c of this.data.chats) {
      if (c.access === 'off' || !c.grant?.expiresAt) continue
      if (expired(c)) {
        this.pause(c, 'expired')
        changed = true
      } else earliest = Math.min(earliest, c.grant.expiresAt)
    }
    if (earliest !== Infinity) {
      this.expiryTimer = setTimeout(
        () => this.expireGrants(),
        Math.min(2147483647, Math.max(1, earliest - Date.now())),
      )
      this.expiryTimer.unref()
    }
    if (changed) this.save()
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
      ['feishu', 'wecom', 'voice'].includes(platform) &&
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
    if (platform === 'voice')
      this.discover(app, 'dm', external, name.trim().slice(0, 60))
    try {
      this.save()
    } catch (err) {
      this.data.apps.pop()
      if (platform === 'voice') this.data.chats.pop()
      throw err
    }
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
          return fn(...args)
        } catch {
          this.stop(a.id)
          this.notify()
        }
      }
    live.client = this.channels.connect(a, {
      status: guard((s) => {
        live.status = s
        this.notify()
        if (s === 'online' && a.platform === 'feishu')
          void this.sync({ id: a.id })
      }),
      receive: guard((m) => this.receive(a, m)),
      cancel: guard((m) => {
        if (
          a.platform === 'voice' &&
          ['queued', 'dispatching', 'waiting'].includes(m.status)
        ) {
          m.status = 'revoked'
          this.save()
        }
      }),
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
  pause(c, reason = 'paused') {
    c.version++
    c.access = 'off'
    for (const m of c.messages)
      if (['queued', 'dispatching', 'waiting'].includes(m.status))
        m.status = 'revoked'
    if (reason) {
      this.audit(c, reason)
      c.grant = undefined
      c.files = false
      c.images = false
    }
  }
  suspend({ id }) {
    const c = this.chat(id)
    this.pause(c, 'revoked')
    this.save()
    return { id }
  }
  rotate({ id, version }, secret) {
    const a = this.app(id)
    requireValue(
      a.platform !== 'voice' && a.version === version && secret?.trim(),
      '密钥或版本无效',
    )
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
    files = false,
    grant,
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
    requireValue(
      a.platform !== 'voice' || (!files && !images && access !== 'members'),
      '语音设备仅支持文字回传，无法验证说话人身份',
    )
    const active = access !== 'off'
    if (active) {
      const error = validateGrant(grant, mode, dir, images, files)
      requireValue(!error, error)
    }
    const draft = structuredClone(c)
    this.pause(draft, null)
    Object.assign(draft, {
      access,
      images: images === true,
      files: active && files === true,
      grant:
        active && grant
          ? {
              profile: grant.profile,
              actions: [...new Set(grant.actions)],
              expiresAt: grant.expiresAt,
            }
          : undefined,
      mode: mode || '',
      topic,
      folder: dir,
      members: [...new Set(members)],
      alias: alias.trim().slice(0, 100),
    })
    this.audit(draft, active ? 'granted' : 'paused')
    const bound = topic ? { ...this.data.bound, [topic]: id } : this.data.bound
    this.vault.save({
      ...this.data,
      bound,
      chats: this.data.chats.map((x) => (x === c ? draft : x)),
    })
    // Keep live message references so in-flight receipts see the revocation.
    this.pause(c, null)
    Object.assign(c, { ...draft, messages: c.messages })
    this.data.bound = bound
    this.expireGrants()
    this.notify()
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
    if (c.access !== 'off' && expired(c)) this.pause(c, 'expired')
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
      ...(status === 'queued' && c.grant
        ? { grantVersion: c.version, profile: c.grant.profile }
        : {}),
      ...(status === 'queued' && c.files
        ? { output: 'gateway-out/' + randomUUID() + '/result' }
        : {}),
      receipt: randomUUID(),
    })
    this.trim(c)
    this.save()
    if (a.platform === 'voice') return c.messages.at(-1)
  }
  testReply({ id, version, bot, topic, mode, sender, time }) {
    const c = this.chat(id)
    const a = this.app(c.app)
    const last = c.messages.at(-1)
    requireValue(
      a.platform !== 'voice' &&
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
    if (this.data.chats.some((c) => c.access !== 'off' && expired(c)))
      this.expireGrants()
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
    // A follow-up can refer to a short answer not present in the agent's history.
    // Only the immediately preceding pair on this device and grant is eligible.
    const previous = c.messages.at(-2)
    const question = c.messages.at(-3)
    const followUp =
      a.platform === 'voice' &&
      c.messages.at(-1) === m &&
      previous?.voiceSource &&
      previous.status === 'sent' &&
      previous.grantVersion === c.version &&
      question?.grantVersion === c.version &&
      question.status === 'done' &&
      question.sender === m.sender &&
      m.time >= previous.time &&
      m.time - previous.time <= 180000 &&
      /^(?:再|继续|刚才|刚刚|然后|那|这个|上一个|为什么|怎么|换一个|详细|展开)/.test(
        m.text,
      )
    return {
      receipt,
      topic,
      images: c.images,
      output: m.output,
      grant: c.grant,
      version: c.version,
      folder: c.folder,
      platform: a.platform,
      kind: c.kind,
      sender: m.sender,
      text: m.text,
      ...(followUp
        ? { previousVoice: { question: question.text, answer: previous.text } }
        : {}),
    }
  }
  record({ receipt, status }) {
    const { c, m } = this.locate(receipt)
    if (m.status === 'queued' && status === 'unverified')
      m.status = 'unverified'
    else if (
      ['queued', 'dispatching', 'waiting'].includes(m.status) &&
      status === 'invalid'
    ) {
      m.status = status
      this.pause(c, 'invalid')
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
      output: !m.testVersion && c.files && c.grant ? m.output : undefined,
      mode: c.mode,
    }
  }
  async reply(p, image) {
    const target = this.check(p)
    const { c, m, a } = this.locate(p.receipt)
    const live = this.live.get(a.id)
    requireValue(live?.status === 'online', '应用未连接')
    if (m.testVersion)
      requireValue(!image && p.text === '联调成功', '测试仅允许回传固定文字')
    const file = image?.kind === 'file'
    if (file)
      requireValue(
        target.output && formats.includes(image.format),
        '会话未开启文件回传',
      )
    else if (image) requireValue(c.images, '会话未开启图片回传')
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
      if (file) await live.client.file(c.chat, image, valid)
      else if (image) await live.client.image(c.chat, image, valid)
      else await live.client.reply(c.chat, p.text, valid, m.receipt)
    } catch {
      m.status = 'unknown'
      this.save()
      throw new Refusal('发送结果未确认，已停止重发')
    }
    m.status = 'done'
    c.updated = Date.now()
    c.messages.push({
      time: c.updated,
      text: file ? '[文件] result.' + image.format : image ? '[图片]' : p.text,
      grantVersion: m.grantVersion,
      status: 'sent',
      ...(a.platform === 'voice' && ['local', 'oneshot'].includes(p.voiceSource)
        ? { voiceSource: p.voiceSource }
        : {}),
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
      .map((row) => {
        const { messages, audit, ...c } = row
        return {
          ...c,
          ...(c.id === chat
            ? {
                audit,
                senders: [
                  ...new Set(
                    messages
                      .slice()
                      .reverse()
                      .filter((m) => m.sender && !m.testVersion)
                      .map((m) => m.sender),
                  ),
                ].slice(0, 16),
              }
            : {}),
          testing: pendingTest(row),
          last: messages.at(-1)?.text.slice(0, 60),
        }
      })
      .sort((a, b) => b.updated - a.updated)
    const c = chats.find((c) => c.id === chat)
    const list = c ? this.chat(c.id).messages : []
    const end = Math.max(0, list.length - (before || 0))
    const messages = list
      .slice(Math.max(0, end - 12), end)
      .map(
        ({
          sender,
          time,
          text,
          status,
          testVersion,
          grantVersion,
          profile,
        }) => ({
          sender,
          grantVersion,
          profile,
          time,
          text,
          status:
            !fresh({ time, testVersion }) &&
            ['queued', 'waiting'].includes(status)
              ? 'expired'
              : status,
        }),
      )
    return { apps, chats, messages, more: end > 12 }
  }
}
module.exports = { Router, requireValue, Refusal }
