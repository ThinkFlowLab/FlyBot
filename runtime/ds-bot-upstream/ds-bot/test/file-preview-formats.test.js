import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { deflateRawSync, gzipSync } from 'node:zlib'
import { install as installFolders } from '../src/host/folders.js'
import {
  buildArchiveListing,
  buildHexPreview,
  decodeTextBytes,
  gunzipBounded,
  normalizeArchivePath,
  readTarDirectory,
  readZipDirectory,
  readZipEntryBuffer,
  sniffFileSignature,
} from '../src/host/preview-archive.js'
import {
  parseDocxBuffer,
  parseEmailBuffer,
  parseEpubBuffer,
  parseNotebookBuffer,
  parseOdpBuffer,
  parseOdsBuffer,
  parseOdtBuffer,
  parsePptxBuffer,
  parseRtfBuffer,
  parseSqliteFile,
} from '../src/host/preview-formats.js'
import { install as installWorkspacePanel } from '../src/host/workspace-panel.js'
import { parseXlsxBuffer } from '../src/host/xlsx-preview.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2m8AAAAASUVORK5CYII=',
  'base64',
)

function createRuntime(rootDir, { dshHome, extraRt } = {}) {
  const botMap = { b1: { id: 'b1', name: 'Chief', sessionId: 'b1' } }
  const chatMap = new Map([['b1', 'b1']])
  const ctx = {
    get: () => undefined,
    workspaceRegistry: {
      get: id => (id === 'ws-1' ? { id: 'ws-1', path: rootDir, title: 'Team' } : undefined),
      list: () => [{ id: 'ws-1', path: rootDir, title: 'Team' }],
    },
    sessions: { get: () => undefined },
    on: () => () => {},
    effect: () => () => {},
    connection: { fetch: { register: () => () => {} } },
  }
  const rt = {
    ctx,
    config: {},
    dshHome: dshHome ?? mkdtempSync(join(tmpdir(), 'dsb-preview-dsh-')),
    home: join(dshHome ?? tmpdir(), 'bot'),
    state: { revision: 1, workspaceId: 'ws-1', bots: botMap, rooms: {} },
    load: async () => {},
    onSaved: () => () => {},
    botOf: id => botMap[id],
    selfOf: id => chatMap.get(id),
    chatOwners: chatMap,
    roomOf: () => undefined,
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    publishFeed: () => {},
    publishLocalFeed: () => {},
    ...(extraRt ?? {}),
  }
  installFolders(rt)
  installWorkspacePanel(rt)
  return { rt }
}

/**
 * Builds a valid ZIP buffer. Supports store/deflate, custom flags, raw filename bytes, and ZIP64 EOCD/extra.
 */
function buildZip(entries, { zip64 = false } = {}) {
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const spec of Array.isArray(entries) ? entries : Object.entries(entries).map(([name, data]) => ({ name, data }))) {
    const nameBuf = Buffer.isBuffer(spec.nameBytes) ? spec.nameBytes : Buffer.from(spec.name, 'utf8')
    const raw = Buffer.isBuffer(spec.data) ? spec.data : Buffer.from(String(spec.data ?? ''), 'utf8')
    const method = spec.method ?? 8
    const comp = method === 8 ? deflateRawSync(raw) : raw
    const flags = spec.flags ?? (Buffer.isBuffer(spec.nameBytes) ? 0 : 0x0800)

    let localExtra = Buffer.alloc(0)
    let cdExtra = Buffer.alloc(0)
    let lhComp = comp.length
    let lhUncomp = raw.length
    let cdComp = comp.length
    let cdUncomp = raw.length
    let cdOffset = offset

    if (zip64) {
      localExtra = Buffer.alloc(20)
      localExtra.writeUInt16LE(0x0001, 0)
      localExtra.writeUInt16LE(16, 2)
      localExtra.writeBigUInt64LE(BigInt(raw.length), 4)
      localExtra.writeBigUInt64LE(BigInt(comp.length), 12)
      lhComp = 0xffffffff
      lhUncomp = 0xffffffff

      cdExtra = Buffer.alloc(28)
      cdExtra.writeUInt16LE(0x0001, 0)
      cdExtra.writeUInt16LE(24, 2)
      cdExtra.writeBigUInt64LE(BigInt(raw.length), 4)
      cdExtra.writeBigUInt64LE(BigInt(comp.length), 12)
      cdExtra.writeBigUInt64LE(BigInt(offset), 20)
      cdComp = 0xffffffff
      cdUncomp = 0xffffffff
      cdOffset = 0xffffffff
    }

    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(zip64 ? 45 : 20, 4)
    lh.writeUInt16LE(flags, 6)
    lh.writeUInt16LE(method, 8)
    lh.writeUInt16LE(0, 10)
    lh.writeUInt16LE(0x5821, 12) // DOS date 2024-01-01
    lh.writeUInt32LE(0, 14)
    lh.writeUInt32LE(lhComp, 18)
    lh.writeUInt32LE(lhUncomp, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    lh.writeUInt16LE(localExtra.length, 28)

    localParts.push(lh, nameBuf, localExtra, comp)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(zip64 ? 45 : 20, 4)
    cd.writeUInt16LE(zip64 ? 45 : 20, 6)
    cd.writeUInt16LE(flags, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0x5821, 14)
    cd.writeUInt32LE(0, 16)
    cd.writeUInt32LE(cdComp, 20)
    cd.writeUInt32LE(cdUncomp, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(cdExtra.length, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(cdOffset, 42)

    centralParts.push(cd, nameBuf, cdExtra)
    offset += lh.length + nameBuf.length + localExtra.length + comp.length
  }

  const cdBuf = Buffer.concat(centralParts)
  const count = Array.isArray(entries) ? entries.length : Object.keys(entries).length
  const parts = [...localParts, cdBuf]

  if (zip64) {
    const z64EocdOffset = offset + cdBuf.length
    const z64Eocd = Buffer.alloc(56)
    z64Eocd.writeUInt32LE(0x06064b50, 0)
    z64Eocd.writeBigUInt64LE(44n, 4)
    z64Eocd.writeUInt16LE(45, 12)
    z64Eocd.writeUInt16LE(45, 14)
    z64Eocd.writeUInt32LE(0, 16)
    z64Eocd.writeUInt32LE(0, 20)
    z64Eocd.writeBigUInt64LE(BigInt(count), 24)
    z64Eocd.writeBigUInt64LE(BigInt(count), 32)
    z64Eocd.writeBigUInt64LE(BigInt(cdBuf.length), 40)
    z64Eocd.writeBigUInt64LE(BigInt(offset), 48)

    const z64Loc = Buffer.alloc(20)
    z64Loc.writeUInt32LE(0x07064b50, 0)
    z64Loc.writeUInt32LE(0, 4)
    z64Loc.writeBigUInt64LE(BigInt(z64EocdOffset), 8)
    z64Loc.writeUInt32LE(1, 16)

    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(0xffff, 8)
    eocd.writeUInt16LE(0xffff, 10)
    eocd.writeUInt32LE(0xffffffff, 12)
    eocd.writeUInt32LE(0xffffffff, 16)
    parts.push(z64Eocd, z64Loc, eocd)
  } else {
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(count, 8)
    eocd.writeUInt16LE(count, 10)
    eocd.writeUInt32LE(cdBuf.length, 12)
    eocd.writeUInt32LE(offset, 16)
    parts.push(eocd)
  }
  return Buffer.concat(parts)
}

function tarHeader({ name, size = 0, typeFlag = '0', mtime = 1700000000 }) {
  const hdr = Buffer.alloc(512)
  hdr.write(name.slice(0, 100), 0, 'utf8')
  hdr.write('0000644\0', 100, 'ascii')
  hdr.write('0000000\0', 108, 'ascii')
  hdr.write('0000000\0', 116, 'ascii')
  hdr.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
  hdr.write(`${mtime.toString(8).padStart(11, '0')}\0`, 136, 'ascii')
  hdr.fill(0x20, 148, 156)
  hdr.write(typeFlag, 156, 'ascii')
  hdr.write('ustar\0', 257, 'ascii')
  hdr.write('00', 263, 'ascii')
  let sum = 0
  for (let i = 0; i < 512; i += 1) sum += hdr[i]
  hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return hdr
}

function buildTar(entries) {
  const parts = []
  for (const item of entries) {
    const body = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ''), 'utf8')
    if (item.paxPath) {
      const rec = `path=${item.paxPath}\n`
      const lenStr = String(rec.length + String(rec.length).length + 2)
      let line = `${lenStr} ${rec}`
      while (Buffer.byteLength(line, 'utf8') !== Number.parseInt(line, 10)) {
        const nextLen = Buffer.byteLength(line, 'utf8')
        line = `${nextLen} ${rec}`
      }
      const paxBuf = Buffer.from(line, 'utf8')
      parts.push(tarHeader({ name: 'PaxHeaders/item', size: paxBuf.length, typeFlag: 'x' }), paxBuf)
      const pad = (512 - (paxBuf.length % 512)) % 512
      if (pad > 0) parts.push(Buffer.alloc(pad))
    } else if (item.gnuLongName) {
      const longBuf = Buffer.from(`${item.gnuLongName}\0`, 'utf8')
      parts.push(tarHeader({ name: '././@LongLink', size: longBuf.length, typeFlag: 'L' }), longBuf)
      const pad = (512 - (longBuf.length % 512)) % 512
      if (pad > 0) parts.push(Buffer.alloc(pad))
    }
    const typeFlag = item.isDir ? '5' : '0'
    const size = item.isDir ? 0 : body.length
    parts.push(tarHeader({ name: item.name, size, typeFlag }))
    if (!item.isDir && size > 0) {
      parts.push(body)
      const pad = (512 - (size % 512)) % 512
      if (pad > 0) parts.push(Buffer.alloc(pad))
    }
  }
  parts.push(Buffer.alloc(1024))
  return Buffer.concat(parts)
}

test('ZIP64, non-UTF-8 member names, zip-slip defense, and ZIP64 xlsx parsing', async () => {
  // 1. ZIP64 central directory and extra field reading
  const z64 = buildZip({ 'docs/readme.txt': 'hello zip64', 'data/num.json': '{"ok":true}' }, { zip64: true })
  const dir = readZipDirectory(z64)
  assert.equal(dir.size, 2)
  assert.equal(readZipEntryBuffer(z64, dir.get('docs/readme.txt')).toString('utf8'), 'hello zip64')
  const listing = buildArchiveListing(dir, { format: 'ZIP' })
  assert.equal(listing.kind, 'archive')
  assert.equal(listing.fileCount, 2)
  assert.equal(listing.entries[0].previewable, true)

  // 2. Non-UTF-8 GB18030 member filename (Windows-zipped Chinese name without UTF-8 flag)
  const gbkName = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x2e, 0x74, 0x78, 0x74]) // "中文.txt" in GBK
  const gbkZip = buildZip([{ nameBytes: gbkName, data: 'hello', flags: 0 }])
  const gbkDir = readZipDirectory(gbkZip)
  assert.ok(gbkDir.has('中文.txt'), `expected GB18030 member name to decode, got ${[...gbkDir.keys()]}`)

  // 3. Zip-slip rejection
  assert.throws(() => normalizeArchivePath('../etc/passwd'), /Unsafe archive member path/)
  assert.throws(() => normalizeArchivePath('/etc/passwd'), /Unsafe archive member path/)
  assert.throws(() => normalizeArchivePath('C:\\Windows\\win.ini'), /Unsafe archive member path/)
  assert.throws(() => normalizeArchivePath('foo\0bar.txt'), /Unsafe archive member path/)
  const hostileZip = buildZip({ '../escape.txt': 'bad' })
  assert.throws(() => readZipDirectory(hostileZip), /Unsafe archive member path/)

  // 4. Encrypted entry refused on extraction
  const encZip = buildZip([{ name: 'secret.txt', data: 'abc', flags: 0x0001 }])
  const encDir = readZipDirectory(encZip)
  assert.throws(() => readZipEntryBuffer(encZip, encDir.get('secret.txt')), /encrypted/i)

  // 5. ZIP64 .xlsx parses through parseXlsxBuffer
  const z64Xlsx = buildZip({
    'xl/workbook.xml': '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Z64" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>ZIP64 OK</t></is></c></row></sheetData></worksheet>',
  }, { zip64: true })
  const parsed = await parseXlsxBuffer(z64Xlsx)
  assert.equal(parsed.sheets[0].name, 'Z64')
  assert.equal(parsed.sheets[0].rows[0][0].v, 'ZIP64 OK')
})

test('TAR (ustar/PAX/GNU LongLink), TAR.GZ, single .gz decompression, and archiveEntry security', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-preview-arch-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-preview-arch-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  const longPath = 'nested/very/long/directory/structure/that/exceeds/standard/tar/limits/report-notes.md'
  const tarBuf = buildTar([
    { name: 'src/', isDir: true },
    { name: 'src/app.py', data: 'print("hello from tar")\n' },
    { name: 'short-placeholder', paxPath: 'pax/中文说明.txt', data: 'PAX UTF-8 content' },
    { name: 'truncated-name', gnuLongName: longPath, data: '# Long GNU Name' },
    { name: 'img.png', data: TINY_PNG },
  ])
  const entries = readTarDirectory(tarBuf)
  assert.ok(entries.has('src/app.py'))
  assert.ok(entries.has('pax/中文说明.txt'))
  assert.ok(entries.has(longPath))

  writeFileSync(join(workDir, 'bundle.tar.gz'), gzipSync(tarBuf))
  writeFileSync(join(workDir, 'archive.zip'), buildZip({ 'config.json': '{"env":"prod"}', 'icon.png': TINY_PNG }))
  writeFileSync(join(workDir, 'server.log.gz'), gzipSync(Buffer.from('INFO boot ok\nWARN slow query\n')))
  writeFileSync(join(workDir, 'metrics.csv.gz'), gzipSync(Buffer.from('metric,value\nlatency,42\n')))

  // Oversized gzip bounded decompression
  const bigGz = gzipSync(Buffer.alloc(200_000, 0x41))
  const bounded = await gunzipBounded(bigGz, 1024)
  assert.equal(bounded.bytes.length, 1024)
  assert.equal(bounded.truncated, true)

  const { rt } = createRuntime(workDir, { dshHome })

  // Listing tar.gz
  const tarList = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'bundle.tar.gz' })
  assert.equal(tarList.kind, 'archive')
  assert.equal(tarList.format, 'TAR.GZ')
  assert.equal(tarList.fileCount, 4)
  assert.equal(tarList.dirCount, 1)

  // Preview inner entry of tar.gz
  const pyEntry = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'bundle.tar.gz', archiveEntry: 'src/app.py' })
  assert.equal(pyEntry.kind, 'code')
  assert.equal(pyEntry.language, 'python')
  assert.equal(pyEntry.archiveEntry, 'src/app.py')
  assert.match(pyEntry.text, /hello from tar/)

  // Preview inner PNG of zip
  const imgEntry = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'archive.zip', archiveEntry: 'icon.png' })
  assert.equal(imgEntry.kind, 'image')
  assert.equal(imgEntry.mime, 'image/png')
  assert.equal(imgEntry.base64, TINY_PNG.toString('base64'))

  // Path traversal & missing archiveEntry must reject cleanly (never fall through to listing or outer hex)
  await assert.rejects(
    () => rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'archive.zip', archiveEntry: '../etc/passwd' }),
    err => err.code === 'bot/invalid',
  )
  await assert.rejects(
    () => rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'archive.zip', archiveEntry: 'does-not-exist.txt' }),
    err => err.code === 'bot/not-found',
  )

  // Single .gz transparent decompression
  const logGz = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'server.log.gz' })
  assert.equal(logGz.decompressedFrom, '.gz')
  assert.match(logGz.text, /INFO boot ok/)

  const csvGz = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'metrics.csv.gz' })
  assert.equal(csvGz.kind, 'table')
  assert.equal(csvGz.decompressedFrom, '.gz')
  assert.equal(csvGz.delimiter, ',')
})

test('Native document parsers (DOCX, ODT, RTF, EPUB) and LibreOffice fallback contract', async (t) => {
  // 1. DOCX with heading, runs, safe/unsafe links, list, table, image, footnote, comment
  const docxBuf = buildZip({
    'word/styles.xml': `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
    </w:styles>`,
    'word/numbering.xml': `<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>
      <w:num w:numId="5"><w:abstractNumId w:val="1"/></w:num>
    </w:numbering>`,
    'word/_rels/document.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>
      <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/pic.png"/>
    </Relationships>`,
    'word/media/pic.png': TINY_PNG,
    'word/footnotes.xml': `<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:footnote w:id="1"><w:p><w:r><w:t>Source note</w:t></w:r></w:p></w:footnote>
    </w:footnotes>`,
    'word/comments.xml': `<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:comment w:id="1" w:author="Alice"><w:p><w:r><w:t>Looks good</w:t></w:r></w:p></w:comment>
    </w:comments>`,
    'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly Plan</w:t></w:r></w:p>
        <w:p>
          <w:r><w:rPr><w:b/></w:rPr><w:t>Bold </w:t></w:r>
          <w:hyperlink r:id="rId1"><w:r><w:t>SafeLink</w:t></w:r></w:hyperlink>
          <w:hyperlink r:id="rId2"><w:r><w:t>UnsafeLink</w:t></w:r></w:hyperlink>
        </w:p>
        <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr><w:r><w:t>First item</w:t></w:r></w:p>
        <w:p><w:r><w:drawing><a:blip r:embed="rId3"/></w:drawing></w:r></w:p>
        <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Col A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Col B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
      </w:body>
    </w:document>`,
  })
  const docx = parseDocxBuffer(docxBuf)
  assert.equal(docx.kind, 'document')
  assert.equal(docx.format, 'docx')
  assert.equal(docx.blocks[0].type, 'heading')
  assert.equal(docx.blocks[0].level, 1)
  const para = docx.blocks[1]
  assert.equal(para.runs.find(r => r.text === 'SafeLink')?.href, 'https://example.com')
  assert.equal(para.runs.find(r => r.text === 'UnsafeLink')?.href, undefined, 'javascript: links must be stripped')
  assert.equal(docx.blocks[2].type, 'list-item')
  assert.equal(docx.blocks[2].ordered, true)
  assert.ok(docx.blocks.some(b => b.type === 'image' && b.src.startsWith('data:image/png;base64,')))
  assert.ok(docx.blocks.some(b => b.type === 'table' && b.rows[0][0].text === 'Col A'))
  assert.equal(docx.notes?.length, 1)
  assert.equal(docx.comments?.[0].author, 'Alice')

  // 2. ODT
  const odtBuf = buildZip({
    'content.xml': `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">
      <office:body><office:text>
        <text:h text:outline-level="2">ODT Section</text:h>
        <text:p>Hello ODT body</text:p>
        <text:list><text:list-item><text:p>Bullet one</text:p></text:list-item></text:list>
        <table:table><table:table-row><table:table-cell><text:p>Cell 1</text:p></table:table-cell></table:table-row></table:table>
      </office:text></office:body>
    </office:document-content>`,
  })
  const odt = parseOdtBuffer(odtBuf)
  assert.equal(odt.kind, 'document')
  assert.equal(odt.format, 'odt')
  assert.equal(odt.blocks[0].type, 'heading')
  assert.equal(odt.blocks[1].runs[0].text, 'Hello ODT body')
  assert.equal(odt.blocks[2].type, 'list-item')
  assert.equal(odt.blocks[3].type, 'table')

  // 3. RTF with Unicode escapes and font table skipping
  const rtf = parseRtfBuffer(Buffer.from('{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}\\b Hello \\u20013?\\u25991?\\b0\\par Second line}'))
  assert.equal(rtf.kind, 'document')
  assert.equal(rtf.format, 'rtf')
  assert.equal(rtf.blocks.length, 2)
  assert.match(rtf.blocks[0].runs.map(r => r.text).join(''), /Hello 中文/)
  assert.equal(rtf.blocks[1].runs[0].text, 'Second line')

  // 4. EPUB
  const epubBuf = buildZip({
    'META-INF/container.xml': '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
    'OEBPS/content.opf': `<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <metadata><dc:title>Sample Book</dc:title><dc:creator>Ada</dc:creator></metadata>
      <manifest>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="pic" href="cover.png" media-type="image/png"/>
      </manifest>
      <spine><itemref idref="ch1"/></spine>
    </package>`,
    'OEBPS/cover.png': TINY_PNG,
    'OEBPS/ch1.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter 1</h1><p>Once upon a time.</p><img src="cover.png" alt="Cover"/></body></html>',
  })
  const epub = parseEpubBuffer(epubBuf)
  assert.equal(epub.kind, 'document')
  assert.equal(epub.format, 'epub')
  assert.equal(epub.title, 'Sample Book')
  assert.equal(epub.author, 'Ada')
  assert.ok(epub.blocks.some(b => b.type === 'heading' && b.runs[0].text === 'Chapter 1'))
  assert.ok(epub.blocks.some(b => b.type === 'image' && b.src.startsWith('data:image/png;base64,')))

  // 5. workspace-read fallback: unavailable LibreOffice falls back to native DOCX, encrypted still returns office-unavailable
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-preview-office-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-preview-office-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })
  writeFileSync(join(workDir, 'plan.docx'), docxBuf)
  writeFileSync(join(workDir, 'book.epub'), epubBuf)

  const { rt: rtFallback } = createRuntime(workDir, {
    dshHome,
    extraRt: {
      convertOfficeToPdf: async () => ({ status: 'unavailable', reason: 'unavailable', error: 'soffice not found' }),
    },
  })
  const fallbackRes = await rtFallback.workspaceEndpoint('read', { sessionId: 'b1', path: 'plan.docx' })
  assert.equal(fallbackRes.kind, 'document')
  assert.equal(fallbackRes.format, 'docx')

  const epubRes = await rtFallback.workspaceEndpoint('read', { sessionId: 'b1', path: 'book.epub' })
  assert.equal(epubRes.kind, 'document')
  assert.equal(epubRes.format, 'epub')

  const { rt: rtEncrypted } = createRuntime(workDir, {
    dshHome,
    extraRt: {
      convertOfficeToPdf: async () => { throw new Error('Document is password protected / encrypted') },
    },
  })
  const encRes = await rtEncrypted.workspaceEndpoint('read', { sessionId: 'b1', path: 'plan.docx' })
  assert.equal(encRes.kind, 'office-unavailable')
  assert.equal(encRes.reason, 'encrypted')
})

test('Presentation (PPTX/ODP), ODS spreadsheet, Jupyter Notebook, and EML parsers', async (t) => {
  // 1. PPTX
  const pptxBuf = buildZip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst>
      <p:sldSz cx="12192000" cy="6858000"/>
    </p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
    </Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <p:cSld><p:spTree>
        <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Launch Deck</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Ship native preview</a:t></a:r></a:p></p:txBody></p:sp>
      </p:spTree></p:cSld>
    </p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rIdN1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
    </Relationships>`,
    'ppt/notesSlides/notesSlide1.xml': `<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Mention zero dependencies</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
    </p:notes>`,
    'ppt/slides/slide2.xml': `<p:sld show="0" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Backup slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
    </p:sld>`,
  })
  const pptx = parsePptxBuffer(pptxBuf)
  assert.equal(pptx.kind, 'presentation')
  assert.equal(pptx.totalSlides, 2)
  assert.equal(pptx.slides[0].title, 'Launch Deck')
  assert.equal(pptx.slides[0].notes, 'Mention zero dependencies')
  assert.equal(pptx.slides[1].hidden, true)

  // 2. ODP
  const odpBuf = buildZip({
    'content.xml': `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
      <office:body><office:presentation>
        <draw:page draw:name="Intro">
          <draw:frame presentation:class="title"><draw:text-box><text:p>ODP Title</text:p></draw:text-box></draw:frame>
          <draw:frame presentation:class="outline"><draw:text-box><text:p>Key point</text:p></draw:text-box></draw:frame>
          <presentation:notes><draw:frame><draw:text-box><text:p>Speaker hint</text:p></draw:text-box></draw:frame></presentation:notes>
        </draw:page>
      </office:presentation></office:body>
    </office:document-content>`,
  })
  const odp = parseOdpBuffer(odpBuf)
  assert.equal(odp.kind, 'presentation')
  assert.equal(odp.format, 'odp')
  assert.equal(odp.slides[0].title, 'ODP Title')
  assert.equal(odp.slides[0].notes, 'Speaker hint')

  // 3. ODS
  const odsBuf = buildZip({
    'content.xml': `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
      <office:body><office:spreadsheet>
        <table:table table:name="Budget">
          <table:table-row>
            <table:table-cell office:value-type="string" table:number-columns-spanned="2"><text:p>Q1</text:p></table:table-cell>
            <table:covered-table-cell/>
          </table:table-row>
          <table:table-row>
            <table:table-cell office:value-type="float" office:value="10"><text:p>10</text:p></table:table-cell>
            <table:table-cell office:value-type="float" office:value="20" table:formula="of:=A2*2"><text:p>20</text:p></table:table-cell>
          </table:table-row>
        </table:table>
      </office:spreadsheet></office:body>
    </office:document-content>`,
  })
  const ods = parseOdsBuffer(odsBuf)
  assert.equal(ods.sheets[0].name, 'Budget')
  assert.equal(ods.sheets[0].merges.length, 1)
  assert.equal(ods.sheets[0].rows[1][1].v, '20')
  assert.equal(ods.sheets[0].formulaCount, 1)
  assert.equal(ods.hints.hasFormulas, true)

  // 4. Jupyter Notebook (.ipynb)
  const nbBuf = Buffer.from(JSON.stringify({
    nbformat: 4,
    metadata: { kernelspec: { display_name: 'Python 3', language: 'python' } },
    cells: [
      { cell_type: 'markdown', source: ['# Analysis\n', 'Summary text'] },
      {
        cell_type: 'code',
        execution_count: 1,
        source: ['print(42)\n'],
        outputs: [
          { output_type: 'stream', name: 'stdout', text: ['42\n'] },
          { output_type: 'display_data', data: { 'image/png': TINY_PNG.toString('base64') } },
          { output_type: 'error', ename: 'ValueError', evalue: 'bad', traceback: ['\x1b[31mValueError: bad\x1b[0m'] },
        ],
      },
    ],
  }))
  const nb = parseNotebookBuffer(nbBuf)
  assert.equal(nb.kind, 'notebook')
  assert.equal(nb.language, 'python')
  assert.equal(nb.kernelName, 'Python 3')
  assert.equal(nb.cells.length, 2)
  assert.equal(nb.cells[1].outputs[0].type, 'stream')
  assert.equal(nb.cells[1].outputs[1].type, 'image')
  assert.equal(nb.cells[1].outputs[2].type, 'error')
  assert.equal(nb.cells[1].outputs[2].traceback, 'ValueError: bad')

  // 5. EML email
  const emlRaw = [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    'Subject: Release Checklist',
    'Date: Mon, 14 Dec 2026 09:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset="utf-8"',
    '',
    'Please review the attached notes.',
    '--b1',
    'Content-Type: text/plain; name="notes.txt"',
    'Content-Disposition: attachment; filename="notes.txt"',
    '',
    'attachment body',
    '--b1--',
  ].join('\r\n')
  const email = await parseEmailBuffer(Buffer.from(emlRaw))
  assert.equal(email.kind, 'email')
  assert.equal(email.subject, 'Release Checklist')
  assert.match(email.from, /alice@example\.com/)
  assert.match(email.bodyText, /attached notes/)
  assert.equal(email.attachments.length, 1)
  assert.equal(email.attachments[0].name, 'notes.txt')

  // Verify ODS / ipynb / eml end-to-end through workspace-read
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-preview-rich-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-preview-rich-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })
  writeFileSync(join(workDir, 'budget.ods'), odsBuf)
  writeFileSync(join(workDir, 'exp.ipynb'), nbBuf)
  writeFileSync(join(workDir, 'mail.eml'), emlRaw)

  const { rt } = createRuntime(workDir, { dshHome })
  const odsRes = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'budget.ods' })
  assert.equal(odsRes.kind, 'spreadsheet')
  assert.equal(odsRes.sheets[0].name, 'Budget')
  const nbRes = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'exp.ipynb' })
  assert.equal(nbRes.kind, 'notebook')
  assert.ok(typeof nbRes.text === 'string' && nbRes.text.includes('nbformat'))
  const emlRes = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'mail.eml' })
  assert.equal(emlRes.kind, 'email')
  assert.ok(typeof emlRes.text === 'string' && emlRes.text.includes('Release Checklist'))
})

test('SQLite read-only preview reads tables & views with zero workspace mutation (including WAL mode)', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-preview-sqlite-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-preview-sqlite-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  // 1. Plain closed WAL-mode database (no -wal/-shm files on disk): immutable read must NOT create -wal/-shm.
  const dbPath = join(workDir, 'app.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, score REAL, raw BLOB, note TEXT);
    INSERT INTO users (id, name, score, raw, note) VALUES (1, 'Ada', 99.5, X'CAFEBABE', NULL);
    CREATE VIEW top_users AS SELECT name, score FROM users WHERE score > 90;
  `)
  db.close()
  // Clean up any leftover wal/shm from creation to test pristine workspace invariance.
  for (const suffix of ['-wal', '-shm']) {
    rmSync(`${dbPath}${suffix}`, { force: true })
  }
  const filesBefore = readdirSync(workDir).sort()

  const parsed = await parseSqliteFile(dbPath)
  const filesAfter = readdirSync(workDir).sort()
  assert.deepEqual(filesAfter, filesBefore, 'reading a WAL-mode SQLite file must not create -wal/-shm sidecars in workspace')
  assert.equal(parsed.database, true)
  assert.equal(parsed.sheets.length, 1, 'views must be skipped to prevent recursive CTE DoS')
  assert.equal(parsed.sheets[0].name, 'users')
  assert.deepEqual(parsed.sheets[0].rows[0].map(c => c.v), ['id', 'name', 'score', 'raw', 'note'])
  assert.equal(parsed.sheets[0].rows[1][1].v, 'Ada')
  assert.equal(parsed.sheets[0].rows[1][2].num, true)
  assert.equal(parsed.sheets[0].rows[1][3].v, '<BLOB 4 B>')
  assert.equal(parsed.sheets[0].rows[1][4].v, 'NULL')

  // 2. Live WAL-mode DB with active -wal sibling: staging copy reads uncommitted WAL rows without modifying workspace
  const walDir = join(workDir, 'live')
  mkdirSync(walDir)
  const liveDbPath = join(walDir, 'live.db')
  const liveDb = new DatabaseSync(liveDbPath)
  liveDb.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items VALUES (1, \'committed\');')
  liveDb.exec('BEGIN; INSERT INTO items VALUES (2, \'in-wal\'); COMMIT;')
  const { rt } = createRuntime(workDir, { dshHome })
  try {
    const res = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'live/live.db' })
    assert.equal(res.kind, 'spreadsheet')
    assert.equal(res.database, true)
    const labels = res.sheets[0].rows.slice(1).map(r => r[1].v)
    assert.ok(labels.includes('in-wal'), 'staged WAL read should reflect WAL rows')
  } finally {
    liveDb.close()
  }
})

test('Encoding decoding (UTF-16 LE/BE, GB18030, Windows-1252) and chunked continuation', async (t) => {
  // 1. UTF-16 LE with BOM
  const utf16LeBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hello 世界\nLine 2', 'utf16le')])
  const d1 = decodeTextBytes(utf16LeBom, { offset: 0, truncated: false })
  assert.equal(d1.isBinary, false)
  assert.equal(d1.encoding, 'utf-16le')
  assert.equal(d1.text, 'Hello 世界\nLine 2')

  // 2. UTF-16 BE with BOM
  const beBody = Buffer.from('Hi!', 'utf16le')
  for (let i = 0; i < beBody.length; i += 2) {
    const tmp = beBody[i]; beBody[i] = beBody[i + 1]; beBody[i + 1] = tmp
  }
  const utf16BeBom = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody])
  const d2 = decodeTextBytes(utf16BeBom, { offset: 0, truncated: false })
  assert.equal(d2.isBinary, false)
  assert.equal(d2.encoding, 'utf-16be')
  assert.equal(d2.text, 'Hi!')

  // 3. BOM-less UTF-16 LE ASCII text must NOT be misclassified as binary
  const bomlessUtf16 = Buffer.from('key=value\r\nfoo=bar\r\n', 'utf16le')
  const d3 = decodeTextBytes(bomlessUtf16, { offset: 0, truncated: false })
  assert.equal(d3.isBinary, false)
  assert.equal(d3.encoding, 'utf-16le')
  assert.equal(d3.text, 'key=value\r\nfoo=bar\r\n')

  // 4. GB18030 Chinese bytes
  const gbkBytes = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7]) // "你好世界"
  const d4 = decodeTextBytes(gbkBytes, { offset: 0, truncated: false })
  assert.equal(d4.isBinary, false)
  assert.equal(d4.encoding, 'gb18030')
  assert.equal(d4.text, '你好世界')

  // 5. Windows-1252 fallback (invalid UTF-8 and invalid GB18030 sequence: 0x93 "smart quote" + ASCII)
  const win1252 = Buffer.from([0x93, 0x48, 0x69, 0x94]) // “Hi”
  const d5 = decodeTextBytes(win1252, { offset: 0, truncated: false })
  assert.equal(d5.isBinary, false)
  assert.equal(d5.encoding, 'windows-1252')
  assert.equal(d5.text, '\u201cHi\u201d')

  // 6. Chunked workspace-read with UTF-16 LE preserves encoding & clean 2-byte boundaries
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-preview-enc-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-preview-enc-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })
  const fullText = 'ABCDEFGH01234567'
  writeFileSync(join(workDir, 'wide.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(fullText, 'utf16le')]))
  const { rt } = createRuntime(workDir, { dshHome })
  // Deliberately request an odd byteLimit (11) to test 2-byte boundary alignment
  const c1 = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'wide.txt', offset: 0, byteLimit: 11 })
  assert.equal(c1.encoding, 'utf-16le')
  assert.equal(c1.hasMore, true)
  const c2 = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'wide.txt', offset: c1.nextOffset, byteLimit: 128, encoding: c1.encoding })
  assert.equal(c1.text + c2.text, fullText)
  assert.equal(c2.hasMore, false)
})

test('Magic-byte sniffing, Hex inspector, fonts, expanded code languages, and ?download=1 streaming', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-preview-misc-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-preview-misc-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  // Extensionless PNG & PDF + WASM binary + WOFF2 font + expanded languages/dotfiles
  writeFileSync(join(workDir, 'mystery-img'), TINY_PNG)
  writeFileSync(join(workDir, 'mystery-pdf'), Buffer.from('%PDF-1.7\n%%EOF\n'))
  writeFileSync(join(workDir, 'module.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x02]))
  writeFileSync(join(workDir, 'demo.woff2'), Buffer.from('wOF2\x00\x01\x00\x00testfontdata'))
  writeFileSync(join(workDir, 'App.vue'), '<template><div>hi</div></template>\n')
  writeFileSync(join(workDir, 'changes.diff'), '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n')
  writeFileSync(join(workDir, 'Dockerfile.prod'), 'FROM node:24-alpine\n')
  writeFileSync(join(workDir, '.env.production'), 'API_URL=https://example.com\n')

  assert.equal(sniffFileSignature(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]))?.label, 'ELF binary')
  assert.equal(sniffFileSignature(Buffer.from('PAR1xxxx'))?.label, 'Apache Parquet data')
  const hex = buildHexPreview(Buffer.from([0x00, 0x61, 0x73, 0x6d]))
  assert.equal(hex.shownBytes, 4)
  assert.equal(hex.rows[0].offset, '00000000')
  assert.match(hex.rows[0].ascii, /\.asm/)

  const { rt } = createRuntime(workDir, { dshHome })

  const img = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'mystery-img' })
  assert.equal(img.kind, 'image')
  assert.equal(img.mime, 'image/png')

  const pdf = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'mystery-pdf' })
  assert.equal(pdf.kind, 'pdf')

  const wasm = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'module.wasm' })
  assert.equal(wasm.kind, 'binary')
  assert.equal(wasm.detectedType, 'WebAssembly binary')
  assert.equal(wasm.hexPreview.shownBytes, 10)
  assert.ok(wasm.downloadUrl?.includes('download=1'))

  const font = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'demo.woff2' })
  assert.equal(font.kind, 'font')
  assert.equal(font.mime, 'font/woff2')
  assert.ok(typeof font.base64 === 'string' && font.base64.length > 0)

  const vue = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'App.vue' })
  assert.equal(vue.kind, 'code')
  assert.equal(vue.language, 'xml')

  const diff = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'changes.diff' })
  assert.equal(diff.kind, 'code')
  assert.equal(diff.language, 'diff')

  const docker = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'Dockerfile.prod' })
  assert.equal(docker.kind, 'code')
  assert.equal(docker.language, 'dockerfile')

  const envFile = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: '.env.production' })
  assert.equal(envFile.kind, 'code')
  assert.equal(envFile.language, 'dotenv')

  // Verify ?download=1 streaming serves attachment + application/octet-stream + CSP sandbox
  const downloadRes = await rt.workspaceMediaRequest(new Request(`http://127.0.0.1:4155/${wasm.downloadUrl}`))
  assert.equal(downloadRes.status, 200)
  assert.equal(downloadRes.headers.get('content-type'), 'application/octet-stream')
  assert.match(downloadRes.headers.get('content-disposition') ?? '', /^attachment;/)
  assert.equal(downloadRes.headers.get('content-security-policy'), 'sandbox')
  assert.equal(downloadRes.headers.get('x-content-type-options'), 'nosniff')
  const dlBytes = Buffer.from(await downloadRes.arrayBuffer())
  assert.equal(dlBytes.length, 10)
})

test('Security & edge-case hardening: SQLite symlink WAL / infinite CTE view, RTF depth, ODS repeat budget, continuation paging, PAX size, truncated tar.gz, large gz, encrypted xlsx, and XML edge cases', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-preview-sec-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'dsb-preview-sec-out-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-preview-sec-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  // 1. P0 #1 & #2: SQLite infinite recursive CTE view does not hang worker; symlinked -wal outside workspace is never replayed
  const evilDbPath = join(workDir, 'evil.sqlite')
  const evilDb = new DatabaseSync(evilDbPath)
  evilDb.exec(`
    CREATE TABLE safe_tbl (id INTEGER PRIMARY KEY, val TEXT);
    INSERT INTO safe_tbl VALUES (1, 'ok');
    CREATE VIEW infinite_loop AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c;
  `)
  evilDb.close()
  const evilParsed = await parseSqliteFile(evilDbPath, 0, { allowedRoots: [workDir] })
  assert.deepEqual(evilParsed.sheets.map(s => s.name), ['safe_tbl'])

  const secretDbPath = join(outsideDir, 'secret.sqlite')
  const secretDb = new DatabaseSync(secretDbPath)
  secretDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes VALUES (1, 'base');")
  const baseCopyPath = join(workDir, 'victim.sqlite')
  // Checkpoint base table, copy db into workDir, then write secret row only into outside -wal
  secretDb.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  writeFileSync(baseCopyPath, (await import('node:fs')).readFileSync(secretDbPath))
  secretDb.exec("BEGIN; INSERT INTO notes VALUES (2, 'OUTSIDE_WAL_SECRET'); COMMIT;")
  let linked = false
  try {
    symlinkSync(`${secretDbPath}-wal`, `${baseCopyPath}-wal`)
    linked = true
  } catch { /* Windows without symlink privilege */ }
  try {
    if (linked) {
      const staged = await parseSqliteFile(baseCopyPath, 0, { allowedRoots: [workDir] })
      const bodies = staged.sheets[0].rows.slice(1).map(r => r[1].v)
      assert.equal(bodies.includes('OUTSIDE_WAL_SECRET'), false, 'symlinked -wal outside workspace must NEVER be replayed')
    }
  } finally {
    secretDb.close()
  }

  // 2. P1 #3: RTF deeply nested braces stay bounded without OOM
  const deepRtf = parseRtfBuffer(Buffer.from(`{\\rtf1${'{'.repeat(2000)}hello${'}'.repeat(2000)}}`))
  assert.equal(deepRtf.kind, 'document')
  assert.equal(deepRtf.truncated, true)

  // 3. P1 #4: ODS huge formula is capped and repeated rows enforce textBudget
  const bigFormula = `of:=${'A1+'.repeat(500)}1`
  const bigCell = 'X'.repeat(4000)
  const odsBomb = buildZip({
    'content.xml': `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
      <office:body><office:spreadsheet>
        <table:table table:name="Bomb">
          <table:table-row table:number-rows-repeated="500">
            <table:table-cell office:value-type="string" table:number-columns-repeated="40" table:formula="${bigFormula}"><text:p>${bigCell}</text:p></table:table-cell>
          </table:table-row>
        </table:table>
      </office:spreadsheet></office:body>
    </office:document-content>`,
  })
  const odsParsed = parseOdsBuffer(odsBomb)
  assert.equal(odsParsed.truncatedText, true, 'ODS repeated rows must enforce workbook text budget')
  assert.ok(odsParsed.sheets[0].rows[0][0].f.length <= 520, 'ODS formula must be capped')
  assert.ok(odsParsed.sheets[0].rows.length < 500, 'ODS repeat expansion must stop once textBudget is exhausted')

  // 4. P1 #5: UTF-8 continuation without encodingHint survives NUL bytes; UTF-16 does not split surrogate pairs; GB18030 continuation stays GB18030
  const utf8Cont = decodeTextBytes(Buffer.from('hello\0world'), { offset: 100, truncated: false, encodingHint: '' })
  assert.equal(utf8Cont.isBinary, false)
  assert.equal(utf8Cont.usedBytes, 11)
  assert.equal(utf8Cont.text, 'hello\0world')

  const emojiBuf = Buffer.from('A😀B', 'utf16le') // 'A'(2B) + highSurrogate(2B) + lowSurrogate(2B) + 'B'(2B) = 8B
  // Truncated at 4 bytes splits '😀' after high surrogate -> must back up to 2 bytes ('A')!
  const u16Part1 = decodeTextBytes(emojiBuf.subarray(0, 4), { offset: 2, truncated: true, encodingHint: 'utf-16le' })
  assert.equal(u16Part1.usedBytes, 2)
  assert.equal(u16Part1.text, 'A')
  const u16Part2 = decodeTextBytes(emojiBuf.subarray(u16Part1.usedBytes), { offset: 4, truncated: false, encodingHint: 'utf-16le' })
  assert.equal(u16Part1.text + u16Part2.text, 'A😀B')

  const gbkInvalid = Buffer.from([0xc4, 0xe3, 0xff, 0xba, 0xc3]) // "你" + invalid 0xff + "好"
  const gbkCont = decodeTextBytes(gbkInvalid, { offset: 10, truncated: false, encodingHint: 'gb18030' })
  assert.equal(gbkCont.encoding, 'gb18030')
  assert.match(gbkCont.text, /你.*好/)

  // 5. P1 #6 & #7 & P2 #16: PAX size override advances nextPos; truncated TAR returns partial entries; symlink TAR entry rejected
  const paxPayload = Buffer.from('PAX_SIZE_PAYLOAD')
  const paxRec = `path=pax-sized.txt\n`
  const paxSizeRec = `size=${paxPayload.length}\n`
  const mkPaxLine = (rec) => {
    let line = `${rec.length + String(rec.length).length + 2} ${rec}`
    while (Buffer.byteLength(line, 'utf8') !== Number.parseInt(line, 10)) line = `${Buffer.byteLength(line, 'utf8')} ${rec}`
    return line
  }
  const paxData = Buffer.from(mkPaxLine(paxRec) + mkPaxLine(paxSizeRec), 'utf8')
  const paxTar = Buffer.concat([
    tarHeader({ name: 'PaxHeaders/p', size: paxData.length, typeFlag: 'x' }),
    paxData,
    Buffer.alloc((512 - (paxData.length % 512)) % 512),
    // ustar size deliberately 0 while real size is in PAX `size=`!
    tarHeader({ name: 'placeholder', size: 0, typeFlag: '0' }),
    paxPayload,
    Buffer.alloc((512 - (paxPayload.length % 512)) % 512),
    tarHeader({ name: 'after-pax.txt', size: 2, typeFlag: '0' }),
    Buffer.from('ok'),
    Buffer.alloc(510),
    tarHeader({ name: 'sym-entry', size: 0, typeFlag: '2' }),
    Buffer.alloc(1024),
  ])
  const paxEntries = readTarDirectory(paxTar)
  assert.equal(paxEntries.get('pax-sized.txt')?.size, paxPayload.length)
  assert.ok(paxEntries.has('after-pax.txt'), 'PAX size override must advance nextPos cleanly to following entry')
  assert.equal(paxEntries.get('sym-entry')?.isRegular, false)

  // Truncated TAR with allowTruncated returns complete entries before cutoff
  const truncTar = readTarDirectory(paxTar.subarray(0, 512 * 4 + 200), { allowTruncated: true })
  assert.equal(truncTar.truncated, true)
  assert.ok(truncTar.has('pax-sized.txt'))

  // 6. P2 #13: ZIP containing `./` root directory entry and Windows backslash directory parses cleanly
  const dotZip = buildZip([
    { name: './', data: '' },
    { name: 'sub\\', data: '' },
    { name: '././sub/hello.txt', data: 'hi' },
  ])
  const dotDir = readZipDirectory(dotZip, undefined, { includeDirs: true })
  assert.equal(dotDir.get('sub')?.isDir, true)
  assert.equal(readZipEntryBuffer(dotZip, dotDir.get('sub/hello.txt')).toString('utf8'), 'hi')

  // 7. P1 #9: Encrypted .xlsx rejects with explicit "encrypted" error
  const encXlsx = buildZip([
    { name: 'xl/workbook.xml', data: '<workbook/>', flags: 0x0001 },
  ])
  await assert.rejects(() => parseXlsxBuffer(encXlsx), /encrypted/i)

  // 8. P1 #8 & P2 #11 & P2 #16 end-to-end via workspace-read & workspaceMediaRequest
  writeFileSync(join(workDir, 'pax.tar'), paxTar)
  writeFileSync(join(workDir, 'big-log.txt.gz'), gzipSync(Buffer.from('A'.repeat(600 * 1024))))
  writeFileSync(join(workDir, 'clip.mp4'), Buffer.from('00000018ftypmp42'))
  const { rt } = createRuntime(workDir, { dshHome })

  // Non-regular TAR symlink refused by archiveEntry
  await assert.rejects(
    () => rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'pax.tar', archiveEntry: 'sym-entry' }),
    err => err.code === 'bot/not-found',
  )

  // Large .gz text returns truncated: true, hasMore: false (never triggers infinite Load more)
  const bigGzRes = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'big-log.txt.gz' })
  assert.equal(bigGzRes.decompressedFrom, '.gz')
  assert.equal(bigGzRes.truncated, true)
  assert.equal(bigGzRes.hasMore, false)

  // Inline workspace-media sends CSP: sandbox AND video includes downloadUrl
  const mp4 = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'clip.mp4' })
  assert.ok(mp4.downloadUrl?.includes('download=1'))
  const inlineMediaRes = await rt.workspaceMediaRequest(new Request(`http://127.0.0.1:4155/${mp4.mediaUrl}`))
  assert.equal(inlineMediaRes.headers.get('content-security-policy'), 'sandbox')

  // 9. P2 #15: DOCX nested <w:p>, ODT <svg:text>, and EPUB URL-encoded paths + xlink:href
  const nestedDocx = buildZip({
    'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p><w:r><w:t>Before </w:t></w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>BoxText</w:t></w:r></w:p></w:txbxContent></w:drawing><w:r><w:t>After</w:t></w:r></w:p>
    </w:body></w:document>`,
  })
  const parsedNested = parseDocxBuffer(nestedDocx)
  const allDocText = parsedNested.blocks.map(b => (b.runs ?? []).map(r => r.text).join('')).join(' | ')
  assert.match(allDocText, /Before After/, 'nested drawing w:p must not clobber outer paragraph')

  const svgOdt = buildZip({
    'content.xml': `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0">
      <office:body><office:text>
        <text:p>First</text:p>
        <svg:text>ignored</svg:text>
        <text:p>Survives</text:p>
      </office:text></office:body>
    </office:document-content>`,
  })
  const parsedSvgOdt = parseOdtBuffer(svgOdt)
  assert.ok(parsedSvgOdt.blocks.some(b => b.runs?.[0]?.text === 'Survives'), 'closing svg:text must not terminate ODT office:text body')

  const encodedEpub = buildZip({
    'META-INF/container.xml': '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
    'OEBPS/content.opf': `<package xmlns="http://www.idpf.org/2007/opf"><metadata/><manifest>
      <item id="c1" href="ch%201.xhtml" media-type="application/xhtml+xml"/>
      <item id="p1" href="my%20pic.png" media-type="image/png"/>
    </manifest><spine><itemref idref="c1"/></spine></package>`,
    'OEBPS/my pic.png': TINY_PNG,
    'OEBPS/ch 1.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink"><body><p>Hello</p><svg><image xlink:href="my%20pic.png#frag"/></svg></body></html>',
  })
  const parsedEncodedEpub = parseEpubBuffer(encodedEpub)
  assert.ok(parsedEncodedEpub.blocks.some(b => b.type === 'image' && b.src.startsWith('data:image/png;base64,')))

  // 10. Round 2 hardening: SQLite 64-bit BigInt, virtual generated column skip, DOCX hyperlink URL budget,
  //     converted Office PDF preserves PDF download, non-UTF-8 preserves raw downloadUrl, and preview token version guard.
  const bigintDbPath = join(workDir, 'bigint.sqlite')
  const bigintDb = new DatabaseSync(bigintDbPath)
  bigintDb.exec(`
    CREATE TABLE ledger (
      id INTEGER PRIMARY KEY,
      big INTEGER,
      vgen TEXT GENERATED ALWAYS AS (CAST(big AS TEXT) || '_v') VIRTUAL,
      payload BLOB
    );
    INSERT INTO ledger (id, big, payload) VALUES (1, 9007199254740993, zeroblob(4096));
  `)
  bigintDb.close()
  const bigintParsed = await parseSqliteFile(bigintDbPath, 0, { allowedRoots: [workDir] })
  assert.equal(bigintParsed.sheets.length, 1, 'table with 64-bit integer must not be dropped')
  assert.deepEqual(bigintParsed.sheets[0].rows[0].map(c => c.v), ['id', 'big', 'payload'], 'virtual generated column must be excluded')
  assert.equal(bigintParsed.sheets[0].rows[1][1].v, '9007199254740993')
  assert.equal(bigintParsed.sheets[0].rows[1][2].v, '<BLOB 4096 B>')

  // DOCX hyperlink URL budget drops excess repeated hrefs while preserving run text
  const longUrl = `https://example.com/${'a'.repeat(1800)}`
  const manyLinkRuns = Array.from({ length: 100 }, (_, idx) => `<w:p><w:hyperlink r:id="rId1"><w:r><w:t>L${idx}</w:t></w:r></w:hyperlink></w:p>`).join('')
  const linkBombDocx = buildZip({
    'word/_rels/document.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${longUrl}" TargetMode="External"/></Relationships>`,
    'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${manyLinkRuns}</w:body></w:document>`,
  })
  const linkParsed = parseDocxBuffer(linkBombDocx)
  assert.equal(linkParsed.blocks.length, 100, 'all paragraph text must remain intact')
  const withHref = linkParsed.blocks.filter(b => b.runs?.[0]?.href).length
  assert.ok(withHref > 0 && withHref < 100, `expected hyperlink budget to cap emitted hrefs, got ${withHref}`)

  // Converted Office PDF omits raw downloadUrl (keeps PDF download); non-UTF-8 text includes downloadUrl (preserves raw bytes)
  writeFileSync(join(workDir, 'memo.docx'), linkBombDocx)
  writeFileSync(join(workDir, 'gbk-note.txt'), Buffer.from([0xc4, 0xe3, 0xba, 0xc3]))
  const { rt: rtConv } = createRuntime(workDir, {
    dshHome,
    extraRt: {
      convertOfficeToPdf: async () => ({ status: 'ok', bytes: Buffer.from('%PDF-1.4\n%%EOF\n') }),
    },
  })
  const convRes = await rtConv.workspaceEndpoint('read', { sessionId: 'b1', path: 'memo.docx' })
  assert.equal(convRes.kind, 'pdf')
  assert.equal(convRes.downloadUrl, undefined, 'converted Office PDF must not override PDF download with raw .docx downloadUrl')

  const gbkRes = await rtConv.workspaceEndpoint('read', { sessionId: 'b1', path: 'gbk-note.txt' })
  assert.equal(gbkRes.encoding, 'gb18030')
  assert.ok(gbkRes.downloadUrl?.includes('download=1'), 'non-UTF-8 text must expose raw downloadUrl to preserve encoding/BOM')

  // Inline preview media token (font > 4MB simulated via font kind / or file mutation) rejects swapped file with 409
  const bigFontPath = join(workDir, 'big.woff2')
  writeFileSync(bigFontPath, Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(4 * 1024 * 1024 + 64, 1)]))
  const bigFontRes = await rtConv.workspaceEndpoint('read', { sessionId: 'b1', path: 'big.woff2' })
  assert.equal(bigFontRes.kind, 'font')
  assert.ok(bigFontRes.mediaUrl)
  writeFileSync(bigFontPath, Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(4 * 1024 * 1024 + 128, 2)]))
  const staleRes = await rtConv.workspaceMediaRequest(new Request(`http://127.0.0.1:4155/${bigFontRes.mediaUrl}`))
  assert.equal(staleRes.status, 409, 'preview media token must reject mutated file with 409')
})
