import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { readContainerSelection } from '../../app/ui/src/text-selection.js'
import { mountSelectionRange, selectionEdges, selectionForEdge, selectionStyles } from '../../app/test/text-selection-fixtures.mjs'

const manifest = process.env.DSH_HARNESS
  ? join(process.env.DSH_HARNESS, 'package.json')
  : new URL('../dev/harness/package.json', import.meta.url)
const { JSDOM } = createRequire(manifest)('jsdom')

for (const edge of selectionEdges) {
  test(`desktop range ${edge.name}`, () => {
    const rules = selectionStyles.map(([selector, property, value]) => `${selector} { ${property}: ${value} }`).join('\n')
    const { window } = new JSDOM(`<style>${rules}</style>`)
    try {
      const { container, range, start, end } = mountSelectionRange(window.document, edge)
      if (edge.visibility) {
        const child = container.querySelector('[data-visibility-probe]')
        assert.equal(window.getComputedStyle(child).visibility, edge.visibility)
      }
      const selection = window.getSelection()
      selection.addRange(range)
      const result = readContainerSelection(container, selectionForEdge(edge, range, selection))
      if (edge.hidden) assert.equal(result, null)
      else {
        assert.ok(result)
        assert.equal(result.quotable, !edge.copyOnly)
        assert.equal(result.rawText, range.toString())
      }
      assert.equal(selection.getRangeAt(0), range)
      assert.equal(range.startContainer, start)
      assert.equal(range.startOffset, edge.startOffset ?? 0)
      assert.equal(range.endContainer, end)
      assert.equal(range.endOffset, edge.endOffset)
    } finally {
      window.close()
    }
  })
}
