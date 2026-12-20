// Pure-JS bounded parsers for rich workspace file previews:
//   - Office & OpenDocument: .docx, .odt, .rtf, .epub (document), .pptx, .odp (presentation), .ods (spreadsheet)
//   - Developer & Data: .ipynb (notebook), .eml (email), .sqlite / .sqlite3 / .db (spreadsheet/database)
// All XML parsing uses strict streaming `saxes` with depth & text budgets; ZIP members
// go through `preview-archive.js` (ZIP64 + zip-slip + decompression-bomb guards).
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join, posix, relative, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { SaxesParser } from 'saxes'
import {
  MAX_ENTRY_BYTES,
  MAX_TOTAL_DECOMPRESSED_BYTES,
  normalizeArchivePath,
  readZipDirectory,
  readZipEntryBuffer,
  readZipEntryText,
} from './preview-archive.js'

const MAX_XML_DEPTH = 64
const MAX_RTF_DEPTH = 128
const MAX_RTF_HEX_BUFFER = 4096
const MAX_ODS_FORMULA_CHARS = 512
const MAX_LINK_URL_CHARS = 2048
const MAX_DOC_LINK_CHARS = 100_000
const MAX_SQLITE_SNAPSHOT_BYTES = 32 * 1024 * 1024
const SQLITE_PREVIEW_TIMEOUT_MS = 4000
const MAX_DOC_BLOCKS = 800
const MAX_DOC_TEXT_CHARS = 500_000
const MAX_DOC_IMAGES = 24
const MAX_DOC_IMAGE_BYTES = 2 * 1024 * 1024
const MAX_DOC_SINGLE_IMAGE_BYTES = 512 * 1024
const MAX_TABLE_ROWS = 200
const MAX_TABLE_COLS = 32

const MAX_SLIDES = 80
const MAX_SLIDE_TEXT_CHARS = 300_000
const MAX_SLIDE_IMAGES = 24

const MAX_ODS_SHEETS = 20
const MAX_ODS_ROWS = 500
const MAX_ODS_COLS = 40
const MAX_CELL_TEXT_CHARS = 4_000
const MAX_WORKBOOK_TEXT_CHARS = 1_500_000
const MAX_MERGES_PER_SHEET = 2_000

const MAX_NOTEBOOK_CELLS = 200
const MAX_NOTEBOOK_TEXT_CHARS = 500_000
const MAX_NOTEBOOK_OUTPUTS_PER_CELL = 12
const MAX_NOTEBOOK_IMAGE_BYTES = 2 * 1024 * 1024

const MAX_EMAIL_TEXT_CHARS = 400_000
const MAX_EMAIL_ATTACHMENTS = 50

const MAX_SQLITE_TABLES = 20
const MAX_SQLITE_ROWS = 500
const MAX_SQLITE_COLS = 40

const RASTER_MIMES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
])

const XHTML_ENTITIES = {
  nbsp: '\u00a0',
  ndash: '\u2013',
  mdash: '\u2014',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  hellip: '\u2026',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  bull: '\u2022',
  middot: '\u00b7',
  times: '\u00d7',
  divide: '\u00f7',
  emsp: '\u2003',
  ensp: '\u2002',
  thinsp: '\u2009',
  laquo: '\u00ab',
  raquo: '\u00bb',
}

const OOXML_REL_NS = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
])

const ABORT_XML = Symbol('abort-xml-parse')

function attrOf(attrs, ...names) {
  for (const name of names) {
    if (Object.hasOwn(attrs, name)) {
      const entry = attrs[name]
      return typeof entry === 'string' ? entry : entry?.value
    }
  }
  return undefined
}

function attrLocalOf(attrs, localName) {
  for (const entry of Object.values(attrs)) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.local === localName) return entry.value ?? ''
  }
  return undefined
}

function relAttrOf(attrs, localName = 'id') {
  let bare = ''
  for (const entry of Object.values(attrs)) {
    if (!entry || typeof entry !== 'object' || entry.local !== localName) continue
    if (OOXML_REL_NS.has(entry.uri)) return entry.value ?? ''
    if (entry.uri === '' && bare === '') bare = entry.value ?? ''
  }
  return bare
}

function parseStrictXml(xmlText, handlers, { htmlEntities = false } = {}) {
  const parser = new SaxesParser({ xmlns: true })
  if (htmlEntities) Object.assign(parser.ENTITIES, XHTML_ENTITIES)
  let depth = 0
  let aborted = false
  let fatalError = null

  const abort = () => {
    aborted = true
    throw ABORT_XML
  }
  const fail = (err) => {
    if (!fatalError) fatalError = err instanceof Error ? err : new Error(String(err))
    aborted = true
    throw ABORT_XML
  }

  parser.on('error', (err) => { fail(err) })
  parser.on('opentag', (node) => {
    if (aborted) throw ABORT_XML
    depth += 1
    if (depth > MAX_XML_DEPTH) fail(new Error('XML nesting exceeds preview safety limit'))
    try {
      handlers.onOpen?.(node.local, node.attributes, node, abort)
    } catch (err) {
      if (err === ABORT_XML) throw err
      fail(err)
    }
  })
  parser.on('text', (text) => {
    if (aborted) throw ABORT_XML
    try {
      handlers.onText?.(text, abort)
    } catch (err) {
      if (err === ABORT_XML) throw err
      fail(err)
    }
  })
  parser.on('cdata', (text) => {
    if (aborted) throw ABORT_XML
    try {
      handlers.onText?.(text, abort)
    } catch (err) {
      if (err === ABORT_XML) throw err
      fail(err)
    }
  })
  parser.on('closetag', (node) => {
    if (aborted) throw ABORT_XML
    depth = Math.max(0, depth - 1)
    try {
      handlers.onClose?.(node.local, node, abort)
    } catch (err) {
      if (err === ABORT_XML) throw err
      fail(err)
    }
  })

  try {
    for (let offset = 0; offset < xmlText.length; offset += 65_536) {
      if (aborted) break
      parser.write(xmlText.slice(offset, offset + 65_536))
    }
    if (!aborted) parser.close()
  } catch (err) {
    if (err !== ABORT_XML && !fatalError) fatalError = err instanceof Error ? err : new Error(String(err))
  }
  if (fatalError) throw fatalError
}

function safeExternalUrl(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed.length > MAX_LINK_URL_CHARS) return ''
  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed)) return trimmed
  return ''
}

function chargeLinkUrl(url, linkBudget) {
  if (!url) return ''
  if (linkBudget.usedChars + url.length > linkBudget.maxChars) return ''
  linkBudget.usedChars += url.length
  return url
}

function resolveZipRelative(ownerPath, target) {
  const stripped = String(target ?? '').split('#')[0].split('?')[0].replace(/\\/g, '/').trim()
  if (stripped === '' || /^[a-z][a-z0-9+.-]*:/i.test(stripped)) return ''
  let clean = stripped
  try {
    clean = decodeURIComponent(stripped)
  } catch { /* keep raw if percent-encoding is malformed */ }
  const joined = clean.startsWith('/') ? clean.slice(1) : posix.join(posix.dirname(ownerPath), clean)
  try {
    return normalizeArchivePath(joined)
  } catch {
    return ''
  }
}

function parseOoxmlRels(xmlText, ownerPath) {
  const rels = new Map()
  parseStrictXml(xmlText, {
    onOpen(tag, attrs) {
      if (tag !== 'Relationship') return
      const id = attrOf(attrs, 'Id')
      const target = attrOf(attrs, 'Target')
      const type = attrOf(attrs, 'Type') ?? ''
      const mode = attrOf(attrs, 'TargetMode') ?? ''
      if (!id || !target) return
      rels.set(id, {
        id,
        type,
        mode,
        target: mode === 'External' ? target : resolveZipRelative(ownerPath, target),
      })
    },
  })
  return rels
}

function relsPathFor(partPath) {
  const dir = posix.dirname(partPath)
  const base = posix.basename(partPath)
  return dir === '.' ? `_rels/${base}.rels` : `${dir}/_rels/${base}.rels`
}

function extractRasterDataUrl(buf, entries, memberPath, zipBudget, imageBudget) {
  if (!memberPath || imageBudget.count >= imageBudget.maxCount || imageBudget.bytes >= imageBudget.maxBytes) {
    return null
  }
  const entry = entries.get(memberPath)
  if (!entry || entry.isDir || entry.uncompSize <= 0 || entry.uncompSize > MAX_DOC_SINGLE_IMAGE_BYTES) return null
  if (imageBudget.bytes + entry.uncompSize > imageBudget.maxBytes) return null
  const mime = RASTER_MIMES.get(extname(memberPath).toLowerCase())
  if (!mime) return null
  try {
    const raw = readZipEntryBuffer(buf, entry, zipBudget, MAX_DOC_SINGLE_IMAGE_BYTES)
    imageBudget.bytes += raw.length
    imageBudget.count += 1
    return `data:${mime};base64,${raw.toString('base64')}`
  } catch {
    return null
  }
}

function mergeAdjacentRuns(runs) {
  const out = []
  for (const run of runs) {
    if (!run || !run.text) continue
    const prev = out[out.length - 1]
    if (
      prev
      && Boolean(prev.bold) === Boolean(run.bold)
      && Boolean(prev.italic) === Boolean(run.italic)
      && Boolean(prev.underline) === Boolean(run.underline)
      && Boolean(prev.strike) === Boolean(run.strike)
      && Boolean(prev.code) === Boolean(run.code)
      && (prev.href ?? '') === (run.href ?? '')
    ) {
      prev.text += run.text
    } else {
      const clean = { text: run.text }
      if (run.bold) clean.bold = true
      if (run.italic) clean.italic = true
      if (run.underline) clean.underline = true
      if (run.strike) clean.strike = true
      if (run.code) clean.code = true
      if (run.href) clean.href = run.href
      out.push(clean)
    }
  }
  return out
}

function clipDocText(text, textBudget) {
  const str = String(text ?? '')
  const remaining = textBudget.maxChars - textBudget.usedChars
  if (remaining <= 0) {
    textBudget.truncated = true
    return ''
  }
  if (str.length > remaining) {
    textBudget.usedChars = textBudget.maxChars
    textBudget.truncated = true
    return `${str.slice(0, Math.max(0, remaining - 1))}…`
  }
  textBudget.usedChars += str.length
  return str
}

// ---- DOCX parser ----

function parseDocxCoreMeta(xmlText) {
  let title = ''
  let author = ''
  let active = ''
  parseStrictXml(xmlText, {
    onOpen(tag) {
      if (tag === 'title' || tag === 'creator') active = tag
    },
    onText(text) {
      if (active === 'title') title += text
      else if (active === 'creator') author += text
    },
    onClose(tag) {
      if (tag === active) active = ''
    },
  })
  return { title: title.trim(), author: author.trim() }
}

function parseDocxStyles(xmlText) {
  const headingLevels = new Map()
  const styleNames = new Map()
  let curId = ''
  let curName = ''
  let curOutline = null

  parseStrictXml(xmlText, {
    onOpen(tag, attrs) {
      if (tag === 'style') {
        curId = attrLocalOf(attrs, 'styleId') ?? ''
        curName = ''
        curOutline = null
      } else if (curId && tag === 'name') {
        curName = attrLocalOf(attrs, 'val') ?? ''
      } else if (curId && tag === 'outlineLvl') {
        const lvl = Number(attrLocalOf(attrs, 'val'))
        if (Number.isInteger(lvl) && lvl >= 0 && lvl <= 5) curOutline = lvl + 1
      }
    },
    onClose(tag) {
      if (tag === 'style' && curId) {
        if (curName) styleNames.set(curId, curName)
        if (curOutline !== null) {
          headingLevels.set(curId, curOutline)
        } else {
          const m = /^(?:heading|标题)\s*([1-6])$/i.exec(curName || curId)
          if (m) headingLevels.set(curId, Number(m[1]))
          else if (/^title$/i.test(curName) || /^title$/i.test(curId)) headingLevels.set(curId, 1)
          else if (/^subtitle$/i.test(curName) || /^subtitle$/i.test(curId)) headingLevels.set(curId, 2)
        }
        curId = ''
      }
    },
  })
  return { headingLevels, styleNames }
}

function parseDocxNumbering(xmlText) {
  const abstractFormats = new Map()
  const numToAbstract = new Map()
  let curAbstract = ''
  let curLvl = ''
  let curNum = ''

  parseStrictXml(xmlText, {
    onOpen(tag, attrs) {
      if (tag === 'abstractNum') {
        curAbstract = attrLocalOf(attrs, 'abstractNumId') ?? ''
      } else if (curAbstract && tag === 'lvl') {
        curLvl = attrLocalOf(attrs, 'ilvl') ?? '0'
      } else if (curAbstract && curLvl !== '' && tag === 'numFmt') {
        const fmt = attrLocalOf(attrs, 'val') ?? ''
        abstractFormats.set(`${curAbstract}:${curLvl}`, fmt)
      } else if (tag === 'num') {
        curNum = attrLocalOf(attrs, 'numId') ?? ''
      } else if (curNum && tag === 'abstractNumId') {
        const val = attrLocalOf(attrs, 'val') ?? ''
        if (val) numToAbstract.set(curNum, val)
      }
    },
    onClose(tag) {
      if (tag === 'abstractNum') { curAbstract = ''; curLvl = '' }
      else if (tag === 'lvl') curLvl = ''
      else if (tag === 'num') curNum = ''
    },
  })
  return {
    listTypeOf(numId, ilvl = '0') {
      const absId = numToAbstract.get(String(numId))
      if (!absId) return 'bullet'
      const fmt = abstractFormats.get(`${absId}:${ilvl}`) ?? abstractFormats.get(`${absId}:0`) ?? ''
      return fmt === 'bullet' || fmt === 'none' || fmt === '' ? 'bullet' : 'ordered'
    },
  }
}

function headingLevelForStyle(styleId, styles) {
  if (!styleId) return 0
  if (styles.headingLevels.has(styleId)) return styles.headingLevels.get(styleId)
  const m = /^(?:Heading|heading|H)([1-6])$/.exec(styleId)
  if (m) return Number(m[1])
  if (/^Title$/i.test(styleId)) return 1
  if (/^Subtitle$/i.test(styleId)) return 2
  return 0
}

function isMonospaceFont(name) {
  return /mono|consolas|courier|menlo|fira code|jetbrains|source code|hack|cascadia/i.test(String(name ?? ''))
}

function parseDocxNotesOrComments(xmlText, itemTag, textBudget) {
  const out = []
  let inItem = false
  let curId = ''
  let curAuthor = ''
  let curText = ''
  let inText = false
  let skipDel = 0

  parseStrictXml(xmlText, {
    onOpen(tag, attrs, _node, abort) {
      if (tag === itemTag) {
        const id = attrLocalOf(attrs, 'id') ?? ''
        if (itemTag !== 'comment' && (id === '-1' || id === '0')) return
        inItem = true
        curId = id
        curAuthor = attrLocalOf(attrs, 'author') ?? ''
        curText = ''
      } else if (inItem) {
        if (tag === 'del' || tag === 'moveFrom') skipDel += 1
        else if (skipDel === 0 && tag === 't') inText = true
        else if (skipDel === 0 && (tag === 'br' || tag === 'cr')) curText += ' '
        else if (skipDel === 0 && tag === 'tab') curText += ' '
      }
      if (out.length >= 60) abort()
    },
    onText(text) {
      if (inItem && inText && skipDel === 0) curText += text
    },
    onClose(tag) {
      if (tag === 't') inText = false
      else if ((tag === 'del' || tag === 'moveFrom') && skipDel > 0) skipDel -= 1
      else if (tag === itemTag && inItem) {
        const cleaned = clipDocText(curText.trim(), textBudget)
        if (cleaned) {
          out.push({
            id: curId,
            ...(curAuthor ? { author: curAuthor } : {}),
            text: cleaned,
          })
        }
        inItem = false
      }
    },
  })
  return out
}

/**
 * Pure-JS streaming parser for `.docx` files producing structured DocumentPreview blocks.
 */
export function parseDocxBuffer(buf) {
  const entries = readZipDirectory(buf, MAX_ENTRY_BYTES)
  const docEntry = entries.get('word/document.xml')
  if (!docEntry) throw new Error('Word document (word/document.xml) is missing')

  const zipBudget = { inflated: 0, maxTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES }
  const textBudget = { usedChars: 0, maxChars: MAX_DOC_TEXT_CHARS, truncated: false }
  const linkBudget = { usedChars: 0, maxChars: MAX_DOC_LINK_CHARS }
  const imageBudget = { count: 0, maxCount: MAX_DOC_IMAGES, bytes: 0, maxBytes: MAX_DOC_IMAGE_BYTES }

  const docXml = readZipEntryText(buf, docEntry, zipBudget)
  const relsEntry = entries.get('word/_rels/document.xml.rels')
  const rels = relsEntry ? parseOoxmlRels(readZipEntryText(buf, relsEntry, zipBudget), 'word/document.xml') : new Map()
  const stylesEntry = entries.get('word/styles.xml')
  const styles = stylesEntry ? parseDocxStyles(readZipEntryText(buf, stylesEntry, zipBudget)) : { headingLevels: new Map(), styleNames: new Map() }
  const numEntry = entries.get('word/numbering.xml')
  const numbering = numEntry ? parseDocxNumbering(readZipEntryText(buf, numEntry, zipBudget)) : { listTypeOf: () => 'bullet' }
  const coreEntry = entries.get('docProps/core.xml')
  const meta = coreEntry ? parseDocxCoreMeta(readZipEntryText(buf, coreEntry, zipBudget)) : { title: '', author: '' }

  const blocks = []
  let inBody = false
  let skipDepth = 0

  // Paragraph state (stack handles nested w:p inside drawing text boxes without clobbering outer paragraphs)
  const paraStack = []
  let inPara = false
  let paraStyleId = ''
  let paraNumId = ''
  let paraIlvl = 0
  let paraHasBorderBottom = false
  let paraRuns = []
  let paraImages = []

  // Run state
  let inRun = false
  let inRPr = false
  let inT = false
  let runFmt = {}
  let runText = ''
  let activeHref = ''
  let hyperlinkDepth = 0

  // Table state (only top-level tables for clean layout)
  let tblDepth = 0
  let curTable = null
  let curRow = null
  let curCell = null
  let inTcPr = false
  let inPPr = false
  let inNumPr = false
  let inPBdr = false

  const flushRun = () => {
    if (!inRun) return
    if (runText !== '') {
      const clipped = clipDocText(runText, textBudget)
      if (clipped !== '') {
        const href = chargeLinkUrl(activeHref, linkBudget)
        paraRuns.push({ text: clipped, ...runFmt, ...(href ? { href } : {}) })
      }
    }
    runText = ''
  }

  const flushParagraph = (abort) => {
    if (!inPara) return
    flushRun()
    const runs = mergeAdjacentRuns(paraRuns)
    const plain = runs.map(r => r.text).join('').trim()

    if (tblDepth > 0 && curCell) {
      if (plain !== '') {
        curCell.text = curCell.text ? `${curCell.text}\n${plain}` : plain
      }
    } else if (tblDepth === 0) {
      if (plain !== '') {
        const heading = headingLevelForStyle(paraStyleId, styles)
        const styleLabel = (styles.styleNames.get(paraStyleId) ?? paraStyleId ?? '').toLowerCase()
        if (heading > 0) {
          blocks.push({ type: 'heading', level: heading, runs })
        } else if (paraNumId !== '') {
          blocks.push({
            type: 'list-item',
            ordered: numbering.listTypeOf(paraNumId, String(paraIlvl)) === 'ordered',
            level: Math.min(4, Math.max(0, paraIlvl)),
            runs,
          })
        } else if (styleLabel.includes('quote')) {
          blocks.push({ type: 'quote', runs })
        } else {
          blocks.push({ type: 'paragraph', runs })
        }
      } else if (paraHasBorderBottom && paraImages.length === 0) {
        blocks.push({ type: 'hr' })
      }
      for (const img of paraImages) {
        blocks.push({ type: 'image', src: img.src, alt: img.alt })
      }
      if (blocks.length >= MAX_DOC_BLOCKS || textBudget.truncated) {
        textBudget.truncated = true
        abort()
      }
    }

    inPara = false
    paraStyleId = ''
    paraNumId = ''
    paraIlvl = 0
    paraHasBorderBottom = false
    paraRuns = []
    paraImages = []
  }

  parseStrictXml(docXml, {
    onOpen(tag, attrs) {
      if (tag === 'body') { inBody = true; return }
      if (!inBody) return
      if (skipDepth > 0) { skipDepth += 1; return }
      if (tag === 'del' || tag === 'moveFrom' || tag === 'instrText' || tag === 'fallback' || tag === 'Fallback') {
        skipDepth = 1
        return
      }
      if (tag === 'tbl') {
        tblDepth += 1
        if (tblDepth === 1) curTable = { rows: [], truncatedRows: false }
        return
      }
      if (tblDepth === 1 && tag === 'tr') {
        if (curTable.rows.length < MAX_TABLE_ROWS) curRow = []
        else curTable.truncatedRows = true
        return
      }
      if (tblDepth === 1 && tag === 'tc' && curRow) {
        if (curRow.length < MAX_TABLE_COLS) {
          curCell = { text: '', colSpan: 1 }
          curRow.push(curCell)
        } else {
          curCell = null
        }
        return
      }
      if (tblDepth === 1 && curCell && tag === 'tcPr') { inTcPr = true; return }
      if (inTcPr && curCell && tag === 'gridSpan') {
        const span = Number(attrLocalOf(attrs, 'val'))
        if (Number.isInteger(span) && span > 1) curCell.colSpan = Math.min(span, MAX_TABLE_COLS)
        return
      }

      if (tag === 'p') {
        if (inPara) {
          flushRun()
          paraStack.push({
            paraStyleId, paraNumId, paraIlvl, paraHasBorderBottom, paraRuns, paraImages,
            inRun, inRPr, inT, runFmt, runText, activeHref, hyperlinkDepth, inPPr, inNumPr, inPBdr,
          })
          inRun = false
          inRPr = false
          inT = false
          runFmt = {}
          runText = ''
          activeHref = ''
          hyperlinkDepth = 0
          inPPr = false
          inNumPr = false
          inPBdr = false
        }
        inPara = true
        paraStyleId = ''
        paraNumId = ''
        paraIlvl = 0
        paraHasBorderBottom = false
        paraRuns = []
        paraImages = []
        return
      }
      if (!inPara) return

      if (tag === 'pPr') { inPPr = true; return }
      if (inPPr) {
        if (tag === 'pStyle') paraStyleId = attrLocalOf(attrs, 'val') ?? ''
        else if (tag === 'numPr') inNumPr = true
        else if (inNumPr && tag === 'numId') paraNumId = attrLocalOf(attrs, 'val') ?? ''
        else if (inNumPr && tag === 'ilvl') paraIlvl = Number(attrLocalOf(attrs, 'val') ?? '0') || 0
        else if (tag === 'pBdr') inPBdr = true
        else if (inPBdr && tag === 'bottom') {
          const val = attrLocalOf(attrs, 'val')
          if (val && val !== 'none' && val !== 'nil') paraHasBorderBottom = true
        }
        return
      }

      if (tag === 'hyperlink') {
        hyperlinkDepth += 1
        const rId = relAttrOf(attrs, 'id')
        const rel = rId ? rels.get(rId) : null
        activeHref = rel?.mode === 'External' ? safeExternalUrl(rel.target) : ''
        return
      }

      if (tag === 'r') {
        inRun = true
        inRPr = false
        inT = false
        runFmt = {}
        runText = ''
        return
      }
      if (inRun && tag === 'rPr') { inRPr = true; return }
      if (inRPr) {
        const val = attrLocalOf(attrs, 'val')
        const enabled = val !== '0' && val !== 'false' && val !== 'none'
        if (tag === 'b' || tag === 'bCs') { if (enabled) runFmt.bold = true }
        else if (tag === 'i' || tag === 'iCs') { if (enabled) runFmt.italic = true }
        else if (tag === 'u') { if (enabled) runFmt.underline = true }
        else if (tag === 'strike' || tag === 'dstrike') { if (enabled) runFmt.strike = true }
        else if (tag === 'rFonts') {
          const font = attrLocalOf(attrs, 'ascii') ?? attrLocalOf(attrs, 'hAnsi') ?? attrLocalOf(attrs, 'cs') ?? ''
          if (isMonospaceFont(font)) runFmt.code = true
        } else if (tag === 'rStyle') {
          if (/code|mono|verbatim/i.test(val ?? '')) runFmt.code = true
        }
        return
      }

      if (inRun && tag === 't') { inT = true; return }
      if (inRun && tag === 'tab') { runText += '\t'; return }
      if (inRun && (tag === 'br' || tag === 'cr')) { runText += '\n'; return }
      if (tag === 'blip' && tblDepth === 0) {
        const rId = relAttrOf(attrs, 'embed')
        const rel = rId ? rels.get(rId) : null
        if (rel && rel.mode !== 'External' && rel.target) {
          const src = extractRasterDataUrl(buf, entries, rel.target, zipBudget, imageBudget)
          if (src) paraImages.push({ src, alt: posix.basename(rel.target) })
        }
      }
    },
    onText(text) {
      if (inBody && skipDepth === 0 && inPara && inRun && inT) {
        runText += text
      }
    },
    onClose(tag, _node, abort) {
      if (!inBody) return
      if (skipDepth > 0) { skipDepth -= 1; return }
      if (tag === 'body') { inBody = false; return }
      if (tag === 't') { inT = false; return }
      if (tag === 'rPr') { inRPr = false; return }
      if (tag === 'r') { flushRun(); inRun = false; return }
      if (tag === 'hyperlink' && hyperlinkDepth > 0) {
        hyperlinkDepth -= 1
        if (hyperlinkDepth === 0) activeHref = ''
        return
      }
      if (tag === 'pBdr') { inPBdr = false; return }
      if (tag === 'numPr') { inNumPr = false; return }
      if (tag === 'pPr') { inPPr = false; return }
      if (tag === 'p') {
        flushParagraph(abort)
        if (paraStack.length > 0) {
          const prev = paraStack.pop()
          inPara = true
          paraStyleId = prev.paraStyleId
          paraNumId = prev.paraNumId
          paraIlvl = prev.paraIlvl
          paraHasBorderBottom = prev.paraHasBorderBottom
          paraRuns = prev.paraRuns
          paraImages = prev.paraImages
          inRun = prev.inRun
          inRPr = prev.inRPr
          inT = prev.inT
          runFmt = prev.runFmt
          runText = prev.runText
          activeHref = prev.activeHref
          hyperlinkDepth = prev.hyperlinkDepth
          inPPr = prev.inPPr
          inNumPr = prev.inNumPr
          inPBdr = prev.inPBdr
        }
        return
      }
      if (tag === 'tcPr') { inTcPr = false; return }
      if (tag === 'tc' && tblDepth === 1) { curCell = null; return }
      if (tag === 'tr' && tblDepth === 1) {
        if (curRow && curRow.length > 0) curTable.rows.push(curRow)
        curRow = null
        return
      }
      if (tag === 'tbl') {
        if (tblDepth === 1 && curTable && curTable.rows.length > 0) {
          blocks.push({
            type: 'table',
            rows: curTable.rows,
            ...(curTable.truncatedRows ? { truncated: true } : {}),
          })
          if (blocks.length >= MAX_DOC_BLOCKS) {
            textBudget.truncated = true
            abort()
          }
        }
        if (tblDepth === 1) curTable = null
        tblDepth = Math.max(0, tblDepth - 1)
      }
    },
  })

  const footnotesEntry = entries.get('word/footnotes.xml')
  const notes = footnotesEntry ? parseDocxNotesOrComments(readZipEntryText(buf, footnotesEntry, zipBudget), 'footnote', textBudget) : []
  const commentsEntry = entries.get('word/comments.xml')
  const comments = commentsEntry ? parseDocxNotesOrComments(readZipEntryText(buf, commentsEntry, zipBudget), 'comment', textBudget) : []

  return {
    kind: 'document',
    format: 'docx',
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.author ? { author: meta.author } : {}),
    blocks,
    ...(notes.length > 0 ? { notes } : {}),
    ...(comments.length > 0 ? { comments } : {}),
    truncated: textBudget.truncated,
  }
}

// ---- ODT parser ----

/**
 * Pure-JS streaming parser for OpenDocument Text (`.odt`) files.
 */
export function parseOdtBuffer(buf) {
  const entries = readZipDirectory(buf, MAX_ENTRY_BYTES)
  const contentEntry = entries.get('content.xml')
  if (!contentEntry) throw new Error('OpenDocument content.xml is missing')

  const zipBudget = { inflated: 0, maxTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES }
  const textBudget = { usedChars: 0, maxChars: MAX_DOC_TEXT_CHARS, truncated: false }
  const linkBudget = { usedChars: 0, maxChars: MAX_DOC_LINK_CHARS }
  const imageBudget = { count: 0, maxCount: MAX_DOC_IMAGES, bytes: 0, maxBytes: MAX_DOC_IMAGE_BYTES }

  const contentXml = readZipEntryText(buf, contentEntry, zipBudget)
  const metaEntry = entries.get('meta.xml')
  const meta = metaEntry ? parseDocxCoreMeta(readZipEntryText(buf, metaEntry, zipBudget)) : { title: '', author: '' }

  const blocks = []
  let inTextBody = false
  let listDepth = 0
  let inPara = false
  let paraKind = 'paragraph'
  let headingLevel = 1
  let paraRuns = []
  let paraImages = []
  let activeHref = ''

  let tblDepth = 0
  let curTable = null
  let curRow = null
  let curCell = null

  const pushText = (raw) => {
    if (!inPara || !raw) return
    const clipped = clipDocText(raw, textBudget)
    if (!clipped) return
    const href = chargeLinkUrl(activeHref, linkBudget)
    paraRuns.push({ text: clipped, ...(href ? { href } : {}) })
  }

  const isOfficeTextTag = (tag, node) => tag === 'text' && (
    node?.uri === 'urn:oasis:names:tc:opendocument:xmlns:office:1.0'
    || node?.prefix === 'office'
    || (!node?.uri && !node?.prefix)
  )

  parseStrictXml(contentXml, {
    onOpen(tag, attrs, node) {
      if (isOfficeTextTag(tag, node)) { inTextBody = true; return }
      if (!inTextBody) return
      if (tag === 'list') { listDepth += 1; return }
      if (tag === 'table') {
        tblDepth += 1
        if (tblDepth === 1) curTable = { rows: [], truncatedRows: false }
        return
      }
      if (tblDepth === 1 && tag === 'table-row') {
        if (curTable.rows.length < MAX_TABLE_ROWS) curRow = []
        else curTable.truncatedRows = true
        return
      }
      if (tblDepth === 1 && tag === 'table-cell' && curRow) {
        if (curRow.length < MAX_TABLE_COLS) {
          const colSpan = Number(attrLocalOf(attrs, 'number-columns-spanned') ?? '1') || 1
          curCell = { text: '', colSpan: Math.min(Math.max(1, colSpan), MAX_TABLE_COLS) }
          curRow.push(curCell)
        } else {
          curCell = null
        }
        return
      }
      if (tag === 'h' || tag === 'p') {
        inPara = true
        paraKind = tag === 'h' ? 'heading' : (listDepth > 0 ? 'list-item' : 'paragraph')
        headingLevel = Math.min(6, Math.max(1, Number(attrLocalOf(attrs, 'outline-level') ?? '1') || 1))
        paraRuns = []
        paraImages = []
        return
      }
      if (inPara && tag === 'a') {
        activeHref = safeExternalUrl(attrLocalOf(attrs, 'href') ?? '')
        return
      }
      if (inPara && tag === 'tab') { pushText('\t'); return }
      if (inPara && tag === 'line-break') { pushText('\n'); return }
      if (inPara && tag === 's') {
        const count = Math.min(16, Math.max(1, Number(attrLocalOf(attrs, 'c') ?? '1') || 1))
        pushText(' '.repeat(count))
        return
      }
      if (tag === 'image' && tblDepth === 0) {
        const href = attrLocalOf(attrs, 'href') ?? ''
        const member = resolveZipRelative('content.xml', href)
        const src = extractRasterDataUrl(buf, entries, member, zipBudget, imageBudget)
        if (src) paraImages.push({ src, alt: posix.basename(member) })
      }
    },
    onText(text) {
      if (inTextBody && inPara) pushText(text)
    },
    onClose(tag, node, abort) {
      if (!inTextBody) return
      if (isOfficeTextTag(tag, node)) { inTextBody = false; return }
      if (tag === 'a') { activeHref = ''; return }
      if (tag === 'list') { listDepth = Math.max(0, listDepth - 1); return }
      if ((tag === 'h' || tag === 'p') && inPara) {
        const runs = mergeAdjacentRuns(paraRuns)
        const plain = runs.map(r => r.text).join('').trim()
        if (tblDepth > 0 && curCell) {
          if (plain) curCell.text = curCell.text ? `${curCell.text}\n${plain}` : plain
        } else if (tblDepth === 0) {
          if (plain) {
            if (paraKind === 'heading') blocks.push({ type: 'heading', level: headingLevel, runs })
            else if (paraKind === 'list-item') blocks.push({ type: 'list-item', ordered: false, level: Math.min(4, Math.max(0, listDepth - 1)), runs })
            else blocks.push({ type: 'paragraph', runs })
          }
          for (const img of paraImages) blocks.push({ type: 'image', src: img.src, alt: img.alt })
          if (blocks.length >= MAX_DOC_BLOCKS || textBudget.truncated) {
            textBudget.truncated = true
            abort()
          }
        }
        inPara = false
        paraRuns = []
        paraImages = []
        return
      }
      if (tag === 'table-cell' && tblDepth === 1) { curCell = null; return }
      if (tag === 'table-row' && tblDepth === 1) {
        if (curRow && curRow.length > 0) curTable.rows.push(curRow)
        curRow = null
        return
      }
      if (tag === 'table') {
        if (tblDepth === 1 && curTable && curTable.rows.length > 0) {
          blocks.push({ type: 'table', rows: curTable.rows, ...(curTable.truncatedRows ? { truncated: true } : {}) })
        }
        if (tblDepth === 1) curTable = null
        tblDepth = Math.max(0, tblDepth - 1)
      }
    },
  })

  return {
    kind: 'document',
    format: 'odt',
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.author ? { author: meta.author } : {}),
    blocks,
    truncated: textBudget.truncated,
  }
}

// ---- RTF parser ----

const RTF_SKIP_DESTINATIONS = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer',
  'headerl', 'headerr', 'headerf', 'footerl', 'footerr', 'footerf', 'listtable',
  'listoverridetable', 'revtbl', 'rsidtbl', 'mmathPr', 'themedata', 'colorschememapping',
  'latentstyles', 'datastore', 'xmlnstbl', 'fldinst', 'bkmkstart', 'bkmkend',
])

/**
 * Pure-JS bounded Rich Text Format (`.rtf`) parser producing DocumentPreview blocks.
 */
export function parseRtfBuffer(buf) {
  let src
  try {
    src = new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    src = buf.toString('latin1')
  }
  if (!src.trimStart().startsWith('{\\rtf')) throw new Error('Not a valid RTF document')

  const textBudget = { usedChars: 0, maxChars: MAX_DOC_TEXT_CHARS, truncated: false }
  const stack = []
  let state = { bold: false, italic: false, underline: false, strike: false, uc: 1, skip: false }
  const blocks = []
  let curRuns = []
  let curText = ''
  let hexBytes = []

  const flushHex = () => {
    if (hexBytes.length === 0) return
    const raw = Buffer.from(hexBytes)
    hexBytes = []
    // Prefer GB18030 if valid multi-byte CJK, otherwise Windows-1252.
    let decoded = ''
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(raw)
    } catch {
      try {
        decoded = new TextDecoder('gb18030', { fatal: true }).decode(raw)
      } catch {
        decoded = new TextDecoder('windows-1252').decode(raw)
      }
    }
    curText += decoded
  }

  const flushRun = () => {
    flushHex()
    if (curText === '') return
    const clipped = clipDocText(curText, textBudget)
    curText = ''
    if (clipped === '') return
    const run = { text: clipped }
    if (state.bold) run.bold = true
    if (state.italic) run.italic = true
    if (state.underline) run.underline = true
    if (state.strike) run.strike = true
    curRuns.push(run)
  }

  const flushParagraph = () => {
    flushRun()
    const runs = mergeAdjacentRuns(curRuns)
    curRuns = []
    const plain = runs.map(r => r.text).join('').trim()
    if (plain !== '' && blocks.length < MAX_DOC_BLOCKS) {
      blocks.push({ type: 'paragraph', runs })
    }
  }

  let i = 0
  const n = src.length
  while (i < n && !textBudget.truncated && blocks.length < MAX_DOC_BLOCKS) {
    const ch = src[i]
    if (ch === '{') {
      flushRun()
      if (stack.length >= MAX_RTF_DEPTH) {
        textBudget.truncated = true
        break
      }
      stack.push({ ...state })
      i += 1
      continue
    }
    if (ch === '}') {
      flushRun()
      state = stack.pop() ?? { bold: false, italic: false, underline: false, strike: false, uc: 1, skip: false }
      i += 1
      continue
    }
    if (ch === '\r' || ch === '\n') {
      i += 1
      continue
    }
    if (ch === '\\') {
      i += 1
      if (i >= n) break
      const next = src[i]
      if (next === '*' && !state.skip) {
        state.skip = true
        i += 1
        continue
      }
      if (next === '\\' || next === '{' || next === '}') {
        if (!state.skip) { flushHex(); curText += next }
        i += 1
        continue
      }
      if (next === '~') {
        if (!state.skip) { flushHex(); curText += '\u00a0' }
        i += 1
        continue
      }
      if (next === '_' || next === '-') {
        if (!state.skip) { flushHex(); curText += '-' }
        i += 1
        continue
      }
      if (next === '\r' || next === '\n') {
        if (!state.skip) flushParagraph()
        i += 1
        continue
      }
      if (next === "'") {
        const hex = src.slice(i + 1, i + 3)
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          if (!state.skip) {
            hexBytes.push(Number.parseInt(hex, 16))
            if (hexBytes.length >= MAX_RTF_HEX_BUFFER) flushHex()
          }
          i += 3
          continue
        }
        i += 1
        continue
      }
      if (!/[a-zA-Z]/.test(next)) {
        i += 1
        continue
      }
      let word = ''
      while (i < n && /[a-zA-Z]/.test(src[i])) { word += src[i]; i += 1 }
      let paramStr = ''
      if (i < n && (src[i] === '-' || /[0-9]/.test(src[i]))) {
        paramStr += src[i]
        i += 1
        while (i < n && /[0-9]/.test(src[i])) { paramStr += src[i]; i += 1 }
      }
      if (i < n && src[i] === ' ') i += 1
      const param = paramStr !== '' ? Number.parseInt(paramStr, 10) : null

      if (RTF_SKIP_DESTINATIONS.has(word)) {
        state.skip = true
        continue
      }
      if (state.skip) continue

      if (word === 'uc' && param !== null && param >= 0) {
        state.uc = param
      } else if (word === 'u' && param !== null) {
        flushHex()
        const code = param < 0 ? param + 65536 : param
        curText += String.fromCharCode(code)
        // Skip the `uc` fallback characters emitted immediately after `\uN`.
        let skipFallback = state.uc
        while (skipFallback > 0 && i < n) {
          if (src[i] === '\\' && src[i + 1] === "'") { i += 4 }
          else if (src[i] === '{' || src[i] === '}') { break }
          else { i += 1 }
          skipFallback -= 1
        }
      } else if (word === 'par') {
        flushParagraph()
      } else if (word === 'line') {
        flushHex()
        curText += '\n'
      } else if (word === 'tab') {
        flushHex()
        curText += '\t'
      } else if (word === 'b') {
        flushRun()
        state.bold = param !== 0
      } else if (word === 'i') {
        flushRun()
        state.italic = param !== 0
      } else if (word === 'ul') {
        flushRun()
        state.underline = param !== 0
      } else if (word === 'ulnone') {
        flushRun()
        state.underline = false
      } else if (word === 'strike') {
        flushRun()
        state.strike = param !== 0
      } else if (word === 'plain') {
        flushRun()
        state.bold = false
        state.italic = false
        state.underline = false
        state.strike = false
      }
      continue
    }
    if (!state.skip) {
      flushHex()
      curText += ch
    }
    i += 1
  }
  flushParagraph()

  return {
    kind: 'document',
    format: 'rtf',
    blocks,
    truncated: textBudget.truncated || blocks.length >= MAX_DOC_BLOCKS,
  }
}

// ---- EPUB parser ----

/**
 * Pure-JS bounded EPUB parser extracting title, author, and chapter blocks.
 */
export function parseEpubBuffer(buf) {
  const entries = readZipDirectory(buf, MAX_ENTRY_BYTES)
  const containerEntry = entries.get('META-INF/container.xml')
  if (!containerEntry) throw new Error('EPUB container.xml is missing')

  const zipBudget = { inflated: 0, maxTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES }
  const textBudget = { usedChars: 0, maxChars: MAX_DOC_TEXT_CHARS, truncated: false }
  const linkBudget = { usedChars: 0, maxChars: MAX_DOC_LINK_CHARS }
  const imageBudget = { count: 0, maxCount: MAX_DOC_IMAGES, bytes: 0, maxBytes: MAX_DOC_IMAGE_BYTES }

  let opfPath = ''
  parseStrictXml(readZipEntryText(buf, containerEntry, zipBudget), {
    onOpen(tag, attrs) {
      if (tag === 'rootfile' && !opfPath) {
        const raw = attrOf(attrs, 'full-path') ?? ''
        opfPath = resolveZipRelative('', raw)
      }
    },
  })
  if (!opfPath || !entries.has(opfPath)) throw new Error('EPUB package OPF file is missing')

  const opfXml = readZipEntryText(buf, entries.get(opfPath), zipBudget)
  let title = ''
  let author = ''
  let activeMeta = ''
  const manifest = new Map()
  const spineIds = []

  parseStrictXml(opfXml, {
    onOpen(tag, attrs) {
      if (tag === 'title' && !title) activeMeta = 'title'
      else if (tag === 'creator' && !author) activeMeta = 'author'
      else if (tag === 'item') {
        const id = attrOf(attrs, 'id')
        const href = attrOf(attrs, 'href')
        const mediaType = attrOf(attrs, 'media-type') ?? ''
        if (id && href) manifest.set(id, { path: resolveZipRelative(opfPath, href), mediaType })
      } else if (tag === 'itemref') {
        const idref = attrOf(attrs, 'idref')
        if (idref) spineIds.push(idref)
      }
    },
    onText(text) {
      if (activeMeta === 'title') title += text
      else if (activeMeta === 'author') author += text
    },
    onClose(tag) {
      if ((tag === 'title' && activeMeta === 'title') || (tag === 'creator' && activeMeta === 'author')) {
        activeMeta = ''
      }
    },
  })

  const blocks = []
  const maxChapters = 30
  let chaptersRead = 0

  for (const idref of spineIds) {
    if (chaptersRead >= maxChapters || blocks.length >= MAX_DOC_BLOCKS || textBudget.truncated) {
      textBudget.truncated = true
      break
    }
    const item = manifest.get(idref)
    if (!item || !item.path) continue
    if (!/xhtml|html|xml/i.test(item.mediaType) && !/\.(?:x?html?)$/i.test(item.path)) continue
    const entry = entries.get(item.path)
    if (!entry || entry.isDir || entry.oversized) continue
    let chapterXml
    try {
      chapterXml = readZipEntryText(buf, entry, zipBudget)
    } catch {
      continue
    }
    chaptersRead += 1

    let inBody = false
    let skipDepth = 0
    let blockTag = ''
    let headingLevel = 2
    let runs = []
    let boldDepth = 0
    let italicDepth = 0
    let codeDepth = 0
    let href = ''

    const flush = (abort) => {
      if (!blockTag) return
      const merged = mergeAdjacentRuns(runs)
      const plain = merged.map(r => r.text).join('').replace(/\s+/g, ' ').trim()
      if (plain !== '') {
        if (blockTag === 'heading') blocks.push({ type: 'heading', level: headingLevel, runs: merged })
        else if (blockTag === 'quote') blocks.push({ type: 'quote', runs: merged })
        else if (blockTag === 'list-item') blocks.push({ type: 'list-item', ordered: false, level: 0, runs: merged })
        else blocks.push({ type: 'paragraph', runs: merged })
        if (blocks.length >= MAX_DOC_BLOCKS || textBudget.truncated) {
          textBudget.truncated = true
          abort()
        }
      }
      blockTag = ''
      runs = []
    }

    try {
      parseStrictXml(chapterXml, {
        onOpen(tag, attrs, _node, abort) {
          const lower = tag.toLowerCase()
          if (lower === 'body') { inBody = true; return }
          if (!inBody) return
          if (skipDepth > 0) { skipDepth += 1; return }
          if (lower === 'script' || lower === 'style' || lower === 'head' || lower === 'nav') { skipDepth = 1; return }
          if (/^h[1-6]$/.test(lower)) {
            flush(abort)
            blockTag = 'heading'
            headingLevel = Number(lower[1])
          } else if (lower === 'p' || lower === 'pre') {
            flush(abort)
            blockTag = 'paragraph'
            if (lower === 'pre') codeDepth += 1
          } else if (lower === 'blockquote') {
            flush(abort)
            blockTag = 'quote'
          } else if (lower === 'li') {
            flush(abort)
            blockTag = 'list-item'
          } else if (lower === 'hr') {
            flush(abort)
            blocks.push({ type: 'hr' })
            if (blocks.length >= MAX_DOC_BLOCKS) { textBudget.truncated = true; abort() }
          } else if (lower === 'strong' || lower === 'b') { boldDepth += 1 }
          else if (lower === 'em' || lower === 'i') { italicDepth += 1 }
          else if (lower === 'code' || lower === 'tt') { codeDepth += 1 }
          else if (lower === 'a') { href = safeExternalUrl(attrLocalOf(attrs, 'href') ?? '') }
          else if (lower === 'br' && blockTag) { runs.push({ text: '\n' }) }
          else if (lower === 'img' || lower === 'image') {
            const rawSrc = attrLocalOf(attrs, 'src') ?? attrLocalOf(attrs, 'href') ?? ''
            if (rawSrc !== '') {
              const imgPath = resolveZipRelative(item.path, rawSrc)
              const dataUrl = extractRasterDataUrl(buf, entries, imgPath, zipBudget, imageBudget)
              if (dataUrl) {
                flush(abort)
                blocks.push({ type: 'image', src: dataUrl, alt: attrLocalOf(attrs, 'alt') ?? '' })
                if (blocks.length >= MAX_DOC_BLOCKS) { textBudget.truncated = true; abort() }
              }
            }
          }
        },
        onText(text) {
          if (!inBody || skipDepth > 0 || !blockTag) return
          const normalized = codeDepth > 0 ? text : text.replace(/\s+/g, ' ')
          if (normalized === '' || (normalized === ' ' && runs.length === 0)) return
          const clipped = clipDocText(normalized, textBudget)
          if (!clipped) return
          const run = { text: clipped }
          if (boldDepth > 0) run.bold = true
          if (italicDepth > 0) run.italic = true
          if (codeDepth > 0) run.code = true
          const checkedHref = chargeLinkUrl(href, linkBudget)
          if (checkedHref) run.href = checkedHref
          runs.push(run)
        },
        onClose(tag, _node, abort) {
          const lower = tag.toLowerCase()
          if (skipDepth > 0) { skipDepth -= 1; return }
          if (lower === 'body') { flush(abort); inBody = false; return }
          if (!inBody) return
          if (lower === 'strong' || lower === 'b') boldDepth = Math.max(0, boldDepth - 1)
          else if (lower === 'em' || lower === 'i') italicDepth = Math.max(0, italicDepth - 1)
          else if (lower === 'code' || lower === 'tt' || lower === 'pre') codeDepth = Math.max(0, codeDepth - 1)
          else if (lower === 'a') href = ''
          if (/^h[1-6]$/.test(lower) || lower === 'p' || lower === 'pre' || lower === 'blockquote' || lower === 'li') {
            flush(abort)
          }
        },
      }, { htmlEntities: true })
    } catch {
      // Skip malformed HTML chapter without failing the whole book.
    }
  }

  return {
    kind: 'document',
    format: 'epub',
    ...(title.trim() ? { title: title.trim() } : {}),
    ...(author.trim() ? { author: author.trim() } : {}),
    blocks,
    truncated: textBudget.truncated,
  }
}

// ---- PPTX parser ----

function parsePptxNotes(xmlText, textBudget) {
  const paras = []
  let inSp = false
  let curText = ''
  let inT = false
  let skipShape = false

  parseStrictXml(xmlText, {
    onOpen(tag, attrs) {
      if (tag === 'sp') {
        inSp = true
        skipShape = false
      } else if (inSp && tag === 'ph') {
        const type = attrOf(attrs, 'type') ?? ''
        if (type === 'sldImg' || type === 'sldNum' || type === 'ftr' || type === 'hdr' || type === 'dt') skipShape = true
      } else if (inSp && !skipShape && tag === 'p') {
        curText = ''
      } else if (inSp && !skipShape && tag === 't') {
        inT = true
      }
    },
    onText(text) {
      if (inSp && !skipShape && inT) curText += text
    },
    onClose(tag) {
      if (tag === 't') inT = false
      else if (tag === 'p' && inSp && !skipShape) {
        const clean = curText.trim()
        if (clean && !/^\d+$/.test(clean)) paras.push(clipDocText(clean, textBudget))
        curText = ''
      } else if (tag === 'sp') {
        inSp = false
        skipShape = false
      }
    },
  })
  return paras.filter(Boolean).join('\n')
}

function parsePptxSlide(xmlText, slidePath, rels, buf, entries, zipBudget, textBudget, imageBudget) {
  let title = ''
  const items = []
  const images = []
  let hidden = false

  let inSp = false
  let phType = ''
  let inTxBody = false
  let inPara = false
  let paraLvl = 0
  let paraRuns = []
  let inRun = false
  let inT = false
  let runFmt = {}
  let runText = ''

  let inTbl = false
  let curTable = null
  let curRow = null
  let curCellText = ''
  let inTc = false

  const flushRun = () => {
    if (!inRun) return
    if (runText !== '') {
      const clipped = clipDocText(runText, textBudget)
      if (clipped !== '') paraRuns.push({ text: clipped, ...runFmt })
    }
    runText = ''
  }

  parseStrictXml(xmlText, {
    onOpen(tag, attrs) {
      if (tag === 'sld') {
        if (attrOf(attrs, 'show') === '0') hidden = true
        return
      }
      if (tag === 'tbl') {
        inTbl = true
        curTable = []
        return
      }
      if (inTbl) {
        if (tag === 'tr' && curTable.length < MAX_TABLE_ROWS) curRow = []
        else if (tag === 'tc' && curRow && curRow.length < MAX_TABLE_COLS) { inTc = true; curCellText = '' }
        else if (inTc && tag === 't') inT = true
        return
      }
      if (tag === 'sp') {
        inSp = true
        phType = ''
        return
      }
      if (inSp && tag === 'ph') {
        phType = attrOf(attrs, 'type') ?? 'body'
        return
      }
      if (inSp && tag === 'txBody') { inTxBody = true; return }
      if (inTxBody && tag === 'p') {
        inPara = true
        paraLvl = 0
        paraRuns = []
        return
      }
      if (inPara && tag === 'pPr') {
        paraLvl = Math.min(4, Math.max(0, Number(attrOf(attrs, 'lvl') ?? '0') || 0))
        return
      }
      if (inPara && tag === 'r') {
        inRun = true
        inT = false
        runFmt = {}
        runText = ''
        return
      }
      if (inRun && tag === 'rPr') {
        if (attrOf(attrs, 'b') === '1') runFmt.bold = true
        if (attrOf(attrs, 'i') === '1') runFmt.italic = true
        if (attrOf(attrs, 'u') && attrOf(attrs, 'u') !== 'none') runFmt.underline = true
        if (attrOf(attrs, 'strike') && attrOf(attrs, 'strike') !== 'noStrike') runFmt.strike = true
        return
      }
      if (inRun && tag === 't') { inT = true; return }
      if (inPara && tag === 'br') { paraRuns.push({ text: '\n' }); return }
      if (tag === 'blip') {
        const rId = relAttrOf(attrs, 'embed')
        const rel = rId ? rels.get(rId) : null
        if (rel && rel.mode !== 'External' && rel.target) {
          const src = extractRasterDataUrl(buf, entries, rel.target, zipBudget, imageBudget)
          if (src) images.push({ src, alt: posix.basename(rel.target) })
        }
      }
    },
    onText(text) {
      if (inTbl && inTc && inT) curCellText += text
      else if (inTxBody && inPara && inRun && inT) runText += text
    },
    onClose(tag) {
      if (inTbl) {
        if (tag === 't') inT = false
        else if (tag === 'tc' && inTc) {
          curRow?.push(clipDocText(curCellText.trim(), textBudget))
          inTc = false
        } else if (tag === 'tr' && curRow) {
          if (curRow.length > 0) curTable.push(curRow)
          curRow = null
        } else if (tag === 'tbl') {
          if (curTable && curTable.length > 0) items.push({ type: 'table', rows: curTable })
          curTable = null
          inTbl = false
        }
        return
      }
      if (tag === 't') inT = false
      else if (tag === 'r') { flushRun(); inRun = false }
      else if (tag === 'p' && inPara) {
        flushRun()
        const runs = mergeAdjacentRuns(paraRuns)
        const plain = runs.map(r => r.text).join('').trim()
        if (plain !== '') {
          if ((phType === 'title' || phType === 'ctrTitle') && !title) {
            title = plain
          } else if (phType === 'subTitle') {
            items.push({ type: 'subtitle', runs })
          } else if (phType !== 'sldNum' && phType !== 'ftr' && phType !== 'dt') {
            items.push({ type: 'text', level: paraLvl, runs })
          }
        }
        inPara = false
        paraRuns = []
      } else if (tag === 'txBody') { inTxBody = false }
      else if (tag === 'sp') { inSp = false; phType = '' }
    },
  })

  let notes = ''
  for (const rel of rels.values()) {
    if (rel.type.endsWith('/notesSlide') && rel.target && entries.has(rel.target)) {
      try {
        notes = parsePptxNotes(readZipEntryText(buf, entries.get(rel.target), zipBudget), textBudget)
      } catch { /* ignore broken notes */ }
      break
    }
  }

  return {
    title,
    hidden,
    items,
    images,
    ...(notes ? { notes } : {}),
  }
}

/**
 * Pure-JS streaming parser for PowerPoint (`.pptx`) files producing PresentationPreview slides.
 */
export function parsePptxBuffer(buf) {
  const entries = readZipDirectory(buf, MAX_ENTRY_BYTES)
  const presEntry = entries.get('ppt/presentation.xml')
  if (!presEntry) throw new Error('Presentation (ppt/presentation.xml) is missing')

  const zipBudget = { inflated: 0, maxTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES }
  const textBudget = { usedChars: 0, maxChars: MAX_SLIDE_TEXT_CHARS, truncated: false }
  const imageBudget = { count: 0, maxCount: MAX_SLIDE_IMAGES, bytes: 0, maxBytes: MAX_DOC_IMAGE_BYTES }

  const presXml = readZipEntryText(buf, presEntry, zipBudget)
  const presRelsEntry = entries.get('ppt/_rels/presentation.xml.rels')
  const presRels = presRelsEntry ? parseOoxmlRels(readZipEntryText(buf, presRelsEntry, zipBudget), 'ppt/presentation.xml') : new Map()

  let cx = 12192000
  let cy = 6858000
  const slideParts = []
  parseStrictXml(presXml, {
    onOpen(tag, attrs) {
      if (tag === 'sldSz') {
        const w = Number(attrOf(attrs, 'cx'))
        const ht = Number(attrOf(attrs, 'cy'))
        if (Number.isFinite(w) && w > 0 && Number.isFinite(ht) && ht > 0) { cx = w; cy = ht }
      } else if (tag === 'sldId') {
        const rId = relAttrOf(attrs, 'id')
        const rel = rId ? presRels.get(rId) : null
        if (rel?.target) slideParts.push(rel.target)
      }
    },
  })

  const totalSlides = slideParts.length
  const slides = []
  const limit = Math.min(totalSlides, MAX_SLIDES)
  for (let i = 0; i < limit; i += 1) {
    if (textBudget.truncated) break
    const slidePath = slideParts[i]
    const entry = entries.get(slidePath)
    if (!entry || entry.isDir || entry.oversized) continue
    const slideXml = readZipEntryText(buf, entry, zipBudget)
    const relsEntry = entries.get(relsPathFor(slidePath))
    const slideRels = relsEntry ? parseOoxmlRels(readZipEntryText(buf, relsEntry, zipBudget), slidePath) : new Map()
    const parsed = parsePptxSlide(slideXml, slidePath, slideRels, buf, entries, zipBudget, textBudget, imageBudget)
    slides.push({ index: i + 1, ...parsed })
  }

  return {
    kind: 'presentation',
    format: 'pptx',
    aspectRatio: +(cx / cy).toFixed(4),
    totalSlides,
    truncated: totalSlides > MAX_SLIDES || textBudget.truncated,
    slides,
  }
}

// ---- ODP parser ----

/**
 * Pure-JS streaming parser for OpenDocument Presentation (`.odp`) files.
 */
export function parseOdpBuffer(buf) {
  const entries = readZipDirectory(buf, MAX_ENTRY_BYTES)
  const contentEntry = entries.get('content.xml')
  if (!contentEntry) throw new Error('OpenDocument content.xml is missing')

  const zipBudget = { inflated: 0, maxTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES }
  const textBudget = { usedChars: 0, maxChars: MAX_SLIDE_TEXT_CHARS, truncated: false }
  const imageBudget = { count: 0, maxCount: MAX_SLIDE_IMAGES, bytes: 0, maxBytes: MAX_DOC_IMAGE_BYTES }

  const contentXml = readZipEntryText(buf, contentEntry, zipBudget)
  const slides = []
  let totalSlides = 0
  let curSlide = null
  let inNotes = false
  let frameClass = ''
  let listDepth = 0
  let inPara = false
  let paraText = ''
  let notesParts = []
  let inTable = false
  let curTable = null
  let curRow = null
  let curCellText = ''
  let inCell = false

  parseStrictXml(contentXml, {
    onOpen(tag, attrs) {
      if (tag === 'page') {
        totalSlides += 1
        if (slides.length < MAX_SLIDES && !textBudget.truncated) {
          curSlide = { index: totalSlides, title: '', hidden: false, items: [], images: [] }
          notesParts = []
        } else {
          curSlide = null
        }
        return
      }
      if (!curSlide) return
      if (tag === 'notes') { inNotes = true; return }
      if (tag === 'frame') { frameClass = attrLocalOf(attrs, 'class') ?? ''; return }
      if (tag === 'list') { listDepth += 1; return }
      if (tag === 'table' && !inNotes) { inTable = true; curTable = []; return }
      if (inTable) {
        if (tag === 'table-row' && curTable.length < MAX_TABLE_ROWS) curRow = []
        else if (tag === 'table-cell' && curRow && curRow.length < MAX_TABLE_COLS) { inCell = true; curCellText = '' }
        return
      }
      if (tag === 'p' || tag === 'h') { inPara = true; paraText = ''; return }
      if (tag === 'image' && !inNotes) {
        const href = attrLocalOf(attrs, 'href') ?? ''
        const member = resolveZipRelative('content.xml', href)
        const src = extractRasterDataUrl(buf, entries, member, zipBudget, imageBudget)
        if (src) curSlide.images.push({ src, alt: posix.basename(member) })
      }
    },
    onText(text) {
      if (!curSlide) return
      if (inTable && inCell) curCellText += text
      else if (inPara) paraText += text
    },
    onClose(tag) {
      if (!curSlide) return
      if (inTable) {
        if (tag === 'table-cell' && inCell) {
          curRow?.push(clipDocText(curCellText.trim(), textBudget))
          inCell = false
        } else if (tag === 'table-row' && curRow) {
          if (curRow.length > 0) curTable.push(curRow)
          curRow = null
        } else if (tag === 'table') {
          if (curTable && curTable.length > 0) curSlide.items.push({ type: 'table', rows: curTable })
          curTable = null
          inTable = false
        }
        return
      }
      if ((tag === 'p' || tag === 'h') && inPara) {
        const clean = clipDocText(paraText.trim(), textBudget)
        if (clean) {
          if (inNotes) {
            notesParts.push(clean)
          } else if (frameClass === 'title' && !curSlide.title) {
            curSlide.title = clean
          } else if (frameClass === 'subtitle') {
            curSlide.items.push({ type: 'subtitle', runs: [{ text: clean }] })
          } else {
            curSlide.items.push({ type: 'text', level: Math.max(0, listDepth - 1), runs: [{ text: clean }] })
          }
        }
        inPara = false
        paraText = ''
      } else if (tag === 'list') { listDepth = Math.max(0, listDepth - 1) }
      else if (tag === 'frame') { frameClass = '' }
      else if (tag === 'notes') { inNotes = false }
      else if (tag === 'page') {
        if (notesParts.length > 0) curSlide.notes = notesParts.join('\n')
        slides.push(curSlide)
        curSlide = null
      }
    },
  })

  return {
    kind: 'presentation',
    format: 'odp',
    aspectRatio: 16 / 9,
    totalSlides,
    truncated: totalSlides > MAX_SLIDES || textBudget.truncated,
    slides,
  }
}

// ---- ODS parser (outputs exact SpreadsheetPreview shape) ----

function clipSheetText(raw, textBudget) {
  let text = String(raw ?? '')
  let clipped = false
  if (text.length > MAX_CELL_TEXT_CHARS) {
    text = `${text.slice(0, MAX_CELL_TEXT_CHARS)}…`
    clipped = true
  }
  const remaining = textBudget.maxChars - textBudget.usedChars
  if (remaining <= 0) return { text: '', clipped: true, exhausted: true }
  if (text.length > remaining) {
    text = `${text.slice(0, Math.max(0, remaining - 1))}…`
    textBudget.usedChars = textBudget.maxChars
    return { text, clipped: true, exhausted: true }
  }
  textBudget.usedChars += text.length
  return { text, clipped, exhausted: false }
}

/**
 * Pure-JS streaming parser for OpenDocument Spreadsheet (`.ods`) files.
 * Returns the exact multi-sheet shape consumed by `SpreadsheetPreview`.
 */
export function parseOdsBuffer(buf) {
  const entries = readZipDirectory(buf, MAX_ENTRY_BYTES)
  const contentEntry = entries.get('content.xml')
  if (!contentEntry) throw new Error('OpenDocument content.xml is missing')

  const zipBudget = { inflated: 0, maxTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES }
  const textBudget = { usedChars: 0, maxChars: MAX_WORKBOOK_TEXT_CHARS }
  const contentXml = readZipEntryText(buf, contentEntry, zipBudget)

  const sheets = []
  let totalSheets = 0
  let totalFormulaCount = 0
  let truncatedText = false

  let curSheet = null
  let inRow = false
  let rowRepeat = 1
  let curRowCells = null
  let curColIdx = 0

  let inCell = false
  let cellColRepeat = 1
  let cellColSpan = 1
  let cellRowSpan = 1
  let cellValueType = ''
  let cellRawValue = ''
  let cellFormula = ''
  let cellParagraphs = []
  let inP = false
  let pText = ''

  const finishSheet = () => {
    if (!curSheet) return
    const populatedRows = curSheet.maxSeenRow + 1
    const populatedCols = curSheet.maxSeenCol + 1
    const visibleRows = Math.min(populatedRows, MAX_ODS_ROWS)
    const visibleCols = Math.min(populatedCols, MAX_ODS_COLS)
    const rows = []
    for (let r = 0; r < visibleRows; r += 1) {
      const map = curSheet.rowsMap.get(r)
      const arr = Array.from({ length: visibleCols }, (_, c) => map?.get(c) ?? null)
      rows.push(arr)
    }
    const merges = curSheet.merges
      .filter(m => m.r1 < visibleRows && m.c1 < visibleCols)
      .map(m => ({ r1: m.r1, c1: m.c1, r2: Math.min(m.r2, visibleRows - 1), c2: Math.min(m.c2, visibleCols - 1) }))
    sheets.push({
      name: curSheet.name,
      state: 'visible',
      rows,
      rowCount: visibleRows,
      colCount: visibleCols,
      totalRows: Math.max(populatedRows, visibleRows),
      totalCols: Math.max(populatedCols, visibleCols),
      truncatedRows: curSheet.truncatedRows || populatedRows > MAX_ODS_ROWS,
      truncatedCols: curSheet.truncatedCols || populatedCols > MAX_ODS_COLS,
      truncatedText: curSheet.truncatedText,
      truncatedBySize: false,
      merges,
      formulaCount: curSheet.formulaCount,
      unsupported: [],
    })
    curSheet = null
  }

  parseStrictXml(contentXml, {
    onOpen(tag, attrs) {
      if (tag === 'table') {
        totalSheets += 1
        if (sheets.length < MAX_ODS_SHEETS && textBudget.usedChars < textBudget.maxChars) {
          curSheet = {
            name: attrLocalOf(attrs, 'name') || `Sheet ${totalSheets}`,
            rowsMap: new Map(),
            merges: [],
            rowIdx: 0,
            maxSeenRow: -1,
            maxSeenCol: -1,
            truncatedRows: false,
            truncatedCols: false,
            truncatedText: false,
            formulaCount: 0,
          }
        } else {
          curSheet = null
        }
        return
      }
      if (!curSheet) return
      if (tag === 'table-row') {
        inRow = true
        rowRepeat = Math.max(1, Number(attrLocalOf(attrs, 'number-rows-repeated') ?? '1') || 1)
        curRowCells = new Map()
        curColIdx = 0
        return
      }
      if (inRow && (tag === 'table-cell' || tag === 'covered-table-cell')) {
        const rep = Math.max(1, Number(attrLocalOf(attrs, 'number-columns-repeated') ?? '1') || 1)
        if (tag === 'covered-table-cell') {
          curColIdx += rep
          return
        }
        inCell = true
        cellColRepeat = rep
        cellColSpan = Math.max(1, Number(attrLocalOf(attrs, 'number-columns-spanned') ?? '1') || 1)
        cellRowSpan = Math.max(1, Number(attrLocalOf(attrs, 'number-rows-spanned') ?? '1') || 1)
        cellValueType = attrLocalOf(attrs, 'value-type') ?? ''
        cellRawValue = attrLocalOf(attrs, 'value') ?? attrLocalOf(attrs, 'date-value') ?? attrLocalOf(attrs, 'boolean-value') ?? ''
        const rawFormula = attrLocalOf(attrs, 'formula') ?? ''
        const strippedFormula = rawFormula.replace(/^[a-z]+:/i, '')
        cellFormula = strippedFormula.length > MAX_ODS_FORMULA_CHARS
          ? `${strippedFormula.slice(0, MAX_ODS_FORMULA_CHARS)}…`
          : strippedFormula
        cellParagraphs = []
        return
      }
      if (inCell && tag === 'p') { inP = true; pText = '' }
    },
    onText(text) {
      if (inCell && inP) pText += text
    },
    onClose(tag) {
      if (!curSheet) return
      if (tag === 'p' && inP) {
        cellParagraphs.push(pText)
        inP = false
        pText = ''
        return
      }
      if (tag === 'table-cell' && inCell) {
        inCell = false
        const display = cellParagraphs.join('\n') || cellRawValue
        const hasFormula = cellFormula !== ''
        const hasContent = display !== '' || hasFormula
        if (hasContent) {
          if (hasFormula) {
            curSheet.formulaCount += 1
            totalFormulaCount += 1
          }
          const isNum = cellValueType === 'float' || cellValueType === 'percentage' || cellValueType === 'currency'
          const repeatCap = Math.min(cellColRepeat, Math.max(1, MAX_ODS_COLS - curColIdx + 1))
          const lastCol = curColIdx + cellColRepeat - 1
          if (lastCol > curSheet.maxSeenCol) curSheet.maxSeenCol = lastCol
          if (lastCol >= MAX_ODS_COLS) curSheet.truncatedCols = true
          for (let offset = 0; offset < repeatCap; offset += 1) {
            const c = curColIdx + offset
            if (c >= MAX_ODS_COLS) break
            const clip = clipSheetText(display, textBudget)
            if (clip.clipped) { curSheet.truncatedText = true; truncatedText = true }
            const obj = { v: clip.text }
            if (isNum) obj.num = true
            if (hasFormula) {
              const rawF = cellFormula.startsWith('=') ? cellFormula : `=${cellFormula}`
              const fClip = clipSheetText(rawF, textBudget)
              if (fClip.clipped) { curSheet.truncatedText = true; truncatedText = true }
              if (fClip.text) obj.f = fClip.text
            }
            curRowCells.set(c, { obj, colSpan: cellColSpan, rowSpan: cellRowSpan })
            if (clip.exhausted) break
          }
        }
        curColIdx += cellColRepeat
        return
      }
      if (tag === 'table-row' && inRow) {
        inRow = false
        if (curRowCells.size > 0) {
          const lastRow = curSheet.rowIdx + rowRepeat - 1
          if (lastRow >= MAX_ODS_ROWS) curSheet.truncatedRows = true
          const effectiveRepeat = Math.min(rowRepeat, Math.max(0, MAX_ODS_ROWS - curSheet.rowIdx))
          let rowChars = 0
          for (const info of curRowCells.values()) {
            rowChars += (info.obj.v?.length ?? 0) + (info.obj.f?.length ?? 0)
          }
          for (let rOff = 0; rOff < effectiveRepeat; rOff += 1) {
            if (rOff > 0) {
              if (textBudget.usedChars + rowChars > textBudget.maxChars) {
                curSheet.truncatedText = true
                truncatedText = true
                break
              }
              textBudget.usedChars += rowChars
            }
            const r = curSheet.rowIdx + rOff
            if (r > curSheet.maxSeenRow) curSheet.maxSeenRow = r
            const map = new Map()
            for (const [c, info] of curRowCells.entries()) {
              map.set(c, info.obj)
              if ((info.colSpan > 1 || info.rowSpan > 1) && curSheet.merges.length < MAX_MERGES_PER_SHEET) {
                curSheet.merges.push({ r1: r, c1: c, r2: r + info.rowSpan - 1, c2: c + info.colSpan - 1 })
              }
            }
            curSheet.rowsMap.set(r, map)
          }
        }
        curSheet.rowIdx += rowRepeat
        curRowCells = null
        return
      }
      if (tag === 'table') finishSheet()
    },
  })

  if (sheets.length === 0) throw new Error('No readable sheets found in spreadsheet')
  return {
    sheets,
    totalSheets,
    truncatedSheets: totalSheets > MAX_ODS_SHEETS,
    truncatedText,
    hints: {
      hasFormulas: totalFormulaCount > 0,
      formulaCount: totalFormulaCount,
      unsupported: [],
    },
  }
}

// ---- Jupyter Notebook (.ipynb) parser ----

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g

function joinNotebookSource(source) {
  if (typeof source === 'string') return source
  if (Array.isArray(source)) return source.map(s => String(s ?? '')).join('')
  return ''
}

function normalizeNotebookOutput(raw, textBudget, imageBudget) {
  if (!raw || typeof raw !== 'object') return null
  const outType = String(raw.output_type ?? '')
  if (outType === 'stream') {
    const text = clipDocText(joinNotebookSource(raw.text).replace(ANSI_ESCAPE_RE, ''), textBudget)
    return text ? { type: 'stream', name: raw.name === 'stderr' ? 'stderr' : 'stdout', text } : null
  }
  if (outType === 'error') {
    const trace = Array.isArray(raw.traceback)
      ? raw.traceback.map(line => String(line ?? '').replace(ANSI_ESCAPE_RE, '')).join('\n')
      : `${raw.ename ?? 'Error'}: ${raw.evalue ?? ''}`
    return {
      type: 'error',
      ename: clipDocText(String(raw.ename ?? 'Error').slice(0, 200), textBudget),
      evalue: clipDocText(String(raw.evalue ?? '').slice(0, 1000), textBudget),
      traceback: clipDocText(trace, textBudget),
    }
  }
  if (outType === 'execute_result' || outType === 'display_data') {
    const data = raw.data && typeof raw.data === 'object' ? raw.data : null
    if (!data) return null
    for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
      if (data[mime]) {
        const b64 = joinNotebookSource(data[mime]).replace(/\s+/g, '')
        const byteEstimate = Math.floor((b64.length * 3) / 4)
        if (b64 && /^[A-Za-z0-9+/=]+$/.test(b64) && byteEstimate <= MAX_DOC_SINGLE_IMAGE_BYTES && imageBudget.bytes + byteEstimate <= imageBudget.maxBytes) {
          imageBudget.bytes += byteEstimate
          return { type: 'image', mime, src: `data:${mime};base64,${b64}` }
        }
      }
    }
    if (data['image/svg+xml']) {
      const svg = joinNotebookSource(data['image/svg+xml'])
      const svgBytes = Buffer.byteLength(svg, 'utf8')
      if (svg && svgBytes <= MAX_DOC_SINGLE_IMAGE_BYTES && imageBudget.bytes + svgBytes <= imageBudget.maxBytes) {
        imageBudget.bytes += svgBytes
        return { type: 'image', mime: 'image/svg+xml', src: `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}` }
      }
    }
    if (data['text/html']) {
      const html = clipDocText(joinNotebookSource(data['text/html']), textBudget)
      if (html) return { type: 'html', html }
    }
    if (data['text/markdown']) {
      const md = clipDocText(joinNotebookSource(data['text/markdown']), textBudget)
      if (md) return { type: 'markdown', text: md }
    }
    if (data['text/plain']) {
      const text = clipDocText(joinNotebookSource(data['text/plain']).replace(ANSI_ESCAPE_RE, ''), textBudget)
      if (text) return { type: 'text', text }
    }
  }
  return null
}

/**
 * Pure-JS bounded parser for Jupyter Notebook (`.ipynb`) files.
 */
export function parseNotebookBuffer(buf) {
  const rawText = buf.toString('utf8')
  const parsed = JSON.parse(rawText)
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cells)) {
    throw new Error('Not a valid Jupyter Notebook')
  }

  const textBudget = { usedChars: 0, maxChars: MAX_NOTEBOOK_TEXT_CHARS, truncated: false }
  const imageBudget = { bytes: 0, maxBytes: MAX_NOTEBOOK_IMAGE_BYTES }
  const language = String(
    parsed.metadata?.language_info?.name
    ?? parsed.metadata?.kernelspec?.language
    ?? 'python',
  ).toLowerCase()
  const kernelName = String(
    parsed.metadata?.kernelspec?.display_name
    ?? parsed.metadata?.kernelspec?.name
    ?? '',
  )

  const totalCells = parsed.cells.length
  const cells = []
  const limit = Math.min(totalCells, MAX_NOTEBOOK_CELLS)
  for (let i = 0; i < limit; i += 1) {
    if (textBudget.truncated) break
    const cell = parsed.cells[i]
    if (!cell || typeof cell !== 'object') continue
    const cellType = cell.cell_type === 'markdown' || cell.cell_type === 'raw' ? cell.cell_type : 'code'
    const source = clipDocText(joinNotebookSource(cell.source), textBudget)
    const outputs = []
    if (cellType === 'code' && Array.isArray(cell.outputs)) {
      const outLimit = Math.min(cell.outputs.length, MAX_NOTEBOOK_OUTPUTS_PER_CELL)
      for (let j = 0; j < outLimit; j += 1) {
        if (textBudget.truncated) break
        const normalized = normalizeNotebookOutput(cell.outputs[j], textBudget, imageBudget)
        if (normalized) outputs.push(normalized)
      }
    }
    cells.push({
      type: cellType,
      source,
      ...(cellType === 'code' && Number.isInteger(cell.execution_count) ? { executionCount: cell.execution_count } : {}),
      ...(outputs.length > 0 ? { outputs } : {}),
    })
  }

  return {
    kind: 'notebook',
    language,
    ...(kernelName ? { kernelName } : {}),
    totalCells,
    truncated: totalCells > MAX_NOTEBOOK_CELLS || textBudget.truncated,
    cells,
  }
}

// ---- Email (.eml) parser ----

function formatMailAddress(addrObj) {
  if (!addrObj) return ''
  if (typeof addrObj.text === 'string' && addrObj.text.trim()) return addrObj.text.trim()
  if (Array.isArray(addrObj)) return addrObj.map(formatMailAddress).filter(Boolean).join(', ')
  if (Array.isArray(addrObj.value)) {
    return addrObj.value
      .map(v => (v.name ? `${v.name} <${v.address ?? ''}>` : (v.address ?? '')))
      .filter(Boolean)
      .join(', ')
  }
  return ''
}

/**
 * Parses an RFC 5322 `.eml` message buffer via `mailparser` into bounded EmailPreview data.
 */
export async function parseEmailBuffer(buf) {
  const { simpleParser } = await import('mailparser')
  const parsed = await simpleParser(buf, { skipImageLinks: true })
  const textBudget = { usedChars: 0, maxChars: MAX_EMAIL_TEXT_CHARS, truncated: false }
  const html = typeof parsed.html === 'string' ? clipDocText(parsed.html, textBudget) : ''
  const text = typeof parsed.text === 'string' ? clipDocText(parsed.text, textBudget) : ''
  const rawAttachments = Array.isArray(parsed.attachments) ? parsed.attachments : []
  const attachments = rawAttachments.slice(0, MAX_EMAIL_ATTACHMENTS).map(att => ({
    name: String(att.filename || 'attachment'),
    mime: String(att.contentType || 'application/octet-stream'),
    size: Number.isFinite(att.size) ? att.size : (Buffer.isBuffer(att.content) ? att.content.length : 0),
  }))

  return {
    kind: 'email',
    subject: String(parsed.subject ?? '').trim(),
    from: formatMailAddress(parsed.from),
    to: formatMailAddress(parsed.to),
    cc: formatMailAddress(parsed.cc),
    date: parsed.date instanceof Date && !Number.isNaN(parsed.date.getTime()) ? parsed.date.toISOString() : '',
    html,
    bodyText: text,
    attachments,
    truncated: textBudget.truncated || rawAttachments.length > MAX_EMAIL_ATTACHMENTS,
  }
}

// ---- SQLite (.sqlite / .sqlite3 / .db) parser ----

function isWithinAllowedRoots(realTarget, allowedRoots) {
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) return true
  return allowedRoots.some((root) => {
    const rel = relative(root, realTarget)
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
  })
}

async function readSafeRegularFileBounded(filePath, maxBytes, { allowedRoots, isProtectedData } = {}) {
  const openFlags = fsConstants.O_RDONLY
    | (fsConstants.O_NOFOLLOW ?? 0)
    | (fsConstants.O_NONBLOCK ?? 0)
  let handle = null
  try {
    const lst = await lstat(filePath)
    if (lst.isSymbolicLink() || !lst.isFile()) return { status: 'unsafe' }
    if (lst.size > maxBytes) return { status: 'too-large', size: lst.size }
    handle = await open(filePath, openFlags)
    const st = await handle.stat()
    if (!st.isFile()) return { status: 'unsafe' }
    if (st.size > maxBytes) return { status: 'too-large', size: st.size }
    const real = await realpath(filePath)
    if (!isWithinAllowedRoots(real, allowedRoots)) return { status: 'unsafe' }
    if (typeof isProtectedData === 'function' && await isProtectedData(real)) return { status: 'unsafe' }
    // Bind the validated canonical path to the already-opened file descriptor (dev + ino identity).
    const realSt = await stat(real)
    if (!realSt.isFile() || (st.ino !== 0 && (st.dev !== realSt.dev || st.ino !== realSt.ino))) {
      return { status: 'unsafe' }
    }
    const cap = Math.min(st.size, maxBytes)
    const buf = Buffer.allocUnsafe(cap)
    let filled = 0
    while (filled < cap) {
      const { bytesRead } = await handle.read(buf, filled, cap - filled, filled)
      if (bytesRead <= 0) break
      filled += bytesRead
    }
    return { status: 'ok', bytes: buf.subarray(0, filled) }
  } catch (err) {
    if (err?.code === 'ENOENT') return { status: 'missing' }
    return { status: 'unsafe' }
  } finally {
    await handle?.close?.().catch(() => {})
  }
}

function runSqliteWorker(openUri, { signal = null, timeoutMs = SQLITE_PREVIEW_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(Object.assign(new Error('SQLite preview aborted'), { code: 'bot/aborted' }))
      return
    }
    const worker = new Worker(new URL('./sqlite-preview-worker.js', import.meta.url), {
      workerData: {
        openUri,
        maxTables: MAX_SQLITE_TABLES,
        maxRows: MAX_SQLITE_ROWS,
        maxCols: MAX_SQLITE_COLS,
        maxCellChars: MAX_CELL_TEXT_CHARS,
        maxWorkbookTextChars: MAX_WORKBOOK_TEXT_CHARS,
      },
    })
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
    const finish = (err, val) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) rejectPromise(err)
      else resolvePromise(val)
    }
    const onAbort = () => {
      void worker.terminate().catch(() => {})
      finish(Object.assign(new Error('SQLite preview aborted'), { code: 'bot/aborted' }))
    }
    const timer = setTimeout(() => {
      void worker.terminate().catch(() => {})
      finish(new Error('SQLite preview timed out'))
    }, timeoutMs)
    signal?.addEventListener?.('abort', onAbort, { once: true })

    worker.once('message', (msg) => {
      void worker.terminate().catch(() => {})
      if (msg?.ok) finish(null, msg.result)
      else finish(new Error(msg?.error || 'Failed to read SQLite database'))
    })
    worker.once('error', (err) => {
      void worker.terminate().catch(() => {})
      finish(err)
    })
    worker.once('exit', (code) => {
      if (!settled && code !== 0) finish(new Error(`SQLite preview worker exited with code ${code}`))
    })
  })
}

/**
 * Strictly read-only, zero-workspace-mutation, timeout-bounded SQLite previewer running inside
 * an isolated Worker thread via Node 24's built-in `node:sqlite`.
 * Returns the multi-sheet `SpreadsheetPreview` shape with column header row + data rows per table.
 */
export async function parseSqliteFile(targetPath, fileSize = 0, { allowedRoots = null, isProtectedData = null, signal = null, timeoutMs = SQLITE_PREVIEW_TIMEOUT_MS, dbBytes = null, readSidecar = null } = {}) {
  if (fileSize > MAX_SQLITE_SNAPSHOT_BYTES) {
    throw Object.assign(new Error('SQLite database exceeds preview size limit'), { code: 'preview/too-large', maxBytes: MAX_SQLITE_SNAPSHOT_BYTES })
  }
  const canonicalRoots = (!dbBytes || typeof readSidecar !== 'function') && Array.isArray(allowedRoots)
    ? await Promise.all(allowedRoots.map(r => realpath(r).catch(() => r)))
    : null
  const dbRead = dbBytes
    ? (dbBytes.length > MAX_SQLITE_SNAPSHOT_BYTES ? { status: 'too-large' } : { status: 'ok', bytes: dbBytes })
    : await readSafeRegularFileBounded(targetPath, MAX_SQLITE_SNAPSHOT_BYTES, { allowedRoots: canonicalRoots, isProtectedData })
  if (dbRead.status === 'too-large') {
    throw Object.assign(new Error('SQLite database exceeds preview size limit'), { code: 'preview/too-large', maxBytes: MAX_SQLITE_SNAPSHOT_BYTES })
  }
  if (dbRead.status !== 'ok') {
    throw new Error('SQLite database cannot be verified safely for preview')
  }

  const readSidecarFile = typeof readSidecar === 'function'
    ? readSidecar
    : (sidePath, maxBytes) => readSafeRegularFileBounded(sidePath, maxBytes, { allowedRoots: canonicalRoots, isProtectedData })

  const remainingForWal = MAX_SQLITE_SNAPSHOT_BYTES - dbRead.bytes.length
  const walRead = await readSidecarFile(`${targetPath}-wal`, remainingForWal)
  if (walRead.status === 'too-large') {
    // Refuse to silently show stale pre-WAL main-file pages when an active WAL cannot fit in the snapshot budget.
    throw Object.assign(new Error('SQLite database with active WAL exceeds preview size limit'), { code: 'preview/too-large', maxBytes: MAX_SQLITE_SNAPSHOT_BYTES })
  }
  let shmBytes = null
  if (walRead.status === 'ok') {
    const remainingForShm = remainingForWal - walRead.bytes.length
    if (remainingForShm > 0) {
      const shmRead = await readSidecarFile(`${targetPath}-shm`, remainingForShm)
      if (shmRead.status === 'ok') shmBytes = shmRead.bytes
    }
  }

  // Always stage into a private ephemeral temp dir from already-verified descriptors so the
  // worker never re-opens any workspace path (zero TOCTOU, zero workspace side-effects).
  const stageDir = await mkdtemp(join(tmpdir(), 'dsb-sqlite-'))
  try {
    const stagedDb = join(stageDir, basename(targetPath) || 'preview.sqlite')
    await writeFile(stagedDb, dbRead.bytes)
    if (walRead.status === 'ok') {
      await writeFile(`${stagedDb}-wal`, walRead.bytes)
      if (shmBytes !== null) await writeFile(`${stagedDb}-shm`, shmBytes)
    }
    const openUri = walRead.status === 'ok'
      ? stagedDb
      : `${pathToFileURL(stagedDb).href}?mode=ro&immutable=1`
    return await runSqliteWorker(openUri, { signal, timeoutMs })
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {})
  }
}
