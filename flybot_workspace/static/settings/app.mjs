import { NIGHT_WINDOW, resolveTheme, syncAppearanceButton } from '../shell/app.mjs';
import {applySystemLocale, supportsSystemLocale, systemLocale, uiText} from '../shell/system-locale.mjs';

const KEYS = ['appearance', 'appearance_schedule', 'appearance_start', 'appearance_end', 'language',
              'chat_language', 'auto_translate', 'send_shortcut', 'document_cards',
              'link_previews', 'task_completion_reminders', 'likes_visible', 'favorites_visible'];

export function csrfCookie(source) {
  const match = /(?:^|;\s*)(?:__Host-ot_csrf|ot_dev_csrf)=([^;]+)/.exec(source || '');
  return match ? decodeURIComponent(match[1]) : '';
}

export function readForm(form) {
  const data = new FormData(form);
  return {
    appearance: data.get('appearance'),
    appearance_schedule: data.get('appearance_schedule'),
    appearance_start: data.get('appearance_start'),
    appearance_end: data.get('appearance_end'),
    language: form.elements?.language?.value ?? data.get('language'),
    chat_language: data.get('chat_language'),
    auto_translate: data.has('auto_translate'),
    send_shortcut: data.get('send_shortcut'),
    document_cards: data.has('document_cards'),
    link_previews: data.has('link_previews'),
    task_completion_reminders: data.has('task_completion_reminders'),
    likes_visible: data.has('likes_visible'),
    favorites_visible: data.has('favorites_visible'),
  };
}

export function diff(current, next) {
  const changes = {};
  for (const key of KEYS) {
    if (current[key] !== next[key]) changes[key] = next[key];
  }
  return changes;
}

export function applyTheme(document, values) {
  if (document.documentElement.lang !== systemLocale(values.language)) applySystemLocale(document, values.language);
  document.body.dataset.theme = values.appearance === 'system' ? '' : values.appearance;
  if (values.appearance === 'auto') {
    document.body.dataset.schedule = values.appearance_schedule || 'sunset_sunrise';
  } else {
    delete document.body.dataset.schedule;
  }
}

function clockMinutes(value) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)/.exec(String(value || ''));
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function clockLabel(value) {
  const total = clockMinutes(value);
  if (total == null) return '';
  const hours = String(Math.floor(total / 60)).padStart(2, '0');
  const minutes = String(total % 60).padStart(2, '0');
  return hours + ':' + minutes;
}

function nextSwitchLabel(values, theme) {
  const custom = values && values.appearance_schedule === 'custom';
  const start = custom ? values.appearance_start : NIGHT_WINDOW.start;
  const end = custom ? values.appearance_end : NIGHT_WINDOW.end;
  if (clockMinutes(start) == null || clockMinutes(end) == null || clockMinutes(start) === clockMinutes(end)) {
    return '';
  }
  return clockLabel(theme === 'dark' ? end : start);
}

export function describeAppearance(values, now = new Date(), media, source) {
  const theme = resolveTheme(values || { appearance: 'system' }, now, media);
  const text = key => settingsText(source, 'settings.runtime.appearance.' + key);
  const look = theme === 'dark' ? uiText(source, 'settings.appearance.dark') : uiText(source, 'settings.appearance.light');
  const appearance = values && values.appearance;
  if (appearance === 'light') return text('current-light');
  if (appearance === 'dark') return text('current-dark');
  if (appearance === 'auto') {
    const until = nextSwitchLabel(values, theme);
    return until
      ? settingsText(source, 'settings.runtime.appearance.until', {look, until})
      : settingsText(source, 'settings.runtime.appearance.current', {look});
  }
  return settingsText(source, 'settings.runtime.appearance.current-system', {look});
}

const OVERVIEW_CHOICES = {
  'appearance.light': ['浅色', 'Light'],
  'appearance.dark': ['深色', 'Dark'],
  'appearance.auto': ['自动', 'Automatic'],
  'appearance.system': ['跟随系统', 'System'],
};

// Settings runtime strings. Values the shared catalog already carries (for
// example `settings.appearance.light` and `settings.saved`) are reused through
// uiText on purpose; the entries below cover the sentences only this page emits.
// zh is the single source: without a document uiText returns it unchanged.
const SETTINGS_TEXT = {
  'settings.runtime.appearance.current-light': ['当前为浅色。', 'Light now.'],
  'settings.runtime.appearance.current-dark': ['当前为深色。', 'Dark now.'],
  'settings.runtime.appearance.until': ['{look}，直到 {until}。', '{look} until {until}.'],
  'settings.runtime.appearance.current': ['当前为{look}。', '{look} now.'],
  'settings.runtime.appearance.current-system': ['当前为{look}（跟随系统）。', '{look} (following the system).'],

  'settings.runtime.media.noun-video': ['视频', 'video'],
  'settings.runtime.media.noun-music': ['音乐', 'music'],
  'settings.runtime.media.noun-model3d': ['3D 模型', '3D model'],
  'settings.runtime.media.key-saved': ['{noun}密钥已保存。', 'The {noun} key is saved.'],
  'settings.runtime.media.unconfigured': ['尚未配置{noun}密钥。', 'No {noun} key is configured yet.'],
  'settings.runtime.media.reading': ['正在读取{noun}配置…', 'Reading the {noun} configuration…'],
  'settings.runtime.media.read-failed': ['无法读取{noun}配置，请刷新后重试。',
    'Could not read the {noun} configuration. Refresh the page and try again.'],
  'settings.runtime.media.saving': ['正在保存…', 'Saving…'],
  'settings.runtime.media.key-removed': ['已移除{noun}密钥。', 'The {noun} key was removed.'],
  'settings.runtime.media.saved': ['{noun}配置已保存。', 'The {noun} configuration was saved.'],
  'settings.runtime.media.updated-elsewhere': ['{noun}配置已在其他窗口更新，请重新输入密钥。',
    'The {noun} configuration changed in another window. Enter the key again.'],
  'settings.runtime.media.save-failed': ['无法保存{noun}配置，请重试。',
    'Could not save the {noun} configuration. Try again.'],
  'settings.runtime.media.key-required': ['请输入{noun} API 密钥。', 'Enter the {noun} API key.'],

  'settings.runtime.image.key-saved': ['图片密钥已保存。', 'The image key is saved.'],
  'settings.runtime.image.unconfigured': ['尚未配置图片密钥。', 'No image key is configured yet.'],
  'settings.runtime.image.reading': ['正在读取图片配置…', 'Reading the image configuration…'],
  'settings.runtime.image.read-failed': ['无法读取图片配置，请刷新后重试。',
    'Could not read the image configuration. Refresh the page and try again.'],
  'settings.runtime.image.saving': ['正在保存…', 'Saving…'],
  'settings.runtime.image.key-removed': ['已移除图片密钥。', 'The image key was removed.'],
  'settings.runtime.image.saved': ['图片配置已保存。', 'The image configuration was saved.'],
  'settings.runtime.image.save-failed': ['无法保存图片配置，请重试。',
    'Could not save the image configuration. Try again.'],

  'settings.runtime.skill-secret.delete-question': ['删除技能密钥「{name}」？', 'Delete the skill key “{name}”?'],
  'settings.runtime.skill-secret.delete-confirm': ['确认删除', 'Delete'],
  'settings.runtime.skill-secret.cancel': ['取消', 'Cancel'],
  'settings.runtime.skill-secret.delete-label': ['删除', 'Delete'],
  'settings.runtime.skill-secret.delete-failed': ['无法删除技能密钥。', 'Could not delete the skill key.'],
  'settings.runtime.skill-secret.deleted': ['已删除技能密钥「{name}」。', 'Deleted the skill key “{name}”.'],
  'settings.runtime.skill-secret.save-failed': ['保存技能密钥失败。', 'Could not save the skill key.'],
  'settings.runtime.skill-secret.saved': ['技能密钥已保存。', 'The skill key was saved.'],

  'settings.runtime.signin.with': ['使用 {label} 登录', 'Sign in with {label}'],
  'settings.runtime.signin.start-failed': ['无法开始第三方登录。', 'Could not start the third-party sign-in.'],
  'settings.runtime.signin.failed': ['登录失败。', 'Sign-in failed.'],
  'settings.runtime.session.read-failed': ['无法读取会话。', 'Could not read the session.'],
  'settings.runtime.signout.failed': ['退出失败。', 'Sign-out failed.'],

  'settings.runtime.form.nothing-to-save': ['没有需要保存的更改。', 'There are no changes to save.'],
  'settings.runtime.form.conflict': ['设置已在别处更新，已重新加载，请再保存一次。',
    'Settings changed elsewhere and were reloaded. Save once more.'],
  'settings.runtime.form.save-failed': ['保存失败。', 'Could not save the settings.'],
};

// uiText reads document.documentElement.lang; without a document it falls back
// to the zh source, so exported helpers keep their previous output.
export function settingsText(source, key, values) {
  return uiText(source, key, values, SETTINGS_TEXT) || '';
}

export function syncOverviewCurrentValues(document, values) {
  const appearance = document.getElementById('appearance-current');
  if (appearance) {
    appearance.textContent = uiText(document, `appearance.${values.appearance}`, undefined, OVERVIEW_CHOICES) || '';
  }
}

const AUTOSAVE_KEYS = ['appearance', 'appearance_schedule', 'appearance_start', 'appearance_end',
                       'language', 'chat_language', 'auto_translate', 'send_shortcut',
                       'document_cards', 'link_previews',
                       'task_completion_reminders'];

const PATH_VIEWS = {
  '/settings/appearance': 'appearance',
  '/settings/language': 'language',
  '/settings/privacy': 'privacy',
  '/settings/shortcuts': 'shortcuts',
  '/settings/channels': 'channels',
  '/settings/agent-access': 'agent-access',
  '/settings/connectors': 'connectors',
  '/settings/skill-configuration': 'skill-configuration',
  '/settings/model-api': 'model-api',
};

const HASH_VIEWS = {
  appearance: 'appearance',
  'language-section': 'language',
  language: 'language',
  privacy: 'privacy',
  'send-shortcut': 'shortcuts',
  shortcuts: 'shortcuts',
  'model-api': 'model-api',
  'image-api': 'model-api',
  'video-api': 'model-api',
  'music-api': 'model-api',
  'model3d-api': 'model-api',
  'skill-secrets': 'skill-configuration',
};

export function settingsViewFromLocation(pathname, hash) {
  const path = String(pathname || '').replace(/\/+$/, '');
  if (PATH_VIEWS[path]) return PATH_VIEWS[path];
  const name = String(hash || '').replace(/^#/, '');
  return HASH_VIEWS[name] || 'hub';
}

export function applySettingsView(document, view) {
  const current = view || 'hub';
  for (const node of document.querySelectorAll('[data-settings-hub]')) {
    node.hidden = current !== 'hub';
  }
  for (const node of document.querySelectorAll('[data-settings-page]')) {
    node.hidden = node.getAttribute('data-settings-page') !== current;
  }
  if (current !== 'connectors' && typeof document.getElementById === 'function') {
    syncMcpDialog(document, false);
  }
}

export function syncMcpDialog(document, open) {
  const dialog = document.getElementById('mcp-dialog');
  const trigger = document.getElementById('add-mcp-server');
  if (!dialog) return;
  const wasOpen = !dialog.hidden;
  dialog.hidden = !open;
  if (trigger) trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    const ack = document.getElementById('mcp-dialog-ack');
    if (ack && typeof ack.focus === 'function') ack.focus();
  } else if (wasOpen && trigger && typeof trigger.focus === 'function') {
    trigger.focus();
  }
}


// Public fields only, copied from the in-repo DS-Bot baseline
// runtime/ds-bot-upstream/ds-bot/src/host/connectors/catalog.js CATALOG.
// Do not put OAuth client ids, MCP URLs, tokens, headers, or whoami
// endpoints in this frontend module.
export const CONNECTOR_CATALOG = [
  {id: 'github', name: 'GitHub', category: 'dev', about: 'Repositories, issues, and pull requests'},
  {id: 'notion', name: 'Notion', category: 'docs', about: 'Pages, databases, and wiki content'},
  {id: 'linear', name: 'Linear', category: 'work', about: 'Issues, projects, and cycles'},
  {id: 'atlassian', name: 'Atlassian', category: 'work', about: 'Jira issues and Confluence pages'},
  {id: 'sentry', name: 'Sentry', category: 'dev', about: 'Errors, traces, and releases'},
  {id: 'stripe', name: 'Stripe', category: 'commerce', about: 'Payments, invoices, and customers'},
  {id: 'paypal', name: 'PayPal', category: 'commerce', about: 'Orders, payments, and invoices'},
  {id: 'square', name: 'Square', category: 'commerce', about: 'Payments, orders, and catalog'},
  {id: 'cloudflare', name: 'Cloudflare', category: 'dev', about: 'Workers, DNS, and account resources'},
  {id: 'vercel', name: 'Vercel', category: 'dev', about: 'Projects, deployments, and logs'},
  {id: 'supabase', name: 'Supabase', category: 'data', about: 'Databases, tables, and project settings'},
  {id: 'neon', name: 'Neon', category: 'data', about: 'Postgres databases and branches'},
  {id: 'figma', name: 'Figma', category: 'design', about: 'Design files, components, and comments'},
  {id: 'canva', name: 'Canva', category: 'design', about: 'Designs, folders, and exports'},
  {id: 'intercom', name: 'Intercom', category: 'work', about: 'Conversations, contacts, and articles'},
  {id: 'monday', name: 'monday.com', category: 'work', about: 'Boards, items, and workflows'},
  {id: 'webflow', name: 'Webflow', category: 'design', about: 'Sites, pages, and CMS content'},
  {id: 'wix', name: 'Wix', category: 'design', about: 'Sites, pages, and site content'},
  {id: 'netlify', name: 'Netlify', category: 'dev', about: 'Sites, deploys, and forms'},
  {id: 'airtable', name: 'Airtable', category: 'data', about: 'Bases, tables, and records'},
  {id: 'dropbox', name: 'Dropbox', category: 'docs', about: 'Files and folders'},
  {id: 'zapier', name: 'Zapier', category: 'work', about: 'Zaps and app actions'},
  {id: 'clickup', name: 'ClickUp', category: 'work', about: 'Tasks, lists, and docs'},
  {id: 'todoist', name: 'Todoist', category: 'work', about: 'Tasks and projects'},
  {id: 'miro', name: 'Miro', category: 'design', about: 'Boards and whiteboard items'},
  {id: 'attio', name: 'Attio', category: 'work', about: 'CRM records, lists, and notes'},
  {id: 'postman', name: 'Postman', category: 'dev', about: 'Collections, requests, and workspaces'},
  {id: 'asana', name: 'Asana', category: 'work', about: 'Tasks, projects, and workspaces'},
  {id: 'box', name: 'Box', category: 'docs', about: 'Files, folders, and metadata'},
  {id: 'hubspot', name: 'HubSpot', category: 'work', about: 'Contacts, deals, and tickets'},
  {id: 'slack', name: 'Slack', category: 'work', about: 'Channels and messages'},
  {id: 'huggingface', name: 'Hugging Face', category: 'data', about: 'Models, datasets, and Spaces'},
  {id: 'exa', name: 'Exa', category: 'search', about: 'Web search for agents'},
  {id: 'deepwiki', name: 'DeepWiki', category: 'docs', about: 'Documentation for public code repositories'},
  {id: 'context7', name: 'Context7', category: 'docs', about: 'Library documentation and code examples'},
  {id: 'mslearn', name: 'Microsoft Learn', category: 'docs', about: 'Microsoft product documentation'},
  {id: 'cloudflare-docs', name: 'Cloudflare Docs', category: 'docs', about: 'Cloudflare product documentation'},
  {id: 'amap', name: 'Amap', category: 'search', about: 'Maps, places, and routes in China'},
  {id: 'mail', name: 'Mailbox', category: 'mail', about: 'Read and send email over IMAP and SMTP'},
];

export function filterConnectorCatalog(query, catalog = CONNECTOR_CATALOG, group = 'all') {
  const needle = String(query || '').trim().toLowerCase();
  return catalog.filter((item) => (
    (group === 'all' || item.category === group)
    && (!needle
      || item.id.toLowerCase().includes(needle)
      || item.name.toLowerCase().includes(needle)
      || item.about.toLowerCase().includes(needle))
  ));
}

export function applyConnectorSearch(document, query, group = 'all', catalog = CONNECTOR_CATALOG) {
  const list = document.getElementById('connectors-catalog');
  const empty = document.getElementById('connectors-empty');
  const visible = filterConnectorCatalog(query, catalog, group);
  if (!list) {
    if (empty) empty.hidden = visible.length > 0;
    return visible;
  }
  const allowed = new Set(visible.map((item) => item.id));
  for (const row of list.querySelectorAll('[data-connector-id]')) {
    const id = row.getAttribute('data-connector-id');
    row.hidden = !allowed.has(id);
  }
  if (empty) empty.hidden = visible.length > 0;
  return visible;
}

// Composio connections. Each user enters their own Composio API key; there is
// no platform key. States come only from the management API, never guessed.
export function pickConnection(items, toolkit) {
  const rank = {connected: 3, connecting: 2, inactive: 1, failed: 0};
  let best = null;
  for (const item of items || []) {
    if (!item || item.toolkit !== toolkit || item.status === 'DELETED') continue;
    if (!best || (rank[item.state] ?? -1) > (rank[best.state] ?? -1)
        || ((rank[item.state] ?? -1) === (rank[best.state] ?? -1) && item.created_at >= best.created_at)) {
      best = item;
    }
  }
  return best;
}

// Account sync is authoritative even when the optional toolkit directory is
// unavailable or the app is outside the first page of popular integrations.
function extraApps(known, connections, directory) {
  const apps = new Map();
  function add(slug, info) {
    if (typeof slug !== 'string' || !/^[a-z0-9_][a-z0-9_-]{0,63}$/.test(slug) || known.has(slug)) return;
    const name = slug.split(/[-_]+/).map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
    apps.set(slug, {id: 'composio-' + slug, slug, category: 'composio',
      name: info?.name || name, about: info?.description || 'Composio',
      managed: info?.composio_managed === false ? 'own' : 'yes'});
  }
  for (const item of connections) if (item?.status !== 'DELETED') add(item?.toolkit);
  for (const info of directory) add(info?.slug, info);
  return [...apps.values()];
}

function appRow(template, app) {
  const node = template.cloneNode(true);
  node.dataset.connectorId = app.id;
  node.dataset.composioToolkit = app.slug;
  node.dataset.composioManaged = app.managed;
  node.dataset.category = app.category;
  node.querySelector('.connector-name').textContent = app.name;
  node.querySelector('.connector-about').textContent = app.about;
  const mark = node.querySelector('.connector-mark');
  mark.removeAttribute('data-mark');
  mark.textContent = app.name.slice(0, 1).toUpperCase();
  return node;
}

// Runtime strings for the connectors card. The rows carry data-ui-* markers that
// the shell localizes on load, but the state the API reports is written over the
// same nodes afterwards, so these phrases need the same zh/en pair here. Keys
// that already live in the shared catalog are reused through uiText on purpose,
// so the marker text and the runtime text cannot drift apart.
const CONNECTORS_CHOICES = {
  'connectors.unavailable': ['未接通', 'Not available'],
  'connectors.unavailable_hint': ['未接通：Composio 没有这个应用，暂时不能连接。',
                                  'Not available: Composio does not have this app, so it cannot be connected yet.'],
  'connectors.status_unavailable': ['状态暂不可用', 'Status unavailable'],
  'connectors.unconfigured': ['未配置 Composio', 'Composio not configured'],
  'connectors.set_key': ['配置密钥', 'Set key'],
  'connectors.set_key_hint': ['前往 Composio API key 输入框。', 'Go to the Composio API key field.'],
  'connectors.connected': ['已连接', 'Connected'],
  'connectors.disconnect': ['断开', 'Disconnect'],
  'connectors.disconnect_hint': ['断开会删除你 Composio 项目里的这个连接。',
                                 'Disconnecting deletes this connection from your Composio project.'],
  'connectors.connecting': ['连接中…', 'Connecting…'],
  'connectors.cancel': ['取消', 'Cancel'],
  'connectors.connecting_hint': ['正在等待你在 Composio 授权页完成授权。',
                                 'Waiting for you to finish authorizing on the Composio page.'],
  'connectors.needs_auth_config': ['需自建 auth config', 'Needs its own auth config'],
  'connectors.needs_auth_config_hint': ['未接通：Composio 没有为这个应用托管 OAuth 应用，需要先在你的 Composio 项目里建 auth config；本页暂不支持。',
                                        'Not available: Composio has no hosted OAuth app for this one; create an auth config in your Composio project first. This page does not support that yet.'],
  'connectors.inactive': ['未激活', 'Inactive'],
  'connectors.failed': ['连接失败', 'Connection failed'],
  'connectors.retry': ['重试', 'Retry'],
  'connectors.reason': ['{label}：{reason}', '{label}: {reason}'],
  'connectors.idle': ['未连接', 'Not connected'],
  'connectors.idle_hint': ['通过你的 Composio 项目授权连接。',
                           'Connect by authorizing in your Composio project.'],
  'connectors.connected_count': [' 个已连接', ' connected'],
  'connectors.key_saved_prefix': ['已保存 ', 'Saved '],
  'connectors.key_replace_placeholder': ['输入新 key 替换（原文不会显示）',
                                         'Enter a new key to replace the stored one (never shown)'],
  'connectors.error.not_configured': ['未配置 Composio：先填入你自己的 Composio API key。',
                                      'Composio is not configured: paste your own Composio API key first.'],
  'connectors.error.key_rejected': ['Composio 拒绝了这个 API key，请检查后重新保存。',
                                    'Composio rejected this API key. Check it and save again.'],
  'connectors.error.unreachable': ['暂时连不上 Composio，请稍后再试。',
                                   'Cannot reach Composio right now. Try again later.'],
  'connectors.error.conflict': ['Composio 报告连接冲突。请刷新页面查看当前连接，再重试。',
                                'Composio reported a connection conflict. Refresh the page to see the current connection, then retry.'],
  'connectors.error.rate_limited': ['Composio 暂时限制了请求次数。请稍后重试。',
                                    'Composio is rate-limiting requests right now. Retry later.'],
  'connectors.error.upstream': ['Composio 服务暂时异常，请稍后重试。',
                                'The Composio service is having trouble. Retry later.'],
  'connectors.error.not_found': ['Composio 里找不到这个连接。', 'Composio has no such connection.'],
  'connectors.error.failed': ['Composio 请求失败。', 'The Composio request failed.'],
  'connectors.read_failed': ['暂时无法读取 Composio 配置。', 'Cannot read the Composio configuration right now.'],
  'connectors.connections_failed': ['暂时无法读取应用连接状态。',
                                    'Cannot read the app connection status right now.'],
  'connectors.cached_note': ['暂时读不到 Composio 上的最新状态，显示的是本地记录。',
                             'Cannot reach the latest state from Composio; showing local records.'],
  'connectors.key_paste_first': ['请先粘贴你的 Composio API key。', 'Paste your Composio API key first.'],
  'connectors.key_save_failed': ['无法保存 Composio API key。', "Couldn't save the Composio API key."],
  'connectors.key_saved': ['已保存你的 Composio API key（原文不会再显示）。',
                           'Saved your Composio API key (it is never shown again).'],
  'connectors.key_remove_failed': ['无法移除 Composio API key。', "Couldn't remove the Composio API key."],
  'connectors.key_removed': ['已移除 Composio API key。本地连接记录已清除，Composio 项目里的账号不会被删除。',
                             'Removed your Composio API key. Local connection records are cleared; accounts in your Composio project are not deleted.'],
  'connectors.connect_failed': ['无法开始连接。', "Couldn't start the connection."],
  'connectors.connect_opened': ['已打开 Composio 授权页。完成授权后这里会自动更新状态。',
                                'Opened the Composio authorization page. The status here updates once you finish.'],
  'connectors.disconnect_failed': ['无法断开连接。', "Couldn't disconnect."],
  'connectors.disconnected': ['已断开。', 'Disconnected.'],
  'connectors.manage_key': ['管理密钥', 'Manage key'],
  'connectors.synced': ['自动同步当前账号已授权的应用。新应用需要单独授权。', 'Authorized apps sync automatically. New apps need your permission.'],
  'connectors.search_all': ['搜索本地和 Composio 应用…', 'Search local and Composio apps…'],
  'connectors.directory_failed': ['Composio 目录暂不可用，仍可查看本地应用和已同步的连接。', 'Composio directory unavailable. Local apps and synced connections are still shown.'],
  'connectors.catalog_count': ['{apps} 个应用 · {categories} 个分类', '{apps} apps · {categories} categories'],
};

// uiText reads document.documentElement.lang; without a document it falls back
// to the Chinese side, which is what the pure helpers and their callers expect.
export function connectorsText(document, key, values) {
  return uiText(document, key, values, CONNECTORS_CHOICES) || '';
}

export function composioRowState(row, configured, connection, readState = 'ready', t = null) {
  const text = (key, values) => (t ? t(key, values) : uiText(null, key, values, CONNECTORS_CHOICES) || '');
  if (!row || !row.toolkit) {
    return {state: 'unavailable', status: text('connectors.unavailable'),
            button: text('settings.connectors.connect'), disabled: true, action: '',
            title: text('connectors.unavailable_hint')};
  }
  if (readState !== 'ready') {
    const status = readState === 'loading' ? text('settings.connectors.loading')
      : text('connectors.status_unavailable');
    return {state:readState, status, button: text('settings.connectors.connect'), disabled:true, action:'', title:status};
  }
  if (!configured) {
    return {state: 'unconfigured', status: text('connectors.unconfigured'),
            button: text('connectors.set_key'), disabled: false, action: 'focus-key',
            title: text('connectors.set_key_hint')};
  }
  if (connection && connection.state === 'connected') {
    return {state: 'connected', status: text('connectors.connected'),
            button: text('connectors.disconnect'), disabled: false, action: 'disconnect',
            title: text('connectors.disconnect_hint')};
  }
  if (connection && connection.state === 'connecting') {
    return {state: 'connecting', status: text('connectors.connecting'),
            button: text('connectors.cancel'), disabled: false, action: 'disconnect',
            title: text('connectors.connecting_hint')};
  }
  if (row.managed === 'own') {
    return {state: 'needs-auth-config', status: text('connectors.needs_auth_config'),
            button: text('settings.connectors.connect'), disabled: true, action: '',
            title: text('connectors.needs_auth_config_hint')};
  }
  if (connection && (connection.state === 'failed' || connection.state === 'inactive')) {
    const label = connection.state === 'inactive' ? text('connectors.inactive')
      : text('connectors.failed');
    const title = connection.status_reason
      ? text('connectors.reason', {label, reason: connection.status_reason})
      : label;
    return {state: connection.state, status: label, button: text('connectors.retry'),
            disabled: false, action: 'connect', title};
  }
  return {state: 'idle', status: text('connectors.idle'),
          button: text('settings.connectors.connect'), disabled: false, action: 'connect',
          title: text('connectors.idle_hint')};
}

export function applyComposioRows(document, configured, items, readState = 'ready') {
  const list = document.getElementById('connectors-catalog');
  if (!list) return [];
  const applied = [];
  const text = (key, values) => connectorsText(document, key, values);
  for (const node of list.querySelectorAll('[data-connector-id]')) {
    const row = {toolkit: node.getAttribute('data-composio-toolkit'), managed: node.getAttribute('data-composio-managed')};
    const connection = row.toolkit ? pickConnection(items, row.toolkit) : null;
    const view = composioRowState(row, configured, connection, readState, text);
    const status = node.querySelector('.connector-status');
    const button = node.querySelector('button');
    if (status) {
      status.textContent = view.status;
      status.setAttribute('data-state', view.state);
    }
    if (button) {
      button.textContent = view.button;
      button.disabled = view.disabled;
      button.title = view.title;
      button.setAttribute('data-composio-action', view.action);
      if (connection) button.setAttribute('data-connection-id', connection.id);
      else button.removeAttribute('data-connection-id');
    }
    applied.push({id: node.getAttribute('data-connector-id'), ...view});
  }
  const connectedCount = document.getElementById('connectors-connected-count');
  if (connectedCount) {
    connectedCount.textContent = applied.filter(row => row.state === 'connected').length
      + text('connectors.connected_count');
    connectedCount.hidden = readState !== 'ready';
  }
  return applied;
}

const COMPOSIO_ERRORS = {
  composio_not_configured: 'connectors.error.not_configured',
  composio_key_rejected: 'connectors.error.key_rejected',
  composio_unreachable: 'connectors.error.unreachable',
  composio_conflict: 'connectors.error.conflict',
  composio_rate_limited: 'connectors.error.rate_limited',
  composio_upstream: 'connectors.error.upstream',
  composio_not_found: 'connectors.error.not_found',
  composio_failed: 'connectors.error.failed',
};

export function composioMessage(error, fallback, t = null) {
  const key = error && Object.hasOwn(COMPOSIO_ERRORS, error.code) ? COMPOSIO_ERRORS[error.code] : null;
  if (!key) return fallback;
  return (t && t(key)) || uiText(null, key, undefined, CONNECTORS_CHOICES) || '';
}

function placeAppearanceStatus(document, auto) {
  const status = document.getElementById('appearance-status');
  const scheduleCard = document.getElementById('appearance-schedule-card');
  const appearance = document.getElementById('appearance');
  if (!status || !status.parentNode) return;
  if (auto && scheduleCard && typeof scheduleCard.insertBefore === 'function') {
    const notes = typeof scheduleCard.querySelectorAll === 'function'
      ? scheduleCard.querySelectorAll(':scope > .note')
      : [];
    const lastNote = notes[notes.length - 1];
    if (lastNote) scheduleCard.insertBefore(status, lastNote);
    else if (typeof scheduleCard.appendChild === 'function') scheduleCard.appendChild(status);
    return;
  }
  if (appearance && appearance.parentNode && typeof appearance.parentNode.insertBefore === 'function') {
    appearance.parentNode.insertBefore(status, scheduleCard || appearance.nextSibling);
  }
}

export function syncAppearanceExtras(document, values) {
  const scheduleCard = document.getElementById('appearance-schedule-card');
  const customFields = document.getElementById('custom-period-fields');
  const auto = Boolean(values && values.appearance === 'auto');
  if (scheduleCard) scheduleCard.hidden = !auto;
  if (customFields) {
    customFields.hidden = !(values && values.appearance === 'auto' && values.appearance_schedule === 'custom');
  }
  const zone = document.getElementById('appearance-time-zone');
  if (zone) {
    try {
      zone.textContent = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
    } catch (error) {
      zone.textContent = 'Asia/Shanghai';
    }
  }
  placeAppearanceStatus(document, auto);
}

export function readModelForm(form) {
  const data = new FormData(form);
  const provider = data.get('provider') || '';
  const changes = {};
  if (provider) {
    changes.provider = provider;
    changes.base_url = data.get('base_url') || '';
    changes.model = data.get('model') || '';
  }
  const key = data.get('api_key');
  if (key) changes.api_key = key;
  return changes;
}

export function fillModelForm(form, values) {
  form.elements.provider.value = values && values.api_key_set ? (values.provider || '') : '';
  form.elements.base_url.value = values && values.api_key_set ? (values.base_url || '') : '';
  form.elements.model.value = values && values.api_key_set ? (values.model || '') : '';
  form.elements.api_key.value = '';
}

export function renderModelApi(document, form, data, failed = false) {
  const values = data?.model_api;
  const effective = data?.effective;
  const platform = effective?.source === 'platform';
  const account = effective?.source === 'account';
  const state = platform ? 'platform' : account ? 'account' : failed ? 'read-failed' : values ? 'unavailable' : 'loading';
  const source = platform ? 'platform-active' : account ? 'account-active' :
    failed ? 'load-error' : values ? 'none' : 'loading';

  function label(id, suffix) {
    const node = document.getElementById(id);
    const key = 'settings.model-api.' + suffix;
    node.textContent = uiText(document, key);
    node.setAttribute('data-ui-text', key);
  }

  label('model-key-state', state);
  label('model-effective-source', source);
  label('model-api-override-title', account ? 'override-edit' : 'override');
  const model = (platform || account) && effective.model;
  document.getElementById('model-effective-model').textContent = model ? ' (' + model + ')' : '';
  document.getElementById('model-platform-ready').hidden = !platform;
  document.getElementById('model-key-state-detail').hidden = !values?.api_key_set;
  document.getElementById('restore-platform-model').hidden = !values?.api_key_set;
  const retry = document.getElementById('retry-model-api');
  if (retry) retry.hidden = !failed;
  const override = document.getElementById('model-api-override');
  override.hidden = !values;
  override.open = account;
  document.getElementById('model-api-fields').disabled = !values;
  fillModelForm(form, values);
  form.elements.api_key.required = Boolean(values && !values.api_key_set);
}

export function fillForm(form, values) {
  for (const option of form.querySelectorAll('[name="appearance"], [name="appearance_schedule"]')) {
    option.checked = option.value === values[option.name];
  }
  for (const name of ['appearance_start', 'appearance_end', 'language',
                      'chat_language', 'send_shortcut']) {
    const field = form.elements[name];
    if (field) field.value = values[name];
  }
  for (const name of ['auto_translate', 'document_cards', 'link_previews', 'task_completion_reminders', 'likes_visible', 'favorites_visible']) {
    const field = form.elements[name];
    if (field) {
      field.checked = values[name];
      if (field.getAttribute('role') === 'switch') field.setAttribute('aria-checked', values[name] ? 'true' : 'false');
    }
  }
}

export function newlineBinding(sendShortcut) {
  return sendShortcut === 'mod_enter' ? 'Enter' : 'Shift+Enter';
}

// The stored value is a code; the sentence a user reads has to say what the
// choice actually does when a message is sent, not just echo the label.
export function chatLanguageEffect(value, label = '', locale) {
  return !value || value === 'auto'
    ? uiText(locale, 'settings.language.auto-hint')
    : uiText(locale, 'settings.language.reply-hint', {language:label || value});
}

export function syncChatLanguageNote(document, value, label = '') {
  const text = chatLanguageEffect(value, label, document);
  const note = document.getElementById('chat-language-effect');
  if (note) note.textContent = text;
  return text;
}

export function syncShortcutRows(document, values) {
  const keys = document.getElementById('newline-keys');
  if (!keys) return;
  const binding = newlineBinding(values && values.send_shortcut);
  keys.replaceChildren();
  const parts = binding.split('+');
  parts.forEach((part, index) => {
    if (index) {
      const plus = document.createElement('span');
      plus.className = 'shortcut-plus';
      plus.textContent = '+';
      keys.appendChild(plus);
    }
    const key = document.createElement('kbd');
    key.textContent = part;
    keys.appendChild(key);
  });
}

export function privacyChanges(current, next) {
  const changes = {};
  if (!current || !next) return changes;
  for (const key of ['likes_visible', 'favorites_visible']) {
    if (current[key] !== next[key]) changes[key] = next[key];
  }
  return changes;
}

export function syncPrivacySaveButton(document, current, next) {
  const button = document.getElementById('save');
  if (!button) return;
  button.disabled = Object.keys(privacyChanges(current, next)).length === 0;
}

export function removeSecretPrompt(item, source) {
  const name = String((item && item.name) || '');
  return {
    question: settingsText(source, 'settings.runtime.skill-secret.delete-question', {name}),
    confirmLabel: settingsText(source, 'settings.runtime.skill-secret.delete-confirm'),
  };
}

function messageFor(error, fallback) {
  if (error && error.message) return error.message;
  return fallback;
}

function mountMediaApi(document, request, type) {
  const id = type + '-api';
  const form = document.getElementById(id + '-form');
  if (!form) return null;
  const fields = document.getElementById(id);
  const status = document.getElementById(id + '-status');
  const remove = document.getElementById('clear-' + id);
  const keyInput = form.elements.api_key;
  const endpoint = '/v1/model-api/' + type;
  const responseKey = type + '_api';
  const mediaText = (key, values) => settingsText(document, 'settings.runtime.media.' + key, {
    noun: settingsText(document, 'settings.runtime.media.noun-' + type), ...values});
  let config = null;

  function fill(view, message) {
    config.revision = view.revision;
    remove.hidden = !view.has_api_key;
    status.textContent = message || mediaText(view.has_api_key ? 'key-saved' : 'unconfigured');
    fields.disabled = false;
  }

  async function load(message) {
    const active = config;
    if (!active || active.busy) return;
    active.busy = fields.disabled = true;
    status.textContent = mediaText('reading');
    const response = await request('GET', endpoint).catch(() => ({status: 0, body: {}}));
    if (active !== config) return;
    active.busy = false;
    if (response.status === 200 && response.body[responseKey]) fill(response.body[responseKey], message);
    else status.textContent = mediaText('read-failed');
  }

  async function save(api_key) {
    const active = config;
    if (!active || active.revision === null || active.busy) return;
    active.busy = fields.disabled = true;
    keyInput.value = '';
    status.textContent = mediaText('saving');
    const response = await request('POST', endpoint, {revision: active.revision, api_key})
      .catch(() => ({status: 0, body: {}}));
    if (active !== config) return;
    active.busy = fields.disabled = false;
    if (response.status === 200 && response.body[responseKey]) {
      fill(response.body[responseKey], mediaText(api_key === null ? 'key-removed' : 'saved'));
    } else if (response.status === 409) {
      await load(mediaText('updated-elsewhere'));
    } else {
      status.textContent = messageFor(response.body.error, mediaText('save-failed'));
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const secret = keyInput.value.trim();
    if (secret) void save(secret);
    else status.textContent = mediaText('key-required');
  });
  remove.addEventListener('click', () => void save(null));

  return {
    setAccount(account) {
      if (config?.account === account) return;
      config = account === null ? null : {account, revision: null, busy: false};
      keyInput.value = '';
      fields.disabled = true;
      remove.hidden = true;
      status.textContent = '';
    },
    render(hash) {
      if (config?.revision === null) void load();
      if (hash === '#' + id) fields.scrollIntoView?.({block: 'start'});
    },
  };
}

export function mount(document, {fetcher = globalThis.fetch.bind(globalThis)} = {}) {
  const runtimeText = (key, values) => settingsText(document, 'settings.runtime.' + key, values);
  const status = document.getElementById('status');
  const loginPanel = document.getElementById('login-panel');
  const settingsPanel = document.getElementById('settings-panel');
  const whoami = document.getElementById('whoami');
  const form = document.getElementById('settings-form');
  const modelForm = document.getElementById('model-api-form');
  const modelFields = modelForm && document.getElementById('model-api-fields');
  const modelRetry = document.getElementById('retry-model-api');
  const imageForm = document.getElementById('image-api-form');
  const imageFields = document.getElementById('image-api');
  const imageStatus = document.getElementById('image-api-status');
  const removeImageKey = document.getElementById('clear-image-api');
  const mediaApis = [
    mountMediaApi(document, request, 'video'),
    mountMediaApi(document, request, 'music'),
    mountMediaApi(document, request, 'model3d'),
  ].filter(Boolean);
  let imageAccount = null;
  let imageRevision = null;
  let imageLoading = false;
  let imageSaving = false;
  let revision = 0;
  let current = null;
  let loadSequence = 0;
  const notificationState = document.getElementById('notification-prefs-state');
  const notificationInputs = Object.fromEntries(['mentions', 'task_completion', 'artifacts'].map(key =>
    [key, document.getElementById('notify-' + key.replaceAll('_', '-'))]).filter(([, input]) => input));
  let notificationValues = {};
  let languageSave = null;
  let modelRevision = null;
  let pendingSecretConfirm = null;
  let secretConfirmSeq = 0;

  function closeSecretConfirm(restoreFocus) {
    if (!pendingSecretConfirm) return false;
    const {box, trigger} = pendingSecretConfirm;
    pendingSecretConfirm = null;
    if (typeof box.remove === 'function') box.remove();
    trigger.hidden = false;
    if (restoreFocus && typeof trigger.focus === 'function') trigger.focus();
    return true;
  }

  function askSecretConfirmation(row, trigger, item) {
    closeSecretConfirm(false);
    const {question, confirmLabel} = removeSecretPrompt(item, document);
    const box = document.createElement('span');
    box.className = 'skill-secret-confirm';
    box.setAttribute('role', 'alertdialog');
    secretConfirmSeq += 1;
    const questionNode = document.createElement('span');
    questionNode.id = 'skill-secret-confirm-' + secretConfirmSeq;
    questionNode.textContent = question;
    box.setAttribute('aria-labelledby', questionNode.id);
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = settingsText(document, 'settings.runtime.skill-secret.cancel');
    cancel.addEventListener('click', () => closeSecretConfirm(true));
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.textContent = confirmLabel;
    confirm.addEventListener('click', async () => {
      const target = {name: item.name};
      closeSecretConfirm(false);
      const result = await request('POST', '/v1/skill-secrets', {name: target.name, action: 'delete'});
      if (result.status !== 200) {
        show('error', messageFor(result.body.error, settingsText(document, 'settings.runtime.skill-secret.delete-failed')));
        return;
      }
      await renderSkillSecrets();
      show('ok', settingsText(document, 'settings.runtime.skill-secret.deleted', {name: target.name}));
    });
    box.appendChild(questionNode);
    box.appendChild(cancel);
    box.appendChild(confirm);
    row.appendChild(box);
    trigger.hidden = true;
    pendingSecretConfirm = {box, trigger};
    if (typeof cancel.focus === 'function') cancel.focus();
  }

  function renderView() {
    const location = globalThis.location || {};
    const view = settingsViewFromLocation(location.pathname, location.hash);
    applySettingsView(document, view);
    if (current) syncAppearanceExtras(document, current);
    if (view === 'model-api' && current && imageForm && imageRevision === null) void loadImageApi();
    if (view === 'model-api' && location.hash === '#image-api') imageFields?.scrollIntoView?.({block:'start'});
    if (view === 'model-api') for (const api of mediaApis) api.render(location.hash);
  }

  function refreshAppearance() {
    applyTheme(document, current);
    syncAppearanceButton(document, current);
    syncAppearanceExtras(document, current);
    const appearanceStatus = document.getElementById('appearance-status');
    if (appearanceStatus) appearanceStatus.textContent = describeAppearance(current, undefined, undefined, document);
    syncOverviewCurrentValues(document, current);
    const languageCurrent = document.getElementById('language-current');
    const languageSelect = form.querySelector('select[name="language"]');
    if (languageCurrent && languageSelect) {
      const option = languageSelect.selectedOptions[0];
      languageCurrent.textContent = option ? option.textContent : '';
    }
    const fallback = document.getElementById('system-language-fallback');
    if (fallback) {
      fallback.hidden = supportsSystemLocale(current.language);
      languageSelect?.setAttribute('aria-describedby',
        fallback.hidden ? 'system-language-scope' : 'system-language-scope system-language-fallback');
    }
    const chatLanguageSelect = form.elements.chat_language;
    if (chatLanguageSelect) {
      const chosen = chatLanguageSelect.selectedOptions && chatLanguageSelect.selectedOptions[0];
      syncChatLanguageNote(document, chatLanguageSelect.value, chosen ? chosen.textContent : '');
    }
    if (current) {
      syncShortcutRows(document, current);
      syncPrivacySaveButton(document, current, readForm(form));
    }
  }

  function show(kind, text) {
    status.dataset.kind = kind;
    status.textContent = text;
  }

  async function request(method, path, body) {
    const headers = {'Accept': 'application/json'};
    const options = {method, headers, credentials: 'same-origin'};
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['X-CSRF-Token'] = csrfCookie(document.cookie);
      options.body = JSON.stringify(body);
    }
    const response = await fetcher(path, options);
    const payload = await response.json();
    return {status: response.status, body: payload};
  }

  function prepareNotificationPrefs() {
    notificationValues = {};
    if (notificationState) notificationState.textContent = '';
    for (const input of Object.values(notificationInputs)) {
      input.disabled = true;
      input.checked = false;
    }
  }

  async function renderNotificationPrefs(sequence, pending) {
    if (!pending) return;
    const result = await pending;
    if (sequence !== loadSequence) return;
    if (result?.status !== 200 || !result.body?.prefs) {
      if (notificationState) notificationState.textContent = uiText(document, 'settings.notify.load-error');
      return;
    }
    for (const [key, input] of Object.entries(notificationInputs)) {
      const value = result.body.prefs[key];
      const supported = typeof value === 'boolean';
      const row = document.getElementById('row-notify-' + key.replaceAll('_', '-'));
      if (row) row.hidden = !supported;
      if (!supported) continue;
      notificationValues[key] = value;
      input.checked = value;
      input.disabled = false;
    }
  }

  for (const [key, input] of Object.entries(notificationInputs)) {
    input.addEventListener('change', async () => {
      const previous = notificationValues[key];
      if (input.disabled || typeof previous !== 'boolean') return;
      const sequence = loadSequence;
      input.disabled = true;
      const saved = await request('PUT', '/v1/notification-prefs', {changes:{[key]:input.checked}}).catch(() => null);
      if (sequence !== loadSequence) return;
      const value = saved?.status === 200 ? saved.body?.prefs?.[key] : undefined;
      input.disabled = false;
      if (typeof value !== 'boolean') {
        input.checked = previous;
        if (notificationState) notificationState.textContent = uiText(document, 'settings.notify.save-error');
        return;
      }
      input.checked = notificationValues[key] = value;
      if (notificationState) notificationState.textContent = uiText(document, value ? 'settings.notify.enabled' : 'settings.notify.disabled');
    });
  }

  async function loadModelStatus(sequence, pending) {
    const model = await pending;
    if (sequence !== loadSequence) return false;
    const values = model?.status === 200 && model.body?.model_api;
    modelRevision = Number.isInteger(values?.revision) ? values.revision : null;
    const loaded = modelRevision !== null;
    renderModelApi(document, modelForm, loaded ? model.body : null, !loaded);
    return loaded;
  }

  async function load() {
    const sequence = ++loadSequence;
    prepareNotificationPrefs();
    if (composioCard) {
      composioItems = [];
      renderComposio(null, 'loading');
    }
    if (modelForm) {
      modelRevision = null;
      if (modelRetry) modelRetry.disabled = false;
      renderModelApi(document, modelForm);
    }
    if (languageSave) {
      languageSave.input.disabled = false;
      languageSave = null;
    }
    const session = await request('GET', '/v1/auth/session');
    if (sequence !== loadSequence) return;
    if (session.status === 401) {
      current = null;
      if (document.documentElement.lang !== 'zh-CN') applySystemLocale(document, 'zh-CN');
      switchImageAccount(null);
      for (const api of mediaApis) api.setAccount(null);
      loginPanel.hidden = false;
      settingsPanel.hidden = true;
      show('', '');
      await renderProviders();
      return;
    }
    if (session.status !== 200) {
      show('error', messageFor(session.body.error, runtimeText('session.read-failed')));
      return;
    }
    const account = session.body.user.id ?? session.body.user.username;
    switchImageAccount(account);
    for (const api of mediaApis) api.setAccount(account);
    const modelRead = modelForm && request('GET', '/v1/model-api').catch(() => null);
    const location = globalThis.location || {};
    const prefsRead = Object.keys(notificationInputs).length > 0 && settingsViewFromLocation(location.pathname, location.hash) === 'hub'
      ? request('GET', '/v1/notification-prefs').catch(() => null) : null;
    const settings = await request('GET', '/v1/settings');
    if (sequence !== loadSequence) return;
    if (settings.status !== 200) {
      show('error', uiText(document, 'settings.load.error'));
      return;
    }
    current = settings.body.settings.values;
    revision = settings.body.settings.revision;
    whoami.textContent = session.body.user.username;
    loginPanel.hidden = true;
    settingsPanel.hidden = false;
    fillForm(form, current);
    refreshAppearance();
    renderView();
    void renderNotificationPrefs(sequence, prefsRead);
    if (modelRead) await loadModelStatus(sequence, modelRead);
    if (sequence !== loadSequence) return;
    await renderSkillSecrets();
    await syncComposio();
  }

  async function renderProviders() {
    const box = document.getElementById('oidc-providers');
    if (!box) return;
    box.textContent = '';
    const listed = await request('GET', '/v1/auth/providers');
    if (listed.status !== 200 || !listed.body.items || !listed.body.items.length) return;
    for (const item of listed.body.items) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = runtimeText('signin.with', {label: item.label});
      button.dataset.provider = item.id;
      button.addEventListener('click', async () => {
        const started = await request('POST', '/v1/auth/oidc/start', {provider: item.id});
        if (started.status !== 200 || !started.body.authorization_url) {
          show('error', messageFor(started.body.error, runtimeText('signin.start-failed')));
          return;
        }
        globalThis.location.assign(started.body.authorization_url);
      });
      box.appendChild(button);
    }
  }

  document.getElementById('login-form').addEventListener('submit', async event => {
    event.preventDefault();
    const result = await request('POST', '/v1/auth/login', {
      username: document.getElementById('username').value,
      password: document.getElementById('password').value,
    });
    if (result.status !== 200) {
      show('error', messageFor(result.body.error, runtimeText('signin.failed')));
      return;
    }
    document.getElementById('password').value = '';
    await load();
  });

  async function autosave(successKey, language = false) {
    if (!current) return;
    const changes = diff(current, readForm(form));
    const selected = {};
    for (const key of AUTOSAVE_KEYS) {
      if ((key === 'language') !== language) continue;
      if (Object.prototype.hasOwnProperty.call(changes, key)) selected[key] = changes[key];
    }
    if (!Object.keys(selected).length) return;
    const sequence = loadSequence;
    const result = await request('POST', '/v1/settings', {revision, changes: selected}).catch(() => ({status:0, body:{}}));
    if (sequence !== loadSequence) return;
    if (result.status === 409) {
      current = result.body.error.current.values;
      revision = result.body.error.current.revision;
      fillForm(form, current);
      refreshAppearance();
      show('error', uiText(document, 'settings.save.conflict'));
      return;
    }
    if (result.status !== 200) {
      const latest = readForm(form);
      for (const [name, value] of Object.entries(selected)) {
        if (latest[name] !== value) continue;
        const control = form.elements[name];
        if (control?.type === 'checkbox') {
          control.checked = Boolean(current[name]);
          if (control.getAttribute('role') === 'switch') control.setAttribute('aria-checked', String(control.checked));
        } else if (control) control.value = current[name] ?? '';
      }
      refreshAppearance();
      show('error', uiText(document, 'settings.save.error'));
      return;
    }
    current = result.body.settings.values;
    revision = result.body.settings.revision;
    fillForm(form, current);
    refreshAppearance();
    show('ok', uiText(document, successKey));
  }

  settingsPanel.addEventListener('change', (event) => {
    const name = event.target && event.target.name;
    if (name === 'language') {
      const input = event.target;
      if (!current || languageSave || !supportsSystemLocale(input.value)) return;
      const attempt = {input, focused:document.activeElement === input};
      languageSave = attempt;
      input.disabled = true;
      return autosave('settings.saved', true).finally(() => {
        if (languageSave !== attempt) return;
        input.disabled = false;
        languageSave = null;
        if (attempt.focused && document.activeElement === document.body) input.focus({preventScroll:true});
      });
    }
    if (name === 'likes_visible' || name === 'favorites_visible') {
      const field = event.target;
      if (field && field.getAttribute('role') === 'switch') {
        field.setAttribute('aria-checked', field.checked ? 'true' : 'false');
      }
      syncPrivacySaveButton(document, current, readForm(form));
      return;
    }
    if (name === 'document_cards' && event.target && event.target.getAttribute('role') === 'switch') {
      event.target.setAttribute('aria-checked', event.target.checked ? 'true' : 'false');
    }
    if (name === 'send_shortcut') syncShortcutRows(document, readForm(form));
    if (name === 'chat_language' && event.target) {
      const selected = event.target.selectedOptions && event.target.selectedOptions[0];
      syncChatLanguageNote(document, event.target.value, selected ? selected.textContent : '');
    }
    if (!AUTOSAVE_KEYS.includes(name)) return;
    const key = ['appearance', 'appearance_schedule', 'appearance_start', 'appearance_end'].includes(name)
      ? 'settings.appearance.saved' : 'settings.saved';
    autosave(key);
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!current) return;
    const changes = diff(current, readForm(form));
    delete changes.language;
    if (!Object.keys(changes).length) {
      show('ok', runtimeText('form.nothing-to-save'));
      return;
    }
    const sequence = loadSequence;
    const result = await request('POST', '/v1/settings', {revision, changes});
    if (sequence !== loadSequence) return;
    if (result.status === 409) {
      current = result.body.error.current.values;
      revision = result.body.error.current.revision;
      fillForm(form, current);
      refreshAppearance();
      show('error', runtimeText('form.conflict'));
      return;
    }
    if (result.status !== 200) {
      show('error', messageFor(result.body.error, runtimeText('form.save-failed')));
      return;
    }
    current = result.body.settings.values;
    revision = result.body.settings.revision;
    fillForm(form, current);
    refreshAppearance();
    show('ok', uiText(document, 'settings.saved'));
    syncPrivacySaveButton(document, current, readForm(form));
  });

  async function renderSkillSecrets() {
    const list = document.getElementById('skill-secret-list');
    const skillForm = document.getElementById('skill-secrets-form');
    const empty = document.getElementById('skill-empty');
    if (!list || !skillForm) return;
    closeSecretConfirm(false);
    list.textContent = '';
    const listed = await request('GET', '/v1/skill-secrets');
    if (listed.status !== 200) return;
    const items = listed.body.items || [];
    for (const item of items) {
      const row = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = item.name;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = settingsText(document, 'settings.runtime.skill-secret.delete-label');
      remove.addEventListener('click', () => askSecretConfirmation(row, remove, item));
      row.appendChild(name);
      row.appendChild(remove);
      list.appendChild(row);
    }
    if (empty) empty.hidden = items.length > 0;
    list.hidden = items.length === 0;
  }

  const skillForm = document.getElementById('skill-secrets-form');
  const skillAddOpen = document.getElementById('skill-add-open');
  const skillAddCancel = document.getElementById('skill-add-cancel');
  if (skillAddOpen && skillForm) {
    skillAddOpen.addEventListener('click', () => {
      skillForm.hidden = false;
      const name = skillForm.elements.name;
      if (name) name.focus();
    });
  }
  if (skillAddCancel && skillForm) {
    skillAddCancel.addEventListener('click', () => {
      skillForm.hidden = true;
      skillForm.elements.value.value = '';
    });
  }
  if (skillForm) {
    skillForm.addEventListener('submit', async event => {
      event.preventDefault();
      const name = skillForm.elements.name.value.trim();
      const value = skillForm.elements.value.value;
      const result = await request('POST', '/v1/skill-secrets', {name, action: 'set', value});
      skillForm.elements.value.value = '';
      if (result.status !== 200) {
        show('error', messageFor(result.body.error, runtimeText('skill-secret.save-failed')));
        return;
      }
      show('ok', runtimeText('skill-secret.saved'));
      skillForm.hidden = true;
      await renderSkillSecrets();
    });
  }

  function switchImageAccount(account) {
    if (!imageForm || imageAccount === account) return;
    imageAccount = account;
    imageRevision = null;
    imageLoading = imageSaving = false;
    imageForm.reset?.();
    imageFields.disabled = true;
    removeImageKey.hidden = true;
    imageStatus.textContent = '';
  }

  function fillImageApi(config,message) {
    imageRevision = config.revision;
    imageForm.elements.base_url.value = config.base_url;
    imageForm.elements.model.value = config.model;
    imageForm.elements.api_key.value = '';
    removeImageKey.hidden = !config.api_key_set;
    imageStatus.textContent = message || runtimeText(config.api_key_set ? 'image.key-saved' : 'image.unconfigured');
    imageFields.disabled = false;
  }

  async function loadImageApi() {
    if (imageLoading) return;
    const account = imageAccount;
    imageLoading = true;
    imageStatus.textContent = runtimeText('image.reading');
    const response = await request('GET','/v1/model-api/image').catch(() => ({status:0,body:{}}));
    if (account !== imageAccount) return;
    imageLoading = false;
    if (response.status === 200 && response.body.image_api) fillImageApi(response.body.image_api);
    else imageStatus.textContent = runtimeText('image.read-failed');
  }

  async function saveImageApi(changes) {
    if (imageRevision === null || imageLoading || imageSaving) return;
    const account = imageAccount;
    imageSaving = imageFields.disabled = true;
    imageStatus.textContent = runtimeText('image.saving');
    const response = await request('POST','/v1/model-api/image',{revision:imageRevision,changes})
      .catch(() => ({status:0,body:{}}));
    if (account !== imageAccount) return;
    imageSaving = imageFields.disabled = false;
    imageForm.elements.api_key.value = '';
    if (response.status === 200 && response.body.image_api) {
      fillImageApi(response.body.image_api, runtimeText(changes.api_key === null ? 'image.key-removed' : 'image.saved'));
    } else if (response.status === 409) await loadImageApi();
    else imageStatus.textContent = messageFor(response.body.error, runtimeText('image.save-failed'));
  }

  imageForm?.addEventListener('submit',event => {
    event.preventDefault();
    const {base_url,model,api_key} = imageForm.elements;
    const secret = api_key.value.trim();
    void saveImageApi({base_url:base_url.value.trim(),model:model.value.trim(),...(secret ? {api_key:secret} : {})});
  });
  removeImageKey?.addEventListener('click',() => void saveImageApi({api_key:null}));

  if (modelForm) {
    modelRetry?.addEventListener('click', async () => {
      if (modelRetry.hidden || modelRetry.disabled) return;
      const sequence = loadSequence;
      const focused = document.activeElement === modelRetry;
      modelRetry.disabled = true;
      const loaded = await loadModelStatus(sequence, request('GET', '/v1/model-api').catch(() => null));
      if (sequence !== loadSequence) return;
      modelRetry.disabled = false;
      if (focused && (document.activeElement === modelRetry || document.activeElement === document.body)) {
        const target = loaded ? document.getElementById('model-api-override-title') : modelRetry;
        target?.focus({preventScroll:true});
      }
    });

    async function saveModelApi(changes, success) {
      if (modelRevision === null || modelFields.disabled) return;
      const sequence = loadSequence;
      if (!Object.keys(changes).length) {
        show('ok', uiText(document, 'settings.model-api.no-changes'));
        return;
      }
      modelFields.disabled = true;
      const result = await request('POST', '/v1/model-api', {revision: modelRevision, changes}).catch(() => null);
      if (sequence !== loadSequence) return;
      modelFields.disabled = false;
      modelForm.elements.api_key.value = '';
      if (result?.status === 409) {
        show('error', uiText(document, 'settings.model-api.save-conflict'));
        await load();
        return;
      }
      if (result?.status !== 200) {
        show('error', uiText(document, 'settings.model-api.save-error'));
        return;
      }
      show('ok', uiText(document, success));
      await load();
    }

    modelForm.addEventListener('submit', event => {
      event.preventDefault();
      return saveModelApi(readModelForm(modelForm), 'settings.model-api.saved');
    });
    document.getElementById('restore-platform-model').addEventListener('click', () =>
      saveModelApi({api_key: null}, 'settings.model-api.restored'));
  }

  document.getElementById('logout-form').addEventListener('submit', async event => {
    event.preventDefault();
    const result = await request('POST', '/v1/auth/logout', {});
    if (result.status !== 200) {
      show('error', messageFor(result.body.error, runtimeText('signout.failed')));
      return;
    }
    current = null;
    revision = 0;
    switchImageAccount(null);
    for (const api of mediaApis) api.setAccount(null);
    await load();
  });

  const composioCard = document.getElementById('composio-key-card');
  const composioRetry = document.getElementById('composio-retry');
  let composioConfigured = false;
  let composioItems = [];
  let composioPoll = null;
  let composioRead;
  let composioReadState = 'loading';
  const text = (key, values) => connectorsText(document, key, values);

  function composioNote(kind, text) {
    const node = document.getElementById('composio-key-message');
    if (!node) return;
    node.dataset.kind = kind;
    node.textContent = text;
  }

  function focusComposioKey() {
    const input = document.getElementById('composio-key-input');
    if (input) input.focus();
  }

  const keyJump = document.getElementById('connectors-key-jump');
  if (keyJump) keyJump.addEventListener('click', event => {
    event.preventDefault();
    focusComposioKey();
  });

  const keyForm = document.getElementById('composio-key-form');
  const keyManager = document.getElementById('composio-key-manage');
  function showKeyForm(show) {
    if (!keyManager || !keyForm) return;
    keyForm.hidden = !show;
    keyManager.setAttribute('aria-expanded', String(show));
  }
  keyManager?.addEventListener('click', () => {
    showKeyForm(keyForm.hidden);
    if (!keyForm.hidden) focusComposioKey();
  });

  function renderComposio(view, readState, message = '') {
    composioConfigured = view?.configured === true;
    composioReadState = readState;
    const badge = document.getElementById('composio-key-state');
    const input = document.getElementById('composio-key-input');
    const save = document.getElementById('composio-key-save');
    const remove = document.getElementById('composio-key-remove');
    const status = document.getElementById('composio-read-message');
    if (badge) {
      badge.textContent = view ? (composioConfigured
        ? text('connectors.key_saved_prefix') + (view.key_hint || '')
        : text('connectors.unconfigured'))
        : readState === 'loading' ? text('settings.connectors.key_state_loading')
          : text('connectors.status_unavailable');
      badge.setAttribute('data-state', view ? (composioConfigured ? 'configured' : 'unconfigured') : readState);
    }
    if (input) {
      input.disabled = !view;
      input.placeholder = composioConfigured
        ? text('connectors.key_replace_placeholder')
        : text('settings.connectors.key_placeholder');
    }
    if (status) {
      status.textContent = message;
      status.dataset.kind = readState === 'error' ? 'error' : '';
    }
    if (save) save.disabled = !view;
    if (remove) remove.hidden = !composioConfigured;
    if (keyManager) {
      keyManager.hidden = !composioConfigured;
      keyManager.textContent = text('connectors.manage_key');
      showKeyForm(!composioConfigured || readState === 'error' || Boolean(input?.value));
    }
    if (keyJump) keyJump.hidden = !view || composioConfigured;
    if (composioRetry) composioRetry.hidden = readState !== 'error';
    directory = [];
    refreshRows();
    searchDirectory();
  }

  async function syncComposio({refresh = false} = {}) {
    const sequence = loadSequence;
    if (!composioCard || (!refresh && composioRead?.sequence === sequence)) return;
    const read = composioRead = {sequence};
    const active = () => composioRead === read && sequence === loadSequence;
    let config;
    composioItems = [];
    renderComposio(null, 'loading');
    try {
      const view = await request('GET', '/v1/composio');
      if (!active()) return;
      if (view.status !== 200 || typeof view.body?.composio?.configured !== 'boolean') {
        renderComposio(null, 'error', text('connectors.read_failed'));
        return;
      }
      config = view.body.composio;
      let cached = '';
      if (config.configured) {
        const listed = await request('GET', '/v1/composio/connections');
        if (!active()) return;
        if (listed.status !== 200 || !Array.isArray(listed.body?.items)) {
          renderComposio(config, 'error', text('connectors.connections_failed'));
          return;
        }
        composioItems = listed.body.items;
        if (listed.body.sync === 'failed') cached = text('connectors.cached_note');
      }
      renderComposio(config, 'ready', cached || (config.configured ? text('connectors.synced') : ''));
      if (cached && composioRetry) composioRetry.hidden = false;
      if (composioItems.some(item => item.state === 'connecting')) startComposioPoll();
    } catch {
      if (active()) renderComposio(config, 'error', config
        ? text('connectors.connections_failed')
        : text('connectors.read_failed'));
    } finally {
      if (composioRead === read) composioRead = null;
    }
  }

  composioRetry?.addEventListener('click', () => void syncComposio());

  function startComposioPoll() {
    if (composioPoll || typeof globalThis.setInterval !== 'function') return;
    let rounds = 0;
    composioPoll = globalThis.setInterval(async () => {
      const sequence = loadSequence;
      rounds += 1;
      const pending = composioItems.filter(item => item.state === 'connecting');
      if (!pending.length || rounds > 100) {
        globalThis.clearInterval(composioPoll);
        composioPoll = null;
        return;
      }
      for (const item of pending) {
        const result = await request('GET', '/v1/composio/connections/' + item.id);
        if (sequence !== loadSequence) return;
        if (result.status === 200) {
          composioItems = composioItems.map(old => old.id === item.id ? result.body.connection : old);
        } else if (result.status === 404) {
          composioItems = composioItems.filter(old => old.id !== item.id);
        }
      }
      refreshRows();
    }, 3000);
  }

  if (keyForm) {
    keyForm.addEventListener('submit', async event => {
      event.preventDefault();
      const input = document.getElementById('composio-key-input');
      if (input?.disabled) return;
      const value = input ? String(input.value || '').trim() : '';
      if (!value) {
        composioNote('error', text('connectors.key_paste_first'));
        return;
      }
      const result = await request('POST', '/v1/composio/key', {api_key: value});
      if (input) input.value = '';
      if (result.status !== 200) {
        composioNote('error', messageFor(result.body.error, text('connectors.key_save_failed')));
        return;
      }
      composioNote('ok', text('connectors.key_saved'));
      await syncComposio({refresh:true});
    });
  }
  const composioRemove = document.getElementById('composio-key-remove');
  if (composioRemove) {
    composioRemove.addEventListener('click', async () => {
      const result = await request('POST', '/v1/composio/key', {api_key: null});
      if (result.status !== 200) {
        composioNote('error', messageFor(result.body.error, text('connectors.key_remove_failed')));
        return;
      }
      composioNote('ok', text('connectors.key_removed'));
      await syncComposio({refresh:true});
    });
  }
  const composioList = document.getElementById('connectors-catalog');
  if (composioList && composioCard) {
    composioList.addEventListener('click', async event => {
      const button = event.target && typeof event.target.closest === 'function'
        ? event.target.closest('button[data-composio-action]') : null;
      if (!button || button.disabled) return;
      const action = button.getAttribute('data-composio-action');
      if (action === 'focus-key') {
        focusComposioKey();
        return;
      }
      const row = button.closest('[data-connector-id]');
      const toolkit = row ? row.getAttribute('data-composio-toolkit') : '';
      if (!toolkit || busyApps.has(toolkit)) return;
      async function change(path, body) {
        busyApps.add(toolkit);
        button.disabled = true;
        try { return await request('POST', path, body); }
        catch { return {status: 0, body: {}}; }
        finally { busyApps.delete(toolkit); }
      }
      if (action === 'connect') {
        const popup = typeof globalThis.open === 'function' ? globalThis.open('', '_blank') : null;
        const result = await change('/v1/composio/connections', {toolkit});
        if (result.status !== 201) {
          if (popup) popup.close();
          composioNote('error', composioMessage(result.body.error, text('connectors.connect_failed'), text));
          refreshRows();
          return;
        }
        composioItems = composioItems.concat([result.body.connection]);
        refreshRows();
        composioNote('ok', text('connectors.connect_opened'));
        if (popup) {
          popup.opener = null;
          popup.location.href = result.body.redirect_url;
        } else if (globalThis.location && typeof globalThis.location.assign === 'function') {
          globalThis.location.assign(result.body.redirect_url);
        }
        startComposioPoll();
      } else if (action === 'disconnect') {
        const id = button.getAttribute('data-connection-id');
        if (!id) return;
        const result = await change('/v1/composio/connections/' + id + '/disconnect', {});
        if (result.status !== 200 && result.status !== 404) {
          composioNote('error', composioMessage(result.body.error, text('connectors.disconnect_failed'), text));
          refreshRows();
          return;
        }
        composioItems = composioItems.filter(item => item.id !== id);
        refreshRows();
        composioNote('ok', text('connectors.disconnected'));
      }
    });
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener('focus', () => { if (composioConfigured) syncComposio(); });
    }
  }

  const connectorSearch = document.getElementById('connector-search');
  const filters = document.getElementById('connectors-filters');
  const choices = [...(filters?.querySelectorAll('[data-connector-group]') || [])];
  const busyApps = new Set();
  const originalRows = [...(composioList?.querySelectorAll('[data-connector-id]') || [])];
  const known = new Set(originalRows.map(row => row.dataset.composioToolkit));
  const template = originalRows[0]?.cloneNode(true);
  let group = 'all', catalog = CONNECTOR_CATALOG, directory = [];
  let directoryTimer, directorySequence = 0;
  const applySearch = () => applyConnectorSearch(document, connectorSearch?.value, group, catalog);

  function refreshRows() {
    if (!template) return;
    const extra = extraApps(known, composioItems, directory);
    catalog = CONNECTOR_CATALOG.concat(extra);
    const focused = document.activeElement?.closest?.('[data-connector-id]')?.dataset.connectorId;
    const rows = originalRows.concat(extra.map(app => appRow(template, app)));
    const priority = row => {
      const slug = row.dataset.composioToolkit;
      const item = slug && pickConnection(composioItems, slug);
      return item?.state === 'connected' ? 0 : item ? 1 : row.dataset.category === 'composio' ? 2 : 3;
    };
    composioList.replaceChildren(...rows.sort((a, b) => priority(a) - priority(b)));
    applyComposioRows(document, composioConfigured, composioItems, composioReadState);
    for (const row of rows) {
      if (busyApps.has(row.dataset.composioToolkit)) row.querySelector('button').disabled = true;
    }
    const groups = new Set(catalog.map(row => row.category));
    const overview = document.getElementById('connectors-catalog-count');
    if (overview) overview.textContent = text('connectors.catalog_count', {apps: catalog.length, categories: groups.size});
    if (!extra.length && group === 'composio') group = 'all';
    for (const choice of choices) {
      const category = choice.dataset.connectorGroup;
      if (category === 'composio') {
        if (extra.length && !choice.isConnected) filters.append(choice);
        if (!extra.length) choice.remove();
      }
      choice.setAttribute('aria-pressed', String(group === category));
      choice.querySelector('[data-count]').textContent = filterConnectorCatalog('', catalog, category).length;
    }
    applySearch();
    if (focused) rows.find(row => row.dataset.connectorId === focused)?.querySelector('button').focus({preventScroll:true});
  }

  function searchDirectory() {
    const sequence = ++directorySequence;
    clearTimeout(directoryTimer);
    const note = document.getElementById('connectors-directory-note');
    if (!connectorSearch || !note) return;
    note.textContent = '';
    connectorSearch.placeholder = text(composioConfigured ? 'connectors.search_all' : 'settings.connectors.search_placeholder');
    if (!composioConfigured || composioReadState !== 'ready' ||
        globalThis.location?.pathname !== '/settings/connectors') return;
    const query = connectorSearch.value.trim();
    directoryTimer = setTimeout(async () => {
      try {
        const response = await request('GET', '/v1/composio/toolkits' + (query ? '?search=' + encodeURIComponent(query) : ''));
        if (sequence !== directorySequence) return;
        if (response.status !== 200 || !Array.isArray(response.body?.items)) throw new Error();
        directory = response.body.items;
        refreshRows();
      } catch {
        if (sequence === directorySequence) note.textContent = text('connectors.directory_failed');
      }
    }, query ? 300 : 0);
  }

  if (connectorSearch && filters) {
    const extra = document.createElement('button');
    extra.type = 'button';
    extra.dataset.connectorGroup = 'composio';
    extra.textContent = 'Composio ';
    const count = document.createElement('span');
    count.dataset.count = '';
    extra.append(count);
    choices.push(extra);
    for (const choice of choices) {
      choice.addEventListener('click', () => {
        group = choice.dataset.connectorGroup;
        for (const option of choices) option.setAttribute('aria-pressed', String(option === choice));
        applySearch();
      });
    }
    filters.hidden = false;
    connectorSearch.addEventListener('input', () => { applySearch(); searchDirectory(); });
    connectorSearch.addEventListener('search', applySearch);
    refreshRows();
  }

  const addMcp = document.getElementById('add-mcp-server');
  const mcpAck = document.getElementById('mcp-dialog-ack');
  if (addMcp) {
    addMcp.addEventListener('click', () => syncMcpDialog(document, true));
  }
  if (mcpAck) {
    mcpAck.addEventListener('click', () => syncMcpDialog(document, false));
  }
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const dialog = document.getElementById('mcp-dialog');
    if (dialog && !dialog.hidden) {
      event.preventDefault();
      syncMcpDialog(document, false);
      return;
    }
    if (pendingSecretConfirm) {
      event.preventDefault();
      closeSecretConfirm(true);
    }
  });

  globalThis.addEventListener('hashchange', renderView);
  renderView();
  return load();
}

if (globalThis.document && globalThis.document.getElementById('settings-form')) {
  mount(globalThis.document);
}
