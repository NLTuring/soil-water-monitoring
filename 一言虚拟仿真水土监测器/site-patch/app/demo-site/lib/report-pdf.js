// 统一简报 PDF：嵌入中文字体，按主站配色排版成表格，替代不可读的纯文本输出。
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import PDFDocument from 'pdfkit'

const COLORS = { ink: '#20211c', ink2: '#393b33', muted: '#606458', line: '#dfe2d8', plot: '#f6f7f2', leaf: '#d9edaa', leafSoft: '#eff6dd', ochre: '#945818', sand: '#faeed6', graph: '#748e35' }
const PERIODS = { '24h': '近 24 小时', '7d': '近 7 天', '30d': '近 30 天' }
// 随应用打包的 Noto Sans SC（OFL 许可），服务器没有中文字体时也能输出。
const bundled = name => fileURLToPath(new URL(`../../assets/fonts/${name}`, import.meta.url))
const FONT_CANDIDATES = [
  [process.env.REPORT_FONT, process.env.REPORT_FONT_BOLD],
  [bundled('NotoSansSC-Regular.otf'), bundled('NotoSansSC-Bold.otf')],
  ['C:/Windows/Fonts/Deng.ttf', 'C:/Windows/Fonts/Dengb.ttf'],
  ['C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/msyhbd.ttc'],
  ['C:/Windows/Fonts/simhei.ttf', 'C:/Windows/Fonts/simhei.ttf'],
  ['C:/Windows/Fonts/simsun.ttc', 'C:/Windows/Fonts/simsun.ttc'],
  ['/System/Library/Fonts/PingFang.ttc', '/System/Library/Fonts/PingFang.ttc'],
  ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc'],
  ['/usr/share/fonts/truetype/wqy/wqy-microhei.ttc', '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc']
].filter(([regular]) => regular)

// 返回可用的中文字体路径；找不到时返回 null，由调用方给出明确提示。
export function findCjkFont () {
  for (const [regular, bold] of FONT_CANDIDATES) {
    if (!existsSync(regular)) continue
    try {
      const probe = new PDFDocument({ autoFirstPage: false })
      probe.registerFont('cjk', regular)
      if (bold && existsSync(bold)) probe.registerFont('cjk-bold', bold)
      probe.end()
      return { regular, bold: bold && existsSync(bold) ? bold : null }
    } catch { /* 换下一个候选字体 */ }
  }
  return null
}

const fmt = (v, digits = 2) => Number.isFinite(v) ? Number(v).toFixed(digits) : '—'

export function buildReportPdf ({ rows, region, period, summary, brief = '', font }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true, info: { Title: '水土监测 · 多地统一简报', Author: '水土监测平台' } })
    const chunks = []
    doc.on('data', c => chunks.push(c))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
    doc.registerFont('cjk', font.regular)
    if (font.bold) doc.registerFont('cjk-bold', font.bold)
    const bold = font.bold ? 'cjk-bold' : 'cjk'
    const left = doc.page.margins.left, width = doc.page.width - left - doc.page.margins.right
    const bottom = doc.page.height - doc.page.margins.bottom

    // 标题区
    doc.font(bold).fontSize(22).fillColor(COLORS.ink).text('水土监测 · 多地统一简报', left, 44, { width })
    doc.moveDown(0.2)
    doc.font('cjk').fontSize(10).fillColor(COLORS.muted)
      .text(`${region || '全部区域'} · ${PERIODS[period] || period} · ${rows.length} 座站点 · 生成时间 ${new Date().toLocaleString('zh-CN')}`, { width })
    const noteY = doc.y + 10
    doc.save().roundedRect(left, noteY, 210, 24, 12).fill(COLORS.sand).restore()
    doc.font('cjk').fontSize(9).fillColor(COLORS.ochre).text('含模拟站 · 模拟站非现场实测', left + 14, noteY + 7, { width: 190, lineBreak: false })
    doc.y = noteY + 40

    // 指标卡
    const cards = [['温度均值', fmt(summary.temperature), '℃'], ['湿度均值', fmt(summary.moisture), '%'], ['电导率均值', fmt(summary.ec, 0), 'µS/cm'], ['pH 均值', fmt(summary.ph), '酸碱度']]
    const cardW = (width - 3 * 10) / 4, cardH = 62, cardY = doc.y
    cards.forEach(([label, value, unit], i) => {
      const x = left + i * (cardW + 10)
      doc.save().roundedRect(x, cardY, cardW, cardH, 10).fillAndStroke(COLORS.plot, COLORS.line).restore()
      doc.font('cjk').fontSize(9).fillColor(COLORS.muted).text(label, x + 12, cardY + 10, { width: cardW - 24, lineBreak: false })
      doc.font(bold).fontSize(19).fillColor(COLORS.ink).text(value, x + 12, cardY + 26, { width: cardW - 24, lineBreak: false })
      doc.font('cjk').fontSize(9).fillColor(COLORS.muted).text(unit, x + 12, cardY + 46, { width: cardW - 24, lineBreak: false })
    })
    doc.y = cardY + cardH + 22

    // 小言简报
    const briefText = String(brief || '').trim()
    if (briefText) {
      doc.font(bold).fontSize(13).fillColor(COLORS.ink).text('小言简报', left, doc.y, { width })
      doc.moveDown(0.4)
      const boxTop = doc.y
      doc.font('cjk').fontSize(10)
      const lines = briefText.split(/\r?\n/).filter(Boolean)
      const textHeight = doc.heightOfString(lines.map(l => l.replace(/【|】/g, '')).join('\n'), { width: width - 32, lineGap: 4 })
      const boxH = textHeight + 24
      doc.save().roundedRect(left, boxTop, width, boxH, 10).fillAndStroke('#fffdf6', COLORS.line).restore()
      let y = boxTop + 12
      for (const line of lines) {
        const m = /^【([^】]{1,14})】(.*)$/.exec(line)
        if (m) {
          doc.font(bold).fontSize(10).fillColor(COLORS.graph).text(`【${m[1]}】`, left + 16, y, { continued: true })
          doc.font('cjk').fillColor(COLORS.ink2).text(m[2], { width: width - 32, lineGap: 4 })
        } else {
          doc.font('cjk').fontSize(10).fillColor(COLORS.ink2).text(line, left + 16, y, { width: width - 32, lineGap: 4 })
        }
        y = doc.y + 3
      }
      doc.y = Math.max(doc.y, boxTop + boxH) + 20
    }

    // 站点明细表
    doc.font(bold).fontSize(13).fillColor(COLORS.ink).text('站点明细', left, doc.y, { width })
    doc.moveDown(0.4)
    const columns = [
      ['站点', 120, 'left'], ['区域', 46, 'left'], ['温度 ℃', 54, 'right'], ['湿度 %', 54, 'right'],
      ['电导率 µS/cm', 72, 'right'], ['pH', 42, 'right'], ['温度首末', 87, 'right'], ['来源', 40, 'right']
    ]
    const rowH = 22, headH = 24
    const drawHead = () => {
      const y = doc.y
      doc.save().rect(left, y, width, headH).fill(COLORS.leafSoft).restore()
      let x = left
      columns.forEach(([title, w, align]) => {
        doc.font(bold).fontSize(9).fillColor(COLORS.ink2).text(title, x + 8, y + 7, { width: w - 16, align, lineBreak: false })
        x += w
      })
      doc.y = y + headH
    }
    drawHead()
    rows.forEach((row, i) => {
      if (doc.y + rowH > bottom - 20) { doc.addPage(); doc.y = doc.page.margins.top; drawHead() }
      const y = doc.y
      if (i % 2 === 1) doc.save().rect(left, y, width, rowH).fill(COLORS.plot).restore()
      const cells = [row.station, row.region, fmt(row.temperature_c), fmt(row.moisture_pct), fmt(row.ec_us_cm, 0), fmt(row.ph), row.trend, row.simulated ? '模拟' : '实测']
      let x = left
      columns.forEach(([, w, align], c) => {
        doc.font('cjk').fontSize(9).fillColor(c === 0 ? COLORS.ink : COLORS.ink2).text(String(cells[c] ?? '—'), x + 8, y + 6, { width: w - 16, align, lineBreak: false, ellipsis: true })
        x += w
      })
      doc.save().moveTo(left, y + rowH).lineTo(left + width, y + rowH).lineWidth(0.5).strokeColor(COLORS.line).stroke().restore()
      doc.y = y + rowH
    })

    // 页脚：写在页边距之外，需临时放开下边距，否则会被自动换成新页面。
    const range = doc.bufferedPageRange()
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i)
      const y = doc.page.height - 34, keepBottom = doc.page.margins.bottom
      doc.page.margins.bottom = 0
      doc.save().moveTo(left, y - 8).lineTo(left + width, y - 8).lineWidth(0.5).strokeColor(COLORS.line).stroke().restore()
      doc.font('cjk').fontSize(8).fillColor(COLORS.muted)
        .text('来源列区分实测与模拟站；模拟站不是现场实测。缺测不补零，温度首末取所选周期内首条与末条有效读数。', left, y, { width: width - 70, lineBreak: false })
      doc.text(`${i + 1} / ${range.count}`, left + width - 70, y, { width: 70, align: 'right', lineBreak: false })
      doc.page.margins.bottom = keepBottom
    }
    doc.end()
  })
}
