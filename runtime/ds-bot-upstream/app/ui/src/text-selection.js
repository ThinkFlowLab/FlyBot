const SOURCE = '[data-text-interaction-source]'
const EDITOR = 'input, textarea, [contenteditable="true"]'

function elementOf(node) {
  if (node?.nodeType === 1) return node
  return node?.parentElement ?? (node?.parentNode?.nodeType === 1 ? node.parentNode : null)
}

function adjacentBranch(node, root, sibling) {
  for (let current = node; current && current !== root; current = current.parentNode) {
    if (current[sibling]) return current[sibling]
  }
  return null
}

function isSelectableText(node, range, root) {
  if (node.nodeType !== 3) return false
  const start = node === range.startContainer ? range.startOffset : 0
  const end = node === range.endContainer ? range.endOffset : node.data.length
  if (!/\S/.test(node.data.slice(start, end))) return false

  const textElement = elementOf(node)
  let userSelect
  for (let element = textElement; element; element = elementOf(element.parentNode)) {
    const style = element.ownerDocument?.defaultView?.getComputedStyle?.(element)
    if (element.hidden || style?.display === 'none') return false
    // Computed visibility at the text already includes inheritance and overrides.
    if (element === textElement && (style?.visibility === 'hidden' || style?.visibility === 'collapse')) return false
    // Auto follows the enclosing user-select rule. An explicit value closer to
    // the text can make it selectable inside a non-selectable parent.
    const value = style?.userSelect
    const effective = value && value !== 'auto' ? value : style?.webkitUserSelect
    if (!userSelect && effective && effective !== 'auto') userSelect = effective
    if (element === root) break
  }
  return userSelect !== 'none'
}

function selectedEdge(range, root, end) {
  const node = end ? range.endContainer : range.startContainer
  const offset = end ? range.endOffset : range.startOffset
  if (isSelectableText(node, range, root)) return node

  // An element offset is between children. A text boundary can likewise use the
  // next block's first position without including any of that block's text.
  const sibling = end ? 'previousSibling' : 'nextSibling'
  const child = end ? 'lastChild' : 'firstChild'
  const inside = node.nodeType === 1 ? node.childNodes[end ? offset - 1 : offset] : null
  let current = inside ?? adjacentBranch(node, root, sibling)
  while (current !== null) {
    if (current.nodeType === 3) {
      const side = range.comparePoint?.(current, end ? current.data.length : 0)
      if (side === (end ? -1 : 1)) return null
      if (isSelectableText(current, range, root)) return current
    }
    current = current[child] ?? adjacentBranch(current, root, sibling)
  }
  return null
}

function crossesEditor(range) {
  const common = range.commonAncestorContainer
  if (common?.nodeType !== 1 || typeof range.comparePoint !== 'function') return false
  return Array.from(common.querySelectorAll(EDITOR)).some(editor => {
    // Both outer boundaries must be selected, even for a void input with no
    // text. Landing just inside the editor's first or last position is a touch.
    const parent = editor.parentNode
    if (!parent) return false
    const index = Array.prototype.indexOf.call(parent.childNodes, editor)
    return range.comparePoint(parent, index) === 0 && range.comparePoint(parent, index + 1) === 0
  })
}

export function readContainerSelection(container, selection) {
  if (!container || !selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const rawText = selection.toString()
  const text = rawText.trim()
  if (text === '') return null
  const range = selection.getRangeAt(0)
  const anchor = elementOf(range.startContainer)
  const focus = elementOf(range.endContainer)
  if (!anchor || !focus || !container.contains(anchor) || !container.contains(focus)) return null
  if (range.collapsed || (anchor.closest(EDITOR) && focus.closest(EDITOR))) return null
  const start = elementOf(selectedEdge(range, container, false))
  const end = elementOf(selectedEdge(range, container, true))
  if (!start || !end || start.closest(EDITOR) || end.closest(EDITOR) || crossesEditor(range)) return null
  const rect = range.getBoundingClientRect()
  if (!rect || (rect.width === 0 && rect.height === 0)) return null

  const quotable = selection.rangeCount === 1 && Boolean(start.closest(SOURCE) && end.closest(SOURCE))
  return {
    text,
    rawText,
    quotable,
    rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
  }
}
