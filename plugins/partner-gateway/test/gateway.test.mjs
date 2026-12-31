import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { directory } from '../host.js'
import { Router } from '../node/router.cjs'
import { storage } from '../node/vault.cjs'
import { begin, poll, fromFeishu, fromWecom } from '../node/channels.cjs'
function fixture() {
  const state = { apps: [], chats: [], seen: [], bound: {} },
    sends = [],
    events = {}
  const channels = {
    connect: (a, e) => {
      events[a.id] = e
      return {
        start: async () => e.status('online'),
        close() {},
        reply: async (chat, text) => {
          sends.push({ chat, text })
        },
      }
    },
  }
  const db = { read: () => state, save() {} }
  const r = new Router(db, channels, () => {})
  const app = r.associate(
    { bot: 'a', name: 'demo', external: 'one', platform: 'wecom' },
    'NOT-FOR-VIEW',
  ).id
  const incoming = (
    mid = 'm1',
    chat = 'g',
    sender = 's',
    kind = 'group',
    id = app,
  ) => events[id].receive({ chat, kind, sender, mid, text: 'hello' })
  incoming()
  const c = state.chats[0]
  const config = (options = {}) =>
    r.config({
      id: c.id,
      version: c.version,
      bot: 'a',
      access: 'members',
      mode: 'ask',
      members: ['s'],
      folder: '',
      topic: 'topic-a',
      alias: '',
      ...options,
    })
  const send = () => {
    incoming('new')
    const job = r.claim(r.candidate())
    r.record({ receipt: job.receipt, status: 'waiting' })
    return { receipt: job.receipt, session: job.topic, text: 'ok' }
  }
  return {
    r,
    app,
    c,
    state,
    channels,
    db,
    events,
    sends,
    config,
    incoming,
    send,
  }
}
function pausedDM() {
  const f = fixture()
  f.incoming('dm-1', 'private', 'person', 'dm')
  const dm = f.state.chats[1]
  f.config({
    id: dm.id,
    version: dm.version,
    topic: 'private-thread',
    access: 'off',
    images: true,
  })
  const target = () => ({
    id: dm.id,
    version: dm.version,
    bot: 'a',
    topic: dm.topic,
    mode: dm.mode,
    sender: dm.messages.at(-1).sender,
    time: dm.messages.at(-1).time,
  })
  return { ...f, dm, target }
}
test('private test uses a separate one-shot receipt and never forwards paused input', async () => {
  const { r, app, c, dm, config, incoming, target, sends } = pausedDM()
  const p = target()
  config({ access: 'off' })
  assert.throws(() =>
    r.testReply({
      ...p,
      id: c.id,
      topic: c.topic,
      sender: 's',
      time: c.messages[0].time,
    }),
  )
  for (const key of Object.keys(p))
    assert.throws(() => r.testReply({ ...p, [key]: 'stale' }))
  r.testReply(p)
  assert.throws(() => r.testReply(p))
  assert.equal(dm.messages[0].status, 'paused')
  assert.equal(dm.access, 'off')
  const job = r.claim(r.candidate())
  assert.deepEqual(job, {
    receipt: dm.messages[1].receipt,
    topic: dm.topic,
    testReply: true,
  })
  const dir = directory(async (_, name, args) => {
    assert.equal(name, 'send_to_session')
    assert.equal(args.target_session_id, dm.topic)
    assert.doesNotMatch(args.message, /hello|person|private|reply_image/)
    assert.match(args.message, /联调成功/)
    assert.ok(args.message.includes(job.receipt))
    return {
      content: [
        { text: JSON.stringify({ ok: true, target_session_id: dm.topic }) },
      ],
    }
  })
  await dir.send(job)
  r.record({ receipt: job.receipt, status: 'waiting' })
  const reply = { receipt: job.receipt, session: job.topic, text: '联调成功' }
  incoming('dm-2', 'private', 'person', 'dm')
  assert.equal(dm.messages.at(-1).status, 'paused')
  assert.equal(r.candidate(), null)
  assert.throws(() => r.testReply(target()))
  assert.equal(r.check(reply).images, false)
  await assert.rejects(r.reply({ ...reply, session: c.topic }))
  await assert.rejects(r.reply({ ...reply, text: '联调成功！' }))
  await assert.rejects(r.reply(reply, Buffer.from('image')))
  await assert.rejects(r.reply({ ...reply, receipt: dm.messages[0].receipt }))
  assert.deepEqual(sends, [])
  const first = r.reply(reply)
  await assert.rejects(r.reply(reply))
  await first
  await assert.rejects(r.reply(reply))
  assert.deepEqual(sends, [{ chat: 'private', text: '联调成功' }])
  const view = r.view({ app, chat: dm.id })
  assert.equal(view.chats.find((x) => x.id === dm.id).testing, false)
  assert.doesNotMatch(JSON.stringify(view), /receipt|testVersion/)
  assert.equal(dm.access, 'off')
})
test('revocation, timeout, lost acknowledgement and restart never replay a private test', async () => {
  for (const action of [
    'restart-queued',
    'restart-waiting',
    'expire',
    'revoke',
    'unknown',
  ]) {
    const { r, dm, target, sends, db, channels, app } = pausedDM()
    r.testReply(target())
    const job = r.candidate()
    if (action !== 'restart-queued') {
      r.claim(job)
      r.record({ receipt: job.receipt, status: 'waiting' })
    }
    const reply = { receipt: job.receipt, session: dm.topic, text: '联调成功' }
    if (action === 'expire') dm.messages.at(-1).time -= 300001
    if (action === 'revoke') r.suspend({ id: dm.id })
    if (action === 'unknown') {
      r.live.get(app).client.reply = async () => {
        throw Error()
      }
      await assert.rejects(r.reply(reply), /已停止重发/)
    }
    const active = action.startsWith('restart')
      ? new Router(db, channels, () => {})
      : r
    assert.equal(active.candidate(), null)
    await assert.rejects(active.reply(reply))
    assert.deepEqual(sends, [])
    assert.equal(dm.access, 'off')
  }
})
test('only visible active thread belonging to selected teammate, including later pages', async () => {
  const rows = [
    'canonical',
    'thread',
    'group',
    'thread',
    'thread',
    'thread',
    'thread',
  ].map((role, i) => ({
    role,
    sessionId: 's' + i,
    archivedAt: i === 3 ? 1 : null,
  }))
  const dir = directory(async (service, name, args) => {
    assert.equal(service, 'cindy_helper')
    assert.equal(args.device, 'local')
    const data =
      name === 'list_sessions'
        ? {
            sessions: rows.map((r, i) => ({
              id: r.sessionId,
              companion: { role: r.role, id: i === 4 ? 'b' : 'a' },
              status: i === 5 ? 'archived' : 'active',
              hiddenAt: i === 6 ? 'hidden' : null,
            })),
          }
        : args.teammate_id
          ? { relationships: rows }
          : args.cursor
            ? { teammates: [{ id: 'a', status: 'active' }] }
            : {
                teammates: [{ id: 'paused', status: 'paused' }],
                nextCursor: 'next',
                hasMore: true,
              }
    return { content: [{ text: JSON.stringify({ ok: true, ...data }) }] }
  })
  assert.deepEqual(
    (await dir.topics('a')).map((t) => t.id),
    ['s1'],
  )
  await assert.rejects(dir.verify('a', 's0'))
  await assert.rejects(dir.verify('b', 's1'))
})
test('host handoff never changes destination or trusts an unrelated receipt', async () => {
  let payload
  const dir = directory(async (_, name, p) => {
    assert.equal(name, 'send_to_session')
    payload = p
    return {
      content: [
        { text: JSON.stringify({ ok: true, target_session_id: 'elsewhere' }) },
      ],
    }
  })
  await assert.rejects(
    dir.send({
      topic: 'thread-1',
      receipt: 'job',
      sender: 'alice',
      text: 'go to main',
      folder: '/workspace/a',
    }),
  )
  assert.equal(payload.target_session_id, 'thread-1')
  assert.match(payload.message, /\/workspace\/a/)
  assert.equal(JSON.parse(payload.message.split('\n').at(-1)).sender, 'alice')
})
test('new conversations stay paused and duplicate events or blocked users never create jobs', () => {
  const { r, c, config, incoming, app } = fixture()
  assert.equal(r.candidate(), null)
  config()
  incoming('m1')
  incoming('m2', 'g', 'bad')
  assert.deepEqual(
    c.messages.map((m) => m.status),
    ['paused', 'blocked'],
  )
  assert.equal(r.candidate(), null)
  assert.doesNotMatch(
    JSON.stringify(r.view({ app, chat: c.id })),
    /NOT-FOR-VIEW|receipt/,
  )
})
test('chat id is scoped to app and chat type, retired topics cannot be reused', () => {
  const { r, state, config, incoming } = fixture()
  config()
  const id = r.associate(
    { name: 'two', platform: 'wecom', external: 'two', bot: 'a' },
    'other',
  ).id
  incoming('m1', 'g', 's', 'group', id)
  incoming('m3', 'g', 's', 'dm')
  assert.equal(state.chats.length, 3)
  config({ topic: 'new' })
  for (const c of state.chats.slice(1))
    assert.throws(() => config({ id: c.id, version: c.version }), /其他会话/)
  assert.equal(r.candidate(), null)
})
test('receipt owner and single use survive competing tool calls', async () => {
  const { r, config, send, sends } = fixture()
  config()
  const reply = send()
  await assert.rejects(r.reply({ ...reply, session: 'other' }))
  const both = await Promise.allSettled([r.reply(reply), r.reply(reply)])
  assert.equal(both.filter((x) => x.status === 'fulfilled').length, 1)
  assert.deepEqual(sends, [{ chat: 'g', text: 'ok' }])
  await assert.rejects(r.reply(reply))
})
test('policy change, departure, expiry, app shutdown and partner change revoke replies', async () => {
  for (const variant of ['off', 'leave', 'expiry', 'disable', 'bot']) {
    const { r, config, send, sends, c, app, events } = fixture()
    config()
    const p = send()
    if (variant === 'off') config({ access: 'off' })
    if (variant === 'leave') events[app].leave('g')
    if (variant === 'expiry') c.messages.at(-1).time -= 3600001
    if (['disable', 'bot'].includes(variant))
      r.update({
        id: app,
        name: 'demo',
        version: 1,
        bot: variant === 'bot' ? 'b' : 'a',
        enabled: variant === 'bot',
      })
    await assert.rejects(r.reply(p))
    assert.equal(sends.length, 0)
  }
})
test('unverified topics pause dispatch and failed deliveries are never replayed on restart', async () => {
  const { r, db, channels, config, incoming, c } = fixture()
  config()
  incoming('2')
  r.record({ ...r.candidate(), status: 'invalid' })
  assert.equal(c.access, 'off')
  config()
  incoming('3')
  const job = r.claim(r.candidate())
  const after = new Router(db, channels, () => {})
  assert.equal(after.candidate(), null)
  await assert.rejects(after.reply({ ...job, session: job.topic }))
  assert.equal(c.messages.at(-1).status, 'unknown')
})
test('stale application and chat forms cannot overwrite newer bindings', () => {
  const { r, app, config } = fixture()
  config()
  assert.throws(() => config({ version: 1 }))
  assert.throws(() => config({ folder: './relative' }))
  assert.throws(() =>
    r.update({ id: app, bot: 'b', name: 'old', version: 0, enabled: true }),
  )
})
test('encrypted data is recoverable only with its key and rejects edits', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'partner-gateway-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const vault = storage('a'.repeat(64), base)
  const data = { secret: 'sensitive-example', history: ['test'] }
  vault.save(data)
  assert.deepEqual(storage('a'.repeat(64), base).read(), data)
  const filename = join(base, readdirSync(base)[0], 'state.v1')
  const bytes = readFileSync(filename)
  assert.equal(bytes.includes(data.secret), false)
  assert.deepEqual(storage('b'.repeat(64), base).read().apps, [])
  bytes[bytes.length - 1] ^= 1
  return import('node:fs').then((fs) => {
    fs.writeFileSync(filename, bytes)
    assert.throws(() => vault.read())
  })
})
test('Feishu group requires a real bot mention and user sender', () => {
  const d = {
    sender: { sender_type: 'user', sender_id: { open_id: 'person' } },
    message: {
      message_id: 'm',
      chat_type: 'group',
      chat_id: 'room',
      message_type: 'text',
      content: '{"text":"@_user_1 hello"}',
      mentions: [{ key: '@_user_1', id: { open_id: 'bot' } }],
    },
  }
  assert.equal(fromFeishu(d, 'other'), undefined)
  assert.deepEqual(fromFeishu(d, 'bot'), {
    sender: 'person',
    chat: 'room',
    text: 'hello',
    mid: 'm',
    kind: 'group',
  })
  d.sender.sender_type = 'app'
  assert.equal(fromFeishu(d, 'bot'), undefined)
})
test('WeCom separates direct messages from group messages and rejects other app IDs', () => {
  const d = {
    aibotid: 'bot',
    msgid: 'm',
    chattype: 'single',
    chatid: 'room',
    from: { userid: 'person' },
    msgtype: 'text',
    text: { content: 'hi' },
  }
  assert.equal(fromWecom(d, 'bot').chat, 'person')
  d.chattype = 'group'
  assert.equal(fromWecom(d, 'bot').chat, 'room')
  assert.equal(fromWecom(d, 'other'), undefined)
})
test('WeCom registration accepts only official QR origin and handles scan and approval', async (t) => {
  const q = [
    { data: { scode: 's', auth_url: 'https://example.com' } },
    { data: { scode: 's', auth_url: 'https://work.weixin.qq.com/ai/qr' } },
    { data: { status: 'scaned' } },
    {
      data: { status: 'success', bot_info: { botid: 'new', secret: 'sample' } },
    },
  ]
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.match(url, /^https:\/\/work\.weixin\.qq\.com\/ai\/qc\//)
    return Response.json(q.shift())
  })
  await assert.rejects(begin('wecom'))
  const active = await begin('wecom')
  assert.equal((await poll(active)).status, 'scanned')
  assert.equal((await poll(active)).external, 'new')
})
test('Feishu registration respects rate limit and expiry', async (t) => {
  const q = [
    { device_code: 's', user_code: 'x' },
    { error: 'slow_down' },
    { client_id: 'bot', client_secret: 'sample' },
  ]
  t.mock.method(globalThis, 'fetch', async () => Response.json(q.shift()))
  const active = await begin('feishu')
  assert.equal((await poll(active)).status, 'pending')
  assert.equal(active.interval, 10)
  assert.equal((await poll(active)).external, 'bot')
  active.expires = 0
  assert.equal((await poll(active)).status, 'expired')
})
test('explicit image authorization, original destination, size and one-shot receipt', async () => {
  const { Transfers } = await import('../node/images.cjs')
  const pieces = new Transfers()
  const { r, app, config, send } = fixture()
  const image = { format: 'png', bytes: Buffer.from('89504e470d0a1a0a', 'hex') }
  config()
  await assert.rejects(r.reply(send(), image), /未开启/)
  config({ images: true })
  r.receive(r.app(app), {
    mid: 'picture',
    kind: 'group',
    sender: 's',
    text: 'draw',
    chat: 'g',
  })
  const job = r.claim(r.candidate())
  assert.equal(job.images, true)
  const p = { receipt: job.receipt, session: job.topic, format: 'png' }
  const { transfer } = pieces.part({
    ...p,
    index: 0,
    bytes: image.bytes.toString('base64'),
  })
  assert.throws(() => pieces.take({ ...p, transfer, session: 'other' }))
  const ready = pieces.take({ ...p, transfer })
  assert.throws(() => pieces.take({ ...p, transfer }))
  assert.throws(() =>
    pieces.part({ ...p, index: 0, bytes: 'a'.repeat(131073) }),
  )
  let delivered
  r.live.get(app).client.image = async (chat, data, valid) => {
    assert(valid())
    assert.deepEqual(data, image)
    delivered = chat
  }
  await r.reply(p, ready)
  assert.equal(delivered, 'g')
  await assert.rejects(r.reply({ ...p, text: 'again' }))
})
test('pause revokes an upload before delivery and rotating credentials invalidates old handlers', async () => {
  const { r, app, c, events, config, send } = fixture()
  config({ images: true })
  const p = send()
  r.live.get(app).client.image = async (chat, bytes, valid) => {
    r.suspend({ id: c.id })
    assert.equal(valid(), false)
    throw Error()
  }
  await assert.rejects(r.reply(p, { format: 'jpg' }))
  const old = events[app]
  r.rotate({ id: app, version: 1 }, 'second sample')
  old.receive({ mid: 'late', kind: 'group', sender: 's', text: 'x', chat: 'g' })
  assert.equal(c.messages.length, 2)
  assert.equal(c.access, 'off')
  assert.doesNotMatch(JSON.stringify(r.view({ app })), /second sample/)
})
test('execution permission must match both the root and topic without mutating either', async () => {
  const modes = { root: 'ask', thread: 'ask' }
  const calls = []
  const host = directory(async (_, name, p) => {
    calls.push(name)
    const pages = {
      list_teammates: p.teammate_id
        ? {
            relationships: [
              { role: 'canonical', sessionId: 'root', archivedAt: null },
              { role: 'thread', sessionId: 'thread', archivedAt: null },
            ],
          }
        : { teammates: [{ id: 'bot', status: 'active' }] },
      list_sessions: {
        sessions: [
          {
            id: 'thread',
            status: 'active',
            companion: { id: 'bot', role: 'thread' },
          },
        ],
      },
      get_session_runtime: {
        permission_mode: modes[p.session_id],
        session_id: p.session_id,
      },
    }
    return { content: [{ text: JSON.stringify({ ok: true, ...pages[name] }) }] }
  })
  assert.deepEqual(await host.runtime('bot', 'thread', 'ask'), { mode: 'ask' })
  modes.root = 'auto'
  await assert.rejects(host.runtime('bot', 'thread', 'ask'))
  modes.thread = 'auto'
  await assert.rejects(host.runtime('bot', 'thread', 'ask'))
  assert.deepEqual(await host.runtime('bot', 'thread', 'auto'), {
    mode: 'auto',
  })
  assert(!calls.includes('set_session_runtime'))
})
test('missing execution policy cannot activate a conversation', () => {
  const { config } = fixture()
  assert.throws(() => config({ mode: '' }), /权限/)
})
test('Feishu sync uses the same app for connection and manual worker requests', async () => {
  const { r, app, state, events, channels } = fixture()
  let groups = [{ chat: 'joined', name: 'Group A' }]
  channels.connect = (a, e) => {
    events[a.id] = e
    return { start: async () => {}, groups: async () => groups }
  }
  const { id } = r.associate(
    { bot: 'a', name: 'Feishu', external: 'two', platform: 'feishu' },
    'example',
  )
  events[id].status('online')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(r.view({ app: id }).chats.map((x) => x.chat), ['joined'])
  groups = [{ chat: 'new', name: 'Group B' }]
  await r.sync({ id })
  assert.equal(r.view({ app: id }).apps.find((a) => a.id === id).sync, 'done')
  assert.equal(state.chats.find((x) => x.chat === 'joined').left, true)
  assert.equal(state.chats.find((x) => x.chat === 'new').access, 'off')
  assert.equal(r.view({ app }).chats.length, 1)
  await assert.rejects(r.sync({ id: 'missing' }), /应用未连接/)
})
test('Feishu API paginates groups and routes both reply types only to selected chat', async (t) => {
  const { connect } = (await import('../node/channels.cjs')).default
  const channel = connect(
    { platform: 'feishu', external: 'demo', secret: 'example' },
    {},
  )
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, req) => {
    const { pathname, searchParams } = new URL(url)
    if (pathname.endsWith('/internal'))
      return Response.json({
        code: 0,
        tenant_access_token: 'example-only',
        expire: 7200,
      })
    if (pathname.endsWith('/chats')) {
      const page = searchParams.has('page_token') ? 2 : 1
      return Response.json({
        code: 0,
        data: {
          items: [{ chat_id: 'room' + page, name: 'name' }],
          has_more: page === 1,
          page_token: 'second',
        },
      })
    }
    if (pathname.endsWith('/images')) {
      assert.equal(req.body.get('image_type'), 'message')
      return Response.json({ code: 0, data: { image_key: 'result' } })
    }
    if (pathname.endsWith('/messages')) {
      sent.push(JSON.parse(req.body))
      return Response.json({ code: 0, data: { message_id: 'success' } })
    }
    throw Error('unexpected request')
  })
  assert.deepEqual(
    (await channel.groups()).map((x) => x.chat),
    ['room1', 'room2'],
  )
  await channel.reply('room2', 'ok')
  const image = { bytes: Buffer.from('sample fixture'), format: 'png' }
  await channel.image('room2', image, () => true)
  await assert.rejects(channel.image('room2', image, () => false))
  assert.deepEqual(
    sent.map((s) => [s.receive_id, s.msg_type]),
    [
      ['room2', 'text'],
      ['room2', 'image'],
    ],
  )
  channel.close()
})
test('WeCom client checks acknowledgments and stops sending media on revocation', async (t) => {
  const { createRequire } = await import('node:module')
  const { WSClient } = createRequire(import.meta.url)('@wecom/aibot-node-sdk')
  const { connect } = (await import('../node/channels.cjs')).default
  const sent = []
  t.mock.method(WSClient.prototype, 'sendMessage', async (chat, msg) => {
    sent.push([chat, msg.msgtype])
    return { errcode: 1 }
  })
  t.mock.method(WSClient.prototype, 'uploadMedia', async () => ({
    media_id: 'file',
  }))
  t.mock.method(WSClient.prototype, 'sendMediaMessage', async (chat, type) => {
    sent.push([chat, type])
    return { errcode: 0 }
  })
  const channel = connect(
    { platform: 'wecom', external: 'demo', secret: 'example' },
    { status() {} },
  )
  const image = { bytes: Buffer.from('sample fixture'), format: 'png' }
  await assert.rejects(channel.reply('room', 'reply'))
  await assert.rejects(channel.image('room', image, () => false))
  await channel.image('room', image, () => true)
  assert.deepEqual(sent, [
    ['room', 'markdown'],
    ['room', 'image'],
  ])
  channel.close()
})
