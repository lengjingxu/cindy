import test from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'
import { Router } from '../node/router.cjs'
import { Transfers } from '../node/images.cjs'
const bundle = await build({
  entryPoints: ['main.js'],
  write: false,
  bundle: true,
  format: 'iife',
})
test('sandbox and worker route two chats, reject forged or repeated receipts, and never read private history', async () => {
  const data = { apps: [], chats: [], bound: {}, seen: [] }
  const sends = [],
    reported = [],
    delivered = [],
    calls = []
  const reads = [],
    transfers = new Transfers()
  let onHost
  const r = new Router(
    { read: () => data, save() {} },
    {
      connect: (_, events) => ({
        start: async () => events.status('online'),
        close() {},
        file: async (chat, doc, valid) => {
          assert.ok(valid())
          delivered.push({ chat, format: doc.format, bytes: doc.bytes.length })
        },
        reply: async (chat, text) => delivered.push({ chat, text }),
      }),
    },
    () => {},
  )
  const id = r.associate(
    { bot: 'a', name: 'demo', platform: 'wecom', external: 'bot' },
    'example only',
  ).id
  for (const num of ['1', '2']) {
    const c = r.discover(r.app(id), 'group', 'room' + num)
    r.config({
      id: c.id,
      version: 1,
      bot: 'a',
      topic: 'topic' + num,
      access: 'all',
      mode: 'ask',
      grant: {
        profile: 'custom',
        actions: ['create', 'delegate'],
        expiresAt: 0,
      },
      files: num === '2',
      members: [],
      alias: '',
      folder: '',
    })
    r.receive(r.app(id), {
      kind: 'group',
      chat: 'room' + num,
      mid: num,
      text: 'test' + num,
      sender: 'p',
    })
  }
  const cindy = {
    onHostMessage: (fn) => {
      onHost = fn
    },
    send: async (m) => reported.push(m),
    fs: async (req) => {
      reads.push(req)
      const bytes = Buffer.from('%PDF-1.7\n' + 'x'.repeat(55000) + '\n%%EOF')
      return {
        ...req,
        ok: true,
        content: bytes.toString('base64'),
        bytes: bytes.length,
      }
    },
    node: {
      request: async ({ method, params }) => {
        if (method === 'open') return { ok: true, result: { ready: true } }
        if (method === 'file-part')
          return { ok: true, result: transfers.part(params, 'file') }
        if (method === 'file-reply')
          return {
            ok: true,
            result: await r.reply(params, transfers.take(params, 'file')),
          }
        return { ok: true, result: await r[method](params) }
      },
    },
    host: {
      call: async (_, method, args) => {
        calls.push(method)
        const rows = ['1', '2'].map((n) => ({
          id: 'topic' + n,
          status: 'active',
          companion: { id: 'a', role: 'thread' },
        }))
        let d
        if (method === 'list_teammates')
          d = args.teammate_id
            ? {
                relationships: [
                  { sessionId: 'root', role: 'canonical', archivedAt: null },
                  ...rows.map(({ id }) => ({
                    sessionId: id,
                    role: 'thread',
                    archivedAt: null,
                  })),
                ],
              }
            : { teammates: [{ id: 'a', status: 'active' }] }
        if (method === 'get_session_runtime')
          d = { session_id: args.session_id, permission_mode: 'ask' }
        if (method === 'list_sessions') d = { sessions: rows }
        if (method === 'send_to_session') {
          sends.push(args)
          d = { target_session_id: args.target_session_id, wake_kind: 'queued' }
        }
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, ...d }) }],
        }
      },
    },
  }
  runInNewContext(bundle.outputFiles[0].text, {
    cindy,
    atob,
    btoa,
    BroadcastChannel: class {
      postMessage() {}
    },
    fetch: async () => Response.json([{ key: 'vault_key', saved: true }]),
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(
    sends.map((x) => x.target_session_id),
    ['topic1', 'topic2'],
  )
  assert(!sends[0].message.includes('test2'))
  const receipt = data.chats[0].messages[0].receipt
  const reply = (ctx) =>
    onHost({
      type: 'tool-call',
      tool: 'reply',
      callId: 'one',
      args: { receipt, session_context: ctx, text: 'result' },
    })
  await reply({ session_id: 'topic2' })
  await reply({ session_id: 'topic1', device_id: 'remote' })
  await reply({ session_id: 'topic1' })
  await reply({ session_id: 'topic1' })
  assert.deepEqual(
    reported.map((x) => x.ok),
    [false, false, true, false],
  )
  assert.deepEqual(delivered, [{ chat: 'room1', text: 'result' }])
  assert.match(sends[0].message, /子任务/)
  assert.doesNotMatch(sends[0].message, /gateway-out/)
  const m = data.chats[1].messages[0]
  assert.ok(sends[1].message.includes(m.output))
  const fileCall = (record, session, format) =>
    onHost({
      type: 'tool-call',
      tool: 'reply_file',
      callId: 'bound',
      args: {
        receipt: record.receipt,
        session_context: { session_id: session },
        format,
      },
    })
  await fileCall(m, 'topic1', 'pdf')
  await fileCall(m, 'topic2', '../secret')
  await fileCall(m, 'topic2', 'pdf')
  await fileCall(m, 'topic2', 'pdf')
  assert.deepEqual(
    reported.slice(-4).map((x) => x.ok),
    [false, false, true, false],
  )
  assert.equal(reads.length, 1)
  assert.deepEqual(
    { ...reads[0] },
    {
      op: 'read',
      root: 'workdir',
      callId: 'bound',
      encoding: 'base64',
      path: m.output + '.pdf',
    },
  )
  assert.deepEqual(delivered[1], { chat: 'room2', format: 'pdf', bytes: 55015 })
  assert(!calls.includes('get_chat_history'))
  assert(!calls.includes('set_session_runtime'))
})
test('bundled worker starts on a clean HOME and rejects absent host credentials', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const manifest = JSON.parse(readFileSync('dist/ghost.json'))
  const input =
    [
      { method: 'open' },
      { method: 'open', cindy: { secrets: { vault_key: 'a'.repeat(64) } } },
      { method: 'view', params: {} },
    ]
      .map((p, i) => JSON.stringify({ jsonrpc: '2.0', id: i, ...p }))
      .join('\n') + '\n'
  const result = spawnSync(process.execPath, ['dist/' + manifest.node.entry], {
    input,
    env: { HOME: root, USERPROFILE: root },
    encoding: 'utf8',
    timeout: 10000,
  })
  assert.equal(result.status, 0)
  const replies = result.stdout
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
  assert(replies.find((x) => x.id === 0).result.refused)
  assert.equal(replies.find((x) => x.id === 1).result.ready, true)
  assert.deepEqual(replies.find((x) => x.id === 2).result.apps, [])
  assert(!result.stdout.includes('a'.repeat(64)))
})

test('only a private local chat can render an invitation and its text result contains no pairing material', async () => {
  const fixture = await build({
    entryPoints: ['main.js'],
    define: { 'process.env.XIAOBAN_RELAY_HOST': '"devices.example.com"' },
    write: false,
    bundle: true,
    format: 'iife',
  })
  let onHost,
    reply,
    count = 0
  const marker = 'TEST-C0DE-0000-0000-0000'
  const cindy = {
    onHostMessage: (fn) => {
      onHost = fn
    },
    send: async (msg) => {
      reply = msg
    },
    host: {
      call: async (_, method) => {
        assert.equal(method, 'list_teammates')
        return {
          content: [
            {
              text: JSON.stringify({
                ok: true,
                teammates: [{ id: 'bot', name: '伙伴', status: 'active' }],
              }),
            },
          ],
        }
      },
    },
    node: {
      request: async ({ method, params }) => {
        if (method === 'open') return { ok: true, result: { ready: true } }
        if (method === 'candidate') return { ok: true, result: {} }
        assert.equal(method, 'device-invite')
        assert.equal(params.host, 'devices.example.com')
        assert.equal(params.session, 's')
        count++
        return {
          ok: true,
          result: {
            manualCode: marker,
            modules: '00',
            expires: Date.now() + 180000,
          },
        }
      },
    },
  }
  runInNewContext(fixture.outputFiles[0].text, {
    cindy,
    BroadcastChannel: class {
      postMessage() {}
    },
    fetch: async () => Response.json([{ key: 'vault_key', saved: true }]),
  })
  await new Promise((resolve) => setImmediate(resolve))
  const call = async (patch = {}, bot = 'bot') => {
    await onHost({
      type: 'tool-call',
      callId: 'pair',
      tool: 'pair_xiaoban',
      args: {
        bot,
        name: '手机',
        session_context: {
          session_id: 's',
          task_kind: 'chat',
          workdir_is_local: true,
          workdir_is_read_only: false,
          ...patch,
        },
      },
    })
    return reply
  }
  for (const patch of [
    { task_kind: 'im' },
    { task_kind: 'companion' },
    { task_kind: 'scheduler' },
    { workdir_is_read_only: true },
    { workdir_is_local: false },
    { device_id: 'remote' },
    { session_id: '' },
    { hidden: true },
    { archived: true },
  ]) {
    assert.equal((await call(patch)).ok, false)
  }
  assert.equal((await call({}, 'unavailable')).ok, false)
  assert.equal(count, 0)
  const result = (await call()).result
  assert.equal(count, 1)
  assert.equal(result._meta.pair.manualCode, marker)
  assert.ok(!JSON.stringify(result.content).includes(marker))
})
