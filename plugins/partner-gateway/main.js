import { directory, VerificationUnavailable } from './host.js'
import rules from './grants.cjs'
import { voiceTurn, smallTalk } from './voice-turn.js'
const channel = new BroadcastChannel('gateway-v1')
const host = directory((...args) => cindy.host.call(...args))
async function node(method, params = {}) {
  const r = await cindy.node.request({ method, params, timeoutMs: 30000 })
  if (!r.ok) throw Error('本机进程未响应，请检查插件状态')
  if (r.result?.refused) throw Error(r.result.refused)
  return r.result
}
let ready = false,
  opening,
  working = false,
  dirty = false
async function open(initialize = false) {
  if (ready) return true
  if (opening) return opening
  opening = (async () => {
    const status = await fetch('/secrets')
    if (!status.ok) throw Error('无法访问 Cindy 凭证库')
    const item = (await status.json()).find((x) => x.key === 'vault_key')
    if (!item) throw Error('Cindy 未提供凭证存储')
    if (!item.saved) {
      if (!initialize) return false
      const value = Array.from(
        crypto.getRandomValues(new Uint8Array(32)),
        (v) => v.toString(16).padStart(2, '0'),
      ).join('')
      const result = await fetch('/secrets/vault_key', {
        method: 'PUT',
        body: JSON.stringify({ value }),
      })
      if (!result.ok) throw Error('未能初始化本机加密存储')
    }
    ready = (await node('open')).ready === true
    return ready
  })()
  try {
    return await opening
  } finally {
    opening = undefined
  }
}
async function answerVoice(job, turn) {
  const { receipt, topic: session } = job
  try {
    let text = turn.reply
    if (turn.chat) {
      text = await smallTalk((request) => cindy.send(request), job.text)
      // The grant or the host's topic permissions may have changed during inference.
      const target = await node('check', { receipt, session })
      await verifyReply(target, receipt)
    }
    await node('reply', {
      receipt,
      session,
      text,
      voiceSource: turn.chat ? 'oneshot' : 'local',
    })
  } catch {
    await node('record', { receipt, status: 'unknown' })
  }
}
async function processQueue() {
  if (!ready) return
  dirty = true
  if (working) return
  working = true
  try {
    while (dirty) {
      dirty = false
      const next = await node('candidate')
      if (!next?.receipt) continue
      dirty = true
      try {
        await host.runtime(next.bot, next.topic, next.mode)
      } catch (e) {
        await node('record', {
          receipt: next.receipt,
          status:
            e instanceof VerificationUnavailable ? 'unverified' : 'invalid',
        })
        continue
      }
      const job = await node('claim', next)
      if (job.platform === 'voice' && job.grant) {
        const turn = voiceTurn(job.text, new Date(), job.grant.actions)
        if (turn) {
          // A model call must not block dispatch to other devices or IM conversations.
          void answerVoice(job, turn).catch(() =>
            channel.postMessage({
              changed: true,
              error: '无法确认小伴回复状态',
            }),
          )
          continue
        }
      }
      let status = 'waiting'
      try {
        await host.send(job)
      } catch {
        status = 'unknown'
      }
      await node('record', { receipt: job.receipt, status })
    }
  } catch {
    channel.postMessage({ changed: true, error: '任务处理暂停，请检查连接' })
  } finally {
    working = false
  }
}
async function ui(method, p) {
  if (method === 'voice-addresses') return node(method)
  if (method === 'bots') return host.bots()
  if (method === 'topics') return host.topics(p.bot)
  if (method === 'view' && !(await open()))
    return { apps: [], chats: [], messages: [] }
  if (
    ['begin', 'associate'].includes(method) ||
    (method === 'update' && p.enabled)
  ) {
    if (!(await host.bots()).some((b) => b.id === p.bot))
      throw Error('请选择有效的本机伙伴')
    if (!(await open(true))) throw Error('请重试初始化')
  }
  if (method === 'config' && p.topic) {
    if (p.access === 'off') await host.verify(p.bot, p.topic)
    else await host.runtime(p.bot, p.topic, p.mode)
  }
  if (method === 'runtime') return host.runtime(p.bot, p.topic)
  if (method === 'testReply') {
    await host.runtime(p.bot, p.topic, p.mode)
    return node(method, p)
  }
  if (
    [
      'view',
      'config',
      'suspend',
      'rotate',
      'update',
      'sync',
      'begin',
      'poll',
      'cancel',
      'associate',
    ].includes(method)
  )
    return node(method, p)
  throw Error('请求不可用')
}
channel.onmessage = async ({ data }) => {
  const { method, params, id } = data
  if (!method || !id) return
  try {
    channel.postMessage({ id, result: await ui(method, params) })
  } catch (e) {
    channel.postMessage({ id, error: e.message })
  }
}
async function verifyReply(target, receipt) {
  try {
    await host.runtime(target.bot, target.topic, target.mode)
  } catch (error) {
    if (!(error instanceof VerificationUnavailable))
      await node('record', { receipt, status: 'invalid' })
    throw error
  }
}
async function imageReply(job, args, target) {
  const { attachments, format } = args
  if (
    attachments?.length !== 1 ||
    !/^[a-f0-9]{64}$/.test(attachments[0]) ||
    !['png', 'jpg'].includes(format)
  )
    throw Error('请通过 attachments 交接一张 PNG 或 JPG')
  const response = await fetch('/media/' + attachments[0] + '.' + format)
  if (!response.ok) throw Error('无法读取已交接图片，请核对格式和授权')
  const bytes = new Uint8Array(await response.arrayBuffer())
  return transferReply('image', job, bytes, format, target)
}
async function fileReply(job, msg, target) {
  const { format } = msg.args
  if (
    !target.output ||
    !rules.formats.includes(format) ||
    !msg.callId ||
    !/^gateway-out\/[a-f0-9-]{36}\/result$/.test(target.output)
  )
    throw Error('未授权文件回传或格式不支持')
  const path = target.output + '.' + format
  const result = await cindy.fs({
    op: 'read',
    root: 'workdir',
    callId: msg.callId,
    path,
    encoding: 'base64',
  })
  if (
    !result?.ok ||
    result.path !== path ||
    result.encoding !== 'base64' ||
    !Number.isInteger(result.bytes) ||
    result.bytes <= 0 ||
    result.bytes > 2097152 ||
    typeof result.content !== 'string'
  )
    throw Error('请检查本次成果是否已写入指定位置，且不超过 2 MiB')
  const bytes = Uint8Array.from(atob(result.content), (c) => c.charCodeAt(0))
  if (bytes.length !== result.bytes) throw Error('文件读取不完整')
  return transferReply('file', job, bytes, format, target)
}
async function transferReply(
  kind,
  { receipt, session },
  bytes,
  format,
  target,
) {
  if (!bytes.length || bytes.length > 2097152) throw Error('附件不能超过 2 MiB')
  let transfer
  for (
    let offset = 0, index = 0;
    offset < bytes.length;
    offset += 49152, index++
  ) {
    const part = bytes.subarray(offset, offset + 49152)
    let binary = ''
    for (let n = 0; n < part.length; n += 8192)
      binary += String.fromCharCode(...part.subarray(n, n + 8192))
    const result = await node(kind + '-part', {
      receipt,
      session,
      transfer,
      index,
      bytes: btoa(binary),
    })
    transfer = result.transfer
  }
  await verifyReply(target, receipt)
  return node(kind + '-reply', { receipt, session, transfer, format })
}
async function start() {
  try {
    if (await open()) await processQueue()
  } catch {
    channel.postMessage({
      changed: true,
      error: '本机网关未能启动，请检查插件授权',
    })
  }
}
cindy.onHostMessage(async (msg) => {
  if (msg.type === 'event' && msg.name === 'node-status') {
    if (['crashed', 'stopped'].includes(msg.state)) ready = false
    if (msg.state === 'running') void start()
    return
  }
  if (
    msg.type === 'event' &&
    msg.name === 'node-notification' &&
    msg.method === 'changed'
  ) {
    channel.postMessage({ changed: true })
    void processQueue()
    return
  }
  if (msg.type !== 'tool-call') return
  const response = { type: 'tool-result', callId: msg.callId }
  try {
    if (['pair_xiaoban', 'refresh_xiaoban'].includes(msg.tool)) {
      const { session_context: ctx, bot, name } = msg.args
      if (
        !ctx?.session_id ||
        ctx.device_id ||
        !ctx.workdir_is_local ||
        ctx.workdir_is_read_only !== false ||
        ctx.task_kind !== 'chat' ||
        ctx.hidden ||
        ctx.archived
      )
        throw Error('请从本人本机的普通任务发起配对')
      const domain = process.env.XIAOBAN_RELAY_HOST
      if (!domain) throw Error('请先为插件配置中转域名')
      if (typeof name !== 'string' || !name.trim() || name.length > 40)
        throw Error('请填写设备名称')
      const target = (await host.bots()).find((b) => b.id === bot)
      if (!target || !(await open())) throw Error('请检查本机伙伴和网关状态')
      const payload = await node('device-invite', {
        session: ctx.session_id,
        bot,
        name: name.trim(),
        host: domain,
      })
      const result = {
        content: [{ type: 'text', text: '已打开小伴配对卡，配对后保持暂停。' }],
        _meta: {
          pair: {
            ...payload,
            bot,
            name: name.trim(),
            partner: target.name,
            domain,
          },
        },
      }
      await cindy.send({ ...response, ok: true, result })
      return
    }
    if (msg.tool === 'relay_fingerprint') {
      if (!(await open())) throw Error('请先打开伙伴网关初始化本机存储')
      const result = await node('relay-fingerprint', { host: msg.args.host })
      await cindy.send({ ...response, ok: true, result })
      return
    }
    const ctx = msg.args?.session_context
    if (
      !['reply', 'reply_image', 'reply_file'].includes(msg.tool) ||
      !ctx?.session_id ||
      ctx.device_id ||
      ctx.archived ||
      ctx.hidden ||
      !(await open())
    )
      throw Error('仅限本机已绑定的有效话题')
    const args = {
      session: ctx.session_id,
      receipt: msg.args.receipt,
      text: msg.args.text,
    }
    const target = await node('check', {
      session: args.session,
      receipt: args.receipt,
    })
    await verifyReply(target, args.receipt)
    if (msg.tool === 'reply_image' && !target.images)
      throw Error('会话未开启图片回传')
    const result =
      msg.tool === 'reply_image'
        ? await imageReply(args, msg.args, target)
        : msg.tool === 'reply_file'
          ? await fileReply(args, msg, target)
          : await node('reply', args)
    await cindy.send({ ...response, ok: true, result })
  } catch (e) {
    await cindy.send({
      ...response,
      ok: false,
      errorCode: 'REPLY_REJECTED',
      message: e.message,
    })
  }
})
void start()
