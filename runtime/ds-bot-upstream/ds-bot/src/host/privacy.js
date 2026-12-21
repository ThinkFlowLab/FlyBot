// Private Bots. A private Bot reads the team like any Bot, but no other Bot reads it, and
// what it sends out waits for the user. DSH does not fence reads, so this closes the
// tools DS Bot owns and checks the paths that the file tools and the shell are given;
// a shell can still reach any file the account can (see docs/plans).
import { accessSync, constants as fsConstants, lstatSync, opendirSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { VAULT_SHELL_TOOL } from './constants.js'
import { manualDirectory } from './manual-skills.js'
import { within } from './folders.js'
import { unquote } from './text.js'
import { openSessions, retiredTaskSessionIds } from './threads.js'
import { derivePrivacyLists } from './storage-manifest.js'

const PRIVACY_LISTS = derivePrivacyLists()
const joinManifestPath = (base, rel) => join(base, ...rel.split('/'))

// Older DSH releases lack @deepseek-ai/dsh-fs-patch; patchPathsOf also scans headers directly.
const { parsePatch } = await import('@deepseek-ai/dsh-fs-patch').catch(() => ({}))

const FILE_TOOLS = { read: 'file_path', write: 'file_path', edit: 'file_path', read_image: 'file_path', str_replace_editor: 'path', read_document: 'path', open_canvas: 'path', open_reader: 'path' }
const WRITE_TOOLS = ['write', 'edit', 'str_replace_editor']
const SEARCH_TOOLS = ['glob', 'grep']
const CODE_EXEC_TOOLS = new Set(['run_code', 'cua_run_code'])
const isCodeExecTool = name => CODE_EXEC_TOOLS.has(name)
const SHELL_TOOLS = ['bash', 'pwsh', 'terminal_open', 'terminal_send', 'run_code', 'cua_run_code', VAULT_SHELL_TOOL]
const SHELL_EXEC_FIELDS = {
  bash: ['command', 'cmd', 'script', 'args'],
  pwsh: ['command', 'cmd', 'script', 'args'],
  terminal_open: ['command', 'cmd', 'script', 'args'],
  terminal_send: ['text', 'input', 'command', 'cmd'],
  run_code: ['code', 'script'],
  cua_run_code: ['code'],
  [VAULT_SHELL_TOOL]: ['command'],
}
const SHELL_METADATA_FIELDS = new Set([
  'description', 'justification', 'title', 'name', 'label', 'reason',
  'sessionId', 'session_id', 'sandbox_permissions', 'type', 'cwd', 'workdir',
])
const SESSION_TOOLS = ['session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read']
const SECRET_GUARDED_TOOLS = new Set([
  ...Object.keys(FILE_TOOLS),
  'apply_patch',
  'present',
  ...SEARCH_TOOLS,
  ...SHELL_TOOLS,
  'subagent',
  'subagent_fork',
  'working_directory',
])
const SEARCH_SHELL_COMMANDS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'select-string', 'sls'])
const GREP_PATTERN_FLAGS = new Set(['-e', '--regexp'])
const GREP_VALUE_FLAGS = new Set([
  '-f', '--file', '-m', '--max-count', '-A', '-B', '-C', '--context',
  '--after-context', '--before-context', '--glob', '--iglob',
  '--type', '--type-not', '--include', '--exclude',
  '--exclude-dir', '--exclude-from', '--ignore-file', '--color', '--colour',
  '-d', '--directories', '-D', '--devices', '--max-depth', '--max-filesize',
  '--threads', '--encoding', '--label', '--replace',
  '--max-columns', '--path-separator', '--sort', '--sortr',
])
const RG_ONLY_VALUE_FLAGS = new Set(['-g', '-t', '-T', '-r', '-M', '-j'])
const API_FILE_NAMES = PRIVACY_LISTS.apiFileNames
const API_FILE_MAX_LENGTH = Math.max(...API_FILE_NAMES.map(file => file.length))
const POWERSHELL_SEGMENT_HEAD_RE = /^\s*(?:(?:\(|!|then|else|do)\s+)*(?:(?:env|command|exec|nohup|time|nice|timeout|sudo)\s+(?:-[^\s]+\s+)*)?(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:[A-Za-z0-9_./\\-]*[\\/])?(?:pwsh|powershell)(?:\.exe)?(?=\s|$)/i
const POWERSHELL_CMDLET_HEAD_RE = /^\s*(?:get|set|copy|move|remove|new|out|write)-[a-z][a-z0-9]*(?=\s|$)/i
const POWERSHELL_SYNTAX_RE = /\$env:|\$\{env:|\[[a-z_][\w.]*]::/i
const hasPowerShellSegmentContext = segment => POWERSHELL_SEGMENT_HEAD_RE.test(segment)
  || POWERSHELL_CMDLET_HEAD_RE.test(segment)
  || POWERSHELL_SYNTAX_RE.test(segment)
const hasPowerShellCodeContext = code => /(?:^|[;\n|&(\s])(?:get|set|copy|move|remove|new|out|write)-[a-z][a-z0-9]*(?=\s|$)/i.test(code)
  || POWERSHELL_SYNTAX_RE.test(code)

const searchPathPatterns = (name, args) => {
  if (name === 'glob') return typeof args.pattern === 'string' && args.pattern !== '' ? [args.pattern] : []
  return [...new Set([args.include, args.glob].filter(value => typeof value === 'string' && value !== ''))]
}

function shellQuoteStates(text) {
  const states = new Uint8Array(text.length + 1)
  let quote = 0
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    states[i] = quote
    const ch = text[i]
    if (quote === 1) {
      if (ch === '\'') quote = 0
      continue
    }
    if (quote === 2) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\' && i + 1 < text.length && '"\\$`'.includes(text[i + 1])) {
        escaped = true
      } else if (ch === '"') {
        quote = 0
      }
      continue
    }
    if (ch === '\'') quote = 1
    else if (ch === '"') quote = 2
  }
  states[text.length] = quote
  return states
}

export function referencesApiFile(text, { powerShell = false } = {}) {
  if (!/api-/i.test(text)) return false
  // Shell expansions and string operations can extend or trim a filename. Bare
  // `api-` alone is not such evidence; shell syntax after it may still continue it.
  const protectedName = name => API_FILE_NAMES.some(file => file.startsWith(name) || name.startsWith(file))
  const quoteStates = shellQuoteStates(text)
  const len = text.length
  const joinPositions = new Set()
  if (powerShell) {
    for (const match of text.matchAll(/(?:^|[\s)\]'"])-join\b/gi)) {
      const at = match.index + match[0].length - 5
      if (quoteStates[at] === 0) joinPositions.add(at)
    }
  } else {
    // Scope PowerShell `-join` detection to each unquoted shell command segment so
    // quoted mentions of `pwsh` or a separate later `pwsh` command cannot taint Bash args.
    let segStart = 0
    const collectSegmentJoins = (start, end) => {
      let unquoted = ''
      for (let k = start; k < end; k += 1) unquoted += quoteStates[k] === 0 ? text[k] : ' '
      if (!hasPowerShellSegmentContext(unquoted)) return
      for (const match of unquoted.matchAll(/(?:^|[\s)\]'"])-join\b/gi)) {
        const at = start + match.index + match[0].length - 5
        if (quoteStates[at] === 0) joinPositions.add(at)
      }
    }
    for (let i = 0; i <= len; i += 1) {
      if (i === len || (quoteStates[i] === 0 && ';\n|&'.includes(text[i]))) {
        if (i > segStart) collectSegmentJoins(segStart, i)
        segStart = i + 1
      }
    }
  }
  const skipSpace = (start) => {
    let i = start
    while (i < len && /\s/.test(text[i])) i += 1
    return i
  }
  const hasJoinBeforeBoundary = (start) => {
    if (joinPositions.size === 0) return false
    for (let i = start; i < len; i += 1) {
      if (quoteStates[i] === 0 && ';\n|&'.includes(text[i])) return false
      if (joinPositions.has(i)) return true
    }
    return false
  }
  const hasCompositionAfterQuote = (start) => {
    const i = skipSpace(start)
    if (text[i] === '+') return true
    if (text.slice(i, i + 7).toLowerCase() === '.concat' && text[skipSpace(i + 7)] === '(') return true
    if (text[i] === '.' && (text[skipSpace(i + 1)] === '\'' || text[skipSpace(i + 1)] === '"')) return true
    if (text[i] !== ',') return false
    return hasJoinBeforeBoundary(start)
  }
  for (const match of text.matchAll(/api-/g)) {
    const at = match.index + match[0].length
    const direct = /^[\w.-]*/.exec(text.slice(at, at + API_FILE_MAX_LENGTH + 1))[0]
    if (direct !== '') {
      if (protectedName(`api-${direct}`)) return true
      continue
    }
    if ((text[at] === '\'' || text[at] === '"') && hasCompositionAfterQuote(at + 1)) return true
    const quotedHere = quoteStates[match.index] !== 0
    let continued = ''
    for (let i = at; i < text.length; i += 1) {
      const ch = text[i]
      if (ch === '\'' || ch === '"') continue
      if (/[\w.-]/.test(ch)) {
        continued += ch
        if (continued.length > API_FILE_MAX_LENGTH) break
        continue
      }
      if (ch === '\\') {
        if (!quotedHere) {
          if (i + 1 < text.length && /[\w.-]/.test(text[i + 1])) continue
          return true
        }
        break
      }
      if ('*?[{`$'.includes(ch)) return true
      break
    }
    if (continued !== '' && protectedName(`api-${continued}`)) return true
  }
  return false
}

function referencesApiFileInCode(code, { powerShell = false, comments = undefined } = {}) {
  if (typeof code !== 'string' || code === '' || !/api-/i.test(code)) return false
  const commentStyle = comments ?? (powerShell ? 'pwsh' : undefined)
  const tokens = scanCodeTokens(code, undefined, { lines: true, comments: commentStyle })
  const len = tokens.length
  if (len === 0) return false
  const closeForOpen = new Int32Array(len).fill(-1)
  const openForClose = new Int32Array(len).fill(-1)
  const stack = []
  const openBracket = { '(': ')', '[': ']', '{': '}' }
  for (let i = 0; i < len; i += 1) {
    const value = tokens[i].value
    if (tokens[i].kind === 'punct' && value in openBracket) {
      stack.push([value, i])
    } else if (tokens[i].kind === 'punct' && (value === ')' || value === ']' || value === '}')) {
      const top = stack.at(-1)
      if (top !== undefined && openBracket[top[0]] === value) {
        const [, open] = stack.pop()
        closeForOpen[open] = i
        openForClose[i] = open
      }
    }
  }

  const continuesExpression = (before, after) => ['+', '%', '.', ',', '='].includes(before.value)
    || ['+', '%', '.', ','].includes(after.value)
  const lineIndents = [0]
  for (const lineText of code.split(/\r\n|[\n\r\u2028\u2029]/)) {
    const lead = /^[ \t]*/.exec(lineText)[0]
    lineIndents.push(lead.length)
  }
  const statementAt = new Uint32Array(len)
  const blockPathAt = new Array(len)
  const delimStack = []
  const blockStack = [0]
  let currentBlockPath = [0]
  let nextBlockId = 1
  let statement = 0
  let boundaryBeforeNext = false
  for (let i = 0; i < len; i += 1) {
    const value = tokens[i].value
    const isPunct = tokens[i].kind === 'punct'
    const inBlock = delimStack.length === 0 || delimStack[delimStack.length - 1] === '{'
    if (isPunct && value === '}' && inBlock) {
      if (delimStack.length > 0) delimStack.pop()
      if (blockStack.length > 1) {
        blockStack.pop()
        currentBlockPath = blockStack.slice()
      }
      statement += 1
      boundaryBeforeNext = true
    } else if (i > 0) {
      const newlineBoundary = inBlock && tokens[i].line > tokens[i - 1].line && !continuesExpression(tokens[i - 1], tokens[i])
      if (boundaryBeforeNext || newlineBoundary) {
        statement += 1
        boundaryBeforeNext = false
      }
    }
    statementAt[i] = statement
    blockPathAt[i] = currentBlockPath
    if (isPunct && (value === '(' || value === '[')) {
      delimStack.push(value)
    } else if (isPunct && (value === ')' || value === ']')) {
      const match = value === ')' ? '(' : '['
      let blockPopped = false
      while (delimStack.length > 0) {
        const popped = delimStack.pop()
        if (popped === '{' && blockStack.length > 1) {
          blockStack.pop()
          blockPopped = true
        }
        if (popped === match) break
      }
      if (blockPopped) currentBlockPath = blockStack.slice()
    } else if (isPunct && value === '{') {
      delimStack.push('{')
      blockStack.push(nextBlockId)
      currentBlockPath = blockStack.slice()
      nextBlockId += 1
      boundaryBeforeNext = true
    } else if (isPunct && value === '}' && !inBlock) {
      while (delimStack.length > 0) {
        const popped = delimStack.pop()
        if (popped === '{') {
          if (blockStack.length > 1) {
            blockStack.pop()
            currentBlockPath = blockStack.slice()
          }
          break
        }
      }
    }
    if ((delimStack.length === 0 || delimStack[delimStack.length - 1] === '{') && value === ';') {
      boundaryBeforeNext = true
    }
  }
  const sameStatement = (a, b) => a >= 0 && b >= 0 && a < len && b < len && statementAt[a] === statementAt[b]

  const rangeDiff = new Int32Array(len + 1)
  const markRange = (first, last) => {
    if (first < 0 || last < first || first >= len) return
    const end = Math.min(last, len - 1)
    rangeDiff[first] += 1
    rangeDiff[end + 1] -= 1
  }
  const powerShellContext = powerShell || hasPowerShellCodeContext(code)
  for (let i = 0; i < len; i += 1) {
    const tok = tokens[i]
    if (tok.kind === 'id' && /^(?:join|concat)$/i.test(tok.value)) {
      if (tokens[i + 1]?.kind === 'punct' && tokens[i + 1].value === '(' && closeForOpen[i + 1] !== -1) {
        markRange(i + 1, closeForOpen[i + 1])
      }
      if (tokens[i - 1]?.kind === 'punct' && tokens[i - 1].value === '.') {
        const receiverEnd = i - 2
        if ((tokens[receiverEnd]?.value === ')' || tokens[receiverEnd]?.value === ']') && openForClose[receiverEnd] !== -1) {
          markRange(openForClose[receiverEnd], receiverEnd)
        } else if (tokens[receiverEnd]?.kind === 'str') {
          markRange(receiverEnd, receiverEnd)
        }
      }
    }
    if (powerShellContext && tok.value === '-' && tokens[i + 1]?.kind === 'id' && tokens[i + 1].value.toLowerCase() === 'join') {
      const before = i - 1
      if ((tokens[before]?.value === ')' || tokens[before]?.value === ']') && openForClose[before] !== -1) {
        markRange(openForClose[before], before)
      }
      const after = i + 2
      if ((tokens[after]?.value === '(' || tokens[after]?.value === '[') && closeForOpen[after] !== -1) {
        markRange(after, closeForOpen[after])
      }
    }
  }
  const inComposition = new Uint8Array(len)
  let depth = 0
  for (let i = 0; i < len; i += 1) {
    depth += rangeDiff[i]
    if (depth > 0) inComposition[i] = 1
  }

  const nextNonCloser = new Int32Array(len + 1)
  nextNonCloser[len] = len
  for (let i = len - 1; i >= 0; i -= 1) {
    nextNonCloser[i] = (tokens[i].value === ')' || tokens[i].value === ']' || tokens[i].value === '}') ? nextNonCloser[i + 1] : i
  }
  const prevNonOpener = new Int32Array(len)
  for (let i = 0; i < len; i += 1) {
    prevNonOpener[i] = (tokens[i].value === '(' || tokens[i].value === '[' || tokens[i].value === '{') ? (i > 0 ? prevNonOpener[i - 1] : -1) : i
  }
  const composedAt = (idx) => {
    if (inComposition[idx] === 1) return true
    const nextScanned = nextNonCloser[idx + 1]
    const nextIdx = sameStatement(idx, nextScanned) ? nextScanned : len
    const next = tokens[nextIdx]
    const prevScanned = idx > 0 ? prevNonOpener[idx - 1] : -1
    const prevIdx = sameStatement(idx, prevScanned) ? prevScanned : -1
    const prev = prevIdx >= 0 ? tokens[prevIdx] : undefined
    if (next?.kind === 'str' || prev?.kind === 'str') return true
    if (next?.value === '+' || next?.value === '%' || prev?.value === '+' || prev?.value === '%') return true
    if (next?.value === '.' && sameStatement(idx, nextIdx + 1) && tokens[nextIdx + 1]?.kind === 'id' && /^(?:concat|join)$/i.test(tokens[nextIdx + 1].value)) return true
    return false
  }

  const apiUse = (value) => {
    const folded = fold(value)
    const uses = []
    for (let at = folded.indexOf('api-'); at !== -1; at = folded.indexOf('api-', at + 1)) {
      const before = at === 0 ? '' : folded[at - 1]
      if (before !== '' && /[\w.-]/.test(before)) continue
      const after = at + 4 >= folded.length ? '' : folded[at + 4]
      const bare = after === '' || !/[\w.-]/.test(after)
      const dynamicTail = after === '$' || after === '%' || after === '{'
      if (bare || dynamicTail) uses.push({ bare, dynamicTail })
    }
    return uses
  }

  const assignmentTargetAt = (eqIdx) => {
    if (tokens[eqIdx]?.value !== '=') return undefined
    if (tokens[eqIdx + 1]?.value === '=' || tokens[eqIdx + 1]?.value === '>') return undefined
    if (['=', '+', '-', '*', '/', '%', '!', '<', '>'].includes(tokens[eqIdx - 1]?.value)) return undefined
    const targetIdx = eqIdx > 0 ? prevNonOpener[eqIdx - 1] : -1
    return tokens[targetIdx]?.kind === 'id' ? tokens[targetIdx].value : undefined
  }

  const statements = []
  for (let i = 0; i < len; i += 1) {
    const id = statementAt[i]
    if (statements[id] === undefined) statements[id] = []
    statements[id].push(i)
  }

  const commonPrefix = (a, b) => {
    const out = []
    const limit = Math.min(a.length, b.length)
    for (let k = 0; k < limit; k += 1) {
      if (a[k] !== b[k]) break
      out.push(a[k])
    }
    return out
  }
  const CONTROL_HEADER_KEYWORDS = new Set(['if', 'else', 'elif', 'while', 'for', 'try', 'catch', 'finally'])
  const indentStack = [{ indent: 0, id: 0 }]
  let nextIndentBlockId = 1
  const tainted = new Map()
  let nextStmtConditional = false
  for (const indexes of statements) {
    if (indexes === undefined) continue
    const firstTok = tokens[indexes[0]]
    const lastTok = tokens[indexes[indexes.length - 1]]
    const stmtConditional = nextStmtConditional
    const stmtIndent = lineIndents[firstTok.line] ?? 0
    while (indentStack.length > 1 && indentStack[indentStack.length - 1].indent > stmtIndent) {
      indentStack.pop()
    }
    if (stmtIndent > indentStack[indentStack.length - 1].indent) {
      indentStack.push({ indent: stmtIndent, id: nextIndentBlockId })
      nextIndentBlockId += 1
    }
    const curIndentPath = indentStack.map(frame => frame.id)
    const curIndentBlockId = curIndentPath[curIndentPath.length - 1]
    nextStmtConditional = firstTok?.kind === 'id'
      && CONTROL_HEADER_KEYWORDS.has(firstTok.value)
      && lastTok?.value !== '{'
      && lastTok?.value !== ';'
    for (let pos = 0; pos < indexes.length; pos += 1) {
      const i = indexes[pos]
      const tok = tokens[i]
      if (tok.value === '=') {
        const target = assignmentTargetAt(i)
        if (target !== undefined) {
          let rhsHasApi = false
          let rhsUsesTainted = false
          let rhsDepth = 0
          for (let rhsPos = pos + 1; rhsPos < indexes.length; rhsPos += 1) {
            const rhsIdx = indexes[rhsPos]
            const rhs = tokens[rhsIdx]
            if (rhs.kind === 'punct') {
              if (rhs.value === '(' || rhs.value === '[' || rhs.value === '{') {
                rhsDepth += 1
              } else if (rhs.value === ')' || rhs.value === ']' || rhs.value === '}') {
                if (rhsDepth === 0) break
                rhsDepth -= 1
              }
            }
            if (rhsDepth === 0 && (rhs.value === ',' || rhs.value === ';')) break
            if (rhs.kind === 'str' && apiUse(rhs.value).some(use => use.bare)) rhsHasApi = true
            if (rhs.kind === 'id' && tainted.has(rhs.value)) rhsUsesTainted = true
          }
          const curBlockPath = blockPathAt[i]
          const curBlockId = curBlockPath[curBlockPath.length - 1]
          const isUnconditionalAssign = !stmtConditional && (
            pos === 1
            || (pos === 2 && firstTok?.kind === 'id' && (firstTok.value === 'let' || firstTok.value === 'var' || firstTok.value === 'const'))
          )
          if (rhsHasApi || rhsUsesTainted) {
            const prev = tainted.get(target)
            tainted.set(target, prev === undefined
              ? { blockPath: curBlockPath, indentPath: curIndentPath }
              : { blockPath: commonPrefix(prev.blockPath, curBlockPath), indentPath: commonPrefix(prev.indentPath, curIndentPath) })
          } else if (isUnconditionalAssign) {
            const prev = tainted.get(target)
            const braceDominates = prev !== undefined && prev.blockPath.includes(curBlockId)
            const indentDominates = prev !== undefined && (
              (prev.blockPath.length > 1 && curBlockPath.length > 1)
              || prev.indentPath.includes(curIndentBlockId)
            )
            if (braceDominates && indentDominates) {
              tainted.delete(target)
            }
          }
        }
      }
      if (tok.kind === 'str') {
        const uses = apiUse(tok.value)
        if (uses.some(use => use.dynamicTail)) return true
        if (uses.some(use => use.bare) && composedAt(i)) return true
      }
      if (tok.kind === 'id' && tainted.has(tok.value) && composedAt(i)) return true
    }
  }
  return false
}

// Windows and macOS file systems ignore case.
const fold = text => (process.platform === 'linux' ? text : text.toLowerCase())
const overlap = (a, b) => within(a, b) || within(b, a)
function concatHomePath(homeDir, rest) {
  if (!rest) return homeDir
  const base = homeDir.replace(/[\\/]+$/, '')
  const sepChar = process.platform === 'win32' && homeDir.includes('\\') ? '\\' : '/'
  return `${base}${sepChar}${rest.replace(/^[\\/]+/, '')}`
}
const expandHome = (path) => (path === '~' ? homedir() : /^~[\\/]/.test(path) ? concatHomePath(homedir(), path.slice(2)) : path)
const strings = value => (typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [])
// The same path as a shell writes it: collapsed forward slashes, and on Windows both drive forms.
const normalizeSlashes = text => text.replace(/[\\/]+/g, '/')
const asShell = (path) => {
  const slashed = normalizeSlashes(path)
  const drive = /^([a-z]):\//i.exec(slashed)
  return drive ? [slashed, `/${drive[1]}${slashed.slice(2)}`] : [slashed]
}

const SHELL_GLOB_RE = /[*?[{`$]/
const SHELL_VAR_UNSET = Symbol('shell-var-unset')
const SHELL_VAR_INDETERMINATE = Symbol('shell-var-indeterminate')
const PS_ENV_VAR_STICKY_RE = /env:([A-Za-z_][A-Za-z0-9_]*)/iy
const BARE_VAR_STICKY_RE = /[A-Za-z_][A-Za-z0-9_]*/y
const WIN_VAR_STICKY_RE = /%([A-Za-z_][A-Za-z0-9_]*)%/y
const CD_COMMANDS = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl'])
const MAX_EXPAND_DEPTH = 8
const MAX_EXPAND_VARIANTS = 8
const MAX_GLOB_CELLS = 4096
const MAX_GLOB_WALK_DIRS = 128
const MAX_GLOB_WALK_ENTRIES = 2048
const MAX_GLOB_WALK_DEPTH = 6
const MAX_POSIX_SYMLINKS = 40
const MAX_POSIX_WALK_STEPS = 4096
const MAX_TERMINAL_STATES = 256
const MAX_TERMINAL_BUFFER = 8192
const SHELL_COMPOUND_PREFIX_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{'])
const SHELL_BRANCH_OPEN_KEYWORDS = new Set(['if', 'case', 'for', 'while', 'until', 'select'])
const SHELL_LOOP_OPEN_KEYWORDS = new Set(['for', 'while', 'until', 'select'])
const SHELL_BRANCH_CLOSE_KEYWORDS = new Set(['fi', 'esac', 'done'])
const OPAQUE_CWD_COMMANDS = new Set(['popd', 'source', '.', 'eval', 'exec'])
const NON_FILE_SHELL_COMMANDS = new Set([
  'echo', 'printf', 'true', 'false', 'pwd', 'clear', 'reset',
  'whoami', 'id', 'uname', 'date', 'hostname', 'sleep', 'exit',
  'return', 'export', 'unset', 'readonly', 'declare', 'typeset',
  'local', 'alias', 'unalias', 'kill', 'write-output', 'write-host',
])
const IMPLICIT_CWD_COMMANDS = new Set([
  'ls', 'll', 'la', 'dir', 'find', 'fd', 'fdfind', 'du', 'tree',
  'rg', 'ag', 'ack', 'get-childitem', 'gci',
])
const EXPLICIT_ABS_FILE_COMMANDS = new Set([
  'cat', 'head', 'tail', 'less', 'more', 'nl', 'tac', 'rev',
  'ls', 'll', 'la', 'dir', 'stat', 'file', 'wc',
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack',
  'find', 'fd', 'fdfind', 'du', 'tree',
  'cp', 'mv', 'rm', 'mkdir', 'rmdir', 'touch', 'chmod', 'chown', 'chgrp',
  'ln', 'readlink', 'realpath', 'basename', 'dirname',
  'diff', 'cmp', 'comm', 'sha256sum', 'shasum', 'md5', 'md5sum',
  'base64', 'xxd', 'hexdump', 'od', 'strings',
  'get-content', 'gc', 'get-childitem', 'gci', 'copy-item', 'cpi',
])
const HEAD_TAIL_VALUE_FLAGS = new Set(['-n', '-c', '--lines', '--bytes'])
const GREP_PATH_VALUE_FLAGS = new Set(['-f', '--file', '--exclude-from', '--ignore-file'])
const FIND_EXEC_FLAGS = new Set(['-exec', '-execdir', '-ok', '-okdir'])

function shellExecutableText(toolName, args) {
  if (!args || typeof args !== 'object') return ''
  const fields = SHELL_EXEC_FIELDS[toolName]
  if (fields !== undefined) {
    const parts = []
    for (const field of fields) {
      if (field in args) parts.push(...strings(args[field]))
    }
    return parts.join('\n')
  }
  const parts = []
  for (const [key, value] of Object.entries(args)) {
    if (SHELL_METADATA_FIELDS.has(key)) continue
    parts.push(...strings(value))
  }
  return parts.join('\n')
}

function hasRootBoundary(text, at, len) {
  const before = at === 0 ? '' : text[at - 1]
  if (before !== '' && /[a-z0-9_.-]/i.test(before)) return false
  const after = at + len >= text.length ? '' : text[at + len]
  return after === '' || !/[a-z0-9_.-]/i.test(after)
}

function hasDirPathMatch(text, needle) {
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    if (hasRootBoundary(text, at, needle.length)) return true
  }
  return false
}

function hasFilePrefixMatch(text, needle) {
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const before = at === 0 ? '' : text[at - 1]
    if (before !== '' && /[a-z0-9_.-]/i.test(before)) continue
    const after = at + needle.length >= text.length ? '' : text[at + needle.length]
    if (after === '' || after === '.' || after === '-' || !/[a-z0-9_]/i.test(after)) return true
  }
  return false
}

// Linear/two-pointer glob matcher for `*`, `?`, and `[...]` classes with zero RegExp
// construction and zero exponential backtracking.
function matchGlobSegment(pattern, text) {
  const tokens = []
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '*') {
      if (tokens.at(-1)?.kind !== 'star') tokens.push({ kind: 'star' })
    } else if (ch === '?') {
      tokens.push({ kind: 'any' })
    } else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end === -1) {
        tokens.push({ kind: 'lit', ch: '[' })
      } else {
        const raw = pattern.slice(i + 1, end)
        const negated = raw.startsWith('!') || raw.startsWith('^')
        tokens.push({ kind: 'class', negated, body: negated ? raw.slice(1) : raw })
        i = end
      }
    } else {
      tokens.push({ kind: 'lit', ch })
    }
  }
  const matchClass = (tok, ch) => {
    const code = ch.charCodeAt(0)
    let hit = false
    for (let j = 0; j < tok.body.length; j += 1) {
      if (j + 2 < tok.body.length && tok.body[j + 1] === '-') {
        const lo = tok.body.charCodeAt(j)
        const hi = tok.body.charCodeAt(j + 2)
        if (code >= Math.min(lo, hi) && code <= Math.max(lo, hi)) {
          hit = true
          break
        }
        j += 2
      } else if (tok.body[j] === ch) {
        hit = true
        break
      }
    }
    return tok.negated ? !hit : hit
  }
  let pi = 0
  let ti = 0
  let starPi = -1
  let starTi = -1
  while (ti < text.length) {
    const tok = tokens[pi]
    if (tok !== undefined && (
      tok.kind === 'any'
      || (tok.kind === 'lit' && tok.ch === text[ti])
      || (tok.kind === 'class' && matchClass(tok, text[ti]))
    )) {
      pi += 1
      ti += 1
    } else if (tok !== undefined && tok.kind === 'star') {
      starPi = pi
      starTi = ti
      pi += 1
    } else if (starPi !== -1) {
      pi = starPi + 1
      starTi += 1
      ti = starTi
    } else {
      return false
    }
  }
  while (pi < tokens.length && tokens[pi].kind === 'star') pi += 1
  return pi === tokens.length
}

function globSegmentCouldMatch(pattern, value, { allowFileSuffix = false, allowFilePrefix = false } = {}) {
  if (pattern === '' || pattern === '*' || pattern === '**') return true
  if (allowFilePrefix && (pattern.startsWith(value) || matchGlobSegment(pattern, `${value}x`))) return true
  if (allowFileSuffix && (pattern.startsWith(`${value}.`) || pattern.startsWith(`${value}-`))) return true
  if (/[{$`]/.test(pattern)) {
    const idx = pattern.search(SHELL_GLOB_RE)
    const staticPrefix = idx === -1 ? pattern : pattern.slice(0, idx)
    return staticPrefix === '' || value.startsWith(staticPrefix) || staticPrefix.startsWith(value)
  }
  if (matchGlobSegment(pattern, value)) return true
  if (allowFileSuffix) {
    return matchGlobSegment(pattern, `${value}.tmp`) || matchGlobSegment(pattern, `${value}-wal`)
  }
  return false
}

// Iterative DP glob path matcher with an explicit cell cap (fails closed if exceeded).
function globPathCouldMatch(globSegs, targetSegs, { prefixDir = false, allowFileSuffix = false, allowFilePrefix = false, matchAncestor = false } = {}) {
  const gLen = globSegs.length
  const tLen = targetSegs.length
  if ((gLen + 1) * (tLen + 1) > MAX_GLOB_CELLS) return true
  const stride = tLen + 1
  const dp = new Uint8Array((gLen + 1) * stride)
  for (let gi = 0; gi <= gLen; gi += 1) {
    dp[gi * stride + tLen] = (gi === gLen || prefixDir) ? 1 : 0
  }
  if (matchAncestor) {
    for (let ti = 0; ti <= tLen; ti += 1) {
      dp[gLen * stride + ti] = 1
    }
  }
  for (let gi = gLen - 1; gi >= 0; gi -= 1) {
    const g = globSegs[gi]
    const isDoubleStar = g === '**'
    if (isDoubleStar && dp[(gi + 1) * stride + tLen] === 1) {
      dp[gi * stride + tLen] = 1
    }
    for (let ti = tLen - 1; ti >= 0; ti -= 1) {
      if (isDoubleStar) {
        dp[gi * stride + ti] = (dp[(gi + 1) * stride + ti] || dp[gi * stride + (ti + 1)]) ? 1 : 0
      } else {
        const isLastTarget = ti === tLen - 1
        const segOk = globSegmentCouldMatch(g, targetSegs[ti], {
          allowFileSuffix: allowFileSuffix && isLastTarget && !prefixDir,
          allowFilePrefix: allowFilePrefix && isLastTarget && !prefixDir,
        })
        dp[gi * stride + ti] = (segOk && dp[(gi + 1) * stride + (ti + 1)] === 1) ? 1 : 0
      }
    }
  }
  return dp[0] === 1
}

function lookupShellVar(name, vars, pwd) {
  switch (name.toUpperCase()) {
    case 'HOME': return vars.home
    case 'USERPROFILE': return vars.userProfile
    case 'DSH_HOME': return vars.dshHome
    case 'DS_BOT_HOME': return vars.botHome
    case 'DS_BOT_USER_DSH_HOME': return vars.userDshHome
    case 'PWD': return pwd
    case 'USER':
    case 'USERNAME': return vars.username || undefined
    default: return undefined
  }
}

function packShellVarValues(items, indeterminate = false) {
  let hasUnset = false
  let hasIndet = indeterminate
  const strs = []
  for (const v of items) {
    if (v === SHELL_VAR_UNSET) hasUnset = true
    else if (v === SHELL_VAR_INDETERMINATE) hasIndet = true
    else if (typeof v === 'string') {
      if (v.length <= 4096) strs.push(v)
      else hasIndet = true
    }
  }
  const unique = [...new Set(strs)]
  if (unique.length > MAX_EXPAND_VARIANTS) hasIndet = true
  const out = unique.slice(0, MAX_EXPAND_VARIANTS)
  if (hasUnset) out.push(SHELL_VAR_UNSET)
  if (hasIndet) out.push(SHELL_VAR_INDETERMINATE)
  return out
}

function localVarTrackedCount(map) {
  if (!map) return 0
  return map.parent !== undefined ? (map.trackedCount ?? 0) : map.size
}

function createLocalVarOverlay(parent) {
  let base = parent
  while (base && base.parent !== undefined && base.size === 0
    && (!base.overflowedVars || base.overflowedVars.size === 0)
    && (!base.deletedVars || base.deletedVars.size === 0)) {
    base = base.parent
  }
  const overlay = new Map()
  if (base) {
    overlay.parent = base
    overlay.trackedCount = localVarTrackedCount(base)
  }
  return overlay
}

function getLocalVarEntry(map, name) {
  for (let cur = map; cur !== undefined; cur = cur.parent) {
    if (cur.deletedVars?.has(name)) return undefined
    const val = cur.get(name)
    if (val !== undefined) return val
  }
  return undefined
}

function getLocalVarEntryCI(map, lower) {
  let deletedNames
  for (let cur = map; cur !== undefined; cur = cur.parent) {
    if (deletedNames === undefined) {
      if (cur.lowerMap) {
        const mapped = cur.lowerMap.get(lower)
        if (mapped !== undefined && mapped.length > 0) return mapped
      } else if (cur.size > 0) {
        for (const [key, values] of cur) {
          if (key.toLowerCase() === lower && values.length > 0) return values
        }
      }
    } else if (cur.size > 0) {
      for (const [key, values] of cur) {
        if (!deletedNames.has(key) && key.toLowerCase() === lower && values.length > 0) return values
      }
    }
    if (cur.deletedVars && cur.deletedVars.size > 0) {
      deletedNames ??= new Set()
      for (const d of cur.deletedVars) deletedNames.add(d)
    }
  }
  return undefined
}

function addOverflowedVar(map, name) {
  if (map.parent !== undefined && hasOverflowedVar(map.parent, name)) return
  map.overflowedVars ??= new Set()
  if (map.overflowedVars.has(name)) return
  map.overflowedVars.add(name)
  map.overflowedVarsLower ??= new Map()
  const lower = name.toLowerCase()
  map.overflowedVarsLower.set(lower, (map.overflowedVarsLower.get(lower) ?? 0) + 1)
}

function deleteOverflowedVar(map, name) {
  if (!map.overflowedVars?.delete(name)) return
  if (map.overflowedVarsLower) {
    const lower = name.toLowerCase()
    const count = map.overflowedVarsLower.get(lower) ?? 0
    if (count <= 1) map.overflowedVarsLower.delete(lower)
    else map.overflowedVarsLower.set(lower, count - 1)
  }
}

function hasOverflowedVar(map, name, { caseInsensitive = false } = {}) {
  const lower = caseInsensitive ? name.toLowerCase() : ''
  for (let cur = map; cur !== undefined; cur = cur.parent) {
    if (!cur.overflowedVars || cur.overflowedVars.size === 0) continue
    if (cur.overflowedVars.has(name)) return true
    if (caseInsensitive) {
      if (cur.overflowedVarsLower) {
        if (cur.overflowedVarsLower.has(lower)) return true
      } else {
        for (const key of cur.overflowedVars) {
          if (key.toLowerCase() === lower) return true
        }
      }
    }
  }
  return false
}

function setLocalVarEntry(map, name, packed) {
  const wasPresent = map.parent !== undefined ? getLocalVarEntry(map, name) !== undefined : map.has(name)
  map.deletedVars?.delete(name)
  map.set(name, packed)
  map.lowerMap ??= new Map()
  map.lowerMap.set(name.toLowerCase(), packed)
  deleteOverflowedVar(map, name)
  if (map.parent !== undefined && !wasPresent) map.trackedCount = (map.trackedCount ?? 0) + 1
}

function deleteLocalVarEntry(map, name) {
  const wasPresent = map.parent !== undefined ? getLocalVarEntry(map, name) !== undefined : map.has(name)
  if (!wasPresent) return
  map.delete(name)
  if (map.lowerMap) {
    const lower = name.toLowerCase()
    let replacement
    for (const [k, v] of map) {
      if (k.toLowerCase() === lower && v.length > 0) {
        replacement = v
        break
      }
    }
    if (replacement !== undefined) map.lowerMap.set(lower, replacement)
    else map.lowerMap.delete(lower)
  }
  if (map.parent !== undefined) {
    map.deletedVars ??= new Set()
    map.deletedVars.add(name)
    map.trackedCount = Math.max(0, (map.trackedCount ?? 0) - 1)
  }
}

function resolveShellVarValues(name, vars, pwd, localVars, { caseInsensitive = false } = {}) {
  if (localVars) {
    const direct = getLocalVarEntry(localVars, name)
    if (direct !== undefined && direct.length > 0) return direct
    if (hasOverflowedVar(localVars, name)) return [SHELL_VAR_INDETERMINATE]
    if (caseInsensitive) {
      const lower = name.toLowerCase()
      const mapped = getLocalVarEntryCI(localVars, lower)
      if (mapped !== undefined && mapped.length > 0) return mapped
      if (hasOverflowedVar(localVars, name, { caseInsensitive: true })) {
        return [SHELL_VAR_INDETERMINATE]
      }
    }
  }
  const builtin = lookupShellVar(name, vars, pwd)
  return builtin !== undefined ? [builtin] : undefined
}

function buildIndeterminateWildcard(tail) {
  if (!tail || /[$%]/.test(tail)) return '/**'
  const slashed = tail.replace(/\\/g, '/')
  if (slashed.startsWith('/')) return `/**${slashed}`
  return `/**/*${slashed}`
}

let passwdHomeCache = null
function lookupPosixUserHome(username) {
  if (process.platform === 'win32' || !username || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(username)) {
    return undefined
  }
  const now = Date.now()
  if (passwdHomeCache === null || now - passwdHomeCache.at > 5_000) {
    const map = new Map()
    try {
      const content = readFileSync('/etc/passwd', 'utf8')
      for (const line of content.split('\n')) {
        if (!line || line.startsWith('#')) continue
        const parts = line.split(':')
        if (parts.length >= 6 && parts[0] && parts[5] && parts[5].startsWith('/')) {
          map.set(parts[0], parts[5])
        }
      }
    } catch { /* ignore */ }
    passwdHomeCache = { at: now, map }
  }
  return passwdHomeCache.map.get(username)
}

function expandTildePrefixVariantsWithMeta(value, vars, pwd, localVars) {
  if (typeof value !== 'string' || !value.startsWith('~') || !vars) {
    return { values: [value], indeterminate: false, indeterminateWildcard: undefined }
  }
  if (value === '~' || /^~[\\/]/.test(value)) {
    const rawHomes = resolveShellVarValues('HOME', vars, pwd, localVars)
    const indeterminate = rawHomes?.includes(SHELL_VAR_INDETERMINATE) ?? false
    const strHomes = rawHomes ? rawHomes.filter(v => typeof v === 'string' && v !== '') : []
    const homes = strHomes.length > 0 ? strHomes : (vars.home ? [vars.home] : [])
    if (homes.length === 0 && !indeterminate) {
      return { values: [value], indeterminate: false, indeterminateWildcard: undefined }
    }
    const tail = value === '~' ? '' : value.slice(2)
    const out = [...new Set(homes.map(h => (tail === '' ? h : concatHomePath(h, tail))))]
    const wildcard = indeterminate ? (tail === '' ? '/**' : buildIndeterminateWildcard(`/${tail.replace(/^[\\/]+/, '')}`)) : undefined
    return { values: out, indeterminate, indeterminateWildcard: wildcard }
  }
  const namedMatch = /^~([A-Za-z_][A-Za-z0-9_.-]*)(?:([\\/])(.*))?$/s.exec(value)
  if (namedMatch !== null) {
    const [, user, sep, rest = ''] = namedMatch
    if (vars.username && vars.home && user === vars.username) {
      return {
        values: [sep === undefined ? vars.home : concatHomePath(vars.home, rest)],
        indeterminate: false,
        indeterminateWildcard: undefined,
      }
    }
    const resolvedHome = lookupPosixUserHome(user)
    if (resolvedHome !== undefined) {
      return {
        values: [sep === undefined ? resolvedHome : concatHomePath(resolvedHome, rest)],
        indeterminate: false,
        indeterminateWildcard: undefined,
      }
    }
    if (sep !== undefined) {
      const cleanRest = rest.replace(/^[\\/]+/, '')
      const wildcard = cleanRest === '' ? '/**' : buildIndeterminateWildcard(`/${cleanRest}`)
      return { values: [value], indeterminate: true, indeterminateWildcard: wildcard }
    }
  }
  return { values: [value], indeterminate: false, indeterminateWildcard: undefined }
}

function stripShellPrefix(value, pat, longest) {
  if (!pat) return value
  if (!/[*?[]/.test(pat)) return value.startsWith(pat) ? value.slice(pat.length) : value
  if (value.length > 512) return value
  if (longest) {
    for (let k = value.length; k >= 0; k -= 1) {
      if (matchGlobSegment(pat, value.slice(0, k))) return value.slice(k)
    }
  } else {
    for (let k = 0; k <= value.length; k += 1) {
      if (matchGlobSegment(pat, value.slice(0, k))) return value.slice(k)
    }
  }
  return value
}

function stripShellSuffix(value, pat, longest) {
  if (!pat) return value
  if (!/[*?[]/.test(pat)) return value.endsWith(pat) ? value.slice(0, value.length - pat.length) : value
  if (value.length > 512) return value
  if (longest) {
    for (let k = 0; k <= value.length; k += 1) {
      if (matchGlobSegment(pat, value.slice(k))) return value.slice(0, k)
    }
  } else {
    for (let k = value.length; k >= 0; k -= 1) {
      if (matchGlobSegment(pat, value.slice(k))) return value.slice(0, k)
    }
  }
  return value
}

function expandBracedShellParam(inner, vars, pwd, localVars, depth) {
  if (inner === '') return undefined
  if (depth >= MAX_EXPAND_DEPTH) return [SHELL_VAR_INDETERMINATE]
  const psMatch = /^env:([A-Za-z_][A-Za-z0-9_]*)$/i.exec(inner)
  if (psMatch !== null) {
    return resolveShellVarValues(psMatch[1], vars, pwd, localVars, { caseInsensitive: true })
  }
  const indirectMatch = /^!([A-Za-z_][A-Za-z0-9_]*)$/.exec(inner)
  if (indirectMatch !== null) {
    const targets = resolveShellVarValues(indirectMatch[1], vars, pwd, localVars)
    if (!targets) return undefined
    const out = []
    let indet = targets.includes(SHELL_VAR_INDETERMINATE)
    for (const target of targets) {
      if (typeof target !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(target)) continue
      const resolved = resolveShellVarValues(target, vars, pwd, localVars)
      if (resolved) {
        if (resolved.includes(SHELL_VAR_INDETERMINATE)) indet = true
        out.push(...resolved)
      }
    }
    const packed = packShellVarValues(out, indet)
    return packed.length > 0 ? packed : undefined
  }
  const nameMatch = /^([A-Za-z_][A-Za-z0-9_]*)(.*)$/s.exec(inner)
  if (nameMatch === null) return undefined
  const [, name, rest] = nameMatch
  const vals = resolveShellVarValues(name, vars, pwd, localVars)
  if (rest === '') return vals

  const expandWord = word => expandShellExprVariantsWithMeta(word, vars, pwd, localVars, depth + 1)
  const hasUnset = vals === undefined || vals.includes(SHELL_VAR_UNSET)
  const hasIndeterminate = vals !== undefined && vals.includes(SHELL_VAR_INDETERMINATE)
  const strVals = vals ? vals.filter(v => typeof v === 'string') : []
  const hasEmpty = strVals.includes('')

  const defaultMatch = /^:?[-=?](.*)$/s.exec(rest)
  if (defaultMatch !== null) {
    const colon = rest.startsWith(':')
    const out = colon ? strVals.filter(v => v !== '') : [...strVals]
    let indet = hasIndeterminate
    if (hasUnset || hasIndeterminate || (colon && hasEmpty)) {
      const word = defaultMatch[1]
      if (word !== '') {
        const expanded = expandWord(word)
        if (expanded.indeterminate) indet = true
        out.push(...expanded.values)
      }
    }
    const packed = packShellVarValues(out, indet)
    return packed.length > 0 ? packed : undefined
  }
  const altMatch = /^:?\+(.*)$/s.exec(rest)
  if (altMatch !== null) {
    const colon = rest.startsWith(':')
    const isSetEnough = hasIndeterminate || (colon ? strVals.some(v => v !== '') : strVals.length > 0)
    const out = []
    let indet = hasIndeterminate
    const word = altMatch[1]
    if (isSetEnough || vals === undefined) {
      const expanded = expandWord(word)
      if (expanded.indeterminate) indet = true
      if (isSetEnough || expanded.values.some(v => v !== word)) out.push(...expanded.values)
    }
    if ((hasUnset && vals !== undefined) || (colon && hasEmpty)) out.push('')
    const packed = packShellVarValues(out, indet)
    return packed.length > 0 ? packed : undefined
  }
  if (vals === undefined) return undefined

  const wrapResult = mapped => {
    const items = [...mapped]
    if (hasUnset) items.push(SHELL_VAR_UNSET)
    return packShellVarValues(items, hasIndeterminate)
  }

  const prefixMatch = /^(##?)(.*)$/s.exec(rest)
  if (prefixMatch !== null) {
    const isLongest = prefixMatch[1] === '##'
    const pat = expandWord(prefixMatch[2]).values[0] ?? prefixMatch[2]
    return wrapResult(strVals.map(v => stripShellPrefix(v, pat, isLongest)))
  }
  const suffixMatch = /^(%%?)(.*)$/s.exec(rest)
  if (suffixMatch !== null) {
    const isLongest = suffixMatch[1] === '%%'
    const pat = expandWord(suffixMatch[2]).values[0] ?? suffixMatch[2]
    return wrapResult(strVals.map(v => stripShellSuffix(v, pat, isLongest)))
  }
  const replaceMatch = /^(\/\/?)([^/]*)(?:\/(.*))?$/s.exec(rest)
  if (replaceMatch !== null) {
    const isGlobal = replaceMatch[1] === '//'
    const pat = expandWord(replaceMatch[2]).values[0] ?? replaceMatch[2]
    const rep = expandWord(replaceMatch[3] ?? '').values[0] ?? (replaceMatch[3] ?? '')
    return wrapResult(strVals.map((v) => {
      if (!pat) return v
      if (pat.startsWith('#')) {
        const p = pat.slice(1)
        return p && !/[*?[]/.test(p) && v.startsWith(p) ? rep + v.slice(p.length) : v
      }
      if (pat.startsWith('%')) {
        const p = pat.slice(1)
        return p && !/[*?[]/.test(p) && v.endsWith(p) ? v.slice(0, v.length - p.length) + rep : v
      }
      if (!/[*?[]/.test(pat)) return isGlobal ? v.replaceAll(pat, rep) : v.replace(pat, rep)
      return v
    }))
  }
  const sliceMatch = /^:\s*(-?\d+)(?:\s*:\s*(-?\d+))?$/.exec(rest)
  if (sliceMatch !== null) {
    const offset = Number.parseInt(sliceMatch[1], 10)
    const length = sliceMatch[2] !== undefined ? Number.parseInt(sliceMatch[2], 10) : undefined
    return wrapResult(strVals.map((v) => {
      const start = offset < 0 ? Math.max(0, v.length + offset) : offset
      if (length === undefined) return v.slice(start)
      if (length < 0) return v.slice(start, Math.max(start, v.length + length))
      return v.slice(start, start + length)
    }))
  }
  if (/^(?:\^\^|@U)$/.test(rest)) return wrapResult(strVals.map(v => v.toUpperCase()))
  if (/^(?:,,|@L)$/.test(rest)) return wrapResult(strVals.map(v => v.toLowerCase()))
  // Conservatively keep the known base value for other POSIX/bash parameter operators.
  return vals
}

function expandShellExprVariantsWithMeta(text, vars, pwd, localVars, depth = 0, maxOutputLen = 4096) {
  if (typeof text !== 'string' || text === '' || !vars) {
    return { values: [text], indeterminate: false, indeterminateWildcard: undefined }
  }
  if (depth >= MAX_EXPAND_DEPTH) {
    const hasExpr = text.includes('$') || text.includes('%')
    return {
      values: [text],
      indeterminate: hasExpr,
      indeterminateWildcard: hasExpr ? '/**' : undefined,
    }
  }
  let acc = ['']
  let indeterminate = false
  let lastIndetEnd = -1
  let braceCloseMap = null
  const findMatchingCloseBrace = (openIdx) => {
    if (braceCloseMap === null) {
      braceCloseMap = new Map()
      const stack = []
      for (let k = 0; k < text.length; k += 1) {
        const c = text[k]
        if (c === '\\' && k + 1 < text.length) { k += 1; continue }
        if (c === '{') stack.push(k)
        else if (c === '}' && stack.length > 0) braceCloseMap.set(stack.pop(), k)
      }
    }
    return braceCloseMap.get(openIdx) ?? -1
  }
  const appendChoices = (choices, spanEnd) => {
    if (acc.length === 1 && choices.length === 1) {
      if (acc[0].length + choices[0].length > maxOutputLen) {
        indeterminate = true
        if (spanEnd > lastIndetEnd) lastIndetEnd = spanEnd
      } else {
        acc[0] += choices[0]
      }
      return
    }
    const next = []
    const seenNext = new Set()
    let overflowed = false
    for (const prefix of acc) {
      for (const piece of choices) {
        if (prefix.length + piece.length > maxOutputLen) {
          overflowed = true
          continue
        }
        const combined = prefix + piece
        if (seenNext.has(combined)) continue
        if (next.length >= MAX_EXPAND_VARIANTS) {
          overflowed = true
          break
        }
        seenNext.add(combined)
        next.push(combined)
      }
      if (overflowed && next.length >= MAX_EXPAND_VARIANTS) break
    }
    if (overflowed) {
      indeterminate = true
      if (spanEnd > lastIndetEnd) lastIndetEnd = spanEnd
    }
    acc = next.length > 0 ? next : acc
  }
  const resolveChoices = (rawVals, fallback, spanEnd) => {
    if (rawVals === undefined) return [fallback]
    const out = []
    for (const v of rawVals) {
      if (v === SHELL_VAR_INDETERMINATE) {
        indeterminate = true
        if (spanEnd > lastIndetEnd) lastIndetEnd = spanEnd
      } else if (v === SHELL_VAR_UNSET) {
        out.push('')
      } else if (typeof v === 'string') {
        out.push(v)
      }
    }
    return out.length > 0 ? [...new Set(out)] : ['']
  }
  let litStart = 0
  const flushLit = (end) => {
    if (end > litStart) appendChoices([text.slice(litStart, end)], end)
  }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '$') {
      if (text[i + 1] === '{') {
        const closeIdx = findMatchingCloseBrace(i + 1)
        if (closeIdx !== -1) {
          const inner = text.slice(i + 2, closeIdx)
          const vals = expandBracedShellParam(inner, vars, pwd, localVars, depth)
          if (vals !== undefined) {
            flushLit(i)
            appendChoices(resolveChoices(vals, text.slice(i, closeIdx + 1), closeIdx + 1), closeIdx + 1)
            litStart = closeIdx + 1
          }
          i = closeIdx
          continue
        }
        continue
      }
      PS_ENV_VAR_STICKY_RE.lastIndex = i + 1
      const psVar = PS_ENV_VAR_STICKY_RE.exec(text)
      if (psVar !== null) {
        const end = i + 1 + psVar[0].length
        const vals = resolveShellVarValues(psVar[1], vars, pwd, localVars, { caseInsensitive: true })
        if (vals !== undefined) {
          flushLit(i)
          appendChoices(resolveChoices(vals, text.slice(i, end), end), end)
          litStart = end
        }
        i = end - 1
        continue
      }
      BARE_VAR_STICKY_RE.lastIndex = i + 1
      const bareVar = BARE_VAR_STICKY_RE.exec(text)
      if (bareVar !== null) {
        const end = i + 1 + bareVar[0].length
        const vals = resolveShellVarValues(bareVar[0], vars, pwd, localVars)
        if (vals !== undefined) {
          flushLit(i)
          appendChoices(resolveChoices(vals, text.slice(i, end), end), end)
          litStart = end
        }
        i = end - 1
        continue
      }
    } else if (ch === '%') {
      WIN_VAR_STICKY_RE.lastIndex = i
      const winVar = WIN_VAR_STICKY_RE.exec(text)
      if (winVar !== null) {
        const end = i + winVar[0].length
        const vals = resolveShellVarValues(winVar[1], vars, pwd, localVars, { caseInsensitive: true })
        if (vals !== undefined) {
          flushLit(i)
          appendChoices(resolveChoices(vals, winVar[0], end), end)
          litStart = end
        }
        i = end - 1
        continue
      }
    }
  }
  flushLit(text.length)
  return {
    values: [...new Set(acc)],
    indeterminate,
    indeterminateWildcard: indeterminate ? buildIndeterminateWildcard(lastIndetEnd >= 0 ? text.slice(lastIndetEnd) : '') : undefined,
  }
}

function expandShellTokenVariantsWithMeta(token, vars, pwd, localVars, depth = 0) {
  if (typeof token !== 'string' || token === '' || !vars) {
    return { values: [token], indeterminate: false, indeterminateWildcard: undefined }
  }
  const exprMeta = expandShellExprVariantsWithMeta(token, vars, pwd, localVars, depth)
  const out = []
  let indeterminate = exprMeta.indeterminate
  let wildcard = exprMeta.indeterminateWildcard
  for (const variant of exprMeta.values) {
    const tildeMeta = expandTildePrefixVariantsWithMeta(variant, vars, pwd, localVars)
    if (tildeMeta.indeterminate) {
      indeterminate = true
      if (wildcard === undefined) wildcard = tildeMeta.indeterminateWildcard
      else if (tildeMeta.indeterminateWildcard !== wildcard) wildcard = '/**'
    }
    for (const tilde of tildeMeta.values) {
      if (out.length >= MAX_EXPAND_VARIANTS * 2) {
        indeterminate = true
        wildcard = '/**'
        break
      }
      out.push(tilde)
    }
  }
  return {
    values: [...new Set(out)],
    indeterminate,
    indeterminateWildcard: indeterminate ? (wildcard ?? '/**') : undefined,
  }
}

function expandShellTokenVariants(token, vars, pwd, localVars, depth = 0) {
  return expandShellTokenVariantsWithMeta(token, vars, pwd, localVars, depth).values
}

function expandShellToken(token, vars, pwd, localVars) {
  return expandShellTokenVariants(token, vars, pwd, localVars)[0] ?? token
}

function expandShellText(text, vars, pwd, localVars) {
  if (typeof text !== 'string' || text === '' || !vars) return text
  const envExpanded = expandShellExprVariantsWithMeta(text, vars, pwd, localVars, 0, Math.max(4096, text.length + 4096)).values[0] ?? text
  if (!vars.home || !envExpanded.includes('~')) return envExpanded
  const userPart = vars.username ? vars.username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : ''
  const tildeRe = userPart
    ? new RegExp(`(^|[\\s"'=:,;(|&\`<>])~(?:${userPart})?(?=[\\\\/]|$|[\\s"'\`;|&)><,])`, 'g')
    : /(^|[\s"'=:,;(|&`<>])~(?=[\\/]|$|[\s"'`;|&)><,])/g
  return envExpanded.replace(tildeRe, (_, prefix) => `${prefix}${vars.home}`)
}

const hasDotDotSegment = value => typeof value === 'string' && /(?:^|[\\/])\.\.(?:$|[\\/])/.test(value)

// Resolve a POSIX path component-by-component in OS order so symlinks are followed
// BEFORE applying `..` (matching kernel pathname resolution rather than lexical `path.resolve`).
// Protects against symlink loops and handles non-existent tail components gracefully.
function walkRealPosixSync(rawPath, baseDir) {
  if (typeof rawPath !== 'string' || rawPath === '') return undefined
  if (process.platform === 'win32') {
    return baseDir === undefined ? resolve(rawPath) : resolve(baseDir, rawPath)
  }
  const combined = []
  if (!rawPath.startsWith('/')) {
    const absBase = typeof baseDir === 'string' && baseDir !== ''
      ? (baseDir.startsWith('/') ? baseDir : resolve(baseDir))
      : process.cwd()
    for (const seg of absBase.split('/')) {
      if (seg !== '' && seg !== '.') combined.push(seg)
    }
  }
  for (const seg of rawPath.split('/')) {
    if (seg !== '' && seg !== '.') combined.push(seg)
  }
  const stack = combined.reverse()
  let cur = '/'
  let symlinks = 0
  let steps = 0
  while (stack.length > 0 && steps < MAX_POSIX_WALK_STEPS) {
    steps += 1
    const seg = stack.pop()
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      cur = dirname(cur)
      continue
    }
    const next = cur === '/' ? `/${seg}` : `${cur}/${seg}`
    if (symlinks >= MAX_POSIX_SYMLINKS) {
      cur = next
      continue
    }
    let stat
    try {
      stat = lstatSync(next)
    } catch {
      cur = next
      continue
    }
    if (stat.isSymbolicLink()) {
      let target
      try {
        target = readlinkSync(next)
      } catch {
        cur = next
        continue
      }
      symlinks += 1
      if (target.startsWith('/')) cur = '/'
      const targetSegs = target.split('/')
      for (let i = targetSegs.length - 1; i >= 0; i -= 1) {
        const ts = targetSegs[i]
        if (ts !== '' && ts !== '.') stack.push(ts)
      }
    } else {
      cur = next
    }
  }
  while (stack.length > 0) {
    const seg = stack.pop()
    if (seg === '..') cur = dirname(cur)
    else if (seg !== '' && seg !== '.') cur = cur === '/' ? `/${seg}` : `${cur}/${seg}`
  }
  return cur
}

function resolvePathVariants(raw, baseDir) {
  const variants = new Set()
  const add = (candidate) => {
    if (!candidate) return
    const slashed = process.platform === 'win32' ? candidate : candidate.replace(/\\/g, '/')
    variants.add(baseDir === undefined ? resolve(slashed) : resolve(baseDir, slashed))
    if (hasDotDotSegment(slashed) || hasDotDotSegment(baseDir)) {
      const walked = walkRealPosixSync(slashed, baseDir)
      if (walked) variants.add(walked)
    }
  }
  add(raw)
  if (raw.includes('/') && raw.includes('\\')) {
    add(raw.replace(/\\(.)/g, '$1'))
  }
  return [...variants]
}

// Extract every source and destination path from an apply_patch input.
function patchPathsOf(args) {
  const input = args?.input
  if (typeof input !== 'string' || input === '') return []
  const paths = new Set()
  if (typeof parsePatch === 'function') {
    try {
      for (const op of parsePatch(input)) {
        if (typeof op.path === 'string' && op.path !== '') paths.add(expandHome(op.path))
        if (typeof op.moveTo === 'string' && op.moveTo !== '') paths.add(expandHome(op.moveTo))
      }
      return [...paths]
    } catch {
      // Fall through to header scan so malformed or partial patches still cannot bypass fences.
    }
  }
  for (const line of input.split(/\r?\n/)) {
    const match = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/.exec(line)
    if (match !== null && match[1] !== '') paths.add(expandHome(match[1]))
  }
  return [...paths]
}

const DIRECT_HOST_MODULES = new Set([
  'fs', 'node:fs', 'fs/promises', 'node:fs/promises',
  'child_process', 'node:child_process',
])
const DIRECT_HOST_EXPLICIT_MODULES = new Set([
  'node:fs', 'node:fs/promises', 'node:child_process',
])
const PROCESS_ESCAPE_PROPS = new Set(['binding', 'dlopen', 'getBuiltinModule'])

// Tokenize JS/TS code enough to detect direct host escape imports/calls (node:fs,
// child_process, process.binding/dlopen/getBuiltinModule) while ignoring comments and
// code embedded inside string/template payloads passed to tools.write/edit.
function hasDirectHostModuleAccess(code) {
  const tokens = []
  const templateBraceStack = []
  let i = 0
  const len = code.length
  const prevCanEndExpr = () => {
    const prev = tokens.at(-1)
    if (prev === undefined) return false
    if (prev.kind === 'id') return !['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'await', 'yield', 'else', 'do'].includes(prev.value)
    return prev.kind === 'str' || prev.kind === 'num' || prev.value === ')' || prev.value === ']' || prev.value === '}'
  }
  const readTemplateChunk = () => {
    let val = ''
    let hasExpr = false
    while (i < len) {
      const ch = code[i]
      if (ch === '\\' && i + 1 < len) {
        val += code[i + 1]
        i += 2
        continue
      }
      if (ch === '`') {
        i += 1
        return { val, closed: true, hasExpr }
      }
      if (ch === '$' && code[i + 1] === '{') {
        i += 2
        templateBraceStack.push(0)
        hasExpr = true
        return { val, closed: false, hasExpr }
      }
      val += ch
      i += 1
    }
    return { val, closed: true, hasExpr }
  }

  while (i < len) {
    const ch = code[i]
    if (/\s/.test(ch)) { i += 1; continue }
    if (ch === '/' && code[i + 1] === '/') {
      i += 2
      while (i < len && code[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    if (ch === '/' && !prevCanEndExpr()) {
      i += 1
      let inClass = false
      while (i < len) {
        const rc = code[i]
        if (rc === '\\' && i + 1 < len) { i += 2; continue }
        if (rc === '[') inClass = true
        else if (rc === ']') inClass = false
        else if (rc === '/' && !inClass) { i += 1; break }
        else if (rc === '\n' || rc === '\r') break
        i += 1
      }
      tokens.push({ kind: 'regex', value: '' })
      continue
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch
      i += 1
      let val = ''
      while (i < len && code[i] !== quote) {
        if (code[i] === '\\' && i + 1 < len) {
          val += code[i + 1]
          i += 2
          continue
        }
        if (code[i] === '\n' || code[i] === '\r') break
        val += code[i]
        i += 1
      }
      if (code[i] === quote) i += 1
      tokens.push({ kind: 'str', value: val })
      continue
    }
    if (ch === '`') {
      i += 1
      const chunk = readTemplateChunk()
      tokens.push({ kind: chunk.closed && !chunk.hasExpr ? 'str' : 'tpl', value: chunk.val })
      continue
    }
    if (ch === '{' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] += 1
      tokens.push({ kind: 'punct', value: '{' })
      i += 1
      continue
    }
    if (ch === '}' && templateBraceStack.length > 0) {
      if (templateBraceStack[templateBraceStack.length - 1] === 0) {
        templateBraceStack.pop()
        i += 1
        readTemplateChunk()
        tokens.push({ kind: 'tpl', value: '' })
        continue
      }
      templateBraceStack[templateBraceStack.length - 1] -= 1
      tokens.push({ kind: 'punct', value: '}' })
      i += 1
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i
      i += 1
      while (i < len && /[\w$]/.test(code[i])) i += 1
      tokens.push({ kind: 'id', value: code.slice(start, i) })
      continue
    }
    if (/[0-9]/.test(ch)) {
      const start = i
      i += 1
      while (i < len && /[\w.]/.test(code[i])) i += 1
      tokens.push({ kind: 'num', value: code.slice(start, i) })
      continue
    }
    tokens.push({ kind: 'punct', value: ch })
    i += 1
  }

  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t]
    const next = tokens[t + 1]
    const next2 = tokens[t + 2]
    if (tok.kind === 'str' && DIRECT_HOST_EXPLICIT_MODULES.has(tok.value)) return true
    if (tok.kind === 'id' && tok.value === 'from' && next?.kind === 'str' && DIRECT_HOST_MODULES.has(next.value)) return true
    if (tok.kind === 'id' && tok.value === 'import' && next?.kind === 'str' && DIRECT_HOST_MODULES.has(next.value)) return true
    if (tok.kind === 'id' && (tok.value === 'import' || tok.value === 'require' || tok.value === 'getBuiltinModule')
      && next?.kind === 'punct' && next.value === '('
      && next2?.kind === 'str' && DIRECT_HOST_MODULES.has(next2.value)) return true
    if (tok.kind === 'id' && tok.value === 'process') {
      if (next?.kind === 'punct' && next.value === '.' && next2?.kind === 'id' && PROCESS_ESCAPE_PROPS.has(next2.value)) return true
      if (next?.kind === 'punct' && next.value === '?' && next2?.kind === 'punct' && next2.value === '.'
        && tokens[t + 3]?.kind === 'id' && PROCESS_ESCAPE_PROPS.has(tokens[t + 3].value)) return true
      if (next?.kind === 'punct' && next.value === '[' && next2?.kind === 'str' && PROCESS_ESCAPE_PROPS.has(next2.value)) return true
      if (next?.kind === 'punct' && next.value === '?' && next2?.kind === 'punct' && next2.value === '.'
        && tokens[t + 3]?.kind === 'punct' && tokens[t + 3].value === '['
        && tokens[t + 4]?.kind === 'str' && PROCESS_ESCAPE_PROPS.has(tokens[t + 4].value)) return true
    }
  }
  return false
}

const HOST_UNAMBIGUOUS_FILES = PRIVACY_LISTS.hostUnambiguousFiles
const HOST_UNAMBIGUOUS_FILE_SET = new Set(HOST_UNAMBIGUOUS_FILES.map(fold))
const HOME_GENERIC_FILES = PRIVACY_LISTS.homeGenericFiles
const DSH_GENERIC_FILES = PRIVACY_LISTS.dshGenericFiles
const HOST_GENERIC_FILES = PRIVACY_LISTS.hostGenericFiles
const BARE_KNOWN_HOST_DIRS = new Set(PRIVACY_LISTS.bareKnownHostDirs)

const isHomeVarKey = key => typeof key === 'string' && /^(?:HOME|USERPROFILE)$/i.test(key)

function resolveCodeHostExpr(expr, vars) {
  if (!vars) return undefined
  const trimmed = expr.trim()
  if (trimmed === '') return undefined
  const envKeyMatch = /^(?:os\.environ\s*\[\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\1\s*\]|os\.environ\.get\s*\(\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\3(?:\s*,[^)]*)?\)|os\.getenv\s*\(\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\5(?:\s*,[^)]*)?\)|process\.env\.([A-Za-z_][A-Za-z0-9_]*)|process\.env\s*\[\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\8\s*\]|ENV\s*\[\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\10\s*\]|ENV\.fetch\s*\(\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\12(?:\s*,[^)]*)?\)|\$ENV\s*\{\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\14\s*\}|(?:\$_ENV|\$_SERVER)\s*\[\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\16\s*\]|getenv\s*\(\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\18\s*\)|\$env:([A-Za-z_][A-Za-z0-9_]*)|\$\{env:([A-Za-z_][A-Za-z0-9_]*)\})$/i.exec(trimmed)
  if (envKeyMatch !== null) {
    const key = envKeyMatch[2] ?? envKeyMatch[4] ?? envKeyMatch[6] ?? envKeyMatch[7]
      ?? envKeyMatch[9] ?? envKeyMatch[11] ?? envKeyMatch[13] ?? envKeyMatch[15]
      ?? envKeyMatch[17] ?? envKeyMatch[19] ?? envKeyMatch[20] ?? envKeyMatch[21]
    return key ? lookupShellVar(key, vars, undefined) : undefined
  }
  if (/^(?:(?:os\.)?homedir\s*\(\s*\)|(?:pathlib\.)?Path\.home\s*\(\s*\)|Dir\.home(?:\s*\(\s*\))?|os\.path\.expanduser\s*\(\s*(['"])~\1\s*\)|File\.expand_path\s*\(\s*(['"])~\2\s*\)|(?:\[(?:System\.)?Environment\]::)?GetFolderPath\s*\(\s*(['"])UserProfile\3\s*\))$/i.test(trimmed)) {
    return vars.home
  }
  return undefined
}

function unquoteCodeLiteralWithMeta(expr, vars) {
  const trimmed = expr.trim()
  if (trimmed.length < 2) return undefined
  const q = trimmed[0]
  if ((q !== '\'' && q !== '"' && q !== '`') || trimmed[trimmed.length - 1] !== q) return undefined
  // Ensure no unescaped matching quote inside.
  for (let i = 1; i < trimmed.length - 1; i += 1) {
    if (trimmed[i] === '\\') { i += 1; continue }
    if (trimmed[i] === q) return undefined
  }
  let inner = trimmed.slice(1, -1).replace(/\\([\\'"`])/g, '$1')
  let hasHome = false
  if (q === '`' && vars && inner.includes('${')) {
    let out = ''
    let pos = 0
    while (pos < inner.length) {
      const start = inner.indexOf('${', pos)
      if (start === -1) {
        out += inner.slice(pos)
        break
      }
      const end = inner.indexOf('}', start + 2)
      if (end === -1) {
        out += inner.slice(pos)
        break
      }
      out += inner.slice(pos, start)
      const body = inner.slice(start + 2, end)
      const resolved = resolveCodeHostExpr(body, vars)
      if (resolved !== undefined) {
        out += resolved
        hasHome = true
      } else {
        out += inner.slice(start, end + 1)
      }
      pos = end + 1
    }
    inner = out
  }
  return { value: inner, hasHome }
}

function joinCodeSegments(segments, isResolve) {
  let acc = ''
  for (const seg of segments) {
    if (!seg) continue
    if (acc === '') {
      acc = seg
    } else if (isResolve && /^([a-z]:[\\/]|[\\/])/i.test(seg)) {
      acc = seg
    } else {
      acc = `${acc.replace(/[\\/]+$/, '')}/${seg.replace(/^[\\/]+/, '')}`
    }
  }
  return acc
}

const JS_REGEX_PREFIX_CHARS = new Set(['(', '[', '{', '}', ',', ':', '=', ';', '?', '!', '&', '|', '<', '>', '*', '%', '^', '~', '...'])
const JS_REGEX_PREFIX_KEYWORDS = new Set(['return', 'case', 'throw', 'in', 'typeof', 'void', 'delete', 'new', 'await', 'yield', 'else', 'do', 'export', 'default'])
const JS_DECL_KEYWORDS = new Set(['var', 'let', 'const'])
const JS_CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with'])
const JS_UNICODE_ID_START_RE = /^\p{ID_Start}$/u
const JS_UNICODE_ID_CONTINUE_RE = /^\p{ID_Continue}$/u

// Single-pass O(n) tokenizer for codePathCandidates — never rescans unclosed delimiters.
function scanCodeTokens(text, vars, { lines = false, comments = undefined } = {}) {
  const tokens = []
  const len = text.length
  const jsComments = comments === 'js'
  const isBreak = c => c === '\n' || c === '\r' || (jsComments && (c === '\u2028' || c === '\u2029'))
  const parenControlStack = []
  let i = 0
  let line = 1
  let noMoreJsBlockClose = false
  let noMorePwshBlockClose = false
  let noRegexCloseLine = -1
  let noBracketCloseLine = -1
  const isMemberPropAt = (idIdx) => {
    const prev = tokens[idIdx - 1]
    if (prev === undefined) return false
    if (prev.kind === 'punct' && prev.value === '.') return true
    if (prev.kind === 'other' && prev.value === '#') {
      const before = tokens[idIdx - 2]
      return before?.kind === 'punct' && before.value === '.'
    }
    return false
  }
  const isForOfLhsEnd = (idx) => {
    const tok = tokens[idx]
    if (tok === undefined) return false
    if (tok.kind === 'punct') {
      return tok.value === ']' || tok.value === '}' || (tok.value === ')' && !tok._controlClose)
    }
    if (tok.kind === 'id') {
      return isMemberPropAt(idx)
        || (!JS_REGEX_PREFIX_KEYWORDS.has(tok.value) && !JS_DECL_KEYWORDS.has(tok.value))
    }
    return false
  }
  const push = (kind, value, startLine, extra) => {
    const token = extra === undefined ? { kind, value } : { kind, value, ...extra }
    if (lines) token.line = startLine
    if (jsComments) {
      if (kind === 'punct' && value === '(') {
        const prevIdx = tokens.length - 1
        const prev = tokens[prevIdx]
        const isForAwait = prev?.kind === 'id'
          && prev.value === 'await'
          && !isMemberPropAt(prevIdx)
          && tokens[prevIdx - 1]?.kind === 'id'
          && tokens[prevIdx - 1].value === 'for'
          && !isMemberPropAt(prevIdx - 1)
        const isDirectControl = prev?.kind === 'id'
          && JS_CONTROL_PAREN_KEYWORDS.has(prev.value)
          && !isMemberPropAt(prevIdx)
        const frameKind = isForAwait ? 'for' : (isDirectControl ? (prev.value === 'for' ? 'for' : 'ctrl') : '')
        parenControlStack.push({ kind: frameKind, sawSemi: false, sawTopEq: false, sawOf: false, nested: 0 })
      } else if (kind === 'punct' && value === ')') {
        const frame = parenControlStack.pop()
        token._controlClose = Boolean(frame?.kind)
      } else {
        const top = parenControlStack[parenControlStack.length - 1]
        if (top?.kind === 'for') {
          if (kind === 'punct' && (value === '{' || value === '[')) {
            top.nested += 1
          } else if (kind === 'punct' && (value === '}' || value === ']') && top.nested > 0) {
            top.nested -= 1
          } else if (top.nested === 0 && kind === 'other' && value === ';') {
            top.sawSemi = true
          } else if (top.nested === 0 && kind === 'punct' && value === '=') {
            top.sawTopEq = true
          } else if (top.nested === 0 && !top.sawSemi && !top.sawTopEq && !top.sawOf
            && kind === 'id' && value === 'of' && !isMemberPropAt(tokens.length) && isForOfLhsEnd(tokens.length - 1)) {
            token._forOfSep = true
            top.sawOf = true
          }
        }
      }
    }
    tokens.push(token)
  }
  const canStartJsRegex = () => {
    const prevIdx = tokens.length - 1
    const prev = tokens[prevIdx]
    if (prev === undefined) return true
    if (prev.kind === 'id') {
      if (isMemberPropAt(prevIdx)) return false
      if (prev.value === 'of') return prev._forOfSep === true
      return JS_REGEX_PREFIX_KEYWORDS.has(prev.value)
    }
    if (prev.kind === 'str') return false
    if (prev.value === ')') return prev._controlClose === true
    if (prev.value === '+' || prev.value === '-') {
      const prev2 = tokens[tokens.length - 2]
      if (prev2?.value === prev.value && prev2.line === prev.line) return prev.line < line
      return true
    }
    return JS_REGEX_PREFIX_CHARS.has(prev.value)
  }
  while (i < len) {
    const ch = text[i]
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      i += 1
      continue
    }
    if (isBreak(ch)) {
      if (ch === '\r' && text[i + 1] === '\n') i += 2
      else i += 1
      line += 1
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const start = i
      const startLine = line
      i += 1
      let closed = false
      while (i < len) {
        const sc = text[i]
        if (sc === '\\' && i + 1 < len) {
          if (text[i + 1] === '\r' && text[i + 2] === '\n') { line += 1; i += 3; continue }
          if (isBreak(text[i + 1])) line += 1
          i += 2
          continue
        }
        if (sc === '\r' || sc === '\n') break
        if (jsComments && (sc === '\u2028' || sc === '\u2029')) {
          line += 1
          i += 1
          continue
        }
        if (sc === ch) {
          closed = true
          i += 1
          break
        }
        i += 1
      }
      if (closed) {
        const unquoted = unquoteCodeLiteralWithMeta(text.slice(start, i), vars)
        if (unquoted !== undefined) push('str', unquoted.value, startLine, { hasHome: unquoted.hasHome })
      }
      continue
    }
    if (jsComments && ch === '/') {
      if (text[i + 1] === '/') {
        i += 2
        while (i < len && !isBreak(text[i])) i += 1
        continue
      }
      if (text[i + 1] === '*') {
        if (!noMoreJsBlockClose) {
          let j = i + 2
          let blockLines = 0
          let closedBlock = false
          while (j < len) {
            if (text[j] === '*' && text[j + 1] === '/') {
              j += 2
              closedBlock = true
              break
            }
            if (isBreak(text[j])) {
              if (text[j] === '\r' && text[j + 1] === '\n') j += 2
              else j += 1
              blockLines += 1
              continue
            }
            j += 1
          }
          if (closedBlock) {
            i = j
            line += blockLines
            continue
          }
          noMoreJsBlockClose = true
        }
      } else if (line !== noRegexCloseLine && canStartJsRegex()) {
        let j = i + 1
        let inClass = false
        let closedRegex = false
        while (j < len) {
          const rc = text[j]
          if (isBreak(rc)) break
          if (rc === '\\' && j + 1 < len && !isBreak(text[j + 1])) {
            j += 2
            continue
          }
          if (rc === '[' && !inClass) {
            if (line === noBracketCloseLine) {
              inClass = true
              break
            }
            inClass = true
          } else if (rc === ']' && inClass) {
            inClass = false
          } else if (rc === '/' && !inClass) {
            closedRegex = true
            j += 1
            break
          }
          j += 1
        }
        if (closedRegex) {
          while (j < len && /[a-z]/i.test(text[j])) j += 1
          push('other', 'regex', line)
          i = j
          continue
        }
        if (inClass) noBracketCloseLine = line
        else noRegexCloseLine = line
      }
    }
    if ((comments === 'hash' || comments === 'pwsh') && ch === '#') {
      i += 1
      while (i < len && text[i] !== '\n' && text[i] !== '\r') i += 1
      continue
    }
    if (comments === 'pwsh' && ch === '<' && text[i + 1] === '#' && !noMorePwshBlockClose) {
      let j = i + 2
      let blockLines = 0
      let closedBlock = false
      while (j < len) {
        if (text[j] === '#' && text[j + 1] === '>') {
          j += 2
          closedBlock = true
          break
        }
        if (text[j] === '\r' && text[j + 1] === '\n') { j += 2; blockLines += 1; continue }
        if (text[j] === '\n' || text[j] === '\r') blockLines += 1
        j += 1
      }
      if (closedBlock) {
        i = j
        line += blockLines
        continue
      }
      noMorePwshBlockClose = true
    }
    if (jsComments && ch === '.' && text[i + 1] === '.' && text[i + 2] === '.') {
      push('punct', '...', line)
      i += 3
      continue
    }
    const isAsciiIdStart = (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_' || (jsComments && ch === '$')
    let idStartStep = isAsciiIdStart ? 1 : 0
    if (idStartStep === 0 && jsComments && ch.charCodeAt(0) > 127) {
      const cp = text.codePointAt(i)
      if (JS_UNICODE_ID_START_RE.test(String.fromCodePoint(cp))) idStartStep = cp > 0xffff ? 2 : 1
    }
    if (idStartStep > 0) {
      const start = i
      const startLine = line
      i += idStartStep
      while (i < len) {
        const ic = text[i]
        if ((ic >= 'A' && ic <= 'Z') || (ic >= 'a' && ic <= 'z') || (ic >= '0' && ic <= '9') || ic === '_' || (jsComments && ic === '$')) {
          i += 1
        } else if (jsComments && ic.charCodeAt(0) > 127) {
          const cp = text.codePointAt(i)
          if (JS_UNICODE_ID_CONTINUE_RE.test(String.fromCodePoint(cp))) i += cp > 0xffff ? 2 : 1
          else break
        } else {
          break
        }
      }
      push('id', text.slice(start, i), startLine)
      continue
    }
    if (ch === '+' || ch === '/' || ch === ',' || ch === '(' || ch === ')'
      || ch === '[' || ch === ']' || ch === '{' || ch === '}'
      || ch === '.' || ch === ':' || ch === '$' || ch === '=') {
      push('punct', ch, line)
      i += 1
      continue
    }
    push('other', ch, line)
    i += 1
  }
  return tokens
}

function skipBoundedParen(tokens, openIdx, maxTokens = 16) {
  let depth = 1
  const limit = Math.min(tokens.length, openIdx + 1 + maxTokens)
  for (let i = openIdx + 1; i < limit; i += 1) {
    if (tokens[i].kind === 'punct') {
      if (tokens[i].value === '(') depth += 1
      else if (tokens[i].value === ')') {
        depth -= 1
        if (depth === 0) return i + 1
      }
    }
  }
  return -1
}

function matchCodeHostExprAt(tokens, t, vars) {
  if (!vars) return null
  const tok = tokens[t]
  if (tok === undefined) return null
  const isId = (idx, name) => tokens[idx]?.kind === 'id' && tokens[idx].value.toLowerCase() === name
  const isPunct = (idx, p) => tokens[idx]?.kind === 'punct' && tokens[idx].value === p
  const strKey = (idx) => (tokens[idx]?.kind === 'str' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tokens[idx].value) ? tokens[idx].value : null)
  const expandTildeStr = (str) => {
    if (!vars.home || typeof str !== 'string') return undefined
    if (str === '~') return vars.home
    if (/^~[\\/]/.test(str)) return concatHomePath(vars.home, str.slice(2))
    return undefined
  }

  // `os.environ['KEY']`, `os.environ.get('KEY'[, ...])`, `os.getenv('KEY'[, ...])`,
  // `os.homedir()`, `os.path.expanduser('~' | '~/...')`
  if (isId(t, 'os') && isPunct(t + 1, '.')) {
    if (isId(t + 2, 'environ')) {
      if (isPunct(t + 3, '[') && isPunct(t + 5, ']')) {
        const key = strKey(t + 4)
        const value = key ? lookupShellVar(key, vars, undefined) : undefined
        return value !== undefined ? { value, nextT: t + 6, isPathHome: false, hasHome: isHomeVarKey(key) } : null
      }
      if (isPunct(t + 3, '.') && isId(t + 4, 'get') && isPunct(t + 5, '(')) {
        const key = strKey(t + 6)
        if (!key) return null
        const closeNext = skipBoundedParen(tokens, t + 5)
        if (closeNext === -1) return null
        const value = lookupShellVar(key, vars, undefined)
        return value !== undefined ? { value, nextT: closeNext, isPathHome: false, hasHome: isHomeVarKey(key) } : null
      }
    }
    if (isId(t + 2, 'getenv') && isPunct(t + 3, '(')) {
      const key = strKey(t + 4)
      if (!key) return null
      const closeNext = skipBoundedParen(tokens, t + 3)
      if (closeNext === -1) return null
      const value = lookupShellVar(key, vars, undefined)
      return value !== undefined ? { value, nextT: closeNext, isPathHome: false, hasHome: isHomeVarKey(key) } : null
    }
    if (isId(t + 2, 'homedir') && isPunct(t + 3, '(') && isPunct(t + 4, ')')) {
      return vars.home !== undefined ? { value: vars.home, nextT: t + 5, isPathHome: false, hasHome: true } : null
    }
    if (isId(t + 2, 'path') && isPunct(t + 3, '.') && isId(t + 4, 'expanduser')
      && isPunct(t + 5, '(') && tokens[t + 6]?.kind === 'str' && isPunct(t + 7, ')')) {
      const expanded = expandTildeStr(tokens[t + 6].value)
      return expanded !== undefined ? { value: expanded, nextT: t + 8, isPathHome: false, hasHome: true } : null
    }
  }

  // `process.env.KEY` or `process.env['KEY']`
  if (isId(t, 'process') && isPunct(t + 1, '.') && isId(t + 2, 'env')) {
    if (isPunct(t + 3, '.') && tokens[t + 4]?.kind === 'id') {
      const key = tokens[t + 4].value
      const value = lookupShellVar(key, vars, undefined)
      return value !== undefined ? { value, nextT: t + 5, isPathHome: false, hasHome: isHomeVarKey(key) } : null
    }
    if (isPunct(t + 3, '[') && isPunct(t + 5, ']')) {
      const key = strKey(t + 4)
      const value = key ? lookupShellVar(key, vars, undefined) : undefined
      return value !== undefined ? { value, nextT: t + 6, isPathHome: false, hasHome: isHomeVarKey(key) } : null
    }
  }

  // `homedir()`
  if (isId(t, 'homedir') && isPunct(t + 1, '(') && isPunct(t + 2, ')')) {
    return vars.home !== undefined ? { value: vars.home, nextT: t + 3, isPathHome: false, hasHome: true } : null
  }

  // `Path.home()` or `pathlib.Path.home()`
  if (isId(t, 'pathlib') && isPunct(t + 1, '.') && isId(t + 2, 'path')
    && isPunct(t + 3, '.') && isId(t + 4, 'home') && isPunct(t + 5, '(') && isPunct(t + 6, ')')) {
    return vars.home !== undefined ? { value: vars.home, nextT: t + 7, isPathHome: true, hasHome: true } : null
  }
  if (isId(t, 'path') && isPunct(t + 1, '.') && isId(t + 2, 'home') && isPunct(t + 3, '(') && isPunct(t + 4, ')')) {
    return vars.home !== undefined ? { value: vars.home, nextT: t + 5, isPathHome: true, hasHome: true } : null
  }

  // `Dir.home` / `Dir.home()`
  if (isId(t, 'dir') && isPunct(t + 1, '.') && isId(t + 2, 'home')) {
    const nextT = isPunct(t + 3, '(') && isPunct(t + 4, ')') ? t + 5 : t + 3
    return vars.home !== undefined ? { value: vars.home, nextT, isPathHome: false, hasHome: true } : null
  }

  // `File.expand_path('~' | '~/...')`
  if (isId(t, 'file') && isPunct(t + 1, '.') && isId(t + 2, 'expand_path')
    && isPunct(t + 3, '(') && tokens[t + 4]?.kind === 'str' && isPunct(t + 5, ')')) {
    const expanded = expandTildeStr(tokens[t + 4].value)
    return expanded !== undefined ? { value: expanded, nextT: t + 6, isPathHome: false, hasHome: true } : null
  }

  // `GetFolderPath('UserProfile')`
  if (isId(t, 'getfolderpath') && isPunct(t + 1, '(') && tokens[t + 2]?.kind === 'str'
    && tokens[t + 2].value.toLowerCase() === 'userprofile' && isPunct(t + 3, ')')) {
    return vars.home !== undefined ? { value: vars.home, nextT: t + 4, isPathHome: false, hasHome: true } : null
  }

  // `ENV['KEY']` or `ENV.fetch('KEY'[, ...])`
  if (isId(t, 'env')) {
    if (isPunct(t + 1, '[') && isPunct(t + 3, ']')) {
      const key = strKey(t + 2)
      const value = key ? lookupShellVar(key, vars, undefined) : undefined
      return value !== undefined ? { value, nextT: t + 4, isPathHome: false, hasHome: isHomeVarKey(key) } : null
    }
    if (isPunct(t + 1, '.') && isId(t + 2, 'fetch') && isPunct(t + 3, '(')) {
      const key = strKey(t + 4)
      if (!key) return null
      const closeNext = skipBoundedParen(tokens, t + 3)
      if (closeNext === -1) return null
      const value = lookupShellVar(key, vars, undefined)
      return value !== undefined ? { value, nextT: closeNext, isPathHome: false, hasHome: isHomeVarKey(key) } : null
    }
  }

  // `getenv('KEY')`
  if (isId(t, 'getenv') && isPunct(t + 1, '(') && isPunct(t + 3, ')')) {
    const key = strKey(t + 2)
    const value = key ? lookupShellVar(key, vars, undefined) : undefined
    return value !== undefined ? { value, nextT: t + 4, isPathHome: false, hasHome: isHomeVarKey(key) } : null
  }

  // `$ENV{KEY}`, `$_ENV['KEY']`, `$_SERVER['KEY']`, `$env:KEY`, `${env:KEY}`
  if (isPunct(t, '$')) {
    if (isId(t + 1, 'env') && isPunct(t + 2, '{') && isPunct(t + 4, '}')) {
      const key = tokens[t + 3]?.kind === 'id' ? tokens[t + 3].value : strKey(t + 3)
      const value = key ? lookupShellVar(key, vars, undefined) : undefined
      return value !== undefined ? { value, nextT: t + 5, isPathHome: false, hasHome: isHomeVarKey(key) } : null
    }
    if (isId(t + 1, 'env') && isPunct(t + 2, ':') && tokens[t + 3]?.kind === 'id') {
      const key = tokens[t + 3].value
      const value = lookupShellVar(key, vars, undefined)
      return value !== undefined ? { value, nextT: t + 4, isPathHome: false, hasHome: isHomeVarKey(key) } : null
    }
    if (isPunct(t + 1, '{') && isId(t + 2, 'env') && isPunct(t + 3, ':') && tokens[t + 4]?.kind === 'id' && isPunct(t + 5, '}')) {
      const key = tokens[t + 4].value
      const value = lookupShellVar(key, vars, undefined)
      return value !== undefined ? { value, nextT: t + 6, isPathHome: false, hasHome: isHomeVarKey(key) } : null
    }
    if ((isId(t + 1, '_env') || isId(t + 1, '_server')) && isPunct(t + 2, '[') && isPunct(t + 4, ']')) {
      const key = strKey(t + 3)
      const value = key ? lookupShellVar(key, vars, undefined) : undefined
      return value !== undefined ? { value, nextT: t + 5, isPathHome: false, hasHome: isHomeVarKey(key) } : null
    }
  }
  return null
}

function interpolateCodeBindings(str, localBindings, vars) {
  let hasHome = false
  if (!str.includes('{') && !str.includes('$')) return { value: str, hasHome }
  let out = str
  if (vars) {
    // Perl `"$ENV{HOME}/..."` and PowerShell `"$env:HOME/..."` string interpolations
    out = out.replace(/\$ENV\s*\{\s*(['"]?)(HOME|USERPROFILE)\1\s*\}|\$env:(HOME|USERPROFILE)\b/gi, (full, _q, k1, k2) => {
      const resolved = lookupShellVar(k1 ?? k2, vars, undefined)
      if (resolved !== undefined) {
        hasHome = true
        return resolved
      }
      return full
    })
  }
  out = out.replace(/[$#]?\{([^{}]{1,128})\}/g, (full, inner) => {
    const trimmed = inner.trim()
    if (localBindings && /^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
      const bound = localBindings.get(trimmed)
      if (bound !== undefined) {
        if (bound.hasHome) hasHome = true
        return bound.value
      }
    }
    if (vars) {
      const resolved = resolveCodeHostExpr(trimmed, vars)
      if (resolved !== undefined) {
        hasHome = true
        return resolved
      }
    }
    return full
  })
  return { value: out, hasHome }
}

function matchCodeJoinCallAt(tokens, idx, vars, localBindings, opts = {}) {
  let cur = idx
  // Skip receiver chains like `os.path.join(`, `path.join(`, `File.join(`, `File::Spec->catfile(`.
  for (let hops = 0; hops < 6 && cur < tokens.length; hops += 1) {
    const tk = tokens[cur]
    if (tk?.kind === 'id'
      && (tk.value === 'join' || tk.value === 'resolve' || tk.value === 'Path' || tk.value === 'catfile')
      && tokens[cur + 1]?.kind === 'punct' && tokens[cur + 1].value === '(') {
      const parsed = parseCodeJoinCallArgs(tokens, cur + 1, vars, localBindings, opts)
      if (parsed !== null) {
        const joined = joinCodeSegments(parsed.args, tk.value === 'resolve')
        return {
          value: joined,
          nextT: parsed.nextT,
          isPathHome: tk.value === 'Path',
          isJoinCall: true,
          hasHome: parsed.hasHome,
        }
      }
      return null
    }
    if (tk?.kind === 'id' && tokens[cur + 1]?.kind === 'punct' && (tokens[cur + 1].value === '.' || tokens[cur + 1].value === ':')) {
      cur += 2
      if (tokens[cur]?.kind === 'punct' && tokens[cur].value === ':') cur += 1
      continue
    }
    if (tk?.kind === 'id' && tokens[cur + 1]?.kind === 'other' && tokens[cur + 1].value === '-'
      && tokens[cur + 2]?.kind === 'other' && tokens[cur + 2].value === '>') {
      cur += 3
      continue
    }
    break
  }
  return null
}

function matchCodeAtomAt(tokens, t, vars, localBindings, opts = {}) {
  const tok = tokens[t]
  if (tok === undefined) return null
  if (tok.kind === 'str') {
    const interp = interpolateCodeBindings(tok.value, localBindings, vars)
    return { value: interp.value, nextT: t + 1, isPathHome: false, isJoinCall: false, hasHome: Boolean(tok.hasHome || interp.hasHome) }
  }
  const depth = opts.depth ?? 0
  if (tok.kind === 'punct' && tok.value === '(' && depth < 8) {
    const inner = matchCodePathExprAt(tokens, t + 1, vars, localBindings, { ...opts, depth: depth + 1 })
    if (inner !== null && tokens[inner.nextT]?.kind === 'punct' && tokens[inner.nextT].value === ')') {
      return {
        value: inner.value,
        nextT: inner.nextT + 1,
        isPathHome: inner.isPathHome,
        isJoinCall: inner.isJoinCall,
        hasHome: inner.hasHome,
      }
    }
    return null
  }
  if (tok.kind !== 'id' && !(tok.kind === 'punct' && tok.value === '$')) return null
  const host = matchCodeHostExprAt(tokens, t, vars)
  if (host !== null) return { ...host, isJoinCall: false }
  if (depth < 8) {
    const joinCall = matchCodeJoinCallAt(tokens, t, vars, localBindings, { ...opts, depth: depth + 1 })
    if (joinCall !== null) return joinCall
  }
  if (localBindings && tok.kind === 'id' && localBindings.has(tok.value)) {
    const next = tokens[t + 1]
    if (!(next?.kind === 'punct' && (next.value === '(' || next.value === '=' || next.value === '.'))) {
      const bound = localBindings.get(tok.value)
      return { value: bound.value, nextT: t + 1, isPathHome: false, isJoinCall: false, hasHome: bound.hasHome }
    }
  }
  return null
}

function matchCodeAtomChainAt(tokens, t, vars, localBindings, opts = {}) {
  const first = matchCodeAtomAt(tokens, t, vars, localBindings, opts)
  if (first === null) return null
  let acc = first.value
  let cur = first.nextT
  let pieces = 1
  let hasHome = first.hasHome
  let isJoinCall = Boolean(first.isJoinCall)
  while (pieces < 32 && tokens[cur]?.kind === 'punct' && tokens[cur].value === '+') {
    const rhs = matchCodeAtomAt(tokens, cur + 1, vars, localBindings, opts)
    if (rhs === null || acc.length + rhs.value.length > 4096) break
    acc += rhs.value
    if (rhs.hasHome) hasHome = true
    if (rhs.isJoinCall) isJoinCall = true
    cur = rhs.nextT
    pieces += 1
  }
  return { value: acc, nextT: cur, pieces, isPathHome: first.isPathHome, isJoinCall, hasHome }
}

function matchCodePathExprAt(tokens, t, vars, localBindings, opts = {}) {
  const chain = matchCodeAtomChainAt(tokens, t, vars, localBindings, opts)
  if (chain === null) return null
  if (tokens[chain.nextT]?.kind === 'punct' && tokens[chain.nextT].value === '/') {
    const segs = [chain.value]
    let hasHome = chain.hasHome
    let cur = chain.nextT
    while (segs.length < 32 && tokens[cur]?.kind === 'punct' && tokens[cur].value === '/') {
      const nextAtom = matchCodeAtomAt(tokens, cur + 1, vars, localBindings, opts)
      if (nextAtom === null) break
      segs.push(nextAtom.value)
      if (nextAtom.hasHome) hasHome = true
      cur = nextAtom.nextT
    }
    if (segs.length > 1) {
      return {
        value: joinCodeSegments(segs, false),
        nextT: cur,
        pieces: chain.pieces + segs.length - 1,
        isPathHome: chain.isPathHome,
        isJoinCall: chain.isJoinCall,
        hasHome,
      }
    }
  }
  return chain
}

function parseCodeJoinCallArgs(tokens, openParenIdx, vars, localBindings, opts = {}) {
  const { allowUnknown = false, depth = 0 } = opts
  const resolvedArgs = []
  let hasHome = false
  let cur = openParenIdx + 1
  const limit = Math.min(tokens.length, cur + 128)
  let ok = false
  while (cur < limit) {
    if (tokens[cur]?.kind === 'punct' && tokens[cur].value === ')') {
      ok = resolvedArgs.length > 0
      cur += 1
      break
    }
    // Support JS spread (`...parts` / `...[a, b]`) inside join calls.
    if (tokens[cur]?.kind === 'punct' && tokens[cur].value === '.'
      && tokens[cur + 1]?.kind === 'punct' && tokens[cur + 1].value === '.'
      && tokens[cur + 2]?.kind === 'punct' && tokens[cur + 2].value === '.') {
      cur += 3
      if (tokens[cur]?.kind === 'punct' && tokens[cur].value === '[' && depth < 8) {
        const arr = parseCodeArrayLiteral(tokens, cur, vars, localBindings, { ...opts, depth: depth + 1 })
        if (arr !== null) {
          resolvedArgs.push(...arr.items)
          if (arr.hasHome) hasHome = true
          cur = arr.nextT
          if (tokens[cur]?.kind === 'punct' && tokens[cur].value === ',') {
            cur += 1
            continue
          }
          if (tokens[cur]?.kind === 'punct' && tokens[cur].value === ')') {
            ok = resolvedArgs.length > 0
            cur += 1
            break
          }
          break
        }
      }
    }
    const arg = matchCodePathExprAt(tokens, cur, vars, localBindings, opts)
    if (arg !== null) {
      resolvedArgs.push(arg.value)
      if (arg.hasHome) hasHome = true
      cur = arg.nextT
    } else if (allowUnknown) {
      resolvedArgs.push('__unknown__')
      let parenDepth = 0
      while (cur < limit) {
        const p = tokens[cur]
        if (p.kind === 'punct') {
          if (p.value === '(' || p.value === '[' || p.value === '{') parenDepth += 1
          else if (p.value === ')' || p.value === ']' || p.value === '}') {
            if (parenDepth === 0) break
            parenDepth -= 1
          } else if (p.value === ',' && parenDepth === 0) {
            break
          }
        }
        cur += 1
      }
    } else {
      break
    }
    if (tokens[cur]?.kind === 'punct' && tokens[cur].value === ',') {
      cur += 1
      continue
    }
    if (tokens[cur]?.kind === 'punct' && tokens[cur].value === ')') {
      ok = resolvedArgs.length > 0
      cur += 1
      break
    }
    break
  }
  return ok ? { args: resolvedArgs, nextT: cur, hasHome } : null
}

function parseCodeArrayLiteral(tokens, openBracketIdx, vars, localBindings, opts = {}) {
  const items = []
  let hasHome = false
  let cur = openBracketIdx + 1
  const limit = Math.min(tokens.length, cur + 64)
  while (cur < limit) {
    if (tokens[cur]?.kind === 'punct' && tokens[cur].value === ']') {
      return items.length > 0 ? { items, nextT: cur + 1, hasHome } : null
    }
    const item = matchCodePathExprAt(tokens, cur, vars, localBindings, opts)
    if (item === null) return null
    items.push(item.value)
    if (item.hasHome) hasHome = true
    cur = item.nextT
    if (tokens[cur]?.kind === 'punct' && tokens[cur].value === ',') {
      cur += 1
      continue
    }
    if (tokens[cur]?.kind === 'punct' && tokens[cur].value === ']') {
      return items.length > 0 ? { items, nextT: cur + 1, hasHome } : null
    }
    return null
  }
  return null
}

// Extract quoted path-like literals and statically foldable path joins / concatenations
// from run_code or inline script text in a single linear O(n) pass so relative traversals,
// env-var paths, dynamic joins, and symlinks into closed folders are caught without
// quadratic regex scanning on adversarial unclosed inputs.
function codePathCandidates(text, vars, { includeBareFilenames = false, tokens: preTokens } = {}) {
  const found = new Set()
  const addRaw = (raw) => {
    if (!raw || raw.length > 4096) return
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return
    const variants = vars ? expandShellTokenVariants(raw, vars) : [expandHome(raw)]
    for (const expanded of variants) {
      if (!expanded || expanded.includes('${')) continue
      const hasPathShape = /(?:^|[\\/])\.\.(?:$|[\\/])/.test(expanded)
        || /^([a-z]:|[\\/]|~)/i.test(expanded)
        || /[\\/]/.test(expanded)
      if (hasPathShape) {
        found.add(expanded)
      } else if (includeBareFilenames && expanded.length <= 255
        && /^[A-Za-z0-9._-]+$/.test(expanded)
        && (expanded.includes('.') || BARE_KNOWN_HOST_DIRS.has(expanded.toLowerCase()))) {
        found.add(expanded)
      }
    }
  }

  const tokens = preTokens ?? scanCodeTokens(text, vars)
  let lastPlusEnd = -1
  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t]
    if (tok.kind === 'str' && tok.value !== '') {
      addRaw(tok.value)
    }

    if (t >= lastPlusEnd) {
      const chain = matchCodeAtomChainAt(tokens, t, vars)
      if (chain !== null) {
        if (chain.pieces > 1 || chain.isJoinCall) {
          if (chain.value !== '') addRaw(chain.value)
          lastPlusEnd = chain.nextT
        }
        if (chain.isPathHome && chain.pieces === 1 && chain.value
          && tokens[chain.nextT]?.kind === 'punct' && tokens[chain.nextT].value === '/') {
          const segs = [chain.value]
          let cur = chain.nextT
          while (segs.length < 32 && tokens[cur]?.kind === 'punct' && tokens[cur].value === '/') {
            const nextAtom = matchCodeAtomAt(tokens, cur + 1, vars)
            if (nextAtom === null) break
            segs.push(nextAtom.value)
            cur = nextAtom.nextT
          }
          if (segs.length > 1) addRaw(joinCodeSegments(segs, false))
        }
      }
    }

    if (t >= lastPlusEnd && tok.kind === 'id'
      && (tok.value === 'join' || tok.value === 'resolve' || tok.value === 'Path' || tok.value === 'catfile')
      && tokens[t + 1]?.kind === 'punct' && tokens[t + 1].value === '(') {
      const parsed = parseCodeJoinCallArgs(tokens, t + 1, vars)
      if (parsed !== null && parsed.args.length > 0) {
        const joined = joinCodeSegments(parsed.args, tok.value === 'resolve')
        if (joined) addRaw(joined)
      }
    }
  }

  return [...found]
}

// Single-pass O(n) extractor of joined path expressions and path-shaped literals from
// inline interpreter / run_code scripts, resolving simple local string/path variable
// bindings and propagating HOME provenance (`hasHome`) so HOME lookups, protected root
// segments, and generic target filenames (like `.env`) must combine inside the SAME
// path expression or variable dependency chain rather than unrelated statements.
function extractCodePathExpressions(code, vars, preTokens) {
  const tokens = preTokens ?? scanCodeTokens(code, vars)
  const localBindings = new Map()
  const pathExprs = []
  const seenExprs = new Map()
  const addExpr = (expr, hasHome = false) => {
    if (!expr || expr.length > 4096) return
    const existing = seenExprs.get(expr)
    if (existing !== undefined) {
      if (hasHome) existing.hasHome = true
      return
    }
    const entry = { value: expr, hasHome: Boolean(hasHome) }
    seenExprs.set(expr, entry)
    pathExprs.push(entry)
  }

  const exprOpts = { allowUnknown: true }
  let lastPlusEnd = -1
  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t]

    // Record simple local bindings: `sub = 'dsh'`, `h = os.homedir()`, `p = path.join(...)`, `parts = ['Work', 'dsh']`.
    if (tok.kind === 'id'
      && tokens[t + 1]?.kind === 'punct' && tokens[t + 1].value === '='
      && !(tokens[t + 2]?.kind === 'punct' && tokens[t + 2].value === '=')
      && (localBindings.has(tok.value) || localBindings.size < 64)) {
      const rhsStart = t + 2
      if (tokens[rhsStart]?.kind === 'punct' && tokens[rhsStart].value === '[') {
        const arr = parseCodeArrayLiteral(tokens, rhsStart, vars, localBindings, exprOpts)
        if (arr !== null) {
          const joined = joinCodeSegments(arr.items, false)
          if (joined) {
            localBindings.set(tok.value, { value: joined, hasHome: arr.hasHome })
            addExpr(joined, arr.hasHome)
          }
          continue
        }
      }
      const rhsExpr = matchCodePathExprAt(tokens, rhsStart, vars, localBindings, exprOpts)
      if (rhsExpr !== null && rhsExpr.value !== '') {
        localBindings.set(tok.value, { value: rhsExpr.value, hasHome: rhsExpr.hasHome })
        if (rhsExpr.pieces > 1 || rhsExpr.isJoinCall || /[\\/]/.test(rhsExpr.value)) {
          addExpr(rhsExpr.value, rhsExpr.hasHome)
        }
        continue
      }
    }

    if (tok.kind === 'str' && tok.value !== '') {
      const interp = interpolateCodeBindings(tok.value, localBindings, vars)
      const hasHome = Boolean(tok.hasHome || interp.hasHome)
      if (/[\\/]/.test(interp.value)) addExpr(interp.value, hasHome)
    }

    if (t >= lastPlusEnd) {
      const expr = matchCodePathExprAt(tokens, t, vars, localBindings, exprOpts)
      if (expr !== null) {
        if ((expr.pieces > 1 || expr.isJoinCall) && expr.value !== '') {
          addExpr(expr.value, expr.hasHome)
          lastPlusEnd = expr.nextT
        }
      }
    }

    if (tok.kind === 'punct' && tok.value === '[') {
      const arr = parseCodeArrayLiteral(tokens, t, vars, localBindings, exprOpts)
      if (arr !== null) {
        const joined = joinCodeSegments(arr.items, false)
        if (joined) addExpr(joined, arr.hasHome)
      }
    }

    if (t >= lastPlusEnd && tok.kind === 'id'
      && (tok.value === 'join' || tok.value === 'resolve' || tok.value === 'Path' || tok.value === 'catfile')
      && tokens[t + 1]?.kind === 'punct' && tokens[t + 1].value === '(') {
      const parsed = parseCodeJoinCallArgs(tokens, t + 1, vars, localBindings, exprOpts)
      if (parsed !== null) {
        const joined = joinCodeSegments(parsed.args, tok.value === 'resolve')
        if (joined) addExpr(joined, parsed.hasHome)
      }
    }

    // PowerShell `Join-Path $env:HOME 'Work' 'dsh' '.env'`
    if (tok.kind === 'id' && tok.value.toLowerCase() === 'join'
      && tokens[t + 1]?.kind === 'other' && tokens[t + 1].value === '-'
      && tokens[t + 2]?.kind === 'id' && tokens[t + 2].value.toLowerCase() === 'path') {
      const segs = []
      let hasHome = false
      let cur = t + 3
      const limit = Math.min(tokens.length, cur + 32)
      while (cur < limit) {
        if (tokens[cur]?.kind === 'other' && (tokens[cur].value === ';' || tokens[cur].value === '|')) break
        if (tokens[cur]?.kind === 'punct' && tokens[cur].value === ')') break
        if (tokens[cur]?.kind === 'other' && tokens[cur].value === '-' && tokens[cur + 1]?.kind === 'id') {
          cur += 2
          continue
        }
        const atom = matchCodeAtomChainAt(tokens, cur, vars, localBindings)
        if (atom === null) break
        segs.push(atom.value)
        if (atom.hasHome) hasHome = true
        cur = atom.nextT
      }
      if (segs.length > 1) addExpr(joinCodeSegments(segs, false), hasHome)
    }
  }

  return pathExprs
}

function hasHostTargetName(foldedCode, names) {
  for (const name of names) {
    const folded = fold(name)
    for (let at = foldedCode.indexOf(folded); at !== -1; at = foldedCode.indexOf(folded, at + 1)) {
      if (hasRootBoundary(foldedCode, at, folded.length)) return true
    }
  }
  return false
}

// Compute the full relative path segment sequences of protected roots under `$HOME`,
// matching both lexical and symlink-resolved `$HOME`/root forms so unrelated sibling
// projects sharing a top-level folder under `$HOME` (e.g. `~/Work/myproj/.env` vs
// `~/Work/dsh/.env`) are never false-positived.
function hostAnchorPaths(vars, roots) {
  if (!vars?.home) return { segmentLists: [], directRoot: false }
  const homeForms = new Set()
  const addForm = (set, raw) => {
    if (!raw) return
    set.add(fold(normalizeSlashes(resolve(raw))).replace(/\/+$/, ''))
    const walked = walkRealPosixSync(raw)
    if (walked) set.add(fold(normalizeSlashes(walked)).replace(/\/+$/, ''))
  }
  addForm(homeForms, vars.home)

  const seen = new Set()
  const segmentLists = []
  let directRoot = false
  for (const root of roots) {
    if (!root) continue
    const rootForms = new Set()
    addForm(rootForms, root)
    for (const rootKey of rootForms) {
      for (const homeKey of homeForms) {
        if (rootKey === homeKey) {
          directRoot = true
        } else if (rootKey.startsWith(`${homeKey}/`)) {
          const rel = rootKey.slice(homeKey.length + 1)
          if (!seen.has(rel)) {
            seen.add(rel)
            const segs = rel.split('/').filter(Boolean)
            if (segs.length > 0) segmentLists.push(segs)
          }
        }
      }
    }
  }
  return { segmentLists, directRoot }
}

function exprMatchesAnchorRoot(exprValue, { segmentLists, directRoot }) {
  if (directRoot) return true
  if (segmentLists.length === 0 || !exprValue) return false
  const exprSegs = fold(normalizeSlashes(exprValue)).split('/').filter(Boolean)
  for (const segs of segmentLists) {
    if (segs.length === 0 || exprSegs.length < segs.length) continue
    for (let k = 0; k <= exprSegs.length - segs.length; k += 1) {
      let allMatch = true
      for (let m = 0; m < segs.length; m += 1) {
        if (exprSegs[k + m] !== segs[m]) {
          allMatch = false
          break
        }
      }
      if (allMatch) return true
    }
  }
  return false
}

function matchesAnchoredHostExpr(pathExprs, anchor, targetFileNames) {
  if (pathExprs.length === 0) return false
  for (const expr of pathExprs) {
    if (!expr.hasHome) continue
    if (!exprMatchesAnchorRoot(expr.value, anchor)) continue
    if (hasHostTargetName(fold(normalizeSlashes(expr.value)), targetFileNames)) return true
  }
  return false
}

// Conservative detector for inline interpreter (`python3 -c`, `node -e`, `ruby -e`, `perl -e`,
// `pwsh -c`, `run_code`) dynamic path construction combining host env/home lookups with
// protected host filenames or full host-root relative path components, without flagging
// ordinary project paths sharing a parent folder under `$HOME` or unrelated statements.
function detectInlineInterpreterHostAccess(code, vars, { homeRoot, dshRoots = [], tokens } = {}) {
  if (typeof code !== 'string' || code === '') return false
  const folded = fold(normalizeSlashes(code))
  const hasExplicitHostEnv = /\b(?:dsh_home|ds_bot_home|ds_bot_user_dsh_home)\b/i.test(code)
  if (hasExplicitHostEnv) {
    if (hasHostTargetName(folded, HOST_UNAMBIGUOUS_FILES) || hasHostTargetName(folded, HOST_GENERIC_FILES)) {
      return true
    }
  }
  const hasEnvApi = /\b(?:os\.environ|os\.getenv|process\.env|getenv|Sys\.getenv)\b|\bENV\s*\[|\bENV\.fetch\b|\$(?:ENV\s*\{|_ENV\s*\[|_SERVER\s*\[|env:)|\$\{env:/i.test(code)
  const hasHomeVarName = /\b(?:HOME|USERPROFILE)\b/i.test(code)
  const hasHomeApi = /\b(?:os\.homedir|homedir|expanduser|Path\.home|Dir\.home|GetFolderPath)\b/i.test(code)
  if (!((hasEnvApi && hasHomeVarName) || hasHomeApi)) return false

  if (hasHostTargetName(folded, HOST_UNAMBIGUOUS_FILES)) return true

  const needHomeGeneric = hasHostTargetName(folded, HOME_GENERIC_FILES)
  const needDshGeneric = hasHostTargetName(folded, DSH_GENERIC_FILES)
  if (!needHomeGeneric && !needDshGeneric) return false

  const pathExprs = extractCodePathExpressions(code, vars, tokens)
  if (needHomeGeneric && matchesAnchoredHostExpr(pathExprs, hostAnchorPaths(vars, [homeRoot]), HOME_GENERIC_FILES)) {
    return true
  }
  if (needDshGeneric && matchesAnchoredHostExpr(pathExprs, hostAnchorPaths(vars, dshRoots), DSH_GENERIC_FILES)) {
    return true
  }
  return false
}

// Parses shell command text into a flow of simple-command token arrays plus subshell
// push/pop markers and trailing separators (`&&`, `||`, `|`, `;`, etc.) so callers can
// track `cd` / `pushd` / `Set-Location` across chains and subshells accurately.
function parseShellFlow(text) {
  const events = []
  let current = []
  let buf = ''
  let hasToken = false
  let tokenRedir = false
  let tokenQuoted = false
  let tokenUnquotedHash = false
  let nextRedir = false
  let quote = null
  const frames = [] // { kind: '$(' | '`', outerQuote: '"' | null }

  const flushToken = () => {
    if (!hasToken) return
    current.push({ value: buf, redir: tokenRedir, quoted: tokenQuoted, unquotedHash: tokenUnquotedHash })
    buf = ''
    hasToken = false
    tokenRedir = false
    tokenQuoted = false
    tokenUnquotedHash = false
  }
  const flushSegment = (nextSep = '') => {
    flushToken()
    if (current.length > 0) {
      events.push({ kind: 'cmd', tokens: current, nextSep })
      current = []
    }
    nextRedir = false
  }
  const startToken = () => {
    if (!hasToken) {
      hasToken = true
      tokenRedir = nextRedir
      tokenQuoted = false
      tokenUnquotedHash = false
      nextRedir = false
    }
  }

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        startToken()
        buf += ch
      }
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\' && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === '\\' || text[i + 1] === '$' || text[i + 1] === '`')) {
        startToken()
        buf += text[i + 1]
        i += 1
      } else if (ch === '$' && text[i + 1] === '(') {
        frames.push({ kind: '$(', outerQuote: '"' })
        quote = null
        flushSegment('$(')
        events.push({ kind: 'push' })
        i += 1
      } else if (ch === '`') {
        frames.push({ kind: '`', outerQuote: '"' })
        quote = null
        flushSegment('`')
        events.push({ kind: 'push' })
      } else {
        startToken()
        buf += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      startToken()
      tokenQuoted = true
      quote = ch
      continue
    }
    if (ch === '$' && text[i + 1] === '(') {
      frames.push({ kind: '$(', outerQuote: null })
      flushSegment('$(')
      events.push({ kind: 'push' })
      i += 1
      continue
    }
    if (ch === ')' && frames.length > 0 && frames[frames.length - 1].kind === '$(') {
      flushSegment(')')
      events.push({ kind: 'pop' })
      quote = frames.pop().outerQuote
      continue
    }
    if (ch === '(') {
      flushSegment('(')
      events.push({ kind: 'push' })
      continue
    }
    if (ch === ')') {
      flushSegment(')')
      events.push({ kind: 'pop' })
      continue
    }
    if (ch === '`') {
      flushSegment('`')
      if (frames.length > 0 && frames[frames.length - 1].kind === '`') {
        events.push({ kind: 'pop' })
        quote = frames.pop().outerQuote
      } else {
        frames.push({ kind: '`', outerQuote: null })
        events.push({ kind: 'push' })
      }
      continue
    }
    if (ch === '&' && text[i + 1] === '&') {
      flushSegment('&&')
      i += 1
      continue
    }
    if (ch === '|' && text[i + 1] === '|') {
      flushSegment('||')
      i += 1
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&') {
      flushSegment(ch)
      continue
    }
    if (ch === '<' || ch === '>') {
      if (hasToken && /^\d+$/.test(buf)) {
        buf = ''
        hasToken = false
        tokenRedir = false
      } else {
        flushToken()
      }
      if (text[i + 1] === ch || text[i + 1] === '&') i += 1
      nextRedir = true
      continue
    }
    if (/\s/.test(ch)) {
      flushToken()
      continue
    }
    startToken()
    if (ch === '#') tokenUnquotedHash = true
    buf += ch
  }
  flushSegment('')
  return events
}

// Splits shell command text into simple-command token arrays. Breaks on unquoted
// `;`, `\n`, `|`, `&`, `(`, `)`, `` ` ``, and `$(` (even inside double quotes) so
// subshells and command substitutions are inspected independently.
const splitShellCommands = text => parseShellFlow(text).filter(event => event.kind === 'cmd').map(event => event.tokens)

function normalizeCommandName(raw) {
  return raw.replace(/\\/g, '/').replace(/^.*\//, '').replace(/\.exe$/i, '').toLowerCase()
}

function skipCommandWrappers(tokens) {
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (tok.redir) return -1
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(tok.value)) {
      idx += 1
      continue
    }
    const base = normalizeCommandName(tok.value)
    if (base === 'command' || base === 'builtin' || base === 'time' || base === 'nohup' || base === 'doas') {
      idx += 1
      continue
    }
    if (base === 'env') {
      idx += 1
      while (idx < tokens.length && !tokens[idx].redir) {
        const v = tokens[idx].value
        if (v === '-u' || v === '--unset' || v === '-C' || v === '--chdir') { idx += 2; continue }
        if (v.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(v)) { idx += 1; continue }
        break
      }
      continue
    }
    if (base === 'nice' || base === 'ionice' || base === 'stdbuf') {
      idx += 1
      while (idx < tokens.length && !tokens[idx].redir && tokens[idx].value.startsWith('-')) {
        const v = tokens[idx].value
        idx += (v === '-n' || v === '-c' || v === '-i' || v === '-o' || v === '-e') ? 2 : 1
      }
      continue
    }
    if (base === 'sudo') {
      idx += 1
      while (idx < tokens.length && !tokens[idx].redir && tokens[idx].value.startsWith('-')) {
        const v = tokens[idx].value
        idx += (v === '-u' || v === '-g' || v === '-C' || v === '-h' || v === '-p' || v === '-r' || v === '-t') ? 2 : 1
      }
      continue
    }
    if (base === 'timeout') {
      idx += 1
      while (idx < tokens.length && !tokens[idx].redir && tokens[idx].value.startsWith('-')) {
        const v = tokens[idx].value
        idx += (v === '-k' || v === '-s') ? 2 : 1
      }
      if (idx < tokens.length && !tokens[idx].redir) idx += 1
      continue
    }
    if (base === 'xargs') {
      idx += 1
      while (idx < tokens.length && !tokens[idx].redir && tokens[idx].value.startsWith('-')) {
        const v = tokens[idx].value
        idx += (v === '-I' || v === '-J' || v === '-L' || v === '-n' || v === '-P' || v === '-s' || v === '-d' || v === '-a' || v === '-E') ? 2 : 1
      }
      continue
    }
    break
  }
  return idx < tokens.length ? idx : -1
}

function recordLocalVar(map, name, values, { append = false, conditional = false, defaultValues } = {}) {
  if (!name) return
  const existing = getLocalVarEntry(map, name)
  if (existing === undefined && localVarTrackedCount(map) >= 64) {
    addOverflowedVar(map, name)
    return
  }
  let incomingIndeterminate = false
  let incomingUnset = false
  const clean = []
  for (const v of values) {
    if (v === SHELL_VAR_INDETERMINATE) {
      incomingIndeterminate = true
    } else if (v === SHELL_VAR_UNSET) {
      incomingUnset = true
    } else if (typeof v === 'string') {
      if (v.length <= 4096) clean.push(v)
      else incomingIndeterminate = true
    }
  }
  if (clean.length === 0 && !incomingIndeterminate && !incomingUnset) return

  let prev
  if (existing !== undefined) {
    prev = existing
  } else if (defaultValues !== undefined && defaultValues.length > 0) {
    prev = defaultValues.filter(v => typeof v === 'string' && v.length <= 4096)
  } else if (conditional) {
    prev = [SHELL_VAR_UNSET]
  } else {
    prev = []
  }

  let hasUnset = incomingUnset
  let hasIndeterminate = incomingIndeterminate
  const prevStrs = []
  for (const p of prev) {
    if (p === SHELL_VAR_UNSET) hasUnset = true
    else if (p === SHELL_VAR_INDETERMINATE) hasIndeterminate = true
    else if (typeof p === 'string') prevStrs.push(p)
  }

  let nextStrs
  if (append) {
    const base = prevStrs.length > 0 ? prevStrs : ['']
    if (hasUnset && !base.includes('')) base.push('')
    nextStrs = []
    for (const p of base) {
      for (const c of clean) {
        if (p.length + c.length <= 4096) nextStrs.push(p + c)
        else hasIndeterminate = true
      }
    }
    if (conditional) nextStrs = [...prevStrs, ...nextStrs]
    else hasUnset = false
  } else if (conditional) {
    nextStrs = [...prevStrs, ...clean]
  } else {
    nextStrs = clean
    hasUnset = incomingUnset
    hasIndeterminate = incomingIndeterminate
  }

  const uniqueStrs = [...new Set(nextStrs)]
  if (uniqueStrs.length > MAX_EXPAND_VARIANTS) hasIndeterminate = true
  const packed = uniqueStrs.slice(0, MAX_EXPAND_VARIANTS)
  if (hasUnset) packed.push(SHELL_VAR_UNSET)
  if (hasIndeterminate) packed.push(SHELL_VAR_INDETERMINATE)
  setLocalVarEntry(map, name, packed)
}

// A small, fully understood PowerShell subset (straight-line assignments, commands and
// `if`/`elseif`/`else` blocks) translated to an equivalent POSIX script, so the shell flow
// analysis can see that a closed block ends its branch (#3564). Anything outside the subset
// returns null and keeps the existing analysis of the raw text.
const PS_PLAIN_MAX_LENGTH = 16384
const PS_PLAIN_STATEMENTS = new Set(['throw', 'return', 'exit'])
// Read and output commands only: anything that writes (`Set-Content variable:a`), loads code or
// changes location falls back to the raw-text analysis.
const PS_PLAIN_COMMANDS = new Set([
  'cat', 'convertfrom-json', 'convertto-json', 'dir', 'echo', 'gc', 'gci', 'get-childitem', 'get-content',
  'get-date', 'get-filehash', 'get-item', 'get-location', 'join-path', 'ls', 'out-null', 'out-string',
  'resolve-path', 'select-string', 'split-path', 'start-sleep', 'test-path', 'type', 'write-error',
  'write-host', 'write-output', 'write-verbose', 'write-warning',
])
const PS_PLAIN_VARIABLE_PARAMS = [
  'outvariable', 'errorvariable', 'warningvariable', 'informationvariable', 'pipelinevariable',
  'sessionvariable', 'bindingvariable', 'variable',
]
const PS_PLAIN_RESERVED_VARS = new Set([
  '_', 'args', 'consolefilename', 'env', 'error', 'errorview', 'event', 'eventargs', 'eventsubscriber',
  'executioncontext', 'false', 'foreach', 'formatenumerationlimit', 'home', 'host', 'input', 'iscoreclr',
  'islinux', 'ismacos', 'iswindows', 'lastexitcode', 'matches', 'maximumhistorycount', 'myinvocation',
  'nestedpromptlevel', 'null', 'ofs', 'pid', 'profile', 'psboundparameters', 'pscmdlet', 'pscommandpath',
  'psculture', 'psdebugcontext', 'psdefaultparametervalues', 'psedition', 'pshome', 'psitem',
  'psnativecommandargumentpassing', 'psscriptroot', 'pssenderinfo', 'psstyle', 'psuiculture',
  'psversiontable', 'pwd', 'sender', 'shellid', 'sourceargs', 'sourceeventargs', 'stacktrace',
  'switch', 'this', 'true',
])
const PS_PLAIN_COMPARISON = /^-(?:[ci]?(?:eq|ne|lt|le|gt|ge|like|notlike)|and|or|xor)$/
const PS_PLAIN_INTEGER = /^(?:0|[1-9]\d{0,8})$/
const PS_PLAIN_CONSTANTS = new Map([['true', 'True'], ['false', 'False'], ['null', "''"]])

export function plainPowerShellAsPosix(text) {
  if (typeof text !== 'string' || text.length > PS_PLAIN_MAX_LENGTH) return null
  // Only printable ASCII: PowerShell also reads typographic quotes and dashes as syntax.
  if (/[^\x20-\x7e\t\n\r]/.test(text)) return null
  // Provider paths and qualified names can read or write variables, functions and aliases.
  if (/(?:variable|function|alias|env)\s*:|::/i.test(text)) return null
  const fail = Symbol('not plain')
  const reject = () => { throw fail }
  const atoms = []
  const nameAt = (j) => /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(j, j + 128))?.[0]
  const varAt = (j) => {
    const name = nameAt(j + 1)
    // pwsh names may run past the slice and may contain `?` or a drive `:`.
    if (name === undefined || name.length >= 128 || /[\w:?]/.test(text[j + 1 + name.length] ?? '')) reject()
    return name
  }
  try {
    let spaced = true
    for (let i = 0; i < text.length;) {
      const ch = text[i]
      if (ch === ' ' || ch === '\t') {
        spaced = true
        i += 1
      } else if (ch === ',') {
        atoms.push({ t: ',' })
        spaced = true
        i += 1
      } else if (ch === '\n' || ch === '\r' || ch === ';') {
        atoms.push({ t: 'sep', nl: ch !== ';' })
        spaced = true
        i += 1
      } else if ('(){}'.includes(ch)) {
        atoms.push({ t: ch })
        spaced = true
        i += 1
      } else if (ch === "'") {
        const end = text.indexOf("'", i + 1)
        if (end === -1 || text[end + 1] === "'") reject()
        const body = text.slice(i + 1, end)
        if (/[*?[\n\r]/.test(body)) reject()
        atoms.push({ t: 'sq', v: body, spaced })
        spaced = false
        i = end + 1
      } else if (ch === '"') {
        const parts = []
        let lit = ''
        let j = i + 1
        while (j < text.length && text[j] !== '"') {
          const c = text[j]
          if ('`*?[\n\r'.includes(c)) reject()
          if (c === '$') {
            const name = varAt(j)
            if (lit) parts.push({ lit })
            lit = ''
            parts.push({ name: name.toLowerCase() })
            j += 1 + name.length
          } else {
            lit += c
            j += 1
          }
        }
        if (j >= text.length || text[j + 1] === '"') reject()
        if (lit) parts.push({ lit })
        atoms.push({ t: 'dq', parts, spaced })
        spaced = false
        i = j + 1
      } else if (ch === '$') {
        const name = varAt(i)
        atoms.push({ t: 'var', v: name.toLowerCase(), spaced })
        spaced = false
        i += 1 + name.length
      } else {
        const m = /^[A-Za-z0-9_\-./\\:*?~+=]+/.exec(text.slice(i, i + 4096))
        if (m === null) reject()
        atoms.push({ t: 'bare', v: m[0], spaced })
        spaced = false
        i += m[0].length
      }
    }

    let k = 0
    const assigned = new Set()
    const stringVars = new Set()
    const colonVars = new Set()
    const at = () => atoms[k]
    const expect = (t) => {
      while (t === '{' && atoms[k]?.t === 'sep' && atoms[k].nl) k += 1
      if (atoms[k]?.t !== t) reject()
      k += 1
    }
    const isWordAtom = a => a !== undefined && (a.t === 'sq' || a.t === 'dq' || a.t === 'var' || a.t === 'bare')
    // pwsh reads `name:` as a drive or provider, so a `:` may only follow a drive letter that starts a value.
    const colonValue = (pieces) => {
      const segments = pieces.flatMap(a => a.t === 'dq' ? a.parts : [a.t === 'var' ? { name: a.v } : { lit: a.v }])
      let colon = false
      segments.forEach((seg, i) => {
        const has = seg.lit === undefined ? colonVars.has(seg.name) : seg.lit.includes(':')
        if (has && (i > 0 || (seg.lit !== undefined && !/^[A-Za-z]:[\\/][^:]*$/.test(seg.lit)))) reject()
        colon ||= has
      })
      return colon
    }
    const readWords = (commas = true) => {
      const words = []
      let split = true
      for (;;) {
        const a = at()
        // An unquoted `,` builds an array, so each element is its own path argument.
        if (a?.t === ',' && commas && !split && isWordAtom(atoms[k + 1])) {
          k += 1
          split = true
          continue
        }
        if (!isWordAtom(a)) break
        k += 1
        if (split || a.spaced) {
          words.push([a])
        } else {
          // pwsh ends an argument at a closing quote, so a quote never joins its neighbour.
          const prev = words.at(-1).at(-1)
          if (a.t === 'sq' || a.t === 'dq' || prev.t === 'sq' || prev.t === 'dq') reject()
          // An argument starting with `$a.` reads a member of $a, not the text after it.
          if (words.at(-1)[0].t === 'var' && a.t === 'bare' && a.v.startsWith('.')) reject()
          words.at(-1).push(a)
        }
        split = false
      }
      for (const w of words) colonValue(w)
      return words
    }
    const ref = (name, allowConstants, inDoubleQuotes = false) => {
      if (allowConstants && PS_PLAIN_CONSTANTS.has(name)) {
        return inDoubleQuotes && name === 'null' ? '' : PS_PLAIN_CONSTANTS.get(name)
      }
      if (!assigned.has(name)) reject()
      return `\${psv_${name}}`
    }
    const slashes = v => v.replaceAll('\\', '/')
    const emitAtom = (a, allowConstants = false) => {
      if (a.t === 'sq') return `'${slashes(a.v)}'`
      if (a.t === 'var') return ref(a.v, allowConstants)
      if (a.t === 'bare') return slashes(a.v)
      return `"${a.parts.map(p => p.lit === undefined ? ref(p.name, allowConstants, true) : slashes(p.lit)).join('')}"`
    }
    const emitWords = (words, allowConstants = false) =>
      words.map(w => w.map(a => emitAtom(a, allowConstants)).join('')).join(' ')
    const checkParams = (words) => {
      for (const w of words) {
        const m = /^-([A-Za-z]+)(:?)/.exec(w[0].t === 'bare' ? w[0].v : '')
        if (m === null) continue
        if (m[2] === ':') reject()
        const param = m[1].toLowerCase()
        if (param.includes('var') || ['ov', 'ev', 'wv', 'iv', 'pv'].includes(param)
          || PS_PLAIN_VARIABLE_PARAMS.some(p => p.startsWith(param))) reject()
      }
    }

    // Only a comparison of plain values: a command in the condition would run before the branch.
    const condition = () => {
      const words = readWords(false)
      let wantValue = true
      for (const [a, ...rest] of words) {
        if (rest.length > 0) reject()
        const bare = a.t === 'bare' ? a.v.toLowerCase() : undefined
        if (wantValue && bare === '-not') continue
        const ok = wantValue
          ? bare === undefined || PS_PLAIN_INTEGER.test(bare)
          : bare !== undefined && PS_PLAIN_COMPARISON.test(bare)
        if (!ok) reject()
        wantValue = !wantValue
      }
      if (wantValue) reject()
      return emitWords(words, true)
    }
    const ifStatement = () => {
      let out = ''
      let keyword = 'if'
      const snapshot = () => ({ assigned: new Set(assigned), strings: new Set(stringVars), colons: new Set(colonVars) })
      const before = snapshot()
      const restore = (state) => {
        for (const [set, key] of [[assigned, 'assigned'], [stringVars, 'strings'], [colonVars, 'colons']]) {
          set.clear()
          for (const v of state[key]) set.add(v)
        }
      }
      const paths = []
      for (;;) {
        k += 1
        if (keyword === 'else') {
          out += 'else '
        } else {
          expect('(')
          const cond = condition()
          expect(')')
          out += `${keyword === 'if' ? 'if' : 'elif'} Write-Output ${cond}; then `
        }
        expect('{')
        const body = statements(true)
        expect('}')
        paths.push(snapshot())
        restore(before)
        out += `${body.length > 0 ? body.join('; ') : ':'}; `
        let j = k
        while (atoms[j]?.t === 'sep' && atoms[j].nl) j += 1
        const next = atoms[j]?.t === 'bare' ? atoms[j].v.toLowerCase() : ''
        if (keyword === 'else' || (next !== 'elseif' && next !== 'else')) break
        k = j
        keyword = next
      }
      // After the block a variable is assigned (or a string) only if it is on every path,
      // and may hold a `:` if it does on any path.
      if (keyword !== 'else') paths.push(before)
      const onEvery = key => [...paths[0][key]].filter(v => paths.every(path => path[key].has(v)))
      restore({ assigned: onEvery('assigned'), strings: onEvery('strings'), colons: paths.flatMap(path => [...path.colons]) })
      return `${out}fi`
    }
    const assignment = () => {
      const target = atoms[k].v
      if (PS_PLAIN_RESERVED_VARS.has(target) || target.endsWith('preference')) reject()
      k += 2
      const grouped = at()?.t === '('
      if (grouped) k += 1
      const terms = []
      for (;;) {
        const a = at()
        if (!(a?.t === 'sq' || a?.t === 'dq' || a?.t === 'var' || (a?.t === 'bare' && PS_PLAIN_INTEGER.test(a.v)))) reject()
        terms.push(a)
        k += 1
        if (at()?.t !== 'bare' || at().v !== '+') break
        k += 1
      }
      if (grouped) expect(')')
      // `+` only concatenates when the left operand is always a string.
      const [lead] = terms
      const isString = lead.t === 'sq' || lead.t === 'dq' || (lead.t === 'var' && stringVars.has(lead.v))
      if (terms.length > 1 && (!isString || terms.some(t => t.t === 'bare'))) reject()
      const value = terms.map(t => emitAtom(t)).join('')
      if (colonValue(terms)) colonVars.add(target)
      else colonVars.delete(target)
      if (isString && !assigned.has(target)) stringVars.add(target)
      else if (!isString) stringVars.delete(target)
      assigned.add(target)
      return `psv_${target}=${value}`
    }
    // `return`/`throw`/`exit` accept an arbitrary pipeline in pwsh; only 0 arguments or a single
    // plain value atom (integer only for `exit`) stays inside the plain subset.
    const controlStatement = () => {
      const words = readWords(false)
      if (words.length === 0 || words.length > 2 || words[0].length !== 1) reject()
      const lower = words[0][0].v.toLowerCase()
      if (words.length === 2) {
        if (words[1].length !== 1) reject()
        const [arg] = words[1]
        if (lower === 'exit') {
          if (arg.t !== 'bare' || !PS_PLAIN_INTEGER.test(arg.v)) reject()
        } else if (arg.t === 'bare') {
          if (!PS_PLAIN_INTEGER.test(arg.v)) reject()
        } else if (arg.t !== 'sq' && arg.t !== 'dq' && arg.t !== 'var') {
          reject()
        }
      }
      return emitWords(words, true)
    }
    const command = () => {
      const words = readWords()
      if (words.length === 0) reject()
      const head = words[0].length === 1 ? words[0][0] : undefined
      if (head?.t === 'bare') {
        if (!PS_PLAIN_COMMANDS.has(head.v.toLowerCase())) reject()
      } else if (head?.t === 'sq' || head?.t === 'dq') {
        if (words.some(w => w.some(a => a.t === 'bare' && /[=+]|--/.test(a.v)))) reject()
      } else {
        reject()
      }
      checkParams(words)
      // A statement starting with a string is an expression in pwsh, never a command name.
      return head.t === 'bare' ? emitWords(words) : `Write-Output ${emitWords(words)}`
    }
    const statement = () => {
      const a = at()
      if (a.t === 'bare' && a.v.toLowerCase() === 'if') return ifStatement()
      if (a.t === 'bare' && PS_PLAIN_STATEMENTS.has(a.v.toLowerCase())) return controlStatement()
      if (a.t === 'var' && atoms[k + 1]?.t === 'bare' && atoms[k + 1].v === '=') return assignment()
      return command()
    }
    const statements = (inBlock) => {
      const out = []
      for (;;) {
        while (at()?.t === 'sep') k += 1
        const a = at()
        if (a === undefined) {
          if (inBlock) reject()
          return out
        }
        if (a.t === '}') {
          if (!inBlock) reject()
          return out
        }
        out.push(statement())
        const next = at()
        if (next !== undefined && next.t !== 'sep' && next.t !== '}') reject()
      }
    }
    return statements(false).join('\n')
  } catch (err) {
    if (err === fail) return null
    throw err
  }
}

function stripShellCompoundKeywords(tokens, branchDepth, loopDepth = 0) {
  let depth = branchDepth
  let loops = loopDepth
  let openedLoop = false
  let start = 0
  while (start < tokens.length) {
    const tok = tokens[start]
    if (tok.redir || tok.quoted) break
    const lower = tok.value.toLowerCase()
    if (SHELL_BRANCH_OPEN_KEYWORDS.has(lower)) {
      depth += 1
      if (SHELL_LOOP_OPEN_KEYWORDS.has(lower)) {
        loops += 1
        openedLoop = true
      }
      start += 1
      continue
    }
    if (SHELL_BRANCH_CLOSE_KEYWORDS.has(lower)) {
      depth = Math.max(0, depth - 1)
      if (lower === 'done') loops = Math.max(0, loops - 1)
      start += 1
      continue
    }
    if (SHELL_COMPOUND_PREFIX_KEYWORDS.has(lower) || lower === '}') {
      start += 1
      continue
    }
    break
  }
  return { tokens: tokens.slice(start), branchDepth: depth, loopDepth: loops, openedLoop }
}

function applyShellAssignments(tokens, vars, bases, localVars, { conditional = false } = {}) {
  const expandRhs = (raw, sourceVars = localVars) => {
    const out = []
    let indeterminate = false
    for (const baseDir of bases) {
      const meta = expandShellTokenVariantsWithMeta(raw, vars, baseDir, sourceVars)
      out.push(...meta.values)
      if (meta.indeterminate) indeterminate = true
    }
    return packShellVarValues(out, indeterminate)
  }
  const defaultsFor = (name) => {
    const out = []
    for (const baseDir of bases) {
      const def = lookupShellVar(name, vars, baseDir)
      if (def !== undefined) out.push(def)
    }
    return out.length > 0 ? [...new Set(out)] : undefined
  }

  if (tokens.length === 0) return { persistent: false, cmdVars: localVars }

  // PowerShell `$H = VALUE`, `$env:HOME = VALUE`, `$H += VALUE`
  if (tokens.length >= 3 && !tokens[0].redir && !tokens[1].redir && !tokens[2].redir
    && /^\$(?:env:)?[A-Za-z_][A-Za-z0-9_]*$/i.test(tokens[0].value)
    && (tokens[1].value === '=' || tokens[1].value === '+=')) {
    const name = tokens[0].value.replace(/^\$(?:env:)?/i, '')
    const rhs = tokens.slice(2).filter(t => !t.redir).map(t => t.value).join(' ')
    const isAppend = tokens[1].value === '+='
    recordLocalVar(localVars, name, expandRhs(rhs), {
      append: isAppend,
      conditional,
      defaultValues: (conditional || isAppend) ? defaultsFor(name) : undefined,
    })
    return { persistent: true, cmdVars: localVars }
  }
  // PowerShell `$H=VALUE`, `$env:HOME=VALUE`, or `$H+=VALUE`
  if (tokens.length >= 1 && !tokens[0].redir) {
    const psInline = /^\$(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(\+?=)(.*)$/is.exec(tokens[0].value)
    if (psInline !== null) {
      const isAppend = psInline[2] === '+='
      recordLocalVar(localVars, psInline[1], expandRhs(psInline[3]), {
        append: isAppend,
        conditional,
        defaultValues: (conditional || isAppend) ? defaultsFor(psInline[1]) : undefined,
      })
      return { persistent: true, cmdVars: localVars }
    }
  }

  // Leading POSIX assignments: `H=$HOME` (standalone) or `H=$HOME cmd ...` (prefix).
  const leading = []
  let idx = 0
  while (idx < tokens.length && !tokens[idx].redir) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)(.*)$/s.exec(tokens[idx].value)
    if (m === null) break
    leading.push({ name: m[1], append: m[2] === '+=', raw: m[3] })
    idx += 1
  }
  if (leading.length > 0) {
    const hasCommand = idx < tokens.length && !tokens[idx].redir
    const targetMap = hasCommand ? createLocalVarOverlay(localVars) : localVars
    // Command-prefix assignments (`HOME=/safe cmd "$HOME"`) retain prior values in `cmdVars`
    // because the outer shell expands unquoted args with the old value while the child sees the new one.
    const retainPrev = hasCommand || conditional
    for (const assign of leading) {
      const expanded = expandRhs(assign.raw, targetMap)
      recordLocalVar(targetMap, assign.name, expanded, {
        append: assign.append,
        conditional: retainPrev,
        defaultValues: (retainPrev || assign.append) ? defaultsFor(assign.name) : undefined,
      })
    }
    return { persistent: !hasCommand, cmdVars: targetMap }
  }

  // `env NAME=VALUE ... cmd ...` wrapper prefix assignments.
  const first = tokens[0]
  if (!first || first.redir) return { persistent: false, cmdVars: localVars }
  const cmd = normalizeCommandName(first.value)
  if (cmd === 'unset') {
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir || tok.value.startsWith('-')) continue
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(tok.value)) {
        recordLocalVar(localVars, tok.value, [SHELL_VAR_UNSET], {
          conditional,
          defaultValues: conditional ? defaultsFor(tok.value) : undefined,
        })
      }
    }
    return { persistent: true, cmdVars: localVars }
  }
  if (cmd === 'env') {
    const envAssigns = []
    for (let i = 1; i < tokens.length && !tokens[i].redir; i += 1) {
      const v = tokens[i].value
      if (v === '-u' || v === '--unset' || v === '-C' || v === '--chdir') { i += 1; continue }
      if (v.startsWith('-')) continue
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(v)
      if (m === null) break
      envAssigns.push({ name: m[1], raw: m[2] })
    }
    if (envAssigns.length > 0) {
      const targetMap = createLocalVarOverlay(localVars)
      for (const assign of envAssigns) {
        recordLocalVar(targetMap, assign.name, expandRhs(assign.raw, targetMap), {
          conditional: true,
          defaultValues: defaultsFor(assign.name),
        })
      }
      return { persistent: false, cmdVars: targetMap }
    }
  }

  // Declaration builtins: `export`, `local`, `readonly`, `declare`, `typeset`, `set`, `set-variable`
  if (cmd === 'export' || cmd === 'local' || cmd === 'readonly' || cmd === 'declare' || cmd === 'typeset' || cmd === 'set') {
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      if (tok.value.startsWith('-') || (cmd === 'set' && /^\/[ap]$/i.test(tok.value))) continue
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)(.*)$/s.exec(tok.value)
      if (m !== null) {
        const isAppend = m[2] === '+='
        recordLocalVar(localVars, m[1], expandRhs(m[3]), {
          append: isAppend,
          conditional,
          defaultValues: (conditional || isAppend) ? defaultsFor(m[1]) : undefined,
        })
      }
    }
    return { persistent: true, cmdVars: localVars }
  }
  if (cmd === 'set-variable' || cmd === 'sv') {
    let varName
    let varVal
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const lower = tok.value.toLowerCase()
      if (lower === '-name' && i + 1 < tokens.length) { varName = tokens[i + 1].value; i += 1; continue }
      if (lower === '-value' && i + 1 < tokens.length) { varVal = tokens[i + 1].value; i += 1; continue }
      if (lower.startsWith('-')) continue
      if (varName === undefined) varName = tok.value
      else if (varVal === undefined) varVal = tok.value
    }
    if (varName && varVal !== undefined) {
      recordLocalVar(localVars, varName, expandRhs(varVal), {
        conditional,
        defaultValues: conditional ? defaultsFor(varName) : undefined,
      })
    }
    return { persistent: true, cmdVars: localVars }
  }
  return { persistent: false, cmdVars: localVars }
}

const INLINE_SHELL_CMDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'pwsh', 'powershell', 'cmd'])
const INLINE_INTERPRETER_RE = /^(?:python(?:2|3(?:\.\d+)?)?|py|node|nodejs|deno|bun|ruby|perl|php|pwsh|powershell|osascript|lua)$/i

function extractInlineShellScripts(tokens) {
  const cmdIdx = skipCommandWrappers(tokens)
  if (cmdIdx === -1) return []
  const cmd = normalizeCommandName(tokens[cmdIdx].value)
  if (!INLINE_SHELL_CMDS.has(cmd)) return []
  const scripts = []
  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok.redir) continue
    const lower = tok.value.toLowerCase()
    if (cmd === 'cmd' && (lower === '/c' || lower === '/k')) {
      if (i + 1 < tokens.length) scripts.push(tokens.slice(i + 1).filter(t => !t.redir).map(t => t.value).join(' '))
      break
    }
    if ((cmd === 'pwsh' || cmd === 'powershell') && (lower === '-c' || lower === '-command')) {
      if (i + 1 < tokens.length) scripts.push(tokens[i + 1].value)
      break
    }
    if (/^-[a-z]*c[a-z]*$/i.test(tok.value) && tok.value.length <= 4) {
      if (i + 1 < tokens.length && !tokens[i + 1].redir) scripts.push(tokens[i + 1].value)
      break
    }
  }
  return scripts
}

function extractInlineInterpreterScripts(tokens) {
  const cmdIdx = skipCommandWrappers(tokens)
  if (cmdIdx === -1) return []
  const cmd = normalizeCommandName(tokens[cmdIdx].value)
  if (!INLINE_INTERPRETER_RE.test(cmd)) return []
  const scripts = []
  const powerShell = cmd === 'pwsh' || cmd === 'powershell'
  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok.redir) continue
    const val = tok.value
    const lower = val.toLowerCase()
    if (val === '--') break
    if (/^python|^py$/i.test(cmd)) {
      if (val === '-c' && i + 1 < tokens.length && !tokens[i + 1].redir) {
        scripts.push(tokens[i + 1].value)
        break
      }
      if (val.startsWith('-c') && val.length > 2) {
        scripts.push(val.slice(2))
        break
      }
    } else if (cmd === 'node' || cmd === 'nodejs' || cmd === 'deno' || cmd === 'bun') {
      if ((val === '-e' || val === '--eval' || val === '-p' || val === '--print') && i + 1 < tokens.length && !tokens[i + 1].redir) {
        scripts.push(tokens[i + 1].value)
        i += 1
      } else if (val.startsWith('--eval=')) {
        scripts.push(val.slice('--eval='.length))
      }
    } else if (cmd === 'ruby' || cmd === 'perl' || cmd === 'osascript' || cmd === 'lua') {
      if ((val === '-e' || (cmd === 'perl' && val === '-E')) && i + 1 < tokens.length && !tokens[i + 1].redir) {
        scripts.push(tokens[i + 1].value)
        i += 1
      } else if ((val.startsWith('-e') || (cmd === 'perl' && val.startsWith('-E'))) && val.length > 2) {
        scripts.push(val.slice(2))
      }
    } else if (cmd === 'php') {
      if (val === '-r' && i + 1 < tokens.length && !tokens[i + 1].redir) {
        scripts.push(tokens[i + 1].value)
        i += 1
      }
    } else if (cmd === 'pwsh' || cmd === 'powershell') {
      if ((lower === '-c' || lower === '-command') && i + 1 < tokens.length && !tokens[i + 1].redir) {
        scripts.push(tokens[i + 1].value)
        break
      }
    }
  }
  const comments = (cmd === 'node' || cmd === 'nodejs' || cmd === 'deno' || cmd === 'bun')
    ? 'js'
    : (powerShell
      ? 'pwsh'
      : (/^python|^py$/i.test(cmd) || cmd === 'ruby' || cmd === 'perl' ? 'hash' : undefined))
  return scripts.map(script => ({ text: script, powerShell, comments }))
}

const ALWAYS_RECURSIVE_CMDS = new Set(['rg', 'ag', 'ack', 'fd', 'fdfind', 'find', 'tree', 'du', 'tar', 'rsync'])
const FD_VALUE_FLAGS = new Set([
  '-d', '--max-depth', '--min-depth', '-t', '--type', '-e', '--extension',
  '-E', '--exclude', '-c', '--color', '-j', '--threads', '-S', '--size',
  '--changed-within', '--changed-before', '--base-directory', '-x', '--exec',
  '-X', '--exec-batch', '--format', '--max-results',
])
const DU_VALUE_FLAGS = new Set(['-d', '--max-depth', '-B', '--block-size', '-t', '--threshold', '--exclude', '-X', '--exclude-from'])
const TREE_VALUE_FLAGS = new Set(['-L', '-P', '-I', '--charset', '-o'])
const LS_VALUE_FLAGS = new Set(['-I', '--ignore', '-T', '-w', '--format', '--sort', '--time', '--time-style', '--color', '--block-size'])

function analyzeRecursiveCommand(tokens, exempt) {
  const empty = { recursive: false, targetIndices: new Set(), implicitDot: false }
  const cmdIdx = skipCommandWrappers(tokens)
  if (cmdIdx === -1) return empty
  const cmd = normalizeCommandName(tokens[cmdIdx].value)
  const start = cmdIdx + 1

  const isGrep = cmd === 'grep' || cmd === 'egrep' || cmd === 'fgrep'
  const isSearchCmd = isGrep || cmd === 'rg' || cmd === 'ag' || cmd === 'ack'

  if (isSearchCmd) {
    let recursive = cmd !== 'grep' && cmd !== 'egrep' && cmd !== 'fgrep'
    const isRg = cmd === 'rg'
    const targets = new Set()
    let sawDoubleDash = false
    for (let i = start; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const val = tok.value
      if (!sawDoubleDash && val === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && val.startsWith('-') && val.length > 1) {
        if (GREP_PATTERN_FLAGS.has(val) || val === '-f' || val === '--file'
          || GREP_VALUE_FLAGS.has(val) || (isRg && RG_ONLY_VALUE_FLAGS.has(val))) {
          if (isGrep && (val === '-d' || val === '--directories') && i + 1 < tokens.length && tokens[i + 1].value === 'recurse') {
            recursive = true
          }
          i += 1
          continue
        }
        if (isGrep) {
          if (val === '--recursive' || val === '--dereference-recursive' || val === '--directories=recurse') {
            recursive = true
          } else if (!val.startsWith('--') && !val.startsWith('-e') && !val.startsWith('-f') && /^-[A-Za-z]*[rR][A-Za-z]*$/.test(val)) {
            recursive = true
          }
        }
        continue
      }
      if (exempt.has(i)) continue
      targets.add(i)
    }
    if (!recursive) return empty
    return { recursive: true, targetIndices: targets, implicitDot: targets.size === 0 }
  }

  if (cmd === 'find') {
    const targets = new Set()
    let i = start
    while (i < tokens.length) {
      const tok = tokens[i]
      if (tok.redir) { i += 1; continue }
      const val = tok.value
      if (val === '-H' || val === '-L' || val === '-P' || /^-O\d/.test(val)) { i += 1; continue }
      if (val === '-D') { i += 2; continue }
      break
    }
    for (; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const val = tok.value
      if (val.startsWith('-') || val === '!' || val === '(' || val === ')') break
      targets.add(i)
    }
    return { recursive: true, targetIndices: targets, implicitDot: targets.size === 0 }
  }

  if (cmd === 'fd' || cmd === 'fdfind') {
    const targets = new Set()
    let sawDoubleDash = false
    let sawPattern = false
    for (let i = start; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const val = tok.value
      if (!sawDoubleDash && val === '--') { sawDoubleDash = true; continue }
      if (!sawDoubleDash && val.startsWith('-') && val.length > 1) {
        if (val === '--search-path' && i + 1 < tokens.length && !tokens[i + 1].redir) {
          targets.add(i + 1)
          i += 1
          continue
        }
        if (val.startsWith('--search-path=')) {
          targets.add(i)
          continue
        }
        if (FD_VALUE_FLAGS.has(val)) { i += 1; continue }
        continue
      }
      if (!sawPattern) { sawPattern = true; continue }
      targets.add(i)
    }
    return { recursive: true, targetIndices: targets, implicitDot: targets.size === 0 }
  }

  if (cmd === 'du' || cmd === 'tree' || cmd === 'ls' || cmd === 'dir') {
    const valueFlags = cmd === 'du' ? DU_VALUE_FLAGS : cmd === 'tree' ? TREE_VALUE_FLAGS : LS_VALUE_FLAGS
    let recursive = cmd === 'du' || cmd === 'tree'
    const targets = new Set()
    let sawDoubleDash = false
    for (let i = start; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const val = tok.value
      const lower = val.toLowerCase()
      if (!sawDoubleDash && val === '--') { sawDoubleDash = true; continue }
      if (!sawDoubleDash && cmd === 'dir' && (lower === '/s' || lower === '-recurse' || lower === '-r' || lower === '-rec')) {
        recursive = true
        continue
      }
      if (!sawDoubleDash && val.startsWith('-') && val.length > 1) {
        if (cmd === 'ls' && (val === '--recursive' || (!val.startsWith('--') && /^-[A-Za-z]*R[A-Za-z]*$/.test(val)))) {
          recursive = true
        }
        if (valueFlags.has(val)) i += 1
        continue
      }
      if (!sawDoubleDash && cmd === 'dir' && val.startsWith('/')) continue
      targets.add(i)
    }
    if (!recursive) return empty
    return { recursive: true, targetIndices: targets, implicitDot: targets.size === 0 }
  }

  if (cmd === 'get-childitem' || cmd === 'gci') {
    let recursive = false
    const targets = new Set()
    for (let i = start; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const lower = tok.value.toLowerCase()
      if (lower === '-recurse' || lower === '-r' || lower === '-rec') { recursive = true; continue }
      if ((lower === '-path' || lower === '-literalpath') && i + 1 < tokens.length && !tokens[i + 1].redir) {
        targets.add(i + 1)
        i += 1
        continue
      }
      if (lower.startsWith('-path:') || lower.startsWith('-literalpath:')) {
        targets.add(i)
        continue
      }
      if (lower.startsWith('-')) continue
      targets.add(i)
    }
    if (!recursive) return empty
    return { recursive: true, targetIndices: targets, implicitDot: targets.size === 0 }
  }

  if (cmd === 'tar') {
    const targets = new Set()
    let sawDoubleDash = false
    for (let i = start; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const val = tok.value
      if (!sawDoubleDash && val === '--') { sawDoubleDash = true; continue }
      if (!sawDoubleDash && (val === '-C' || val === '--directory') && i + 1 < tokens.length && !tokens[i + 1].redir) {
        targets.add(i + 1)
        i += 1
        continue
      }
      if (!sawDoubleDash && val.startsWith('--directory=')) {
        targets.add(i)
        continue
      }
      if (!sawDoubleDash && (val === '-f' || val === '--file' || val === '-T' || val === '--files-from' || val === '-X' || val === '--exclude-from')) {
        i += 1
        continue
      }
      // First short flag cluster like `cf` without leading `-` (BSD/GNU tar syntax)
      if (!sawDoubleDash && i === start && /^[A-Za-z]+$/.test(val) && /[cxtur]/.test(val)) {
        if (val.includes('f')) i += 1
        continue
      }
      if (!sawDoubleDash && val.startsWith('-') && val.length > 1) {
        if (!val.startsWith('--') && val.endsWith('f')) i += 1
        continue
      }
      targets.add(i)
    }
    return { recursive: true, targetIndices: targets, implicitDot: false }
  }

  if (cmd === 'rsync' || cmd === 'cp' || cmd === 'zip' || cmd === 'scp' || cmd === 'rm' || cmd === 'chmod' || cmd === 'chown' || cmd === 'chgrp' || cmd === 'copy-item' || cmd === 'cpi') {
    let recursive = ALWAYS_RECURSIVE_CMDS.has(cmd)
    const targets = new Set()
    let sawDoubleDash = false
    for (let i = start; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const val = tok.value
      const lower = val.toLowerCase()
      if (!sawDoubleDash && val === '--') { sawDoubleDash = true; continue }
      if (!sawDoubleDash && val.startsWith('-') && val.length > 1) {
        if (cmd === 'cp') {
          if (val === '--recursive' || val === '--archive' || (!val.startsWith('--') && /^-[A-Za-z]*[rRa][A-Za-z]*$/.test(val))) {
            recursive = true
          }
        } else if (cmd === 'zip') {
          if (val === '--recurse-paths' || (!val.startsWith('--') && /^-[A-Za-z]*r[A-Za-z]*$/.test(val))) {
            recursive = true
          }
        } else if (cmd === 'copy-item' || cmd === 'cpi') {
          if (lower === '-recurse' || lower === '-r' || lower === '-rec') recursive = true
        } else if (val === '--recursive' || (!val.startsWith('--') && /^-[A-Za-z]*[rR][A-Za-z]*$/.test(val))) {
          recursive = true
        }
        continue
      }
      targets.add(i)
    }
    if (!recursive) return empty
    return { recursive: true, targetIndices: targets, implicitDot: false }
  }

  return empty
}

function extractCdTarget(tokens) {
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (tok.redir) return null
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value)) {
      idx += 1
      continue
    }
    const base = normalizeCommandName(tok.value)
    if (base === 'builtin' || base === 'command') {
      idx += 1
      continue
    }
    break
  }
  if (idx >= tokens.length) return null
  const cmd = normalizeCommandName(tokens[idx].value)
  if (!CD_COMMANDS.has(cmd)) return null
  const isPowerShellCd = cmd === 'set-location' || cmd === 'sl'
  const isPosixCd = cmd === 'cd' || cmd === 'chdir'
  idx += 1
  let sawDoubleDash = false
  let target
  let isDash = false
  let positionals = 0
  let hasUnknownOption = false
  for (let i = idx; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok.redir) continue
    const val = tok.value
    const lower = val.toLowerCase()
    if (!sawDoubleDash && positionals === 0 && val === '--') {
      sawDoubleDash = true
      continue
    }
    if (!sawDoubleDash && (lower === '-path' || lower === '-literalpath')) {
      if (!isPowerShellCd) hasUnknownOption = true
      if (i + 1 < tokens.length && !tokens[i + 1].redir) {
        if (target === undefined) target = tokens[i + 1].value
        positionals += 1
        i += 1
      } else {
        hasUnknownOption = true
      }
      continue
    }
    if (!sawDoubleDash && (lower.startsWith('-path:') || lower.startsWith('-literalpath:'))) {
      if (!isPowerShellCd) hasUnknownOption = true
      if (target === undefined) target = val.slice(val.indexOf(':') + 1)
      positionals += 1
      continue
    }
    if (!sawDoubleDash && val.startsWith('-') && val.length > 1) {
      // Only POSIX `-L` and `-P` are universally accepted across `/bin/sh`, macOS Bash 3.2, and zsh;
      // non-portable flags such as `-e` and `-@` fail in `/bin/bash` on macOS and must stay uncertain.
      if (isPosixCd && positionals === 0 && /^-[LP]+$/.test(val)) continue
      hasUnknownOption = true
      continue
    }
    if (!sawDoubleDash && val === '-' && positionals === 0) {
      isDash = true
      positionals += 1
      continue
    }
    if (target === undefined) target = val
    positionals += 1
  }
  if (isDash) return { isCd: true, isDash: true, ambiguous: positionals > 1 || hasUnknownOption }
  return { isCd: true, target, ambiguous: positionals > 1 || hasUnknownOption }
}

function isEnterableDirectory(dir) {
  try {
    if (!statSync(dir).isDirectory()) return false
    accessSync(dir, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

// Track shell quote, backslash-continuation, backtick, and `$(...)` state so
// cross-newline unclosed quotes stay pending in `processTerminalInput` just like
// a real shell's PS2 continuation buffer rather than clearing prematurely.
function getShellContinuationState(text) {
  let quote = null
  const frames = [] // { kind: '$(' | '`', outerQuote: '"' | null }
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (escaped) {
      escaped = false
      continue
    }
    if (quote === '"') {
      if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        quote = null
      } else if (ch === '$' && text[i + 1] === '(') {
        frames.push({ kind: '$(', outerQuote: '"' })
        quote = null
        i += 1
      } else if (ch === '`') {
        frames.push({ kind: '`', outerQuote: '"' })
        quote = null
      }
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '$' && text[i + 1] === '(') {
      frames.push({ kind: '$(', outerQuote: null })
      i += 1
      continue
    }
    if (ch === ')' && frames.length > 0 && frames[frames.length - 1].kind === '$(') {
      quote = frames.pop().outerQuote
      continue
    }
    if (ch === '`') {
      if (frames.length > 0 && frames[frames.length - 1].kind === '`') {
        quote = frames.pop().outerQuote
      } else {
        frames.push({ kind: '`', outerQuote: null })
      }
      continue
    }
    if (ch === '#' && (i === 0 || /[\s;&|()]/.test(text[i - 1]))) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1
      continue
    }
  }
  const inBacktick = frames.some(f => f.kind === '`')
  const inSubshell = frames.some(f => f.kind === '$(')
  return {
    quote,
    inBacktick,
    inSubshell,
    trailingBackslash: escaped,
    isIncomplete: quote !== null || frames.length > 0 || escaped,
  }
}

function processTerminalInput(pendingInput, incomingText, submit) {
  let buf = pendingInput
  const completedLines = []
  let overflow = incomingText.length > MAX_TERMINAL_BUFFER
  const handleNewline = () => {
    const cont = getShellContinuationState(buf)
    if (cont.trailingBackslash) {
      buf = buf.slice(0, -1)
    } else if (cont.isIncomplete) {
      if (buf.length >= MAX_TERMINAL_BUFFER) {
        overflow = true
        return false
      }
      buf += '\n'
    } else {
      if (buf !== '') completedLines.push(buf)
      buf = ''
    }
    return true
  }
  for (let i = 0; i < incomingText.length; i += 1) {
    const ch = incomingText[i]
    if (ch === '\x7f' || ch === '\x08') {
      // Backspace cannot erase past a newline from an earlier PS2 continuation line.
      if (buf.length > 0 && buf[buf.length - 1] !== '\n') buf = buf.slice(0, -1)
    } else if (ch === '\x03') {
      // Ctrl-C aborts the entire active or multi-line continued command.
      buf = ''
    } else if (ch === '\x15') {
      // Ctrl-U clears the current line (preserving earlier PS2 lines if any).
      const lastNl = buf.lastIndexOf('\n')
      buf = lastNl === -1 ? '' : buf.slice(0, lastNl + 1)
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && incomingText[i + 1] === '\n') i += 1
      if (!handleNewline()) break
    } else {
      if (buf.length >= MAX_TERMINAL_BUFFER) {
        overflow = true
        break
      }
      buf += ch
    }
  }
  if (!overflow && submit) {
    handleNewline()
  }
  const allLines = buf !== '' ? [...completedLines, buf] : completedLines
  const checkText = allLines.join('\n')
  if (checkText.length > MAX_TERMINAL_BUFFER) overflow = true
  return {
    checkText,
    submittedText: completedLines.join('\n'),
    nextPendingInput: buf,
    overflow,
  }
}

function cloneLocalVars(map) {
  const copy = new Map()
  if (!map) return copy
  const chain = []
  for (let cur = map; cur !== undefined; cur = cur.parent) chain.push(cur)
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const layer = chain[i]
    if (layer.deletedVars) {
      for (const name of layer.deletedVars) deleteLocalVarEntry(copy, name)
    }
    for (const [k, v] of layer) {
      setLocalVarEntry(copy, k, [...v])
    }
    if (layer.overflowedVars && layer.overflowedVars.size > 0) {
      if (!copy.overflowedVars && i === chain.length - 1) {
        copy.overflowedVars = new Set(layer.overflowedVars)
        if (layer.overflowedVarsLower) {
          copy.overflowedVarsLower = new Map(layer.overflowedVarsLower)
        } else {
          copy.overflowedVarsLower = new Map()
          for (const k of layer.overflowedVars) {
            const lower = k.toLowerCase()
            copy.overflowedVarsLower.set(lower, (copy.overflowedVarsLower.get(lower) ?? 0) + 1)
          }
        }
      } else {
        for (const k of layer.overflowedVars) addOverflowedVar(copy, k)
      }
    }
  }
  return copy
}

function sameVarValues(a, b) {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!b.includes(a[i])) return false
  }
  return true
}

function findMatchingLoopEnd(events, startIdx) {
  let loopDepth = 0
  let subshellDepth = 0
  for (let j = startIdx; j < events.length; j += 1) {
    const ev = events[j]
    if (ev.kind === 'push') { subshellDepth += 1; continue }
    if (ev.kind === 'pop') { subshellDepth = Math.max(0, subshellDepth - 1); continue }
    if (subshellDepth > 0) continue
    const toks = ev.tokens
    let start = 0
    while (start < toks.length) {
      const tok = toks[start]
      if (tok.redir || tok.quoted) break
      const lower = tok.value.toLowerCase()
      if (SHELL_LOOP_OPEN_KEYWORDS.has(lower)) {
        loopDepth += 1
        start += 1
        continue
      }
      if (lower === 'done') {
        loopDepth = Math.max(0, loopDepth - 1)
        start += 1
        continue
      }
      if (SHELL_BRANCH_OPEN_KEYWORDS.has(lower) || SHELL_BRANCH_CLOSE_KEYWORDS.has(lower)
        || SHELL_COMPOUND_PREFIX_KEYWORDS.has(lower) || lower === '}') {
        start += 1
        continue
      }
      break
    }
    if (loopDepth === 0) return j
  }
  return events.length - 1
}

// Two-pass abstract interpretation with widening over a loop body (`for`/`while`/`until`):
// if a variable's candidate value set changes on a second iteration (e.g. `PART+=x`,
// `P="$P/sub"`, or cyclic assignments), widen it to `SHELL_VAR_INDETERMINATE` so
// subsequent path checks fail closed instead of keeping only single-iteration values.
// Uses copy-on-write overlays so N overflowed vars + N sequential loops stay strictly O(N).
function widenLoopBody(events, startIdx, endIdx, vars, localVars, cwdSet, cwdStackDepth) {
  const simVars = createLocalVarOverlay(localVars)
  const simCwds = new Set(cwdSet)
  const runPass = () => {
    const subStack = []
    let curVars = simVars
    let curCwds = simCwds
    for (let j = startIdx; j <= endIdx; j += 1) {
      const ev = events[j]
      if (ev.kind === 'push') {
        subStack.push({ vars: curVars, cwds: curCwds })
        curVars = createLocalVarOverlay(curVars)
        curCwds = new Set(curCwds)
        continue
      }
      if (ev.kind === 'pop') {
        if (subStack.length > 0) {
          const prev = subStack.pop()
          curVars = prev.vars
          curCwds = prev.cwds
        }
        continue
      }
      const rawTokens = ev.tokens
      const stripped = stripShellCompoundKeywords(rawTokens, 1, 1)
      const tokens = stripped.tokens
      const bases = curCwds.size > 0 ? [...curCwds] : [undefined]
      if (rawTokens.length >= 4 && !rawTokens[0].quoted && !rawTokens[0].redir
        && rawTokens[0].value.toLowerCase() === 'for'
        && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawTokens[1].value)
        && !rawTokens[2].quoted && rawTokens[2].value.toLowerCase() === 'in') {
        const loopVar = rawTokens[1].value
        const expandedWords = []
        for (let wi = 3; wi < rawTokens.length; wi += 1) {
          if (rawTokens[wi].redir) continue
          for (const baseDir of bases) {
            const meta = expandShellTokenVariantsWithMeta(rawTokens[wi].value, vars, baseDir, curVars)
            expandedWords.push(...meta.values)
            if (meta.indeterminate) expandedWords.push(SHELL_VAR_INDETERMINATE)
          }
        }
        recordLocalVar(curVars, loopVar, expandedWords, { conditional: true })
      }
      const { cmdVars } = applyShellAssignments(tokens, vars, bases, curVars, { conditional: true })
      const cdInfo = extractCdTarget(tokens)
      if (cdInfo !== null && !cdInfo.isDash && ev.nextSep !== '|') {
        for (const baseDir of bases) {
          const targetRaw = cdInfo.target === undefined ? '$HOME' : cdInfo.target
          if (!targetRaw) continue
          const meta = expandShellTokenVariantsWithMeta(targetRaw, vars, baseDir, cmdVars)
          for (const expanded of meta.values) {
            if (SHELL_GLOB_RE.test(expanded)) continue
            for (const resolved of resolvePathVariants(expanded, baseDir)) {
              if (curCwds.size < 16) curCwds.add(resolved)
            }
          }
        }
      }
    }
  }

  runPass()
  const varsAfter1 = new Map()
  for (const [k, v] of simVars) varsAfter1.set(k, [...v])
  const cwdsAfter1 = new Set(simCwds)
  runPass()

  for (const [k, v2] of simVars) {
    const v1 = varsAfter1.has(k) ? varsAfter1.get(k) : getLocalVarEntry(localVars, k)
    if (!sameVarValues(v1, v2)) {
      recordLocalVar(localVars, k, [...v2, SHELL_VAR_INDETERMINATE], { conditional: true })
    }
  }
  if (simVars.overflowedVars) {
    for (const k of simVars.overflowedVars) addOverflowedVar(localVars, k)
  }
  let cwdWidened = false
  if (simCwds.size !== cwdsAfter1.size || [...simCwds].some(d => !cwdsAfter1.has(d))) {
    for (const d of simCwds) {
      if (cwdSet.size < 16) cwdSet.add(d)
    }
    if (cwdStackDepth === 0) cwdWidened = true
  }
  return { cwdWidened }
}

function isAbsoluteAfterExpansion(raw, vars, cmdVars) {
  if (typeof raw !== 'string' || raw === '') return false
  const meta = expandShellTokenVariantsWithMeta(raw, vars, undefined, cmdVars)
  if (meta.indeterminate || meta.values.length === 0) return false
  return meta.values.every(v => typeof v === 'string' && v !== '' && (isAbsolute(v) || /^[a-z]:[\\/]/i.test(v) || v.startsWith('\\\\')))
}

// On untracked/uncertain terminals (`cwdUncertain === true`), allow only non-file
// builtins, absolute `cd` (to establish a verified cwd), or explicit-path file
// commands whose every path operand and redirection resolves to an absolute path.
function isCommandSafeUnderUncertainCwd(tokens, exempt, recursiveInfo, cdInfo, vars, cmdVars) {
  if (tokens.length === 0) return true
  for (const tok of tokens) {
    if (!tok.redir) continue
    if (/^&(?:\d+|-)$/.test(tok.value)) continue
    if (!isAbsoluteAfterExpansion(tok.value, vars, cmdVars)) return false
  }
  if (cdInfo !== null) {
    if (cdInfo.isDash) return false
    const targetRaw = cdInfo.target === undefined ? '$HOME' : cdInfo.target
    const meta = expandShellTokenVariantsWithMeta(targetRaw, vars, undefined, cmdVars)
    if (meta.indeterminate || meta.values.length === 0) return false
    return meta.values.every(v => typeof v === 'string' && v !== '' && !SHELL_GLOB_RE.test(v)
      && (isAbsolute(v) || /^[a-z]:[\\/]/i.test(v) || v.startsWith('\\\\')))
  }
  // Reject wrapper commands that execute arbitrary stdin arguments or change cwd relatively.
  for (const tok of tokens) {
    if (tok.redir) continue
    const w = normalizeCommandName(tok.value)
    if (w === 'xargs') return false
    if (w === 'env') {
      for (let i = 1; i < tokens.length && !tokens[i].redir; i += 1) {
        const v = tokens[i].value
        if ((v === '-C' || v === '--chdir') && i + 1 < tokens.length) {
          if (!isAbsoluteAfterExpansion(tokens[i + 1].value, vars, cmdVars)) return false
          i += 1
        }
      }
    }
    break
  }
  const cmdIdx = skipCommandWrappers(tokens)
  if (cmdIdx === -1) return true
  const rawCmd = tokens[cmdIdx].value
  if (/[\\/]/.test(rawCmd) && !isAbsoluteAfterExpansion(rawCmd, vars, cmdVars)) return false
  const cmd = normalizeCommandName(rawCmd)
  if (NON_FILE_SHELL_COMMANDS.has(cmd)) return true
  if (!EXPLICIT_ABS_FILE_COMMANDS.has(cmd)) return false
  if (recursiveInfo.implicitDot) return false

  const isSearch = SEARCH_SHELL_COMMANDS.has(cmd)
  const isRg = cmd === 'rg'
  const isFind = cmd === 'find'
  const isFd = cmd === 'fd' || cmd === 'fdfind'
  const isHeadTail = cmd === 'head' || cmd === 'tail'
  const dirValueFlags = cmd === 'du' ? DU_VALUE_FLAGS : cmd === 'tree' ? TREE_VALUE_FLAGS : (cmd === 'ls' || cmd === 'dir') ? LS_VALUE_FLAGS : null

  let sawDoubleDash = false
  let sawFdPattern = false
  let pathOperands = 0
  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok.redir) continue
    const val = tok.value
    const lower = val.toLowerCase()
    if (isFind) {
      if (FIND_EXEC_FLAGS.has(val)) return false
      if (val === '-H' || val === '-L' || val === '-P' || /^-O\d/.test(val)) continue
      if (val === '-D') { i += 1; continue }
      if (val.startsWith('-') || val === '!' || val === '(' || val === ')') {
        for (let j = i; j < tokens.length; j += 1) {
          if (!tokens[j].redir && FIND_EXEC_FLAGS.has(tokens[j].value)) return false
        }
        break
      }
      if (!isAbsoluteAfterExpansion(val, vars, cmdVars)) return false
      pathOperands += 1
      continue
    }
    if (!sawDoubleDash && val === '--') { sawDoubleDash = true; continue }
    if (!sawDoubleDash && val.startsWith('-') && val.length > 1) {
      if (isSearch) {
        if (GREP_PATH_VALUE_FLAGS.has(val)) {
          if (i + 1 >= tokens.length || tokens[i + 1].redir || !isAbsoluteAfterExpansion(tokens[i + 1].value, vars, cmdVars)) return false
          i += 1
          continue
        }
        if (val.startsWith('--file=') || val.startsWith('--exclude-from=') || val.startsWith('--ignore-file=')) {
          if (!isAbsoluteAfterExpansion(val.slice(val.indexOf('=') + 1), vars, cmdVars)) return false
          continue
        }
        if (val.startsWith('-f') && val.length > 2 && !val.startsWith('--')) {
          if (!isAbsoluteAfterExpansion(val.slice(2), vars, cmdVars)) return false
          continue
        }
        if (GREP_PATTERN_FLAGS.has(val) || GREP_VALUE_FLAGS.has(val) || (isRg && RG_ONLY_VALUE_FLAGS.has(val))) {
          i += 1
          continue
        }
        continue
      }
      if (isFd) {
        if (val === '--search-path' || val === '--base-directory') {
          if (i + 1 >= tokens.length || tokens[i + 1].redir || !isAbsoluteAfterExpansion(tokens[i + 1].value, vars, cmdVars)) return false
          pathOperands += 1
          i += 1
          continue
        }
        if (val.startsWith('--search-path=') || val.startsWith('--base-directory=')) {
          if (!isAbsoluteAfterExpansion(val.slice(val.indexOf('=') + 1), vars, cmdVars)) return false
          pathOperands += 1
          continue
        }
        if (val === '-x' || val === '--exec' || val === '-X' || val === '--exec-batch') return false
        if (FD_VALUE_FLAGS.has(val)) { i += 1; continue }
        continue
      }
      if (isHeadTail && HEAD_TAIL_VALUE_FLAGS.has(val)) { i += 1; continue }
      if (dirValueFlags !== null && dirValueFlags.has(val)) {
        if (val === '-X' || val === '--exclude-from') {
          if (i + 1 >= tokens.length || tokens[i + 1].redir || !isAbsoluteAfterExpansion(tokens[i + 1].value, vars, cmdVars)) return false
        }
        i += 1
        continue
      }
      if (lower === '-path' || lower === '-literalpath') {
        if (i + 1 >= tokens.length || tokens[i + 1].redir || !isAbsoluteAfterExpansion(tokens[i + 1].value, vars, cmdVars)) return false
        pathOperands += 1
        i += 1
        continue
      }
      if (lower.startsWith('-path:') || lower.startsWith('-literalpath:')) {
        if (!isAbsoluteAfterExpansion(val.slice(val.indexOf(':') + 1), vars, cmdVars)) return false
        pathOperands += 1
        continue
      }
      continue
    }
    if (exempt.has(i)) continue
    if (isFd && !sawFdPattern) { sawFdPattern = true; continue }
    if (!isAbsoluteAfterExpansion(val, vars, cmdVars)) return false
    pathOperands += 1
  }
  if (IMPLICIT_CWD_COMMANDS.has(cmd) && pathOperands === 0) return false
  return true
}

function analyzeShellFlow(rawText, initialBase, vars, {
  initialBases,
  initialPrevBases,
  initialLocalVars = new Map(),
  initialUncertain = false,
  checkUncertainCwd = false,
  depth = 0,
} = {}) {
  const candidates = []
  const seen = new Set()
  const addCandidate = (raw, baseDir, isGlob, isCdTarget, search = false) => {
    if (!raw || raw.length > 4096) return
    const key = `${raw}\0${baseDir ?? ''}\0${isGlob ? 1 : 0}\0${isCdTarget ? 1 : 0}\0${search ? 1 : 0}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ raw, baseDir, isGlob, isCdTarget, search })
  }

  let cwdSet = new Set(initialBases !== undefined
    ? [...initialBases].filter(Boolean)
    : (initialBase !== undefined ? [initialBase] : []))
  let prevCwdSet = new Set(initialPrevBases !== undefined ? [...initialPrevBases].filter(Boolean) : cwdSet)
  const cwdStack = []
  let localVars = createLocalVarOverlay(initialLocalVars)
  const varStack = []
  let branchDepth = 0
  let loopDepth = 0
  const branchStack = []
  let prevSep = ''
  let cwdUncertain = initialUncertain
  let uncertainCwdBlocked = false
  let andFallback = null

  const restoreAndFallback = () => {
    if (andFallback === null) return
    for (const prevDir of andFallback.cwds) {
      if (cwdSet.size < 16) cwdSet.add(prevDir)
    }
    if (andFallback.cwdUncertain) cwdUncertain = true
    andFallback = null
  }

  const pushSubCands = (rawVal, baseDir, activeVars, search = false, skipIndeterminateGlob = false) => {
    if (!rawVal || rawVal.length > 4096) return
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawVal)) return
    if (/^-[A-Za-z0-9-]+$/.test(rawVal)) return
    const meta = expandShellTokenVariantsWithMeta(rawVal, vars, baseDir, activeVars)
    for (const expanded of meta.values) {
      const isGlob = SHELL_GLOB_RE.test(expanded)
      addCandidate(expanded, baseDir, isGlob, false, search)
      if (search && !skipIndeterminateGlob && /^~[A-Za-z_][A-Za-z0-9_.-]*$/.test(expanded)) {
        addCandidate('/**', baseDir, true, false, true)
      }
    }
    if (meta.indeterminate && !skipIndeterminateGlob) {
      addCandidate(meta.indeterminateWildcard ?? '/**', baseDir, true, false, search)
    }
  }

  const events = parseShellFlow(rawText)
  for (let evIdx = 0; evIdx < events.length; evIdx += 1) {
    const event = events[evIdx]
    if (event.kind === 'push') {
      cwdStack.push({ cwds: new Set(cwdSet), cwdUncertain, andFallback })
      varStack.push(localVars)
      localVars = createLocalVarOverlay(localVars)
      branchStack.push({ branchDepth, loopDepth })
      andFallback = null
      prevSep = ''
      continue
    }
    if (event.kind === 'pop') {
      if (cwdStack.length > 0) {
        const saved = cwdStack.pop()
        cwdSet = saved.cwds
        cwdUncertain = saved.cwdUncertain
        andFallback = saved.andFallback
      }
      if (varStack.length > 0) localVars = varStack.pop()
      if (branchStack.length > 0) {
        const savedBranch = branchStack.pop()
        branchDepth = savedBranch.branchDepth
        loopDepth = savedBranch.loopDepth
      }
      prevSep = ''
      continue
    }
    const { tokens: rawTokens, nextSep } = event
    const prevLoopDepth = loopDepth
    const stripped = stripShellCompoundKeywords(rawTokens, branchDepth, loopDepth)
    const tokens = stripped.tokens
    branchDepth = stripped.branchDepth
    loopDepth = stripped.loopDepth

    // On entering an outermost loop (`for`/`while`/`until`/`select`), run two-pass
    // widening over the loop body so variables mutated across iterations (`PART+=x`,
    // `P="$P/sub"`) are widened to `SHELL_VAR_INDETERMINATE` for both in-body and
    // post-loop checks in strictly O(N) total work.
    if (prevLoopDepth === 0 && stripped.openedLoop) {
      const loopEndIdx = findMatchingLoopEnd(events, evIdx)
      const { cwdWidened } = widenLoopBody(events, evIdx, loopEndIdx, vars, localVars, cwdSet, cwdStack.length)
      if (cwdWidened) cwdUncertain = true
    }

    const bases = cwdSet.size > 0 ? [...cwdSet] : [undefined]
    const inPipeline = prevSep === '|' || nextSep === '|'
    const conditional = prevSep === '&&' || prevSep === '||' || inPipeline || branchDepth > 0

    // Handle `for VAR in W1 W2 ...` iteration bindings across all candidate words.
    const isForHeader = rawTokens.length >= 4 && !rawTokens[0].quoted && !rawTokens[0].redir
      && rawTokens[0].value.toLowerCase() === 'for'
      && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawTokens[1].value)
      && !rawTokens[2].quoted && rawTokens[2].value.toLowerCase() === 'in'
    if (isForHeader) {
      const loopVar = rawTokens[1].value
      const expandedWords = []
      for (let wi = 3; wi < rawTokens.length; wi += 1) {
        if (rawTokens[wi].redir) continue
        for (const baseDir of bases) {
          const meta = expandShellTokenVariantsWithMeta(rawTokens[wi].value, vars, baseDir, localVars)
          expandedWords.push(...meta.values)
          if (meta.indeterminate) expandedWords.push(SHELL_VAR_INDETERMINATE)
        }
      }
      recordLocalVar(localVars, loopVar, expandedWords, { conditional: true })
    }

    const { cmdVars } = applyShellAssignments(tokens, vars, bases, localVars, { conditional })
    const exempt = searchPatternTokenIndices(tokens)
    const recursiveInfo = analyzeRecursiveCommand(tokens, exempt)
    const cdInfo = extractCdTarget(tokens)

    if (checkUncertainCwd && cwdUncertain && !isForHeader) {
      if (!isCommandSafeUnderUncertainCwd(tokens, exempt, recursiveInfo, cdInfo, vars, cmdVars)) {
        uncertainCwdBlocked = true
      }
    }

    // Detect commands that can mutate the persistent shell's cwd opaquely.
    const cmdIdx = skipCommandWrappers(tokens)
    const cmdName = cmdIdx !== -1 ? normalizeCommandName(tokens[cmdIdx].value) : ''
    const isNonFileCmd = cmdName !== '' && NON_FILE_SHELL_COMMANDS.has(cmdName)
    if (cmdIdx !== -1 && cwdStack.length === 0 && !inPipeline) {
      if (OPAQUE_CWD_COMMANDS.has(cmdName)) cwdUncertain = true
    }

    let openedAndChainCd = false
    if (cdInfo !== null) {
      if (cdInfo.isDash) {
        if (!inPipeline) {
          if (prevCwdSet.size === 0) {
            if (cwdStack.length === 0) cwdUncertain = true
          } else {
            for (const prev of prevCwdSet) {
              if (cwdSet.size < 16) cwdSet.add(prev)
            }
          }
        }
      } else {
        const nextCwds = new Set()
        let sawOpaqueTarget = false
        let allAbsolute = true
        for (const baseDir of bases) {
          const targetRaw = cdInfo.target === undefined ? '$HOME' : cdInfo.target
          if (!targetRaw) continue
          const meta = expandShellTokenVariantsWithMeta(targetRaw, vars, baseDir, cmdVars)
          if (meta.indeterminate) {
            sawOpaqueTarget = true
            addCandidate(meta.indeterminateWildcard ?? '/**', baseDir, true, true, false)
          }
          for (const expanded of meta.values) {
            const isGlob = SHELL_GLOB_RE.test(expanded)
            const isUnresolvedTildeUser = /^~[A-Za-z_][A-Za-z0-9_.-]*$/.test(expanded)
            addCandidate(expanded, baseDir, isGlob, true, false)
            if (isGlob || isUnresolvedTildeUser) {
              sawOpaqueTarget = true
            } else {
              if (!isAbsolute(expanded)) allAbsolute = false
              for (const resolved of resolvePathVariants(expanded, baseDir)) {
                if (nextCwds.size < 16) nextCwds.add(resolved)
              }
            }
          }
        }
        if (sawOpaqueTarget && cwdStack.length === 0 && !inPipeline) {
          cwdUncertain = true
        }
        if (nextCwds.size > 0 && !inPipeline) {
          prevCwdSet = new Set(cwdSet)
          const hasRedir = tokens.some(t => t.redir)
          const canCdReplace = !conditional && cwdStack.length === 0 && !sawOpaqueTarget
            && allAbsolute && !cdInfo.ambiguous && !hasRedir && nextCwds.size === 1
          const isStandaloneTopLevel = canCdReplace
            && (prevSep === '' || prevSep === '\n')
            && (nextSep === '' || nextSep === '\n')
          if (isStandaloneTopLevel && [...nextCwds].every(isEnterableDirectory)) {
            cwdSet = nextCwds
            deleteLocalVarEntry(localVars, 'PWD')
            cwdUncertain = false
          } else if (canCdReplace && nextSep === '&&') {
            // `cd /abs && cmd`: `cmd` only executes if `cd` succeeded, so narrow cwd
            // for the immediate `&&` chain while keeping a fallback to restore
            // `cwdUncertain` and prior cwds once the `&&` chain ends.
            andFallback ??= { cwds: new Set(cwdSet), cwdUncertain }
            cwdSet = nextCwds
            deleteLocalVarEntry(localVars, 'PWD')
            cwdUncertain = false
            openedAndChainCd = true
          } else {
            for (const nextDir of nextCwds) {
              if (cwdSet.size < 16) cwdSet.add(nextDir)
            }
          }
        }
      }
    }

    if (recursiveInfo.recursive && recursiveInfo.implicitDot) {
      for (const baseDir of bases) {
        addCandidate('.', baseDir, false, false, true)
      }
    }

    if (depth < 3) {
      for (const nestedScript of extractInlineShellScripts(tokens)) {
        for (const baseDir of bases) {
          for (const nested of collectShellPathCandidates(nestedScript, baseDir, vars, { initialLocalVars: cmdVars, depth: depth + 1 })) {
            addCandidate(nested.raw, nested.baseDir, nested.isGlob, nested.isCdTarget, nested.search)
          }
        }
      }
    }

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (cdInfo !== null && !tok.redir) continue
      const val = tok.value
      if (!val || val.length > 4096) continue
      const isCmdVerb = i === 0 && !tok.redir
      if (isCmdVerb && !/[/\\~%$=]|\.\./.test(val)) continue
      if (exempt.has(i) && !tok.redir && !/[/\\~%$]|\.\./.test(val)) continue
      const isRecursiveTarget = recursiveInfo.recursive && recursiveInfo.targetIndices.has(i)
      const skipIndeterminateGlob = isNonFileCmd && !tok.redir

      const isLeadingAssign = !tok.redir && (cmdIdx === -1 || i < cmdIdx) && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(val)
      const pieces = isLeadingAssign ? [] : [val]
      const eqAt = val.indexOf('=')
      if (eqAt !== -1 && eqAt + 1 < val.length) pieces.push(val.slice(eqAt + 1))
      if (/^-(?:literal)?path:/i.test(val)) pieces.push(val.slice(val.indexOf(':') + 1))
      if (val.includes(',')) {
        for (const part of val.split(',')) {
          if (part !== '') pieces.push(part)
        }
      }
      if (/^-[A-Za-z][^A-Za-z0-9-]/.test(val) && /[/\\~%$.]/.test(val.slice(2))) {
        pieces.push(val.slice(2))
      }
      for (const inlinePath of codePathCandidates(val, vars, { includeBareFilenames: false })) {
        pieces.push(inlinePath)
      }
      for (const baseDir of bases) {
        for (const piece of pieces) pushSubCands(piece, baseDir, cmdVars, isRecursiveTarget, skipIndeterminateGlob)
      }
    }
    if (!openedAndChainCd && nextSep !== '&&') {
      restoreAndFallback()
    }
    prevSep = nextSep
  }
  restoreAndFallback()
  return {
    candidates,
    uncertainCwdBlocked,
    endState: {
      cwds: cwdSet,
      prevCwds: prevCwdSet,
      localVars,
      cwdUncertain,
    },
  }
}

function collectShellPathCandidates(rawText, initialBase, vars, options = {}) {
  return analyzeShellFlow(rawText, initialBase, vars, options).candidates
}

// Returns token indices that hold content-search pattern arguments (not file paths)
// for standard read-only text search commands (`grep`, `rg`, `git grep`, `Select-String`).
function searchPatternTokenIndices(tokens) {
  const exempt = new Set()
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (tok.redir) return exempt
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value)) {
      idx += 1
      continue
    }
    const base = tok.value.replace(/\\/g, '/').replace(/^.*\//, '').replace(/\.exe$/i, '').toLowerCase()
    if (base === 'command' || base === 'env' || base === 'time' || base === 'nice' || base === 'nohup') {
      idx += 1
      continue
    }
    break
  }
  if (idx >= tokens.length) return exempt
  let cmd = tokens[idx].value.replace(/\\/g, '/').replace(/^.*\//, '').replace(/\.exe$/i, '').toLowerCase()
  idx += 1
  if (cmd === 'git') {
    if (idx < tokens.length && !tokens[idx].redir && tokens[idx].value.toLowerCase() === 'grep') {
      cmd = 'grep'
      idx += 1
    } else {
      return exempt
    }
  }
  if (!SEARCH_SHELL_COMMANDS.has(cmd)) return exempt

  if (cmd === 'select-string' || cmd === 'sls') {
    let explicit = false
    let gotPositional = false
    for (let i = idx; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const lower = tok.value.toLowerCase()
      if (lower === '-pattern') {
        explicit = true
        if (i + 1 < tokens.length && !tokens[i + 1].redir) {
          exempt.add(i + 1)
          i += 1
        }
        continue
      }
      if (lower.startsWith('-pattern:')) {
        explicit = true
        exempt.add(i)
        continue
      }
      if (lower.startsWith('-')) {
        if (lower === '-path' || lower === '-literalpath' || lower === '-exclude' || lower === '-include' || lower === '-encoding' || lower === '-context') {
          i += 1
        }
        continue
      }
      if (!explicit && !gotPositional) {
        gotPositional = true
        exempt.add(i)
      }
    }
    return exempt
  }

  const isRg = cmd === 'rg'
  let sawDoubleDash = false
  let sawExplicitPattern = false
  let gotPositional = false
  for (let i = idx; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok.redir) continue
    const value = tok.value
    if (!sawDoubleDash && value === '--') {
      sawDoubleDash = true
      continue
    }
    if (!sawDoubleDash && value.startsWith('-') && value.length > 1) {
      if (GREP_PATTERN_FLAGS.has(value)) {
        sawExplicitPattern = true
        if (i + 1 < tokens.length && !tokens[i + 1].redir) {
          exempt.add(i + 1)
          i += 1
        }
        continue
      }
      if (value.startsWith('--regexp=') || (value.startsWith('-e') && value.length > 2 && !value.startsWith('--'))) {
        sawExplicitPattern = true
        exempt.add(i)
        continue
      }
      if (value === '-f' || value === '--file' || value.startsWith('--file=') || (value.startsWith('-f') && value.length > 2 && !value.startsWith('--'))) {
        sawExplicitPattern = true
        if (value === '-f' || value === '--file') i += 1
        continue
      }
      if (GREP_VALUE_FLAGS.has(value) || (isRg && RG_ONLY_VALUE_FLAGS.has(value))) {
        i += 1
        continue
      }
      continue
    }
    if (!sawExplicitPattern && !gotPositional) {
      gotPositional = true
      exempt.add(i)
    }
  }
  return exempt
}

export function install(rt) {
  const { ctx, state } = rt

  const isPrivate = id => rt.botOf(id)?.private === true
  const privateBots = () => Object.values(state.bots).filter(bot => bot.private === true)
  // Deleting a private Bot does not make the files and memory it leaves behind public.
  const protectedBots = () => [...new Map([...(state.privateArchives ?? []), ...privateBots()].map(bot => [bot.id, bot])).values()]
  const existingCoordDb = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (rt.coordDb && !rt.coordDb.isClosed?.() ? rt.coordDb : null))
  const coordSessionsOf = (botId) => {
    const db = existingCoordDb()
    if (!db) return []
    try {
      return db.listWorks({ botId, limit: 200 }).map(work => work.sessionId).filter(Boolean)
    } catch {
      return []
    }
  }
  // Every Session a private Bot speaks from: its own chat, the parts it opened while it
  // was busy (a background part reads and writes in that Bot's name), its earlier parts
  // and its groups. A deleted Bot's archive lists them itself.
  const sessionsOf = bot => [...new Set([bot.id, ...(bot.sessionIds ?? [
    rt.chatOf(bot.id), ...(bot.segments ?? []).map(segment => segment.sessionId),
    ...openSessions(bot), ...retiredTaskSessionIds(bot), ...rt.groupSessionsOf(bot.id),
    ...coordSessionsOf(bot.id),
  ])])]
  const dataRoots = () => [rt.dshHome, rt.home, process.env.DS_BOT_USER_DSH_HOME?.trim()].filter(Boolean)

  // A path as it is and as the file system resolves it, folded for comparing. realBeyond
  // also resolves a link above a file that does not exist yet. When the raw path or base
  // contains `..`, walkRealPosixSync resolves symlinks component-by-component BEFORE `..`
  // so POSIX `symlink/..` cannot collapse lexically. A per-call memo deduplicates repeated
  // paths within one guard check without caching symlink targets across calls.
  const spellings = (path, memo, baseDir) => {
    const hasDotDot = hasDotDotSegment(path) || hasDotDotSegment(baseDir)
    const resolved = baseDir === undefined ? resolve(path) : resolve(baseDir, path)
    const cacheKey = hasDotDot ? `${baseDir ?? ''}\0${path}` : resolved
    if (memo?.has(cacheKey)) return memo.get(cacheKey)
    const pending = rt.realBeyond(resolved).then(
      (real) => {
        const out = [fold(resolved), fold(real)]
        if (hasDotDot) {
          const walked = walkRealPosixSync(path, baseDir)
          if (walked) out.push(fold(walked))
        }
        return [...new Set(out)]
      },
      (error) => {
        if (memo?.get(cacheKey) === pending) memo.delete(cacheKey)
        throw error
      },
    )
    memo?.set(cacheKey, pending)
    return pending
  }

  // Persistent terminal session tracking for `terminal_open` / `terminal_send` /
  // `terminal_close` / `terminal_signal` so guards evaluate commands against the
  // terminal's real tracked cwd, env assignments, and buffered partial input rather
  // than assuming the Bot's session cwd.
  const terminalStates = new Map()
  const terminalLocks = new Map()
  const withTerminalLock = async (key, signal, fn) => {
    const prev = terminalLocks.get(key)
    let release
    const current = new Promise((resolveLock) => { release = resolveLock })
    const tail = prev ? prev.then(() => current, () => current) : current
    terminalLocks.set(key, tail)
    tail.then(() => {
      if (terminalLocks.get(key) === tail) terminalLocks.delete(key)
    })
    try {
      if (prev) {
        if (signal?.aborted) throw signal.reason ?? new Error('Aborted')
        if (signal) {
          await new Promise((resolveWait, rejectWait) => {
            const onAbort = () => rejectWait(signal.reason ?? new Error('Aborted'))
            signal.addEventListener('abort', onAbort, { once: true })
            prev.then(
              () => { signal.removeEventListener('abort', onAbort); resolveWait() },
              () => { signal.removeEventListener('abort', onAbort); resolveWait() },
            )
          })
        } else {
          await prev
        }
      }
      if (signal?.aborted) throw signal.reason ?? new Error('Aborted')
      return await fn()
    } finally {
      release()
    }
  }
  const terminalSessionIdOf = (args) => {
    const raw = args?.sessionId ?? args?.session_id
    return typeof raw === 'string' && raw !== '' ? raw : undefined
  }
  const terminalStateKey = (exec, self, sessionId) => `${exec.agent?.id ?? self ?? ''}\0${sessionId}`
  const extractOpenedTerminal = (result) => {
    const val = result?.value
    if (val && typeof val === 'object' && typeof val.sessionId === 'string' && val.sessionId !== '') {
      return { sessionId: val.sessionId, pid: typeof val.pid === 'number' ? val.pid : undefined }
    }
    if (result && typeof result === 'object' && typeof result.sessionId === 'string' && result.sessionId !== '') {
      return { sessionId: result.sessionId, pid: typeof result.pid === 'number' ? result.pid : undefined }
    }
    const text = Array.isArray(result?.content) ? result.content.find(c => c?.type === 'text')?.text : undefined
    if (typeof text === 'string') {
      const m = /^started terminal session ([^\s(]+)/.exec(text)
      if (m) return { sessionId: m[1], pid: undefined }
    }
    return null
  }
  const liveTerminalPid = (exec, sessionId, trackedPid) => {
    if (typeof trackedPid === 'number' && Number.isInteger(trackedPid) && trackedPid > 0) return trackedPid
    if (!sessionId || !exec.agent) return undefined
    try {
      const list = ctx.get?.('terminals')?.list?.(exec.agent)
      const hit = Array.isArray(list) ? list.find(s => s?.sessionId === sessionId) : undefined
      return typeof hit?.pid === 'number' && Number.isInteger(hit.pid) && hit.pid > 0 ? hit.pid : undefined
    } catch {
      return undefined
    }
  }
  const readLiveProcessCwd = (pid) => {
    if (process.platform !== 'linux' || typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined
    try {
      const cwd = readlinkSync(`/proc/${pid}/cwd`)
      return typeof cwd === 'string' && isAbsolute(cwd) ? cwd : undefined
    } catch {
      return undefined
    }
  }
  const setTerminalState = (key, entry) => {
    if (!terminalStates.has(key) && terminalStates.size >= MAX_TERMINAL_STATES) {
      const oldest = terminalStates.keys().next().value
      if (oldest !== undefined) terminalStates.delete(oldest)
    }
    terminalStates.delete(key)
    terminalStates.set(key, entry)
  }
  const prepareTerminalSendContext = (exec, self, vars) => {
    const args = exec.arguments ?? {}
    const sessionId = terminalSessionIdOf(args)
    const key = sessionId !== undefined ? terminalStateKey(exec, self, sessionId) : undefined
    const existing = key !== undefined ? terminalStates.get(key) : undefined
    const sessionBase = rt.sessionFolder(exec.agent?.session ?? exec.agent)
    const pid = liveTerminalPid(exec, sessionId, existing?.pid)
    const liveCwd = readLiveProcessCwd(pid)

    const activeCwds = new Set()
    if (liveCwd !== undefined) activeCwds.add(liveCwd)
    if (existing !== undefined) {
      for (const dir of existing.cwds) activeCwds.add(dir)
    } else if (liveCwd === undefined && sessionBase !== undefined) {
      activeCwds.add(sessionBase)
    }
    const prevCwds = new Set(existing?.prevCwds ?? activeCwds)
    const localVars = cloneLocalVars(existing?.localVars)
    const cwdUncertain = existing !== undefined
      ? (existing.cwdUncertain && liveCwd === undefined)
      : (liveCwd === undefined)

    const incomingText = shellExecutableText('terminal_send', args)
    const submit = args.submit !== false
    const { checkText, submittedText, nextPendingInput, overflow } = processTerminalInput(
      existing?.pendingInput ?? '',
      incomingText,
      submit,
    )
    const effectiveCheckText = checkText !== '' ? checkText : incomingText

    let uncertainCwdBlocked = false
    let nextFlow = {
      cwds: new Set(activeCwds),
      prevCwds: new Set(prevCwds),
      localVars: cloneLocalVars(localVars),
      cwdUncertain,
    }
    if (!overflow) {
      if (effectiveCheckText !== '' && cwdUncertain) {
        const checkFlow = analyzeShellFlow(effectiveCheckText, undefined, vars, {
          initialBases: activeCwds,
          initialPrevBases: prevCwds,
          initialLocalVars: localVars,
          initialUncertain: cwdUncertain,
          checkUncertainCwd: true,
        })
        uncertainCwdBlocked = checkFlow.uncertainCwdBlocked
        if (submittedText === effectiveCheckText) {
          nextFlow = checkFlow.endState
        } else if (submittedText !== '') {
          nextFlow = analyzeShellFlow(submittedText, undefined, vars, {
            initialBases: activeCwds,
            initialPrevBases: prevCwds,
            initialLocalVars: localVars,
            initialUncertain: cwdUncertain,
          }).endState
        }
      } else if (submittedText !== '') {
        nextFlow = analyzeShellFlow(submittedText, undefined, vars, {
          initialBases: activeCwds,
          initialPrevBases: prevCwds,
          initialLocalVars: localVars,
          initialUncertain: cwdUncertain,
        }).endState
      }
    }

    return {
      key,
      checkText: effectiveCheckText,
      cwds: [...activeCwds],
      prevCwds: [...prevCwds],
      localVars,
      cwdUncertain,
      overflow,
      uncertainCwdBlocked,
      nextState: {
        cwds: nextFlow.cwds,
        prevCwds: nextFlow.prevCwds,
        localVars: nextFlow.localVars,
        pendingInput: nextPendingInput,
        cwdUncertain: nextFlow.cwdUncertain,
        pid,
      },
    }
  }

  // The Bot a call speaks for. A subagent speaks for the Bot at the root of its
  // parent chain, however many subagents sit between them.
  const callerOf = async (exec) => {
    const own = rt.selfOf(exec.agent?.id) ?? rt.selfOf(exec.agent?.session?.id)
    if (own !== undefined) return own
    let parent = exec.agent?.session?.header?.parentSession
    const seen = new Set()
    while (parent !== undefined && !seen.has(parent)) {
      seen.add(parent)
      const owner = rt.selfOf(parent)
      if (owner !== undefined) return owner
      const header = rt.readSessionHeader !== undefined
        ? await rt.readSessionHeader(parent).catch(() => undefined)
        : (await rt.resolveAgent(parent).catch(() => undefined))?.session?.header
      parent = header?.parentSession
    }
    return undefined
  }

  const teamFolder = () => rt.teamFolder() ?? resolve(rt.defaultTeamFolder())
  const teamMemory = join(rt.home, 'memory', 'team')
  // The memory of deleted Bots and groups. What a private Bot left there is a region of
  // its own (archivePath) and is checked first; the rest was never closed, and the
  // memory of a Bot whose protection the user lifted is in it.
  const memoryArchive = join(rt.home, 'memory', 'archive')

  const DATA_ROOTS_TTL_MS = 1_000
  let dataRootsMemo
  let secretRootsMemo
  const clearDataRootsMemo = () => {
    dataRootsMemo = undefined
    secretRootsMemo = undefined
  }
  const offAdopted = rt.onAdopted?.(clearDataRootsMemo)
  ctx.effect?.(() => () => {
    offAdopted?.()
    clearDataRootsMemo()
    terminalStates.clear()
    terminalLocks.clear()
  }, 'ds-bot: privacy cache')

  const spelledSecretRoots = (memo) => {
    const now = Date.now()
    if (secretRootsMemo !== undefined && now - secretRootsMemo.at < DATA_ROOTS_TTL_MS) {
      return secretRootsMemo.value
    }
    const pending = Promise.all([
      spellings(join(rt.home, 'secret-refs'), memo),
      spellings(join(rt.home, 'secret-files'), memo),
    ]).then(([refsRoot, filesRoot]) => ({ refsRoot, filesRoot }), (error) => {
      if (secretRootsMemo?.value === pending) secretRootsMemo = undefined
      throw error
    })
    secretRootsMemo = { at: now, value: pending }
    return pending
  }

  // Where a private Bot keeps what must stay closed: its folder and its memory. Its
  // Sessions and its id are in file names under DSH's and the team's data.
  const regionsOf = (bot, memo) => Promise.all([
    bot.workDir,
    join(rt.home, 'memory', 'bots', bot.id),
    join(rt.home, 'browser-profiles', bot.id),
    join(rt.home, 'browser-downloads', bot.id),
    join(rt.home, 'side', `${bot.id}.json`),
    join(rt.home, 'btw', bot.id),
    bot.archivePath,
  ].filter(Boolean).map(dir => spellings(dir, memo))).then(list => list.flat())

  const sharedFiles = memo => Promise.all([...new Set([
    rt.statePath,
    ...PRIVACY_LISTS.sharedBotHomeFiles.map(rel => joinManifestPath(rt.home, rel)),
  ].filter(Boolean))].map(file => spellings(file, memo))).then(list => list.flat())

  // Cross-Bot host directories whose entries may not carry a Bot/Session id in their filename.
  const sharedDirs = memo => Promise.all(
    PRIVACY_LISTS.sharedBotHomeDirs.map(rel => joinManifestPath(rt.home, rel)).map(dir => spellings(dir, memo)),
  ).then(list => list.flat())

  const shellPathVars = () => {
    const home = homedir()
    let username = ''
    try { username = userInfo().username } catch { /* ignore */ }
    return {
      home,
      userProfile: process.env.USERPROFILE?.trim() || home,
      dshHome: rt.dshHome || process.env.DSH_HOME?.trim() || undefined,
      botHome: rt.home || process.env.DS_BOT_HOME?.trim() || undefined,
      userDshHome: process.env.DS_BOT_USER_DSH_HOME?.trim() || undefined,
      username,
    }
  }

  const expandedShellTexts = async (rawText, effectiveBase, vars, _memo, { initialBases, initialLocalVars, isCode = false } = {}) => {
    const forms = new Set()
    const add = (text) => {
      if (!text) return
      forms.add(fold(normalizeSlashes(text)))
      const raw = fold(text)
      // Slash normalization erases the difference between a path separator and a shell escape.
      if (/api-(?![\w.-])/.test(raw)) forms.add(raw)
    }
    const baseList = initialBases !== undefined && initialBases.length > 0
      ? initialBases
      : [effectiveBase]
    const expandWithVars = (activeVars) => {
      for (const baseDir of baseList) {
        add(expandShellText(rawText, activeVars, baseDir, initialLocalVars))
      }
      if (isCode) return
      let localVars = createLocalVarOverlay(initialLocalVars)
      const varStack = []
      let branchDepth = 0
      let loopDepth = 0
      const branchStack = []
      let prevSep = ''
      const events = parseShellFlow(rawText)
      for (let evIdx = 0; evIdx < events.length; evIdx += 1) {
        const event = events[evIdx]
        if (event.kind === 'push') {
          varStack.push(localVars)
          localVars = createLocalVarOverlay(localVars)
          branchStack.push({ branchDepth, loopDepth })
          prevSep = ''
          continue
        }
        if (event.kind === 'pop') {
          if (varStack.length > 0) localVars = varStack.pop()
          if (branchStack.length > 0) {
            const saved = branchStack.pop()
            branchDepth = saved.branchDepth
            loopDepth = saved.loopDepth
          }
          prevSep = ''
          continue
        }
        const { tokens: rawTokens, nextSep } = event
        const prevLoopDepth = loopDepth
        const stripped = stripShellCompoundKeywords(rawTokens, branchDepth, loopDepth)
        const tokens = stripped.tokens
        branchDepth = stripped.branchDepth
        loopDepth = stripped.loopDepth
        if (prevLoopDepth === 0 && stripped.openedLoop) {
          const loopEndIdx = findMatchingLoopEnd(events, evIdx)
          widenLoopBody(events, evIdx, loopEndIdx, activeVars, localVars, new Set(baseList.filter(Boolean)), varStack.length)
        }
        const conditional = prevSep === '&&' || prevSep === '||' || prevSep === '|' || branchDepth > 0
        if (rawTokens.length >= 4 && !rawTokens[0].quoted && !rawTokens[0].redir
          && rawTokens[0].value.toLowerCase() === 'for'
          && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawTokens[1].value)
          && !rawTokens[2].quoted && rawTokens[2].value.toLowerCase() === 'in') {
          const loopVar = rawTokens[1].value
          const expandedWords = []
          for (let wi = 3; wi < rawTokens.length; wi += 1) {
            if (rawTokens[wi].redir) continue
            for (const baseDir of baseList) {
              const meta = expandShellTokenVariantsWithMeta(rawTokens[wi].value, activeVars, baseDir, localVars)
              expandedWords.push(...meta.values)
              if (meta.indeterminate) expandedWords.push(SHELL_VAR_INDETERMINATE)
            }
          }
          recordLocalVar(localVars, loopVar, expandedWords, { conditional: true })
        }
        const { cmdVars } = applyShellAssignments(tokens, activeVars, baseList, localVars, { conditional })
        for (const baseDir of baseList) {
          const expandedLine = []
          for (const tok of tokens) {
            if (!tok.value) continue
            const variants = expandShellTokenVariants(tok.value, activeVars, baseDir, cmdVars)
            for (const variant of variants) {
              if (variant !== tok.value) add(variant)
            }
            expandedLine.push(variants[0] ?? tok.value)
          }
          if (expandedLine.length > 0) add(expandedLine.join(' '))
        }
        prevSep = nextSep
      }
    }
    add(rawText)
    expandWithVars(vars)
    if (vars.home) {
      const realHome = await rt.realBeyond(resolve(vars.home)).catch(() => vars.home)
      if (realHome && realHome !== vars.home) {
        expandWithVars({ ...vars, home: realHome, userProfile: vars.userProfile === vars.home ? realHome : vars.userProfile })
      }
    }
    return [...forms]
  }

  const createExecCache = () => {
    const memo = new Map()
    let vars
    const codeTokensMap = new Map()
    const codeCandidatesMap = new Map()
    const expandedTextsMap = new Map()
    const shellCandidatesMap = new Map()
    const shellSegmentsMap = new Map()
    const inlineScriptsMap = new Map()
    const keyBases = list => (list && list.length > 0 ? list.join('\x1f') : '')
    const getVars = () => (vars ??= shellPathVars())
    const getCodeTokens = (text) => {
      let res = codeTokensMap.get(text)
      if (res === undefined) {
        res = scanCodeTokens(text, getVars())
        codeTokensMap.set(text, res)
      }
      return res
    }
    const getCodeCandidates = (text, includeBareFilenames = true) => {
      const key = `${includeBareFilenames ? 1 : 0}\0${text}`
      let res = codeCandidatesMap.get(key)
      if (res === undefined) {
        res = codePathCandidates(text, getVars(), { includeBareFilenames, tokens: getCodeTokens(text) })
        codeCandidatesMap.set(key, res)
      }
      return res
    }
    const getExpandedShellTexts = (rawText, effectiveBase, opts = {}) => {
      const key = `${opts.isCode ? 1 : 0}\0${effectiveBase ?? ''}\0${keyBases(opts.initialBases)}\0${opts.initialLocalVars ? 1 : 0}\0${rawText}`
      let pending = expandedTextsMap.get(key)
      if (pending === undefined) {
        pending = expandedShellTexts(rawText, effectiveBase, getVars(), memo, opts)
        expandedTextsMap.set(key, pending)
      }
      return pending
    }
    const getShellCandidates = (rawText, effectiveBase, opts = {}) => {
      const key = `${effectiveBase ?? ''}\0${keyBases(opts.initialBases)}\0${keyBases(opts.initialPrevBases)}\0${opts.initialLocalVars ? 1 : 0}\0${rawText}`
      let res = shellCandidatesMap.get(key)
      if (res === undefined) {
        res = collectShellPathCandidates(rawText, effectiveBase, getVars(), opts)
        shellCandidatesMap.set(key, res)
      }
      return res
    }
    const getShellSegments = (rawText) => {
      let res = shellSegmentsMap.get(rawText)
      if (res === undefined) {
        res = splitShellCommands(rawText)
        shellSegmentsMap.set(rawText, res)
      }
      return res
    }
    const getInlineScripts = (rawText) => {
      let res = inlineScriptsMap.get(rawText)
      if (res === undefined) {
        res = collectInlineInterpreterScripts(rawText)
        inlineScriptsMap.set(rawText, res)
      }
      return res
    }
    return {
      memo,
      getVars,
      getCodeTokens,
      getCodeCandidates,
      getExpandedShellTexts,
      getShellCandidates,
      getShellSegments,
      getInlineScripts,
    }
  }

  const collectInlineInterpreterScripts = (rawText, depth = 0) => {
    if (depth > 3 || typeof rawText !== 'string' || rawText === '') return []
    const scripts = []
    for (const seg of splitShellCommands(rawText)) {
      scripts.push(...extractInlineInterpreterScripts(seg))
      if (depth < 3) {
        for (const nestedShell of extractInlineShellScripts(seg)) {
          scripts.push(...collectInlineInterpreterScripts(nestedShell, depth + 1))
        }
      }
    }
    return scripts
  }

  const spelledDataRoots = (memo) => {
    const roots = dataRoots()
    const key = `${state.revision ?? 0}\0${roots.join('\0')}`
    const now = Date.now()
    if (dataRootsMemo !== undefined && dataRootsMemo.key === key && now - dataRootsMemo.at < DATA_ROOTS_TTL_MS) {
      return dataRootsMemo.value
    }
    const pending = Promise.all(roots.map(root => spellings(root, memo))).then(list => list.flat(), (error) => {
      if (dataRootsMemo?.value === pending) dataRootsMemo = undefined
      throw error
    })
    dataRootsMemo = { key, at: now, value: pending }
    return pending
  }

  const openFoldersOf = async (self, ownBot, moving, memo) => {
    const ownRegions = ownBot === undefined ? [] : await regionsOf(ownBot, memo)
    const ownSecretFiles = typeof self === 'string' && self !== '' ? join(rt.home, 'secret-files', self) : undefined
    const open = [rt.workDirOf({ botId: self }), teamFolder(), teamMemory, moving ? undefined : memoryArchive, dirname(manualDirectory()), ownSecretFiles].filter(Boolean)
    return [...(await Promise.all(open.map(dir => spellings(dir, memo)))).flat(), ...ownRegions]
  }

  const matchesOwnIdUnderRoot = (key, root, ownIds) => {
    if (!within(key, root)) return false
    const rel = normalizeSlashes(key.slice(root.length))
    return ownIds.some((id) => {
      for (let at = rel.indexOf(id); at !== -1; at = rel.indexOf(id, at + 1)) {
        const before = at === 0 ? '' : rel[at - 1]
        const after = at + id.length >= rel.length ? '' : rel[at + id.length]
        if ((before === '' || !/[a-z0-9]/i.test(before)) && (after === '' || !/[a-z0-9]/i.test(after))) return true
      }
      return false
    })
  }

  // The private Bot that `path` belongs to, other than `self`; undefined when it is open.
  // `search` is for tools that walk a folder: a folder that holds a closed one is closed
  // too, and so are the data folders, where the walk cannot be told which files to skip.
  async function ownerOfPath(path, { self, search = false, globDir = false, base, memo = new Map(), lexical = false } = {}) {
    const bots = protectedBots()
    if (bots.length === 0) return undefined
    const expanded = expandHome(path)
    const keys = lexical
      ? [fold(base === undefined ? resolve(expanded) : resolve(base, expanded))]
      : await spellings(expanded, memo, base)
    for (const bot of bots) {
      if (bot.id === self) continue
      const needles = sessionsOf(bot).map(fold)
      const regions = await regionsOf(bot, memo)
      for (const key of keys) {
        if (regions.some(region => within(key, region) || (search && within(region, key)))) return bot
        if (needles.some(needle => key.includes(needle))) return bot
      }
    }
    const other = bots.find(bot => bot.id !== self)
    if (other !== undefined) {
      const [files, dirs] = await Promise.all([sharedFiles(memo), sharedDirs(memo)])
      for (const file of files) {
        if (keys.some(key => key === file || key.startsWith(`${file}.`) || key.startsWith(`${file}-`) || (search && within(file, key)))) return other
      }
      for (const dir of dirs) {
        if (keys.some(key => within(key, dir) || (search && within(dir, key)))) return other
      }
      const ownBot = rt.botOf(self)
      const ownIds = ownBot === undefined ? [] : sessionsOf(ownBot).map(fold)
      // A walk of the archive stays closed while a private Bot's memory is on its way
      // there: until the path is known, the walk cannot be told which folder to skip.
      const moving = (search || globDir) && bots.some(bot => bot.archiving === true)
      const folders = await openFoldersOf(self, ownBot, moving, memo)
      const roots = await spelledDataRoots(memo)
      for (const key of keys) {
        if (folders.some(folder => within(key, folder))) continue
        // Direct reads are closed too, not only walks: an index, pending record or log
        // can hold the same private text without naming the Session in its file name.
        for (const root of roots) {
          if (within(key, root)) {
            if (!search && !globDir && matchesOwnIdUnderRoot(key, root, ownIds)) continue
            return other
          }
          if (search && within(root, key)) return other
        }
      }
    }
    return undefined
  }

  const resolveGlobStartDirs = (dirPart, baseDir) => {
    const out = new Set()
    const addDir = (raw) => {
      if (!raw) return
      const resolved = resolve(raw)
      if (dirname(resolved) === resolved) return
      try {
        if (statSync(resolved).isDirectory()) out.add(resolved)
      } catch { /* ignore */ }
    }
    const baseResolved = baseDir === undefined ? resolve(dirPart) : resolve(baseDir, dirPart)
    addDir(baseResolved)
    if (hasDotDotSegment(dirPart) || hasDotDotSegment(baseDir)) {
      addDir(walkRealPosixSync(dirPart, baseDir))
    }
    return [...out]
  }

  const isGenericGlobSegment = seg => seg === '**' || seg === '*' || /^\*(?:\.[a-z0-9]+)?$/i.test(seg)
  const globSegsMatchUnambiguousNames = (remSegs, targetNames) => {
    if (remSegs.length === 0 || targetNames.length === 0) return false
    for (const seg of remSegs) {
      if (isGenericGlobSegment(seg)) continue
      for (const name of targetNames) {
        if (globSegmentCouldMatch(seg, name)) return true
      }
    }
    return false
  }
  const unambiguousNamesOfProtectedSet = (protectedSet) => {
    const out = new Set()
    const collect = (list) => {
      for (const item of list ?? []) {
        const baseName = normalizeSlashes(item).replace(/\/+$/, '').split('/').pop()
        if (baseName && HOST_UNAMBIGUOUS_FILE_SET.has(baseName)) out.add(baseName)
      }
    }
    collect(protectedSet.files)
    collect(protectedSet.dirs)
    collect(protectedSet.containers)
    return [...out]
  }

  const realKeyOf = async (dir, memo) => {
    const keys = await spellings(resolve(dir), memo)
    return keys[keys.length - 1]
  }
  // Checks whether a truncated glob walk left an escaping symlink unexpanded (either
  // reached through a symlink in `dirPart` or matched by a wildcard inside the walk).
  // Only invoked when `walkRes.truncated === true`, keeping the common path zero-overhead.
  const hasTruncatedEscapingSymlink = async (walkRes, startDirs, dirPart, baseDir, memo) => {
    const anchorRealKeys = []
    if (baseDir !== undefined && !isAbsolute(dirPart) && !hasDotDotSegment(dirPart)) {
      anchorRealKeys.push(await realKeyOf(baseDir, memo))
    } else {
      for (const sd of startDirs) {
        const realStart = await realKeyOf(sd, memo)
        const parentDir = dirname(sd)
        if (parentDir !== sd) {
          const realParent = await realKeyOf(parentDir, memo)
          if (realStart && realParent && !within(realStart, realParent)) return true
        }
        if (realStart) anchorRealKeys.push(realStart)
      }
    }
    const isEscaped = realKey => Boolean(realKey) && !anchorRealKeys.some(anchor => within(realKey, anchor))
    for (const unexp of walkRes.unexpandedSymlinks) {
      if (isEscaped(await realKeyOf(unexp.realTarget, memo))) return true
    }
    for (const item of walkRes.truncatedItems) {
      if (isEscaped(await realKeyOf(item.dir, memo))) return true
    }
    return false
  }

  // Bounded streaming BFS over the filesystem from the static prefix before a glob wildcard
  // to catch symlinks matched by wildcards (`link_*/**`, `*/secret.txt`, `**/secret.txt`)
  // that escape into protected roots outside `dirPart`, without loading huge directories
  // into memory via `readdirSync` and distinguishing complete-no-hit from truncated scans.
  const walkGlobSymlinks = async (startDirs, rawGlobSegs, globSegs, onSymlink) => {
    const empty = { hit: undefined, truncated: false, truncatedReason: null, truncatedItems: [], unexpandedSymlinks: [] }
    if (startDirs.length === 0 || globSegs.length === 0) return empty
    const queue = []
    const visited = new Set()
    let truncated = false
    let truncatedReason = null
    const truncatedItems = []
    const unexpandedSymlinks = []
    const recordTruncated = (reason, item) => {
      truncated = true
      truncatedReason ??= reason
      if (item && truncatedItems.length < 64) truncatedItems.push(item)
      if (item?.viaSymlink && unexpandedSymlinks.length < 64) {
        unexpandedSymlinks.push({
          entryPath: item.dir,
          realTarget: item.dir,
          remSegs: globSegs.slice(item.segIdx),
        })
      }
    }
    const enqueue = (dir, segIdx, depth, viaSymlink) => {
      if (segIdx >= globSegs.length) return
      if (dirname(dir) === dir) return
      if (depth > MAX_GLOB_WALK_DEPTH) {
        recordTruncated('depth', { dir, segIdx, depth, viaSymlink })
        return
      }
      const key = `${fold(dir)}\0${segIdx}`
      if (visited.has(key)) return
      visited.add(key)
      queue.push({ dir, segIdx, depth, viaSymlink })
    }
    for (const dir of startDirs) enqueue(dir, 0, 0, false)

    let qHead = 0
    let dirsScanned = 0
    let entriesScanned = 0
    while (qHead < queue.length && dirsScanned < MAX_GLOB_WALK_DIRS && entriesScanned < MAX_GLOB_WALK_ENTRIES) {
      const { dir, segIdx, depth, viaSymlink } = queue[qHead]
      qHead += 1
      const seg = globSegs[segIdx]
      const rawSeg = rawGlobSegs[segIdx]

      if (seg === '**' && segIdx + 1 < globSegs.length) {
        enqueue(dir, segIdx + 1, depth, viaSymlink)
      }

      if (seg !== '**' && !SHELL_GLOB_RE.test(seg)) {
        if (rawSeg === '..') {
          enqueue(dirname(dir), segIdx + 1, depth + 1, viaSymlink)
          continue
        }
        const entryPath = join(dir, rawSeg)
        let st
        try {
          st = lstatSync(entryPath)
        } catch {
          continue
        }
        entriesScanned += 1
        if (st.isSymbolicLink()) {
          const remSegs = globSegs.slice(segIdx + 1)
          const hit = await onSymlink(entryPath, remSegs)
          if (hit) return { hit, truncated, truncatedReason, truncatedItems, unexpandedSymlinks }
          if (remSegs.length > 0) {
            const realTarget = await rt.realBeyond(entryPath).catch(() => undefined)
            if (realTarget) {
              try {
                if (statSync(realTarget).isDirectory()) {
                  if (depth >= MAX_GLOB_WALK_DEPTH) {
                    truncated = true
                    truncatedReason ??= 'depth'
                    if (unexpandedSymlinks.length < 64) unexpandedSymlinks.push({ entryPath, realTarget, remSegs })
                  } else {
                    enqueue(realTarget, segIdx + 1, depth + 1, true)
                  }
                }
              } catch { /* ignore */ }
            }
          }
        } else if (st.isDirectory() && segIdx + 1 < globSegs.length) {
          enqueue(entryPath, segIdx + 1, depth + 1, viaSymlink)
        }
        continue
      }

      dirsScanned += 1
      let dirHandle
      try {
        dirHandle = opendirSync(dir)
      } catch {
        continue
      }
      const symlinks = []
      const subdirs = []
      let dirTruncated = false
      try {
        let entry
        while ((entry = dirHandle.readSync()) !== null) {
          entriesScanned += 1
          if (entriesScanned > MAX_GLOB_WALK_ENTRIES) {
            dirTruncated = true
            break
          }
          if (entry.isSymbolicLink()) {
            if (seg === '**' || globSegmentCouldMatch(seg, fold(entry.name))) symlinks.push(entry.name)
          } else if (entry.isDirectory()) {
            if (seg === '**' || globSegmentCouldMatch(seg, fold(entry.name))) subdirs.push(entry.name)
          }
        }
      } finally {
        try { dirHandle.closeSync() } catch { /* ignore */ }
      }
      if (dirTruncated) {
        recordTruncated('entries', { dir, segIdx, depth, viaSymlink })
      }
      const remSegs = seg === '**' ? globSegs.slice(segIdx) : globSegs.slice(segIdx + 1)
      const nextSegIdx = seg === '**' ? segIdx : segIdx + 1
      for (const name of symlinks) {
        const entryPath = join(dir, name)
        const hit = await onSymlink(entryPath, remSegs)
        if (hit) return { hit, truncated, truncatedReason, truncatedItems, unexpandedSymlinks }
        if (remSegs.length > 0) {
          const realTarget = await rt.realBeyond(entryPath).catch(() => undefined)
          if (realTarget) {
            try {
              if (statSync(realTarget).isDirectory()) {
                if (depth >= MAX_GLOB_WALK_DEPTH) {
                  truncated = true
                  truncatedReason ??= 'depth'
                  if (unexpandedSymlinks.length < 64) unexpandedSymlinks.push({ entryPath, realTarget, remSegs })
                } else {
                  enqueue(realTarget, nextSegIdx, depth + 1, true)
                }
              }
            } catch { /* ignore */ }
          }
        }
      }
      if (nextSegIdx < globSegs.length) {
        for (const name of subdirs) {
          enqueue(join(dir, name), nextSegIdx, depth + 1, viaSymlink)
        }
      }
    }
    if (qHead < queue.length) {
      const reason = entriesScanned >= MAX_GLOB_WALK_ENTRIES ? 'entries' : 'dirs'
      for (let k = qHead; k < queue.length && (truncatedItems.length < 64 || unexpandedSymlinks.length < 64); k += 1) {
        recordTruncated(reason, queue[k])
      }
      truncated = true
      truncatedReason ??= reason
    }
    return { hit: undefined, truncated, truncatedReason, truncatedItems, unexpandedSymlinks }
  }

  async function ownerOfShellGlob(raw, { self, base, search = false, memo = new Map() } = {}) {
    const bots = protectedBots()
    if (bots.length === 0) return undefined
    const normalized = raw.replace(/\\/g, '/')
    const metaAt = normalized.search(SHELL_GLOB_RE)
    if (metaAt === -1) return undefined
    const prefix = normalized.slice(0, metaAt)
    const hasTraversal = /(?:^|\/)\.\.(?:$|\/)/.test(normalized)
    if (hasTraversal && (prefix === '' || /[*?[{`$].*\.\./.test(normalized))) {
      const parentBot = await ownerOfPath('..', { self, search: true, base, memo })
      if (parentBot) return parentBot
    }
    let dirPart = '.'
    let patternTail = normalized
    if (prefix.endsWith('/')) {
      dirPart = prefix
      patternTail = normalized.slice(prefix.length)
    } else {
      const lastSlash = prefix.lastIndexOf('/')
      if (lastSlash !== -1) {
        dirPart = prefix.slice(0, lastSlash + 1)
        patternTail = normalized.slice(lastSlash + 1)
      }
    }
    const dirBot = await ownerOfPath(dirPart, { self, search: false, globDir: true, base, memo })
    if (dirBot) return dirBot
    const dirKeys = await spellings(dirPart, memo, base)
    const rawGlobSegs = patternTail.split('/').filter(Boolean)
    const globSegs = fold(patternTail).split('/').filter(Boolean)
    if (globSegs.length === 0) return undefined

    const other = bots.find(bot => bot.id !== self)
    const checkDirKeysWithSegs = async (keysToCheck, segsToCheck) => {
      if (segsToCheck.length === 0) return undefined
      for (const bot of bots) {
        if (bot.id === self) continue
        const regions = await regionsOf(bot, memo)
        for (const region of regions) {
          for (const dk of keysToCheck) {
            if (!within(region, dk) || dk === region) continue
            const targetSegs = normalizeSlashes(region.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
            if (targetSegs.length > 0 && globPathCouldMatch(segsToCheck, targetSegs, { prefixDir: true, matchAncestor: search })) return bot
          }
        }
      }
      if (other !== undefined) {
        const [files, dirs, roots] = await Promise.all([sharedFiles(memo), sharedDirs(memo), spelledDataRoots(memo)])
        for (const file of files) {
          for (const dk of keysToCheck) {
            if (!within(file, dk) || dk === file) continue
            const targetSegs = normalizeSlashes(file.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
            if (targetSegs.length > 0 && globPathCouldMatch(segsToCheck, targetSegs, { allowFileSuffix: true, matchAncestor: search })) return other
          }
        }
        for (const dir of [...dirs, ...roots]) {
          for (const dk of keysToCheck) {
            if (!within(dir, dk) || dk === dir) continue
            const targetSegs = normalizeSlashes(dir.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
            if (targetSegs.length > 0 && globPathCouldMatch(segsToCheck, targetSegs, { prefixDir: true, matchAncestor: search })) return other
          }
        }
      }
      return undefined
    }

    const directHit = await checkDirKeysWithSegs(dirKeys, globSegs)
    if (directHit) return directHit

    const startDirs = resolveGlobStartDirs(dirPart, base)
    const walkRes = await walkGlobSymlinks(startDirs, rawGlobSegs, globSegs, async (entryPath, remSegs) => {
      const targetBot = await ownerOfPath(entryPath, {
        self,
        search: search && remSegs.length === 0,
        globDir: remSegs.length > 0,
        memo,
      })
      if (targetBot) return targetBot
      if (remSegs.length === 0) return undefined
      const targetKeys = await spellings(entryPath, memo)
      return checkDirKeysWithSegs(targetKeys, remSegs)
    })
    if (walkRes.hit) return walkRes.hit
    if (walkRes.truncated && other !== undefined) {
      for (const unexp of walkRes.unexpandedSymlinks) {
        const targetBot = await ownerOfPath(unexp.entryPath, { self, search: true, memo })
        if (targetBot) return targetBot
      }
      if (await hasTruncatedEscapingSymlink(walkRes, startDirs, dirPart, base, memo)) return other
      const unambiguousTargets = [...HOST_UNAMBIGUOUS_FILE_SET]
      for (const item of walkRes.truncatedItems) {
        const itemBot = await ownerOfPath(item.dir, { self, search: true, memo })
        if (itemBot) return itemBot
        if (globSegsMatchUnambiguousNames(globSegs.slice(item.segIdx), unambiguousTargets)) return other
      }
    }
    return undefined
  }

  // Text a shell runs: a closed path anywhere in it closes the command, including
  // `~`, `$HOME`, `${HOME}`, `%USERPROFILE%`, `$DSH_HOME`, `$DS_BOT_HOME`, and relative/cd paths.
  async function ownerInText(text, self, memo = new Map(), { base, bases, localVars, vars = shellPathVars(), isCode = false, flats: preFlats } = {}) {
    const bots = protectedBots()
    if (bots.length === 0) return undefined
    const flats = preFlats ?? await expandedShellTexts(text, base, vars, memo, { initialBases: bases, initialLocalVars: localVars, isCode })
    for (const bot of bots) {
      if (bot.id === self) continue
      const spelled = (await regionsOf(bot, memo)).flatMap(asShell)
      const sessionIds = sessionsOf(bot).map(fold)
      for (const flat of flats) {
        if (spelled.some(region => flat.includes(region)) || sessionIds.some(id => flat.includes(id))) return bot
      }
    }
    const other = bots.find(bot => bot.id !== self)
    if (other !== undefined) {
      const [files, dirs] = await Promise.all([sharedFiles(memo), sharedDirs(memo)])
      const spelledFiles = files.flatMap(asShell)
      const spelledDirs = dirs.flatMap(asShell)
      for (const flat of flats) {
        if (spelledFiles.some(spelled => hasFilePrefixMatch(flat, spelled))) return other
        if (spelledDirs.some(spelled => hasDirPathMatch(flat, spelled))) return other
      }
    }
    return undefined
  }

  const closed = (bot, what) => new Error(`${bot.name} is a private Bot, and other Bots cannot reach its ${what}. Ask the user if ${bot.name} should share something.`)
  function checkBotSettingsAccess(bot, actorId) {
    if (actorId !== undefined && bot?.private === true && bot.id !== actorId) throw closed(bot, 'settings')
  }

  // What a private Bot sends out is shown to the user first, as the user sees it.
  // Cross-Bot and team-level sharing (`guardTeam`) always require explicit human approval
  // even under Full access. Only single-session local execution (`guardFiles` local file
  // writes / `run_code` outside the Bot's own folder fence) opts in via `allowFullAccess`.
  async function approve(exec, { en, zh }, evidence = {}, { allowFullAccess = false } = {}) {
    if (exec.signal?.aborted) throw new Error('The approval was cancelled, so it was not done.')
    if (allowFullAccess && rt.isFullAccessSession?.(exec.agent)) return
    const approval = ctx.get?.('approval')
    if (approval === undefined || exec.agent?.session === undefined) throw new Error('A private Bot needs the user\'s approval for this, and there is no way to ask for it here, so it was not done.')
    const outcome = await (rt.requestActionApproval ?? (request => approval.request(request)))({
      agent: exec.agent,
      toolName: exec.name,
      privacy: true,
      ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
      reason: en,
      displayReason: { en, zh },
      ...(exec.signal ? { signal: exec.signal } : {}),
    }, { kind: 'privacy', arguments: exec.arguments, ...evidence })
    if (outcome === 'allowed-once') return
    throw new Error(outcome === 'rejected' ? 'The action was not allowed (either the user did not allow it or approval prompts are disabled in this session), so it was not done.'
      : outcome === 'cancelled' ? 'The approval was cancelled, so it was not done.'
        : 'The approval could not be answered, so it was not done.')
  }

  // The Bot a tool argument names, as the tools and the memory scopes read it.
  const botNamed = ref => (typeof ref === 'string' && ref !== '' ? rt.findBot(ref) ?? rt.findBot(unquote(ref)) : undefined)

  // Read-only lookup against coordination.sqlite for privacy checks on works & calls.
  const coordWorkFor = (refOrSessionId) => {
    const db = existingCoordDb()
    if (!db || typeof refOrSessionId !== 'string' || refOrSessionId === '') return undefined
    try {
      const clean = refOrSessionId.replace(/^#/, '')
      return db.getWork(clean)
        ?? db.getWorkByRef(clean)
        ?? db.getWork(`handoff:${clean}`)
        ?? db.getWork(`task:${clean}`)
        ?? db.getWorkBySessionId(refOrSessionId)
    } catch {
      return undefined
    }
  }
  const coordCallsOf = (workId) => {
    const db = existingCoordDb()
    if (!db || !workId) return { incoming: [], outgoing: [] }
    try {
      return {
        incoming: db.listCalls({ childWorkId: workId, limit: 50 }),
        outgoing: db.listCalls({ parentWorkId: workId, limit: 50 }),
      }
    } catch {
      return { incoming: [], outgoing: [] }
    }
  }
  const isPrivacyScopedWork = (work) => work !== undefined && (work.privacyScoped === true || work.visibility === 'private' || isPrivate(work.botId))

  // Privacy-scoped work can never implicitly escalate its visible scope to a group room;
  // only an explicit publish/approval flow may cross into room visibility.
  function checkWorkVisibility(workOrId, visibleScope, { explicitPublish = false } = {}) {
    if (visibleScope !== 'room' || explicitPublish === true) return
    const work = typeof workOrId === 'string' ? coordWorkFor(workOrId) : workOrId
    if (isPrivacyScopedWork(work)) {
      throw new Error('Privacy-scoped work cannot be shared to a group chat without explicit user approval.')
    }
  }

  // Tools between Bots. Other Bots may not reach a private Bot; what a private Bot sends
  // to them is the user's to allow. A private Bot is no member of a group, which the
  // roster checks as the members are written.
  async function guardTeam(exec, self) {
    const args = exec.arguments ?? {}
    const target = (ref) => {
      const bot = botNamed(ref)
      return bot !== undefined && isPrivate(bot.id) && bot.id !== self ? bot : undefined
    }
    const activeCoordWork = coordWorkFor(exec.agent?.id) ?? coordWorkFor(exec.agent?.session?.id)
    switch (exec.name) {
      case 'delegate_work':
      case 'message_bot': {
        const body = String(args.goal ?? args.message ?? '')
        const bot = target(args.to)
        if (bot) throw new Error(`Not sent: ${bot.name} is a private Bot, and other Bots cannot delegate work to it. Ask the user to pass it on.`)
        const inGroup = rt.groupOwners?.has(exec.agent?.id) || rt.taskOwners?.get(exec.agent?.id)?.roomId !== undefined
        if (inGroup && (isPrivate(self) || isPrivacyScopedWork(activeCoordWork))) {
          throw new Error('Not sent: privacy-scoped work cannot be escalated into a group chat.')
        }
        const to = botNamed(args.to)
        if ((isPrivate(self) || isPrivacyScopedWork(activeCoordWork)) && to !== undefined && to.id !== self) {
          const senderName = rt.botOf(self)?.name ?? 'This Bot'
          await approve(exec, { en: `Let ${senderName} send this to ${to.name}?\n\n${body}`, zh: `允许 ${senderName} 把下面的内容发给 ${to.name} 吗？\n\n${body}` })
        }
        return
      }
      case 'post_to_group': {
        if (isPrivate(self)) {
          throw new Error(`Not sent: ${rt.botOf(self).name} is a private Bot and cannot post to a group chat.`)
        }
        if (isPrivacyScopedWork(activeCoordWork)) {
          const body = String(args.message ?? '')
          const groupLabel = typeof args.group === 'string' && args.group.trim() !== '' ? args.group.trim() : 'the group'
          const senderName = rt.botOf(self)?.name ?? 'This Bot'
          await approve(exec, {
            en: `Let ${senderName} share this from privacy-scoped work into ${groupLabel}?\n\n${body}`,
            zh: `允许 ${senderName} 把隐私工作中的下面内容发到群「${groupLabel}」吗？\n\n${body}`,
          })
        }
        return
      }
      case 'note_bot': {
        const body = String(args.note ?? '')
        const bot = target(args.to)
        if (bot) throw new Error(`Not sent: ${bot.name} is a private Bot, and other Bots cannot leave notes for it. Ask the user to pass it on.`)
        const to = botNamed(args.to)
        if ((isPrivate(self) || isPrivacyScopedWork(activeCoordWork)) && to !== undefined && to.id !== self) {
          const senderName = rt.botOf(self)?.name ?? 'This Bot'
          await approve(exec, { en: `Let ${senderName} leave this note for ${to.name}?\n\n${body}`, zh: `允许 ${senderName} 给 ${to.name} 留这条静默留言吗？\n\n${body}` })
        }
        return
      }
      case 'ask_back': {
        const body = String(args.question ?? '')
        const explicit = typeof args.work_id === 'string' && args.work_id.trim() !== '' ? args.work_id.trim() : undefined
        const activeId = explicit ?? rt.workOf?.(rt.live?.get(exec.agent?.id)?.info)
        const active = activeId !== undefined ? rt.resolveWork?.(activeId)?.work : undefined
        let fromBotId = active?.from
        if (fromBotId === undefined) {
          const cw = (explicit ? coordWorkFor(explicit) : undefined) ?? (activeId ? coordWorkFor(activeId) : undefined) ?? activeCoordWork
          const incoming = cw ? coordCallsOf(cw.workId).incoming : []
          fromBotId = incoming.find(c => c.status === 'open')?.callerBotId ?? incoming[0]?.callerBotId
        }
        const to = fromBotId ? rt.botOf(fromBotId) : undefined
        if (to !== undefined && isPrivate(to.id) && to.id !== self) throw new Error(`Not sent: ${to.name} is a private Bot, and other Bots cannot message it.`)
        if ((isPrivate(self) || isPrivacyScopedWork(activeCoordWork)) && to !== undefined && to.id !== self) {
          const senderName = rt.botOf(self)?.name ?? 'This Bot'
          await approve(exec, { en: `Let ${senderName} ask ${to.name} this?\n\n${body}`, zh: `允许 ${senderName} 向 ${to.name} 追问下面的问题吗？\n\n${body}` })
        }
        return
      }
      case 'answer_work': {
        const body = String(args.answer ?? '')
        const explicit = typeof args.work_id === 'string' && args.work_id.trim() !== '' ? args.work_id.trim() : undefined
        const turnAskWork = rt.live?.get(exec.agent?.id)?.info?.askWork
        const active = explicit !== undefined
          ? rt.resolveWork?.(explicit)?.work
          : turnAskWork !== undefined
            ? rt.resolveWork?.(turnAskWork)?.work
            : rt.needInputWorksFor?.(self)?.[0]?.work
        let toBotId = active?.to
        if (toBotId === undefined) {
          const cw = (explicit ? coordWorkFor(explicit) : undefined) ?? (turnAskWork ? coordWorkFor(turnAskWork) : undefined)
          if (cw) {
            toBotId = cw.botId
          } else if (activeCoordWork) {
            const db = existingCoordDb()
            if (db) {
              try {
                const incomingAsks = db.listWaits({ kind: 'ask', targetWorkId: activeCoordWork.workId, status: 'open', limit: 10 })
                const asker = incomingAsks[0] ? db.getWork(incomingAsks[0].workId) : undefined
                toBotId = asker?.botId
              } catch { /* ignore */ }
            }
          }
        }
        const to = toBotId ? rt.botOf(toBotId) : undefined
        if (to !== undefined && isPrivate(to.id) && to.id !== self) throw new Error(`Not sent: ${to.name} is a private Bot, and other Bots cannot message it.`)
        if ((isPrivate(self) || isPrivacyScopedWork(activeCoordWork)) && to !== undefined && to.id !== self) {
          const senderName = rt.botOf(self)?.name ?? 'This Bot'
          await approve(exec, { en: `Let ${senderName} send this answer to ${to.name}?\n\n${body}`, zh: `允许 ${senderName} 把下面的答复发给 ${to.name} 吗？\n\n${body}` })
        }
        return
      }
      case 'cancel_work': {
        const ref = typeof args.target === 'string' ? args.target.trim() : ''
        const byRef = ref !== '' ? rt.resolveWork?.(ref)?.work : undefined
        const byCoord = ref !== '' ? coordWorkFor(ref) : undefined
        const coordCalls = byCoord ? coordCallsOf(byCoord.workId) : { incoming: [], outgoing: [] }
        const byName = botNamed(ref)
        const touched = [
          byRef?.to ? rt.botOf(byRef.to) : undefined,
          byRef?.from ? rt.botOf(byRef.from) : undefined,
          byCoord?.botId ? rt.botOf(byCoord.botId) : undefined,
          ...coordCalls.incoming.map(c => rt.botOf(c.callerBotId)),
          ...coordCalls.outgoing.map(c => rt.botOf(c.calleeBotId)),
          byName,
        ].filter(Boolean)
        const locked = touched.find(bot => isPrivate(bot.id) && bot.id !== self)
        if (locked !== undefined) throw new Error(`Not cancelled: ${locked.name} is a private Bot, and other Bots cannot touch its work.`)
        const to = byRef?.to ? rt.botOf(byRef.to) : (byCoord?.botId ? rt.botOf(byCoord.botId) : byName)
        const reason = String(args.reason ?? '').trim()
        if ((isPrivate(self) || isPrivacyScopedWork(activeCoordWork)) && to !== undefined && to.id !== self) {
          const detail = reason !== '' ? `\n\n${reason}` : ''
          const senderName = rt.botOf(self)?.name ?? 'This Bot'
          await approve(exec, { en: `Let ${senderName} cancel work on ${to.name}?${detail}`, zh: `允许 ${senderName} 取消发给 ${to.name} 的工单吗？${detail}` })
        }
        return
      }
      // Every Bot reads the shared capabilities, so saving one shares what is in it.
      case 'save_capability': {
        if (!isPrivate(self)) return
        const shown = JSON.stringify(args, null, 2)
        await approve(exec, { en: `Let ${rt.botOf(self).name} share this with the team?\n\n${shown}`, zh: `允许 ${rt.botOf(self).name} 把下面的内容共享给团队吗？\n\n${shown}` })
        return
      }
      case 'stop_bot': {
        const bot = target(args.bot)
        if (bot) throw closed(bot, 'turns')
        return
      }
      case 'attach_capability':
      case 'detach_capability': {
        const bot = target(args.bot)
        if (bot) throw closed(bot, 'capabilities')
        return
      }
      case 'update_bot': {
        checkBotSettingsAccess(botNamed(args.bot), self)
        return
      }
      case 'bot_recall':
      case 'bot_remember':
      case 'bot_forget': {
        const bot = target(args.scope)
        if (bot) throw closed(bot, 'memory')
        return
      }
      default:
    }
  }

  // A Session started under a private Bot is closed too, even when its own id is not in
  // the Bot's chat history. Walk the same parent chain as the caller check.
  async function ownerOfSession(id, self) {
    const bots = protectedBots()
    const owns = (sessionId, bot) => bot.id !== self && sessionsOf(bot).includes(sessionId)
    const direct = bots.find(bot => owns(id, bot))
    if (direct) return direct
    const seen = new Set([id])
    let current = id
    for (;;) {
      const header = rt.readSessionHeader !== undefined
        ? await rt.readSessionHeader(current).catch(() => undefined)
        : (await rt.resolveAgent(current).catch(() => undefined))?.session?.header
      const parent = header?.parentSession
      if (parent === undefined || seen.has(parent)) return undefined
      const owner = bots.find(bot => owns(parent, bot))
      if (owner) return owner
      seen.add(parent)
      current = parent
    }
  }

  const presentPathsOf = (args) => (Array.isArray(args?.files) ? args.files : [])
    .map(file => (typeof file?.path === 'string' && file.path.trim() !== '' ? expandHome(file.path) : ''))
    .filter(Boolean)

  // The file tools, the shell and the session search: where the path or text names a
  // closed place, the call fails before it runs.
  async function guardFiles(exec, self, termCtx, execCache) {
    const args = exec.arguments ?? {}
    const folder = () => rt.sessionFolder(exec.agent?.session ?? exec.agent)
    const refuse = (bot) => { throw closed(bot, 'files') }
    const name = exec.name
    const cache = execCache ?? createExecCache()
    const memo = cache.memo
    if (name === 'present') {
      const base = folder()
      for (const path of presentPathsOf(args)) {
        const bot = await ownerOfPath(path, { self, base, memo })
        if (bot) refuse(bot)
      }
      return
    }
    if (name in FILE_TOOLS) {
      const path = args[FILE_TOOLS[name]]
      if (typeof path !== 'string' || path === '') return
      const bot = await ownerOfPath(path, { self, base: folder(), memo })
      if (bot) refuse(bot)
      // A private Bot's file changes stay in its own folder unless the user allows them.
      if (isPrivate(self) && WRITE_TOOLS.includes(name)) {
        const own = await spellings(rt.botOf(self).workDir, memo)
        const base = folder()
        const expanded = expandHome(path)
        if (!isAbsolute(expanded) && (typeof base !== 'string' || !isAbsolute(base))) throw new Error('The file destination cannot be determined, so it was not changed.')
        const absolute = resolve(base ?? '.', expanded)
        const real = await rt.realBeyond(absolute)
        const walked = (hasDotDotSegment(expanded) || hasDotDotSegment(base)) ? walkRealPosixSync(expanded, base) : undefined
        const target = [...new Set([fold(absolute), fold(real), ...(walked ? [fold(walked)] : [])])]
        if (!target.every(key => own.some(root => within(key, root)))) {
          const effectiveReal = walked && walked !== real ? walked : real
          await approve(exec, { en: `Let ${rt.botOf(self).name} change ${absolute}? It is outside its own folder.`, zh: `允许 ${rt.botOf(self).name} 修改 ${absolute} 吗？它在自己的文件夹之外。` }, { cwd: base, path: absolute, resolvedPath: effectiveReal }, { allowFullAccess: true })
          const currentBase = folder()
          const current = resolve(currentBase ?? '.', expanded)
          const currentWalked = (hasDotDotSegment(expanded) || hasDotDotSegment(currentBase)) ? walkRealPosixSync(expanded, currentBase) : undefined
          if (current !== absolute || await rt.realBeyond(current) !== real || currentWalked !== walked || resolve(folder() ?? '.', expanded) !== absolute) {
            throw new Error('The file destination changed during approval, so it was not changed.')
          }
        }
      }
      return
    }
    if (name === 'apply_patch') {
      const paths = patchPathsOf(args)
      if (paths.length === 0) return
      const base = folder()
      for (const path of paths) {
        const bot = await ownerOfPath(path, { self, base, memo })
        if (bot) refuse(bot)
      }
      if (isPrivate(self)) {
        const own = await spellings(rt.botOf(self).workDir, memo)
        const outside = []
        for (const path of paths) {
          if (!isAbsolute(path) && (typeof base !== 'string' || !isAbsolute(base))) {
            throw new Error('The file destination cannot be determined, so it was not changed.')
          }
          const absolute = resolve(base ?? '.', path)
          const real = await rt.realBeyond(absolute)
          const walked = (hasDotDotSegment(path) || hasDotDotSegment(base)) ? walkRealPosixSync(path, base) : undefined
          const target = [...new Set([fold(absolute), fold(real), ...(walked ? [fold(walked)] : [])])]
          if (!target.every(key => own.some(root => within(key, root)))) {
            outside.push({ path, absolute, real, walked, effectiveReal: walked && walked !== real ? walked : real })
          }
        }
        if (outside.length > 0) {
          const list = outside.map(item => item.absolute).join(', ')
          const botName = rt.botOf(self).name
          await approve(exec, {
            en: `Let ${botName} change ${list}? It is outside its own folder.`,
            zh: `允许 ${botName} 修改 ${list} 吗？它在自己的文件夹之外。`,
          }, {
            cwd: base,
            path: outside[0].absolute,
            resolvedPath: outside[0].effectiveReal,
            ...(outside.length > 1 ? { paths: outside.map(item => item.absolute), resolvedPaths: outside.map(item => item.effectiveReal) } : {}),
          }, { allowFullAccess: true })
          for (const item of outside) {
            const currentBase = folder()
            const current = resolve(currentBase ?? '.', item.path)
            const currentWalked = (hasDotDotSegment(item.path) || hasDotDotSegment(currentBase)) ? walkRealPosixSync(item.path, currentBase) : undefined
            if (current !== item.absolute || await rt.realBeyond(current) !== item.real || currentWalked !== item.walked || resolve(folder() ?? '.', item.path) !== item.absolute) {
              throw new Error('The file destination changed during approval, so it was not changed.')
            }
          }
        }
      }
      return
    }
    if (SEARCH_TOOLS.includes(name)) {
      const where = typeof args.path === 'string' && args.path !== '' ? args.path : '.'
      const base = folder()
      let bot = await ownerOfPath(where, { self, search: true, base, memo })
      if (!bot) {
        const expandedWhere = expandHome(where)
        const searchBase = (hasDotDotSegment(expandedWhere) || hasDotDotSegment(base))
          ? (walkRealPosixSync(expandedWhere, base) ?? (base === undefined ? resolve(expandedWhere) : resolve(base, expandedWhere)))
          : (base === undefined ? expandedWhere : resolve(base, expandedWhere))
        for (const pathPattern of searchPathPatterns(name, args)) {
          const vars = cache.getVars()
          const patMeta = expandShellTokenVariantsWithMeta(pathPattern.replace(/\\/g, '/'), vars, searchBase)
          const expandedPat = patMeta.values[0] ?? pathPattern.replace(/\\/g, '/')
          if (patMeta.indeterminate) {
            bot = await ownerOfShellGlob(patMeta.indeterminateWildcard ?? '/**', { self, base: searchBase, search: true, memo })
          }
          if (!bot) {
            if (SHELL_GLOB_RE.test(expandedPat)) {
              bot = await ownerOfShellGlob(expandedPat, { self, base: searchBase, search: true, memo })
            } else {
              bot = await ownerOfPath(expandedPat, { self, search: true, base: searchBase, memo })
            }
          }
        }
      }
      if (bot) refuse(bot)
      return
    }
    if (SHELL_TOOLS.includes(name)) {
      const base = folder()
      const vars = cache.getVars()
      const dirArgs = [args.workdir, args.cwd].filter(value => typeof value === 'string' && value !== '')
      let effectiveBase = base
      for (const dirArg of dirArgs) {
        const expandedDir = expandShellToken(dirArg, vars, base)
        const dirBot = await ownerOfPath(expandedDir, { self, search: true, base, memo })
        if (dirBot) refuse(dirBot)
        effectiveBase = (hasDotDotSegment(expandedDir) || hasDotDotSegment(base))
          ? (walkRealPosixSync(expandedDir, base) ?? (base === undefined ? resolve(expandedDir) : resolve(base, expandedDir)))
          : (base === undefined ? resolve(expandedDir) : resolve(base, expandedDir))
      }
      const isTerminalSend = name === 'terminal_send' && termCtx !== undefined
      const text = isTerminalSend ? termCtx.checkText : shellExecutableText(name, args)
      const plainText = name === 'pwsh' ? plainPowerShellAsPosix(text) : null
      const openParentOf = (dir, closedRoots) => {
        let cur = dirname(resolve(dir))
        while (closedRoots.some(root => within(cur, root))) {
          const next = dirname(cur)
          if (next === cur) return undefined
          cur = next
        }
        return cur
      }
      const closedForParents = [
        ...dataRoots().map(dir => resolve(dir)),
        ...protectedBots().filter(b => b.id !== self && b.workDir).map(b => resolve(b.workDir)),
      ]
      const initialBases = isTerminalSend
        ? [...new Set([
          ...termCtx.cwds,
          ...(termCtx.cwdUncertain ? [
            ...(vars.home && !closedForParents.some(root => within(resolve(vars.home), root)) ? [vars.home] : []),
            ...closedForParents.map(dir => openParentOf(dir, closedForParents)),
          ] : []),
        ].filter(Boolean))]
        : (effectiveBase !== undefined ? [effectiveBase] : [])
      const initialLocalVars = isTerminalSend ? termCtx.localVars : undefined
      const flatOptions = { initialBases, initialLocalVars, isCode: isCodeExecTool(name) }
      const flats = [
        ...await cache.getExpandedShellTexts(text, effectiveBase, flatOptions),
        ...(plainText === null ? [] : await cache.getExpandedShellTexts(plainText, effectiveBase, flatOptions)),
      ]
      const ownerOptions = {
        base: effectiveBase,
        bases: initialBases,
        localVars: initialLocalVars,
        vars,
        isCode: isCodeExecTool(name),
        flats,
      }
      const bot = await ownerInText(text, self, memo, ownerOptions)
        || (plainText === null ? undefined : await ownerInText(plainText, self, memo, ownerOptions))
      if (bot) refuse(bot)
      if (isCodeExecTool(name)) {
        for (const candidate of cache.getCodeCandidates(text, true)) {
          for (const resolved of resolvePathVariants(candidate, effectiveBase)) {
            const targetBot = await ownerOfPath(resolved, { self, base: effectiveBase, memo })
            if (targetBot) refuse(targetBot)
          }
        }
        const otherPrivate = protectedBots().find(found => found.id !== self)
        if (otherPrivate !== undefined && typeof args.code === 'string' && hasDirectHostModuleAccess(args.code)) {
          throw new Error(`${otherPrivate.name} is a private Bot, and other Bots cannot import or invoke direct host filesystem or process modules in ${name}. Use tools.* instead.`)
        }
        if (isPrivate(self)) {
          const own = await spellings(rt.botOf(self).workDir, memo)
          const policyMode = args.sandbox_permissions ?? ctx.get?.('sandboxPolicy')?.resolve?.({ session: exec.agent?.session })?.mode
          const baseOutside = typeof base !== 'string' || !isAbsolute(base)
            || !(await spellings(base, memo)).every(key => own.some(root => within(key, root)))
          if (baseOutside || policyMode === 'danger-full-access') {
            const botName = rt.botOf(self).name
            const summary = typeof args.description === 'string' && args.description.trim() !== '' ? args.description.trim() : name
            await approve(exec, {
              en: `Let ${botName} run code (${summary}) outside its own folder fence?`,
              zh: `允许 ${botName} 在自己的文件夹围栏之外运行代码（${summary}）吗？`,
            }, { cwd: base, ...(policyMode === undefined ? {} : { sandboxMode: policyMode }) }, { allowFullAccess: true })
          }
        }
        return
      }
      for (const cand of cache.getShellCandidates(plainText ?? text, effectiveBase, {
        initialBases: initialBases.length > 0 ? initialBases : undefined,
        initialPrevBases: isTerminalSend ? termCtx.prevCwds : undefined,
        initialLocalVars,
      })) {
        if (cand.isGlob) {
          const targetBot = await ownerOfShellGlob(cand.raw, { self, base: cand.baseDir, search: cand.search, memo })
          if (targetBot) refuse(targetBot)
        } else {
          for (const resolved of resolvePathVariants(cand.raw, cand.baseDir)) {
            const targetBot = await ownerOfPath(resolved, { self, search: cand.search, base: cand.baseDir, memo })
            if (targetBot) refuse(targetBot)
          }
        }
      }
      return
    }
    if ((name === 'subagent' || name === 'subagent_fork') && typeof args.cwd === 'string') {
      const bot = await ownerOfPath(args.cwd, { self, search: true, base: folder(), memo })
      if (bot) refuse(bot)
      return
    }
    if (name === 'working_directory' && typeof args.cd === 'string') {
      const bot = await ownerOfPath(args.cd, { self, search: true, base: folder(), memo })
      if (bot) refuse(bot)
      return
    }
    if (SESSION_TOOLS.includes(name)) {
      const asked = strings([args.session_id, args.session_ids, args.parent_session_ids])
      for (const id of asked) {
        const bot = await ownerOfSession(id, self)
        if (bot) refuse(bot)
      }
      // DSH scopes Session search to the caller's cwd. A subagent can have another cwd,
      // so an unfiltered search is closed too; explicit safe ids still narrow it.
      if (name === 'session_search' && args.session_ids === undefined && args.parent_session_ids === undefined) {
        const closedBot = protectedBots().find(found => found.id !== self)
        if (closedBot) throw closed(closedBot, 'Sessions')
      }
    }
  }

  const matchesProtectedSet = (keys, protectedSet, { search = false } = {}) => (
    (protectedSet.files?.length > 0 && keys.some(key => protectedSet.files.some(file => (
      key === file || key.startsWith(`${file}.`) || key.startsWith(`${file}-`) || (search && within(file, key))
    ))))
    || (protectedSet.filePrefixes?.length > 0 && keys.some(key => protectedSet.filePrefixes.some(prefix => (
      key.startsWith(prefix) || (search && within(prefix, key))
    ))))
    || (protectedSet.dirs?.length > 0 && keys.some(key => protectedSet.dirs.some(dir => (
      within(key, dir) || (search && within(dir, key))
    ))))
  )

  const matchesProtectedGlobSegs = (dirKeys, globSegs, protectedSet, { search = false } = {}) => {
    if (matchesProtectedSet(dirKeys, protectedSet, { search: search && globSegs.length === 0 })) return true
    if (globSegs.length === 0) return false
    for (const file of protectedSet.files ?? []) {
      for (const dk of dirKeys) {
        if (!within(file, dk) || dk === file) continue
        const targetSegs = normalizeSlashes(file.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
        if (targetSegs.length > 0 && globPathCouldMatch(globSegs, targetSegs, { allowFileSuffix: true, matchAncestor: search })) return true
      }
    }
    for (const filePrefix of protectedSet.filePrefixes ?? []) {
      for (const dk of dirKeys) {
        if (!within(filePrefix, dk) || dk === filePrefix) continue
        const targetSegs = normalizeSlashes(filePrefix.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
        if (targetSegs.length > 0 && globPathCouldMatch(globSegs, targetSegs, { allowFilePrefix: true, matchAncestor: search })) return true
      }
    }
    for (const dir of protectedSet.dirs ?? []) {
      for (const dk of dirKeys) {
        if (!within(dir, dk) || dk === dir) continue
        const targetSegs = normalizeSlashes(dir.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
        if (targetSegs.length > 0 && globPathCouldMatch(globSegs, targetSegs, { prefixDir: true, matchAncestor: search })) return true
      }
    }
    return false
  }

  async function matchesProtectedGlob(raw, baseDir, protectedSet, memo, { search = false } = {}) {
    const normalized = raw.replace(/\\/g, '/')
    const metaAt = normalized.search(SHELL_GLOB_RE)
    if (metaAt === -1) return false
    const prefix = normalized.slice(0, metaAt)
    const hasTraversal = /(?:^|\/)\.\.(?:$|\/)/.test(normalized)
    if (hasTraversal && (prefix === '' || /[*?[{`$].*\.\./.test(normalized))) {
      const allSegs = fold(normalized).split('/').filter(Boolean)
      const lastDotDot = allSegs.lastIndexOf('..')
      const tailSegs = lastDotDot !== -1 ? allSegs.slice(lastDotDot + 1) : []
      if (tailSegs.length === 0) {
        const parentKeys = await spellings('..', memo, baseDir)
        if (matchesProtectedSet(parentKeys, protectedSet, { search })) return true
        if (protectedSet.containers?.length > 0 && parentKeys.some(key => protectedSet.containers.some(c => key === c))) return true
      } else {
        const wideGlob = ['**', ...tailSegs]
        for (const file of protectedSet.files ?? []) {
          const targetSegs = normalizeSlashes(file).split('/').filter(Boolean)
          if (targetSegs.length > 0 && globPathCouldMatch(wideGlob, targetSegs, { allowFileSuffix: true, matchAncestor: search })) return true
        }
        for (const filePrefix of protectedSet.filePrefixes ?? []) {
          const targetSegs = normalizeSlashes(filePrefix).split('/').filter(Boolean)
          if (targetSegs.length > 0 && globPathCouldMatch(wideGlob, targetSegs, { allowFilePrefix: true, matchAncestor: search })) return true
        }
        for (const dir of protectedSet.dirs ?? []) {
          const targetSegs = normalizeSlashes(dir).split('/').filter(Boolean)
          if (targetSegs.length === 0) continue
          if (search && globPathCouldMatch(wideGlob, targetSegs, { prefixDir: false, matchAncestor: true })) return true
          for (let k = 0; k < tailSegs.length; k += 1) {
            if (globPathCouldMatch(['**', ...tailSegs.slice(0, k + 1)], targetSegs, { prefixDir: false })) return true
          }
        }
      }
    }
    let dirPart = '.'
    let patternTail = normalized
    if (prefix.endsWith('/')) {
      dirPart = prefix
      patternTail = normalized.slice(prefix.length)
    } else {
      const lastSlash = prefix.lastIndexOf('/')
      if (lastSlash !== -1) {
        dirPart = prefix.slice(0, lastSlash + 1)
        patternTail = normalized.slice(lastSlash + 1)
      }
    }
    const dirKeys = await spellings(dirPart, memo, baseDir)
    if (matchesProtectedSet(dirKeys, protectedSet)) return true
    const rawGlobSegs = patternTail.split('/').filter(Boolean)
    const globSegs = fold(patternTail).split('/').filter(Boolean)
    if (globSegs.length === 0) return false

    if (matchesProtectedGlobSegs(dirKeys, globSegs, protectedSet, { search })) return true

    const startDirs = resolveGlobStartDirs(dirPart, baseDir)
    const walkRes = await walkGlobSymlinks(startDirs, rawGlobSegs, globSegs, async (entryPath, remSegs) => {
      const targetKeys = await spellings(entryPath, memo)
      if (matchesProtectedGlobSegs(targetKeys, remSegs, protectedSet, { search })) return true
      if (remSegs.length === 0 && protectedSet.containers?.length > 0
        && targetKeys.some(key => protectedSet.containers.some(c => key === c))) {
        return true
      }
      return false
    })
    if (walkRes.hit) return true
    if (walkRes.truncated) {
      for (const unexp of walkRes.unexpandedSymlinks) {
        const targetKeys = await spellings(unexp.realTarget, memo)
        if (matchesProtectedSet(targetKeys, protectedSet, { search: true })) return true
      }
      if (await hasTruncatedEscapingSymlink(walkRes, startDirs, dirPart, baseDir, memo)) return true
      const unambiguousTargets = unambiguousNamesOfProtectedSet(protectedSet)
      for (const item of walkRes.truncatedItems) {
        const itemKeys = await spellings(item.dir, memo)
        if (matchesProtectedSet(itemKeys, protectedSet, { search: true })) return true
        if (globSegsMatchUnambiguousNames(globSegs.slice(item.segIdx), unambiguousTargets)) return true
      }
    }
    return false
  }

  // Host-owned API credential/audit and telemetry consent files are always off-limits
  // to every Bot, even in teams with no private Bots.
  const apiProtectedSet = async (memo = new Map()) => {
    const rawFiles = PRIVACY_LISTS.apiProtectedFiles.map(rel => joinManifestPath(rt.home, rel))
    const rawFilePrefixes = PRIVACY_LISTS.apiProtectedPrefixes.map(rel => joinManifestPath(rt.home, rel))
    const rawDirs = PRIVACY_LISTS.apiProtectedDirs.map(rel => joinManifestPath(rt.home, rel))
    const [fileLists, prefixLists, dirLists] = await Promise.all([
      Promise.all(rawFiles.map(file => spellings(file, memo))),
      Promise.all(rawFilePrefixes.map(file => spellings(file, memo))),
      Promise.all(rawDirs.map(dir => spellings(dir, memo))),
    ])
    return {
      files: [...new Set(fileLists.flat())],
      filePrefixes: [...new Set(prefixLists.flat())],
      dirs: [...new Set(dirLists.flat())],
      containers: [],
    }
  }

  async function guardApiFiles(exec, memo = new Map(), termCtx, execCache) {
    const args = exec.arguments ?? {}
    const name = exec.name
    const folder = () => rt.sessionFolder(exec.agent?.session ?? exec.agent)
    const closedApi = () => new Error('Bots cannot read or modify DS Bot API token, audit, or telemetry consent files.')
    const cache = execCache ?? createExecCache()
    if (name in FILE_TOOLS) {
      const path = args[FILE_TOOLS[name]]
      if (typeof path !== 'string' || path === '') return
      const base = folder()
      const expanded = expandHome(path)
      const [keys, protectedSet] = await Promise.all([
        spellings(expanded, memo, base),
        apiProtectedSet(memo),
      ])
      if (matchesProtectedSet(keys, protectedSet)) throw closedApi()
      return
    }
    if (name === 'present') {
      const paths = presentPathsOf(args)
      if (paths.length === 0) return
      const base = folder()
      const protectedSet = await apiProtectedSet(memo)
      for (const path of paths) {
        const keys = await spellings(path, memo, base)
        if (matchesProtectedSet(keys, protectedSet)) throw closedApi()
      }
      return
    }
    if (name === 'apply_patch') {
      const paths = patchPathsOf(args)
      if (paths.length === 0) return
      const base = folder()
      const protectedSet = await apiProtectedSet(memo)
      for (const path of paths) {
        const keys = await spellings(path, memo, base)
        if (matchesProtectedSet(keys, protectedSet)) throw closedApi()
      }
      return
    }
    if (SEARCH_TOOLS.includes(name)) {
      const where = expandHome(typeof args.path === 'string' && args.path !== '' ? args.path : '.')
      const base = folder()
      const [keys, protectedSet] = await Promise.all([
        spellings(where, memo, base),
        apiProtectedSet(memo),
      ])
      if (matchesProtectedSet(keys, protectedSet, { search: true })) throw closedApi()
      const searchBase = (hasDotDotSegment(where) || hasDotDotSegment(base))
        ? (walkRealPosixSync(where, base) ?? (base === undefined ? resolve(where) : resolve(base, where)))
        : (base === undefined ? where : resolve(base, where))
      for (const pathPattern of searchPathPatterns(name, args)) {
        const vars = cache.getVars()
        const patMeta = expandShellTokenVariantsWithMeta(pathPattern.replace(/\\/g, '/'), vars, searchBase)
        const expandedPat = patMeta.values[0] ?? pathPattern.replace(/\\/g, '/')
        if (patMeta.indeterminate && await matchesProtectedGlob(patMeta.indeterminateWildcard ?? '/**', searchBase, protectedSet, memo, { search: true })) throw closedApi()
        if (SHELL_GLOB_RE.test(expandedPat)) {
          if (await matchesProtectedGlob(expandedPat, searchBase, protectedSet, memo, { search: true })) throw closedApi()
        } else {
          const patKeys = await spellings(expandedPat, memo, isAbsolute(expandedPat) ? undefined : searchBase)
          if (matchesProtectedSet(patKeys, protectedSet, { search: true })) throw closedApi()
        }
      }
      return
    }
    if (SHELL_TOOLS.includes(name)) {
      const base = folder()
      const vars = cache.getVars()
      const dirArgs = [args.workdir, args.cwd].filter(value => typeof value === 'string' && value !== '')
      const protectedSet = await apiProtectedSet(memo)
      let effectiveBase = base
      for (const dirArg of dirArgs) {
        const expandedDir = expandShellToken(dirArg, vars, base)
        const dirKeys = await spellings(expandedDir, memo, base)
        if (matchesProtectedSet(dirKeys, protectedSet)) throw closedApi()
        effectiveBase = (hasDotDotSegment(expandedDir) || hasDotDotSegment(base))
          ? (walkRealPosixSync(expandedDir, base) ?? (base === undefined ? resolve(expandedDir) : resolve(base, expandedDir)))
          : (base === undefined ? resolve(expandedDir) : resolve(base, expandedDir))
      }
      const isTerminalSend = name === 'terminal_send' && termCtx !== undefined
      const rawText = isTerminalSend ? termCtx.checkText : shellExecutableText(name, args)
      const plainText = name === 'pwsh' ? plainPowerShellAsPosix(rawText) : null
      const initialBases = isTerminalSend
        ? [...new Set([
          ...termCtx.cwds,
          ...(termCtx.cwdUncertain ? [vars.home, rt.home, dirname(resolve(rt.home))] : []),
        ].filter(Boolean))]
        : (effectiveBase !== undefined ? [effectiveBase] : [])
      const initialLocalVars = isTerminalSend ? termCtx.localVars : undefined
      const flatOptions = { initialBases, initialLocalVars, isCode: isCodeExecTool(name) }
      const flats = [
        ...await cache.getExpandedShellTexts(rawText, effectiveBase, flatOptions),
        ...(plainText === null ? [] : await cache.getExpandedShellTexts(plainText, effectiveBase, flatOptions)),
      ]
      const scriptTexts = isCodeExecTool(name)
        ? [{ text: rawText, powerShell: false, comments: 'js' }]
        : (name === 'pwsh' ? [{ text: rawText, powerShell: true, comments: 'pwsh' }] : cache.getInlineScripts(rawText))
      const mentionsApiFile = flats.some(flat => referencesApiFile(flat, { powerShell: name === 'pwsh' }))
        || scriptTexts.some(script => referencesApiFileInCode(script.text, { powerShell: script.powerShell, comments: script.comments }))
      if (!isCodeExecTool(name) && (mentionsApiFile || flats.some(flat => flat.includes('mcp.json') || flat.includes('coordination.sqlite')))) throw closedApi()
      for (const file of [...protectedSet.files, ...protectedSet.filePrefixes, ...protectedSet.dirs]) {
        const spelled = asShell(file)
        if (flats.some(flat => spelled.some(s => flat.includes(s)))) throw closedApi()
      }
      if (isCodeExecTool(name)) {
        for (const candidate of cache.getCodeCandidates(rawText, true)) {
          for (const resolved of resolvePathVariants(candidate, effectiveBase)) {
            const keys = await spellings(resolved, memo)
            if (matchesProtectedSet(keys, protectedSet)) throw closedApi()
          }
        }
        if (mentionsApiFile || flats.some(flat => flat.includes('mcp.json') || flat.includes('telemetry.json') || flat.includes('coordination.sqlite'))) {
          const homeKeys = await spellings(rt.home, memo)
          const baseKeys = effectiveBase === undefined ? [] : await spellings(effectiveBase, memo)
          if (effectiveBase === undefined || baseKeys.some(k => homeKeys.some(h => k === h))) throw closedApi()
        }
        return
      }
      if (flats.some(flat => flat.includes('telemetry.json'))) {
        const homeKeys = await spellings(rt.home, memo)
        const baseKeysList = initialBases.length === 0
          ? []
          : (await Promise.all(initialBases.map(b => spellings(b, memo)))).flat()
        if (initialBases.length === 0 || baseKeysList.some(k => homeKeys.some(h => overlap(k, h)))) throw closedApi()
      }
      for (const cand of cache.getShellCandidates(plainText ?? rawText, effectiveBase, {
        initialBases: initialBases.length > 0 ? initialBases : undefined,
        initialPrevBases: isTerminalSend ? termCtx.prevCwds : undefined,
        initialLocalVars,
      })) {
        if (cand.isGlob) {
          if (await matchesProtectedGlob(cand.raw, cand.baseDir, protectedSet, memo, { search: cand.search })) throw closedApi()
        } else {
          for (const resolved of resolvePathVariants(cand.raw, cand.baseDir)) {
            const keys = await spellings(resolved, memo)
            if (matchesProtectedSet(keys, protectedSet, { search: cand.search })) throw closedApi()
          }
        }
      }
    }
  }

  // Host-owned state, secret store, SQLite indexes, connector credential stores, and DSH
  // credential files are always off-limits to every Bot, even in teams with no private Bots.
  // Unrelated workspace files that happen to share generic basenames (e.g. `<project>/state.json`
  // or `secrets.json`) remain accessible unless the path resolves into `<home>` / `<dshHome>`.
  const hostProtectedSet = async (memo = new Map()) => {
    const dshRoots = [rt.dshHome, process.env.DS_BOT_USER_DSH_HOME?.trim()].filter(Boolean)
    const rawFiles = [
      rt.statePath,
      ...PRIVACY_LISTS.hostProtectedBotHomeFiles.map(rel => joinManifestPath(rt.home, rel)),
      ...dshRoots.flatMap(root => PRIVACY_LISTS.hostProtectedDshHomeFiles.map(rel => joinManifestPath(root, rel))),
    ].filter(Boolean)
    const rawDirs = [
      ...PRIVACY_LISTS.hostProtectedBotHomeDirs.map(rel => joinManifestPath(rt.home, rel)),
      ...dshRoots.flatMap(root => PRIVACY_LISTS.hostProtectedDshHomeDirs.map(rel => joinManifestPath(root, rel))),
    ]
    const rawContainers = [rt.home, ...dshRoots].filter(Boolean)
    const [fileLists, dirLists, containerLists] = await Promise.all([
      Promise.all([...new Set(rawFiles)].map(file => spellings(file, memo))),
      Promise.all([...new Set(rawDirs)].map(dir => spellings(dir, memo))),
      Promise.all([...new Set(rawContainers)].map(dir => spellings(dir, memo))),
    ])
    return {
      files: [...new Set(fileLists.flat())],
      filePrefixes: [],
      dirs: [...new Set(dirLists.flat())],
      containers: [...new Set(containerLists.flat())],
    }
  }

  async function guardHostDataFiles(exec, memo = new Map(), termCtx, execCache) {
    const args = exec.arguments ?? {}
    const name = exec.name
    const folder = () => rt.sessionFolder(exec.agent?.session ?? exec.agent)
    const closedHost = () => new Error('Bots cannot read or modify DS Bot host state, secret store, credential, or database files.')
    const cache = execCache ?? createExecCache()
    if (name in FILE_TOOLS) {
      const path = args[FILE_TOOLS[name]]
      if (typeof path !== 'string' || path === '') return
      const base = folder()
      const expanded = expandHome(path)
      const [keys, protectedSet] = await Promise.all([
        spellings(expanded, memo, base),
        hostProtectedSet(memo),
      ])
      if (matchesProtectedSet(keys, protectedSet)) throw closedHost()
      return
    }
    if (name === 'present') {
      const paths = presentPathsOf(args)
      if (paths.length === 0) return
      const base = folder()
      const protectedSet = await hostProtectedSet(memo)
      for (const path of paths) {
        const keys = await spellings(path, memo, base)
        if (matchesProtectedSet(keys, protectedSet)) throw closedHost()
      }
      return
    }
    if (name === 'apply_patch') {
      const paths = patchPathsOf(args)
      if (paths.length === 0) return
      const base = folder()
      const protectedSet = await hostProtectedSet(memo)
      for (const path of paths) {
        const keys = await spellings(path, memo, base)
        if (matchesProtectedSet(keys, protectedSet)) throw closedHost()
      }
      return
    }
    if (SEARCH_TOOLS.includes(name)) {
      const where = expandHome(typeof args.path === 'string' && args.path !== '' ? args.path : '.')
      const base = folder()
      const [keys, protectedSet] = await Promise.all([
        spellings(where, memo, base),
        hostProtectedSet(memo),
      ])
      if (matchesProtectedSet(keys, protectedSet, { search: true })) throw closedHost()
      const searchBase = (hasDotDotSegment(where) || hasDotDotSegment(base))
        ? (walkRealPosixSync(where, base) ?? (base === undefined ? resolve(where) : resolve(base, where)))
        : (base === undefined ? where : resolve(base, where))
      for (const pathPattern of searchPathPatterns(name, args)) {
        const vars = cache.getVars()
        const patMeta = expandShellTokenVariantsWithMeta(pathPattern.replace(/\\/g, '/'), vars, searchBase)
        const expandedPat = patMeta.values[0] ?? pathPattern.replace(/\\/g, '/')
        if (patMeta.indeterminate && await matchesProtectedGlob(patMeta.indeterminateWildcard ?? '/**', searchBase, protectedSet, memo, { search: true })) throw closedHost()
        if (SHELL_GLOB_RE.test(expandedPat)) {
          if (await matchesProtectedGlob(expandedPat, searchBase, protectedSet, memo, { search: true })) throw closedHost()
        } else {
          const patKeys = await spellings(expandedPat, memo, isAbsolute(expandedPat) ? undefined : searchBase)
          if (matchesProtectedSet(patKeys, protectedSet, { search: true })) throw closedHost()
        }
      }
      return
    }
    if (name === 'subagent' || name === 'subagent_fork' || name === 'working_directory') {
      const rawDir = name === 'working_directory' ? args.cd : args.cwd
      if (typeof rawDir !== 'string' || rawDir === '') return
      const base = folder()
      const expanded = expandHome(rawDir)
      const [keys, protectedSet] = await Promise.all([
        spellings(expanded, memo, base),
        hostProtectedSet(memo),
      ])
      if (matchesProtectedSet(keys, protectedSet)) throw closedHost()
      if (keys.some(key => protectedSet.containers.some(c => key === c))) {
        if (name === 'working_directory') {
          const target = base === undefined ? resolve(expanded) : resolve(base, expanded)
          throw new Error(`${target} holds DeepSeek Harness data, so Bots cannot work there`)
        }
        throw closedHost()
      }
      return
    }
    if (SHELL_TOOLS.includes(name)) {
      const base = folder()
      const vars = cache.getVars()
      const dirArgs = [args.workdir, args.cwd].filter(value => typeof value === 'string' && value !== '')
      const protectedSet = await hostProtectedSet(memo)
      const dshRoots = [rt.dshHome, process.env.DS_BOT_USER_DSH_HOME?.trim()].filter(Boolean)
      let effectiveBase = base
      for (const dirArg of dirArgs) {
        const expandedDir = expandShellToken(dirArg, vars, base)
        const dirKeys = await spellings(expandedDir, memo, base)
        if (matchesProtectedSet(dirKeys, protectedSet) || dirKeys.some(key => protectedSet.containers.some(c => key === c))) {
          throw closedHost()
        }
        effectiveBase = (hasDotDotSegment(expandedDir) || hasDotDotSegment(base))
          ? (walkRealPosixSync(expandedDir, base) ?? (base === undefined ? resolve(expandedDir) : resolve(base, expandedDir)))
          : (base === undefined ? resolve(expandedDir) : resolve(base, expandedDir))
      }
      const isTerminalSend = name === 'terminal_send' && termCtx !== undefined
      const rawText = isTerminalSend ? termCtx.checkText : shellExecutableText(name, args)
      const plainText = name === 'pwsh' ? plainPowerShellAsPosix(rawText) : null
      const containerRoots = [rt.home, ...dshRoots].filter(Boolean)
      const initialBases = isTerminalSend
        ? [...new Set([
          ...termCtx.cwds,
          ...(termCtx.cwdUncertain ? [
            vars.home,
            ...containerRoots,
            ...containerRoots.map(dir => dirname(resolve(dir))),
          ] : []),
        ].filter(Boolean))]
        : (effectiveBase !== undefined ? [effectiveBase] : [])
      const initialLocalVars = isTerminalSend ? termCtx.localVars : undefined
      const flatOptions = { initialBases, initialLocalVars, isCode: isCodeExecTool(name) }
      const flats = [
        ...await cache.getExpandedShellTexts(rawText, effectiveBase, flatOptions),
        ...(plainText === null ? [] : await cache.getExpandedShellTexts(plainText, effectiveBase, flatOptions)),
      ]
      const spelledFiles = protectedSet.files.flatMap(asShell)
      const spelledDirs = protectedSet.dirs.flatMap(asShell)
      for (const flat of flats) {
        if (spelledFiles.some(spelled => hasFilePrefixMatch(flat, spelled))) throw closedHost()
        if (spelledDirs.some(spelled => hasDirPathMatch(flat, spelled))) throw closedHost()
      }
      if (isCodeExecTool(name)) {
        for (const candidate of cache.getCodeCandidates(rawText, true)) {
          for (const resolved of resolvePathVariants(candidate, effectiveBase)) {
            const keys = await spellings(resolved, memo)
            if (matchesProtectedSet(keys, protectedSet)) throw closedHost()
          }
        }
        if (detectInlineInterpreterHostAccess(rawText, vars, { homeRoot: rt.home, dshRoots, tokens: cache.getCodeTokens(rawText) })) {
          throw closedHost()
        }
        // Only apply bare-filename substring fallback when cwd is the exact protected root
        // itself (never an ancestor like `$HOME`), and never for generic `.env` prose strings.
        const homeFileNames = PRIVACY_LISTS.hostRunCodeHomeFileNames
        const dshFileNames = PRIVACY_LISTS.hostRunCodeDshFileNames
        const mentionsHomeFile = flats.some(flat => homeFileNames.some(f => flat.includes(f)))
        const mentionsDshFile = flats.some(flat => dshFileNames.some(f => flat.includes(f)))
        if ((mentionsHomeFile || mentionsDshFile) && effectiveBase !== undefined) {
          const baseKeys = await spellings(effectiveBase, memo)
          if (mentionsHomeFile) {
            const homeKeys = await spellings(rt.home, memo)
            if (baseKeys.some(k => homeKeys.some(h => k === h))) throw closedHost()
          }
          if (mentionsDshFile && dshRoots.length > 0) {
            const dshKeys = (await Promise.all(dshRoots.map(r => spellings(r, memo)))).flat()
            if (baseKeys.some(k => dshKeys.some(d => k === d))) throw closedHost()
          }
        }
        return
      }
      for (const script of cache.getInlineScripts(rawText)) {
        if (detectInlineInterpreterHostAccess(script.text, vars, { homeRoot: rt.home, dshRoots })) {
          throw closedHost()
        }
      }
      for (const cand of cache.getShellCandidates(plainText ?? rawText, effectiveBase, {
        initialBases: initialBases.length > 0 ? initialBases : undefined,
        initialPrevBases: isTerminalSend ? termCtx.prevCwds : undefined,
        initialLocalVars,
      })) {
        if (cand.isGlob) {
          if (await matchesProtectedGlob(cand.raw, cand.baseDir, protectedSet, memo, { search: cand.search })) throw closedHost()
        } else {
          for (const resolved of resolvePathVariants(cand.raw, cand.baseDir)) {
            const keys = await spellings(resolved, memo)
            if (matchesProtectedSet(keys, protectedSet, { search: cand.search })) throw closedHost()
            if (keys.some(key => protectedSet.containers.some(c => key === c))) throw closedHost()
          }
        }
      }
    }
  }

  // Per-Bot temporary secret files (`<home>/secret-files/<botId>/`) and host-only secret
  // storage (`<home>/secret-refs/`, `<home>/secret-files/_op/`) are fenced for every Bot,
  // regardless of whether any Bot is marked `private: true`.
  function guardSecretFiles(exec, self, memo = new Map(), termCtx, execCache) {
    const name = exec.name
    if (!SECRET_GUARDED_TOOLS.has(name)) return
    const args = exec.arguments ?? {}
    if (name in FILE_TOOLS) {
      const path = args[FILE_TOOLS[name]]
      if (typeof path !== 'string' || path === '') return
    } else if (name === 'apply_patch') {
      if (typeof args.input !== 'string' || args.input === '') return
    } else if (name === 'present') {
      if (presentPathsOf(args).length === 0) return
    } else if (name === 'subagent' || name === 'subagent_fork') {
      if (typeof args.cwd !== 'string' || args.cwd === '') return
    } else if (name === 'working_directory') {
      if (typeof args.cd !== 'string' || args.cd === '') return
    }
    return guardSecretFilesAsync(exec, self, memo, termCtx, execCache)
  }

  async function guardSecretFilesAsync(exec, self, memo, termCtx, execCache) {
    const args = exec.arguments ?? {}
    const name = exec.name
    const folder = () => rt.sessionFolder(exec.agent?.session ?? exec.agent)
    const closedSecret = () => new Error('Bots cannot access secret reference files or another Bot\'s temporary secret files.')
    const cache = execCache ?? createExecCache()
    let ownDirPromise
    const getOwnDir = () => (ownDirPromise ??= (typeof self === 'string' && self !== ''
      ? spellings(join(rt.home, 'secret-files', self), memo)
      : Promise.resolve([])))
    const rootsOf = ({ refsRoot, filesRoot }) => ({
      refsRoot,
      filesRoot,
      inRefs: keys => keys.some(key => refsRoot.some(root => within(key, root))),
      overlapsRefs: keys => keys.some(key => refsRoot.some(root => overlap(key, root))),
      inFiles: keys => keys.some(key => filesRoot.some(root => within(key, root))),
      overlapsFiles: keys => keys.some(key => filesRoot.some(root => overlap(key, root))),
    })
    const allOwnSecretFiles = (keys, ownDir) => keys.every(key => ownDir.some(dir => within(key, dir) && key !== dir))
    const allInOwnSecretDir = (keys, ownDir) => keys.every(key => ownDir.some(dir => within(key, dir)))

    if (name in FILE_TOOLS) {
      const path = expandHome(args[FILE_TOOLS[name]])
      const base = folder()
      const [roots, keys] = await Promise.all([
        spelledSecretRoots(memo),
        spellings(path, memo, base),
      ])
      const { inRefs, inFiles } = rootsOf(roots)
      if (inRefs(keys)) throw closedSecret()
      if (inFiles(keys)) {
        if (WRITE_TOOLS.includes(name)) throw closedSecret()
        const ownDir = await getOwnDir()
        if (!allOwnSecretFiles(keys, ownDir)) throw closedSecret()
      }
      return
    }
    if (name === 'present') {
      const paths = presentPathsOf(args)
      if (paths.length === 0) return
      const base = folder()
      const roots = await spelledSecretRoots(memo)
      const { inRefs, inFiles } = rootsOf(roots)
      for (const path of paths) {
        const keys = await spellings(path, memo, base)
        if (inRefs(keys) || inFiles(keys)) throw closedSecret()
      }
      return
    }
    if (name === 'apply_patch') {
      const paths = patchPathsOf(args)
      if (paths.length === 0) return
      const base = folder()
      const roots = await spelledSecretRoots(memo)
      const { inRefs, inFiles } = rootsOf(roots)
      for (const path of paths) {
        const keys = await spellings(path, memo, base)
        if (inRefs(keys) || inFiles(keys)) throw closedSecret()
      }
      return
    }
    if (SEARCH_TOOLS.includes(name)) {
      const where = expandHome(typeof args.path === 'string' && args.path !== '' ? args.path : '.')
      const base = folder()
      const [roots, keys] = await Promise.all([
        spelledSecretRoots(memo),
        spellings(where, memo, base),
      ])
      const searchBase = (hasDotDotSegment(where) || hasDotDotSegment(base))
        ? (walkRealPosixSync(where, base) ?? (base === undefined ? resolve(where) : resolve(base, where)))
        : (base === undefined ? where : resolve(base, where))
      const { refsRoot, filesRoot, overlapsRefs, overlapsFiles } = rootsOf(roots)
      const checkKeys = async (targetKeys) => {
        if (overlapsRefs(targetKeys)) throw closedSecret()
        if (overlapsFiles(targetKeys)) {
          const ownDir = await getOwnDir()
          if (!allInOwnSecretDir(targetKeys, ownDir)) throw closedSecret()
        }
      }
      await checkKeys(keys)

      // `grep`'s `pattern` searches file contents, not file paths; only validate
      // path-like globs (`glob.pattern`, `grep.include`, or legacy `grep.glob`).
      for (const pathPattern of searchPathPatterns(name, args)) {
        const vars = cache.getVars()
        const normalizedPat = pathPattern.replace(/\\/g, '/')
        const patMeta = expandShellTokenVariantsWithMeta(normalizedPat, vars, searchBase)
        const expandedPat = patMeta.values[0] ?? normalizedPat
        if (patMeta.indeterminate) {
          const indetWildcard = patMeta.indeterminateWildcard ?? '/**'
          const refsSet = { files: [], filePrefixes: [], dirs: refsRoot, containers: [] }
          if (await matchesProtectedGlob(indetWildcard, searchBase, refsSet, memo, { search: true })) throw closedSecret()
          const filesSet = { files: [], filePrefixes: [], dirs: filesRoot, containers: [] }
          if (await matchesProtectedGlob(indetWildcard, searchBase, filesSet, memo, { search: true })) {
            const ownDir = await getOwnDir()
            const searchKeys = await spellings(searchBase, memo)
            if (!allInOwnSecretDir(searchKeys, ownDir)) throw closedSecret()
          }
        }
        const prefix = expandedPat.replace(/[*?[{`$].*$/, '')
        const hasTraversal = /(?:^|\/)\.\.(?:$|\/)/.test(normalizedPat)
        const isRooted = /^([a-z]:|\/|~)/i.test(normalizedPat)
        if (prefix !== '') {
          const patKeys = await spellings(prefix, memo, isAbsolute(prefix) ? undefined : searchBase)
          await checkKeys(patKeys)
        }
        // Catch wildcards placed before `..` (e.g. `*/../secret-refs/*`) where the
        // static prefix before the first wildcard is empty and cannot be resolved.
        if (hasTraversal && (prefix === '' || /[*?[{`$].*\.\./.test(normalizedPat))) {
          const foldedPat = fold(normalizedPat)
          if (/(?:^|[^a-z0-9_.-])secret-(?:refs|files)(?:$|[^a-z0-9_.-])/i.test(foldedPat) || isRooted) {
            throw closedSecret()
          }
          const parentKeys = await spellings('..', memo, searchBase)
          await checkKeys(parentKeys)
        }
        if (SHELL_GLOB_RE.test(expandedPat)) {
          const refsSet = { files: [], filePrefixes: [], dirs: refsRoot, containers: [] }
          if (await matchesProtectedGlob(expandedPat, searchBase, refsSet, memo, { search: true })) throw closedSecret()
          const filesSet = { files: [], filePrefixes: [], dirs: filesRoot, containers: [] }
          if (await matchesProtectedGlob(expandedPat, searchBase, filesSet, memo, { search: true })) {
            const ownDir = await getOwnDir()
            const searchKeys = await spellings(searchBase, memo)
            if (!allInOwnSecretDir(searchKeys, ownDir)) throw closedSecret()
          }
        }
      }
      return
    }
    if (name === 'subagent' || name === 'subagent_fork') {
      const base = folder()
      const expanded = expandHome(args.cwd)
      const [roots, keys] = await Promise.all([
        spelledSecretRoots(memo),
        spellings(expanded, memo, base),
      ])
      const { inRefs, inFiles } = rootsOf(roots)
      if (inRefs(keys) || inFiles(keys)) throw closedSecret()
      return
    }
    if (name === 'working_directory') {
      const base = folder()
      const expanded = expandHome(args.cd)
      const [roots, keys] = await Promise.all([
        spelledSecretRoots(memo),
        spellings(expanded, memo, base),
      ])
      const { inRefs, inFiles } = rootsOf(roots)
      if (inRefs(keys) || inFiles(keys)) throw closedSecret()
      return
    }
    if (SHELL_TOOLS.includes(name)) {
      const base = folder()
      const vars = cache.getVars()
      const dirArgs = [args.workdir, args.cwd]
        .filter(value => typeof value === 'string' && value !== '')
        .map(dirArg => expandShellToken(dirArg, vars, base))
      const isTerminalSend = name === 'terminal_send' && termCtx !== undefined
      const effectiveDir = dirArgs.at(-1) ?? (isTerminalSend ? termCtx.cwds[0] : base)
      const dirsToCheck = [...dirArgs, ...(effectiveDir !== undefined ? [effectiveDir] : [])]
      const [roots, ...dirKeyList] = await Promise.all([
        spelledSecretRoots(memo),
        ...dirsToCheck.map(dirArg => spellings(dirArg, memo, base)),
      ])
      const { refsRoot, filesRoot, inRefs, overlapsRefs, inFiles, overlapsFiles } = rootsOf(roots)
      for (let i = 0; i < dirArgs.length; i += 1) {
        if (inRefs(dirKeyList[i]) || inFiles(dirKeyList[i])) throw closedSecret()
      }
      const effectiveKeys = effectiveDir !== undefined ? dirKeyList.at(-1) : undefined
      let cwdOverlapsProtected = isTerminalSend && termCtx.cwdUncertain
      if (effectiveKeys !== undefined) {
        if (overlapsRefs(effectiveKeys)) {
          cwdOverlapsProtected = true
        } else if (overlapsFiles(effectiveKeys)) {
          const ownDir = await getOwnDir()
          if (!allInOwnSecretDir(effectiveKeys, ownDir)) cwdOverlapsProtected = true
        }
      }
      const rawText = isTerminalSend ? termCtx.checkText : shellExecutableText(name, args)
      const plainText = name === 'pwsh' ? plainPowerShellAsPosix(rawText) : null
      const effectiveBase = effectiveDir === undefined
        ? undefined
        : ((hasDotDotSegment(effectiveDir) || hasDotDotSegment(base))
          ? (walkRealPosixSync(effectiveDir, base) ?? (base === undefined ? resolve(effectiveDir) : resolve(base, effectiveDir)))
          : (base === undefined ? resolve(effectiveDir) : resolve(base, effectiveDir)))
      const initialBases = isTerminalSend ? termCtx.cwds : (effectiveBase !== undefined ? [effectiveBase] : [])
      const initialLocalVars = isTerminalSend ? termCtx.localVars : undefined
      const flatOptions = { initialBases, initialLocalVars, isCode: isCodeExecTool(name) }
      const flats = [
        ...await cache.getExpandedShellTexts(rawText, effectiveBase, flatOptions),
        ...(plainText === null ? [] : await cache.getExpandedShellTexts(plainText, effectiveBase, flatOptions)),
      ]
      const flat = flats[0] ?? fold(normalizeSlashes(rawText))
      for (const spelled of refsRoot.flatMap(asShell)) {
        for (const textForm of flats) {
          for (let at = textForm.indexOf(spelled); at !== -1; at = textForm.indexOf(spelled, at + 1)) {
            if (hasRootBoundary(textForm, at, spelled.length)) throw closedSecret()
          }
        }
      }
      if (/dsh_secret_file_/i.test(flat)
        && (/\bdirname\b/i.test(flat) || /(?:^|[/\\])\.\.(?:$|[/\\\s"'`;|&)])/.test(flat))) {
        throw closedSecret()
      }
      const isSafeSplitPathLeaf = (segment) => {
        // Allow only unambiguous filename-only `Split-Path -Leaf` / `-LeafBase` calls;
        // reject PowerShell line/block comments (`#`, `<# ... #>`), ignore redirection
        // targets, quoted literals, and `-Path` argument values so default `Split-Path`
        // (parent), `-Parent`, `-Resolve`, `-Qualifier`, etc. stay blocked.
        let sawLeaf = false
        let sawDoubleDash = false
        let expectPathValue = false
        for (const tok of segment) {
          if (tok.unquotedHash) return false
          if (tok.redir) continue
          if (expectPathValue) {
            expectPathValue = false
            continue
          }
          const lower = tok.value.toLowerCase()
          if (!tok.quoted && lower === 'split-path') continue
          if (!tok.quoted && lower === '--') {
            sawDoubleDash = true
            continue
          }
          if (!sawDoubleDash && !tok.quoted && (lower === '-leaf' || lower === '-leafbase')) {
            sawLeaf = true
            continue
          }
          if (!sawDoubleDash && !tok.quoted && lower.startsWith('-')) {
            if (lower === '-path' || lower === '-literalpath') {
              expectPathValue = true
              continue
            }
            if (lower.startsWith('-path:') || lower.startsWith('-literalpath:')) continue
            return false
          }
        }
        return sawLeaf && !expectPathValue
      }
      const ownPrefix = `/${fold(self)}/`
      const checkRestAfterFilesRoot = (rest) => {
        if (!rest.startsWith(ownPrefix)) throw closedSecret()
        const afterOwn = rest.slice(ownPrefix.length)
        const token = afterOwn.match(/^[^\s"'`;|&)><]*/)?.[0] ?? ''
        if (token === '' || token.includes('/') || token === '.' || token === '..' || token.includes('..') || /[$*?[{`~]/.test(token)) {
          throw closedSecret()
        }
      }
      for (const spelled of filesRoot.flatMap(asShell)) {
        for (const textForm of flats) {
          for (let at = textForm.indexOf(spelled); at !== -1; at = textForm.indexOf(spelled, at + 1)) {
            if (!hasRootBoundary(textForm, at, spelled.length)) continue
            checkRestAfterFilesRoot(textForm.slice(at + spelled.length))
          }
        }
      }
      if (isCodeExecTool(name)) {
        for (const candidate of cache.getCodeCandidates(rawText, true)) {
          for (const resolved of resolvePathVariants(candidate, effectiveBase)) {
            const keys = await spellings(resolved, memo)
            if (inRefs(keys)) throw closedSecret()
            if (inFiles(keys)) {
              const ownDir = await getOwnDir()
              if (!allOwnSecretFiles(keys, ownDir)) throw closedSecret()
            }
          }
        }
        return
      }
      const markerFiles = 'secret-files'
      const isPlainSearchPattern = (tok, idx, exempt) => {
        if (cwdOverlapsProtected || tok.redir || !exempt.has(idx)) return false
        let val = tok.value
        if (val.startsWith('--regexp=')) val = val.slice('--regexp='.length)
        else if (/^-pattern:/i.test(val)) val = val.slice('-pattern:'.length)
        else if (val.startsWith('-e') && val.length > 2 && !val.startsWith('--')) val = val.slice(2)
        return !/[/\\]|\.\.|[*?[]/.test(val)
      }
      const segments = cache.getShellSegments(rawText)
      if (/dsh_secret_file_/i.test(flat) && /\bsplit-path\b/i.test(flat)) {
        for (const segment of segments) {
          const hasSplitPath = segment.some(tok => !tok.redir && /\bsplit-path\b/i.test(tok.value))
          if (hasSplitPath && !isSafeSplitPathLeaf(segment)) {
            throw closedSecret()
          }
        }
      }
      for (const segment of segments) {
        const exempt = searchPatternTokenIndices(segment)
        for (let i = 0; i < segment.length; i += 1) {
          const tok = segment[i]
          if (isPlainSearchPattern(tok, i, exempt)) continue
          const tokFlat = fold(normalizeSlashes(tok.value))
          if (/(?:^|[^a-z0-9_.-])secret-refs(?:$|[^a-z0-9_.-])/i.test(tokFlat)) {
            throw closedSecret()
          }
          for (let at = tokFlat.indexOf(markerFiles); at !== -1; at = tokFlat.indexOf(markerFiles, at + markerFiles.length)) {
            const before = at === 0 ? '' : tokFlat[at - 1]
            if (/[a-z0-9_.-]/i.test(before)) continue
            const rest = tokFlat.slice(at + markerFiles.length)
            const first = rest[0] ?? ''
            if (first !== '' && /[a-z0-9_.-]/i.test(first)) continue
            checkRestAfterFilesRoot(rest)
          }
        }
      }
      // Share the same path + glob matcher (with `search` / `matchAncestor`) so
      // recursive globs and symlinked/relative traversals into secret dirs are blocked
      // even when no Private Bots exist.
      const secretProtectedSet = { files: [], filePrefixes: [], dirs: [...refsRoot, ...filesRoot], containers: [] }
      for (const cand of cache.getShellCandidates(plainText ?? rawText, effectiveBase, {
        initialBases: initialBases.length > 0 ? initialBases : undefined,
        initialPrevBases: isTerminalSend ? termCtx.prevCwds : undefined,
        initialLocalVars,
      })) {
        if (cand.isGlob) {
          if (await matchesProtectedGlob(cand.raw, cand.baseDir, secretProtectedSet, memo, { search: cand.search })) throw closedSecret()
        } else {
          for (const resolved of resolvePathVariants(cand.raw, cand.baseDir)) {
            const keys = await spellings(resolved, memo)
            if (keys.some(key => refsRoot.some(dir => within(key, dir) || (cand.search && within(dir, key))))) throw closedSecret()
            if (keys.some(key => filesRoot.some(dir => within(key, dir) || (cand.search && within(dir, key))))) {
              const ownDir = await getOwnDir()
              if (!allOwnSecretFiles(keys, ownDir)) throw closedSecret()
            }
          }
        }
      }
    }
  }

  async function guardPresentData(exec) {
    if (exec.name !== 'present' || typeof rt.inData !== 'function') return
    const paths = presentPathsOf(exec.arguments ?? {})
    if (paths.length === 0) return
    const base = exec.agent?.session?.header?.cwd
    for (const path of paths) {
      const full = base === undefined ? resolve(path) : resolve(base, path)
      const candidates = new Set([full])
      const realPath = await (rt.realBeyond ?? rt.real)?.(full)
      if (realPath) candidates.add(realPath)
      if (hasDotDotSegment(path) || hasDotDotSegment(base)) {
        const walked = walkRealPosixSync(path, base)
        if (walked) candidates.add(walked)
      }
      for (const candidate of candidates) {
        if (await rt.inData(candidate)) throw new Error('Files inside DeepSeek Harness data cannot be presented')
      }
    }
  }

  // Before the tools' own hooks, so that a closed call never reaches a card they show.
  ctx.on('tools/execute', async (exec, next) => {
    const self = await callerOf(exec)
    const runExecution = async () => {
      const execCache = createExecCache()
      const termCtx = exec.name === 'terminal_send'
        ? prepareTerminalSendContext(exec, self, execCache.getVars())
        : undefined
      let openInitialCwds
      if (exec.name === 'terminal_open') {
        const base = rt.sessionFolder(exec.agent?.session ?? exec.agent)
        const vars = execCache.getVars()
        const rawCwd = typeof exec.arguments?.cwd === 'string' && exec.arguments.cwd !== '' ? exec.arguments.cwd : undefined
        openInitialCwds = new Set()
        if (rawCwd !== undefined) {
          const expanded = expandShellToken(rawCwd, vars, base)
          for (const resolved of resolvePathVariants(expanded, base)) openInitialCwds.add(resolved)
        } else if (base !== undefined) {
          openInitialCwds.add(resolve(base))
        }
      }

      const hasGuardedScope = protectedBots().length > 0 || self !== undefined
      if (termCtx?.overflow && hasGuardedScope) {
        throw new Error(`Terminal input exceeds the maximum verifiable buffer length (${MAX_TERMINAL_BUFFER} characters). Split the command into smaller inputs.`)
      }

      if (protectedBots().length > 0) {
        await guardTeam(exec, self)
        await guardFiles(exec, self, termCtx, execCache)
      }
      if (self !== undefined) {
        await guardApiFiles(exec, execCache.memo, termCtx, execCache)
        await guardSecretFiles(exec, self, execCache.memo, termCtx, execCache)
        await guardPresentData(exec)
        await guardHostDataFiles(exec, execCache.memo, termCtx, execCache)
      }
      if (termCtx?.uncertainCwdBlocked && hasGuardedScope) {
        throw new Error('Terminal working directory is unknown or untracked, so relative or cwd-dependent commands cannot be verified. Open a new terminal or run an absolute `cd <path>` first.')
      }

      const result = await next()
      if (!result?.isError) {
        if (exec.name === 'terminal_open') {
          const opened = extractOpenedTerminal(result)
          if (opened !== null) {
            const key = terminalStateKey(exec, self, opened.sessionId)
            const cwds = openInitialCwds ?? new Set()
            setTerminalState(key, {
              cwds: new Set(cwds),
              prevCwds: new Set(cwds),
              localVars: new Map(),
              pendingInput: '',
              cwdUncertain: cwds.size === 0,
              pid: opened.pid,
            })
          }
        } else if (exec.name === 'terminal_send' && termCtx?.key !== undefined) {
          setTerminalState(termCtx.key, termCtx.nextState)
        } else if (exec.name === 'terminal_close') {
          const sid = terminalSessionIdOf(exec.arguments)
          if (sid !== undefined) terminalStates.delete(terminalStateKey(exec, self, sid))
        } else if (exec.name === 'terminal_signal' && exec.arguments?.signal === 'SIGINT') {
          const sid = terminalSessionIdOf(exec.arguments)
          if (sid !== undefined) {
            const entry = terminalStates.get(terminalStateKey(exec, self, sid))
            if (entry !== undefined) entry.pendingInput = ''
          }
        }
      }
      return result
    }

    if (exec.name === 'terminal_send' || exec.name === 'terminal_close' || exec.name === 'terminal_signal') {
      const sid = terminalSessionIdOf(exec.arguments)
      if (sid !== undefined) {
        return withTerminalLock(terminalStateKey(exec, self, sid), exec.signal, runExecution)
      }
    }
    return runExecution()
  })

  // A folder that a private Bot's folder would overlap, or that overlaps one.
  async function privateClash(path, { except, memo = new Map() } = {}) {
    const keys = await spellings(path, memo)
    for (const bot of protectedBots()) {
      if (bot.id === except || bot.workDir === undefined) continue
      const dirs = await spellings(bot.workDir, memo)
      if (keys.some(key => dirs.some(dir => overlap(key, dir)))) return bot
    }
    return undefined
  }

  const protectedFolders = except => protectedBots().filter(other => other.id !== except && other.workDir !== undefined)

  async function prepareFolderOverlap(currentPaths) {
    const paths = new Map()
    for (;;) {
      const pending = [...new Set(currentPaths())].filter(path => !paths.has(path))
      if (pending.length === 0) break
      await Promise.all(pending.map(async path => paths.set(path, await spellings(path))))
    }
    function keys(path) {
      const value = paths.get(path)
      if (value === undefined) throw new Error('A working folder changed during the privacy check. Try again.')
      return value
    }
    return (left, right) => keys(left).some(key => keys(right).some(other => overlap(key, other)))
  }

  async function prepareRoomFolderCheck(paths) {
    const clashes = await prepareFolderOverlap(() => [...paths, ...protectedFolders().map(bot => bot.workDir)])
    return () => {
      for (const path of paths) {
        const clash = protectedFolders().find(bot => clashes(path, bot.workDir))
        if (clash) throw new Error(`${path} is in or around the folder of ${clash.name}, a private Bot, so a group cannot work there`)
      }
    }
  }

  // Checks a change of `private` or of the folder of a Bot before it is written. A
  // private Bot's folder is no other Bot's, no group's and not the team workspace —
  // a member's own pick in a group counts as that member's folder — because DSH
  // cannot be told which files of a shared folder to hide.
  // `extraDirs` is the new list of extra folders, or undefined when it stays.
  async function checkChange(bot, { flag, moving, workDir, extraDirs, defer = false }) {
    const makesPrivate = () => flag ?? (bot.private === true)
    const workFolder = () => moving ? workDir : bot.workDir
    const askedFolders = () => makesPrivate() ? [workFolder()].filter(Boolean)
      : [...(moving && workDir !== undefined ? [workDir] : []), ...(extraDirs ?? [])]
    const otherFolders = () => [
      ['the team workspace', teamFolder()],
      ...Object.values(state.bots).filter(other => other.id !== bot.id).flatMap(other => [other.workDir, ...(other.extraDirs ?? [])].filter(Boolean).map(path => [`the folder of ${other.name}`, path])),
      ...Object.values(state.rooms).flatMap(room => [room.workDir, ...(room.extraDirs ?? [])].filter(Boolean).map(path => [`the folder of "${room.name}"`, path])),
      ...Object.values(state.rooms).flatMap(room => Object.entries(room.memberDirs ?? {})
        .filter(([member, dir]) => room.members.includes(member) && dir !== null)
        .map(([member, dir]) => [`the folder of ${rt.botOf(member)?.name ?? 'a member'} in "${room.name}"`, dir])),
    ]
    const clashes = await prepareFolderOverlap(() => {
      const asked = askedFolders()
      if (asked.length === 0) return []
      const all = [...asked, ...protectedFolders(bot.id).map(other => other.workDir)]
      if (makesPrivate()) all.push(...otherFolders().map(([, path]) => path))
      return all
    })
    function verify() {
      if (makesPrivate()) {
        if (rt.isMain(bot.id)) throw new Error(`${bot.name} is a Main Bot, so it cannot be private`)
        if (workFolder() === undefined) throw new Error(`${bot.name} needs a folder of its own to be private`)
        if ((extraDirs ?? bot.extraDirs ?? []).length > 0) throw new Error(`${bot.name} works in extra folders, and a private Bot works in its own folder only. Remove its extra folders first`)
        if (Object.values(state.rooms).some(room => room.members.includes(bot.id))) throw new Error(`${bot.name} is in a group chat, where every member reads what is said. Remove it from its groups first`)
      }
      for (const path of askedFolders()) {
        const clash = protectedFolders(bot.id).find(other => clashes(path, other.workDir))
        if (clash) throw new Error(`${path} is in or around the folder of ${clash.name}, a private Bot, so ${bot.name} cannot work there`)
      }
      if (!makesPrivate()) return
      const dir = workFolder()
      for (const [what, path] of otherFolders()) {
        if (clashes(dir, path)) throw new Error(`${dir} is in or around ${what}, so ${bot.name} cannot be private there. Give it a folder of its own`)
      }
    }
    if (defer) return verify
    verify()
  }

  const checkNoPrivate = (ids) => {
    const found = ids.map(id => rt.botOf(id)).find(bot => bot?.private === true)
    if (found) throw new Error(`${found.name} is a private Bot and cannot be in a group chat: what is said in a group is read by every member`)
  }

  // Deleting a private Bot keeps its places closed (see roster.js deleteBot); only the
  // user opens them again, one Bot at a time. The files stay where they are.
  async function releaseArchive(id) {
    const kept = state.privateArchives ?? []
    if (!kept.some(entry => entry.id === id)) throw new Error('Nothing kept closed for this Bot')
    state.privateArchives = kept.filter(entry => entry.id !== id)
    await rt.save()
  }

  // What the settings list shows. Session ids stay on the host.
  const archivesView = () => (state.privateArchives ?? []).map(({ id, name, workDir }) => ({ id, name, ...(workDir === undefined ? {} : { workDir }) }))

  const isPrivatePathBlocked = async (path, self, base) => (typeof path === 'string' && path !== ''
    ? (await ownerOfPath(expandHome(path), { self, base })) !== undefined
    : false)

  Object.assign(rt, {
    isPrivate, isPrivacyScopedWork, isPrivatePathBlocked, privateClash, prepareRoomFolderCheck, checkPrivacyChange: checkChange, checkBotSettingsAccess, checkNoPrivate, checkWorkVisibility, releaseArchive, archivesView,
    // The private Bot a real path belongs to, for callers outside the file tools that read
    // a file the user names: a photo must not come out of a folder that is closed.
    privateOwnerOf: (path, options) => ownerOfPath(path, options),
  })
}
