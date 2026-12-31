// One authenticated outbound HTTPS stream per phone. Pairing and voice keys
// only exist at the two endpoints. The relay receives an independent verifier.
const https = require('node:https')
const {
  randomBytes,
  randomUUID,
  createHmac,
  createHash,
  createCipheriv,
  createDecipheriv,
} = require('node:crypto')
const { requireValue, Refusal } = require('./router.cjs')

class RegistrationRefused extends Refusal {}
const starting = new Map()
const secret = () => randomBytes(32).toString('hex')
const digest = (token) => createHash('sha256').update(token).digest('hex')
const uuid =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

function identity(seed, host) {
  requireValue(
    typeof host === 'string' &&
      host.length <= 200 &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host),
    '请填写中转域名，无需协议和端口',
  )
  requireValue(/^[a-f0-9]{64}$/.test(seed), '请先初始化网关')
  const owner = createHmac('sha256', Buffer.from(seed, 'hex'))
    .update('xiaoban:v2:owner:' + host)
    .digest('hex')
  return { host, owner, fingerprint: digest(owner) }
}
function seal(key, room, id, data) {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv)
  c.setAAD(Buffer.from('xiaoban:2:' + room + ':' + id + ':reply'))
  return Buffer.concat([
    iv,
    c.update(JSON.stringify(data)),
    c.final(),
    c.getAuthTag(),
  ]).toString('base64')
}
function open(key, room, id, box) {
  const raw = Buffer.from(box, 'base64')
  if (raw.length < 30 || raw.length > 16384) throw Error('SIZE')
  const d = createDecipheriv(
    'aes-256-gcm',
    Buffer.from(key, 'hex'),
    raw.subarray(0, 12),
  )
  d.setAAD(Buffer.from('xiaoban:2:' + room + ':' + id + ':request'))
  d.setAuthTag(raw.subarray(-16))
  return JSON.parse(
    Buffer.concat([d.update(raw.subarray(12, -16)), d.final()]).toString(),
  )
}
function post(config, path, body, signal) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: config.host,
        method: 'POST',
        path: '/v2/' + path,
        signal,
        minVersion: 'TLSv1.2',
        headers: {
          Authorization: 'Bearer ' + config.owner,
          'Content-Type': 'application/json',
        },
      },
      resolve,
    )
    req.on('error', reject)
    req.end(JSON.stringify({ room: config.room, ...body }))
  })
}
function endpoint(config, external) {
  let events,
    pairing,
    active,
    connection,
    closed = false,
    retry,
    delay = 1000
  function reset(ticket = active) {
    if (!ticket || ticket !== active) return
    active = undefined
    clearInterval(ticket.timer)
    events.cancel(ticket.m)
  }
  async function respond(link, id, status, data, key) {
    if (link !== connection || link.signal.aborted) throw Error('STALE')
    const payload = { id, status }
    if (data) payload.box = seal(key, config.room, id, data)
    const response = await post(
      config,
      'reply',
      payload,
      AbortSignal.any([link.signal, AbortSignal.timeout(8500)]),
    )
    response.resume()
    if (response.statusCode !== 204) throw Error('NOT_DELIVERED')
  }
  async function request(link, { id, box }) {
    if (!uuid.test(id)) throw Error('FRAME')
    if (active) return respond(link, id, 409)
    const key = pairing?.key ?? config.key
    let data
    try {
      data = open(key, config.room, id, box)
    } catch {
      return respond(link, id, 403)
    }
    if (pairing) {
      if (data.op !== 'pair' || Date.now() >= pairing.until)
        return respond(link, id, 403)
      const accept = pairing.accept
      pairing = undefined
      accept()
      return respond(link, id, 200, { token: config.key }, key)
    }
    if (!events || data.op !== 'ask') return respond(link, id, 403)
    if (
      !Number.isSafeInteger(data.at) ||
      Math.abs(Date.now() - data.at) > 120000 ||
      typeof data.text !== 'string' ||
      !data.text.trim() ||
      data.text.length > 2000
    )
      return respond(link, id, 400)
    const m = events.receive({
      chat: external,
      kind: 'dm',
      sender: external,
      mid: id,
      text: data.text.trim(),
    })
    if (!m) return respond(link, id, 409)
    if (m.status !== 'queued') return respond(link, id, 423)
    const ticket = { id, m, link }
    active = ticket
    const until = Date.now() + 180000
    ticket.timer = setInterval(() => {
      if (
        Date.now() < until &&
        ['queued', 'dispatching', 'waiting', 'sending'].includes(m.status)
      )
        return
      reset(ticket)
      void respond(link, id, Date.now() >= until ? 504 : 423).catch(() =>
        link.abort(),
      )
    }, 500)
  }
  async function run(link, ready) {
    const timeout = setTimeout(() => link.abort(), 9500)
    let watchdog
    try {
      const res = await post(
        config,
        'listen',
        { verifier: config.verifier },
        link.signal,
      )
      if (res.statusCode !== 200) {
        res.destroy()
        if (res.statusCode === 403)
          throw new RegistrationRefused(
            '中转服务尚未授权这台网关，请核对网关指纹',
          )
        throw new Refusal('中转服务暂不可用')
      }
      let buffer = '',
        online = false
      for await (const b of res) {
        if (closed || connection !== link || link.signal.aborted) break
        buffer += b.toString('ascii')
        if (buffer.length > 70000) throw Error('FRAME')
        let n
        while ((n = buffer.indexOf('\n')) >= 0) {
          const msg = JSON.parse(buffer.slice(0, n))
          buffer = buffer.slice(n + 1)
          clearTimeout(watchdog)
          watchdog = setTimeout(() => link.abort(), 38000)
          if (!online) {
            if (msg.op !== 'ready') throw Error('OFFLINE')
            clearTimeout(timeout)
            online = true
            delay = 1000
            events?.status('online')
            ready()
          } else if (msg.op === 'cancel') {
            if (active?.id === msg.id) reset()
          } else if (msg.op === 'request') {
            void request(link, msg).catch(() => link.abort())
          } else if (msg.op !== 'ping') throw Error('FRAME')
        }
      }
      throw Error('OFFLINE')
    } finally {
      clearTimeout(timeout)
      clearTimeout(watchdog)
      link.abort()
    }
  }
  function listen() {
    return new Promise((resolve, reject) => {
      const link = new AbortController()
      connection = link
      run(link, resolve).catch((e) => {
        reject(e)
        if (connection !== link || closed) return
        reset()
        if (!events) {
          pairing?.cancel()
          return
        }
        if (e instanceof RegistrationRefused) {
          events.status('failed')
          return
        }
        events.status('reconnecting')
        retry = setTimeout(
          () => {
            if (!closed) void listen().catch(() => {})
          },
          delay + Math.random() * 300,
        )
        delay = Math.min(30000, 2 * delay)
      })
    })
  }
  return {
    listen,
    pair(value) {
      pairing = value
    },
    attach(value) {
      events = value
    },
    async reply(chat, text, valid, receipt) {
      const t = active
      if (!t || chat !== external || t.m.receipt !== receipt || !valid())
        throw Error('STALE')
      clearInterval(t.timer)
      active = undefined
      await respond(t.link, t.id, 200, { text }, config.key)
    },
    close() {
      closed = true
      clearTimeout(retry)
      connection?.abort()
      pairing = undefined
      reset()
    },
  }
}

// A human-readable 100-bit random invitation. HMAC labels separate the public
// room, relay admission and end-to-end pairing key. Neither the invitation
// nor the pairing key is part of the saved device configuration.
function invitation(host) {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
  const code = Array.from(randomBytes(20), (n) => alphabet[n & 31]).join('')
  const derive = (label) =>
    createHmac('sha256', code)
      .update('xiaoban:invite:1:' + host + ':' + label)
      .digest('hex')
  return {
    manualCode: code.match(/.{4}/g).join('-'),
    room: derive('room').slice(0, 32),
    access: derive('access'),
    key: derive('pair'),
  }
}

async function begin({ host, name, bot }, router, seed) {
  requireValue(name?.trim() && bot, '请填写名称并选择伙伴')
  const { owner } = identity(seed, host)
  const external = randomUUID()
  const { manualCode, room, access, key } = invitation(host)
  const config = {
    transport: 'relay',
    host,
    owner,
    verifier: digest(access),
    room,
    key: secret(),
  }
  const server = endpoint(config, external)
  let result, timer
  const cancel = () => {
    if (!result) {
      result = { status: 'expired' }
      server.close()
    }
    clearTimeout(timer)
  }
  const expires = Date.now() + 180000
  server.pair({
    key,
    until: expires,
    cancel,
    accept() {
      starting.set(external, server)
      try {
        const { id } = router.associate(
          { platform: 'voice', external, bot, name },
          JSON.stringify(config),
        )
        result = { status: 'success', id }
        clearTimeout(timer)
      } catch (e) {
        cancel()
        throw e
      } finally {
        starting.delete(external)
      }
    },
  })
  timer = setTimeout(cancel, 180000)
  try {
    await server.listen()
  } catch (e) {
    cancel()
    throw e instanceof Refusal
      ? e
      : new Refusal('无法连接中转，请检查域名、网络和证书')
  }
  return {
    expires,
    manualCode,
    url: ['xiaoban', '2', host, config.room, access, key].join(':'),
    platform: 'voice',
    interval: 1,
    cancel,
    poll: () => result || { status: 'pending', interval: 1 },
  }
}
function connect(config, external, events) {
  const current = starting.get(external)
  const server = current || endpoint(config, external)
  server.attach(events)
  return {
    start: async () => {
      if (current) events.status('online')
      else await server.listen()
    },
    close: server.close,
    reply: server.reply,
  }
}
module.exports = { identity, begin, connect }
