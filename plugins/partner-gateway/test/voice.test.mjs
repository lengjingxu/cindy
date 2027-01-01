import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, X509Certificate } from 'node:crypto'
import os from 'node:os'
import https from 'node:https'
import tls from 'node:tls'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { Router } from '../node/router.cjs'
import * as voice from '../node/voice.cjs'
import channels from '../node/channels.cjs'

// Advertise the virtual device's alias for the host. The socket stays on loopback.
async function device(t) {
  const host = '10.0.2.2'
  t.mock.method(os, 'networkInterfaces', () => ({
    test: [{ address: host, family: 'IPv4' }],
  }))
  const original = https.createServer
  let cert
  t.mock.method(https, 'createServer', (options, handler) => {
    cert = options.cert
    const server = original(options, handler)
    const listen = server.listen.bind(server)
    server.listen = (port, ip, cb) => {
      assert.equal(ip, host)
      return listen(port, '127.0.0.1', cb)
    }
    return server
  })
  const state = { apps: [], chats: [], seen: [], bound: {} }
  const db = { read: () => state, save() {} }
  const router = new Router(db, channels, () => {})
  const q = await voice.begin({ host, name: '测试手机', bot: 'bot' }, router)
  t.after(() => {
    q.cancel()
    for (const a of state.apps) router.stop(a.id)
  })
  const [scheme, version, ip, port, pin, nonce] = q.url.split(':')
  assert.deepEqual([scheme, version, ip], ['xiaoban', '1', host])
  assert.equal(
    pin,
    new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase(),
  )
  function post(path, token, body = {}, signal) {
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          host: '127.0.0.1',
          port,
          path,
          method: 'POST',
          signal,
          agent: false,
          ca: cert,
          checkServerIdentity: (_, c) => tls.checkServerIdentity(host, c),
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
          },
        },
        (res) => {
          let raw = ''
          res.on('data', (d) => (raw += d))
          res.on('end', () =>
            resolve({ status: res.statusCode, ...JSON.parse(raw) }),
          )
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })
  }
  return { post, nonce, ...fixture(q, state, router) }
}
function fixture(q, state, router) {
  const grant = (patch = {}) => {
    const c = state.chats[0]
    router.config({
      id: c.id,
      version: c.version,
      bot: 'bot',
      access: 'all',
      mode: 'ask',
      members: [],
      folder: '',
      topic: 'separate',
      alias: '',
      grant: { profile: 'answer', actions: [], expiresAt: 0 },
      ...patch,
    })
  }
  const waitFor = async (fn, limit = 6000) => {
    const deadline = Date.now() + limit
    while (Date.now() < deadline) {
      if (fn()) return
      await delay(20)
    }
    assert.fail('device event timeout')
  }
  return { q, state, router, grant, waitFor }
}
test('pair once, require a separate grant, restrict replies to the active device receipt', async (t) => {
  const { post, q, nonce, state, router, grant, waitFor } = await device(t)
  assert.equal(q.poll().interval, 1)
  assert.equal((await post('/pair', 'invalid')).status, 403)
  const { token, status } = await post('/pair', nonce)
  assert.equal(status, 200)
  assert.equal((await post('/pair', nonce)).status, 403)
  assert.equal(q.poll().status, 'success')
  const c = state.chats[0]
  assert.equal(c.access, 'off')
  const ask = { id: randomUUID(), text: '几点了' }
  assert.equal((await post('/ask', nonce, ask)).status, 403)
  assert.equal((await post('/ask', token, ask)).status, 423)
  assert.equal(router.candidate(), null)
  assert.throws(() => grant({ files: true }), /仅支持文字/)
  grant()
  assert.equal((await post('/ask', token, ask)).status, 409)
  const first = post('/ask', token, { ...ask, id: randomUUID() })
  await waitFor(() => router.candidate())
  const job = router.claim(router.candidate())
  assert.equal(job.platform, 'voice')
  assert.equal(job.topic, 'separate')
  assert.equal(job.text, ask.text)
  assert.equal(
    (await post('/ask', token, { ...ask, id: randomUUID() })).status,
    409,
  )
  const reply = { session: job.topic, text: '设备回复', receipt: job.receipt }
  await assert.rejects(router.reply({ ...reply, session: 'other' }), /失效/)
  await router.reply(reply)
  assert.deepEqual(await first, { status: 200, text: '设备回复' })
  await assert.rejects(router.reply(reply), /失效/)
  assert(
    !JSON.stringify(router.view({ app: c.app, chat: c.id })).includes(token),
  )
  const ac = new AbortController()
  const second = post('/ask', token, { ...ask, id: randomUUID() }, ac.signal)
  await waitFor(() => router.candidate())
  ac.abort()
  await assert.rejects(second, { name: 'AbortError' })
  await waitFor(() => c.messages.at(-1).status === 'revoked')
  assert.equal(router.candidate(), null)
  const third = post('/ask', token, { ...ask, id: randomUUID() })
  await waitFor(() => router.candidate())
  router.suspend({ id: c.id, version: c.version })
  assert.equal((await third).status, 423)
})
test('cancel closes the pairing socket and rejects public or unselected addresses', async (t) => {
  const { post, q, nonce, router } = await device(t)
  await assert.rejects(
    voice.begin({ host: '0.0.0.0', name: 'bad', bot: 'bot' }, router),
    /局域网/,
  )
  q.cancel()
  assert.equal(q.poll().status, 'expired')
  await assert.rejects(post('/pair', nonce))
})
test(
  'Android Keystore and pinned TLS to real gateway on an isolated AVD',
  { skip: !process.env.XIAOBAN_AVD },
  async (t) => exerciseAndroid(await device(t)),
)

test(
  'Android Keystore and encrypted HTTPS via provisioned test relay',
  {
    skip:
      !process.env.XIAOBAN_AVD || !process.env.QA_HOST || !process.env.QA_SEED,
  },
  async (t) => {
    const host = process.env.QA_HOST
    if (process.env.QA_ADDRESS) {
      const original = https.request
      t.mock.method(https, 'request', (options, callback) => {
        assert.equal(options.hostname, host)
        const address = process.env.QA_ADDRESS
        return original(
          {
            ...options,
            lookup: (_, opts, done) =>
              opts.all
                ? done(null, [{ address, family: 4 }])
                : done(null, address, 4),
          },
          callback,
        )
      })
    }
    const state = { apps: [], chats: [], seen: [], bound: {} }
    const router = new Router(
      { read: () => state, save() {} },
      channels,
      () => {},
    )
    const q = await voice.begin(
      { host, name: '测试手机', bot: 'bot', transport: 'relay' },
      router,
      process.env.QA_SEED,
    )
    t.after(() => {
      q.cancel()
      for (const a of state.apps) router.stop(a.id)
    })
    await exerciseAndroid(fixture(q, state, router))
  },
)

async function exerciseAndroid({ q, router, grant, waitFor }) {
  const avd = process.env.XIAOBAN_AVD
  assert.match(avd, /^emulator-\d+$/)
  router.notify = () => {
    if (router.data.chats.length) {
      router.notify = () => {}
      grant()
    }
  }
  const child = spawn('adb', ['-s', avd, 'shell', '-T'])
  let result = ''
  child.stdout.on('data', (b) => (result += b))
  const done = once(child, 'close')
  child.stdin.end(
    'am instrument --user 0 -w -e qr ' +
      q.url +
      ' app.cindy.xiaoban.debug.test/app.cindy.xiaoban.Probe\n',
  )
  await waitFor(
    () =>
      q.poll().status === 'success' ||
      result.includes('FAILED') ||
      child.exitCode !== null,
    30000,
  )
  assert.equal(q.poll().status, 'success', result)
  await waitFor(
    () =>
      router.candidate() ||
      result.includes('FAILED') ||
      child.exitCode !== null,
    30000,
  )
  assert.ok(router.candidate(), result)
  const job = router.claim(router.candidate())
  assert.equal(job.text, '现在几点')
  await router.reply({
    receipt: job.receipt,
    text: '设备回复',
    session: job.topic,
  })
  await done
  assert.match(result, /TLS round trip OK PASS/)
}

test('voice routes through the plugin using a single per-device receipt over TLS', async (t) => {
  const { runInNewContext } = await import('node:vm')
  const { build } = await import('esbuild')
  const { post, nonce, state, router, grant, waitFor } = await device(t)
  const { token } = await post('/pair', nonce)
  const ask = (text) => post('/ask', token, { id: randomUUID(), text })
  const messages = [],
    prompts = []
  let notify,
    finish,
    mode = 'ask'
  const notifyChanged = () =>
    notify({ type: 'event', name: 'node-notification', method: 'changed' })
  const bundle = await build({
    entryPoints: ['main.js'],
    write: false,
    bundle: true,
    format: 'iife',
  })
  const cindy = {
    onHostMessage(fn) {
      notify = fn
    },
    send: async (request) => {
      assert.equal(request.type, 'cindy-request')
      assert.equal(request.kind, 'oneshot_text')
      prompts.push(request.prompt)
      return new Promise((resolve) => {
        finish = (text) => resolve({ ok: true, text })
      })
    },
    node: {
      request: async ({ method, params }) => ({
        ok: true,
        result:
          method === 'open' ? { ready: true } : await router[method](params),
      }),
    },
    host: {
      call: async (_, method, p) => {
        const pages = {
          list_teammates: p.teammate_id
            ? {
                relationships: [
                  { sessionId: 'root', role: 'canonical', archivedAt: null },
                  { sessionId: 'separate', role: 'thread', archivedAt: null },
                ],
              }
            : { teammates: [{ id: 'bot', status: 'active' }] },
          list_sessions: {
            sessions: [
              {
                id: 'separate',
                status: 'active',
                companion: { id: 'bot', role: 'thread' },
              },
            ],
          },
          get_session_runtime: {
            session_id: p.session_id,
            permission_mode: mode,
          },
          send_to_session: {
            target_session_id: p.target_session_id,
            wake_kind: 'accepted',
          },
        }
        assert.ok(pages[method])
        if (method === 'send_to_session') messages.push(p)
        return {
          content: [{ text: JSON.stringify({ ok: true, ...pages[method] }) }],
        }
      },
    },
  }
  runInNewContext(bundle.outputFiles[0].text, {
    cindy,
    BroadcastChannel: class {
      postMessage() {}
    },
    fetch: async () => Response.json([{ key: 'vault_key', saved: true }]),
  })
  router.notify = notifyChanged
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal((await ask('说话呀')).status, 423)
  grant()
  const start = performance.now()
  assert.deepEqual(await ask('说话呀'), { status: 200, text: '在呢，我在听。' })
  t.diagnostic(
    'Loopback TLS greeting with simulated host: ' +
      Math.round(performance.now() - start) +
      ' ms',
  )
  assert.match((await ask('给我介绍一下你在能干什么')).text, /绑定的伙伴/)
  assert.match((await ask('现在几点了')).text, /现在是/)
  assert.equal(messages.length, 0)
  assert.equal(prompts.length, 0)
  const chat = ask('给我讲个笑话')
  await waitFor(() => prompts.length === 1)
  assert.doesNotMatch(prompts[0], /separate|receipt|说话呀|绑定的伙伴/)
  finish('这是一句测试。')
  assert.equal((await chat).text, '这是一句测试。')
  const follow = ask('为什么这么说')
  await waitFor(() => messages.length === 1)
  const sent = messages[0]
  assert.equal(sent.target_session_id, 'separate')
  assert.match(sent.message, /ghost_call/)
  const payload = JSON.parse(sent.message.split('\n').at(-1))
  assert.deepEqual(payload.previousVoice, {
    question: '给我讲个笑话',
    answer: '这是一句测试。',
  })
  const receipt = state.chats[0].messages.at(-1).receipt
  await router.reply({ receipt, session: 'separate', text: '说明原因。' })
  assert.equal((await follow).text, '说明原因。')
  await assert.rejects(
    router.reply({ receipt, session: 'separate', text: '重复' }),
    /失效/,
  )
  for (const invalidate of [
    () => grant({ alias: 'new grant' }),
    () => {
      state.chats[0].messages.at(-1).time -= 181000
    },
  ]) {
    assert.equal((await ask('你好')).status, 200)
    invalidate()
    const count = messages.length
    const next = ask('继续说')
    await waitFor(() => messages.length === count + 1)
    assert.doesNotMatch(messages.at(-1).message, /previousVoice/)
    await router.reply({
      receipt: state.chats[0].messages.at(-1).receipt,
      session: 'separate',
      text: '本轮回复。',
    })
    assert.equal((await next).text, '本轮回复。')
  }
  const pending = ask('讲个谜语')
  await waitFor(() => prompts.length === 2)
  mode = 'auto'
  finish('不可投递')
  assert.equal((await pending).status, 423)
  assert.equal(state.chats[0].access, 'off')
  assert.equal(messages.length, 3)
  assert(!JSON.stringify(state).includes('不可投递'))
})
