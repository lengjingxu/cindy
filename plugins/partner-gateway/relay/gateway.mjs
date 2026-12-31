import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import {
  randomUUID,
  randomBytes,
  createCipheriv,
  createDecipheriv,
  X509Certificate,
} from 'node:crypto'
import https from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import { Router } from '../node/router.cjs'
import * as voice from '../node/voice.cjs'
import channels from '../node/channels.cjs'
import { identity } from '../node/voice-relay.cjs'

const seed = process.env.QA_SEED
const host = process.env.QA_HOST || 'devices.example.com'
const input = { transport: 'relay', host, bot: 'bot', name: 'QA' }
const wait = async (fn) => {
  for (let i = 0; i < 500; i++) {
    if (fn()) return
    await delay(30)
  }
  assert.fail('timeout')
}
test(
  'TLS relay, pairing, grants, one-use receipts, disconnect and resume',
  { timeout: 90000 },
  async (t) => {
    const state = { apps: [], chats: [], seen: [], bound: {} }
    const router = new Router(
      { read: () => state, save() {} },
      channels,
      () => {},
    )
    const original = https.request
    let stream
    const config = process.env.QA_URL
      ? {
          hostname: '127.0.0.1',
          port: new URL(process.env.QA_URL).port,
          ca: new X509Certificate(
            Buffer.from(process.env.QA_CERT, 'base64'),
          ).toString(),
        }
      : {}
    if (process.env.QA_ADDRESS)
      config.lookup = (_hostname, opts, done) =>
        opts.all
          ? done(null, [{ address: process.env.QA_ADDRESS, family: 4 }])
          : done(null, process.env.QA_ADDRESS, 4)
    t.mock.method(https, 'request', (options, callback) => {
      assert.equal(options.hostname, host)
      const req = original({ ...options, ...config }, callback)
      if (options.path === '/v2/listen') stream = req
      return req
    })
    const good = identity(seed, host)
    assert.notEqual(
      good.fingerprint,
      identity(seed, 'another.example.com').fingerprint,
    )
    for (const bad of [
      'http://example.com',
      'example.com/',
      'example.com:443',
      '127.0.0.1',
      'a@example.com',
    ]) {
      assert.throws(() => identity(seed, bad))
    }
    await assert.rejects(
      voice.begin(input, router, randomBytes(32).toString('hex')),
      /尚未授权/,
    )
    const q = await voice.begin(input, router, seed)
    t.after(() => {
      q.cancel()
      for (const a of state.apps) router.stop(a.id)
    })
    const [scheme, v, domain, room, access, pairKey] = q.url.split(':')
    assert.deepEqual([scheme, v, domain], ['xiaoban', '2', host])
    assert.ok(!q.url.includes(good.owner))
    assert.match(
      q.manualCode,
      /^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){4}$/,
    )
    assert.ok(q.expires > Date.now() && q.expires <= Date.now() + 180000)
    assert.ok(!q.url.includes(q.manualCode))
    if (process.env.XIAOBAN_AVD) {
      assert.match(process.env.XIAOBAN_AVD, /^emulator-\d+$/)
      const probe = spawnSync(
        'adb',
        ['-s', process.env.XIAOBAN_AVD, 'shell', '-T'],
        {
          encoding: 'utf8',
          timeout: 20000,
          input:
            'am instrument --user 0 -w -e deriveOnly 1 -e manual ' +
            q.manualCode +
            ' -e qr ' +
            q.url +
            ' app.cindy.xiaoban.debug.test/app.cindy.xiaoban.Probe\n',
        },
      )
      assert.ok(
        probe.status === 0 && probe.stdout.includes('manual invite OK PASS'),
        'Android manual entry must produce exactly the QR payload',
      )
    }
    function send(key, data, id = randomUUID(), signal) {
      const aad = 'xiaoban:2:' + room + ':' + id + ':'
      const iv = randomBytes(12)
      const enc = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv)
      enc.setAAD(Buffer.from(aad + 'request'))
      const box = Buffer.concat([
        iv,
        enc.update(JSON.stringify({ at: Date.now(), ...data })),
        enc.final(),
        enc.getAuthTag(),
      ]).toString('base64')
      return new Promise((resolve, reject) => {
        const req = https.request(
          {
            hostname: host,
            path: '/v2/send',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + access,
            },
            signal,
          },
          async (res) => {
            try {
              let raw = ''
              for await (const b of res) raw += b
              if (res.statusCode !== 200)
                return resolve({ status: res.statusCode })
              assert.ok(!raw.includes('设备回复') && !raw.includes('token'))
              const b = Buffer.from(JSON.parse(raw).box, 'base64')
              const dec = createDecipheriv(
                'aes-256-gcm',
                Buffer.from(key, 'hex'),
                b.subarray(0, 12),
              )
              dec.setAuthTag(b.subarray(-16))
              dec.setAAD(Buffer.from(aad + 'reply'))
              resolve(
                JSON.parse(
                  Buffer.concat([
                    dec.update(b.subarray(12, -16)),
                    dec.final(),
                  ]).toString(),
                ),
              )
            } catch (e) {
              reject(e)
            }
          },
        )
        req.on('error', reject)
        req.end(JSON.stringify({ id, box, room }))
      })
    }
    const pair = { op: 'pair' }
    assert.equal(
      (await send(randomBytes(32).toString('hex'), pair)).status,
      403,
    )
    const { token } = await send(pairKey, pair)
    assert.ok(token && token !== pairKey)
    assert.equal(q.poll().status, 'success')
    assert.equal((await send(pairKey, pair)).status, 403)
    const c = state.chats[0],
      a = state.apps[0]
    assert.equal(c.access, 'off')
    const ask = { op: 'ask', text: '现在几点' }
    const id = randomUUID()
    assert.equal((await send(token, ask, id)).status, 423)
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
    })
    assert.equal((await send(token, ask, id)).status, 409)
    assert.equal((await send(token, { ...ask, at: 1 })).status, 400)
    const ac = new AbortController()
    const aborted = send(token, ask, randomUUID(), ac.signal)
    await wait(() => router.candidate())
    const stale = router.claim(router.candidate())
    ac.abort()
    await assert.rejects(aborted, { name: 'AbortError' })
    await wait(() => c.messages.at(-1).status === 'revoked')
    await assert.rejects(
      router.reply({
        session: stale.topic,
        receipt: stale.receipt,
        text: 'stale',
      }),
    )
    const lost = send(token, ask)
    await wait(() => router.candidate())
    const old = stream
    old.destroy()
    await wait(() => c.messages.at(-1).status === 'revoked')
    assert.equal((await lost).status, 503)
    await wait(
      () => stream !== old && router.live.get(a.id)?.status === 'online',
    )
    for (let i = 0; i < 2; i++) {
      if (i) {
        router.stop(a.id)
        router.start(a)
        await wait(() => router.live.get(a.id)?.status === 'online')
      }
      const pending = send(token, ask)
      await wait(() => router.candidate())
      const job = router.claim(router.candidate())
      assert.equal(job.topic, 'separate')
      assert.equal(job.text, ask.text)
      assert.equal((await send(token, ask)).status, 409)
      const reply = {
        session: job.topic,
        text: '设备回复',
        receipt: job.receipt,
      }
      await router.reply(reply)
      assert.deepEqual(await pending, { text: '设备回复' })
      await assert.rejects(router.reply(reply))
    }
    const view = JSON.stringify(router.view({ app: c.app, chat: c.id }))
    for (const secret of [
      seed,
      access,
      token,
      good.owner,
      pairKey,
      q.manualCode,
    ])
      assert.ok(!view.includes(secret))
  },
)
