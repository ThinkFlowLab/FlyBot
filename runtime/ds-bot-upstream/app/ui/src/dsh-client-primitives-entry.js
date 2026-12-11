// Fallback entry for non-Vite environments (such as Node/esbuild test harnesses).
// In the desktop Vite build (`app/vite.config.js`), this specifier resolves directly to
// `@deepseek-ai/dsh-client-ui-primitives` inside the lazy `dsh-client-bridge` chunk.
export * from './primitives.js'
