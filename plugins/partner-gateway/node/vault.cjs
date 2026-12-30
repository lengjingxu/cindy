const {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} = require('node:crypto')
const {
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
} = require('node:fs')
const { join } = require('node:path')
const { homedir } = require('node:os')
function storage(seed, base = join(homedir(), '.cindy-partner-gateway')) {
  if (!/^[0-9a-f]{64}$/.test(seed)) throw Error('KEY')
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(seed, 'hex'),
      'partner-gateway',
      'state:v1',
      32,
    ),
  )
  const dir = join(base, createHash('sha256').update(key).digest('hex'))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'state.v1')
  return {
    read() {
      if (!existsSync(file)) return { apps: [], chats: [], bound: {}, seen: [] }
      const b = readFileSync(file)
      const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12))
      d.setAuthTag(b.subarray(12, 28))
      return JSON.parse(
        Buffer.concat([d.update(b.subarray(28)), d.final()]).toString(),
      )
    },
    save(state) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const data = Buffer.concat([
        cipher.update(JSON.stringify(state), 'utf8'),
        cipher.final(),
      ])
      const temp = file + '.' + randomBytes(12).toString('hex')
      writeFileSync(temp, Buffer.concat([iv, cipher.getAuthTag(), data]), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      })
      renameSync(temp, file)
    },
  }
}
module.exports = { storage }
