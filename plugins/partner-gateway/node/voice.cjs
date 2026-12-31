// One private interface and one TLS identity per paired device. No listener until pairing.
const https = require('node:https')
const os = require('node:os')
const {
  randomUUID,
  randomBytes,
  generateKeyPairSync,
  X509Certificate,
} = require('node:crypto')
const forge = require('node-forge')
const { requireValue } = require('./router.cjs')
const relay = require('./voice-relay.cjs')
const starting = new Map()

function addresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter(
      (a) =>
        a &&
        !a.internal &&
        a.family === 'IPv4' &&
        /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address),
    )
    .map((a) => a.address)
}
function identity(host) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  const x = forge.pki.createCertificate()
  x.publicKey = forge.pki.publicKeyFromPem(publicKey)
  x.serialNumber = '01' + randomBytes(15).toString('hex')
  x.validity.notBefore = new Date(Date.now() - 300000)
  x.validity.notAfter = new Date(Date.now() + 3 * 365 * 86400000)
  x.setSubject([{ name: 'commonName', value: 'Xiaoban' }])
  x.setIssuer(x.subject.attributes)
  x.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'subjectAltName', altNames: [{ type: 7, ip: host }] },
  ])
  x.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create())
  return {
    host,
    port: 0,
    key: privateKey,
    cert: forge.pki.certificateToPem(x),
    token: randomBytes(32).toString('hex'),
  }
}
function send(res, status, body = {}) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'close',
  })
  res.end(JSON.stringify(body))
}
function endpoint(config, external) {
  let events,
    pairing,
    current,
    closed = false
  const server = https.createServer(
    {
      key: config.key,
      cert: config.cert,
      minVersion: 'TLSv1.2',
      handshakeTimeout: 5000,
      requestTimeout: 10000,
      headersTimeout: 8000,
      maxHeaderSize: 4096,
    },
    async (req, res) => {
      try {
        if (closed || req.method !== 'POST' || req.headers.origin)
          return send(res, 403)
        const auth = req.headers.authorization
        if (req.url === '/pair') {
          if (
            !pairing ||
            Date.now() >= pairing.until ||
            auth !== 'Bearer ' + pairing.code
          )
            return send(res, 403)
          const accept = pairing.accept
          pairing = null
          accept()
          return send(res, 200, { token: config.token })
        }
        if (req.url !== '/ask' || !events || auth !== 'Bearer ' + config.token)
          return send(res, 403)
        if (current) return send(res, 409)
        if (req.headers['content-type']?.split(';')[0] !== 'application/json')
          return send(res, 415)
        const pieces = []
        let size = 0
        for await (const b of req) {
          if ((size += b.length) > 8192) return send(res, 413)
          pieces.push(b)
        }
        const { id, text } = JSON.parse(Buffer.concat(pieces).toString())
        if (
          typeof id !== 'string' ||
          !/^[0-9a-f-]{36}$/.test(id) ||
          typeof text !== 'string' ||
          !text.trim() ||
          text.length > 2000
        )
          return send(res, 400)
        if (current || closed || res.destroyed) return send(res, 409)
        const m = events.receive({
          chat: external,
          kind: 'dm',
          sender: external,
          mid: id,
          text: text.trim(),
        })
        if (!m) return send(res, 409)
        if (m.status !== 'queued') return send(res, 423)
        const ticket = { res, m }
        current = ticket
        const started = Date.now()
        const timer = setInterval(() => {
          if (
            !['queued', 'dispatching', 'waiting', 'sending'].includes(m.status)
          )
            send(res, 423)
          else if (Date.now() - started >= 180000) send(res, 504)
        }, 500)
        res.once('close', () => {
          clearInterval(timer)
          if (current === ticket) current = null
          events.cancel(m)
        })
      } catch {
        send(res, 400)
      }
    },
  )
  server.maxConnections = 12
  server.maxRequestsPerSocket = 1
  server.on('error', () => events?.status('failed'))
  return {
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(config.port, config.host, () => {
          server.off('error', reject)
          config.port = server.address().port
          resolve()
        })
      }),
    pairing(value) {
      pairing = value
    },
    attach(value) {
      events = value
    },
    async reply(chat, text, valid, receipt) {
      if (
        !current ||
        current.m.receipt !== receipt ||
        current.res.destroyed ||
        current.res.writableEnded ||
        chat !== external ||
        !valid()
      )
        throw Error('STALE')
      send(current.res, 200, { text })
    },
    close() {
      if (closed) return
      closed = true
      pairing = null
      server.close()
      server.closeAllConnections()
    },
  }
}
async function begin({ host, name, bot, transport }, router, seed) {
  if (transport === 'relay')
    return relay.begin({ host, name, bot }, router, seed)
  requireValue(transport === undefined, '不支持此连接方式')
  requireValue(addresses().includes(host), '请选择本机局域网地址')
  requireValue(name?.trim() && bot, '请填写名称并选择伙伴')
  const config = identity(host),
    external = randomUUID(),
    code = randomBytes(24).toString('hex')
  const server = endpoint(config, external)
  await server.listen()
  const pin = new X509Certificate(config.cert).fingerprint256
    .replaceAll(':', '')
    .toLowerCase()
  const until = Date.now() + 180000
  let result
  const cancel = () => {
    if (!result) {
      result = { status: 'expired' }
      server.close()
    }
    clearTimeout(timer)
  }
  const timer = setTimeout(cancel, 180000)
  server.pairing({
    code,
    until,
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
  return {
    url: ['xiaoban', '1', host, config.port, pin, code].join(':'),
    platform: 'voice',
    interval: 1,
    cancel,
    poll: () => result || { status: 'pending', interval: 1 },
  }
}
function connect(app, events) {
  const config = JSON.parse(app.secret)
  if (config.transport === 'relay')
    return relay.connect(config, app.external, events)
  const existing = starting.get(app.external)
  const server = existing || endpoint(config, app.external)
  server.attach(events)
  return {
    start: async () => {
      if (!existing) await server.listen()
      events.status('online')
    },
    close: server.close,
    reply: server.reply,
  }
}
module.exports = { begin, connect, addresses }
