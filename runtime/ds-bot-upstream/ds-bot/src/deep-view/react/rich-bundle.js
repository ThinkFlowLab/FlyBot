// On-demand rich component bundle for the DSH plugin client (`assets/deep-view-rich.js`).
// Loaded lazily over `/api/bot/deep-view-rich.js` so `client.js` stays lean on cold start
// while Flow (`@xyflow/react`), Math (`mafs`), and Map (`maplibre-gl`) stay available.
export { MathView } from './math.jsx'
export { FlowView } from './flow.jsx'
export { MapView } from './map.jsx'
