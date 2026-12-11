// The show_view wire shape, upgraded for Deep View 0.4.0 (23 native components +
// DS Bot confirm/form/html compatibility, deepui-lang strings, and statement patches).

export const showViewParameters = {
  title: { type: 'string', description: 'Optional short heading shown above the view' },
  view: {
    oneOf: [
      { type: 'object', additionalProperties: true, description: 'One component { type, ...props } following the Deep View protocol.' },
      { type: 'string', description: 'The same card written as deepui-lang lines (title = "...", root = ..., one statement per line); with view_id, only changed statements.' },
    ],
    required: true,
    description: 'One component { type, ...props } or deepui-lang lines (root = Stack([...]), one statement per line). Layout/containers: stack, row (1-16 children; outermost may define let), tabs (2-8 labelled stack/row panels). Display: text, callout, badge (neutral|good|warn|bad|accent; valid in table cells), metric ({ label, value, unit?, tone?, caption?, delta?, deltaLabel?, deltaTone?, trend?, target? }), progress ({ label?, percent|value+max|segments, valueLabel?, tone?, variant?: bar|ring }), table ({ columns: [{ key, label, format?, currency? }], rows, caption?, sortable?, highlightRows?, freezeFirstColumn? }), chart ({ kind?: bar|hbar|line|area|donut|scatter|sparkline|histogram|waterfall, categories, series, unit?, caption?, stacked?, target?, annotations? } or scatter { id, data, xKey, yKey, colorKey?, select? }), steps ({ items: [{ label, status?: done|active|pending|blocked, detail?, time? }], collapsible? }), sources ({ items: [{ label, url }], numbered? }), image ({ src, alt, caption? }), html ({ html, summary, height? }). Inputs: flow ({ id, nodes, edges?, direction?, groups?, caption? }), math ({ id, mathPoints, curves?, domain?, range?, panZoom?, vectors?, intervals?, caption? }), map ({ id, locations, center?, zoom?, routes?, caption? }), slider, number, choice ({ id, label, options, value?, multi?, allowCustom? }), toggle, input ({ id, label, placeholder?, value?, multiline?, readOnly?, maxLength? }). Formulas ({ "=": "expr" } or inline DSL expressions) support + - * / % ** ^, comparisons, && || !, ? :, PI, E, and min max abs floor ceil sqrt pow round clamp fixed format percent count sum mean avg join contains length sin cos tan exp ln log log2. Answers (end your turn): options ({ id, options, multi?, allowCustom? }), confirm ({ id, confirmLabel?, cancelLabel? }), form ({ id, fields, submitLabel?, cancelLabel? }), submit ({ id, label? }).',
  },
  await_reply: { type: 'boolean', description: 'Wait for the user to submit the view. A view with options, confirm, form or submit always waits; a view without them cannot.' },
  view_id: { type: 'string', description: 'Optional existing viewId to update in place within this chat when patching a deepui-lang view (in-memory for the current host process and conversation part); omit to create a new card.' },
  base_revision: { type: 'integer', description: 'Latest positive revision being replaced; required when view_id is set.' },
}

export function showViewDescription({ where = 'the chat', placement = 'Text you write before and after the call shows around it.' } = {}) {
  return `Draw an interactive or visual view in ${where} as part of your reply: charts (9 kinds including bar/line/area/donut/scatter/sparkline/histogram/waterfall), node flows, interactive math planes, maps, metrics, tables, steps, calculators with live formulas, or choices, confirmations and forms. ${placement} Accepts either a JSON component object or concise deepui-lang lines (and statement patches via view_id + base_revision). For inline display-only visuals directly inside your Markdown prose without a tool call, you can also emit a \`\`\`deepui (deepui-lang) or \`\`\`deepui-html (sandboxed HTML fragment) fence. Use a view when it answers better than text; never invent data or collect secrets/keys/passwords. A view with options, confirm, form or submit ends your turn, and the answer arrives as the user's next message. Keep the view under 8 KB.`
}
