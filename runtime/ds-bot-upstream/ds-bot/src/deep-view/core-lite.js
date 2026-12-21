// Zero-external-dependency core entry point (usable by React Native / mobile without @dagrejs/dagre).
export * from './core/index.js'
export * from './reply.js'
export * from './tool-schema.js'
export {
  LANG_SOURCE_MAX_CHARS,
  compileDeepUiLang,
  createStreamParser,
  lowerDeepUiLang,
  mergePatch,
  mergeStatements,
  parseDeepUiLang,
  patchRewritesTitle,
  withTitleStatement,
} from './lang/index.js'
export { answerText, legacyAnswer } from './answer-text.js'
