const { randomUUID } = require('node:crypto')
const { requireValue } = require('./router.cjs')
class Transfers {
  pending = new Map()
  part({ receipt, session, index, transfer, bytes }) {
    if (index === 0) {
      requireValue(this.pending.size < 8, '正在处理其他图片，请稍后再试')
      transfer = randomUUID()
      const timer = setTimeout(() => this.pending.delete(transfer), 90000)
      timer.unref()
      this.pending.set(transfer, {
        receipt,
        session,
        chunks: [],
        timer,
        total: 0,
      })
    }
    const entry = this.entry(transfer, receipt, session)
    requireValue(
      index === entry.chunks.length &&
        typeof bytes === 'string' &&
        bytes.length <= 131072,
      '图片分块顺序异常',
    )
    const buf = Buffer.from(bytes, 'base64')
    requireValue(
      buf.length && entry.total + buf.length <= 2097152,
      '图片不能超过 2 MB',
    )
    entry.chunks.push(buf)
    entry.total += buf.length
    return { transfer }
  }
  entry(id, receipt, session) {
    const e = this.pending.get(id)
    requireValue(
      e && e.session === session && e.receipt === receipt,
      '图片授权已过期',
    )
    return e
  }
  take({ transfer, receipt, session, format }) {
    const entry = this.entry(transfer, receipt, session)
    clearTimeout(entry.timer)
    this.pending.delete(transfer)
    const bytes = Buffer.concat(entry.chunks)
    const valid =
      format === 'png'
        ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
        : format === 'jpg' && bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
    requireValue(valid, '仅支持 PNG 和 JPG 图片')
    return { bytes, format }
  }
}
module.exports = { Transfers }
