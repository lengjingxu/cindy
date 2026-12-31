const readline = require('node:readline')
const { randomUUID } = require('node:crypto')
const { Router, requireValue, Refusal } = require('./router.cjs')
const { storage } = require('./vault.cjs')
const channels = require('./channels.cjs')
const output = (data) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
const transfers = new (require('./images.cjs').Transfers)()
const voice = require('./voice.cjs')
let activeInvite
let seed,
  router,
  scan,
  generation = 0
async function handle({ method, params: p = {}, cindy }) {
  if (method === 'open') {
    if (!router) {
      seed = cindy?.secrets?.vault_key
      router = new Router(storage(cindy?.secrets?.vault_key), channels, () =>
        output({ method: 'changed', params: {} }),
      )
    }
    return { ready: true }
  }
  if (method === 'voice-addresses') return voice.addresses()
  requireValue(router, '请先初始化本机网关')
  if (method === 'relay-fingerprint')
    return {
      fingerprint: require('./voice-relay.cjs').identity(seed, p.host)
        .fingerprint,
    }
  if (
    ['image-part', 'image-reply', 'file-part', 'file-reply'].includes(method)
  ) {
    const [kind, operation] = method.split('-')
    const target = router.check(p)
    if (kind === 'file') requireValue(target.output, '会话未开启文件回传')
    else requireValue(target.images, '会话未开启图片回传')
    if (operation === 'part') return transfers.part(p, kind)
    return router.reply(p, transfers.take(p, kind))
  }
  if (method === 'device-invite') {
    const owner = JSON.stringify([p.session, p.bot, p.name])
    if (activeInvite) {
      requireValue(
        activeInvite.owner === owner,
        '另一张配对卡正在使用，请在到期后重试',
      )
      return activeInvite.result
    }
    const state = { owner }
    activeInvite = state
    state.result = (async () => {
      const q = await voice.begin(
        { ...p, platform: 'voice', transport: 'relay' },
        router,
        seed,
      )
      try {
        const code = require('qrcode').create(q.url, {
          errorCorrectionLevel: 'M',
        }).modules
        const ticket = {
          manualCode: q.manualCode,
          modules: Array.from(code.data).join(''),
          expires: q.expires,
        }
        const drop = () => {
          if (activeInvite === state) activeInvite = undefined
        }
        setTimeout(drop, Math.max(0, q.expires - Date.now())).unref()
        return ticket
      } catch (e) {
        q.cancel()
        throw e
      }
    })()
    try {
      return await state.result
    } catch (e) {
      if (activeInvite === state) activeInvite = undefined
      throw e
    }
  }
  if (method === 'begin') {
    const version = ++generation
    scan?.cancel?.()
    scan = undefined
    const q =
      p.platform === 'voice'
        ? await voice.begin(p, router, seed)
        : await channels.begin(p.platform)
    if (version !== generation) {
      q.cancel?.()
      throw new Refusal('授权请求已取消')
    }
    scan = { ...q, id: randomUUID(), bot: p.bot, name: p.name }
    return {
      id: scan.id,
      url: q.url,
      interval: q.interval,
      expires: q.expires,
      manualCode: q.manualCode,
    }
  }
  if (method === 'cancel') {
    if (p.id === scan?.id) {
      scan?.cancel?.()
      scan = undefined
    }
    return {}
  }
  if (method === 'poll') {
    const active = requireValue(
      scan && scan.id === p.id && scan,
      '授权请求已失效',
    )
    if (active.platform === 'voice') {
      const result = active.poll()
      if (result.status !== 'pending') scan = undefined
      return result
    }
    const result = await channels.poll(active)
    requireValue(scan === active, '授权请求已取消')
    if (result.status === 'success') {
      scan = undefined
      return {
        status: 'success',
        ...router.associate(
          { ...active, external: result.external },
          result.secret,
        ),
      }
    }
    return { status: result.status, interval: active.interval }
  }
  if (method === 'rotate') return router.rotate(p, cindy?.secrets?.app_input)
  if (method === 'associate')
    requireValue(['feishu', 'wecom'].includes(p.platform))
  if (method === 'associate')
    return router.associate(p, cindy?.secrets?.app_input)
  if (
    [
      'view',
      'config',
      'testReply',
      'suspend',
      'update',
      'sync',
      'candidate',
      'claim',
      'record',
      'check',
      'reply',
    ].includes(method)
  )
    return router[method](p)
  throw new Refusal('不支持的操作')
}
const input = readline.createInterface({ input: process.stdin })
input.on('line', async (line) => {
  let id = null
  try {
    const request = JSON.parse(line)
    id = request.id
    const result = await handle(request)
    output({ id, result: result === undefined ? {} : result })
  } catch (error) {
    output({
      id,
      result: {
        refused:
          error instanceof Refusal
            ? error.message
            : '操作失败，请检查网络、授权和本机存储',
      },
    })
  }
})
input.on('close', () => process.exit(0))
