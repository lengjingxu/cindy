import React, { useState, useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import * as Dialog from '@radix-ui/react-dialog'
import * as Toggle from '@radix-ui/react-switch'
import {
  Plus,
  MessagesSquare,
  Search,
  Settings2,
  UsersRound,
  UserRound,
  ArrowLeft,
  RefreshCw,
  X,
  ChevronRight,
  ArrowRight,
  Link2,
  Inbox,
  ShieldCheck,
  MessageSquareText,
  Copy,
  Check,
  Folder,
} from 'lucide-react'
import QRCode from 'qrcode'
import rules from './grants.cjs'
const { profiles, actions, preset, validateGrant } = rules
const channel = new BroadcastChannel('gateway-v1')
const waiting = new Map()
let refresh = () => {}
channel.onmessage = ({ data: d }) => {
  if (d.changed) {
    refresh(d.error)
    return
  }
  const req = waiting.get(d.id)
  if (!req) return
  clearTimeout(req.timer)
  waiting.delete(d.id)
  if (d.error) req.reject(Error(d.error))
  else req.resolve(d.result)
}
async function rpc(method, params = {}) {
  const id = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id)
      reject(Error('连接超时，请刷新核对结果'))
    }, 35000)
    waiting.set(id, { resolve, reject, timer })
    channel.postMessage({ id, method, params })
  })
}
const label = {
  voice: '小伴',
  wecom: '企业微信',
  feishu: '飞书',
  connecting: '连接中',
  online: '在线',
  offline: '已断开',
  failed: '连接失败',
  reconnecting: '重连中',
  replaced: '其他客户端已接管',
  off: '暂停',
  members: '指定成员',
  all: '全部成员',
  queued: '排队中',
  waiting: '已交给伙伴',
  done: '已回复',
  sent: '已发出',
  unknown: '结果未确认',
  invalid: '话题或权限核验失败',
  unverified: '暂时无法核验，未投递',
  revoked: '已撤销',
  oversize: '内容过长',
  dispatching: '投递中',
  sending: '回复中',
  paused: '仅记录',
  expired: '已过期',
  blocked: '未授权',
}
const modes = {
  ask: '逐次询问',
  bypassPermissions: '完全信任',
  auto: '自动审批',
}
const title = (c) => c.alias || c.name || c.chat
const icon = (c) => (c.kind === 'group' ? <UsersRound /> : <UserRound />)
function Button({ children, ...props }) {
  return (
    <button type="button" {...props}>
      {children}
    </button>
  )
}
function Modal({ title, close, children, busy }) {
  return (
    <Dialog.Root
      open
      onOpenChange={(v) => {
        if (!v && !busy) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content className="modal" aria-describedby={undefined}>
          <header>
            <Dialog.Title>{title}</Dialog.Title>
            <Button
              className="icon"
              aria-label="关闭"
              disabled={busy}
              onClick={close}
            >
              <X />
            </Button>
          </header>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
function ErrorLine({ text }) {
  return text ? (
    <p className="error" role="alert">
      {text}
    </p>
  ) : null
}
function PairCode({ scan }) {
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const value = scan.manualCode || scan.url
  return (
    <>
      {scan.manualCode && (
        <code className="invite" aria-label="手动配对码">
          {scan.manualCode}
        </code>
      )}
      <Button
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value)
            setCopied(true)
            setError('')
          } catch {
            setError('无法复制，请选中下方内容手动复制')
          }
        }}
      >
        {copied ? <Check /> : <Copy />}
        {copied
          ? '已复制'
          : scan.manualCode
            ? '复制配对码'
            : '复制完整配对信息'}
      </Button>
      {error && (
        <>
          <ErrorLine text={error} />
          <textarea
            aria-label="配对信息"
            readOnly
            value={value}
            onFocus={(e) => e.target.select()}
          />
        </>
      )}
    </>
  )
}
function Account({ app, bots, close, saved }) {
  const [name, setName] = useState(app?.name || ''),
    [bot, setBot] = useState(app?.bot || ''),
    [platform, setPlatform] = useState(app?.platform || 'wecom')
  const [hosts, setHosts] = useState([])
  const [host, setHost] = useState('')
  const [remote, setRemote] = useState(false)
  const [domain, setDomain] = useState(process.env.XIAOBAN_RELAY_HOST)
  const voice = platform === 'voice'
  useEffect(() => {
    if (voice && !app)
      rpc('voice-addresses')
        .then((rows) => {
          setHosts(rows)
          setHost(rows[0] || '')
        })
        .catch((e) => err(e.message))
  }, [voice])
  const [manual, setManual] = useState(false),
    [enabled, setEnabled] = useState(app?.enabled ?? true)
  const [scan, setScan] = useState(null),
    [error, err] = useState(''),
    [busy, lock] = useState(false)
  const secret = useRef(null),
    external = useRef(null),
    canvas = useRef(null)
  useEffect(() => {
    if (!scan) return
    let stopped = false,
      timer
    QRCode.toCanvas(canvas.current, scan.url, { margin: 2, width: 216 }).catch(
      () => err('无法绘制二维码'),
    )
    const poll = async () => {
      try {
        const r = await rpc('poll', { id: scan.id })
        if (stopped) return
        if (r.status === 'success') {
          saved(r.id)
          return
        }
        if (['denied', 'expired'].includes(r.status)) {
          setScan(null)
          err(
            r.status === 'expired' ? '二维码已过期，请重新获取' : '授权已取消',
          )
          return
        }
        if (r.status === 'scanned')
          canvas.current.setAttribute('aria-label', '已扫码，请在手机上确认')
        timer = setTimeout(poll, r.interval * 1000)
      } catch (e) {
        if (!stopped) {
          setScan(null)
          err(e.message)
        }
      }
    }
    timer = setTimeout(poll, scan.interval * 1000)
    return () => {
      stopped = true
      clearTimeout(timer)
      void rpc('cancel', { id: scan.id }).catch(() => {})
    }
  }, [scan?.id])
  async function submit(e) {
    e.preventDefault()
    lock(true)
    err('')
    try {
      const p = {
        platform,
        name: name.trim(),
        bot,
        ...(voice
          ? remote
            ? { host: domain.trim().toLowerCase(), transport: 'relay' }
            : { host }
          : {}),
      }
      if (app && !manual) {
        await rpc('update', { ...p, id: app.id, version: app.version, enabled })
        saved(app.id)
      } else if (manual) {
        const value = secret.current.value.trim()
        secret.current.value = ''
        const put = await fetch('/secrets/app_input', {
          method: 'PUT',
          body: JSON.stringify({ value }),
        })
        if (!put.ok) throw Error('无法保存临时凭证')
        let result
        try {
          result = app
            ? await rpc('rotate', { id: app.id, version: app.version })
            : await rpc('associate', {
                ...p,
                external: external.current.value.trim(),
              })
        } finally {
          const del = await fetch('/secrets/app_input', { method: 'DELETE' })
          if (!del.ok) throw Error('未能清除临时凭证，请检查 Cindy 凭证库')
        }
        saved(result.id)
      } else setScan(await rpc('begin', p))
    } catch (e) {
      err(e.message)
    } finally {
      lock(false)
    }
  }
  return (
    <Modal title={app ? '应用设置' : '添加应用'} close={close} busy={busy}>
      {scan ? (
        <div className="center">
          <canvas ref={canvas} aria-label="扫码授权" />
          <h3>{voice ? '连接小伴' : '用' + label[platform] + '扫码'}</h3>
          {voice && <PairCode key={scan.id} scan={scan} />}
          <p>
            {voice
              ? '在小伴中长按小脸，选择扫码配对或输入配对码。三分钟内有效，仅可使用一次，请勿转发。'
              : '在手机上确认创建和关联。此二维码仅用于本次授权。'}
          </p>
          <Button onClick={() => setScan(null)}>取消扫码</Button>
        </div>
      ) : (
        <form onSubmit={submit}>
          {!app && (
            <div className="seg">
              {['wecom', 'feishu', 'voice'].map((key) => (
                <Button
                  key={key}
                  aria-pressed={platform === key}
                  onClick={() => {
                    setManual(false)
                    setPlatform(key)
                    err('')
                  }}
                >
                  {label[key]}
                </Button>
              ))}
            </div>
          )}
          {app && (
            <div className="line">
              <span className="mono">
                {label[platform]} · {app.external}
              </span>
              <Toggle.Root
                aria-label="连接应用"
                className="switch"
                checked={enabled}
                onCheckedChange={setEnabled}
              >
                <Toggle.Thumb />
              </Toggle.Root>
            </div>
          )}
          {app && !voice && (
            <Button onClick={() => setManual(!manual)}>
              {manual ? '返回应用设置' : '更换密钥'}
            </Button>
          )}
          {app && manual ? (
            <>
              <label>
                新密钥
                <input
                  required
                  type="password"
                  autoComplete="new-password"
                  ref={secret}
                />
              </label>
              <p>保存后将使用新密钥重新连接，原会话暂停投递。</p>
            </>
          ) : (
            <>
              <label>
                应用名称
                <input
                  placeholder="例如 运营助手"
                  required
                  maxLength={60}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label>
                关联伙伴
                <select
                  required={enabled}
                  value={bot}
                  onChange={(e) => setBot(e.target.value)}
                >
                  <option value="">选择本机伙伴</option>
                  {app && !bots.some((b) => b.id === app.bot) && (
                    <option value={app.bot}>原伙伴不可用</option>
                  )}
                  {bots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </label>
              {!bots.length && <p>请先在 Cindy 创建或启用伙伴，再刷新列表。</p>}
              {!app && voice && (
                <>
                  <label>
                    连接方式
                    <select
                      value={remote ? 'relay' : 'lan'}
                      onChange={(e) => {
                        setRemote(e.target.value === 'relay')
                        err('')
                      }}
                    >
                      <option value="lan">同一局域网</option>
                      <option value="relay">跨网中转</option>
                    </select>
                  </label>
                  {remote ? (
                    <>
                      <label>
                        中转域名
                        <input
                          value={domain}
                          onChange={(e) => setDomain(e.target.value)}
                          placeholder="例如 devices.example.com"
                          spellCheck="false"
                          autoCapitalize="none"
                          required
                        />
                      </label>
                      <p>
                        手机可使用移动网络。电脑需保持在线，提问和回复均加密传输。请先在中转服务登记这台网关的指纹。
                      </p>
                    </>
                  ) : (
                    <>
                      <label>
                        本机局域网地址
                        <select
                          value={host}
                          onChange={(e) => setHost(e.target.value)}
                        >
                          {hosts.map((ip) => (
                            <option key={ip}>{ip}</option>
                          ))}
                        </select>
                      </label>
                      <p>
                        手机和电脑需在同一局域网。获取二维码会在此地址开启加密连接，取消或超时自动关闭。配对后持续监听，断开应用可关闭。
                      </p>
                      {!hosts.length && <p>未发现可用的局域网地址。</p>}
                    </>
                  )}
                  <p>
                    配对后请选择独立话题并授权。附近的人都能唤醒手机，请使用权限受限的伙伴。
                  </p>
                </>
              )}
              {!app && !voice && (
                <>
                  <div className="seg">
                    {['扫码创建', '关联已有'].map((s, i) => (
                      <Button
                        key={s}
                        aria-pressed={manual === !!i}
                        onClick={() => setManual(!!i)}
                      >
                        {s}
                      </Button>
                    ))}
                  </div>
                  {manual && (
                    <>
                      <label>
                        {platform === 'wecom' ? 'Bot ID' : 'App ID'}
                        <input ref={external} required autoComplete="off" />
                      </label>
                      <label>
                        {platform === 'wecom' ? 'Secret' : 'App Secret'}
                        <input
                          type="password"
                          ref={secret}
                          autoComplete="new-password"
                          required
                        />
                      </label>
                    </>
                  )}
                  <p>
                    {platform === 'wecom'
                      ? '使用企微智能机器人长连接模式。连接同一机器人可能使其他客户端下线。'
                      : '使用飞书自建应用，需启用机器人、长连接、消息接收事件、发消息和群列表权限。'}{' '}
                    新会话默认暂停。
                  </p>
                </>
              )}
            </>
          )}
          {app && (!enabled || bot !== app.bot) && (
            <p className="warn">
              断开或更换伙伴会暂停全部会话，使未完成的回复失效。更换伙伴还将解除原话题绑定。
            </p>
          )}
          <ErrorLine text={error} />
          <footer>
            <Button onClick={close} disabled={busy}>
              取消
            </Button>
            <button
              className="primary"
              disabled={
                busy ||
                !bot ||
                !name.trim() ||
                (voice && !app && !(remote ? domain.trim() : host))
              }
            >
              {busy
                ? '处理中…'
                : app
                  ? manual
                    ? '保存新密钥'
                    : '保存应用'
                  : manual
                    ? '关联应用'
                    : '获取二维码'}
            </button>
          </footer>
        </form>
      )}
    </Modal>
  )
}
function PermissionSwitch({ name, checked, change }) {
  return (
    <div className="line grant-row">
      <strong>{name}</strong>
      <Toggle.Root
        aria-label={name}
        className="switch"
        checked={checked}
        onCheckedChange={change}
      >
        <Toggle.Thumb />
      </Toggle.Root>
    </div>
  )
}
const reasons = {
  granted: '授权',
  revoked: '撤销',
  paused: '暂停',
  expired: '到期暂停',
  invalid: '权限核验未通过',
}
function GrantHistory({ items }) {
  if (!items?.length) return null
  return (
    <details>
      <summary>授权记录 · 最近 {items.length} 条</summary>
      {items.map((item) => (
        <div className="grant-log" key={item.version}>
          <strong>
            {reasons[item.reason]} · 第 {item.version} 版
          </strong>
          <small>
            {new Date(item.time).toLocaleString('zh-CN')} · 话题{' '}
            {item.topic || '未绑定'}
          </small>
          {item.access !== 'off' && (
            <>
              <small>
                {profiles[item.profile]?.label} ·{' '}
                {item.access === 'members'
                  ? '指定 ' + item.count + ' 人'
                  : '全部成员'}{' '}
                ·{' '}
                {item.expiresAt
                  ? new Date(item.expiresAt).toLocaleString('zh-CN') + ' 到期'
                  : '长期有效'}
              </small>
              {item.members?.length > 0 && (
                <small>成员 ID · {item.members.join('、')}</small>
              )}
              <small>
                {[
                  '文字',
                  item.images && '图片',
                  item.files && '文件',
                  ...(item.actions || []).map((x) => actions[x]),
                ]
                  .filter(Boolean)
                  .join('、')}
              </small>
            </>
          )}
        </div>
      ))}
    </details>
  )
}
function Config({ app, chat: c, close, saved }) {
  const [list, setList] = useState([]),
    [busy, lock] = useState(false),
    [error, err] = useState('')
  const [images, setImages] = useState(!!c.images)
  const [files, setFiles] = useState(!!c.files)
  const [profile, chooseProfile] = useState(c.grant?.profile || '')
  const [custom, chooseActions] = useState(c.grant?.actions || [])
  const [duration, chooseDuration] = useState(c.grant?.expiresAt ? 'keep' : '0')
  const submitting = useRef(false)
  const readId = useRef(0)
  const [access, allow] = useState(c.access),
    [folder, dir] = useState(c.folder),
    [members, setMembers] = useState(c.members.join('\n')),
    [topic, pick] = useState(c.topic),
    [alias, rename] = useState(c.alias)
  const [runtime, setRuntime] = useState(),
    [mode, setMode] = useState(c.mode || ''),
    [copied, copy] = useState(false)
  const active = access !== 'off'
  const memberIds = [...new Set(members.split(/[\s,，]+/).filter(Boolean))]
  const availableSenders = c.senders?.filter((id) => !memberIds.includes(id))
  const selected =
    profile === 'custom' ? custom : preset(profile, folder.trim())
  const effectiveMode = active ? profiles[profile]?.mode || mode : mode
  function grant() {
    return {
      profile,
      actions: selected,
      expiresAt:
        duration === 'keep'
          ? c.grant.expiresAt
          : duration === '0'
            ? 0
            : Date.now() + Number(duration) * 86400000,
    }
  }
  const problem = !active
    ? ''
    : !topic
      ? '请选择专属话题'
      : !runtime
        ? '请先核验话题权限'
        : !profile
          ? '请选择授权方案'
          : effectiveMode !== runtime.mode
            ? '方案与话题权限不符，请选择匹配的方案'
            : validateGrant(
                grant(),
                effectiveMode,
                folder.trim(),
                images,
                files,
              )
  const instruction =
    '请在当前伙伴私聊中调用 ensure_dm_thread，使用 ' +
    JSON.stringify({
      summary: '伙伴网关专属话题 ' + c.id.slice(0, 8),
      idempotency_key: 'gateway-' + c.id,
    }) +
    '，只返回 thread_session_id。'
  const target = {
    id: c.id,
    version: c.version,
    bot: app.bot,
    app: app.id,
    topic: c.topic,
  }
  async function load() {
    const id = ++readId.current
    lock(true)
    err('')
    setRuntime(undefined)
    try {
      const rows = await rpc('topics', { bot: app.bot })
      if (id !== readId.current) return
      setList(rows)
      if (topic && rows.some((r) => r.id === topic)) {
        const r = await rpc('runtime', { ...target, topic })
        if (id !== readId.current) return
        setRuntime(r)
      }
    } catch (e) {
      if (id === readId.current) err(e.message)
    } finally {
      if (id === readId.current) lock(false)
    }
  }
  useEffect(() => {
    setRuntime(undefined)
    void load()
  }, [topic])
  async function submit(e) {
    e.preventDefault()
    if (submitting.current || busy || problem || e.nativeEvent.isComposing)
      return
    submitting.current = true
    lock(true)
    err('')
    try {
      await rpc('config', {
        ...target,
        mode: effectiveMode,
        grant: active ? grant() : undefined,
        files: active && files,
        access,
        images,
        folder,
        alias,
        topic,
        members: memberIds,
      })
      saved()
    } catch (e) {
      err(e.message)
    } finally {
      submitting.current = false
      lock(false)
    }
  }
  return (
    <Modal title="会话设置" close={close} busy={busy}>
      <form
        className="grant-form"
        onSubmit={submit}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && e.nativeEvent.isComposing) e.preventDefault()
        }}
      >
        <label>
          会话备注
          <input
            value={alias}
            onChange={(e) => rename(e.target.value)}
            placeholder={title(c)}
            maxLength={100}
          />
        </label>
        <div className="line">
          <strong>伙伴专属话题</strong>
          <Button className="plain" onClick={load} disabled={busy}>
            <RefreshCw />
            刷新话题
          </Button>
        </div>
        <select
          aria-label="伙伴专属话题"
          value={topic}
          onChange={(e) => {
            setMode('')
            setRuntime(undefined)
            chooseProfile('')
            setImages(false)
            setFiles(false)
            pick(e.target.value)
          }}
        >
          <option value="">暂不绑定</option>
          {c.topic && !list.some((t) => t.id === c.topic) && (
            <option value={c.topic} disabled>
              原话题待核验
            </option>
          )}
          {list.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title || '独立话题'} · {t.id.slice(0, 8)}
            </option>
          ))}
        </select>
        <details open={!topic && !list.length}>
          <summary>如何创建专属话题</summary>
          <p>
            将以下指令发给绑定伙伴的主私聊，创建后刷新并选择新话题。请勿选用存有私人内容的话题。
          </p>
          <textarea
            readOnly
            value={instruction}
            rows={3}
            onFocus={(e) => e.target.select()}
          />
          <Button
            className="plain"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(instruction)
                copy(true)
              } catch {
                err('请选中指令并手动复制')
              }
            }}
          >
            {copied ? <Check /> : <Copy />}
            {copied ? '已复制' : '复制指令'}
          </Button>
        </details>
        <label>
          允许发起任务的人
          <select value={access} onChange={(e) => allow(e.target.value)}>
            <option value="off">暂停投递，仅记录</option>
            {app.platform !== 'voice' && (
              <option value="members">指定成员</option>
            )}
            <option value="all">
              {app.platform === 'voice'
                ? '能唤醒此设备的所有人'
                : c.kind === 'dm'
                  ? '此私聊联系人'
                  : '群内全部成员'}
            </option>
          </select>
        </label>
        {access === 'members' && (
          <label>
            成员 ID
            <textarea
              required
              placeholder="从会话记录复制发送人 ID，每行一位"
              value={members}
              onChange={(e) => setMembers(e.target.value)}
            />
          </label>
        )}
        {access === 'members' && !!availableSenders?.length && (
          <select
            aria-label="添加最近发言人"
            value=""
            onChange={(e) =>
              setMembers([...memberIds, e.target.value].join('\n'))
            }
          >
            <option value="" disabled>
              从最近发言人添加
            </option>
            {availableSenders.map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
        )}
        {active && (
          <>
            <label>
              授权方案
              <select
                aria-label="授权方案"
                value={profile}
                onChange={(e) => {
                  const v = e.target.value
                  chooseProfile(v)
                  if (v === 'custom') setMode(runtime?.mode || '')
                  if (v === 'answer') {
                    setImages(false)
                    setFiles(false)
                  }
                }}
              >
                <option value="">选择方案</option>
                {Object.entries(profiles).map(([key, v]) => (
                  <option
                    key={key}
                    value={key}
                    disabled={!!runtime && !!v.mode && v.mode !== runtime.mode}
                  >
                    {v.label}
                    {v.mode && v.mode !== runtime?.mode
                      ? ' · 需' + modes[v.mode]
                      : ''}
                  </option>
                ))}
              </select>
            </label>
            <label>
              有效期
              <select
                value={duration}
                onChange={(e) => chooseDuration(e.target.value)}
              >
                {!!c.grant?.expiresAt && (
                  <option value="keep">
                    保留至 {new Date(c.grant.expiresAt).toLocaleString('zh-CN')}
                  </option>
                )}
                <option value="0">长期有效，直到撤销</option>
                {[1, 7, 30].map((d) => (
                  <option key={d} value={d}>
                    从保存起 {d} 天
                  </option>
                ))}
              </select>
            </label>
            {runtime && (
              <p className={runtime.mode === 'bypassPermissions' ? 'warn' : ''}>
                话题执行权限 · {modes[runtime.mode]}。
                {runtime.mode === 'bypassPermissions'
                  ? '伙伴可能直接执行外部请求，请只授权可信成员。'
                  : '网关不会更改伙伴权限。'}
              </p>
            )}
            {profile && (
              <section className="runtime">
                <strong>交给伙伴的工作</strong>
                {profile === 'custom' ? (
                  Object.entries(actions).map(([key, name]) => (
                    <PermissionSwitch
                      key={key}
                      name={name}
                      checked={custom.includes(key)}
                      change={(on) =>
                        chooseActions((old) =>
                          on ? [...old, key] : old.filter((x) => x !== key),
                        )
                      }
                    />
                  ))
                ) : (
                  <p>
                    {['问答', ...selected.map((x) => actions[x])].join('、')}
                  </p>
                )}
                <p>
                  工作范围随消息交给伙伴。工具和子任务仍由 Cindy
                  审批，网关不能限制伙伴在其他工具中的操作。
                </p>
              </section>
            )}
            {app.platform !== 'voice' && profile && profile !== 'answer' && (
              <>
                <strong>发回原聊天 · 每次限一条</strong>
                <PermissionSwitch
                  name="允许伙伴回传图片"
                  checked={images}
                  change={setImages}
                />
                <PermissionSwitch
                  name="允许伙伴回传文件"
                  checked={files}
                  change={setFiles}
                />
                {images && (
                  <p>可回传一张 Cindy 交接的 PNG 或 JPG，最多 2 MiB。</p>
                )}
                {files && (
                  <p>
                    仅从话题工作目录中本次指定的位置读取一份 PDF、DOCX、XLSX 或
                    PPTX，最多 2
                    MiB。请只授权可信成员，网关无法核实文件内容来源。
                  </p>
                )}
              </>
            )}
          </>
        )}
        <label>
          项目文件夹
          <input
            value={folder}
            onChange={(e) => dir(e.target.value)}
            placeholder="本机绝对路径，可留空"
          />
        </label>
        <p>
          目录随任务交给伙伴，不会改变话题工作区或限制文件访问。话题仍可使用伙伴已有的工具和记忆。
        </p>
        {topic && (!active || profile === 'custom') && (
          <section className="runtime">
            {!active && (
              <strong>
                话题执行权限 · {runtime ? modes[runtime.mode] : '待核验'}
              </strong>
            )}
            <label>
              本会话允许的执行权限
              <select
                aria-label="执行权限"
                value={mode}
                onChange={(e) => setMode(e.target.value)}
              >
                <option value="">请选择</option>
                {Object.entries(modes).map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <p>
              {app.platform === 'voice' && '语音唤醒无法核对说话人身份。'}
              网关只核对权限，不修改伙伴设置。伙伴或话题的权限变化后，须重新核对才能继续投递。
            </p>
            {!active && runtime?.mode === 'bypassPermissions' && (
              <p className="warn">
                完全信任的伙伴可能直接执行外部请求。请仅向受信任成员开放。
              </p>
            )}
          </section>
        )}
        <GrantHistory items={c.audit} />
        {active && profile && !problem && (
          <p role="status">
            保存后，
            {access === 'members'
              ? '指定的 ' + memberIds.length + ' 人'
              : c.kind === 'group'
                ? '群内所有成员（含后续加入者）'
                : app.platform === 'voice'
                  ? '能唤醒此设备的所有人'
                  : '此私聊联系人'}
            可持续向{app.name}关联的伙伴发起请求。暂停后尚未使用的回执立即失效。
          </p>
        )}
        {active && problem && <p role="status">{problem}</p>}
        {c.access !== 'off' && <p>保存将撤销本会话尚未使用的回复回执。</p>}
        <ErrorLine text={error} />
        <footer>
          <Button onClick={close}>取消</Button>
          <button
            className="primary"
            disabled={
              busy || !!problem || (access === 'members' && !memberIds.length)
            }
          >
            保存会话
          </button>
        </footer>
      </form>
    </Modal>
  )
}
function TestReply({ app, chat, message, saved }) {
  const [target, select] = useState(null)
  const [busy, lock] = useState(false)
  const [error, err] = useState('')
  const sending = useRef(false)
  function close() {
    select(null)
    err('')
  }
  async function submit() {
    if (sending.current) return
    sending.current = true
    lock(true)
    try {
      await rpc('testReply', target)
      close()
      saved()
    } catch (e) {
      err(e.message)
    } finally {
      sending.current = false
      lock(false)
    }
  }
  return (
    <>
      <Button
        className="test-reply"
        onClick={() =>
          select({
            id: chat.id,
            version: chat.version,
            bot: app.bot,
            topic: chat.topic,
            mode: chat.mode,
            time: message.time,
            sender: message.sender,
          })
        }
      >
        测试私聊回传
      </Button>
      {target && (
        <Modal title="测试私聊回传" close={close} busy={busy}>
          <div className="test-confirm">
            <strong>
              {app.name} · {title(chat)}
            </strong>
            <small>私聊对象 {target.sender}</small>
            <p>
              请伙伴通过当前机器人发送一条固定回复。历史消息不会交给伙伴，自动投递保持暂停。
            </p>
            <ErrorLine text={error} />
            <footer>
              <Button disabled={busy} onClick={close}>
                取消
              </Button>
              <Button
                className="primary"
                disabled={busy || !!error}
                onClick={submit}
              >
                {busy ? '正在核对…' : '仅发一次「联调成功」'}
              </Button>
            </footer>
          </div>
        </Modal>
      )}
    </>
  )
}
function App() {
  const [apps, setApps] = useState([]),
    [chats, setChats] = useState([]),
    [messages, setMessages] = useState([]),
    [bots, setBots] = useState([])
  const [appId, select] = useState(''),
    [chatId, show] = useState(''),
    [modal, dialog] = useState(''),
    [error, err] = useState(''),
    [q, search] = useState('')
  const [before, page] = useState(0),
    [more, setMore] = useState(false),
    [loaded, setLoaded] = useState(false),
    [filter, setFilter] = useState('')
  const counter = useRef(0),
    history = useRef(null)
  const a = apps.find((x) => x.id === appId),
    c = chats.find((x) => x.id === chatId)
  function choose(id) {
    select(id)
    show('')
    setMessages([])
    setChats([])
    page(0)
    search('')
    setFilter('')
  }
  async function load() {
    const nonce = ++counter.current
    try {
      const data = await rpc('view', { app: appId, chat: chatId, before })
      if (nonce !== counter.current) return
      setApps(data.apps)
      setChats(data.chats)
      setMessages(data.messages)
      setMore(data.more)
      if (!appId && data.apps.length) choose(data.apps[0].id)
      setLoaded(true)
    } catch (e) {
      err(e.message)
    }
  }
  async function init() {
    err('')
    try {
      const r = await fetch('/wake')
      if (!r.ok) throw Error('请确认插件已启用')
      await load()
      setBots(await rpc('bots'))
    } catch (e) {
      err(e.message)
    }
  }
  useEffect(() => {
    void init()
  }, [])
  useEffect(() => {
    let timer
    refresh = (error) => {
      if (error) err(error)
      clearTimeout(timer)
      timer = setTimeout(load, 120)
    }
    if (loaded) void load()
    return () => {
      clearTimeout(timer)
      refresh = () => {}
    }
  }, [appId, chatId, before, loaded])
  useEffect(() => {
    if (history.current && !before)
      history.current.scrollTop = history.current.scrollHeight
  }, [messages, before])
  function saved(id) {
    dialog('')
    err('')
    if (id && id !== appId) choose(id)
    else void load()
  }
  const matches = chats.filter(
    (x) =>
      (!filter || x.kind === filter) &&
      (title(x) + ' ' + x.chat).toLowerCase().includes(q.toLowerCase()),
  )
  return (
    <main>
      <header className="top">
        <h1>
          <MessagesSquare />
          伙伴网关
        </h1>
        <div className="actions">
          <Button className="icon" aria-label="刷新" onClick={init}>
            <RefreshCw />
          </Button>
          {!!apps.length && (
            <Button className="primary" onClick={() => dialog('add')}>
              <Plus />
              添加应用
            </Button>
          )}
        </div>
      </header>
      <ErrorLine text={error} />
      {!loaded ? (
        <div className="center">正在读取连接…</div>
      ) : !a ? (
        <section className="center welcome">
          <div className="mark">
            <Link2 />
          </div>
          <h2>连接第一个应用</h2>
          <p>
            为飞书、企业微信或小伴选择一位伙伴。
            <br />
            每个群聊、私聊和语音设备都可以绑定独立话题。
          </p>
          <Button className="primary" onClick={() => dialog('add')}>
            添加应用
            <ArrowRight />
          </Button>
        </section>
      ) : (
        <div className={'layout ' + (c ? 'detail' : '')}>
          <aside>
            <div className="account">
              <div className="line">
                <select
                  aria-label="切换应用"
                  value={a.id}
                  onChange={(e) => choose(e.target.value)}
                >
                  {apps.map((x) => (
                    <option value={x.id} key={x.id}>
                      {x.name}
                    </option>
                  ))}
                </select>
                <Button
                  aria-label="应用设置"
                  className="icon"
                  onClick={() => dialog('edit')}
                >
                  <Settings2 />
                </Button>
              </div>
              <div className="meta">
                <span className={a.status === 'online' ? 'dot up' : 'dot'} />
                {label[a.status]} · {label[a.platform]} ·{' '}
                {bots.find((b) => b.id === a.bot)?.name || '伙伴待核验'}
              </div>
              {['failed', 'offline', 'replaced'].includes(a.status) &&
                a.enabled && (
                  <Button
                    onClick={() =>
                      rpc('update', a).catch((e) => err(e.message))
                    }
                  >
                    重新连接
                  </Button>
                )}
            </div>
            <div className="tools">
              <div className="search">
                <Search />
                <input
                  placeholder="搜索会话"
                  aria-label="搜索会话"
                  value={q}
                  onChange={(e) => search(e.target.value)}
                />
              </div>
              <div className="line">
                <div className="tabs">
                  {['', 'group', 'dm'].map((key, i) => (
                    <Button
                      key={key}
                      aria-pressed={filter === key}
                      onClick={() => setFilter(key)}
                    >
                      {['全部', '群聊', '私聊'][i]}
                    </Button>
                  ))}
                </div>
                {a.platform === 'feishu' && (
                  <Button
                    className="icon"
                    aria-label="同步飞书群"
                    disabled={a.sync === 'loading' || !a.enabled}
                    onClick={() =>
                      rpc('sync', { id: a.id }).catch((e) => err(e.message))
                    }
                  >
                    <RefreshCw />
                  </Button>
                )}
              </div>
              {a.sync === 'failed' && (
                <ErrorLine text="未能同步群列表，请检查应用的群读取权限。" />
              )}
            </div>
            <nav>
              {matches.map((x) => (
                <Button
                  key={x.id}
                  className="chat"
                  aria-pressed={chatId === x.id}
                  onClick={() => {
                    setMessages([])
                    show(x.id)
                    page(0)
                  }}
                >
                  <span className="avatar">{icon(x)}</span>
                  <span className="summary">
                    <strong>{title(x)}</strong>
                    <small>{x.last || '还没有消息'}</small>
                  </span>
                  <span className="tag">
                    {x.left ? '已退出' : label[x.access]}
                  </span>
                </Button>
              ))}
              {!matches.length && (
                <p className="empty">
                  {chats.length ? '没有匹配的会话' : '尚未收到会话'}
                </p>
              )}
            </nav>
            <p className="note">
              {a.platform === 'voice'
                ? '设备仅回传语音朗读所需的文字。同一局域网内可用。'
                : a.platform === 'wecom'
                  ? '企微仅显示已收到消息的群聊和私聊。'
                  : '飞书同步已加入的群聊，私聊在收到消息后显示。'}
            </p>
          </aside>
          {c ? (
            <article>
              <header>
                <Button
                  className="icon back"
                  aria-label="会话列表"
                  onClick={() => {
                    show('')
                    page(0)
                  }}
                >
                  <ArrowLeft />
                </Button>
                <div className="summary">
                  <h2>{title(c)}</h2>
                  <small>
                    {c.kind === 'group' ? '群聊' : '私聊'} · {c.chat}
                  </small>
                </div>
                {(c.access !== 'off' || c.testing) && (
                  <Button
                    onClick={async () => {
                      try {
                        await rpc('suspend', { id: c.id })
                        await load()
                      } catch (e) {
                        err(e.message)
                      }
                    }}
                  >
                    {c.testing ? '撤销测试' : c.grant ? '撤销授权' : '暂停'}
                  </Button>
                )}
                <Button onClick={() => dialog('chat')}>
                  <Settings2 />
                  会话设置
                </Button>
              </header>
              <div className="facts">
                <span>
                  <ShieldCheck />
                  {label[c.access]}
                  {c.access !== 'off' &&
                    c.grant &&
                    ' · ' + profiles[c.grant.profile].label}
                </span>
                <span>
                  <MessageSquareText />
                  {c.topic ? '话题 ' + c.topic.slice(0, 8) : '未绑定话题'}
                </span>
                <span title={c.folder}>
                  <Folder />
                  {c.folder || '未指定目录'}
                </span>
              </div>
              {c.access === 'off' && (
                <button className="tip" onClick={() => dialog('chat')}>
                  已暂停投递，设置专属话题和成员权限后开启
                  <ChevronRight />
                </button>
              )}
              <div className="history" ref={history}>
                {more && (
                  <Button
                    className="plain pager"
                    onClick={() => page(before + 12)}
                  >
                    查看更早消息
                  </Button>
                )}
                {!messages.length && (
                  <p className="empty">
                    这里会保存接入后的文字消息和伙伴回复。
                  </p>
                )}
                {messages.map((m, i) => (
                  <div
                    key={m.time + '-' + i}
                    className={'message ' + (m.sender ? '' : 'out')}
                  >
                    <small>
                      {m.sender || '伙伴'} ·{' '}
                      {new Date(m.time).toLocaleString('zh-CN', {
                        month: 'numeric',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}{' '}
                      · {label[m.status]}
                      {m.grantVersion && ' · 授权第 ' + m.grantVersion + ' 版'}
                    </small>
                    <div>{m.text}</div>
                    {!before &&
                      i === messages.length - 1 &&
                      m.status === 'paused' &&
                      a.status === 'online' &&
                      c.kind === 'dm' &&
                      c.access === 'off' &&
                      !c.left &&
                      a.platform !== 'voice' &&
                      !c.testing &&
                      c.topic &&
                      modes[c.mode] && (
                        <TestReply
                          key={c.id}
                          app={a}
                          chat={c}
                          message={m}
                          saved={saved}
                        />
                      )}
                  </div>
                ))}
                {before > 0 && (
                  <Button
                    className="plain pager"
                    onClick={() => page(before - 12)}
                  >
                    查看较新消息
                  </Button>
                )}
              </div>
            </article>
          ) : (
            <section className="center">
              <Inbox />
              <h3>{chats.length ? '选择会话' : '等待第一条消息'}</h3>
              <p>
                {chats.length
                  ? '查看消息记录，设置专属话题和成员权限。'
                  : '连接后，给机器人发一条私聊，或在群里 @ 它。'}
              </p>
            </section>
          )}
        </div>
      )}
      {(modal === 'add' || modal === 'edit') && (
        <Account
          app={modal === 'edit' ? a : null}
          bots={bots}
          saved={saved}
          close={() => dialog('')}
        />
      )}
      {modal === 'chat' && c && (
        <Config
          key={c.id + '-' + c.version + '-' + a.bot}
          app={a}
          chat={c}
          saved={saved}
          close={() => dialog('')}
        />
      )}
    </main>
  )
}
createRoot(document.getElementById('root')).render(<App />)
