// Auto-detected local preview helpers and in-page element picker for Bot Browser.
// Pure module (no React): URL classification, viewport/appearance/zoom presets,
// Shadow-DOM-isolated element picker script, and chat prompt formatters.

export const PREVIEW_VIEWPORTS = [
  ['fit', null],
  ['desktop', 1280],
  ['tablet', 768],
  ['phone', 390],
]

export const PREVIEW_APPEARANCES = ['system', 'light', 'dark']
export const PREVIEW_ZOOMS = [100, 150, 200]
export const CONSOLE_ERRORS_VISIBLE_LIMIT = 8

/** Strips credentials, query parameters, and hash fragments from an http(s) URL before sharing to chat. */
export function sanitizePreviewUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return ''
  const trimmed = rawUrl.trim()
  if (trimmed === '') return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return ''
  }
}

/** Sanitizes a console error source string: strips query/hash from http(s) URLs while keeping relative file paths. */
export function sanitizeErrorSource(rawSource) {
  if (typeof rawSource !== 'string') return ''
  const trimmed = rawSource.trim()
  if (trimmed === '') return ''
  if (/^https?:\/\//i.test(trimmed)) return sanitizePreviewUrl(trimmed)
  return trimmed.split(/[?#]/)[0]
}

export function nextAppearance(current) {
  const index = PREVIEW_APPEARANCES.indexOf(current)
  return PREVIEW_APPEARANCES[(index + 1) % PREVIEW_APPEARANCES.length]
}

export function nextZoom(current) {
  const index = PREVIEW_ZOOMS.indexOf(Number(current))
  return PREVIEW_ZOOMS[(index + 1) % PREVIEW_ZOOMS.length]
}

function isLoopbackIpv4(host) {
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return false
  return Number(match[1]) <= 255 && Number(match[2]) <= 255 && Number(match[3]) <= 255
}

function isPrivateLanIpv4(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return false
  const [a, b, c, d] = match.slice(1).map(Number)
  if (a > 255 || b > 255 || c > 255 || d > 255) return false
  if (a === 10) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  return false
}

/**
 * Returns true when `rawUrl` looks like a local dev/preview server:
 * - Loopback hosts (`localhost`, `*.localhost`, `127.x.y.z`, `[::1]`, `0.0.0.0`) over http(s)
 * - RFC1918 LAN dev servers with an explicit non-default port (e.g. `192.168.1.5:5173`)
 */
export function isLocalPreviewUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (trimmed === '') return false
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host === '::1'
    || host === '0.0.0.0'
    || isLoopbackIpv4(host)
  ) {
    return true
  }
  if (isPrivateLanIpv4(host) && parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
    return true
  }
  return false
}

// Cancel any active in-page element picker cleanly without throwing.
export const ELEMENT_PICKER_CANCEL_SCRIPT = `(() => {
  try {
    if (typeof window.__dsbPickerCancel === 'function') {
      window.__dsbPickerCancel();
      return true;
    }
  } catch {}
  return false;
})()`

// Builds a self-contained Shadow-DOM element picker script injected into the guest page.
// Resolves to `{ cancelled: true }` on Escape/cancel, or a structured element payload on click.
export function buildElementPickerScript({
  accent = 'Highlight',
  tagBg = 'CanvasText',
  tagInk = 'Canvas',
} = {}) {
  const safeAccent = typeof accent === 'string' && /^[\w#(),.%\s-]+$/u.test(accent.trim()) ? accent.trim() : 'Highlight'
  const safeTagBg = typeof tagBg === 'string' && /^[\w#(),.%\s-]+$/u.test(tagBg.trim()) ? tagBg.trim() : 'CanvasText'
  const safeTagInk = typeof tagInk === 'string' && /^[\w#(),.%\s-]+$/u.test(tagInk.trim()) ? tagInk.trim() : 'Canvas'
  return `(() => new Promise((resolve) => {
  try {
    if (typeof window.__dsbPickerCancel === 'function') window.__dsbPickerCancel();
  } catch {}

  const mountRoot = document.documentElement || document.body;
  if (!mountRoot) {
    resolve({ cancelled: true });
    return;
  }

  try {
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }
  } catch {}

  const ROOT_ID = '__dsb_el_picker_root__';
  const prevRoot = document.getElementById(ROOT_ID);
  if (prevRoot) prevRoot.remove();

  const TOP_LAYER = String((2 ** 31) - 1);
  const ACCENT = ${JSON.stringify(safeAccent)};
  const TAG_BG = ${JSON.stringify(safeTagBg)};
  const TAG_INK = ${JSON.stringify(safeTagInk)};

  const host = document.createElement('div');
  host.id = ROOT_ID;
  host.style.cssText = 'position:fixed;inset:0;pointer-events:auto;margin:0;padding:0;border:0;background:transparent;';
  host.style.setProperty('z-index', TOP_LAYER);
  const shadow = host.attachShadow({ mode: 'open' });
  const styleEl = document.createElement('style');
  styleEl.textContent =
    ':host{all:initial;position:fixed;inset:0;pointer-events:auto;}'
    + '.shield{position:fixed;inset:0;pointer-events:auto;cursor:crosshair;background:transparent;}'
    + '.box{position:fixed;display:none;box-sizing:border-box;border:2px solid ' + ACCENT + ';background:color-mix(in srgb,' + ACCENT + ' 14%,transparent);border-radius:4px;pointer-events:none;transition:left 40ms linear,top 40ms linear,width 40ms linear,height 40ms linear;}'
    + '.tag{position:fixed;display:none;align-items:center;gap:6px;max-width:min(360px,calc(100vw - 16px));padding:3px 8px;border-radius:6px;background:' + TAG_BG + ';color:' + TAG_INK + ';font:500 11px/16px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:nowrap;box-shadow:0 4px 14px color-mix(in srgb,' + TAG_BG + ' 32%,transparent);pointer-events:none;}'
    + '.tag .comp{flex:none;color:' + ACCENT + ';font-weight:600;}'
    + '.tag .name{min-width:0;overflow:hidden;text-overflow:ellipsis;}'
    + '.tag .dim{flex:none;opacity:0.72;font-variant-numeric:tabular-nums;}';
  const shield = document.createElement('div');
  shield.className = 'shield';
  const box = document.createElement('div');
  box.className = 'box';
  const tagEl = document.createElement('div');
  tagEl.className = 'tag';
  shadow.appendChild(styleEl);
  shadow.appendChild(shield);
  shadow.appendChild(box);
  shadow.appendChild(tagEl);
  mountRoot.appendChild(host);

  const prevCursor = document.documentElement ? document.documentElement.style.cursor : '';
  if (document.documentElement) document.documentElement.style.cursor = 'crosshair';

  let settled = false;
  let currentTarget = null;
  let rafId = 0;

  const cssEsc = (value) => {
    try {
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(String(value));
    } catch {}
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
  };

  const meaningfulClasses = (el) => {
    if (!el || !el.classList) return [];
    const out = [];
    for (const cls of el.classList) {
      if (!cls || cls.length > 48) continue;
      out.push(cls);
      if (out.length >= 6) break;
    }
    return out;
  };

  const isUnique = (selector) => {
    try {
      return document.querySelectorAll(selector).length === 1;
    } catch {
      return false;
    }
  };

  const buildSelector = (el) => {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) {
      const byId = '#' + cssEsc(el.id);
      if (isUnique(byId)) return byId;
    }
    for (const attr of ['data-testid', 'data-test', 'data-cy', 'aria-label']) {
      const val = el.getAttribute && el.getAttribute(attr);
      if (val && val.length <= 64) {
        const candidate = el.tagName.toLowerCase() + '[' + attr + '="' + val.replace(/["\\\\]/g, '\\\\$&') + '"]';
        if (isUnique(candidate)) return candidate;
      }
    }
    const parts = [];
    let node = el;
    for (let depth = 0; node && node.nodeType === 1 && depth < 5; depth += 1) {
      const name = node.tagName.toLowerCase();
      if (node.id) {
        const byId = '#' + cssEsc(node.id);
        if (isUnique(byId)) {
          parts.unshift(byId);
          break;
        }
      }
      const classes = meaningfulClasses(node).slice(0, 2);
      let segment = name + (classes.length ? '.' + classes.map(cssEsc).join('.') : '');
      const parent = node.parentElement;
      if (parent) {
        let sameTagIndex = 0;
        let sameTagCount = 0;
        for (const sib of parent.children) {
          if (sib.tagName === node.tagName) {
            sameTagCount += 1;
            if (sib === node) sameTagIndex = sameTagCount;
          }
        }
        if (sameTagCount > 1 && !classes.length) segment += ':nth-of-type(' + sameTagIndex + ')';
      }
      parts.unshift(segment);
      const joined = parts.join(' > ');
      if (isUnique(joined)) return joined;
      node = parent;
    }
    return parts.join(' > ');
  };

  const detectFrameworkComponent = (el) => {
    let component = null;
    let source = null;
    try {
      let node = el;
      for (let hops = 0; node && hops < 6 && !component; hops += 1) {
        const keys = Object.keys(node);
        const fiberKey = keys.find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
        if (fiberKey) {
          let fiber = node[fiberKey];
          for (let steps = 0; fiber && steps < 25; steps += 1) {
            const type = fiber.type;
            const rawName = typeof type === 'function'
              ? (type.displayName || type.name)
              : (type && typeof type === 'object' ? (type.displayName || type.render?.displayName || type.render?.name || type.type?.displayName || type.type?.name) : null);
            if (rawName && /^[A-Z]/.test(rawName) && rawName !== 'Fragment' && rawName !== 'Suspense') {
              component = String(rawName).slice(0, 80);
              const dbg = fiber._debugSource || fiber._debugOwner?._debugSource;
              if (dbg && dbg.fileName) {
                source = String(dbg.fileName).slice(-120) + (dbg.lineNumber ? ':' + dbg.lineNumber : '');
              }
              break;
            }
            fiber = fiber.return;
          }
        }
        if (!component && node.__vueParentComponent) {
          const vtype = node.__vueParentComponent.type;
          const vname = vtype && (vtype.name || vtype.__name);
          if (vname) component = String(vname).slice(0, 80);
          if (vtype && vtype.__file) source = String(vtype.__file).slice(-120);
        }
        node = node.parentElement;
      }
    } catch {}
    return { component, source };
  };

  const SENSITIVE_FIELD_RE = /password|passwd|secret|token|api[-_]?key|auth|cvv|cvc|card|ssn|otp/i;
  const BUTTON_INPUT_TYPES = { button: true, submit: true, reset: true };

  const isSensitiveInput = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (tag !== 'input' && tag !== 'textarea') return false;
    const type = String(el.getAttribute('type') || '').toLowerCase();
    if (type === 'password' || type === 'hidden') return true;
    const ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
    if (ac.includes('password') || ac.includes('cc-') || ac.includes('one-time-code')) return true;
    const hints = [
      el.getAttribute('name'),
      el.id,
      el.getAttribute('aria-label'),
      el.getAttribute('placeholder'),
    ].filter(Boolean).join(' ');
    return SENSITIVE_FIELD_RE.test(hints);
  };

  const isFormValueElement = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea') return true;
    if (tag !== 'input') return false;
    const type = String(el.getAttribute('type') || 'text').toLowerCase();
    return !BUTTON_INPUT_TYPES[type];
  };

  const SAFE_HTML_ATTRS = {
    id: true, class: true, role: true, type: true, name: true,
    'aria-label': true, placeholder: true, 'data-testid': true, 'data-test': true, 'data-cy': true,
  };

  const compactHtml = (el) => {
    try {
      const tag = el.tagName.toLowerCase();
      if (isSensitiveInput(el)) {
        const type = el.getAttribute('type') || 'password';
        return '<' + tag + ' type="' + type + '" value="[redacted]">';
      }
      const attrs = [];
      for (const attrName of Object.keys(SAFE_HTML_ATTRS)) {
        const val = el.getAttribute ? el.getAttribute(attrName) : null;
        if (val != null && val !== '') {
          attrs.push(attrName + '="' + String(val).replace(/\\s+/g, ' ').replace(/"/g, '&quot;').slice(0, 80) + '"');
        }
      }
      const open = '<' + tag + (attrs.length ? ' ' + attrs.join(' ') : '') + '>';
      if (tag === 'input' || tag === 'img' || tag === 'br' || tag === 'hr') {
        return open.slice(0, 320);
      }
      const text = isFormValueElement(el)
        ? ''
        : String(el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
      return (open + text + '</' + tag + '>').slice(0, 320);
    } catch {}
    return '';
  };

  const inspectElement = (el) => {
    const rect = el.getBoundingClientRect();
    const cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
    const { component, source } = detectFrameworkComponent(el);
    const sensitive = isSensitiveInput(el);
    const formField = isFormValueElement(el);
    const rawText = sensitive
      ? ''
      : (formField
          ? String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || '')
          : String(el.innerText || el.getAttribute('aria-label') || el.getAttribute('alt') || (el.tagName === 'INPUT' ? el.value : '') || ''))
          .replace(/\\s+/g, ' ')
          .trim()
          .slice(0, 200);
    const styles = {};
    if (cs) {
      const pickStyle = (key, prop) => {
        const val = cs.getPropertyValue(prop);
        if (val && val !== 'normal' && val !== 'none' && val !== '0px' && val !== 'rgba(0, 0, 0, 0)') {
          styles[key] = val.trim().slice(0, 64);
        }
      };
      pickStyle('display', 'display');
      pickStyle('color', 'color');
      pickStyle('backgroundColor', 'background-color');
      pickStyle('fontSize', 'font-size');
      pickStyle('fontWeight', 'font-weight');
      pickStyle('padding', 'padding');
      pickStyle('margin', 'margin');
      pickStyle('borderRadius', 'border-radius');
      pickStyle('gap', 'gap');
    }
    const tag = el.tagName.toLowerCase();
    const safeType = String(el.getAttribute('type') || 'password').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'password';
    return {
      cancelled: false,
      tag,
      id: sensitive ? '' : (el.id ? String(el.id).slice(0, 80) : ''),
      classes: sensitive ? [] : meaningfulClasses(el),
      selector: sensitive ? (tag + '[type="' + safeType + '"]') : buildSelector(el),
      role: String(el.getAttribute('role') || '').slice(0, 40),
      ariaLabel: sensitive ? '' : String(el.getAttribute('aria-label') || '').slice(0, 120),
      component,
      source,
      text: rawText,
      html: compactHtml(el),
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      styles,
      url: (() => {
        try {
          const u = new URL(String(location.href || ''));
          return u.protocol === 'http:' || u.protocol === 'https:' ? (u.origin + u.pathname) : '';
        } catch { return ''; }
      })(),
      title: String(document.title || '').slice(0, 140),
    };
  };

  const renderOverlay = (el) => {
    if (!el || el === host || el.nodeType !== 1) {
      box.style.display = 'none';
      tagEl.style.display = 'none';
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      box.style.display = 'none';
      tagEl.style.display = 'none';
      return;
    }
    const cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
    box.style.display = 'block';
    box.style.left = rect.left + 'px';
    box.style.top = rect.top + 'px';
    box.style.width = rect.width + 'px';
    box.style.height = rect.height + 'px';
    const computedRad = cs && typeof cs.getPropertyValue === 'function' ? cs.getPropertyValue('border-radius') : '';
    const radProp = 'border' + 'Radius';
    box.style[radProp] = computedRad && computedRad !== '0px' ? computedRad : '4px';

    const { component } = detectFrameworkComponent(el);
    const labelName = el.tagName.toLowerCase()
      + (el.id ? '#' + el.id : '')
      + meaningfulClasses(el).slice(0, 2).map(c => '.' + c).join('');
    tagEl.textContent = '';
    if (component) {
      const cSpan = document.createElement('span');
      cSpan.className = 'comp';
      cSpan.textContent = component;
      tagEl.appendChild(cSpan);
    }
    const nameSpan = document.createElement('span');
    nameSpan.className = 'name';
    nameSpan.textContent = labelName;
    tagEl.appendChild(nameSpan);
    const dim = document.createElement('span');
    dim.className = 'dim';
    dim.textContent = Math.round(rect.width) + '×' + Math.round(rect.height);
    tagEl.appendChild(dim);
    tagEl.style.display = 'inline-flex';

    const tagRect = tagEl.getBoundingClientRect();
    const topAbove = rect.top - tagRect.height - 6;
    const topBelow = rect.bottom + 6;
    const top = topAbove >= 6 ? topAbove : (topBelow + tagRect.height <= window.innerHeight - 6 ? topBelow : Math.max(6, rect.top + 6));
    const left = Math.max(6, Math.min(rect.left, window.innerWidth - tagRect.width - 6));
    tagEl.style.top = top + 'px';
    tagEl.style.left = left + 'px';
  };

  const targetAt = (x, y) => {
    const prevHostPe = host.style.pointerEvents;
    const prevShieldPe = shield.style.pointerEvents;
    host.style.pointerEvents = 'none';
    shield.style.pointerEvents = 'none';
    try {
      let el = document.elementFromPoint(x, y);
      if (!el || el === host || host.contains(el)) return null;
      for (let depth = 0; depth < 8 && el && el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function'; depth += 1) {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === el || inner === host || host.contains(inner)) break;
        el = inner;
      }
      return el;
    } finally {
      host.style.pointerEvents = prevHostPe;
      shield.style.pointerEvents = prevShieldPe;
    }
  };

  const onMove = (event) => {
    const next = targetAt(event.clientX, event.clientY);
    if (!next) return;
    currentTarget = next;
    if (!rafId) {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (!settled) renderOverlay(currentTarget);
      });
    }
  };

  const onRelayout = () => {
    if (!settled && currentTarget) renderOverlay(currentTarget);
  };

  const blockEvent = (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  const onClick = (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.detail === 0 && event.clientX === 0 && event.clientY === 0) return;
    const el = targetAt(event.clientX, event.clientY) || currentTarget;
    if (!el) {
      finish({ cancelled: true });
      return;
    }
    finish(inspectElement(el));
  };

  const onKeyDown = (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === 'Escape') {
      finish({ cancelled: true });
    }
  };

  const cleanup = () => {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (typeof shield.removeEventListener === 'function') {
      shield.removeEventListener('pointermove', onMove, true);
      shield.removeEventListener('mousemove', onMove, true);
      shield.removeEventListener('pointerdown', blockEvent, true);
      shield.removeEventListener('mousedown', blockEvent, true);
      shield.removeEventListener('mouseup', blockEvent, true);
      shield.removeEventListener('auxclick', blockEvent, true);
      shield.removeEventListener('contextmenu', blockEvent, true);
      shield.removeEventListener('click', onClick, true);
    }
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('mousemove', onMove, true);
    window.removeEventListener('pointerdown', blockEvent, true);
    window.removeEventListener('mousedown', blockEvent, true);
    window.removeEventListener('mouseup', blockEvent, true);
    window.removeEventListener('auxclick', blockEvent, true);
    window.removeEventListener('contextmenu', blockEvent, true);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', blockEvent, true);
    window.removeEventListener('keypress', blockEvent, true);
    window.removeEventListener('scroll', onRelayout, true);
    window.removeEventListener('resize', onRelayout, true);
    if (document.documentElement) document.documentElement.style.cursor = prevCursor;
    host.remove();
    if (window.__dsbPickerCancel === cancelFn) delete window.__dsbPickerCancel;
  };

  const finish = (result) => {
    if (settled) return;
    settled = true;
    cleanup();
    resolve(result);
  };

  const cancelFn = () => finish({ cancelled: true });
  window.__dsbPickerCancel = cancelFn;

  if (typeof shield.addEventListener === 'function') {
    shield.addEventListener('pointermove', onMove, true);
    shield.addEventListener('mousemove', onMove, true);
    shield.addEventListener('pointerdown', blockEvent, true);
    shield.addEventListener('mousedown', blockEvent, true);
    shield.addEventListener('mouseup', blockEvent, true);
    shield.addEventListener('auxclick', blockEvent, true);
    shield.addEventListener('contextmenu', blockEvent, true);
    shield.addEventListener('click', onClick, true);
  }
  window.addEventListener('pointermove', onMove, true);
  window.addEventListener('mousemove', onMove, true);
  window.addEventListener('pointerdown', blockEvent, true);
  window.addEventListener('mousedown', blockEvent, true);
  window.addEventListener('mouseup', blockEvent, true);
  window.addEventListener('auxclick', blockEvent, true);
  window.addEventListener('contextmenu', blockEvent, true);
  window.addEventListener('click', onClick, true);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', blockEvent, true);
  window.addEventListener('keypress', blockEvent, true);
  window.addEventListener('scroll', onRelayout, true);
  window.addEventListener('resize', onRelayout, true);
}))()`
}

export const ELEMENT_PICKER_START_SCRIPT = buildElementPickerScript()

/** Short badge label for a picked element (e.g. `button.primary-btn` or `#save`). */
export function pickedElementLabel(picked) {
  if (!picked || typeof picked !== 'object') return ''
  const tag = String(picked.tag || 'element').toLowerCase()
  const id = picked.id ? `#${picked.id}` : ''
  const classes = Array.isArray(picked.classes) && picked.classes.length > 0
    ? picked.classes.slice(0, 2).map(cls => `.${cls}`).join('')
    : ''
  return `${tag}${id}${classes}`
}

/** Formats a picked element (plus optional user instruction) into a concise chat reference block. */
export function formatPickedElementMessage(picked, note = '') {
  if (!picked || typeof picked !== 'object') return String(note ?? '').trim()
  const label = pickedElementLabel(picked)
  const componentSuffix = picked.component
    ? ` (${picked.component}${picked.source ? ` · ${picked.source}` : ''})`
    : ''
  const lines = [`[Browser element] \`<${label}>\`${componentSuffix}`]
  const safeUrl = sanitizePreviewUrl(picked.url)
  if (safeUrl) lines.push(`- Page: ${safeUrl}`)
  if (picked.selector) lines.push(`- Selector: \`${picked.selector}\``)
  if (picked.rect && Number.isFinite(picked.rect.width) && Number.isFinite(picked.rect.height)) {
    lines.push(`- Size: ${picked.rect.width}×${picked.rect.height} px`)
  }
  if (picked.text) lines.push(`- Text: "${String(picked.text).replace(/\s+/g, ' ').trim()}"`)
  if (picked.styles && typeof picked.styles === 'object') {
    const styleEntries = Object.entries(picked.styles)
      .filter(([, value]) => typeof value === 'string' && value.trim() !== '')
      .map(([key, value]) => `${key.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`)}: ${value}`)
    if (styleEntries.length > 0) lines.push(`- Styles: ${styleEntries.join('; ')}`)
  }
  if (picked.html) lines.push(`- HTML: \`${String(picked.html).replace(/\s+/g, ' ').trim().replace(/`/g, "'")}\``)
  const trimmedNote = String(note ?? '').trim()
  return trimmedNote ? `${lines.join('\n')}\n\n${trimmedNote}` : lines.join('\n')
}

/** Formats recent console errors from the active browser tab into a concise chat reference block. */
export function formatConsoleErrorsMessage(errors, pageUrl = '') {
  const list = Array.isArray(errors) ? errors.filter(item => item && typeof item.message === 'string' && item.message.trim() !== '') : []
  if (list.length === 0) return ''
  const safeUrl = sanitizePreviewUrl(pageUrl)
  const lines = [safeUrl ? `[Browser console errors] (${safeUrl})` : '[Browser console errors]']
  for (const item of list.slice(-CONSOLE_ERRORS_VISIBLE_LIMIT)) {
    const cleanSrc = sanitizeErrorSource(item.source)
    const loc = cleanSrc ? ` (${cleanSrc}${item.line ? `:${item.line}` : ''})` : ''
    lines.push(`- ${item.message.replace(/\s+/g, ' ').trim()}${loc}`)
  }
  return lines.join('\n')
}
