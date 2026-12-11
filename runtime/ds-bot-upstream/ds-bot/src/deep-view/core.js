// Full core entry point for Node host & Web/Desktop client (wires @dagrejs/dagre for Flow auto-layout).
import * as dagre from '@dagrejs/dagre'
import { setDagre } from './core/views.js'

setDagre(dagre)

export * from './core-lite.js'
