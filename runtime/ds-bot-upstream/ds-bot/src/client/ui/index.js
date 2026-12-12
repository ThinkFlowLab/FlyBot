// Single canonical entry point for DS Bot's unified UI carriers and primitives.
//
// Product-level carriers:
// - DynamicIsland (`island.js`): the ONE top floating morphing surface for all top notices, pods & dropdown panels
// - DeepView / DeepViewRow / BlueprintSlot (`deep-view.js`): the ONE card skeleton & row primitive (`../deep-view-blueprint.js` wires show_view blueprints)
// - DeepViewOptions / DeepViewFields / DeepViewCode / DeepViewDiff / DeepViewActions / DeepViewFileRows (`deep-view-blocks.js`): declarative card blocks
// - Slider (`slider.js`): the ONE continuous + discrete-stop slider
// - Dialog (`dialog.js`): the ONE centered modal dialog (with automatic frameless top drag band & Escape stack)
// - PopoverMenu / useAnchoredMenu / useInlineMenu / Collapse / HoverTip / useScrollFade (`popover.js`): the ONE anchored popover, hover-intent & menu layer
// - Controls (`controls.js`): Switch, SwitchRow, SettingSection, SettingCard, SettingRow, Choice, SelectMenu, Segmented, InlineText, StatusAlert, EmptyState, SearchInput, MiddleEllipsis, useStableBusyWidth
// - Motion (`../motion.js`): SPRING_*, spring, liveSprings, useGlide, useMorph, useFlip, useLinger, stepMenuFocus
import { DEEP_VIEW_CSS } from './deep-view.js'
import { DEEP_VIEW_BLOCKS_CSS } from './deep-view-blocks.js'
import { CONTROLS_CSS } from './controls.js'
import { DIALOG_CSS } from './dialog.js'
import { ISLAND_CSS } from './island.js'
import { LAYER_CSS } from './layers.js'
import { SLIDER_CSS } from './slider.js'

export { DynamicIsland, IslandNotice, IslandPager, IslandPanel, IslandPod, useIslandExit, ISLAND_CSS } from './island.js'
export { BlueprintSlot, DeepView, DeepViewRow, getBlueprintRenderer, setBlueprintRenderer, DEEP_VIEW_CSS } from './deep-view.js'
export {
  DeepViewActions,
  DeepViewCode,
  DeepViewDiff,
  DeepViewFields,
  DeepViewFileRows,
  DeepViewOptions,
  MaskedInput,
  clipLongText,
  keyLetter,
  useCardAction,
  useOptionKeyCount,
  useOptionKeys,
  DEEP_VIEW_BLOCKS_CSS,
} from './deep-view-blocks.js'
export { Slider, SLIDER_CSS } from './slider.js'
export { Dialog, DIALOG_CSS, DIALOG_VARIANTS } from './dialog.js'
export { LAYER, LAYER_CSS } from './layers.js'
export {
  Collapse,
  HOVER_TIMING,
  HoverTip,
  MENU_EXIT_MS,
  PopoverMenu,
  TIP_EXIT_MS,
  createHoverGroup,
  measureScrollFade,
  measureTipPlace,
  useAnchoredMenu,
  useHoverIntent,
  useInlineMenu,
  useScrollFade,
} from './popover.js'
export {
  Choice,
  EmptyState,
  InlineText,
  MiddleEllipsis,
  SearchInput,
  Segmented,
  SelectMenu,
  SettingCard,
  SettingRow,
  SettingSection,
  StatusAlert,
  Switch,
  SwitchRow,
  CONTROLS_CSS,
  splitMiddleEllipsis,
  useStableBusyWidth,
} from './controls.js'
export {
  QUICK_EDGES,
  SPRING_GLIDE,
  SPRING_LEAD,
  SPRING_LIST,
  SPRING_POP,
  SPRING_SHAPE,
  SPRING_SLIDE,
  SPRING_STRETCH,
  SPRING_TAP,
  SPRING_TRAIL,
  effectsTier,
  fitSegmented,
  liveSprings,
  noHover,
  reducedEffects,
  reducedMotion,
  spring,
  springEasing,
  stepMenuFocus,
  useFlip,
  useGlide,
  useLinger,
  useMorph,
  useViewport,
  viewBottom,
} from '../motion.js'

export const UI_CSS = LAYER_CSS + ISLAND_CSS + DEEP_VIEW_CSS + DEEP_VIEW_BLOCKS_CSS + SLIDER_CSS + DIALOG_CSS + CONTROLS_CSS
