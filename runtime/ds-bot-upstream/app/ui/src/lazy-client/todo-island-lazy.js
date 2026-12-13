// Desktop-only lazy wrapper for todo-island.js: keeps `hasActiveTodos` eager while
// deferring TodoIslandPod until Classic Agent mode actually has active todos, isolating
// chunk failures inside a local compact boundary with working Retry reset.
import { createCompactLazy } from './compact-lazy.js'

export function normalizeTodoItems(todos) {
  if (!Array.isArray(todos)) return []
  const items = []
  for (const item of todos) {
    if (!item || typeof item !== 'object' || typeof item.content !== 'string') continue
    const status = item.status === 'completed' || item.status === 'in_progress' ? item.status : 'pending'
    items.push({ content: item.content, status })
  }
  return items
}

export function hasActiveTodos(todos) {
  const items = normalizeTodoItems(todos)
  return items.some(item => item.status !== 'completed')
}

export const TodoIslandPod = createCompactLazy({
  name: 'todo-island',
  load: () => import('../../../../ds-bot/src/client/todo-island.js'),
  chunkPattern: /\/todo-island(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.TodoIslandPod,
  shouldRender: props => hasActiveTodos(props?.todos),
})
