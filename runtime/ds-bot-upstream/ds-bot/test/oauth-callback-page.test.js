import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildOAuthCallbackResponse,
  escapeHtml,
  preferredCallbackLang,
  renderOAuthCallbackPage,
} from '../src/host/oauth-callback-page.js'

test('preferredCallbackLang parses Accept-Language headers with q-values and BCP 47 prefixes', () => {
  assert.equal(preferredCallbackLang(undefined), 'en')
  assert.equal(preferredCallbackLang(''), 'en')
  assert.equal(preferredCallbackLang('zh-CN,zh;q=0.9,en;q=0.8'), 'zh')
  assert.equal(preferredCallbackLang('en-US,en;q=0.9,zh-CN;q=0.5'), 'en')
  assert.equal(preferredCallbackLang('fr-FR,fr;q=0.9,zh-Hans;q=0.7'), 'zh')
  assert.equal(preferredCallbackLang('zh-CN;q=0,en;q=0.5'), 'en')
  assert.equal(preferredCallbackLang('ja-JP,ko-KR;q=0.8'), 'en')
  // Must not match unrelated language tags that merely start with "en" or "zh" without a hyphen.
  assert.equal(preferredCallbackLang('zho,enm'), 'en')
})

test('renderOAuthCallbackPage renders DS Bot Whale stage, status badge, inline favicon, and strictly escapes inputs', () => {
  const okHtml = renderOAuthCallbackPage({
    ok: true,
    title: 'Signed in <script>alert(1)</script>',
    body: 'Close & return "now"',
    lang: 'zh',
    scriptNonce: 'AbCdEfGhIjKlMnOpQrStUv',
  })
  assert.match(okHtml, /^<!doctype html>/i)
  assert.match(okHtml, /<html lang="zh-CN">/)
  assert.match(okHtml, /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml;charset=utf-8,/)
  assert.match(okHtml, /id="dsb-whale"/)
  assert.match(okHtml, /mark-badge-ok/)
  assert.match(okHtml, /data-ok="1"/)
  assert.match(okHtml, /<canvas id="dsb-fx"/)
  assert.match(okHtml, /<script nonce="AbCdEfGhIjKlMnOpQrStUv">/)
  assert.ok(okHtml.includes('Signed in &lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(okHtml.includes('Close &amp; return &quot;now&quot;'))
  assert.ok(!okHtml.includes('<script>alert(1)</script>'))

  const errHtml = renderOAuthCallbackPage({
    ok: false,
    title: 'Sign-in failed',
    body: 'Try again.',
    lang: 'en',
    scriptNonce: 'invalid nonce!',
  })
  assert.match(errHtml, /<html lang="en">/)
  assert.match(errHtml, /mark-badge-err/)
  assert.ok(!errHtml.includes('data-ok="1"'))
  assert.ok(!errHtml.includes('<script'))
  assert.ok(!errHtml.includes('<canvas'))
})

test('buildOAuthCallbackResponse binds a fresh per-request CSP nonce and security headers', () => {
  const first = buildOAuthCallbackResponse({
    ok: true,
    title: 'Signed in to DS Bot',
    body: 'You can close this tab and return to DS Bot.',
    lang: 'en',
    closeConnection: true,
  })
  const second = buildOAuthCallbackResponse({
    ok: true,
    title: 'Signed in to DS Bot',
    body: 'You can close this tab and return to DS Bot.',
    lang: 'en',
  })

  assert.equal(first.headers['content-type'], 'text/html; charset=utf-8')
  assert.equal(first.headers['cache-control'], 'no-store')
  assert.equal(first.headers['x-frame-options'], 'DENY')
  assert.equal(first.headers['x-content-type-options'], 'nosniff')
  assert.equal(first.headers['referrer-policy'], 'no-referrer')
  assert.equal(first.headers.connection, 'close')
  assert.equal(second.headers.connection, undefined)

  const m1 = first.headers['content-security-policy'].match(/script-src 'nonce-([A-Za-z0-9_-]{16,64})'/)
  const m2 = second.headers['content-security-policy'].match(/script-src 'nonce-([A-Za-z0-9_-]{16,64})'/)
  assert.ok(m1 && m2)
  assert.notEqual(m1[1], m2[1])
  assert.ok(first.html.includes(`<script nonce="${m1[1]}">`))
  assert.ok(second.html.includes(`<script nonce="${m2[1]}">`))
  assert.match(first.headers['content-security-policy'], /^default-src 'none'/)
  assert.equal(escapeHtml(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;')
})
