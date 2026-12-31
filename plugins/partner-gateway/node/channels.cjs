const lark = require('@larksuiteoapi/node-sdk')
const wecom = require('@wecom/aibot-node-sdk')
const { randomUUID } = require('node:crypto')
const quiet = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
}
const feishuBase = 'https://open.feishu.cn/open-apis'
const registration = 'https://accounts.feishu.cn/oauth/v1/app/registration'
const wecomBase = 'https://work.weixin.qq.com/ai/qc/'
async function json(url, init = {}) {
  const response = await fetch(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  })
  if (!response.ok && url !== registration) throw Error('NETWORK')
  return response.json()
}
const form = (body) =>
  json(registration, { method: 'POST', body: new URLSearchParams(body) })
async function begin(platform) {
  if (platform === 'wecom') {
    const plat = { darwin: 1, win32: 2, linux: 3 }[process.platform]
    const { errcode, data } = await json(
      wecomBase + 'generate?source=cindy&sourceID=cindy&plat=' + plat,
    )
    if (
      errcode ||
      !data?.scode ||
      new URL(data.auth_url).origin !== 'https://work.weixin.qq.com'
    )
      throw Error('QR')
    return {
      platform,
      code: data.scode,
      url: data.auth_url,
      interval: 3,
      expires: Date.now() + 300000,
    }
  }
  if (platform !== 'feishu') throw Error('CHANNEL')
  const d = await form({
    action: 'begin',
    archetype: 'PersonalAgent',
    auth_method: 'client_secret',
    request_user_info: 'open_id tenant_brand',
  })
  if (!d.device_code || !d.user_code || d.error) throw Error('QR')
  return {
    platform,
    code: d.device_code,
    url:
      'https://open.feishu.cn/page/cli?user_code=' +
      encodeURIComponent(d.user_code) +
      '&from=xdt-maker',
    interval: d.interval || 5,
    expires: Date.now() + 1000 * (d.expires_in || 300),
  }
}
async function poll(q) {
  if (Date.now() >= q.expires) return { status: 'expired' }
  if (q.platform === 'wecom') {
    const { errcode, data } = await json(
      wecomBase + 'query_result?scode=' + encodeURIComponent(q.code),
    )
    if (errcode || !data) throw Error('QR')
    if (
      data.status === 'success' &&
      data.bot_info?.botid &&
      data.bot_info.secret
    )
      return {
        status: 'success',
        external: data.bot_info.botid,
        secret: data.bot_info.secret,
      }
    if (['scanned', 'scaned'].includes(data.status))
      return { status: 'scanned' }
    if (['cancelled', 'canceled', 'denied', 'rejected'].includes(data.status))
      return { status: 'denied' }
    if (data.status === 'expired') return { status: 'expired' }
    return { status: 'pending' }
  }
  const d = await form({ action: 'poll', device_code: q.code })
  if (d.user_info?.tenant_brand === 'lark') throw Error('BRAND')
  if (!d.error && d.client_id && d.client_secret)
    return { status: 'success', external: d.client_id, secret: d.client_secret }
  if (d.error === 'slow_down') q.interval = Math.min(q.interval + 5, 60)
  if (!d.error || ['slow_down', 'authorization_pending'].includes(d.error))
    return { status: 'pending' }
  if (d.error === 'access_denied') return { status: 'denied' }
  if (['expired_token', 'invalid_grant'].includes(d.error))
    return { status: 'expired' }
  throw Error('QR')
}
function fromFeishu({ sender, message: m }, openId) {
  if (
    sender?.sender_type !== 'user' ||
    m?.message_type !== 'text' ||
    !['p2p', 'group'].includes(m.chat_type)
  )
    return
  const group = m.chat_type === 'group'
  const mention = m.mentions?.find((x) => x.id?.open_id === openId)
  if (group && !mention) return
  let text
  try {
    text = JSON.parse(m.content)?.text
  } catch {
    return
  }
  if (typeof text !== 'string') return
  if (mention?.key) text = text.replace(mention.key, '')
  return {
    kind: group ? 'group' : 'dm',
    chat: m.chat_id,
    sender: sender.sender_id?.open_id,
    mid: m.message_id,
    text: text.trim(),
  }
}
function fromWecom(b, external) {
  if (
    b?.aibotid !== external ||
    b.msgtype !== 'text' ||
    !['group', 'single'].includes(b.chattype)
  )
    return
  const group = b.chattype === 'group'
  return {
    kind: group ? 'group' : 'dm',
    chat: group ? b.chatid : b.from?.userid,
    sender: b.from?.userid,
    mid: b.msgid,
    text: b.text?.content?.trim(),
  }
}
function feishu(app, events) {
  const creds = { appId: app.external, appSecret: app.secret }
  const ws = new lark.WSClient({
    ...creds,
    logger: quiet,
    loggerLevel: lark.LoggerLevel.error,
    onReady: () => events.status('online'),
    onError: () => events.status('failed'),
    onReconnecting: () => events.status('reconnecting'),
    onReconnected: () => events.status('online'),
  })
  let closed = false,
    token,
    until = 0
  async function api(path, data, valid) {
    if (Date.now() >= until) {
      const auth = await json(
        feishuBase + '/auth/v3/tenant_access_token/internal',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            app_id: creds.appId,
            app_secret: creds.appSecret,
          }),
        },
      )
      if (auth.code !== 0 || !auth.tenant_access_token) throw Error('AUTH')
      token = auth.tenant_access_token
      until = Date.now() + 1000 * (auth.expire - 60)
    }
    if (valid && !valid()) throw Error('REVOKED')
    const multipart = data instanceof FormData
    const r = await json(feishuBase + path, {
      headers: {
        Authorization: 'Bearer ' + token,
        ...(multipart ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(data
        ? { method: 'POST', body: multipart ? data : JSON.stringify(data) }
        : {}),
    })
    if (r.code !== 0) throw Error('API')
    return r
  }
  return {
    async start() {
      const info = await api('/bot/v3/info')
      if (!info.bot?.open_id) throw Error('AUTH')
      if (closed) return
      const dispatcher = new lark.EventDispatcher({ logger: quiet }).register({
        'im.message.receive_v1': (d) =>
          events.receive(fromFeishu(d, info.bot.open_id)),
        'im.chat.member.bot.added_v1': (d) => events.join(d.chat_id, d.name),
        'im.chat.member.bot.deleted_v1': (d) => events.leave(d.chat_id),
      })
      await ws.start({ eventDispatcher: dispatcher })
    },
    async groups() {
      const groups = [],
        seen = new Set()
      let cursor = ''
      do {
        const { data } = await api(
          '/im/v1/chats?page_size=100' +
            (cursor ? '&page_token=' + encodeURIComponent(cursor) : ''),
        )
        if (!Array.isArray(data.items)) throw Error('GROUPS')
        for (const item of data.items)
          if (item.chat_id) groups.push({ chat: item.chat_id, name: item.name })
        if (!data.has_more) break
        cursor = data.page_token
        if (!cursor || seen.has(cursor)) throw Error('CURSOR')
        seen.add(cursor)
      } while (!closed)
      return groups
    },
    async file(chat, { bytes, format }, valid) {
      const body = new FormData()
      const filename = 'result.' + format
      body.set('file_type', 'stream')
      body.set('file_name', filename)
      body.set('file', new Blob([bytes]), filename)
      const uploaded = await api('/im/v1/files', body, valid)
      if (!uploaded.data?.file_key || !valid()) throw Error('REVOKED')
      const { data } = await api(
        '/im/v1/messages?receive_id_type=chat_id',
        {
          receive_id: chat,
          content: JSON.stringify({ file_key: uploaded.data.file_key }),
          msg_type: 'file',
          uuid: randomUUID(),
        },
        valid,
      )
      if (!data?.message_id) throw Error('UNCONFIRMED')
    },
    async image(chat, { bytes, format }, valid) {
      const body = new FormData()
      body.set('image_type', 'message')
      body.set(
        'image',
        new Blob([bytes], {
          type: format === 'png' ? 'image/png' : 'image/jpeg',
        }),
        'result.' + format,
      )
      const uploaded = await api('/im/v1/images', body, valid)
      if (!uploaded.data?.image_key || !valid()) throw Error('REVOKED')
      const { data } = await api(
        '/im/v1/messages?receive_id_type=chat_id',
        {
          receive_id: chat,
          content: JSON.stringify({ image_key: uploaded.data.image_key }),
          msg_type: 'image',
          uuid: randomUUID(),
        },
        valid,
      )
      if (!data?.message_id) throw Error('UNCONFIRMED')
    },
    async reply(chat, text, valid) {
      const { data } = await api(
        '/im/v1/messages?receive_id_type=chat_id',
        {
          receive_id: chat,
          content: JSON.stringify({ text }),
          msg_type: 'text',
          uuid: randomUUID(),
        },
        valid,
      )
      if (!data?.message_id) throw Error('UNCONFIRMED')
    },
    close() {
      closed = true
      ws.close({ force: true })
    },
  }
}
function weCom(app, events) {
  const ws = new wecom.WSClient({
    botId: app.external,
    secret: app.secret,
    logger: quiet,
  })
  let replaced = false
  ws.on('authenticated', () => events.status('online'))
  ws.on('error', () => events.status('failed'))
  ws.on('reconnecting', () => events.status('reconnecting'))
  ws.on('disconnected', () => events.status(replaced ? 'replaced' : 'offline'))
  ws.on('event.disconnected_event', () => {
    replaced = true
    events.status('replaced')
  })
  ws.on('message.text', (f) => events.receive(fromWecom(f.body, app.external)))
  return {
    start: async () => {
      ws.connect()
    },
    async file(chat, { bytes, format }, valid) {
      const uploaded = await ws.uploadMedia(bytes, {
        type: 'file',
        filename: 'result.' + format,
      })
      if (!uploaded?.media_id || !valid()) throw Error('REVOKED')
      const ack = await ws.sendMediaMessage(chat, 'file', uploaded.media_id)
      if (ack?.errcode !== 0) throw Error('UNCONFIRMED')
    },
    async image(chat, { bytes, format }, valid) {
      const uploaded = await ws.uploadMedia(bytes, {
        type: 'image',
        filename: 'result.' + format,
      })
      if (!uploaded?.media_id || !valid()) throw Error('REVOKED')
      const ack = await ws.sendMediaMessage(chat, 'image', uploaded.media_id)
      if (ack?.errcode !== 0) throw Error('UNCONFIRMED')
    },
    async reply(chat, text) {
      const ack = await ws.sendMessage(chat, {
        msgtype: 'markdown',
        markdown: { content: text },
      })
      if (ack?.errcode !== 0) throw Error('UNCONFIRMED')
    },
    close() {
      ws.disconnect()
    },
  }
}
module.exports = {
  begin,
  poll,
  fromWecom,
  fromFeishu,
  connect(app, events) {
    if (app.platform === 'voice')
      return require('./voice.cjs').connect(app, events)
    if (app.platform === 'feishu') return feishu(app, events)
    if (app.platform === 'wecom') return weCom(app, events)
    throw Error('Unknown platform')
  },
}
