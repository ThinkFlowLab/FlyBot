// Generated from src/shared/release-notes.json and ../CHANGELOG.md by `npm run build` (scripts/build-client.mjs). Do not edit by hand.
export const RELEASE_NOTES = [
  {
    "version": "0.4.15",
    "date": "2026-12-20",
    "notes": {
      "zh": {
        "items": [
          "飞书聊天现在支持直接发送文件附件",
          "手机端支持新建 Bot 对话，安卓支持局域网直连配对",
          "修复长文和大图加载时聊天界面跳动、出现空白间距的问题",
          "修复偶发图片上传卡住、冷启动发送超时与会话打开空白问题",
          "修复侧栏切换偶发错位，优化桌面端文字选中、拖拽与防误触体验",
          "内置浏览器代理连接更稳定，微信网络报错提示更清晰完整",
          "优化记忆去重与资料整理，减少团队记录中的无效干扰信息",
          "预编译桌面端内置 Python 运行环境并加固文件完整性校验",
          "Bot 详情菜单新增开始页入口，支持主 Bot 清理空白侧栏分组"
        ],
        "intro": "飞书支持发文件，多项卡顿、滚动跳动与连接稳定性修复。"
      },
      "en": {
        "items": [
          "Send file attachments directly in Feishu chats",
          "Start a new chat with a Bot on mobile and pair Android over LAN",
          "Fixed transcript scroll jumps and blank gaps on long Markdown and big images",
          "Fixed stalled image uploads, cold send stalls, and blank session openings",
          "Fixed sidebar layout offset glitches and tightened desktop selection and drag feel",
          "Improved built-in browser proxy stability and preserved clear WeChat network errors",
          "Improved memory deduplication and cleanup to reduce noisy team records",
          "Precompiled the bundled Python runtime on desktop for faster, safer startup",
          "Added a Start page entry in Bot details and empty sidebar section cleanup"
        ],
        "intro": "Feishu file sending, smoother scrolling, mobile new chats, and key stability fixes."
      }
    }
  },
  {
    "version": "0.4.14",
    "date": "2026-12-19",
    "notes": {
      "zh": {
        "items": [
          "内置浏览器成为默认 Bot 浏览器，支持侧栏多标签预览文件与网页",
          "升级创建 Bot 表单，支持直接填写工作区、标签与说明并将引擎和模型放一起",
          "手机端新增实时灵动岛、@ 提及与 / 指令选择，优化切换模型与群权限",
          "大幅优化超长历史群聊加载、唤醒与发送速度，修复启动卡顿和内存暴涨",
          "损坏会话支持页面引导一键恢复，修复电脑操控步骤与关闭思考开关问题",
          "修复定时检查脚本报错、偶发发送卡死、切聊丢消息与长会话漏回复问题",
          "修复插件退出死锁、内置连接器启用、网络连接稳定性与 Windows 自动更新"
        ],
        "intro": "内置浏览器、创建体验与手机灵动岛升级，多项卡顿与稳定性修复。"
      },
      "en": {
        "items": [
          "Made the built-in browser the default Bot Browser with tabbed sidebar file previews",
          "Upgraded Create Bot with workspace, label, and instructions fields alongside the model picker",
          "Added mobile Dynamic Island, @ mentions, / command pickers, and smoother model switching",
          "Sped up long group chat loading, wakeup, and sending, fixing startup stalls and memory spikes",
          "Added guided recovery for corrupt sessions, clearer Computer Use steps, and reasoning toggle fixes",
          "Fixed scheduled check script failures, stuck sends, lost messages on chat switch, and missed replies",
          "Fixed plugin unload deadlocks, connector sign-in layout, network stability, and Windows auto-updates"
        ],
        "intro": "Upgraded Bot Browser, Bot creation, and mobile Dynamic Island, plus major stability fixes."
      }
    }
  },
  {
    "version": "0.4.13",
    "date": "2026-12-15",
    "notes": {
      "zh": {
        "items": [
          "设置页搜索支持直达具体设置项，跳转后自动高亮定位",
          "在飞书等聊天工具中发送表格时排版更清晰完整",
          "修复任务投递中断后长期显示运行中无法结束的问题",
          "修复跨 Bot 投递地址失效时误发到主私聊窗口的问题",
          "修复重启后历史会话找不到原工作文件夹的问题",
          "优化云端登录状态刷新，减少偶发登录报错"
        ],
        "intro": "设置搜索更精准，修复表格展示、任务卡住与历史目录问题。"
      },
      "en": {
        "items": [
          "Settings search now jumps directly to individual options with a highlight",
          "Tables sent to Feishu and other IM channels now render cleanly",
          "Fixed delegated tasks staying stuck in a running state after a failed delivery",
          "Fixed cross-Bot messages falling back to the main DM when a target address is stale",
          "Fixed older chats losing track of their original working folder after a restart",
          "Improved cloud sign-in token refresh to reduce transient login errors"
        ],
        "intro": "Smarter Settings search, clearer IM tables, and stability fixes."
      }
    }
  },
  {
    "version": "0.4.12",
    "date": "2026-12-12",
    "notes": {
      "zh": {
        "items": [
          "修复从 0.4.9 及更早版本升级后群聊历史消息重复重放的问题",
          "清理升级残留的重复记录，恢复群聊搜索与记忆整理正常读取",
          "修复崩溃恢复时偶发丢失群聊图片与文件附件的问题"
        ],
        "intro": "紧急修复升级后群聊历史消息重复刷屏与恢复丢图的问题。",
        "sponsor": {
          "title": "ModelGo 已内置",
          "body": "一个 API Key 畅用主流顶尖模型，首充最高赠 $25。",
          "provider": "modelgo",
          "url": "https://modelgo.ai/?utm_source=dsbot&utm_medium=sponsorship&utm_content=release_notes&campaign_id=dsbot&ad_group_id=release_notes"
        }
      },
      "en": {
        "items": [
          "Fixed old group chat messages replaying after upgrading from v0.4.9 or earlier",
          "Cleaned up duplicate upgrade records so group search and memory stay clean",
          "Preserved images and file attachments during group chat crash recovery"
        ],
        "intro": "Hotfix stopping old group chat messages from replaying after upgrading and preserving recovery media.",
        "sponsor": {
          "title": "ModelGo built in",
          "body": "One API key for leading models. Up to $25 bonus on first top-up.",
          "provider": "modelgo",
          "url": "https://modelgo.ai/?utm_source=dsbot&utm_medium=sponsorship&utm_content=release_notes&campaign_id=dsbot&ad_group_id=release_notes"
        }
      }
    }
  },
  {
    "version": "0.4.11",
    "date": "2026-12-11",
    "notes": {
      "zh": {
        "items": [
          "新增 ModelGo、Step 等多家模型提供商，支持使用 SpaceXSI 订阅模型",
          "优化了插话，本地 Agent 也能立即生效",
          "聊天里的本地预览链接，点一下就能在右侧内置浏览器直接打开",
          "Alpha 测试版支持直接在线升级到正式版",
          "设置里新增自动技能与规则建议开关，不想用时可以随时关闭",
          "自动记忆和学习更精准克制，减少无用打扰",
          "修复长对话滚动闪烁、发图缩略图加载、插话耗时显示及偶现 [PASS] 气泡的问题"
        ],
        "intro": "优化插话响应、本地预览与聊天体验，支持更多模型提供商。",
        "sponsor": {
          "title": "ModelGo 已内置",
          "body": "一个 API Key 畅用主流顶尖模型，首充最高赠 $25。",
          "provider": "modelgo",
          "url": "https://modelgo.ai/?utm_source=dsbot&utm_medium=sponsorship&utm_content=release_notes&campaign_id=dsbot&ad_group_id=release_notes"
        }
      },
      "en": {
        "items": [
          "Added ModelGo, Step, and other model providers, plus SpaceXSI subscription models",
          "Improved mid-turn follow-ups so local Agents respond right away too",
          "Click local preview links in chat to open them directly in the right-side browser",
          "Alpha builds can now update directly to the matching stable release",
          "Added a Settings toggle to turn automatic skill and rule suggestions on or off",
          "Automatic memory and learning are now more accurate and less noisy",
          "Fixed long-chat scroll flicker, missing sent image thumbnails, elapsed-time resets, and stray [PASS] bubbles"
        ],
        "intro": "More model providers, faster mid-turn follow-ups, built-in local previews, and chat fixes.",
        "sponsor": {
          "title": "ModelGo built in",
          "body": "One API key for leading models. Up to $25 bonus on first top-up.",
          "provider": "modelgo",
          "url": "https://modelgo.ai/?utm_source=dsbot&utm_medium=sponsorship&utm_content=release_notes&campaign_id=dsbot&ad_group_id=release_notes"
        }
      }
    }
  },
  {
    "version": "0.4.10",
    "date": "2026-12-11",
    "notes": {
      "zh": {
        "items": [
          "新增 ModelGo、Step 等多家模型提供商，支持使用 SpaceXSI 订阅模型",
          "新增 X 连接器，登录 SpaceXSI 账号即可拉取 X 数据",
          "模型设置支持拉取模型列表与测试连接",
          "本地工具支持多账号，额度用完可自动切换",
          "新增代码模式，Bot 可通过写代码一次完成多步任务",
          "定时任务支持按计划跑脚本，有结果再通知 Bot",
          "右侧内置浏览器可直接预览本地网页，支持点选页面元素",
          "桌面端支持在右侧边栏安装第三方插件",
          "手机端支持发送文档和直接保存聊天图片",
          "置顶聊天支持拖拽排序",
          "交互卡片全新升级，审批与操作确认更统一",
          "发消息立即清空输入框，发送失败可一键重发",
          "修复偶发吞消息、切换引擎误显「例行任务开始」等多项问题"
        ],
        "intro": "新增代码模式、多家模型提供商和本地网页预览，多项体验升级。",
        "sponsor": {
          "title": "ModelGo 已内置",
          "body": "一个 API Key 畅用主流顶尖模型，首充最高赠 $25。",
          "provider": "modelgo",
          "url": "https://modelgo.ai/?utm_source=dsbot&utm_medium=sponsorship&utm_content=release_notes&campaign_id=dsbot&ad_group_id=release_notes"
        }
      },
      "en": {
        "items": [
          "Added ModelGo, Step, and other model providers, plus SpaceXSI subscription models",
          "Added the X connector — sign in with your SpaceXSI account to fetch X data",
          "Fetch model lists and test connections right in Model settings",
          "Manage multiple accounts for local CLI tools with automatic quota failover",
          "Added Code Mode so Bots can write and run code for multi-step tasks",
          "Added scheduled check scripts that only wake a Bot when something changes",
          "Preview localhost pages and pick page elements right inside the sidebar browser",
          "Install third-party sidebar plugins in the desktop app",
          "Send documents and save chat images directly on mobile",
          "Drag to reorder pinned chats",
          "Upgraded interactive cards for cleaner, more consistent approvals and confirmations",
          "Instant input clear on send with one-tap retry if sending fails",
          "Fixed occasional dropped messages, spurious routine notices on engine switches, and more"
        ],
        "intro": "Code Mode, new model providers, built-in web previews, and everyday polish.",
        "sponsor": {
          "title": "ModelGo built in",
          "body": "One API key for leading models. Up to $25 bonus on first top-up.",
          "provider": "modelgo",
          "url": "https://modelgo.ai/?utm_source=dsbot&utm_medium=sponsorship&utm_content=release_notes&campaign_id=dsbot&ad_group_id=release_notes"
        }
      }
    }
  },
  {
    "version": "0.4.9",
    "date": "2026-12-09",
    "notes": {
      "zh": {
        "items": [
          "移除输入框上方、收件箱与 Bot 互聊中的暂停确认卡片，不再遮挡聊天界面",
          "重启后若对话曾短暂挂起，再次给 Bot 发消息会自动恢复，且不重复执行旧任务"
        ],
        "intro": "紧急修复重启后弹出异常暂停卡片挡住聊天区的问题。"
      },
      "en": {
        "items": [
          "Removed paused-work confirmation cards from above the composer, Inbox, and Bot exchange view",
          "Sending a message now automatically resumes a paused Bot chat without replaying old tasks"
        ],
        "intro": "Hotfix removing unexpected pause cards blocking the chat view after restart."
      }
    }
  },
  {
    "version": "0.4.8",
    "date": "2026-12-09",
    "notes": {
      "zh": {
        "items": [
          "新增 DS Bot 账号登录，官方远控需登录使用，支持 Tailscale 与 SSH 隧道直连",
          "模型与本地 CLI 工具合并为统一切换入口，支持自动查询各工具额度",
          "右侧新增应用工作台，可并排打开画布与阅读器，鼠标侧键支持前进后退切聊",
          "群聊支持 /new-part 换段与定时消息，Bot 可经你确认后装卸插件",
          "待办与目标统一收进灵动岛，设置新增稳定版与 Alpha 更新通道",
          "修复输入框上浮、切聊空白、关右侧栏白屏与安卓频繁断连，缓存命中更高"
        ],
        "intro": "模型与本地工具统一切换，远控新增多种直连，整体更稳更快。"
      },
      "en": {
        "items": [
          "Added DS Bot account sign-in (required for the official relay), plus Tailscale, SSH tunnel, and custom relays",
          "Unified model and local CLI agent switching in one picker, with automatic quota checks",
          "Added Side App workbench (Canvas & Reader) beside chat and mouse side-button navigation",
          "Group chats now support /new-part and schedules, and Bots can manage plugins with your approval",
          "Moved todos and goals into the Dynamic Island and added Stable and Alpha update channels",
          "Fixed floating composer, blank chat views, panel glitches, and Android disconnects with better caching"
        ],
        "intro": "Unified model and CLI switching, flexible remote access, account sign-in, and stability fixes."
      }
    }
  },
  {
    "version": "0.4.7",
    "date": "2026-12-04",
    "notes": {
      "zh": {
        "items": [
          "系统托盘直接显示近期 Bot 状态与快捷操作，不切窗口也能一眼看清",
          "聊天排版升级，中文粗体更准确，引用和批注更紧凑，右侧支持音视频预览",
          "设置里可为新建 Bot 指定默认预设，对话内输入 /new-part 可随时开启干净新段",
          "侧栏显示等待耗时，折叠分组优先露出待处理 Bot，群内密钥请求自动收进私密收件箱",
          "电脑操控新增「完全权限」选项，支持关闭语音听写，外部 API 支持收发图片与文件",
          "界面响应更快更省内存，修复恢复对话报错、macOS 弹窗报错与聊天图片无法复制等问题"
        ],
        "intro": "更稳更快，新增托盘状态、排版升级与多项体验改进。"
      },
      "en": {
        "items": [
          "System tray now shows recent Bot status and quick actions at a glance",
          "Richer Markdown typography, compact quote chips, and right-panel video and audio preview",
          "Set a default agent preset for new Bots in Settings, or type /new-part for a fresh part",
          "Sidebar shows wait times, collapsed groups surface alerts first, and group secrets go to the private Inbox",
          "Added Full access to Computer use permissions, a dictation toggle, and API image and file attachments",
          "Faster UI and lower memory use, plus fixes for chat resume failures, macOS error popups, and copying chat images"
        ],
        "intro": "Faster and steadier, with tray Bot status, richer Markdown, and cleaner controls."
      }
    }
  },
  {
    "version": "0.4.6",
    "date": "2026-12-03",
    "notes": {
      "zh": {
        "items": [
          "桌面端提速与宿主低内存：全面优化桌面端冷启动、代码分包、渲染与切聊响应速度；宿主自动卸载空闲会话显著降低长驻内存占用",
          "多项目文件夹支持：单个 Bot 与群聊支持配置多个项目文件夹协同工作",
          "本地 Agent 配额按需查看：在「设置 → 本地 Agent」支持按需查看与手动刷新配额（首接 Antigravity，带缓存不后台轮询）",
          "经典会话追踪与归档预览：新增经典会话多标签、提示词追踪、子代理切换与底部统计，归档设置新增不活跃经典会话候选预览",
          "自动记忆复盘与内置技能目录：支持为自动记忆复盘单独选择模型或关闭，并新增可选启用的内置验证技能目录",
          "群协作、委派与上下文可靠性加固：群详情新增只读委派状态与等待起始时间；修复 429 限流或同级暂停导致的委派卡住、孤立 tool_use 400 报错、群回复泄漏思考标签与内容拦截后的干净换段恢复",
          "安全、隐私与桌面运行时加固：全面收紧宿主、外部 API、密钥与符号链接边界，拦截隐私 Bot 经 IM 发起的隐私审批，加固微信 SSRF、本地 MCP 防 DNS 重绑定与桌面代理桥接",
          "IM、连接器与本地 CLI 体验优化：长 IM 目标菜单支持滚动搜索；新增 Slack 瞬时 5xx/限流自动重试；修复 Telegram 链接参数、IMAP 纯 HTML 邮件正文、Codex 代理绕过与 MCP 重试重复弹提问卡，以及 macOS 设置遮罩与 Windows 插件标题栏细节"
        ],
        "intro": "大幅优化桌面端启动、切聊天与宿主内存占用，新增 Bot/群多项目文件夹、本地 Agent 配额按需查看、经典会话追踪与自动记忆复盘设置，并集中加固委派协作、上下文换段与安全隐私边界。"
      },
      "en": {
        "items": [
          "Faster Desktop & Lower Host Memory: optimized cold startup, bundle splitting, rendering, and chat switching, while automatically unloading idle team sessions in the host pool to cut memory footprint",
          "Multiple Project Folders: Bots and group chats can now be configured with multiple project folders at once",
          "On-Demand Local Agent Quotas: inspect and manually refresh local CLI agent quotas under Settings → Local agents (starting with Antigravity) with TTL caching and zero background polling",
          "Classic Session Trace & Archive Preview: added Classic session tabs, prompt trace inspection, subagent selector, footer stats, and an off-by-default preview of inactive Classic sessions in Archived settings",
          "Memory Review Controls & Built-in Catalog Skills: configure a dedicated model or disable automatic memory review, and enable optional built-in Catalog skills for verified work",
          "Delegation, Compaction & Recovery Reliability: added read-only group delegation status and wait start timestamps; fixed delegation stalls under 429/paused siblings, orphan tool_use 400 recovery, reasoning-tag leaks in group replies, and clean-part recovery after content blocks",
          "Security, Privacy & Desktop Runtime Hardening: tightened host, External API, secret, and symlink guards; blocked Private Bot privacy approvals over IM; hardened Weixin SSRF, loopback MCP DNS-rebinding protection, GIT_CONFIG_* isolation, and desktop proxy-bridge framing",
          "IM, Connectors & Local CLI Polish: scrollable searchable IM target menus, Slack transient 5xx/rate-limit retries, Telegram link query and IMAP HTML mail fixes, Codex proxy bypass and MCP ask_user deduplication, plus macOS Settings scrim and Windows plugin caption fixes"
        ],
        "intro": "Faster desktop startup, rendering, and lower host memory usage, plus multi-project folders for Bots and groups, on-demand local agent quota probing, Classic session trace inspection, automatic memory review controls, and major delegation, compaction, and security hardening."
      }
    }
  },
  {
    "version": "0.4.5",
    "date": "2026-12-01",
    "notes": {
      "zh": {
        "items": [
          "精简异步协作架构：下线同 Bot 后台任务与运行中「转到后台」（桌面端、插件版与手机端同步收敛，已有历史记录升级后只读归档保留）；Bot 忙碌时直接排队或插话，跨 Bot 委派、群聊协作与耗时命令后台运行保持不变，底层升级为水平触发对账与瞬时失败重试",
          "核心稳定性与崩溃修复：防止取消任务或迟到结果写坏会话并扩展损坏会话自动修复（含旧版受影响会话）；为聊天卡片、消息与浮层加上逐层错误隔离彻底杜绝整窗白屏；解决群里同时 @ 多个 Bot 共享服务商卡死与重启死循环",
          "升级安全与同机锁保护：应用内插件更新改为事务化回滚避免取消或失败导致插件消失；加固 Windows 静默更新自动恢复与 macOS Mach-O UUID；同机接管团队锁前校验原进程身份，避免主进程短暂卡顿时被只读副窗误抢锁",
          "结构化历史档案升级：read_own_chat 与会话索引升级为多维检索档案，支持按工具调用、文件历史、报错反查、按段翻页与超长消息续读，同时保持换段无感",
          "启动、运行时与缓存性能全面提速：消除启动期同步磁盘 I/O 并引入 SQLite WAL 检查点、用量增量扫描、异步主日志、外部 API 异步审计、归档会话内存释放与更稳的 Prompt Cache 复用",
          "本地 CLI Agent 体验增强：面向工具数受限的 ACP 客户端新增渐进式 MCP 工具披露；加固 ACP 模型发现与思考强度保留；修复 Claude Code 等待工具调用超时、Codex 群聊工具与 MCP 刷新，并补齐 Windows Antigravity 与 Grok CLI 登录态识别",
          "桌面端界面与体验打磨：macOS 应用菜单恢复标准「退出（⌘Q）」；统一三栏顶部 52px 视觉基线与标签溢出；聊天内直接展示交付图片并修复多处本地 Markdown 图片显示；用量与服务商页换用官方品牌图标，修复设置切页闪白、改名后 @ 关联、底部自动跟随与关闭预览后恢复收起侧栏",
          "连接器、IM 与安全加固：修复 Bot 误自称 lead 的身份上下文问题；加固 OAuth 刷新竞争、远程 MCP 会话失效恢复、遥测与诊断凭证脱敏、IM 文件/图片投递与 Windows 短路径兼容"
        ],
        "intro": "重点修复多项稳定性问题（会话损坏恢复、聊天卡片整窗白屏、多 Bot 并发卡死与升级安全），简化单 Bot 并发与异步协调架构，升级结构化历史档案，并全面优化启动速度、本地 CLI 与桌面界面细节。"
      },
      "en": {
        "items": [
          "Simplified Async & Concurrency Model: retired per-Bot background task sessions and foreground-to-background switching across desktop, plugin, and mobile (legacy records remain archived read-only); busy Bots now simply queue or steer while multi-Bot delegation, group collaboration, and long-running shell jobs stay intact, backed by a level-triggered reconciler and hardened transient failure retries",
          "Critical Stability Fixes: prevented out-of-turn tool/result writes from corrupting sessions and expanded automated session repair (including legacy affected sessions); isolated chat cards, posts, and docks behind granular ErrorBoundaries to stop white screens; resolved multi-Bot shared-provider hangs and restart resume loops",
          "Update Safety & Same-Host Lock Guard: transactional plugin update rollback so cancelled/failed updates never remove DS Bot; hardened Windows update auto-recovery and unique macOS Mach-O UUIDs; same-host process identity checks before reclaiming state.lock",
          "Structured Multi-Mode History Archive: upgraded read_own_chat and chat-index with structured filters, tool/file history, error lookup, part pagination, and long-message continuation",
          "Startup, Runtime & Cache Performance: eliminated synchronous startup disk I/O, added SQLite WAL checkpoints, incremental usage scanning, async main.log, async external API audit I/O, archived Session cleanup, and stronger Prompt Cache affinity",
          "Local CLI Agent Improvements: progressive MCP tool disclosure for schema-capped ACP clients, hardened ACP model/effort discovery, Claude Code pending-tool turn liveness, Codex MCP refresh & group progress, plus Windows Antigravity and Grok CLI sign-in detection",
          "Desktop UI & macOS Polish: restored standard macOS Quit (⌘Q) menu item, aligned three-column 52px top chrome, rendered delivered & local Markdown images reliably everywhere, switched to official vendor logos, and fixed settings white flash, tail-follow, and sidebar restore after previews",
          "Connectors, IM & Security Hardening: fixed Bots introducing themselves as \"lead\", hardened OAuth refresh epochs, remote MCP session recovery, diagnostics credential redaction, IM file/image delivery, and Windows short-path handling"
        ],
        "intro": "Major stability and architecture cleanup release: retires per-Bot background tasks in favor of cleaner queueing and multi-Bot delegation, fixes session corruption, white screens, multi-Bot hangs, and update safety, and brings a structured history archive plus startup/runtime speedups."
      }
    }
  },
  {
    "version": "0.4.3",
    "date": "2026-11-29",
    "notes": {
      "zh": {
        "items": [
          "全新设置与模型管理：按服务商独立编辑模型全字段、上下文窗口预设、排序与重试策略；新增顶层账号页、统一联网搜索设置、默认折叠的引擎诊断与插件清单，以及只读窗口保护",
          "右侧工作区全面升级：支持文件树全文搜索、多标签预览、超大代码文件虚拟化浏览、终端多 Shell 选择/重命名/清空回滚与自动跟随字号、一键用本机编辑器打开与原生拖出文件",
          "对话与输入框体验对齐：支持附件即选即传与进度重试、运行态回车排队/插话切换、流式 Markdown 线性化与公式复制还原 LaTeX、代码高亮与折叠差异卡片、图片灯箱以及跨换段表情回应延续",
          "启动与长会话性能优化：修复 macOS 升级后启动白屏与浮窗隐藏 Dock 图标，首屏加载体积近乎减半，支持推送游标续接，显著提升超长会话滚动与流式重绘性能",
          "系统代理与风险自动审批：新增桌面端系统代理（HTTP/SOCKS/PAC）与绕过规则配置，升级风险驱动自动审批 V2 并增强敏感凭证脱敏",
          "手机端与本地 CLI 增强：Android 支持应用内预览 Markdown、HTML 与 Word（.docx）文件；新增 Grok CLI 思考强度与本地 CLI 上下文统计",
          "修复大量稳定性问题：涵盖 Windows 静默更新回滚备份与右侧栏布局、Claude/ACP 回合挂起、飞书/Gmail 连接诊断、定时任务重试与隐私拦截边界"
        ],
        "intro": "全新设置与模型管理、全面升级的右侧工作区、对话与输入框体验对齐，并大幅优化启动、流式渲染与长会话性能。"
      },
      "en": {
        "items": [
          "Redesigned Settings & Models: edit every model field, context-window presets, ordering, and retry policy per provider; added a top-level Account page, unified Web search settings, collapsed Engine diagnostics & runtime plugin list, and read-only window guards",
          "Upgraded Workspace Right Panel: workspace search, multi-tab file preview, virtualized large code viewing, terminal shell picker/rename/scrollback clear/font-size sync, Open in App, native drag-out, and Excel/Office hints",
          "Conversation & Composer Parity: eager attachment upload with progress and retry, configurable Enter-while-running (Queue/Steer), linearized streaming Markdown with LaTeX copy restore, highlighted Myers hunk diffs, image lightbox, and rollover-safe reactions",
          "Startup & Long-Session Performance: fixed macOS post-upgrade blank launch and Dock icon hiding, nearly halved initial bundle size, added resumable feed cursors, and sped up long-session scrolling and streaming rendering",
          "System Proxy & Risk-Based Auto-Approval: added HTTP/SOCKS/PAC proxy settings with bypass rules, plus Risk-Based Auto-Approval V2 with stronger credential redaction",
          "Mobile & Local CLI Upgrades: Android in-app preview for Markdown, HTML, and Word (.docx) files; Grok CLI thinking effort and persisted local CLI context-window stats",
          "Stability & Bug Fixes: fixes for Windows silent-update recovery and right-panel layout, Claude/ACP turn hangs, Feishu/Gmail diagnostics, scheduled turn retries, and privacy guard boundaries"
        ],
        "intro": "Redesigned Settings and Models, an upgraded Workspace Right Panel, full conversation and composer parity, plus major startup and long-session performance gains."
      }
    }
  },
  {
    "version": "0.4.2",
    "date": "2026-11-28",
    "notes": {
      "zh": {
        "items": [
          "优化 ChatGPT 订阅 Prompt Cache 命中率与思考强度切换：保留系统提示词缓存前缀、透传会话亲和头、支持多步工具调用保留加密推理，并可选择和记住推理思考强度",
          "新增 macOS 应用内原地自动更新（SHA-256 校验与原子替换），无需每次手动下载 DMG",
          "增强网页读取：新增自动抓取模式，直连失败或遇到动态渲染页时自动回退到隔离浏览器渲染",
          "修复会话偶发无法输入与焦点抢占问题，并新增失控循环/重复重试可见暂停护栏，避免异常卡死消耗额度",
          "修复桌面端账号菜单无法打开定时任务的问题，支持一键开启定时任务",
          "全面修复窄宽卡片与设置行字体挤压、开关裁切和宽度溢出，支持弹窗打开时拖动窗口，并优化 Bot 侧边栏收起/展开动效",
          "修复外部浏览器插件侧边栏状态判断、从内置插件目录移除 Ego Lite，并修复 DSH 插件态启动报错与退出时 SQLite 句柄竞态"
        ],
        "intro": "重点提升 ChatGPT 订阅体验、macOS 原地自动更新与网页读取成功率，并修复输入框锁死、防死循环耗额度、定时任务入口与多处界面细节。"
      },
      "en": {
        "items": [
          "Improved ChatGPT subscription prompt cache hit rates and added selectable, persisted reasoning effort levels across Bot settings and the model switcher",
          "Added macOS in-place auto-update with SHA-256 verification and atomic app replacement so macOS users no longer need to manually re-download DMGs",
          "Added automatic web-fetch mode with an isolated, SSRF-guarded browser fallback for JS-heavy and anti-bot pages",
          "Fixed composer input locks and focus stealing, and added visible pause guards with resume controls to prevent runaway tool loops and retry storms from burning quota",
          "Fixed desktop Scheduled Tasks failing to open from the account menu and added one-click schedule enablement",
          "Fixed narrow settings/switch label squeezing and layout overflows, kept the top window drag strip active while modals are open, and smoothed Bot sidebar collapse/expand motion",
          "Fixed external browser plugin sidebar status detection, removed Ego Lite from the built-in catalog, and fixed DSH plugin-host startup crashes and SQLite shutdown handle races"
        ],
        "intro": "Improves ChatGPT subscription caching and reasoning effort, adds macOS in-place auto-updates and resilient web fetching, and fixes input locks, runaway loop protection, scheduled tasks, and UI polish."
      }
    }
  },
  {
    "version": "0.4.1",
    "date": "2026-11-27",
    "notes": {
      "zh": {
        "items": [
          "修复 Bot 私聊误显示底层工具调用卡片（如 MCP、命令等）和压缩分隔条的问题，保留经典模式完整工具卡片与历史电脑截图显示",
          "优化 Bot 活动状态行：静息态保持简洁，鼠标悬停或触屏点按时平滑浮现「转到后台」操作",
          "修复单个 Bot 详情页关闭邮箱连接器后开关回弹的问题，关闭后同时隐藏该 Bot 的邮件工具"
        ],
        "intro": "快速热修：恢复 Bot 私聊清爽体验，优化进行中状态栏并修复邮箱连接器开关。"
      },
      "en": {
        "items": [
          "Fixed Bot private chats showing raw tool call cards (such as MCP and shell tools) and compaction bars, while keeping persisted computer-use screenshots and full Classic Agent tool cards",
          "Refined the Bot activity row to stay quiet at rest and reveal the borderless Move to background action on hover, focus, or touch tap",
          "Fixed the per-Bot Mailbox switch bouncing back on and ensured turning Mailbox off removes mail tools for that Bot"
        ],
        "intro": "A quick hotfix restoring clean Bot private chats, refining the activity row, and fixing the per-Bot Mailbox toggle."
      }
    }
  },
  {
    "version": "0.4.0",
    "date": "2026-11-27",
    "notes": {
      "zh": {
        "items": [
          "全新独立桌面端：更轻更快、大幅降低 CPU 与内存消耗，新增 Fei 主题、双色自动配色、VS Code 主题导入与自定义样式",
          "统一收件箱：所有 Bot 和群聊的待批准、待回答、未读消息集中处理",
          "全新 20 款动态形象：桌面和手机同步显示每个 Bot 当前状态，支持自定义群头像",
          "Bot 插件与安全分级：新增插件市场与四级权限安全模型",
          "隐私与安全升级：默认拦截底层遥测，隐私 Bot 断网保护更安全；新增原子存盘防断电丢数据",
          "自动审查与权限升级：可选审查模型自动把关审批，支持多文件夹授权与单 Bot 独立预设",
          "统一外部 API：本机开放 MCP、OpenAI 兼容接口和 CLI，支持外部 Agent 调用，彻底打通工作流",
          "协作与上下文重构：群聊与消息结构重构，上下文支持工具结果召回且更稳命中缓存，并可选开启代码模式编排多工具",
          "账号、密钥与快捷键：支持 ChatGPT 登录、同 CLI 多账号、1Password（op://）与多行密钥、全局自定义快捷键",
          "浏览器增强：新增可热切换的浏览器插件（目前可选 Ego Lite 浏览器、Playwright MCP、Chrome DevTools MCP），优化 Cookie 导入并支持 macOS Safari 批量导入",
          "手机端升级：Android 支持应用内自动更新、原生通知与完整用量看板；对话内支持直接查看交互卡片、保留输入内容与回车发送",
          "更多体验与修复：关于页新增自动更新开关与更新日志弹窗，并修复大量 IM、本地 CLI 与稳定性问题"
        ],
        "intro": "全新自写桌面前端、统一收件箱、Bot 插件与全新 Bot 形象上线，安全与隐私升级，更轻、更稳、更开放。"
      },
      "en": {
        "items": [
          "Native desktop frontend: lighter and faster with much lower CPU and memory usage, plus the Fei theme, 2-color themes, VS Code theme import, and custom CSS",
          "Unified Inbox: handle pending approvals, unanswered questions, and unread messages across all Bots and groups in one view",
          "20 new live avatars: see each Bot's current status at a glance across desktop and phone, plus custom group avatars",
          "Bot Plugins & security tiers: new plugin catalog with a 4-tier permission and security model",
          "Privacy & durability: blocks underlying telemetry by default with fail-closed offline protection for private Bots, plus atomic saves against power loss",
          "Auto Review & permissions: optional review model for approvals, multi-folder access, and per-Bot Agent presets",
          "Unified External API: local MCP, OpenAI-compatible API, and CLI so external Agents can plug right into your workflow",
          "Coordination & context overhaul: cleaner group and message coordination, tool-output recall with steadier prompt caching, and opt-in Code Mode",
          "Accounts, Secrets & shortcuts: Sign in with ChatGPT, multiple profiles per local CLI, 1Password (op://) and multiline secrets, and customizable shortcuts",
          "Browser upgrades: hot-swappable browser plugins (Ego Lite Browser, Playwright MCP, Chrome DevTools MCP) plus improved batch Cookie import with macOS Safari support",
          "Phone upgrades: Android in-app auto-update, native notifications, and full Usage dashboard, plus inline interactive cards, saved drafts, and Enter-to-send",
          "Polish & fixes: automatic updates toggle and in-app What's New dialog in About, plus stability fixes across IM platforms and local CLIs"
        ],
        "intro": "A native DS Bot desktop frontend, unified Inbox, Bot Plugins, redesigned live avatars, and stronger privacy — lighter, steadier, and more open."
      }
    }
  },
  {
    "version": "0.3.10",
    "date": "2026-11-22",
    "notes": {
      "zh": {
        "items": [
          "设置新增概览页和 ⌘K / Ctrl+K 搜索，一键找设置、Bot 和模型",
          "新增功能包，MCP 和技能支持按需加载，对话更轻量",
          "微信、飞书等 IM 群聊现在可以直接回复提问和表单卡片",
          "Bot 回归单一连续对话，上下文自动换段，并行活交给后台任务",
          "侧栏直接显示待批准和待回答提醒，状态一眼看清",
          "修复模型选择器崩溃，弹窗各自隔离，单个报错不再卡死界面"
        ],
        "intro": "设置全新改版，整体更稳更快。"
      },
      "en": {
        "items": [
          "New Settings overview and ⌘K / Ctrl+K search for settings, Bots, and models",
          "Feature packs load MCP servers and skills on demand to keep chats lighter",
          "Question, form, and multi-select cards now work right inside IM group chats",
          "Every Bot is back to one continuous chat with automatic rollover and background tasks",
          "Sidebar rows now show pending approval and question badges at a glance",
          "Fixed the model picker crash and isolated dialogs so one error never freezes the app"
        ],
        "intro": "A cleaner Settings home and a steadier team overall."
      }
    }
  },
  {
    "version": "0.3.9",
    "date": "2026-11-21",
    "notes": {
      "zh": {
        "items": [
          "新增 Bot 异步后台任务，慢活自动转后台，顶部灵动岛随时看进度",
          "新增网页版手机远控，任意浏览器都能加密控制你的 Bot 团队",
          "可选开启 DeepSeek 官方搜索、文档识别与语音听写朗读",
          "新增本机 MCP 访问，允许本机其他 Agent 直接调用你的团队",
          "没发出去的消息和附件自动保留，切换对话或换段不再丢失",
          "大幅优化启动速度、长对话打字流畅度与用量查询性能"
        ]
      },
      "en": {
        "items": [
          "Background tasks keep slow work moving while Dynamic Island shows live progress",
          "Web remote lets you control your Bot team from any browser over an encrypted link",
          "Opt-in DeepSeek Search, document reading, voice dictation, and reply read-aloud",
          "Local MCP access lets other agents on your computer reach your Bots",
          "Unsent drafts and attachments now stay with each chat across switches",
          "Faster startup, smoother typing in long chats, and quicker Usage and search"
        ]
      }
    }
  },
  {
    "version": "0.3.8",
    "date": "2026-11-16",
    "notes": {
      "zh": {
        "items": [
          "新增 Antigravity 等 25 个本地编程 CLI 支持，自动桥接 MCP",
          "新增群聊任务看板、共用待办、群搜索与成员改动文件审阅",
          "选中聊天文字可直接引用或批注，长回复新增阅读进度胶囊",
          "新增界面动效三档与空闲自动暂停，桌面端 CPU 占用明显下降",
          "密钥支持口令加密保存，手机端支持保存 Bot 交付的文件"
        ]
      },
      "en": {
        "items": [
          "Added 25 more local coding CLIs including Antigravity with automatic MCP bridging",
          "Added group task board, shared to-dos, group search, and member diff reviews",
          "Select chat text to quote or annotate, plus a reading pill for long replies",
          "Added Interface motion presets and idle animation pause to cut CPU use",
          "Optional passphrase encryption for Secrets and file saving on the phone app"
        ]
      }
    }
  },
  {
    "version": "0.3.6",
    "date": "2026-11-12",
    "notes": {
      "zh": {
        "items": [
          "修复 Android 手机端切换 Bot、群聊或打开记忆页时的闪退问题",
          "Android 安装包补齐 v1 / v2 / v3 签名，首次安装识别更顺畅",
          "修复手机端气泡、卡片、代码间距与照片预览等多处显示细节"
        ]
      },
      "en": {
        "items": [
          "Fixed Android crashes when switching chats, tapping banners, or opening Memory",
          "Signed the Android APK with v1, v2, and v3 schemes for smooth first-time installs",
          "Polished chat bubbles, cards, inline code spacing, and photo previews on mobile"
        ]
      }
    }
  },
  {
    "version": "0.3.5",
    "date": "2026-11-11",
    "notes": {
      "zh": {
        "items": [
          "上线 Android 手机 App 测试版，扫码配对即可端到端加密控制团队",
          "新增繁体中文、日、韩、西、法、德六种界面语言",
          "群聊和 Bot 间消息改走可靠账本，重启也不再丢失未完成的回复",
          "已回答或关闭的卡片留在对话原处收起，不再一直挡在输入框上方"
        ]
      },
      "en": {
        "items": [
          "Launched the Android phone app (beta) with end-to-end encrypted QR pairing",
          "Added six interface languages: Traditional Chinese, Japanese, Korean, Spanish, French, and German",
          "Group and Bot-to-Bot messages now run on a durable ledger that survives restarts",
          "Settled cards fold neatly in place instead of staying pinned above the composer"
        ]
      }
    }
  },
  {
    "version": "0.3.2",
    "date": "2026-11-09",
    "notes": {
      "zh": {
        "items": [
          "侧栏支持分组与拖拽整理，团队再多也能井井有条",
          "记忆系统升级分层与每日自动整理，支持置顶、到期日和一键撤销",
          "macOS 桌面端改用无标题栏设计配侧栏毛玻璃，设置合为双栏窗口",
          "模型和本地 Agent 合进同一选择器，修复 Windows 电脑操控与 CLI 启动问题"
        ]
      },
      "en": {
        "items": [
          "Added collapsible sidebar sections with drag-and-drop organization",
          "Upgraded Memory with topic layers, pins, expiry dates, and daily tidy with undo",
          "Frameless macOS window with sidebar vibrancy and a unified two-column Settings view",
          "Combined models and local CLIs in one picker and fixed Windows Computer use startup"
        ]
      }
    }
  },
  {
    "version": "0.3.1",
    "date": "2026-11-07",
    "notes": {
      "zh": {
        "items": [
          "修复打开「本地 Agent」设置后其他弹窗无法打开的问题",
          "更新 Docker 镜像内置的 DeepSeek Harness 版本"
        ]
      },
      "en": {
        "items": [
          "Fixed dialogs failing to open after visiting Settings → Local agents",
          "Updated the DeepSeek Harness runtime bundled in the Docker image"
        ]
      }
    }
  },
  {
    "version": "0.3.0",
    "date": "2026-11-07",
    "notes": {
      "zh": {
        "items": [
          "新增电脑操控，Bot 可在授权范围内操作桌面应用，你随时可接管",
          "支持接入微信、飞书、钉钉、企业微信、QQ、Telegram、Discord 与 Slack",
          "新增连接器目录，一键登录连接邮箱和常用外部服务",
          "支持把 Claude Code、Codex、Devin 等本地编程 CLI 直接当 Bot 用"
        ]
      },
      "en": {
        "items": [
          "Added Computer use so Bots can operate approved desktop apps with instant takeover",
          "Connect Bots to WeChat, Feishu, DingTalk, WeCom, QQ, Telegram, Discord, and Slack",
          "Added a Connectors catalog with one-step sign-in for mailboxes and external services",
          "Run local coding CLIs like Claude Code, Codex, and Devin right alongside your Bots"
        ]
      }
    }
  },
  {
    "version": "0.2.7",
    "date": "2026-11-03",
    "notes": {
      "zh": {
        "items": [
          "新增群聊目标，群管理员可分阶段派活并逐段验收",
          "桌面端新增启动窗口，首次选文件夹和导入团队都在应用内完成",
          "记忆支持变更历史与单条撤销，设置可指定新 Bot 默认模型",
          "修复群聊漏回、Office 预览打不开以及界面细节问题"
        ]
      },
      "en": {
        "items": [
          "Added Group goals so the admin can split work into checked stages",
          "Added an in-app start window with built-in folder picking and team import",
          "Added Memory history with single-change undo and a default model for new Bots",
          "Fixed group reply misses, Office document previews, and layout polish"
        ]
      }
    }
  },
  {
    "version": "0.2.6",
    "date": "2026-11-02",
    "notes": {
      "zh": {
        "items": [
          "修复早期版本导入的团队中群聊打不开的问题，启动时自动补齐缺失会话"
        ]
      },
      "en": {
        "items": [
          "Fixed imported group chats failing to open by restoring missing sessions on startup"
        ]
      }
    }
  },
  {
    "version": "0.2.5",
    "date": "2026-11-01",
    "notes": {
      "zh": {
        "items": [
          "桌面端与安装包统一更名为 DS Bot，原有团队和设置无缝保留",
          "群聊取消接力次数上限，被点到的成员同时开工并汇总结果",
          "私聊中途插话马上送达，修复 30 多项消息、记忆与桌面体验问题"
        ]
      },
      "en": {
        "items": [
          "Unified desktop branding as DS Bot while keeping all existing teams and settings",
          "Removed the group relay limit and let mentioned members work in parallel",
          "Mid-turn messages reach Bots right away, plus over 30 stability fixes"
        ]
      }
    }
  },
  {
    "version": "0.2.4",
    "date": "2026-10-29",
    "notes": {
      "zh": {
        "items": [
          "新增隐私 Bot，文件夹、记忆与聊天对外隔离，分享须经你批准",
          "新增 Word、PowerPoint、Excel 文档读写与检查能力",
          "侧栏支持自由拖宽或收起为头像窄栏，群聊新增「全部停止」"
        ]
      },
      "en": {
        "items": [
          "Added private Bots with isolated folders, memory, and approval-gated sharing",
          "Bots can now read, inspect, and edit Word, PowerPoint, and Excel documents",
          "Resizable sidebar with avatar-rail collapse and a Stop all button for groups"
        ]
      }
    }
  },
  {
    "version": "0.2.3",
    "date": "2026-10-27",
    "notes": {
      "zh": {
        "items": [
          "新增系统托盘，关掉窗口后 Bot 依然在后台继续干活",
          "新增头像库，可批量导入照片给任意 Bot 复用",
          "新增浏览器交接卡，需要登录或付款时在聊天里一键接管"
        ]
      },
      "en": {
        "items": [
          "Added system tray support so Bots keep working after you close the window",
          "Added an avatar library to import and reuse custom photos across Bots",
          "Added browser handoff cards to take over sign-ins and payments from chat"
        ]
      }
    }
  },
  {
    "version": "0.2.2",
    "date": "2026-10-25",
    "notes": {
      "zh": {
        "items": [
          "新增 Bot 浏览器和桌面浏览器面板，保留登录态，敏感操作须你批准",
          "支持 /side 侧边对话，以及在菜单中打开终端和文件树",
          "关于页新增手动检查更新，修复重启后委派结果丢失问题"
        ]
      },
      "en": {
        "items": [
          "Added per-Bot browsers and a desktop browser panel with approval-gated actions",
          "Updated /side for side chats alongside quick terminal and file-tree access",
          "Added update checks in About and fixed delegated results across restarts"
        ]
      }
    }
  },
  {
    "version": "0.2.1",
    "date": "2026-10-23",
    "notes": {
      "zh": {
        "items": [
          "新增 Linux 桌面应用，提供 AppImage 和 deb 安装包",
          "新增 /btw 顺手插问、消息布局宽度调节与平铺模式",
          "Bot 回复支持展示图表、计算器和自定义交互视图"
        ]
      },
      "en": {
        "items": [
          "Added the Linux desktop app as both AppImage and deb packages",
          "Added /btw side questions, bubble width sliders, and a flat message layout",
          "Bots can now render charts, calculators, and custom views inside replies"
        ]
      }
    }
  },
  {
    "version": "0.2.0",
    "date": "2026-10-21",
    "notes": {
      "zh": {
        "items": [
          "发布 Windows 与 macOS 桌面应用，支持首次引导与导入旧团队",
          "新增应用更新提醒与后台下载、群聊专属记忆和视图卡片"
        ]
      },
      "en": {
        "items": [
          "Launched the Windows and macOS desktop app with first-run setup and team import",
          "Added app update checks, group-only memory, and interactive view cards"
        ]
      }
    }
  },
  {
    "version": "0.1.7",
    "date": "2026-10-16",
    "notes": {
      "zh": {
        "items": [
          "新增 Docker 镜像，方便部署到 NAS 或常开服务器",
          "Bot 互相可见工作状态，交接任务等齐结果再汇总答复"
        ]
      },
      "en": {
        "items": [
          "Added a Docker image for NAS and always-on servers",
          "Bots see each other's status and wait for all delegated results before replying"
        ]
      }
    }
  },
  {
    "version": "0.1.6",
    "date": "2026-10-15",
    "notes": {
      "zh": {
        "items": [
          "新增群聊统一权限开关，群内协作支持实时同步进度"
        ]
      },
      "en": {
        "items": [
          "Added unified group permissions and live progress updates during group work"
        ]
      }
    }
  },
  {
    "version": "0.1.5",
    "date": "2026-10-13",
    "notes": {
      "zh": {
        "items": [
          "支持为 Bot 和群聊指定工作文件夹，修复交付文件卡片显示问题"
        ]
      },
      "en": {
        "items": [
          "Added custom working folders for Bots and groups, plus deliverable card fixes"
        ]
      }
    }
  },
  {
    "version": "0.1.4",
    "date": "2026-10-13",
    "notes": {
      "zh": {
        "items": [
          "新增共享能力管理、重启后工作自动恢复、审批角标和群聊 @ 分工"
        ]
      },
      "en": {
        "items": [
          "Added shared capabilities, automatic work recovery, approval badges, and @ handoffs"
        ]
      }
    }
  },
  {
    "version": "0.1.3",
    "date": "2026-10-12",
    "notes": {
      "zh": {
        "items": [
          "新增 @ 提及列表、聊天引用，Bot 工作中也能及时收到新消息"
        ]
      },
      "en": {
        "items": [
          "Added @ mention autocomplete, chat references, and live delivery to busy Bots"
        ]
      }
    }
  },
  {
    "version": "0.1.2",
    "date": "2026-10-11",
    "notes": {
      "zh": {
        "items": [
          "新增「关于 DS Bot」页面，可查看版本并手动检查更新"
        ]
      },
      "en": {
        "items": [
          "Added the About DS Bot page with version info and update checks"
        ]
      }
    }
  },
  {
    "version": "0.1.1",
    "date": "2026-10-11",
    "notes": {
      "zh": {
        "items": [
          "支持按 Bot 设置思考强度与权限档位，接入本地语音识别"
        ]
      },
      "en": {
        "items": [
          "Added per-Bot thinking levels, permission presets, and local voice input"
        ]
      }
    }
  },
  {
    "version": "0.1.0",
    "date": "2026-10-10",
    "notes": {
      "zh": {
        "items": [
          "DS Bot 首个公开预览版，带来 Bot 团队、群聊、记忆、定时任务与密钥卡"
        ]
      },
      "en": {
        "items": [
          "First public preview with Bot teams, group chats, memory, schedules, and secret cards"
        ]
      }
    }
  }
]
