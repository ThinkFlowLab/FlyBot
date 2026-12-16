import { createElement as h, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { BotAvatar, RoomAvatar } from './mark.js'
import { LayersIcon, SearchIcon, SwitchIcon } from './icons.js'
import { IconSettingsOutlineMedium } from './dsh-primitives.js'
import { modelLine, modelName } from './bot-models-page.js'
import { isLocalRoute } from './agent-routes.js'
import { isImeComposing } from './enter-key.js'
import { ESCAPE_PRIORITY, topEscapePriority } from './overlay-hooks.js'
import { shortcutsForHost } from './shortcuts-model.js'
import { layoutOf } from './themes.js'
import { Dialog } from './ui/dialog.js'
import { t } from './i18n.js'

// Every Settings page and real setting control, with English and Chinese keywords and
// exact `settingId` anchors so picking a hit jumps straight to the control and highlights it.
export const SEARCH_ENTRIES = [
  // Overview & Account
  { id: 'overview', label: 'Overview', group: 'Overview', page: 'overview', icon: 'overview', isPage: true, keywords: 'home status summary 概览 首页 状态 总览' },
  { id: 'account', label: 'Account', group: 'Account', page: 'account', icon: 'account', isPage: true, keywords: 'account profile login sign in sign out sync billing balance top up api keys deepseek 账户 账号 登录 退出 个人资料 余额 账单 充值' },
  { id: 'cloud-sign-in', label: 'Sign in', group: 'Account', page: 'account', icon: 'account', settingId: 'cloud-sign-in', keywords: 'login sign in sign out account sync cloud profile 登录 退出登录 账号同步 个人账号' },

  // General
  { id: 'general', label: 'General', group: 'General', page: 'general', icon: 'general', isPage: true, keywords: 'basics language workspace 通用 基础 语言 工作区' },
  { id: 'default-model', label: 'Default model', group: 'General', section: 'New Bots', page: 'general', icon: 'general', settingId: 'default-model', keywords: 'new bots model default 默认模型 新建 机器人 模型' },
  { id: 'default-agent-preset', label: 'Agent preset', group: 'General', section: 'New Bots', page: 'general', icon: 'general', settingId: 'default-agent-preset', keywords: 'new bots team default preset agent 新建 默认预设 预设 角色' },
  { id: 'permission', label: 'Default permissions', group: 'General', section: 'New Bots', page: 'general', icon: 'general', settingId: 'permission', requiresDshItem: 'permission', keywords: 'permission permissions default preset sandbox approval full access workspace read only 权限 默认权限 预设 沙箱 审批 只读 完全访问' },
  { id: 'language', label: 'Language', group: 'General', section: 'Basics', page: 'general', icon: 'general', settingId: 'language', requiresDshItem: 'language', keywords: 'language locale english chinese japanese korean french german spanish ui 语言 界面语言 中文 英文 简体 繁体 日语 韩语 切换语言' },
  { id: 'enter-send', label: 'Enter sends message', group: 'General', section: 'Basics', page: 'general', icon: 'general', settingId: 'enter-send', keywords: 'input keyboard enter send newline 回车 发送 换行 输入' },
  { id: 'enter-while-running', label: 'Enter while running', group: 'General', section: 'Basics', page: 'general', icon: 'general', settingId: 'enter-while-running', keywords: 'enter running busy queue steer interrupt send 运行中 回车 排队 插话 引导 发送' },
  { id: 'approval-model', label: 'Approval model', group: 'General', section: 'Approvals', page: 'general', icon: 'general', settingId: 'approval-model', keywords: 'approval model auto approve review safety risk 审批模型 审批 模型 自动审批 审查' },
  { id: 'locations', label: 'Locations', group: 'General', page: 'general', icon: 'general', settingId: 'locations', keywords: 'team workspace data location folder path directory 目录 位置 文件夹 总工作区 数据位置 路径' },
  { id: 'team-workspace', label: 'Team workspace', group: 'General', section: 'Locations', page: 'general', icon: 'general', settingId: 'team-workspace', keywords: 'workspace folder directory default path working dir 总工作区 工作目录 默认文件夹 文件夹 路径' },
  { id: 'data-location', label: 'Data location', group: 'General', section: 'Locations', page: 'general', icon: 'general', settingId: 'data-location', keywords: 'data folder move storage directory path 数据位置 数据目录 存储路径 迁移' },
  { id: 'network', label: 'Proxy', group: 'General', section: 'Network', page: 'general', icon: 'general', settingId: 'network-proxy', requiresDesktopProxy: true, keywords: 'network proxy http https socks socks5 pac system direct custom clash tun vpn 代理 网络代理 网络 系统代理 直连 自定义 科学上网' },
  { id: 'network-proxy-address', label: 'Proxy address', group: 'General', section: 'Network', page: 'general', icon: 'general', settingId: 'network-proxy', requiresDesktopProxy: true, keywords: 'proxy url host port http socks5 clash 代理地址 代理端口 地址' },
  { id: 'network-proxy-bypass', label: 'Bypass', group: 'General', section: 'Network', page: 'general', icon: 'general', settingId: 'network-proxy', requiresDesktopProxy: true, keywords: 'proxy bypass no proxy localhost direct exclude 绕过代理 代理排除 直连名单' },
  { id: 'mode', label: 'Classic Agent mode', group: 'General', section: 'Mode', page: 'general', icon: 'general', settingId: 'surface-mode', requiresSurface: true, keywords: 'bot mode agent mode surface classic switch 经典模式 经典 Agent 模式 切换模式' },
  { id: 'memory', label: 'Bring up related memory', group: 'General', section: 'Memory', page: 'general', icon: 'general', settingId: 'memory-recall', expandAdvanced: true, keywords: 'memory bring up related memory group bot team memory size recall limits auto 记忆 自动召回 召回 相关记忆 上限' },
  { id: 'memory-review', label: 'Automatic memory review', group: 'General', section: 'Advanced', page: 'general', icon: 'general', settingId: 'memory-review', expandAdvanced: true, requiresMemoryReview: true, keywords: 'model memory review provider automatic 自动记忆审查 自动审查 记忆 审查 模型' },
  { id: 'memory-review-model', label: 'Automatic memory review model', group: 'General', section: 'Advanced', page: 'general', icon: 'general', settingId: 'memory-review-model', expandAdvanced: true, requiresMemoryReview: true, keywords: 'memory review model provider 自动记忆审查模型 记忆审查模型 模型' },
  { id: 'learning', label: 'Automatic skill & AGENTS.md suggestions', group: 'General', section: 'Advanced', page: 'general', icon: 'general', settingId: 'learning', expandAdvanced: true, requiresLearning: true, keywords: 'learning skill agents md suggestions 自动学习 技能 规则 建议' },
  { id: 'memory-limit-group', label: 'Group memory size', group: 'General', section: 'Advanced', page: 'general', icon: 'general', settingId: 'memory-limit-group', expandAdvanced: true, keywords: 'group memory size limit characters 群记忆上限 群聊记忆 记忆大小 容量' },
  { id: 'memory-limit-bot', label: 'Bot memory size', group: 'General', section: 'Advanced', page: 'general', icon: 'general', settingId: 'memory-limit-bot', expandAdvanced: true, keywords: 'bot memory size limit characters Bot 记忆上限 记忆大小 容量' },
  { id: 'memory-limit-team', label: 'Team memory size', group: 'General', section: 'Advanced', page: 'general', icon: 'general', settingId: 'memory-limit-team', expandAdvanced: true, keywords: 'team memory size limit characters 团队记忆上限 团队记忆 记忆大小 容量' },
  { id: 'background', label: 'Background commands after (seconds)', group: 'General', section: 'Advanced', page: 'general', icon: 'general', settingId: 'background-after', expandAdvanced: true, keywords: 'background work commands after seconds timeout 后台任务 后台命令 后台 运行 超时 秒' },
  { id: 'notifications', label: 'Notifications', group: 'General', section: 'Advanced', page: 'general', icon: 'general', settingId: 'notifications', expandAdvanced: true, requiresDshItem: 'notifications', keywords: 'notify alert desktop badge mute sound system notifications 通知 提醒 桌面通知 角标 静音 提示音' },

  // Shortcuts
  { id: 'shortcuts', label: 'Keyboard shortcuts', group: 'General', page: 'shortcuts', icon: 'shortcuts', isPage: true, keywords: 'shortcut hotkey keybind keyboard browser inbox switch bot mode 快捷键 热键 按键 绑定 键盘' },

  // Appearance
  { id: 'appearance', label: 'Appearance', group: 'Appearance', page: 'appearance', icon: 'appearance', isPage: true, keywords: 'theme accent color dark light font size background material mica vibrancy corners density stylesheet css 外观 主题 强调色 颜色 深色 浅色 字体 字号 背景 材质 圆角 密度 样式表' },
  { id: 'color-mode', label: 'Color mode', group: 'Appearance', section: 'Theme', page: 'appearance', icon: 'appearance', settingId: 'color-mode', requiresOwnWindowOrDshItem: 'appearance', keywords: 'dark light system mode night theme appearance 深色 浅色 暗黑 亮色 黑色 白色 黑夜 白天 深色模式 浅色模式 暗黑模式 亮色模式 夜间模式 黑色主题 跟随系统 颜色模式 明暗' },
  { id: 'theme-picker', label: 'Theme', group: 'Appearance', section: 'Theme', page: 'appearance', icon: 'appearance', settingId: 'theme-picker', keywords: 'theme preset fei deepseek vscode import export custom skin 主题 皮肤 预设 导入主题 导出主题 自定义主题 VS Code' },
  { id: 'accent', label: 'Accent', group: 'Appearance', section: 'Theme', page: 'appearance', icon: 'appearance', settingId: 'accent', keywords: 'accent color highlight primary tint swatch 强调色 主题色 高亮色 配色' },
  { id: 'colors-bg', label: 'Background color', group: 'Appearance', section: 'Colors', page: 'appearance', icon: 'appearance', settingId: 'color-bg', keywords: 'background color canvas theme colors 背景颜色 背景色 底色 配色' },
  { id: 'colors-text', label: 'Text color', group: 'Appearance', section: 'Colors', page: 'appearance', icon: 'appearance', settingId: 'color-text', keywords: 'text color foreground font color 文字颜色 字体颜色 前景色' },
  { id: 'colors-sidebar', label: 'Sidebar', group: 'Appearance', section: 'Colors', page: 'appearance', icon: 'appearance', settingId: 'color-sidebar', expandColorsMore: true, keywords: 'sidebar color theme more colors 侧栏颜色 侧边栏颜色 颜色' },
  { id: 'colors-bubble', label: 'Bubble', group: 'Appearance', section: 'Colors', page: 'appearance', icon: 'appearance', settingId: 'color-bubble', expandColorsMore: true, keywords: 'bubble color bot message more colors 气泡颜色 消息气泡 颜色' },
  { id: 'colors-card', label: 'Card', group: 'Appearance', section: 'Colors', page: 'appearance', icon: 'appearance', settingId: 'color-card', expandColorsMore: true, keywords: 'card surface color more colors 卡片颜色 颜色' },
  { id: 'colors-user-bubble', label: 'Your bubble', group: 'Appearance', section: 'Colors', page: 'appearance', icon: 'appearance', settingId: 'color-user', expandColorsMore: true, keywords: 'your bubble user message color more colors 你的气泡 用户气泡 颜色' },
  { id: 'colors-user-text', label: 'Your bubble text', group: 'Appearance', section: 'Colors', page: 'appearance', icon: 'appearance', settingId: 'color-userText', expandColorsMore: true, keywords: 'your bubble text user message text color 你的气泡文字 颜色' },
  { id: 'colors-derive', label: 'Derive from 2 colors', group: 'Appearance', section: 'Colors', page: 'appearance', icon: 'appearance', settingId: 'colors-derive', keywords: 'derive palette generate 2 colors canvas accent 从两种颜色推导 自动配色 生成主题' },
  { id: 'ui-font', label: 'Interface font', group: 'Appearance', section: 'Text', page: 'appearance', icon: 'appearance', settingId: 'ui-font', keywords: 'font family typeface ui sans pingfang inter yahei 界面字体 字体 字体设置 正文字体' },
  { id: 'code-font', label: 'Code font', group: 'Appearance', section: 'Text', page: 'appearance', icon: 'appearance', settingId: 'code-font', keywords: 'code font monospace jetbrains fira menlo consolas 代码字体 等宽字体 字体' },
  { id: 'font-size', label: 'Font size', group: 'Appearance', section: 'Text', page: 'appearance', icon: 'appearance', settingId: 'font-size', requiresOwnWindowOrDshItem: 'font-size', keywords: 'font size text size zoom scale larger smaller 字体 字号 字体大小 文字大小 字体缩放 字太小 字太大 调大 调小' },
  { id: 'line-height', label: 'Line height', group: 'Appearance', section: 'Text', page: 'appearance', icon: 'appearance', settingId: 'line-height', requiresOwnWindow: true, keywords: 'line height spacing leading text 行高 行距 文字间距' },
  { id: 'density', label: 'Density', group: 'Appearance', page: 'appearance', icon: 'appearance', settingId: 'density', keywords: 'density compact standard roomy spacing layout 密度 紧凑 标准 宽松 界面间距' },
  { id: 'window-background', label: 'Window background', group: 'Appearance', page: 'appearance', icon: 'appearance', settingId: 'window-background', keywords: 'background wallpaper picture image gradient blur dim opacity surface 窗口背景 背景图片 壁纸 渐变 模糊 暗化 透明度' },
  { id: 'window-material', label: 'Window material', group: 'Appearance', section: 'Window background', page: 'appearance', icon: 'appearance', settingId: 'window-material', requiresOwnWindow: true, keywords: 'window material mica vibrancy acrylic translucent glass blur 窗口材质 毛玻璃 半透明 磨砂 透明效果' },
  { id: 'layout', label: 'Message layout', group: 'Appearance', section: 'Messages', page: 'appearance', icon: 'appearance', settingId: 'message-layout', keywords: 'message layout bubble flat width 消息布局 气泡 平铺 排版' },
  { id: 'bubble-width', label: 'Bubble width', group: 'Appearance', section: 'Messages', page: 'appearance', icon: 'appearance', settingId: 'bubble-width', keywords: 'bubble width message max width 气泡宽度 消息宽度 宽度' },
  { id: 'text-width', label: 'Text width', group: 'Appearance', section: 'Messages', page: 'appearance', icon: 'appearance', settingId: 'text-width', requiresFlatLayout: true, keywords: 'text width flat width reading column 正文宽度 文本宽度 平铺宽度' },
  { id: 'show-thinking', label: 'Show thinking', group: 'Appearance', section: 'Messages', page: 'appearance', icon: 'appearance', settingId: 'show-thinking', keywords: 'show thinking reasoning chain of thought thought process 显示思考过程 思考过程 推理过程 思维链' },
  { id: 'motion', label: 'Motion', group: 'Appearance', page: 'appearance', icon: 'appearance', settingId: 'motion-section', keywords: 'motion animation effects reduced quiet normal lively 动效 动画 界面动效' },
  { id: 'interface-motion', label: 'Interface motion', group: 'Appearance', section: 'Motion', page: 'appearance', icon: 'appearance', settingId: 'interface-motion', keywords: 'interface motion effects full reduced none off transition 界面动效 过渡动画 减弱动态效果 关闭动画' },
  { id: 'bot-animation', label: 'Bot animation', group: 'Appearance', section: 'Motion', page: 'appearance', icon: 'appearance', settingId: 'bot-animation', keywords: 'bot animation avatar character quiet normal lively Bot 动效 头像动画 安静 正常 活泼' },
  { id: 'custom-css', label: 'Your stylesheet', group: 'Appearance', section: 'Advanced', page: 'appearance', icon: 'appearance', settingId: 'custom-css', keywords: 'stylesheet custom css style override 样式表 自定义样式 自定义 CSS' },
  { id: 'restore-appearance', label: 'Restore default appearance', group: 'Appearance', section: 'Advanced', page: 'appearance', icon: 'appearance', settingId: 'restore-appearance', keywords: 'restore reset default appearance theme 恢复默认外观 重置外观 重置主题' },

  // Models
  { id: 'models', label: 'Providers', group: 'Models', page: 'models', icon: 'models', isPage: true, keywords: 'api key openai anthropic gemini deepseek openrouter ollama endpoint custom context window max output reasoning retry advanced settings 模型 服务商 模型提供方 密钥 接口 自定义 上下文 推理 重试 高级设置' },
  { id: 'add-provider', label: 'Add provider', group: 'Models', section: 'Providers', page: 'models', target: 'add', icon: 'models', keywords: 'add new custom provider openai anthropic gemini deepseek api key endpoint 添加服务商 新增服务商 添加模型 自定义接口' },
  { id: 'local-agents', label: 'Local agents', group: 'Models', page: 'local-agents', icon: 'local-agents', isPage: true, keywords: 'cli claude codex antigravity acp local agent custom 本地 Agent 本地代理 命令行' },
  { id: 'bot-models', label: 'Bot models', group: 'Models', page: 'bot-models', icon: 'bot-models', isPage: true, keywords: 'batch switch models bots 批量切换 模型 Bot 模型' },
  { id: 'deepseek-services', label: 'DeepSeek services', group: 'Models', page: 'deepseek-services', icon: 'deepseek-services', isPage: true, keywords: 'deepseek services ocr tts asr speech voice dictation document 识图 语音 朗读 听写 文档 官方服务' },
  { id: 'svc-ocr', label: 'Image and document reading', group: 'Models', section: 'DeepSeek services', page: 'deepseek-services', icon: 'deepseek-services', settingId: 'svc-ocr', keywords: 'ocr pdf word ppt image document reading parse 识图 图片识别 文档阅读 PDF 解析' },
  { id: 'svc-tts', label: 'Read replies aloud', group: 'Models', section: 'DeepSeek services', page: 'deepseek-services', icon: 'deepseek-services', settingId: 'svc-tts', keywords: 'tts text to speech read aloud audio speak voice 语音 朗读 朗读回复 语音朗读 语音播报 语音合成' },
  { id: 'svc-voice', label: 'Voice', group: 'Models', section: 'DeepSeek services', page: 'deepseek-services', icon: 'deepseek-services', settingId: 'svc-voice', keywords: 'tts voice speaker timbre tone 音色 声音 朗读音色' },
  { id: 'svc-asr', label: 'Speech recognition', group: 'Models', section: 'DeepSeek services', page: 'deepseek-services', icon: 'deepseek-services', settingId: 'svc-asr', keywords: 'asr speech recognition voice input dictation microphone stt 语音识别 语音输入 听写 麦克风 转文字' },
  { id: 'svc-web-search', label: 'DeepSeek Web Search', group: 'Models', section: 'DeepSeek services', page: 'deepseek-services', icon: 'deepseek-services', settingId: 'svc-web-search', keywords: 'deepseek web search api official 官方联网搜索 联网搜索' },

  // Team
  { id: 'bots', label: 'Bots', group: 'Team', page: 'bots', icon: 'bots', isPage: true, keywords: 'main bot create private list 机器人 主bot 新建 隐私' },
  { id: 'main-bots', label: 'Main Bots', group: 'Team', section: 'Bots', page: 'bots', icon: 'bots', settingId: 'main-bots', keywords: 'main bot primary tile default bot 主 Bot 主磁贴 默认机器人' },
  { id: 'new-bot', label: 'New Bot', group: 'Team', section: 'Bots', page: 'bots', target: 'new', icon: 'bots', keywords: 'create add new bot 新建 Bot 创建机器人' },
  { id: 'groups', label: 'Group chats', group: 'Team', page: 'groups', icon: 'groups', isPage: true, keywords: 'room members admin group create 群聊 群组 成员 管理员' },
  { id: 'schedules', label: 'Scheduled tasks', group: 'Team', page: 'schedules', icon: 'schedules', isPage: true, keywords: 'cron timer automation schedule task 定时任务 计划任务 周期 自动执行' },

  // Connect
  { id: 'connectors', label: 'Connectors', group: 'Connect', page: 'connectors', icon: 'connectors', isPage: true, keywords: 'github mail email mailbox notion figma linear slack mcp 连接器 邮箱 应用 集成' },
  { id: 'im', label: 'IM', group: 'Connect', page: 'im', icon: 'im', isPage: true, keywords: 'wechat weixin feishu dingtalk wecom qq telegram discord slack 微信 飞书 钉钉 企微 企业微信 聊天软件 即时通讯' },
  { id: 'phone', label: 'Phone', group: 'Connect', page: 'phone', icon: 'phone', isPage: true, keywords: 'mobile app qr relay tailscale ssh android ios remote 手机 二维码 远控 配对 移动端' },
  { id: 'phone-access', label: 'Phone access', group: 'Connect', section: 'Phone', page: 'phone', icon: 'phone', settingId: 'phone-access', keywords: 'phone access remote enable mobile 手机访问 开启手机远控 远程访问' },
  { id: 'phone-mode', label: 'Connection mode', group: 'Connect', section: 'Phone', page: 'phone', icon: 'phone', settingId: 'phone-mode', keywords: 'connection mode relay tailscale ssh reverse tunnel custom server 连接方式 中继 服务器 反向隧道 内网穿透' },
  { id: 'phone-pair', label: 'Pair a phone', group: 'Connect', section: 'Phone', page: 'phone', icon: 'phone', settingId: 'phone-pair', keywords: 'pair phone qr code scan 配对手机 显示二维码 扫码配对' },
  { id: 'phone-devices', label: 'Paired devices', group: 'Connect', section: 'Phone', page: 'phone', icon: 'phone', settingId: 'phone-devices', keywords: 'paired devices phones revoke disconnect 已配对设备 手机列表' },
  { id: 'api', label: 'API', group: 'Connect', page: 'api', icon: 'api', isPage: true, keywords: 'token port client external agent mcp api local server 端口 令牌 本地接口' },
  { id: 'api-enable', label: 'Enable local API server', group: 'Connect', section: 'API', page: 'api', icon: 'api', settingId: 'api-enable', keywords: 'local api server port bind host http enable 启用本地 API 服务 端口 本地服务' },
  { id: 'api-openai-compat', label: 'OpenAI compatibility', group: 'Connect', section: 'API', page: 'api', icon: 'api', settingId: 'api-openai-compat', keywords: 'openai compat v1 chat completions endpoint OpenAI 兼容 兼容接口' },
  { id: 'api-tokens', label: 'Access tokens', group: 'Connect', section: 'API', page: 'api', icon: 'api', settingId: 'api-tokens', keywords: 'access tokens bearer api key create revoke 访问令牌 令牌 Token' },
  { id: 'api-audit', label: 'Recent API activity', group: 'Connect', section: 'API', page: 'api', icon: 'api', settingId: 'api-audit', keywords: 'audit log api requests activity API 活动 审计日志 请求记录' },

  // Tools
  { id: 'computer', label: 'Computer use', group: 'Tools', page: 'computer', icon: 'computer', isPage: true, keywords: 'screen accessibility mouse keyboard desktop 电脑操控 屏幕 辅助功能 键鼠' },
  { id: 'computer-enabled', label: 'Let Bots use the computer', group: 'Tools', section: 'Computer use', page: 'computer', icon: 'computer', settingId: 'computer-enabled', keywords: 'enable computer use screen control mouse keyboard 允许 Bot 操控电脑 开启电脑操控' },
  { id: 'browser', label: 'Browser', group: 'Tools', page: 'browser', icon: 'browser', isPage: true, keywords: 'grants site web interactive cookies import login 浏览器 权限 网站 导入 登录' },
  { id: 'browser-plugin', label: 'Browser plugin', group: 'Tools', section: 'Browser', page: 'browser', icon: 'browser', settingId: 'browser-plugin', keywords: 'browser plugin ego playwright chrome extension 浏览器插件 浏览器引擎' },
  { id: 'browser-cookies', label: 'Import cookies', group: 'Tools', section: 'Browser', page: 'browser', icon: 'browser', settingId: 'browser-cookies', keywords: 'import cookies chrome edge safari arc login session 导入 Cookie 登录态 同步登录' },
  { id: 'browser-grants', label: 'Allowed actions', group: 'Tools', section: 'Browser', page: 'browser', icon: 'browser', settingId: 'browser-grants', keywords: 'allowed actions site grants permission web 已允许的操作 网站权限 授权' },
  { id: 'web-search', label: 'Web search', group: 'Tools', page: 'web-search', icon: 'web-search', isPage: true, keywords: 'web search fetch provider billing deepseek search api credential 联网搜索 网页搜索 搜索引擎 抓取 计费 凭据' },
  { id: 'ws-search-provider', label: 'Search provider', group: 'Tools', section: 'Web search', page: 'web-search', icon: 'web-search', settingId: 'ws-search-provider', keywords: 'search provider engine tavily brave exa serper google bing deepseek 搜索提供方 搜索引擎 联网搜索' },
  { id: 'ws-results-per-search', label: 'Results per search', group: 'Tools', section: 'Web search', page: 'web-search', icon: 'web-search', settingId: 'ws-results-per-search', keywords: 'results per search limit count 每次搜索结果数 搜索条数' },
  { id: 'ws-rate-limit', label: 'Search requests per second', group: 'Tools', section: 'Web search', page: 'web-search', icon: 'web-search', settingId: 'ws-rate-limit', keywords: 'rate limit requests per second qps throttle 每秒搜索请求数 限速 频率' },
  { id: 'ws-send-original', label: 'Send original question', group: 'Tools', section: 'Web search', page: 'web-search', icon: 'web-search', settingId: 'ws-send-original', keywords: 'send original question query context 发送原始问题 原始查询' },
  { id: 'ws-search-billing', label: 'Search billing', group: 'Tools', section: 'Web search', page: 'web-search', icon: 'web-search', settingId: 'ws-search-billing', keywords: 'search billing account api key deepseek 搜索计费 计费方式' },
  { id: 'ws-fetch-provider', label: 'Fetch provider', group: 'Tools', section: 'Web search', page: 'web-search', icon: 'web-search', settingId: 'ws-fetch-provider', keywords: 'web fetch provider http scraper crawler 抓取提供方 网页抓取' },
  { id: 'ws-fetch-billing', label: 'Fetch billing', group: 'Tools', section: 'Web search', page: 'web-search', icon: 'web-search', settingId: 'ws-fetch-billing', keywords: 'fetch billing account api key 抓取计费 网页抓取计费' },
  { id: 'capabilities', label: 'Capabilities', group: 'Tools', page: 'capabilities', icon: 'capabilities', isPage: true, keywords: 'shared mcp skill pack 能力 技能 技能包' },
  { id: 'secrets', label: 'Secrets', group: 'Tools', page: 'secrets', icon: 'secrets', isPage: true, keywords: 'encrypt passphrase password keys vault 密钥 加密 口令 密钥管理' },
  { id: 'secret-encrypt', label: 'Encryption at rest', group: 'Tools', section: 'Secrets', page: 'secrets', icon: 'secrets', settingId: 'secret-encrypt', keywords: 'encrypt passphrase lock unlock vault password 静态加密 密钥加密 口令 密码保护' },
  { id: 'secret-providers', label: 'Shell & external providers', group: 'Tools', section: 'Secrets', page: 'secrets', icon: 'secrets', settingId: 'secret-providers', keywords: '1password op cli env shell external secret provider 外部密钥源 环境变量' },

  // Plugins & Usage
  { id: 'plugins', label: 'Plugins', group: 'Plugins', page: 'plugins', icon: 'plugins', isPage: true, keywords: 'plugin extension browser ego playwright mcp registry catalog diagnostics shell bash agent loop 插件 扩展 浏览器 市场 仓库 诊断 命令执行 运行' },
  { id: 'usage', label: 'Usage', group: 'Usage', page: 'usage', icon: 'usage', isPage: true, keywords: 'tokens cost stats chart spend 用量 统计 消耗 费用' },

  // About, Privacy, Feedback
  { id: 'about', label: 'About DS Bot', group: 'About DS Bot', page: 'about', icon: 'about', isPage: true, keywords: 'version update auto-update automatic release github guide walkthrough 关于 版本 更新 自动更新 引导' },
  { id: 'about-updates', label: 'Updates', group: 'About DS Bot', page: 'about', icon: 'about', settingId: 'about-updates', keywords: 'check for updates version upgrade latest 更新 检查更新 升级 版本' },
  { id: 'auto-update', label: 'Automatic updates', group: 'About DS Bot', section: 'Updates', page: 'about', icon: 'about', settingId: 'auto-update', requiresOwnWindow: true, keywords: 'auto update automatic download install background 自动更新 自动检查更新' },
  { id: 'update-channel', label: 'Update channel', group: 'About DS Bot', section: 'Updates', page: 'about', icon: 'about', settingId: 'update-channel', requiresOwnWindow: true, keywords: 'update channel stable alpha beta preview release 更新通道 稳定版 内测版 测试版' },
  { id: 'settings-guide', label: 'Settings guide', group: 'About DS Bot', page: 'about', icon: 'about', settingId: 'settings-guide', keywords: 'guide walkthrough tour tutorial onboarding replay 设置引导 新手引导 教程' },
  { id: 'release-notes', label: 'Release notes', group: 'About DS Bot', page: 'about', icon: 'about', settingId: 'release-notes', keywords: 'release notes changelog what is new version history 更新日志 变更记录 新版本' },
  { id: 'privacy', label: 'Privacy', group: 'About DS Bot', page: 'privacy', icon: 'privacy', isPage: true, keywords: 'telemetry analytics usage crash bug error log dsh session log opt out 隐私 遥测 统计 崩溃 错误 日志 数据 关闭' },
  { id: 'privacy-usage', label: 'Anonymous usage statistics', group: 'About DS Bot', section: 'Privacy', page: 'privacy', icon: 'privacy', settingId: 'privacy-usage', keywords: 'telemetry analytics usage statistics opt out 匿名使用统计 使用统计 遥测 数据收集' },
  { id: 'privacy-errors', label: 'Anonymous error reports', group: 'About DS Bot', section: 'Privacy', page: 'privacy', icon: 'privacy', settingId: 'privacy-errors', keywords: 'error reports crash telemetry opt out 匿名错误报告 崩溃报告 错误上报' },
  { id: 'privacy-session-log', label: 'Upload Session Log to DeepSeek API', group: 'About DS Bot', section: 'Privacy', page: 'privacy', icon: 'privacy', settingId: 'privacy-session-log', keywords: 'upload session log deepseek dsh telemetry 上传会话日志 会话日志' },
  { id: 'privacy-feedback-sessions', label: 'Send feedback sessions to DeepSeek', group: 'About DS Bot', section: 'Privacy', page: 'privacy', icon: 'privacy', settingId: 'privacy-feedback-sessions', keywords: 'send feedback sessions deepseek telemetry 发送反馈会话 反馈数据' },
  { id: 'feedback', label: 'Feedback', group: 'About DS Bot', page: 'feedback', icon: 'feedback', isPage: true, keywords: 'bug error log diagnostics issue report 反馈 报错 日志 诊断 问题反馈' },
  { id: 'feedback-diagnostics', label: 'Diagnostics', group: 'About DS Bot', section: 'Feedback', page: 'feedback', icon: 'feedback', settingId: 'feedback-diagnostics', keywords: 'diagnostics copy report system info 诊断信息 复制诊断' },
  { id: 'feedback-error-log', label: 'Error log', group: 'About DS Bot', section: 'Feedback', page: 'feedback', icon: 'feedback', settingId: 'feedback-error-log', keywords: 'error log recent errors open log file 错误日志 最近错误 日志文件' },
]

const DSH_KEYWORDS = {
  account: 'account profile login sign in sync billing balance top up 账户 账号 登录 个人资料 余额 账单 充值',
  plugins: 'plugins web search shell bash agent loop extension 插件 网页搜索 命令执行 运行 扩展',
  'agent-presets': 'agent presets persona prompt template standard ptc minimal creator 预设 角色 提示词 模板 标准 模式',
  'archived-sessions': 'archived sessions history chats archive restore 归档 会话 历史 聊天 恢复',
}

// DSH general items dynamically placed under General → Advanced (when registered by host/plugins).
const DSH_GENERAL_ITEM_META = {
  'transcript-view': { label: 'Transcript view', localeNs: 'chat', localeKey: 'settings.transcript.title', keywords: 'transcript view compact standard detailed verbose collapse folded replies 对话视图 紧凑 详细 折叠 回复展示' },
  'link-opening': { label: 'Link opening', localeNs: 'chat', localeKey: 'settings.links.title', keywords: 'link opening sidebar new tab browser url 链接打开方式 侧栏 新标签页' },
  'performance-usage': { label: 'Performance & usage', localeNs: 'chat', localeKey: 'settings.performance.title', keywords: 'performance usage token speed compact detailed 性能与用量 用量显示 速度' },
  'developer-tools': { label: 'Developer tools', keywords: 'developer tools devtools inspect debug console 开发者工具 调试 控制台' },
}

const SHORTCUT_KEYWORDS = {
  palette: 'search command palette find 搜索 命令面板',
  'switch-surface': 'classic agent bot mode surface 切换模式 经典模式',
  inbox: 'inbox notifications approvals 收件箱 通知 审批',
  'prev-chat': 'previous conversation chat 上一个对话',
  'next-chat': 'next conversation chat 下一个对话',
  'history-back': 'back history navigate 后退 历史',
  'history-forward': 'forward history navigate 前进 历史',
  sidebar: 'sidebar toggle left panel 侧边栏 切换侧边栏',
  'right-panel': 'right panel toggle inspector 右侧栏 右侧面板',
  browser: 'browser toggle bot browser 浏览器 切换浏览器',
  terminal: 'terminal shell console 终端 打开终端',
  details: 'details info panel 详情 切换详情',
  memory: 'memory panel knowledge 记忆 打开记忆',
  'new-chat': 'new chat conversation 新建对话',
  'focus-composer': 'focus message input composer 聚焦输入框 输入框',
  'group-search': 'search in group find message 群内搜索 搜索消息',
  'stop-turn': 'stop generating cancel abort 停止生成 中断',
  settings: 'open settings preferences 打开设置',
}

// Engine sub-pages hosted under merged DSH sections (`plugins` / `models`), indexed in ⌘K search.
const ENGINE_PLUGIN_SEARCH_ENTRIES = [
  { id: 'engine:plugins', label: 'Engine plugins', page: 'plugins', target: 'dsh', icon: 'plugins', keywords: 'engine plugins bundles extensions install 引擎插件 插件 扩展 安装' },
  { id: 'engine:web-search', label: 'Web search', page: 'plugins', target: 'dsh:web-search', icon: 'browser', legacyWebSearch: true, keywords: 'web search fetch provider billing deepseek search api 联网搜索 网页搜索 搜索引擎 抓取 计费' },
  { id: 'engine:shell', label: 'Shell', page: 'plugins', target: 'dsh:shell', icon: 'local-agents', legacyDiag: true, keywords: 'shell bash powershell sandbox timeout cwd working directory 命令执行 终端 沙箱 超时' },
  { id: 'engine:agent-loop', label: 'Agent loop', page: 'plugins', target: 'dsh:agent-loop', icon: 'models', legacyDiag: true, keywords: 'agent loop max parallel tool calls turns 智能体 运行 循环 并行 工具调用' },
  { id: 'engine:subagent', label: 'Subagents', page: 'plugins', target: 'dsh:subagent', icon: 'bot-models', legacyDiag: true, surfaceMode: 'agent', keywords: 'subagents subagent max depth active models 子代理 子智能体 深度' },
]

// Technical engine diagnostics folded under Settings → Plugins → Advanced → Engine diagnostics.
const ENGINE_DIAGNOSTICS_SEARCH_ENTRIES = [
  { id: 'engine:diagnostics', label: 'Engine diagnostics', page: 'plugins', target: 'diagnostics', icon: 'plugins', keywords: 'engine diagnostics advanced shell agent loop inventory plugin list session global 引擎诊断 高级 诊断 参数 插件列表 全局插件 会话插件' },
  { id: 'engine:plugin-inventory', label: 'Plugin list', page: 'plugins', target: 'diagnostics:inventory', icon: 'plugins', keywords: 'plugin list inventory session global preset module entry id runtime 插件列表 清单 会话插件 全局插件 预设 模块' },
  { id: 'engine:shell', label: 'Shell', page: 'plugins', target: 'diagnostics:shell', icon: 'local-agents', keywords: 'shell bash powershell sandbox timeout spill output cwd working directory 命令执行 终端 沙箱 超时' },
  { id: 'engine:agent-loop', label: 'Agent loop', page: 'plugins', target: 'diagnostics:agent-loop', icon: 'models', keywords: 'agent loop max parallel tool calls turns 智能体 运行 循环 并行 工具调用' },
  { id: 'engine:subagent', label: 'Subagents', page: 'plugins', target: 'diagnostics:subagent', icon: 'bot-models', surfaceMode: 'agent', keywords: 'subagents subagent max depth active models 子代理 子智能体 深度' },
]

const QUICK_IDS = ['general', 'appearance', 'models', 'bots', 'plugins', 'connectors', 'usage']
const PER_KIND = 6
const MAX_SETTING_HITS = 16

const CJK_RE = /[\u4e00-\u9fff]/
const ZH_FILLER_RE = /^(?:怎么|如何|在哪儿?|哪里|请问|我想|我要|帮我|把)+|^(?:设置|修改|更改|调整|改变|切换|开启|打开|启用|关闭|禁用|取消|停用|查看|配置|换一下|换个|改一下|调一下|调大|调小|改|换)+|(?:怎么设置|在哪里|在哪|怎么改|怎么开|怎么关|调大|调小|变大|变小|大一点|小一点|开关|功能|选项|一下)$/g

const normalize = text => String(text ?? '')
  .toLowerCase()
  .replace(/[\s_\-/·:：›>]+/g, ' ')
  .trim()

function stripZhFillers(raw) {
  let out = raw.replace(/\s+/g, '')
  let prev
  do {
    prev = out
    out = out.replace(ZH_FILLER_RE, '')
  } while (out !== prev && out.length >= 2)
  return out.replace(/的/g, '')
}

// Split a continuous CJK phrase into non-overlapping 2-char chunks (with trailing overlap for odd length)
// so natural phrases like "字体大小" -> ["字体", "大小"] or "深色主题" -> ["深色", "主题"] match cleanly.
function cjkChunks(core) {
  if (core.length < 3) return [core]
  const chunks = []
  for (let i = 0; i < core.length - 1; i += 2) chunks.push(core.slice(i, i + 2))
  if (core.length % 2 === 1) chunks.push(core.slice(-2))
  return [...new Set(chunks)]
}

function buildQueryPlan(query) {
  const str = String(query ?? '')
  const raw = str.trim().toLowerCase()
  const norm = normalize(str)
  const tokens = norm.split(' ').filter(Boolean)
  const hasCjk = CJK_RE.test(norm)
  const stripped = hasCjk ? stripZhFillers(norm) : ''
  const core = stripped && stripped !== norm.replace(/\s+/g, '') && stripped.length >= 2 ? stripped : ''
  const chunks = hasCjk && tokens.length === 1 && (core || norm).length >= 4
    ? cjkChunks(core || norm)
    : []
  return { raw, norm, compact: norm.replace(/\s+/g, ''), tokens, hasCjk, core, chunks }
}

const matchesTokens = (haystack, tokens) => tokens.every(token => haystack.includes(token))

function matchSetting(entry, plan) {
  const { norm, compact, tokens, core, chunks } = plan
  const titleTexts = [entry.title, entry.label].filter(Boolean).map(normalize)
  const titleCompacts = titleTexts.map(s => s.replace(/\s+/g, ''))
  const metaTexts = [entry.meta, entry.group, entry.section].filter(Boolean).map(normalize)
  const kwText = entry.kwNorm ?? ''
  const haystack = entry.haystack
  const haystackCompact = entry.haystackCompact

  let base = -1
  if (matchesTokens(haystack, tokens) || (compact.length >= 2 && haystackCompact.includes(compact))) {
    if (titleTexts.some(s => s === norm) || titleCompacts.some(s => s === compact)) base = 100
    else if (titleTexts.some(s => s.startsWith(norm)) || titleCompacts.some(s => s.startsWith(compact))) base = 86
    else if (titleTexts.some(s => s.includes(norm)) || titleCompacts.some(s => s.includes(compact))) base = 76
    else if (titleTexts.some(s => tokens.every(tok => s.includes(tok)))) base = 68
    else if (tokens.every(tok => titleTexts.some(s => s.includes(tok)) || metaTexts.some(s => s.includes(tok)))) base = 52
    else if (entry.kwWords?.some(word => word === norm || word === compact)) base = 46
    else if (tokens.some(tok => titleTexts.some(s => s.includes(tok)))) base = 42
    else if (kwText.includes(norm)) base = 36
    else base = 28
  } else if (core && (haystack.includes(core) || haystackCompact.includes(core))) {
    if (titleCompacts.some(s => s === core)) base = 82
    else if (titleCompacts.some(s => s.includes(core))) base = 66
    else if (entry.kwWords?.some(word => word === core)) base = 44
    else base = 30
  } else if (chunks.length >= 2 && chunks.every(chunk => haystackCompact.includes(chunk))) {
    const titleHits = chunks.filter(chunk => titleCompacts.some(s => s.includes(chunk))).length
    base = titleHits === chunks.length ? 58 : titleHits > 0 ? 38 : 24
  }

  if (base < 0) return -1

  // Specific setting controls gently outrank broad page wrappers on keyword/partial matches,
  // while exact page-name searches (base === 100) still put the page first.
  // Keyboard shortcuts rank slightly below direct settings controls for shared nouns (e.g. "Memory").
  let bonus = 0
  if (entry.isShortcut) bonus -= 8
  else if (!entry.isPage && base < 100) bonus += 4
  else if (entry.isPage && base === 100) bonus += 4
  else if (entry.isPage && base < 60) bonus -= 4
  return base + bonus
}

function settingMeta(entry) {
  const groupText = entry.group ? t(entry.group) : ''
  const sectionText = entry.section ? t(entry.section) : ''
  const titleText = t(entry.label)
  if (!sectionText || sectionText === groupText || sectionText === titleText) return groupText
  if (!groupText) return sectionText
  return `${groupText} › ${sectionText}`
}

function buildHaystack(entry, title, meta) {
  const kwNorm = normalize(entry.keywords ?? '')
  const kwWords = kwNorm ? kwNorm.split(' ').filter(Boolean) : []
  const full = normalize(`${entry.label ?? ''} ${title} ${entry.group ?? ''} ${entry.section ?? ''} ${meta} ${entry.keywords ?? ''}`)
  return {
    kwNorm,
    kwWords,
    haystack: full,
    haystackCompact: full.replace(/\s+/g, ''),
  }
}

function dynamicDshItemEntries(dsh) {
  const items = dsh?.items ?? []
  if (items.length === 0) return []
  const handled = new Set(['appearance', 'font-size', 'permission', 'language', 'composer-enter', 'session-log-deepseek', 'notifications'])
  const locale = dsh?.preferences?.locale
  const entries = []
  for (const row of items) {
    const id = row?.id
    if (!id || handled.has(id)) continue
    const known = DSH_GENERAL_ITEM_META[id]
    const hostLabel = typeof row.label === 'string' && row.label.trim() !== '' && row.label !== id ? row.label.trim() : ''
    let prefTitle = ''
    if (!hostLabel && known?.localeNs && known?.localeKey && typeof locale?.bind === 'function') {
      try {
        const translated = locale.bind(known.localeNs)(known.localeKey)
        if (translated && translated !== known.localeKey) prefTitle = translated
      } catch { /* fallback below */ }
    }
    const label = known?.label || hostLabel || id
    const title = hostLabel || prefTitle || t(label)
    const meta = `${t('General')} › ${t('Advanced')}`
    const keywords = known?.keywords ?? id
    entries.push({
      id: `dsh-item:${id}`,
      kind: 'setting',
      label,
      group: 'General',
      section: 'Advanced',
      page: 'general',
      icon: 'general',
      settingId: id,
      expandAdvanced: true,
      title,
      meta,
      ...buildHaystack({ label, group: 'General', section: 'Advanced', keywords }, title, meta),
    })
  }
  return entries
}

function shortcutSearchEntries({ ownWindow, hasSurface, surfaceMode, roster }) {
  const host = ownWindow ? 'desktop' : 'plugin'
  const classic = surfaceMode === 'agent'
  const defs = shortcutsForHost(host).filter(def => def.id !== 'shortcuts'
    && (!def.requiresSurface || hasSurface)
    && (!def.requiresBrowser || roster?.browser !== false)
    && (!classic || (!def.requiresInbox && !def.requiresDetails && !def.requiresMemory && !def.requiresGroupSearch))
    && (def.slot === undefined || def.slot === 0))
  return defs.map((def) => {
    const rawLabel = surfaceMode === 'agent' && def.classicLabel ? def.classicLabel : def.label
    const title = def.slot === 0 ? t('Switch to conversation {n}', { n: '1–9' }) : t(rawLabel)
    const meta = `${t('General')} › ${t('Keyboard shortcuts')}`
    const extraKw = SHORTCUT_KEYWORDS[def.id] ?? (def.slot === 0 ? 'quick switch conversation bot 1 9 快速切换 切换对话' : '')
    const keywords = `shortcut hotkey keybind 快捷键 ${extraKw}`
    return {
      id: `shortcut:${def.id}`,
      kind: 'setting',
      isShortcut: true,
      label: rawLabel,
      group: 'General',
      section: 'Keyboard shortcuts',
      page: 'shortcuts',
      icon: 'shortcuts',
      settingId: `shortcut:${def.id}`,
      title,
      meta,
      ...buildHaystack({ label: rawLabel, group: 'General', section: 'Keyboard shortcuts', keywords }, title, meta),
    }
  })
}

function quickHits({ roster, pageAvailable = () => true, hasSurface = false }) {
  const settings = QUICK_IDS
    .map(id => SEARCH_ENTRIES.find(entry => entry.id === id))
    .filter(entry => entry && pageAvailable(entry.page) && (!entry.requiresSurface || hasSurface))
    .map(entry => ({ ...entry, kind: 'setting', title: t(entry.label), meta: t(entry.group) }))
  const bots = (roster.bots ?? []).slice(0, 4).map(bot => ({
    id: `bot:${bot.id}`, kind: 'bot', bot, title: bot.name, meta: modelLine(bot, roster), page: 'bots', target: bot.id,
  }))
  return [...settings, ...bots]
}

// The hits for one query, in the order the list shows them: settings (exact/title hits before
// keyword-only hits), Bots, group chats, then models with the batch switch beside each one.
export function searchHits(query, { roster, extra = [], dsh = null, pageAvailable = () => true, hasSurface = false }) {
  const plan = buildQueryPlan(query)
  if (plan.tokens.length === 0) return []
  const dshSections = dsh?.sections ?? []
  const dshItems = dsh?.items ?? []
  const hasDshItemList = dsh !== null && Array.isArray(dsh?.items) && dsh.items.length > 0
  const hasDshItem = id => dshItems.some(row => row?.id === id)
  const hasDshPlugins = dshSections.some(row => row?.id === 'plugins')
  const hasWebSearch = dshSections.some(row => row?.id === 'web-search')
  const hasEngineDiagnostics = dshSections.some(row => row?.id === 'engine-diagnostics')
  const ownWindow = dsh?.ownWindow ?? (dsh === null || dsh === undefined)
  const flatLayout = layoutOf(roster?.prefs) === 'flat'
  const supportsPluginSubTarget = Boolean(dsh?.pluginSubTarget || dsh?.ownWindow)
  const surfaceMode = dsh?.surfaceMode ?? 'bot'
  const engineEntries = [
    ...(hasDshPlugins && pageAvailable('plugins')
      ? ENGINE_PLUGIN_SEARCH_ENTRIES
        .filter(entry => (entry.target === 'dsh' || supportsPluginSubTarget)
          && (!entry.legacyWebSearch || !hasWebSearch)
          && (!entry.legacyDiag || !hasEngineDiagnostics)
          && (!entry.surfaceMode || entry.surfaceMode === surfaceMode))
        .map((entry) => {
          const title = t(entry.label)
          const meta = t('Engine')
          return {
            ...entry,
            kind: 'setting',
            title,
            meta,
            ...buildHaystack({ ...entry, keywords: `dsh engine ${t('Engine')} ${entry.keywords}` }, title, meta),
          }
        })
      : []),
    ...(hasEngineDiagnostics && pageAvailable('plugins')
      ? ENGINE_DIAGNOSTICS_SEARCH_ENTRIES
        .filter(entry => !entry.surfaceMode || entry.surfaceMode === surfaceMode)
        .map((entry) => {
          const title = t(entry.label)
          const meta = `${t('Plugins')} › ${t('Advanced')}`
          return {
            ...entry,
            kind: 'setting',
            title,
            meta,
            ...buildHaystack({ ...entry, keywords: `plugins advanced ${t('Plugins')} ${t('Advanced')} ${entry.keywords}` }, title, meta),
          }
        })
      : []),
  ]
  const hasDesktopProxy = Boolean(globalThis.dsBotApp?.proxy)
  const baseSettings = SEARCH_ENTRIES
    .filter(entry => pageAvailable(entry.page)
      && (!entry.requiresSurface || hasSurface)
      && (!entry.requiresDesktopProxy || hasDesktopProxy)
      && (!entry.requiresMemoryReview || roster.memoryReviewAvailable === true)
      && (!entry.requiresLearning || roster.learningAvailable === true)
      && (!entry.requiresOwnWindow || ownWindow)
      && (!entry.requiresOwnWindowOrDshItem || ownWindow || hasDshItem(entry.requiresOwnWindowOrDshItem))
      && (!entry.requiresDshItem || !hasDshItemList || hasDshItem(entry.requiresDshItem))
      && (!entry.requiresFlatLayout || flatLayout))
    .map((entry) => {
      const title = t(entry.label)
      const meta = settingMeta(entry)
      return {
        ...entry,
        kind: 'setting',
        title,
        meta,
        ...buildHaystack(entry, title, meta),
      }
    })
  const dshExtraEntries = extra.map((row) => {
    const title = row.label
    const meta = t('Engine')
    return {
      id: `dsh:${row.id}`,
      kind: 'setting',
      isPage: true,
      label: row.label,
      title,
      meta,
      page: 'dsh',
      dshId: row.id,
      dshRow: row,
      ...buildHaystack({ label: row.label, keywords: `${row.id} dsh engine ${t('Engine')} ${DSH_KEYWORDS[row.id] ?? ''}` }, title, meta),
    }
  })
  const dshGeneralEntries = pageAvailable('general') ? dynamicDshItemEntries(dsh) : []
  const shortcutEntries = pageAvailable('shortcuts')
    ? shortcutSearchEntries({ ownWindow, hasSurface, surfaceMode, roster })
    : []

  const scoredSettings = [
    ...baseSettings,
    ...dshExtraEntries,
    ...dshGeneralEntries,
    ...engineEntries,
    ...shortcutEntries,
  ]
    .map((entry, order) => ({ entry, score: matchSetting(entry, plan), order }))
    .filter(item => item.score >= 0)
    .sort((a, b) => (b.score - a.score) || (a.order - b.order))
    .slice(0, MAX_SETTING_HITS)
    .map(item => item.entry)

  const bots = (roster.bots ?? []).map(bot => ({
    id: `bot:${bot.id}`, kind: 'bot', bot, title: bot.name, meta: modelLine(bot, roster), page: 'bots', target: bot.id,
    haystack: normalize(`${bot.name} ${bot.role ?? ''} ${bot.model ?? bot.appliedModel ?? ''}`),
  })).filter(entry => matchesTokens(entry.haystack, plan.tokens)).slice(0, PER_KIND)
  const rooms = (roster.rooms ?? []).map(room => ({
    id: `room:${room.id}`, kind: 'room', room, title: room.name, meta: t('{count} members', { count: room.members?.length ?? 0 }), page: 'groups', target: room.id,
    haystack: normalize(`${room.name} ${t('Group chats')}`),
  })).filter(entry => matchesTokens(entry.haystack, plan.tokens)).slice(0, PER_KIND)
  const usable = (roster.models ?? []).filter(entry => !entry.needsKey && !isLocalRoute(entry.ref))
  const models = usable
    .filter(entry => matchesTokens(normalize(`${entry.name ?? ''} ${entry.ref} ${entry.providerName ?? ''}`), plan.tokens))
    .slice(0, 3)
    .flatMap((entry) => {
      const name = modelName(entry, usable)
      // The switch is offered only when some Bot would move: not one on a local agent, not
      // one already on the model.
      const movers = (roster.bots ?? []).filter(bot => !isLocalRoute(bot.model ?? bot.appliedModel) && (bot.model ?? bot.appliedModel) !== entry.ref)
      return [
        { id: `model:${entry.ref}`, kind: 'model', title: entry.name ?? entry.ref, meta: entry.providerName ?? entry.ref.split('/')[0], page: 'models', icon: 'models' },
        movers.length > 0 ? { id: `switch:${entry.ref}`, kind: 'action', title: t('Switch Bots to {model}…', { model: name }), meta: t('Bot models'), page: 'bot-models', target: entry.ref } : null,
      ].filter(Boolean)
    })
  return [...scoredSettings, ...bots, ...rooms, ...models]
}

const KIND_TITLES = { setting: 'Settings', bot: 'Bots', room: 'Group chats', model: 'Models', action: 'Models' }

// Highlights matched query terms inside a search result title without altering its text content.
function highlightTitle(text, plan) {
  if (!text || !plan || plan.tokens.length === 0) return text
  const needles = [...new Set([
    ...(plan.raw.length >= 1 ? [plan.raw] : []),
    ...plan.tokens,
    ...(plan.core ? [plan.core] : []),
    ...plan.chunks,
  ].filter(s => s.length >= 1))].sort((a, b) => b.length - a.length)
  if (needles.length === 0) return text
  const lower = text.toLowerCase()
  const ranges = []
  for (const needle of needles) {
    let from = 0
    while (from < lower.length) {
      const at = lower.indexOf(needle, from)
      if (at < 0) break
      const end = at + needle.length
      if (!ranges.some(([s, e]) => at < e && end > s)) ranges.push([at, end])
      from = end
    }
  }
  if (ranges.length === 0) return text
  ranges.sort((a, b) => a[0] - b[0])
  const out = []
  let cursor = 0
  for (const [start, end] of ranges) {
    if (start > cursor) out.push(text.slice(cursor, start))
    out.push(h('mark', { key: `${start}:${end}`, className: 'bt-set-search-mark' }, text.slice(start, end)))
    cursor = end
  }
  if (cursor < text.length) out.push(text.slice(cursor))
  return h(Fragment, null, ...out)
}

// Search over Settings, opened from the rail or with ⌘K / Ctrl+K.
// Focus comes back to what opened it when it closes. Tab stays on the field: the list is
// read through aria-activedescendant.
export function SettingsPalette({ roster, extra, dsh, icons, pageAvailable, hasSurface, onPick, onClose, returnFocus = false }) {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const listRef = useRef(null)
  const inputRef = useRef(null)
  useEffect(() => {
    if (!returnFocus || typeof document === 'undefined') return undefined
    const opener = document.activeElement
    return () => { if (opener && typeof opener.focus === 'function' && opener.isConnected !== false) opener.focus({ preventScroll: true }) }
  }, [])
  const empty = query.trim() === ''
  const queryPlan = useMemo(() => (empty ? null : buildQueryPlan(query)), [empty, query])
  const hits = useMemo(
    () => (empty ? quickHits({ roster, pageAvailable, hasSurface }) : searchHits(query, { roster, extra, dsh, pageAvailable, hasSurface })),
    [empty, query, roster, extra, dsh, pageAvailable, hasSurface],
  )
  useEffect(() => { setIndex(0) }, [query])
  useEffect(() => { inputRef.current?.focus?.({ preventScroll: true }) }, [])
  useEffect(() => {
    listRef.current?.querySelector?.('[aria-selected=true]')?.scrollIntoView?.({ block: 'nearest' })
  }, [index, query])
  const pick = (hit) => { if (hit) onPick(hit) }
  const icon = (hit) => {
    if (hit.kind === 'bot') return h(BotAvatar, { bot: hit.bot, size: 22, badge: false, live: false })
    if (hit.kind === 'room') return h(RoomAvatar, { room: hit.room, roster, size: 22 })
    if (hit.kind === 'action') return h('span', { className: 'bt-set-hit-icon', 'data-tone': 'accent' }, h(SwitchIcon))
    if (hit.dshRow) {
      return h('span', { className: 'bt-set-hit-icon' }, dsh?.renderSlot?.('settings.section.icon', { size: 15, active: false }, {
        only: hit.dshRow.id, fallback: h(IconSettingsOutlineMedium, { size: 15 }),
      }) ?? h(IconSettingsOutlineMedium, { size: 15 }))
    }
    const Icon = icons[hit.icon] ?? LayersIcon
    return h('span', { className: 'bt-set-hit-icon' }, h(Icon))
  }
  const rows = []
  hits.forEach((hit, at) => {
    const title = KIND_TITLES[hit.kind]
    if (at === 0 || KIND_TITLES[hits[at - 1].kind] !== title) rows.push(h('div', { key: `head:${title}`, className: 'bt-set-palette-group', role: 'presentation' }, t(title)))
    rows.push(h('button', {
      key: hit.id,
      id: `bt-set-hit-${at}`,
      type: 'button',
      tabIndex: -1,
      role: 'option',
      'aria-selected': at === index,
      className: 'bt-set-search-hit',
      'data-active': at === index || undefined,
      onMouseMove: () => { if (at !== index) setIndex(at) },
      onClick: () => pick(hit),
    },
    icon(hit),
    h('span', { className: 'bt-set-search-title' }, empty ? hit.title : highlightTitle(hit.title, queryPlan)),
    hit.meta && hit.meta !== hit.title ? h('span', { className: 'bt-set-search-meta' }, hit.meta) : null))
  })
  return h(Dialog, {
    variant: 'palette',
    local: true,
    label: t('Search settings'),
    onClose,
    className: 'bt-set-palette',
  },
      h('div', { className: 'bt-set-palette-head' },
        h(SearchIcon),
        h('input', {
          ref: inputRef,
          type: 'text',
          className: 'bt-set-search-input',
          value: query,
          placeholder: t('Search settings'),
          'aria-label': t('Search settings'),
          role: 'combobox',
          'aria-expanded': hits.length > 0,
          'aria-controls': 'bt-set-hits',
          'aria-activedescendant': hits.length > 0 ? `bt-set-hit-${index}` : undefined,
          autoComplete: 'off',
          spellCheck: false,
          onChange: event => setQuery(event.target.value),
          onKeyDown: (event) => {
            if (isImeComposing(event)) return
            if (event.key === 'Tab') { event.preventDefault(); return }
            if (event.key === 'Escape') {
              if (topEscapePriority() > ESCAPE_PRIORITY.PALETTE) return
              event.preventDefault()
              event.stopPropagation()
              event.nativeEvent?.stopPropagation?.()
              onClose()
              return
            }
            if (hits.length === 0) return
            if (event.key === 'ArrowDown') { event.preventDefault(); setIndex(at => (at + 1) % hits.length) }
            else if (event.key === 'ArrowUp') { event.preventDefault(); setIndex(at => (at - 1 + hits.length) % hits.length) }
            else if (event.key === 'Enter') { event.preventDefault(); pick(hits[index] ?? hits[0]) }
          },
        }),
        h('kbd', { className: 'bt-set-kbd' }, 'Esc')),
      hits.length > 0 || !empty
        ? h('div', { ref: listRef, id: 'bt-set-hits', className: 'bt-set-search-list', role: 'listbox', 'aria-label': t('Search settings') },
            hits.length === 0 ? h('div', { className: 'bt-set-search-empty' }, t('No matching settings')) : rows)
        : null)
}

export const isMac = () => typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? navigator.userAgent ?? '')
