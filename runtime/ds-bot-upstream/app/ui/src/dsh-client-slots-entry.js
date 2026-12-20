// Fallback entry for non-Vite environments (such as Node/esbuild test harnesses).
// In the desktop Vite build (`app/vite.config.js`), this specifier resolves to
// `@deepseek-ai/dsh-client-ui-slots/client` on DSH 0.3.0+ (loaded and materialized
// inside `createDshClientLoader`) or `@deepseek-ai/dsh-client-ui-slots` on DSH 0.2.2
// inside the lazy `dsh-client-bridge` chunk.
export * from '@deepseek-ai/dsh-client-ui-slots'
