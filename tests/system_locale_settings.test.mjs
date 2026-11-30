import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {createPageHandler} from '../runtime/flybot-workspace-web/src/pages.js';
import {SETTINGS_MESSAGES, SHELL_MESSAGES} from '../flybot_workspace/static/shell/system-locale-catalog.mjs';

const staticUrl = new URL('../flybot_workspace/static/', import.meta.url);
const settingsHtml = await readFile(new URL('settings/index.html', staticUrl), 'utf8');
const markup = /<[a-z][\w-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
const markers = /\bdata-ui-(text|title|label|placeholder|alt)="([^"]+)"/g;
const fields = {title: 'title', label: 'aria-label', placeholder: 'placeholder', alt: 'alt'};
const occurrences = (haystack, needle) => haystack.split(needle).length - 1;

test('Settings locale markers resolve to Chinese and English phrases that match the markup', () => {
  const referenced = new Set();
  for (const match of settingsHtml.matchAll(markup)) {
    const [tag] = match;
    for (const [, kind, key] of tag.matchAll(markers)) {
      assert.match(key, /^(settings|shell)\.[a-z][a-z0-9_.-]*$/);
      const pair = SETTINGS_MESSAGES[key] ?? SHELL_MESSAGES[key];
      assert.ok(pair?.length === 2 && pair.every(phrase => typeof phrase === 'string' && phrase.trim()), key);
      if (Object.hasOwn(SETTINGS_MESSAGES, key)) referenced.add(key);
      if (kind === 'text') {
        const name = tag.match(/^<([\w-]+)/)[1];
        const end = settingsHtml.indexOf(`</${name}>`, match.index + tag.length);
        assert.equal(settingsHtml.slice(match.index + tag.length, end).trim(), pair[0], key);
      } else {
        const attribute = tag.match(new RegExp(`\\s${fields[kind]}="([^"]*)"`));
        assert.equal(attribute?.[1], pair[0], key);
      }
    }
  }
  // The connector directory rows are the first Settings panel to carry markers on every control.
  for (const key of ['settings.connectors.connect', 'settings.connectors.loading',
    'settings.connectors.loading_hint', 'settings.connectors.unavailable',
    'settings.connectors.unavailable_hint']) {
    assert.ok(referenced.has(key), key);
  }
});

test('English Settings render localizes every connector row and leaves no Chinese in that panel', async () => {
  const page = createPageHandler({pagesDir: fileURLToPath(staticUrl), identity: {instanceId: 'a'.repeat(32)},
    getSystemLanguage: async () => 'en'});
  const response = await page(new Request('http://localhost/api/flybot-workspace/page?path=/settings'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-language'), 'en');
  const html = await response.text();
  assert.match(html, /<title[^>]*>Settings · FlyBot<\/title>/);

  const texts = [
    ['settings.connectors.connect', '+ Connect', '+ 连接'],
    ['settings.connectors.loading', 'Reading…', '正在读取…'],
    ['settings.connectors.unavailable', 'Not connected', '未接通'],
  ];
  for (const [key, english, chinese] of texts) {
    const slots = occurrences(html, `data-ui-text="${key}"`);
    assert.ok(slots > 0, `${key} has no rendered control`);
    assert.equal(occurrences(html, `>${english}<`), slots, `${key} left ${chinese} in the English render`);
    assert.equal(occurrences(html, chinese), 0, `${key} left ${chinese} in the English render`);
  }

  const titles = [
    ['settings.connectors.loading_hint', 'Reading the connection configuration.', '正在读取连接配置。'],
    ['settings.connectors.unavailable_hint',
      'Not connected: Composio does not have this app, so it cannot be connected yet.',
      '未接通：Composio 没有这个应用，暂时不能连接。'],
  ];
  for (const [key, english, chinese] of titles) {
    const slots = occurrences(html, `data-ui-title="${key}"`);
    assert.ok(slots > 0, `${key} has no rendered control`);
    assert.equal(occurrences(html, `title="${english}"`), slots, `${key} left ${chinese} in the English render`);
    assert.equal(occurrences(html, chinese), 0, `${key} left ${chinese} in the English render`);
  }
});

test('English Settings render localizes the media, skill and channel panels and keeps only native language names', async () => {
  const page = createPageHandler({pagesDir: fileURLToPath(staticUrl), identity: {instanceId: 'a'.repeat(32)},
    getSystemLanguage: async () => 'en'});
  const response = await page(new Request('http://localhost/api/flybot-workspace/page?path=/settings'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-language'), 'en');
  const html = await response.text();

  const slots = [
    ['settings.image-api.key-placeholder', 'data-ui-placeholder', 'Leave blank to keep the saved key', '留空保留已保存密钥'],
    ['settings.image-api.save', 'data-ui-text', 'Save image configuration', '保存图片配置'],
    ['settings.skills-secrets.back', 'data-ui-text', '‹ Skill configuration', '‹ 技能配置'],
    ['settings.back', 'data-ui-label', 'Back to settings', '返回设置'],
    ['settings.channels.whatsapp-label', 'data-ui-label', 'WhatsApp setup guide', 'WhatsApp 接入说明'],
    ['settings.channels.help', 'data-ui-text', 'Setup guide', '接入说明'],
    ['shell.account.menu', 'data-ui-label', 'Account menu', '账户菜单'],
  ];
  for (const [key, marker, english, chinese] of slots) {
    assert.ok(occurrences(html, `${marker}="${key}"`) > 0, `${key} has no marker in the render`);
    assert.ok(occurrences(html, english) > 0, `${key} rendered no English phrase`);
    assert.equal(occurrences(html, chinese), 0, `${key} left ${chinese} in the English render`);
  }
  assert.match(html, /id="appearance-toggle"[^>]*><span data-ui-text="settings.appearance.light">Light<\/span>/);
  assert.doesNotMatch(html, />浅色</);

  const visible = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '');
  // Language names stay in their native script on purpose: they are option labels.
  const languageName = /<option value="(?:zh-CN|zh-HK|zh-TW|zh-Hant|ja)">[^<]*<\/option>/g;
  assert.equal([...visible.matchAll(languageName)].length, 7, 'both language pickers keep their native names');
  const leftovers = [...visible.replace(languageName, '').matchAll(/[\u4e00-\u9fff]+/g)].map(match => match[0]);
  assert.deepEqual(leftovers, [],
    'Every other Chinese phrase in the Settings markup needs a data-ui-* marker so the English render is fully English');
});

test('Chinese Settings render keeps every phrase the new markers wrap', async () => {
  const page = createPageHandler({pagesDir: fileURLToPath(staticUrl), identity: {instanceId: 'a'.repeat(32)},
    getSystemLanguage: async () => 'zh-CN'});
  const response = await page(new Request('http://localhost/api/flybot-workspace/page?path=/settings'));
  assert.equal(response.status, 200);
  const html = await response.text();
  for (const chinese of ['图片 API 密钥', '保存图片配置', '视频 API 密钥', '音乐 API 密钥', 'Meshy API 密钥',
    '我的密钥', '+ 添加密钥', '保存技能密钥', '‹ 技能配置', '‹ Agent 渠道',
    'WhatsApp 接入说明', '接入说明', '正在编写 Skill?', '账户菜单', '浅色']) {
    assert.ok(occurrences(html, chinese) > 0, `${chinese} disappeared from the Chinese render`);
  }
  const cjkLines = text => text.split('\n').filter(line => /[\u4e00-\u9fff]/.test(line)).length;
  assert.equal(cjkLines(html), cjkLines(settingsHtml), 'the Chinese render keeps every Chinese line of the markup');
});
