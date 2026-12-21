import { isRecord } from "../../contracts.js";
import { SANDBOX_DESIGN_SYSTEM_CSS, SANDBOX_DESIGN_SYSTEM_STYLE_ID, SANDBOX_SANS_FONT_STACK } from "./design-system.js";
import { createDvRuntimeCode } from "./dv-runtime.js";
const CANVAS_ERROR_EVENT = "dvui-canvas-error";
const CANVAS_READY_EVENT = "dvui-canvas-ready";
const CANVAS_RESIZE_EVENT = "dvui-canvas-resize";
const CANVAS_THEME_EVENT = "dvui-canvas-theme";
const CANVAS_HTML_EVENT = "dvui-canvas-html";
const CANVAS_HTML_READY_EVENT = "dvui-canvas-html-ready";
const CANVAS_HTML_PING_EVENT = "dvui-canvas-html-ping";
const CANVAS_ERROR_MESSAGE_LIMIT = 1e3;
const CANVAS_ERROR_LIMIT = 20;
const CANVAS_INLINE_MIN_HEIGHT = 80;
const CANVAS_INLINE_MAX_HEIGHT = 1600;
function clampCanvasInlineHeight(value) {
  return Math.round(Math.min(CANVAS_INLINE_MAX_HEIGHT, Math.max(CANVAS_INLINE_MIN_HEIGHT, value)));
}
function createCaptureCode(nonce, options) {
  const sizing = options?.sizing === "content" ? "content" : "viewport";
  const themeDeclarations = options?.themeDeclarations ?? "";
  const hostNonce = options?.hostNonce ?? nonce;
  const rawNonceExpr = options?.rawNonceExpr === true;
  const nonceExpr = rawNonceExpr ? nonce : JSON.stringify(nonce);
  const hostNonceExpr = rawNonceExpr ? hostNonce : JSON.stringify(hostNonce);
  const sizingCss = 'html{font-family:' + SANDBOX_SANS_FONT_STACK + ';font-size:14px;line-height:1.5;color:var(--dsw-alias-label-primary);-webkit-text-size-adjust:100%}'
    + 'html :where(*,*::before,*::after){box-sizing:border-box}'
    + 'html[data-card-sizing="viewport"],html[data-card-sizing="viewport"]>body{height:100%;margin:0}'
    + 'html[data-card-sizing="content"]{height:auto;overflow-y:hidden}'
    + 'html[data-card-sizing="content"]>body{height:auto;min-height:0;margin:0;overflow-y:hidden}'
    + 'html:where([data-card-sizing="content"])>:where(body){padding:12px}';
  return [
    "(function(nonce,sizing,initTheme,sizingCss,designCss,hostNonce){",
    "function makeMemStorage(){",
    "var map=Object.create(null);",
    "var api={",
    "getItem:function(k){var s=String(k);return Object.prototype.hasOwnProperty.call(map,s)?map[s]:null},",
    "setItem:function(k,v){map[String(k)]=String(v)},",
    "removeItem:function(k){delete map[String(k)]},",
    "clear:function(){map=Object.create(null)},",
    "key:function(i){var keys=Object.keys(map);var n=Number(i)||0;return n>=0&&n<keys.length?keys[n]:null}",
    "};",
    "Object.defineProperty(api,'length',{configurable:true,enumerable:false,get:function(){return Object.keys(map).length}});",
    "if(typeof Proxy==='function'){",
    "return new Proxy(api,{",
    "get:function(t,p){if(typeof p==='string'&&!(p in t)&&Object.prototype.hasOwnProperty.call(map,p))return map[p];var v=t[p];return typeof v==='function'?v.bind(t):v},",
    "set:function(t,p,v){if(typeof p==='string'&&!(p in t)){map[p]=String(v);return true}t[p]=v;return true},",
    "deleteProperty:function(t,p){if(typeof p==='string'&&Object.prototype.hasOwnProperty.call(map,p)){delete map[p];return true}return true},",
    "has:function(t,p){return(typeof p==='string'&&Object.prototype.hasOwnProperty.call(map,p))||(p in t)},",
    "ownKeys:function(){return Object.keys(map)},",
    "getOwnPropertyDescriptor:function(t,p){if(typeof p==='string'&&Object.prototype.hasOwnProperty.call(map,p))return{value:map[p],writable:true,enumerable:true,configurable:true};return Object.getOwnPropertyDescriptor(t,p)}",
    "});",
    "}",
    "return api;",
    "}",
    "function ensureStorage(prop){",
    "try{var cur=window[prop];if(cur&&typeof cur.getItem==='function')return}catch(e){}",
    "try{Object.defineProperty(window,prop,{configurable:true,enumerable:true,value:makeMemStorage()})}catch(e){}",
    "}",
    "ensureStorage('localStorage');ensureStorage('sessionStorage');",
    "if(typeof history==='object'&&history){",
    "['pushState','replaceState'].forEach(function(fn){",
    "var origFn=history[fn];",
    "if(typeof origFn==='function'){",
    "try{history[fn]=function(state,title,url){try{return origFn.call(this,state,title,url)}catch(e){if(e&&e.name==='SecurityError')return;throw e}}}catch(e){}",
    "}",
    "});",
    "}",
    "var rootEl=document.documentElement;",
    "if(rootEl)rootEl.setAttribute('data-card-sizing',sizing);",
    "function mountStyle(id,cssText){",
    "if(!cssText)return;",
    "var el=document.getElementById(id);",
    "if(!el){el=document.createElement('style');el.id=id;(document.head||rootEl).appendChild(el)}",
    "el.textContent=cssText;",
    "}",
    "mountStyle('dvui-sizing-bridge',sizingCss);",
    "mountStyle(" + JSON.stringify(SANDBOX_DESIGN_SYSTEM_STYLE_ID) + ",designCss);",
    "if(initTheme)mountStyle('dvui-theme-bridge','html{' + initTheme + '}');",
    "addEventListener('message',function(ev){",
    "var d=ev&&ev.data;",
    "if(ev.source&&ev.source!==parent)return;",
    "if(!d||d.type!==" + JSON.stringify(CANVAS_THEME_EVENT) + "||d.nonce!==hostNonce||typeof d.declarations!=='string')return;",
    "mountStyle('dvui-theme-bridge',d.declarations?'html{' + d.declarations + '}':'');",
    "});",
    "function rewrite(v){",
    "var s=String(v);",
    "var m=window.__dvuiAssets;",
    "if(m&&typeof m==='object'){for(var k in m){if(Object.prototype.hasOwnProperty.call(m,k)&&k&&s.indexOf(k)!==-1)s=s.split(k).join(m[k])}}",
    "return s;",
    "}",
    "function send(kind,message,source,line,column){",
    "var data={type:" + JSON.stringify(CANVAS_ERROR_EVENT) + ",nonce:nonce,kind:kind,message:rewrite(message).slice(0," + CANVAS_ERROR_MESSAGE_LIMIT + ")};",
    "if(source!=null)data.source=rewrite(source);",
    "if(typeof line==='number'&&line>0)data.line=line;",
    "if(typeof column==='number'&&column>0)data.column=column;",
    "try{parent.postMessage(data,'*')}catch(e){}",
    "}",
    "addEventListener('error',function(e){",
    "var t=e&&e.target;",
    "if(t&&t!==window&&t!==self&&typeof t.tagName==='string'){",
    "var tag=t.tagName.toLowerCase();",
    "var isStyleLink=tag==='link'&&/(?:^|\\s)stylesheet(?:\\s|$)/i.test((t.getAttribute&&t.getAttribute('rel'))||'');",
    "if(tag==='img'||tag==='script'||isStyleLink){",
    "var attr=tag==='link'?'href':'src';",
    "var raw=t.hasAttribute&&t.hasAttribute(attr)?(t.getAttribute(attr)||''):'';",
    "var sRaw=rewrite(raw).trim();",
    "if(/^blob:/i.test(sRaw))sRaw='blob:(local)';",
    "var ref=/^data:/i.test(sRaw)?(sRaw.length>48?sRaw.slice(0,48)+'\u2026':sRaw):sRaw.slice(0,300);",
    "send('resource','Failed to load <'+tag+'>: '+(ref||'(empty)'),ref&&ref!=='blob:(local)'?ref:undefined);",
    "if(tag==='img'&&!t.getAttribute('data-dvui-img-fallback')&&t.parentNode){",
    "t.setAttribute('data-dvui-img-fallback','1');",
    "var alt=(t.getAttribute('alt')||'').trim()||ref||'Image unavailable';",
    "var box=document.createElement('span');",
    "box.setAttribute('role','img');",
    "box.setAttribute('aria-label',alt);",
    "box.setAttribute('data-dvui-img-placeholder','1');",
    "box.style.cssText='display:inline-flex;align-items:center;justify-content:center;padding:8px 12px;border:1px dashed currentColor;border-radius:6px;opacity:0.72;font-size:12px;line-height:1.4;max-width:100%;box-sizing:border-box';",
    "box.textContent=alt;",
    "t.parentNode.replaceChild(box,t);",
    "}",
    "}",
    "return;",
    "}",
    "var m=e.message||(e.error&&(e.error.stack||e.error.message))||'Script error';",
    "send('error',m,e.filename||undefined,e.lineno||undefined,e.colno||undefined);",
    "if(e.preventDefault)e.preventDefault();",
    "},true);",
    "addEventListener('unhandledrejection',function(e){",
    "var r=e.reason;",
    "send('rejection',r&&(r.stack||r.message)||String(r));",
    "if(e.preventDefault)e.preventDefault();",
    "});",
    "var orig=console.error;",
    "console.error=function(){",
    "var parts=[];",
    "for(var i=0;i<arguments.length;i++){var a=arguments[i];parts.push(a&&(a.stack||a.message)||String(a))}",
    "send('console',parts.join(' '));",
    "return orig.apply(this,arguments);",
    "};",
    "var lastHeight=0,lastOverflow=false,overflowSynced=false,appliedOverflow=false,mo=null,domEpoch=1,lastResizeEpoch=0,runawaySteps=0;",
    "function bumpEpoch(){domEpoch++;runawaySteps=0}",
    "function hasRunningAnimation(){",
    "if(typeof document.getAnimations!=='function')return false;",
    "try{",
    "var anims=document.getAnimations();",
    "for(var i=0;i<anims.length;i++){",
    "var a=anims[i];",
    "if(!a||a.playState!=='running')continue;",
    "var t=a.effect&&typeof a.effect.getTiming==='function'?a.effect.getTiming():null;",
    "if(t&&t.iterations===Infinity)continue;",
    "return true;",
    "}",
    "}catch(e){}",
    "return false;",
    "}",
    "function syncOverflow(wantAuto){",
    "if(overflowSynced&&appliedOverflow===wantAuto)return;",
    "overflowSynced=true;",
    "appliedOverflow=wantAuto;",
    "var r=document.documentElement,b=document.body;",
    "if(r)r.style.overflowY=wantAuto?'auto':'hidden';",
    "if(b)b.style.overflowY=wantAuto?'auto':'hidden';",
    "if(mo)mo.takeRecords();",
    "}",
    "function emitResize(){",
    "if(sizing!=='content')return;",
    "var b=document.body,r=document.documentElement;",
    "var quirks=document.compatMode==='BackCompat';",
    "var raw=Math.ceil(Math.max(b?b.scrollHeight:0,b&&!quirks?b.offsetHeight:0,r&&!quirks?r.offsetHeight:0));",
    "if(raw<=0)return;",
    "var over=raw>" + CANVAS_INLINE_MAX_HEIGHT + ";",
    "var clamped=Math.min(" + CANVAS_INLINE_MAX_HEIGHT + ",Math.max(" + CANVAS_INLINE_MIN_HEIGHT + ",raw));",
    "if(Math.abs(clamped-lastHeight)<1&&over===lastOverflow)return;",
    "if(hasRunningAnimation()){",
    "runawaySteps=0;",
    "}else if(lastHeight>0&&clamped>lastHeight&&domEpoch===lastResizeEpoch){",
    "runawaySteps++;",
    "if(runawaySteps>=3){syncOverflow(true);return;}",
    "}else{runawaySteps=0}",
    "syncOverflow(over);",
    "lastHeight=clamped;lastOverflow=over;lastResizeEpoch=domEpoch;",
    "var msg={type:" + JSON.stringify(CANVAS_RESIZE_EVENT) + ",nonce:nonce,height:clamped,overflow:over};",
    "try{parent.postMessage(msg,'*')}catch(e){}",
    "}",
    "function bumpAndResize(){bumpEpoch();emitResize()}",
    "if(sizing==='content'){",
    "addEventListener('load',bumpAndResize);",
    "document.addEventListener('load',bumpAndResize,true);",
    "addEventListener('transitionend',bumpAndResize,true);",
    "addEventListener('animationend',bumpAndResize,true);",
    "if(document.fonts){",
    "if(document.fonts.ready&&typeof document.fonts.ready.then==='function')document.fonts.ready.then(bumpAndResize,function(){});",
    "if(typeof document.fonts.addEventListener==='function')document.fonts.addEventListener('loadingdone',bumpAndResize);",
    "}",
    "['pointerdown','click','keydown','input','change'].forEach(function(ev){addEventListener(ev,bumpEpoch,true)});",
    "if(typeof MutationObserver==='function'&&rootEl){",
    "mo=new MutationObserver(bumpEpoch);",
    "mo.observe(rootEl,{childList:true,subtree:true,attributes:true,characterData:true});",
    "}",
    "if(typeof ResizeObserver==='function'){",
    "var ro=new ResizeObserver(function(){emitResize()});",
    "if(rootEl)ro.observe(rootEl);",
    "if(document.body)ro.observe(document.body);",
    "addEventListener('DOMContentLoaded',function(){bumpEpoch();if(document.body)ro.observe(document.body);emitResize()},{once:true});",
    "}",
    "}",
    "var readySent=false;",
    "function measureVisualHeight(){",
    "var bo=document.body,de=document.documentElement;",
    "var bh=bo?bo.scrollHeight:0;",
    "var dh=de?de.scrollHeight:0;",
    "var br=bo&&bo.getBoundingClientRect?Math.ceil(bo.getBoundingClientRect().height):0;",
    "var h=Math.max(bh,br);",
    "if(h<=0&&bo&&bo.children){",
    "for(var i=0;i<bo.children.length&&i<32;i++){",
    "var cr=bo.children[i].getBoundingClientRect&&bo.children[i].getBoundingClientRect();",
    "if(cr&&cr.height>0)h=Math.max(h,Math.ceil(cr.height));",
    "}",
    "}",
    "return {h:Math.max(h,dh),bodyH:h,hidden:innerWidth===0&&innerHeight===0,hasBody:!!bo};",
    "}",
    "function reportReady(){",
    "if(readySent)return;",
    "readySent=true;",
    "emitResize();",
    "var m=measureVisualHeight();",
    "var collapsed=!m.hidden&&(!m.hasBody||m.bodyH<=0);",
    "var payload={type:" + JSON.stringify(CANVAS_READY_EVENT) + ",nonce:nonce,collapsed:collapsed,height:m.h};",
    "try{parent.postMessage(payload,'*')}catch(e){}",
    "}",
    "function afterLoad(){",
    "var raf=typeof requestAnimationFrame==='function'?requestAnimationFrame:function(cb){return setTimeout(cb,16)};",
    "raf(function(){raf(reportReady)});",
    "setTimeout(reportReady,48);",
    "}",
    "if(document.readyState==='complete')afterLoad();",
    "else addEventListener('load',afterLoad,{once:true});",
    "})(",
    nonceExpr,
    ",",
    JSON.stringify(sizing),
    ",",
    JSON.stringify(themeDeclarations),
    ",",
    JSON.stringify(sizingCss),
    ",",
    JSON.stringify(SANDBOX_DESIGN_SYSTEM_CSS),
    ",",
    hostNonceExpr,
    ");",
    createDvRuntimeCode(nonce, {
      themeEvent: CANVAS_THEME_EVENT,
      themeDeclarations,
      hostNonce,
      rawNonceExpr
    })
  ].join("");
}
function createCaptureScript(nonce, options) {
  const sizing = options?.sizing === "content" ? "content" : "viewport";
  const themeDeclarations = options?.themeDeclarations ?? "";
  const hostNonce = options?.hostNonce ?? nonce;
  const code = createCaptureCode(nonce, { sizing, themeDeclarations, hostNonce });
  const splitAt = code.indexOf("(function(nonce,requestEvent,responseEvent,themeEvent,initTheme,hostNonce){");
  if (splitAt === -1) return `<script>${code}<\/script>`;
  return `<script>${code.slice(0, splitAt)}<\/script><script>${code.slice(splitAt)}<\/script>`;
}
function canvasErrorReportOf(data, nonce) {
  if (!isRecord(data) || data.type !== CANVAS_ERROR_EVENT || data.nonce !== nonce) return void 0;
  const kind = data.kind;
  if (kind !== "error" && kind !== "rejection" && kind !== "console" && kind !== "resource") return void 0;
  if (typeof data.message !== "string") return void 0;
  return {
    kind,
    message: data.message.slice(0, CANVAS_ERROR_MESSAGE_LIMIT),
    source: typeof data.source === "string" ? data.source : void 0,
    line: typeof data.line === "number" && Number.isFinite(data.line) ? data.line : void 0,
    column: typeof data.column === "number" && Number.isFinite(data.column) ? data.column : void 0
  };
}
function canvasReadyReportOf(data, nonce) {
  if (!isRecord(data) || data.type !== CANVAS_READY_EVENT || data.nonce !== nonce) return void 0;
  const height = typeof data.height === "number" && Number.isFinite(data.height) ? Math.max(0, Math.round(data.height)) : 0;
  return {
    collapsed: data.collapsed === true,
    height
  };
}
function canvasHtmlReadyReportOf(data, nonce, expectedPingId) {
  if (!isRecord(data) || data.type !== CANVAS_HTML_READY_EVENT || data.nonce !== nonce) return false;
  if (expectedPingId !== void 0 && data.pingId !== void 0 && data.pingId !== expectedPingId) return false;
  return true;
}
function canvasResizeReportOf(data, nonce) {
  if (!isRecord(data) || data.type !== CANVAS_RESIZE_EVENT || data.nonce !== nonce) return void 0;
  if (typeof data.height !== "number" || !Number.isFinite(data.height) || data.height <= 0) return void 0;
  return {
    height: clampCanvasInlineHeight(data.height),
    ...data.overflow === true ? { overflow: true } : {}
  };
}
function recordCanvasError(errors, report, limit = CANVAS_ERROR_LIMIT) {
  const message = report.message.slice(0, CANVAS_ERROR_MESSAGE_LIMIT);
  const index = errors.findIndex((error) => error.message === message);
  if (index !== -1) {
    const current = errors[index];
    const merged = {
      message: current.message,
      count: current.count + 1,
      source: current.source ?? report.source,
      line: current.line ?? report.line,
      column: current.column ?? report.column
    };
    return [...errors.slice(0, index), merged, ...errors.slice(index + 1)];
  }
  if (errors.length >= limit) return [...errors];
  return [...errors, { message, count: 1, source: report.source, line: report.line, column: report.column }];
}
function formatCanvasError(error) {
  const cleanSource = typeof error.source === "string" && error.source !== "" && !/^(?:blob|data|about):/iu.test(error.source) ? error.source : void 0;
  const location = cleanSource !== void 0 && error.line !== void 0 ? `${cleanSource}:${error.line}${error.column !== void 0 ? `:${error.column}` : ""}` : cleanSource !== void 0 ? cleanSource : error.line !== void 0 ? `line ${error.line}${error.column !== void 0 ? `:${error.column}` : ""}` : void 0;
  if (location === void 0) return error.message;
  if (error.message.includes(location)) return error.message;
  if (error.line === void 0 && cleanSource !== void 0 && error.message.includes(cleanSource)) return error.message;
  return `${error.message} (${location})`;
}
export {
  CANVAS_ERROR_EVENT,
  CANVAS_ERROR_LIMIT,
  CANVAS_ERROR_MESSAGE_LIMIT,
  CANVAS_HTML_EVENT,
  CANVAS_HTML_PING_EVENT,
  CANVAS_HTML_READY_EVENT,
  CANVAS_INLINE_MAX_HEIGHT,
  CANVAS_INLINE_MIN_HEIGHT,
  CANVAS_READY_EVENT,
  CANVAS_RESIZE_EVENT,
  CANVAS_THEME_EVENT,
  canvasErrorReportOf,
  canvasHtmlReadyReportOf,
  canvasReadyReportOf,
  canvasResizeReportOf,
  clampCanvasInlineHeight,
  createCaptureCode,
  createCaptureScript,
  formatCanvasError,
  recordCanvasError
};
