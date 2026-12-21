// Isolated worker thread for strictly read-only SQLite preview queries.
// Runs off the Host event loop on a private descriptor-verified snapshot so
// large databases or adversarial schemas cannot block the main thread or touch
// workspace files; the caller enforces a hard wall-clock termination timeout.
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'

const {
  openUri,
  maxTables = 24,
  maxRows = 500,
  maxCols = 40,
  maxCellChars = 4000,
  maxWorkbookTextChars = 1_500_000,
} = workerData

function clipCell(raw, budget) {
  let text = String(raw ?? '')
  let clipped = false
  if (text.length > maxCellChars) {
    text = `${text.slice(0, maxCellChars)}…`
    clipped = true
  }
  const remaining = budget.maxChars - budget.usedChars
  if (remaining <= 0) return { text: '', clipped: text.length > 0, exhausted: true }
  if (text.length > remaining) {
    text = `${text.slice(0, Math.max(0, remaining - 1))}…`
    clipped = true
    budget.usedChars = budget.maxChars
    return { text, clipped, exhausted: true }
  }
  budget.usedChars += text.length
  return { text, clipped, exhausted: false }
}

function formatValue(value, budget) {
  if (value === null || value === undefined) return { v: 'NULL', isNull: true }
  if (typeof value === 'number' || typeof value === 'bigint') {
    const clip = clipCell(String(value), budget)
    return { v: clip.text, num: true, clipped: clip.clipped, exhausted: clip.exhausted }
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return { v: `<BLOB ${value.byteLength} B>` }
  }
  const clip = clipCell(String(value), budget)
  return { v: clip.text, clipped: clip.clipped, exhausted: clip.exhausted }
}

function quoteIdent(ident) {
  return `"${String(ident).replaceAll('"', '""')}"`
}

let db = null
try {
  db = new DatabaseSync(openUri, { readOnly: true })
  if (typeof db.enableDefensive === 'function') db.enableDefensive(true)
  db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;')

  // Read only ordinary user tables (skip views and virtual tables so recursive CTEs or
  // virtual-table extensions cannot execute unbounded computations during preview).
  const allTables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND COALESCE(sql, '') NOT LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name",
  ).all()

  const totalSheets = allTables.length
  const textBudget = { usedChars: 0, maxChars: maxWorkbookTextChars }
  let truncatedText = false
  const sheets = []
  const unsupported = []

  const limit = Math.min(totalSheets, maxTables)
  for (let i = 0; i < limit; i += 1) {
    if (textBudget.usedChars >= textBudget.maxChars) {
      truncatedText = true
      break
    }
    const name = String(allTables[i]?.name ?? '')
    if (!name) continue
    const quoted = quoteIdent(name)

    // Use table_xinfo so we can exclude virtual generated columns (hidden === 2) before querying.
    let colInfos = []
    try {
      colInfos = db.prepare(`PRAGMA table_xinfo(${quoted})`).all()
    } catch {
      try {
        colInfos = db.prepare(`PRAGMA table_info(${quoted})`).all()
      } catch {
        unsupported.push(`unreadable:${name}`)
        continue
      }
    }

    const selectableCols = colInfos
      .filter(c => c && (c.hidden === undefined || c.hidden === 0 || c.hidden === 3))
      .map(c => String(c.name ?? ''))
      .filter(Boolean)

    const totalCols = selectableCols.length
    const colNames = selectableCols.slice(0, maxCols)
    const truncatedCols = totalCols > maxCols

    if (colNames.length === 0) {
      sheets.push({
        name,
        state: 'visible',
        rows: [],
        rowCount: 0,
        colCount: 0,
        totalRows: 0,
        totalCols: 0,
        truncatedRows: false,
        truncatedCols: false,
        truncatedText: false,
        truncatedBySize: false,
        merges: [],
        formulaCount: 0,
        unsupported: [],
      })
      continue
    }

    // Project only visible normal columns and bound TEXT/BLOB payloads directly inside SQLite
    // before values ever cross into the V8 heap.
    const projections = colNames.map((col, idx) => {
      const q = quoteIdent(col)
      const alias = quoteIdent(`c${idx}`)
      return `CASE WHEN typeof(${q}) = 'blob' THEN '<BLOB ' || length(${q}) || ' B>' WHEN typeof(${q}) = 'text' AND length(${q}) > ${maxCellChars} THEN substr(${q}, 1, ${maxCellChars}) || '…' ELSE ${q} END AS ${alias}`
    }).join(', ')

    const rows = [colNames.map(col => ({ v: col }))]
    let sheetTruncatedText = false
    let truncatedRows = false
    let visibleCount = 0

    try {
      const stmt = db.prepare(`SELECT ${projections} FROM ${quoted} LIMIT ${maxRows + 1}`)
      if (typeof stmt.setReadBigInts === 'function') stmt.setReadBigInts(true)
      for (const rec of stmt.iterate()) {
        if (visibleCount >= maxRows) {
          truncatedRows = true
          break
        }
        const rowArr = []
        let exhausted = false
        for (let c = 0; c < colNames.length; c += 1) {
          const val = rec[`c${c}`]
          const cell = formatValue(val, textBudget)
          if (cell.clipped) { sheetTruncatedText = true; truncatedText = true }
          if (cell.exhausted) exhausted = true
          const outCell = { v: cell.v }
          if (cell.num) outCell.num = true
          rowArr.push(outCell)
        }
        rows.push(rowArr)
        visibleCount += 1
        if (exhausted) {
          truncatedRows = true
          break
        }
      }
    } catch {
      unsupported.push(`unreadable:${name}`)
      continue
    }

    sheets.push({
      name,
      state: 'visible',
      rows,
      rowCount: visibleCount,
      colCount: colNames.length,
      totalRows: truncatedRows ? visibleCount + 1 : visibleCount,
      totalCols,
      truncatedRows,
      truncatedCols,
      truncatedText: sheetTruncatedText,
      truncatedBySize: false,
      merges: [],
      formulaCount: 0,
      unsupported: [],
    })
  }

  parentPort.postMessage({
    ok: true,
    result: {
      sheets,
      totalSheets,
      truncatedSheets: totalSheets > maxTables,
      truncatedText,
      database: true,
      hints: {
        hasFormulas: false,
        formulaCount: 0,
        unsupported,
      },
    },
  })
} catch (error) {
  parentPort.postMessage({
    ok: false,
    error: error?.message ?? String(error),
  })
} finally {
  try { db?.close?.() } catch { /* ignore */ }
}
