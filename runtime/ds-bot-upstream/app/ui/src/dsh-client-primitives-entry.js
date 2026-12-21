// Fallback entry for non-Vite environments (such as Node/esbuild test harnesses).
// In the desktop Vite build (`app/vite.config.js`), this specifier resolves to
// `@deepseek-ai/dsh-client-ui-primitives/client` on DSH 0.3.0+ (loaded and materialized
// inside `createDshClientLoader`, falling back to `OwnPrimitives` if unavailable or empty)
// or `@deepseek-ai/dsh-client-ui-primitives` on DSH 0.2.2 inside the lazy `dsh-client-bridge` chunk.
export * from './primitives.js'
