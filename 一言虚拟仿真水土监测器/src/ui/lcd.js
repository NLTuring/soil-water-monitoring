// 2.0 寸屏幕绘制：240×320 竖屏，12 行 × 26 px。配色取自 a3_ui.c 的 RGB565 常量。
const W = 240, H = 320, ROW = 26
const rgb565 = v => {
  const r = ((v >> 11) & 31) * 255 / 31, g = ((v >> 5) & 63) * 255 / 63, b = (v & 31) * 255 / 31
  return `rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`
}
export const LCD_COLORS = {
  NAVY: rgb565(0x1129), GREEN: rgb565(0x036B), ALERT: rgb565(0xA102), UNSET: rgb565(0x93A0),
  PAPER: rgb565(0xFFFF), SOFT: rgb565(0xE739), MUTED: rgb565(0x39EB), HEADER: rgb565(0x018D),
}
const FONT = '16px "Microsoft YaHei", "Segoe UI", sans-serif'

export class LcdRenderer {
  constructor () {
    this.canvas = document.createElement('canvas')
    this.canvas.width = W
    this.canvas.height = H
    this.ctx = this.canvas.getContext('2d')
    this.thumb = new Image()
    this.thumbId = null
    this.thumbReady = false
    this.thumb.onload = () => { this.thumbReady = true }
    this.last = null
  }

  /** 返回 true 表示画面有变化（调用方据此刷新纹理） */
  draw (s) {
    const c = this.ctx
    this.last = s
    c.fillStyle = '#0a141c'
    c.fillRect(0, 0, W, H)
    if (!s.on) { c.fillStyle = '#020406'; c.fillRect(0, 0, W, H); return true }
    // 标题栏
    c.fillStyle = LCD_COLORS.HEADER
    c.fillRect(0, 0, W, ROW)
    c.fillStyle = LCD_COLORS.PAPER
    c.font = 'bold 15px "Microsoft YaHei", sans-serif'
    c.textBaseline = 'middle'
    c.textAlign = 'left'
    this.fit(c, s.title, 6, ROW / 2, W - 12, 'bold 15px "Microsoft YaHei", sans-serif')
    // 按钮
    for (const b of s.buttons || []) {
      const y = b.row * ROW + 2, h = b.span * ROW - 4
      c.fillStyle = b.focus ? '#0b8f76' : LCD_COLORS.GREEN
      this.round(c, 6, y, W - 12, h, 6)
      c.fill()
      if (b.focus) { c.strokeStyle = LCD_COLORS.PAPER; c.lineWidth = 1.5; this.round(c, 6.75, y + 0.75, W - 13.5, h - 1.5, 6); c.stroke() }
      c.fillStyle = LCD_COLORS.PAPER
      c.textAlign = 'center'
      this.fit(c, b.label, W / 2, y + h / 2, W - 28, FONT, 'center')
    }
    // 文本行（跳过被按钮占用的行）
    const used = new Set()
    for (const b of s.buttons || []) for (let r = b.row; r < b.row + b.span; r++) used.add(r)
    c.textAlign = 'left'
    for (let r = 1; r < 11; r++) {
      if (used.has(r)) continue
      const text = s.rows[r]
      if (!text) continue
      c.fillStyle = LCD_COLORS.PAPER
      this.fit(c, text, 8, r * ROW + ROW / 2, W - 16, FONT)
    }
    // 编辑字段高亮
    if (s.field_index >= 0) this.highlightField(c, s)
    // 相册缩略图（160×120，位于第 3~7 行）
    if (s.album_thumb != null) {
      if (this.thumbId !== s.album_thumb) { this.thumbId = s.album_thumb; this.thumbReady = false; this.thumb.src = `/api/photo/thumb?id=${s.album_thumb}` }
      c.fillStyle = '#05090c'
      c.fillRect(40, 3 * ROW + 2, 160, 120)
      if (this.thumbReady) c.drawImage(this.thumb, 40, 3 * ROW + 2, 160, 120)
      else { c.fillStyle = LCD_COLORS.MUTED; c.textAlign = 'center'; c.fillText('读取中…', W / 2, 3 * ROW + 62); c.textAlign = 'left' }
    }
    // 提示栏
    c.fillStyle = LCD_COLORS.NAVY
    c.fillRect(0, 11 * ROW, W, ROW)
    c.fillStyle = LCD_COLORS.SOFT
    this.fit(c, s.rows[11] || '', 8, 11 * ROW + ROW / 2, W - 16, '14px "Microsoft YaHei", sans-serif')
    // 浮层提示
    if (s.toast) {
      c.fillStyle = 'rgba(4,10,14,.88)'
      c.fillRect(0, 0, W, H)
      c.fillStyle = LCD_COLORS.ALERT
      this.round(c, 20, 132, W - 40, 56, 8)
      c.fill()
      c.fillStyle = LCD_COLORS.PAPER
      c.textAlign = 'center'
      this.fit(c, s.toast, W / 2, 160, W - 64, 'bold 17px "Microsoft YaHei", sans-serif', 'center')
      c.textAlign = 'left'
    }
    // 亮度
    if ((s.brightness ?? 100) < 100) { c.fillStyle = `rgba(0,0,0,${(1 - s.brightness / 100) * 0.85})`; c.fillRect(0, 0, W, H) }
    return true
  }

  round (c, x, y, w, h, r) {
    c.beginPath()
    c.moveTo(x + r, y)
    c.arcTo(x + w, y, x + w, y + h, r)
    c.arcTo(x + w, y + h, x, y + h, r)
    c.arcTo(x, y + h, x, y, r)
    c.arcTo(x, y, x + w, y, r)
    c.closePath()
  }

  /** 文本过长时缩小字号，仍放不下则截断 */
  fit (c, text, x, y, maxW, font, align = 'left') {
    let size = parseInt(/(\d+)px/.exec(font)[1], 10)
    const weight = /bold/.test(font) ? 'bold ' : ''
    const family = '"Microsoft YaHei", "Segoe UI", sans-serif'
    c.font = `${weight}${size}px ${family}`
    let t = String(text)
    while (c.measureText(t).width > maxW && size > 10) { size -= 1; c.font = `${weight}${size}px ${family}` }
    while (c.measureText(t).width > maxW && t.length > 2) t = t.slice(0, -2) + '…'
    c.textAlign = align
    c.fillText(t, x, y)
  }

  highlightField (c, s) {
    const f = s.field_index
    const spec = [
      [1, /^(\d{4})-(\d\d)-(\d\d)$/, [[0, 4], [5, 2], [8, 2]]],
      [2, /^(\d\d):(\d\d):(\d\d)$/, [[0, 2], [3, 2], [6, 2]]],
      [1, /^(\d\d):(\d\d)\s/, [[0, 2], [3, 2]]],
    ]
    for (const [row, re, parts] of spec) {
      const m = re.exec(s.rows[row] || '')
      if (!m) continue
      const local = f >= 3 && parts.length === 3 && row === 2 ? f - 3 : f
      const [start, len] = parts[local] || []
      if (start === undefined) continue
      c.font = FONT
      const x0 = 8 + c.measureText(m[0].slice(0, start)).width
      const w = c.measureText(m[0].slice(start, start + len)).width
      c.strokeStyle = LCD_COLORS.SOFT
      c.lineWidth = 1.5
      this.round(c, x0 - 2, row * ROW + 4, w + 4, ROW - 8, 4)
      c.stroke()
      return
    }
  }
}
