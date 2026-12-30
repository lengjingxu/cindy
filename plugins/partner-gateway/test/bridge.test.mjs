import test from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'
import { Router } from '../node/router.cjs'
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
  let onHost
  const r = new Router(
    { read: () => data, save() {} },
    {
      connect: (_, events) => ({
        start: async () => events.status('online'),
        close() {},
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
    node: {
      request: async ({ method, params }) => ({
        ok: true,
        result: method === 'open' ? { ready: true } : await r[method](params),
      }),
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
  assert(!calls.includes('get_chat_history'))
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
