// Node-only host bundle entry point for ds-bot/scripts/build-link.mjs.
// Keep `index.ts` free of Node built-ins so React Native and browsers import it cleanly.
export * from './index.ts'
export * from './direct-host.ts'
