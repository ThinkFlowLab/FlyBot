// Shared local OAuth callback HTML renderer for DS Bot host loopback servers.
// Visual design mirrors cloud-auth/src/oauth-pages.js handoffPageShell:
// frameless centered stage, DS Bot Whale mark with status badge, and an
// optional per-request nonce-locked 3D optical-lens dot-matrix canvas.
// All dynamic text is strictly HTML-escaped; the interactive script is 100% static.

import { randomBytes } from 'node:crypto'

const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/

// DS Bot's signature Whale mark (matching ds-bot/src/shared/characters.js and cloud-auth/src/oauth-pages.js).
const WHALE_BODY_PATH = 'M65.3 20.9l5.1 .1 4.8 .9 4.8 1.7 4.3 2.3 3.8 3.1 3 3.4 2.3 3.8 1.6 4.3 .9 4.3 0 4.8-.8 4.8-1.4 4.3-2.3 4.3-3.2 4.3-3.4 3.3-4.3 3.1-7.2 3.5-7.6 1.7-7.2 .1-9.6-1.6-3.3-1-2.9-1.7-8.8-8.9-6-4.7-3.3-.5-7.7 1.1-4.8-.1-4.7-1.2-1.9-1.2-1-1-.5-1.5 .4-1.4 1.1-1.3 1.9-1.3 4.7-1.5 7.7-.6 1.1-.5 .7-1 0-1.4-2.8-7.2-1.2-5.3-.1-4.3 .4-1.4 .9-1.2 1.9-.2 2 1 2.2 2.3 2.2 3.4 3.2 7.6 1.9 9.7 .5-.1 1.1-7.2 1.8-4.8 3.2-5.2 3.9-4.3 4.9-3.9 5.6-2.9 5.8-1.9z'
const WHALE_BELLY_PATH = 'M93.3 55.8l1-.3 .1 1.2-2.4 5.3-3.4 4.8-3.8 3.8-4.8 3.4-5.7 2.8-4.8 1.5-4.8 .4 20.1-17.4 5.2-3.7z'

// Inline data-URI favicon matching cloud-auth/src/oauth-pages.js DSBOT_FAVICON_SVG so browser tabs
// still display the DS Bot mark after the loopback listener closes.
const WHALE_SHADE_PATH = 'M88.6 29.5l2.4 2.9 1.9 2.8 2.4 6.3 .5 3.3 .1 5.3-1.5 6.6-1.9 4.3-2 3.3-4.8 5.4-5.7 4.3-7.2 3.3-6.2 1.5-6.7 .1-3.3-.2-9.6-1.8-3.3-1.5-2.4-1.9-8.6-8.9-5.3-3.9-3.3-.1-2.9 .2-3.3 .8-5.8 0-4.3-1-2.9-1.9 .6-.6 3.8-1.3 10.5-2.5 4.3 .9 1.4-.1 2.2-1.7 .5-1.4-.3-1.5-1.2-1.4-2.2-1.4-1.2-1.9-.6-12 .4-3.3 .5-.5 2.9 3.8 2.4 4.8 1.9 5.7 .7 5.8 .7 2.8 2.1 2.4 2.7 5.5 3.8 4.3 2.9 2.2 3.3 1 3.4-.4 6.2-3 7.1-4.5 7.3-5.6 6.6-5.9 5.9-6.5 3.7-5.3 1.7-4.2 .1-2.9z'
const WHALE_HIGHLIGHT_PATH = 'M55.6 22.8l1.9-.3 1.5 .3 .6 1 .1 .9-2 4.3-3.8 5.3-5.8 6.2-5.4 4.4-4.8 2.3-1.4 0-1.2-.5-.8-1.9 .5-3.3 2.5-4.8 3.3-4.3 2.4-2.4 5.3-3.9z'
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120"><defs><linearGradient id="p" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#eef1f7"/></linearGradient></defs><rect x="6" y="6" width="108" height="108" rx="28" fill="url(#p)" stroke="rgba(20,20,40,.12)" stroke-width="2"/><g transform="translate(11 12)"><defs><mask id="e" maskUnits="userSpaceOnUse" x="-10" y="-10" width="120" height="120"><rect x="-10" y="-10" width="120" height="120" fill="#fff"/><g transform="translate(72.5 48.4) rotate(-15.8)"><rect x="-4.65" y="-11.5" width="9.3" height="23" rx="4.65" fill="#000"/></g><g transform="translate(85.6 43.4) rotate(-21.2)"><rect x="-3.5" y="-11.45" width="7" height="22.9" rx="3.5" fill="#000"/></g></mask></defs><g mask="url(#e)" fill-rule="evenodd"><path d="${WHALE_BODY_PATH}" fill="#4D6BFE"/><path d="${WHALE_BELLY_PATH}" fill="#fff"/><path d="${WHALE_SHADE_PATH}" fill="#000" fill-opacity=".13"/><path d="${WHALE_HIGHLIGHT_PATH}" fill="#fff" fill-opacity=".16"/></g></g></svg>`
const FAVICON_DATA_URI = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(FAVICON_SVG)}`

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function preferredCallbackLang(acceptLanguage) {
  const header = typeof acceptLanguage === 'string' ? acceptLanguage : ''
  let bestLang = 'en'
  let bestQ = -1
  let bestIndex = Number.POSITIVE_INFINITY
  const parts = header.split(',')
  for (let i = 0; i < parts.length; i += 1) {
    const raw = parts[i].trim()
    if (!raw) continue
    const [tagPart, ...params] = raw.split(';')
    const tag = tagPart.trim().toLowerCase()
    if (!tag) continue
    let q = 1
    for (const p of params) {
      const m = /^q\s*=\s*([0-9.]+)$/i.exec(p.trim())
      if (m) {
        const parsed = Number(m[1])
        q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0
      }
    }
    if (q <= 0) continue
    const lang = tag === 'zh' || tag.startsWith('zh-') ? 'zh' : tag === 'en' || tag.startsWith('en-') ? 'en' : null
    if (!lang) continue
    if (q > bestQ || (q === bestQ && i < bestIndex)) {
      bestQ = q
      bestLang = lang
      bestIndex = i
    }
  }
  return bestLang
}

function renderWhaleMark({ size = 76, badge = 'ok', interactive = false } = {}) {
  const badgeHtml = badge === 'ok'
    ? '<span class="mark-badge mark-badge-ok" aria-hidden="true"><svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5 6.5 11.5 12.5 4.8"/></svg></span>'
    : '<span class="mark-badge mark-badge-err" aria-hidden="true"><svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5"/></svg></span>'
  const cls = `mark-wrap mark-wrap-hero${interactive ? ' mark-wrap-interactive' : ''}`
  const attrs = interactive ? ' id="dsb-whale" role="button" tabindex="-1" aria-label="DS Bot"' : ''
  const svgA11y = interactive ? ' aria-hidden="true"' : ' role="img" aria-label="DS Bot"'
  const eyesGroupAttr = interactive ? ' id="dsb-eyes"' : ''
  const tiltAttr = interactive ? ' id="dsb-whale-tilt"' : ''
  return `<div class="${cls}"${attrs} style="width:${size}px;height:${size}px">
    <div class="mark-body">
      <div class="mark-tilt"${tiltAttr}>
        <svg class="mark-svg" viewBox="0 0 100 100" width="${size}" height="${size}"${svgA11y}>
          <defs>
            <mask id="dsb-whale-eyes">
              <rect width="100" height="100" fill="#fff"/>
              <g${eyesGroupAttr}>
                <g class="mark-eye" transform="translate(72.5 48.4) rotate(-15.8)"><rect x="-4.65" y="-11.5" width="9.3" height="23" rx="4.65" fill="#000"/></g>
                <g class="mark-eye" transform="translate(85.6 43.4) rotate(-21.2)"><rect x="-3.5" y="-11.45" width="7" height="22.9" rx="3.5" fill="#000"/></g>
              </g>
            </mask>
          </defs>
          <g mask="url(#dsb-whale-eyes)">
            <path d="${WHALE_BODY_PATH}" fill="var(--accent)"/>
            <path d="${WHALE_BELLY_PATH}" fill="#ffffff" fill-opacity="0.92"/>
          </g>
        </svg>
        ${badgeHtml}
      </div>
    </div>
  </div>`
}

// 100% static interactive 3D optical-lens dot-matrix & Whale gaze script (zero dynamic data interpolated).
// Protected by per-request cryptographic CSP nonce; degrades cleanly when JS is disabled.
const INTERACTIVE_SCRIPT = `(function(){
  var stage=document.querySelector('main.stage');
  var canvas=document.getElementById('dsb-fx');
  var whale=document.getElementById('dsb-whale');
  var whaleTilt=document.getElementById('dsb-whale-tilt');
  var whaleEyes=document.getElementById('dsb-eyes');
  var reduceMotion=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var darkQuery=window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)');

  function isDark(){
    if(document.documentElement.dataset.theme==='dark')return true;
    if(document.documentElement.dataset.theme==='light')return false;
    return !!(darkQuery&&darkQuery.matches);
  }

  function pokeWhale(){
    if(!whale||reduceMotion)return;
    whale.classList.remove('is-poked');
    void whale.offsetWidth;
    whale.classList.add('is-poked');
  }

  function blinkWhale(){
    if(!whale||reduceMotion)return;
    whale.classList.remove('is-blinking');
    void whale.offsetWidth;
    whale.classList.add('is-blinking');
  }

  var ctx=canvas&&canvas.getContext?canvas.getContext('2d'):null;
  if(!ctx)return;

  var hasEllipse=typeof ctx.ellipse==='function';
  var w=0,h=0,dpr=1,gap=24,lensR=165;
  var lx=0,ly=0,tx=0,ty=0;
  var strength=0.48,targetStrength=0.48;
  var eyeX=0,eyeY=0,bodyX=0,bodyY=0,bodyRot=0;
  var pointerActive=false,pointerDown=false;
  var waves=[];
  var rafId=0;
  var blinkTimer=0;

  function anchorPos(){
    if(whale){
      var r=whale.getBoundingClientRect();
      if(r.width>0)return {x:r.left+r.width/2,y:r.top+r.height/2};
    }
    return {x:w*0.5,y:h*0.38};
  }

  function resize(){
    dpr=Math.min(window.devicePixelRatio||1,2);
    w=window.innerWidth||640;
    h=window.innerHeight||480;
    gap=w<640?22:(w>1600?28:24);
    lensR=Math.min(185,Math.max(135,Math.min(w,h)*0.30));
    canvas.width=Math.round(w*dpr);
    canvas.height=Math.round(h*dpr);
    canvas.style.width=w+'px';
    canvas.style.height=h+'px';
    ctx.setTransform(dpr,0,0,dpr,0,0);
    if(!pointerActive){
      var a=anchorPos();
      tx=a.x;ty=a.y;
      if(lx===0&&ly===0){lx=tx;ly=ty;}
    }
  }

  function spawnWave(x,y,opts){
    if(reduceMotion)return;
    opts=opts||{};
    if(waves.length>4)waves.shift();
    waves.push({
      x:x,y:y,
      r:0,
      maxR:opts.maxR||Math.max(w,h)*0.62,
      speed:opts.speed||5.8,
      band:opts.band||58,
      amp:opts.amp||0.56,
      green:!!opts.green
    });
  }

  function scheduleBlink(){
    clearTimeout(blinkTimer);
    if(reduceMotion||!whale)return;
    blinkTimer=setTimeout(function(){
      if(!document.hidden)blinkWhale();
      scheduleBlink();
    },4200+Math.round(Math.random()*2800));
  }

  function updateWhale(a,t){
    if(!whale)return;
    var lookX=0,lookY=0,leanX=0,leanY=0,leanRot=0;
    if(!reduceMotion){
      var gx=lx-a.x,gy=ly-a.y;
      if(pointerActive){
        var nx=gx/(Math.abs(gx)+135);
        var ny=gy/(Math.abs(gy)+135);
        lookX=nx<0?nx*4.2:nx*2.6;
        lookY=ny*3.0;
        leanX=nx*4.5;
        leanY=ny*3.2;
        leanRot=nx*3.8;
      }else{
        lookX=Math.sin(t*0.55)*1.1-0.3;
        lookY=Math.sin(t*1.1)*0.55;
      }
    }
    eyeX+=(lookX-eyeX)*0.15;
    eyeY+=(lookY-eyeY)*0.15;
    bodyX+=(leanX-bodyX)*0.11;
    bodyY+=(leanY-bodyY)*0.11;
    bodyRot+=(leanRot-bodyRot)*0.11;

    if(whaleEyes){
      whaleEyes.setAttribute('transform','translate('+eyeX.toFixed(2)+' '+eyeY.toFixed(2)+')');
    }
    if(whaleTilt){
      whaleTilt.style.transform='translate3d('+bodyX.toFixed(2)+'px,'+bodyY.toFixed(2)+'px,0) rotate('+bodyRot.toFixed(2)+'deg)';
    }
  }

  function drawFrame(ts){
    ctx.clearRect(0,0,w,h);
    var t=(ts||0)*0.001;
    var dark=isDark();
    var anchor=anchorPos();

    if(!pointerActive){
      if(reduceMotion){
        tx=anchor.x;ty=anchor.y;
      }else{
        tx=anchor.x+Math.sin(t*0.55)*22;
        ty=anchor.y+Math.sin(t*1.1)*10;
      }
      targetStrength=0.46;
    }

    if(reduceMotion){
      lx=tx;ly=ty;strength=0.46;
    }else{
      lx+=(tx-lx)*0.14;
      ly+=(ty-ly)*0.14;
      strength+=(targetStrength-strength)*0.12;
    }

    updateWhale(anchor,t);

    for(var wi=waves.length-1;wi>=0;wi--){
      var wv=waves[wi];
      wv.r+=wv.speed;
      if(wv.r-wv.band>wv.maxR)waves.splice(wi,1);
    }

    var glow=ctx.createRadialGradient(lx,ly,0,lx,ly,lensR*1.05);
    if(dark){
      glow.addColorStop(0,'rgba(91,123,255,'+(0.095*strength).toFixed(3)+')');
      glow.addColorStop(0.55,'rgba(77,107,254,'+(0.03*strength).toFixed(3)+')');
      glow.addColorStop(1,'rgba(77,107,254,0)');
    }else{
      glow.addColorStop(0,'rgba(77,107,254,'+(0.048*strength).toFixed(3)+')');
      glow.addColorStop(0.55,'rgba(77,107,254,'+(0.014*strength).toFixed(3)+')');
      glow.addColorStop(1,'rgba(77,107,254,0)');
    }
    ctx.fillStyle=glow;
    ctx.fillRect(0,0,w,h);

    var ox=((w%gap)*0.5);
    var oy=((h%gap)*0.5);
    var baseR=1.05;
    var focal=3.4;
    var invR=1/lensR;
    var halfPi=Math.PI*0.5;
    var twoPi=Math.PI*2;
    var whaleClearR=52;
    var whaleClearR2=whaleClearR*whaleClearR;

    var restAlpha=dark?0.11:0.085;
    var restFill=dark?'rgba(148,168,255,'+restAlpha+')':'rgba(11,13,19,'+restAlpha+')';
    var bR=dark?136:22, bG=dark?156:30, bB=dark?224:50;
    var aR=dark?104:77, aG=dark?138:107, aB=dark?255:254;
    var sR=dark?210:136, sG=dark?226:164, sB=dark?255:255;

    ctx.fillStyle=restFill;
    ctx.beginPath();

    var activeCount=0;
    var ax=[],ay=[],arx=[],ary=[],aang=[],ar=[],ag=[],ab=[],aa=[];

    for(var gy=oy;gy<=h+gap;gy+=gap){
      for(var gx=ox;gx<=w+gap;gx+=gap){
        var dx=gx-lx,dy=gy-ly;
        var d2=dx*dx+dy*dy;
        var inLens=d2<lensR*lensR;
        var wz=0,wPushX=0,wPushY=0,wGreen=0;

        if(waves.length>0){
          for(var k=0;k<waves.length;k++){
            var wg=waves[k];
            var wdx=gx-wg.x,wdy=gy-wg.y;
            var wd=Math.sqrt(wdx*wdx+wdy*wdy);
            var delta=Math.abs(wd-wg.r);
            if(delta<wg.band){
              var env=Math.cos((delta/wg.band)*halfPi);
              var fade=Math.max(0,1-wg.r/wg.maxR);
              var contrib=env*env*fade*wg.amp;
              if(contrib>0.008){
                wz+=contrib;
                if(wd>0.5){
                  var push=contrib*6.5;
                  wPushX+=(wdx/wd)*push;
                  wPushY+=(wdy/wd)*push;
                }
                if(wg.green)wGreen=Math.max(wGreen,contrib);
              }
            }
          }
        }

        var wdxA=gx-anchor.x,wdyA=gy-anchor.y;
        var whaleD2=wdxA*wdxA+wdyA*wdyA;
        var inWhaleHalo=whale&&whaleD2<whaleClearR2;

        if(!inLens&&wz<0.01&&!inWhaleHalo){
          ctx.moveTo(gx+baseR,gy);
          ctx.arc(gx,gy,baseR,0,twoPi);
          continue;
        }

        var px=gx+wPushX,py=gy+wPushY;
        var zLens=0,slope=0,spec=0,ang=0;

        if(inLens){
          var dist=Math.sqrt(d2);
          var u=dist*invR;
          var dome=Math.cos(u*halfPi);
          zLens=Math.pow(dome,1.45)*strength;
          var effZ=Math.min(0.95,zLens)*0.72;
          var persp=focal/(focal-effZ);
          px=lx+dx*persp+wPushX;
          py=ly+dy*persp+wPushY;
          slope=Math.sin(u*Math.PI)*Math.min(1,strength);
          if(dist>0.5){
            var ux=dx/dist,uy=dy/dist;
            var nx=ux*slope*0.58,ny=uy*slope*0.58;
            var nz=Math.sqrt(Math.max(0.2,1-nx*nx-ny*ny));
            var light=Math.max(0,nx*-0.42+ny*-0.5+nz*0.76);
            spec=Math.pow(light,3.4)*Math.min(1,zLens);
            ang=Math.atan2(dy,dx);
          }else{
            spec=0.5*Math.min(1,zLens);
          }
        }

        var totalZ=Math.min(1.05,zLens+wz*0.75);
        var dotR=baseR*(1+zLens*0.78+wz*0.65);
        var radScale=1-Math.min(0.20,slope*0.18);

        var tint=Math.min(1,totalZ*0.95);
        var cr=bR+(aR-bR)*tint;
        var cg=bG+(aG-bG)*tint;
        var cb=bB+(aB-bB)*tint;

        if(spec>0.01){
          var sp=Math.min(1,spec*(dark?0.62:0.38));
          cr+=(sR-cr)*sp;
          cg+=(sG-cg)*sp;
          cb+=(sB-cb)*sp;
        }
        if(wGreen>0.01){
          var gm=Math.min(1,wGreen*1.35);
          cr+=(0-cr)*gm;
          cg+=(201-cg)*gm;
          cb+=(114-cb)*gm;
        }

        var alpha=restAlpha+Math.min(dark?0.42:0.35,totalZ*(dark?0.36:0.30)+spec*0.09);

        if(whale){
          var pdxA=px-anchor.x,pdyA=py-anchor.y;
          var pWhaleD2=pdxA*pdxA+pdyA*pdyA;
          if(pWhaleD2<whaleClearR2){
            var wdNorm=Math.sqrt(pWhaleD2)/whaleClearR;
            var fadeOut=wdNorm<0.52?0:(wdNorm-0.52)/0.48;
            alpha*=fadeOut*fadeOut;
            if(alpha<0.012)continue;
          }
        }

        ax[activeCount]=px;
        ay[activeCount]=py;
        arx[activeCount]=dotR*radScale;
        ary[activeCount]=dotR;
        aang[activeCount]=ang;
        ar[activeCount]=Math.round(cr);
        ag[activeCount]=Math.round(cg);
        ab[activeCount]=Math.round(cb);
        aa[activeCount]=alpha;
        activeCount++;
      }
    }
    ctx.fill();

    for(var idx=0;idx<activeCount;idx++){
      ctx.fillStyle='rgba('+ar[idx]+','+ag[idx]+','+ab[idx]+','+aa[idx].toFixed(3)+')';
      ctx.beginPath();
      if(hasEllipse&&Math.abs(arx[idx]-ary[idx])>0.06){
        ctx.ellipse(ax[idx],ay[idx],arx[idx],ary[idx],aang[idx],0,twoPi);
      }else{
        ctx.arc(ax[idx],ay[idx],ary[idx],0,twoPi);
      }
      ctx.fill();
    }

    if(!reduceMotion&&!document.hidden){
      rafId=requestAnimationFrame(drawFrame);
    }
  }

  function startLoop(){
    if(rafId)cancelAnimationFrame(rafId);
    if(reduceMotion){drawFrame(0);return;}
    if(!document.hidden)rafId=requestAnimationFrame(drawFrame);
  }

  resize();
  startLoop();
  scheduleBlink();

  window.addEventListener('resize',function(){resize();if(reduceMotion)drawFrame(0);});
  if(darkQuery){
    var onThemeChange=function(){if(reduceMotion)drawFrame(0);};
    if(darkQuery.addEventListener)darkQuery.addEventListener('change',onThemeChange);
    else if(darkQuery.addListener)darkQuery.addListener(onThemeChange);
  }
  document.addEventListener('visibilitychange',function(){
    if(document.hidden&&rafId){cancelAnimationFrame(rafId);rafId=0;}
    else if(!document.hidden&&!reduceMotion&&!rafId){rafId=requestAnimationFrame(drawFrame);}
  });

  if(whale&&stage&&stage.dataset.ok==='1'&&!reduceMotion){
    setTimeout(function(){
      var a=anchorPos();
      pokeWhale();
      spawnWave(a.x,a.y,{amp:0.55,speed:6.0,band:62});
    },160);
  }

  var releaseTimer=0;
  function resetPointer(){
    clearTimeout(releaseTimer);
    pointerActive=false;
    pointerDown=false;
  }
  window.addEventListener('pointermove',function(e){
    clearTimeout(releaseTimer);
    tx=e.clientX;ty=e.clientY;
    pointerActive=true;
    targetStrength=pointerDown?1.05:0.90;
  },{passive:true});
  document.documentElement.addEventListener('pointerleave',resetPointer);
  window.addEventListener('blur',resetPointer);
  window.addEventListener('pointercancel',resetPointer,{passive:true});
  window.addEventListener('pointerup',function(e){
    pointerDown=false;
    if(e&&e.pointerType==='touch'){
      clearTimeout(releaseTimer);
      releaseTimer=setTimeout(function(){pointerActive=false;},1600);
    }else if(pointerActive){
      targetStrength=0.90;
    }
  },{passive:true});

  if(whale){
    var onWhaleTap=function(e){
      e.stopPropagation();
      pokeWhale();
      var a=anchorPos();
      tx=a.x;ty=a.y;
      spawnWave(a.x,a.y,{amp:0.62,speed:6.2,band:64});
    };
    whale.addEventListener('click',onWhaleTap);
    whale.addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();onWhaleTap(e);}});
  }

  document.addEventListener('pointerdown',function(e){
    tx=e.clientX;ty=e.clientY;
    pointerActive=true;
    pointerDown=true;
    targetStrength=1.05;
    if(e.target&&e.target.closest&&e.target.closest('a,button,#dsb-whale'))return;
    spawnWave(e.clientX,e.clientY,{amp:0.52,speed:5.8,band:58});
  },{passive:true});
})();`

export function renderOAuthCallbackPage({ ok = true, title = '', body = '', lang = 'en', scriptNonce = null } = {}) {
  const safeNonce = typeof scriptNonce === 'string' && NONCE_RE.test(scriptNonce) ? scriptNonce : null
  const interactive = safeNonce !== null
  const safeTitle = escapeHtml(title)
  const safeBody = escapeHtml(body)
  return `<!doctype html>
<html lang="${lang === 'zh' ? 'zh-CN' : 'en'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" type="image/svg+xml" href="${FAVICON_DATA_URI}">
  <title>${safeTitle} — DS Bot</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #ffffff;
      --ink: #0b0d13;
      --ink-2: rgba(11, 13, 19, 0.58);
      --accent: #4d6bfe;
      --glow-1: rgba(77, 107, 254, 0.08);
      --glow-2: rgba(77, 107, 254, 0.025);
      --glow-3: rgba(124, 158, 255, 0.05);
      --whale-drop: drop-shadow(0 16px 24px rgba(22, 32, 90, 0.18));
      --green: #00c972;
      --danger: #e02135;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b0d13;
        --ink: #f3f4f7;
        --ink-2: rgba(243, 244, 247, 0.62);
        --accent: #5b7bff;
        --glow-1: rgba(77, 107, 254, 0.14);
        --glow-2: rgba(77, 107, 254, 0.04);
        --glow-3: rgba(91, 123, 255, 0.07);
        --whale-drop: drop-shadow(0 16px 26px rgba(0, 0, 0, 0.52));
        --green: #00c972;
        --danger: #ff5c6c;
      }
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; }
    body {
      margin: 0;
      min-height: 100vh;
      min-height: 100dvh;
      display: grid;
      place-items: center;
      padding: 40px 24px 72px;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "HarmonyOS Sans SC", system-ui, sans-serif;
      background-color: var(--bg);
      background-image:
        radial-gradient(560px 420px at 50% 28%, var(--glow-1), var(--glow-2) 50%, transparent 74%),
        radial-gradient(460px 360px at 84% 10%, var(--glow-3), transparent 68%),
        radial-gradient(420px 340px at 14% 88%, var(--glow-2), transparent 70%);
      background-attachment: fixed;
      color: var(--ink);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      overflow-x: hidden;
    }
    .fx-canvas {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      z-index: 0;
    }
    .stage {
      position: relative;
      z-index: 1;
      width: 100%;
      max-width: 380px;
      text-align: center;
    }
    .mark-hero {
      margin: 0 auto 28px;
      display: flex;
      justify-content: center;
    }
    .mark-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
    }
    .mark-wrap-interactive {
      cursor: pointer;
      user-select: none;
      -webkit-user-select: none;
      -webkit-tap-highlight-color: transparent;
      touch-action: manipulation;
      outline: none;
    }
    .mark-wrap-interactive:focus-visible { border-radius: 50%; box-shadow: 0 0 0 3px var(--accent); }
    .mark-body {
      position: relative;
      display: inline-flex;
      z-index: 1;
    }
    .mark-tilt {
      position: relative;
      display: inline-flex;
      will-change: transform;
    }
    .mark-wrap-hero .mark-body {
      filter: var(--whale-drop);
      animation: dsb-float 5.2s ease-in-out infinite;
    }
    .mark-wrap-interactive .mark-svg {
      transition: transform 220ms cubic-bezier(0.22, 1.4, 0.36, 1);
    }
    .mark-wrap-interactive:hover .mark-svg {
      transform: scale(1.05);
    }
    .mark-wrap-interactive.is-poked .mark-body {
      animation: dsb-poke 560ms cubic-bezier(0.22, 1, 0.36, 1), dsb-float 5.2s ease-in-out 560ms infinite;
    }
    .mark-wrap-interactive.is-poked .mark-eye rect,
    .mark-wrap-interactive.is-blinking .mark-eye rect {
      animation: dsb-blink 240ms ease-in-out;
      transform-box: fill-box;
      transform-origin: center;
    }
    @keyframes dsb-float {
      0%, 100% { transform: translate3d(0, 0, 0); }
      50% { transform: translate3d(0, -4px, 0); }
    }
    @keyframes dsb-poke {
      0% { transform: scale(1, 1) translate3d(0, 0, 0); }
      22% { transform: scale(1.14, 0.86) translate3d(0, 4px, 0); }
      52% { transform: scale(0.93, 1.1) translate3d(0, -10px, 0) rotate(-4deg); }
      78% { transform: scale(1.04, 0.97) translate3d(0, 1px, 0) rotate(1.5deg); }
      100% { transform: scale(1, 1) translate3d(0, 0, 0); }
    }
    @keyframes dsb-blink {
      0%, 100% { transform: scaleY(1); }
      45% { transform: scaleY(0.14); }
    }
    @media (prefers-reduced-motion: reduce) {
      .mark-wrap-hero .mark-body,
      .mark-wrap-interactive.is-poked .mark-body,
      .mark-wrap-interactive.is-poked .mark-eye rect,
      .mark-wrap-interactive.is-blinking .mark-eye rect { animation: none; }
      .mark-wrap-interactive .mark-svg { transition: none; }
    }
    .mark-svg { display: block; position: relative; z-index: 1; }
    .mark-badge {
      position: absolute;
      right: -2px;
      bottom: 2px;
      z-index: 2;
      width: 24px;
      height: 24px;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: #ffffff;
      border: 3px solid var(--bg);
    }
    .mark-badge-ok { background: var(--green); }
    .mark-badge-err { background: var(--danger); }
    h1 {
      margin: 0 0 10px;
      font-size: 26px;
      font-weight: 600;
      letter-spacing: -0.03em;
      line-height: 1.22;
    }
    .sub {
      margin: 0;
      font-size: 15px;
      color: var(--ink-2);
      line-height: 1.55;
    }
  </style>
</head>
<body>
  ${safeNonce ? '<canvas id="dsb-fx" class="fx-canvas" aria-hidden="true"></canvas>' : ''}
  <main class="stage"${ok ? ' data-ok="1"' : ''}>
    <div class="mark-hero">${renderWhaleMark({ size: 76, badge: ok ? 'ok' : 'err', interactive })}</div>
    <h1>${safeTitle}</h1>
    <p class="sub">${safeBody}</p>
  </main>
  ${safeNonce ? `<script nonce="${safeNonce}">${INTERACTIVE_SCRIPT}</script>` : ''}
</body>
</html>`
}

export function buildOAuthCallbackResponse({ ok = true, title = '', body = '', lang = 'en', closeConnection = false } = {}) {
  const scriptNonce = randomBytes(16).toString('base64url')
  const html = renderOAuthCallbackPage({ ok, title, body, lang, scriptNonce })
  const headers = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': `default-src 'none'; script-src 'nonce-${scriptNonce}'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'`,
    ...(closeConnection ? { connection: 'close' } : {}),
  }
  return { headers, html }
}

export function sendOAuthCallbackPage(res, { status = 200, ok = true, title = '', body = '', lang = 'en', closeConnection = false } = {}) {
  const { headers, html } = buildOAuthCallbackResponse({ ok, title, body, lang, closeConnection })
  res.writeHead(status, headers).end(html)
}
