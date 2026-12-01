// Dictionary for the pages that carry page-level slots but no chat dictionary:
// contacts, guide and download. The shell catalogue (system-locale-catalog.mjs)
// already covers the shared shell; these keys are page-prefixed and are loaded
// only for the three pages listed in PAGE_MESSAGE_PAGES (pages.js).
// zh values are the shipped markup text, en is the system-language rendering.
export const PAGE_MESSAGES = Object.freeze({
  // Shared by more than one of the three pages.
  "common.close": ["关闭", "Close"],
  "common.auth.sign_in": ["登录", "Sign in"],
  "common.auth.username": ["用户名", "Username"],
  "common.auth.password": ["密码", "Password"],

  // /contacts
  "contacts.page_title": ["联系人 · FlyBot", "Contacts · FlyBot"],
  "contacts.heading": ["联系人", "Contacts"],
  "contacts.add": ["添加联系人", "Add contact"],
  "contacts.search": ["搜索联系人", "Search contacts"],
  "contacts.tabs": ["联系人列表", "Contact list"],
  "contacts.tab_accepted": ["联系人", "Contacts"],
  "contacts.tab_pending": ["申请", "Requests"],
  "contacts.section": ["联系人", "Contacts"],
  "contacts.loading": ["正在加载联系人…", "Loading contacts…"],
  "contacts.retry": ["重试", "Retry"],
  "contacts.members": ["工作区成员", "Workspace members"],
  "contacts.username": ["对方的用户名", "Their username"],
  "contacts.username_hint": ["@用户名", "@username"],
  "contacts.find": ["查找", "Find"],
  "contacts.send_request": ["发送申请", "Send request"],

  // /guide
  "guide.page_title": ["功能指引 · FlyBot", "Feature guide · FlyBot"],
  "guide.heading": ["功能指引", "Feature guide"],
  "guide.search_label": ["搜索功能指引", "Search the guide"],
  "guide.search_placeholder": ["搜索功能，例如：添加成员", "Search features, for example: add a member"],
  "guide.view_toggle": ["列表或图谱", "List or graph"],
  "guide.view_list_title": ["列表视图", "List view"],
  "guide.view_list": ["列表", "List"],
  "guide.view_graph_title": ["图谱视图暂不可用", "Graph view is not available yet"],
  "guide.view_graph": ["图谱", "Graph"],
  "guide.note": ["查看功能入口和使用说明。", "Find where each feature lives and how to use it."],
  "guide.categories": ["功能分类", "Feature categories"],
  "guide.empty": ["没有匹配的指引。", "No matching guidance."],
  "guide.path_label": ["操作路径", "Where to find it"],
  "guide.action": ["去这里", "Go there"],

  // /download
  "download.page_title": ["下载 · FlyBot", "Download · FlyBot"],
  "download.heading": ["下载", "Download"],
  "download.lead": ["通过浏览器使用 FlyBot，并按需添加到主屏幕。",
    "Use FlyBot in your browser, and add it to your home screen if you like."],
  "download.platform_label": ["当前平台：", "This platform: "],
  "download.platform_unknown": ["未知平台", "Unknown platform"],
  "download.platform_note": ["（按浏览器信息识别，不是服务端上报）。",
    " (detected from your browser, not reported by the server)."],
  "download.web_heading": ["网页版", "Web app"],
  "download.web_body": ["当前就是浏览器里的 FlyBot / FlyBot 管理面，没有单独的安装包。",
    "You are already using FlyBot in the browser: FlyBot itself, and the FlyBot admin surface. There is no separate installer."],
  "download.runtime_heading": ["你的 DS-Bot", "Your DS-Bot"],
  "download.runtime_body": ["注册后平台会为你单独开一个 DS-Bot，对话、技能、自动化和连接器都在它上面运行，不需要下载或自己连接运行时。",
    "After you register, the platform opens a DS-Bot for you alone. Conversations, skills, automations and connectors all run on it; there is nothing to download or connect yourself."],
  "download.unavailable_heading": ["尚未提供", "Not available yet"],
  "download.unavailable_body": ["未实现：没有 FlyBot 的 iOS、Android、macOS 或 Windows 官方客户端。",
    "Not implemented: there is no official FlyBot client for iOS, Android, macOS or Windows."],
  "download.ios_title": ["未实现：没有 FlyBot iOS 客户端", "Not implemented: no FlyBot client for iOS"],
  "download.android_title": ["未实现：没有 FlyBot Android 客户端", "Not implemented: no FlyBot client for Android"],
  "download.macos_title": ["未实现：没有 FlyBot macOS 客户端", "Not implemented: no FlyBot client for macOS"],
  "download.windows_title": ["未实现：没有 FlyBot Windows 客户端", "Not implemented: no FlyBot client for Windows"],
});
