const { randomUUID } = require('node:crypto')
const { requireValue } = require('./router.cjs')
const { formats } = require('../grants.cjs')

function matchesFile(bytes, format) {
  if (!formats.includes(format)) return false
  if (format === 'pdf')
    return (
      bytes.subarray(0, 5).toString() === '%PDF-' &&
      bytes.subarray(-1024).includes('%%EOF')
    )
  const part = {
    docx: 'word/document.xml',
    xlsx: 'xl/workbook.xml',
    pptx: 'ppt/presentation.xml',
  }[format]
  return (
    bytes.subarray(0, 4).toString('hex') === '504b0304' &&
    bytes.includes('[Content_Types].xml') &&
    bytes.includes(part) &&
    bytes.subarray(-65557).includes(Buffer.from('504b0506', 'hex')) &&
    !bytes.includes('vbaProject.bin')
  )
}
class Transfers {
  pending = new Map()
  part({ receipt, session, index, transfer, bytes }, kind = 'image') {
    if (index === 0) {
      requireValue(this.pending.size < 8, '正在处理其他附件，请稍后再试')
      transfer = randomUUID()
      const timer = setTimeout(() => this.pending.delete(transfer), 90000)
      timer.unref()
      this.pending.set(transfer, {
        kind,
        receipt,
        session,
        chunks: [],
        timer,
        total: 0,
      })
    }
    const entry = this.entry(transfer, receipt, session, kind)
    requireValue(
      index === entry.chunks.length &&
        typeof bytes === 'string' &&
        bytes.length <= 131072,
      '附件分块顺序异常',
    )
    const buf = Buffer.from(bytes, 'base64')
    requireValue(
      buf.length && entry.total + buf.length <= 2097152,
      '附件不能超过 2 MiB',
    )
    entry.chunks.push(buf)
    entry.total += buf.length
    return { transfer }
  }
  entry(id, receipt, session, kind) {
    const e = this.pending.get(id)
    requireValue(
      e && e.session === session && e.receipt === receipt && e.kind === kind,
      '附件授权已过期',
    )
    return e
  }
  take({ transfer, receipt, session, format }, kind = 'image') {
    const entry = this.entry(transfer, receipt, session, kind)
    clearTimeout(entry.timer)
    this.pending.delete(transfer)
    const bytes = Buffer.concat(entry.chunks)
    if (kind === 'file') {
      requireValue(matchesFile(bytes, format), '请检查文件格式和扩展名')
      return { kind, bytes, format }
    }
    const valid =
      format === 'png'
        ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
        : format === 'jpg' && bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
    requireValue(valid, '仅支持 PNG 和 JPG 图片')
    return { bytes, format }
  }
}
module.exports = { Transfers }
