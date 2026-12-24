// Loaded once per desktop WebView. All hit testing uses viewport CSS pixels.
(() => {
  'use strict';
  const workspace = document.getElementById('workspace-content');
  if (!workspace || window.zhixuTextGesture) return;
  const segmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
  const pdfText = new WeakMap();
  let waitingForImage = false;
  const measure = document.createElement('canvas').getContext('2d');
  const cursor = document.createElement('style');
  cursor.textContent = '#linked-title, .file-view-title h2, #editor, #editor *, .file-preview-body, .file-preview-body * {cursor:crosshair!important}';
  const overlay = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  overlay.id = 'zhixu-text-gesture';
  overlay.setAttribute('aria-hidden', 'true');
  overlay.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:30;overflow:hidden';
  let armed = false, stroke = null, revision = 0, shown = false, blockClick = false;

  // The native canvas owns all Question mode pen strokes.
  const floating = document.documentElement.classList.contains('detached-file-page');
  const sibling = document.getElementById(floating ? 'restore-detached-file' : 'float-current-file');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.id = 'qa-toggle';
  toggle.className = floating ? 'detached-window-tool' : 'document-action floating-action';
  toggle.title = '开始问答，结束时交给豆包识别';
  toggle.setAttribute('aria-label','问答');
  toggle.setAttribute('aria-pressed','false');
  toggle.innerHTML = `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M20.75 11.2c0 4.7-3.9 8.3-8.75 8.3a9 9 0 0 1-4-.9l-5 1.5 1.55-4.6A8 8 0 0 1 3.25 11.2C3.25 6.6 7.15 3 12 3s8.75 3.6 8.75 8.2Z"/>
    <path d="M9.7 8.7a2.35 2.35 0 1 1 3.6 2.1c-.9.55-1.3.95-1.3 1.85"/>
    <circle cx="12" cy="15.25" r=".95" stroke="none" fill="currentColor"/>
  </svg>`;
  const styles = document.createElement('style');
  const boxToggle = toggle.cloneNode(false);
  boxToggle.id = 'box-toggle';
  boxToggle.title = '框选复制，可拖入 Note。⇧ 强制截图，⌥ 识别文字';
  boxToggle.setAttribute('aria-label','框选');
  boxToggle.innerHTML = `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M8 4H5a2 2 0 0 0-2 2v3m0 6v3a2 2 0 0 0 2 2h3m8 0h3a2 2 0 0 0 2-2v-3m0-6V6a2 2 0 0 0-2-2h-3M11 4h2m-2 16h2M3 12h.1M21 12h.1M8.5 9h7m-7 4h5"/>
  </svg>`;
  styles.textContent = `
    #qa-toggle {border-radius:50%;cursor:pointer;transition:color .16s,background-color .16s,box-shadow .16s}
    #qa-toggle .icon {pointer-events:none;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}
    #qa-toggle[aria-pressed=true] {color:#079e72;background:#e3f7ed;box-shadow:0 0 8px #19b58121}
    .document-header:has(#qa-toggle) .capsule-content {max-width:min(292px,calc(100vw - 490px))}
    @media(max-width:520px){.detached-window-header:has(#qa-toggle){gap:4px;padding:0 6px}}
    @media(prefers-reduced-motion:reduce){#qa-toggle{transition:none}}`;
  styles.textContent = styles.textContent.replaceAll('#qa-toggle',':is(#qa-toggle,#box-toggle)');
  document.head.append(styles);
  sibling.before(boxToggle,toggle);
  let session = 0;
  function send(action, fields = {}) {
    window.webkit.messageHandlers.zhixuWindow.postMessage({action,session,...fields});
  }
  function setSession(value,boxing=false) {
    if (session === value) return;
    clear();
    session = value;
    toggle.setAttribute('aria-pressed',String(!!value && !boxing));
    toggle.title = value && !boxing ? '结束问答，发送选区给豆包识别' : '开始问答，结束时交给豆包识别';
    boxToggle.setAttribute('aria-pressed',String(!!value && boxing));
    boxToggle.title = value && boxing ? '退出框选' : '框选复制，可拖入 Note。⇧ 强制截图，⌥ 识别文字';
    arm(false);
  }
  toggle.onclick = () => send('qaToggle');
  boxToggle.onclick = () => send('qaBox');
  function sourceName(target,region) {
    const name = (floating ? document.getElementById('detached-window-name')?.textContent :
      document.getElementById('workspace-tabs')?.dataset.activeName || document.querySelector('#workspace-tabs [aria-selected="true"]')?.title) ||
      target.closest('.file-page')?.querySelector('h2')?.textContent || 'Note';
    const pages = Array.from(target.querySelectorAll('[data-pdf-page]'))
      .filter(el => overlaps(el.getBoundingClientRect(),region)).map(el => el.dataset.pdfPage);
    return name + (pages.length ? ' · 第 '+pages.join('、')+' 页' : '');
  }
  function clipBounds() {
    const clip = {left:0,top:0,right:innerWidth,bottom:innerHeight};
    for (const bar of document.querySelectorAll('.detached-window-header,.document-tabs,.editor-toolbar-region')) {
      clip.top = Math.max(clip.top,bar.getBoundingClientRect().bottom);
    }
    if(document.body.classList.contains('with-shelf'))clip.left=document.querySelector('.document-tabs').getBoundingClientRect().left;
    overlay.style.clipPath = 'inset('+clip.top+'px 0 0 '+clip.left+'px)';
    return clip;
  }
  let lastTop = -1, lastLeft = 0;
  function updateToolbar() {
    const {top,left} = clipBounds();
    if (top !== lastTop || left !== lastLeft) { lastTop = top; lastLeft=left; send('qaLayout',{top,left}); }
  }
  function resetLookup() {
    if (!session) clear();
  }

  function report(text, notice = false) {
    shown = !!text;
    window.webkit.messageHandlers.zhixuWindow.postMessage({action:'textGesture', text, notice});
  }
  function arm(on) {
    armed = on;
    if (on || session) document.head.append(cursor);
    else cursor.remove();
  }
  function cancelStroke() {
    if (stroke) {
      const {target, id} = stroke;
      overlay.remove();
      stroke = null;
      if (target.hasPointerCapture(id)) target.releasePointerCapture(id);
    }
  }
  function clear(notify = true) {
    revision++;
    if (waitingForImage) { waitingForImage = false; send('qaCancelLookup'); }
    cancelStroke();
    overlay.replaceChildren();
    overlay.remove();
    if (shown && notify) report('');
    shown = false;
  }
  window.zhixuTextGesture = {
    setSession, selectionLayout,
    arm() { if (!session) { clear(); arm(true); } },
    dismiss() { if (!session) { clear(false); arm(false); } }
  };

  // Match center points against the actual lasso, including concave shapes.
  function contains(points, x, y) {
    let inside = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const a = points[i], b = points[j];
      if ((a.y > y) !== (b.y > y) && x < a.x + (b.x-a.x)*(y-a.y)/(b.y-a.y)) inside = !inside;
    }
    return inside;
  }
  function gesture(points) {
    const start = points[0], end = points.at(-1);
    let length = 0, area = 0;
    let left = start.x, right = left, top = start.y, bottom = top;
    for (const [i, p] of points.entries()) {
      const prev = points[i-1] || end;
      if (i) length += Math.hypot(p.x-prev.x, p.y-prev.y);
      area += prev.x*p.y - p.x*prev.y;
      left = Math.min(left,p.x); right = Math.max(right,p.x);
      top = Math.min(top,p.y); bottom = Math.max(bottom,p.y);
    }
    const dx = end.x-start.x, dy = end.y-start.y;
    if (Math.hypot(dx,dy) < length*.24 && Math.abs(area) > 120 && bottom-top > 6)
      return {left,right,top,bottom, circle:true, points};
    if (Math.abs(dx) < 7 || Math.abs(dy) > Math.abs(dx)*.55 || length > Math.abs(dx)*1.65) return null;
    // Follow the actual pen even when a long underline bends across two windows.
    const lineY = x => {
      for (let i=1;i<points.length;i++) {
        const a=points[i-1], b=points[i];
        if (a.x !== b.x && x >= Math.min(a.x,b.x) && x <= Math.max(a.x,b.x))
          return a.y + (x-a.x)*(b.y-a.y)/(b.x-a.x);
      }
      return start.y + (x-start.x)*dy/dx;
    };
    return {left,right,top:top-140,bottom:bottom+25,lineY};
  }
  function overlaps(r, region) {
    return r.width && r.height && r.bottom >= region.top && r.top <= region.bottom &&
      r.right >= region.left && r.left <= region.right;
  }
  // Range reads layout without adding spans to the editable Note or changing selection.
  function readDOM(root, region, add) {
    const range = document.createRange();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
      if (!node.length || node.parentElement.closest('button,script,style,.slide-caption,.office-preview-note,.preview-unavailable,.preview-loading,[hidden]')) continue;
      if (node.parentElement.shadowRoot?.querySelector('math')) {
        const rect = node.parentElement.getBoundingClientRect();
        if (overlaps(rect,region)) add(node.data,rect,node,0);
        continue;
      }
      const visit = (lo, hi) => {
        range.setStart(node, lo); range.setEnd(node, hi);
        if (!overlaps(range.getBoundingClientRect(), region)) return;
        // Bound layout queries even for a long plain text file in a single node.
        if (hi-lo > 96) {
          let mid = (lo+hi) >>> 1;
          if (/[\uDC00-\uDFFF]/.test(node.data[mid])) mid++;
          visit(lo,mid); visit(mid,hi);
          return;
        }
        for (const {segment,index} of segmenter.segment(node.substringData(lo,hi-lo))) {
          if (/[\r\n]/.test(segment)) continue;
          range.setStart(node,lo+index); range.setEnd(node,lo+index+segment.length);
          // At a wrap WebKit can include a zero-width box on the previous
          // line. Using their union moves the first glyph to the wrong row.
          const rect = Array.from(range.getClientRects()).find(r => r.width && r.height);
          if (rect && overlaps(rect,region)) add(segment,rect,node,lo+index);
        }
      };
      visit(0,node.length);
    }
  }

  // Use the existing PDF.js document, never re-open a file or read the screen.
  async function readPDF(root, region, add) {
    // Snapshot layout before asynchronous extraction so a scroll or another tab cannot shift the hit.
    const pages = Array.from(root.querySelectorAll('[data-pdf-page]'), sheet => ({
      sheet, box:sheet.querySelector('canvas')?.getBoundingClientRect()
    })).filter(({box}) => box && overlaps(box,region));
    const doc = await root.closest('.file-page').pdfTask.promise;
    let hasText = false;
    for (const {sheet,box} of pages) {
      const page = await doc.getPage(Number(sheet.dataset.pdfPage));
      if (!pdfText.has(sheet)) pdfText.set(sheet,page.getTextContent().catch(error => {
        pdfText.delete(sheet); throw error;
      }));
      const {items, styles} = await pdfText.get(sheet);
      const base = page.getViewport({scale:1});
      const view = page.getViewport({scale:box.width/base.width});
      const transform = new DOMMatrix(view.transform);
      for (const item of items) {
        if (!item.str) continue;
        hasText = true;
        const font = styles[item.fontName];
        const m = transform.multiply(new DOMMatrix(item.transform));
        const height = Math.hypot(m.c,m.d);
        const vertical = font?.vertical;
        const advance = (vertical ? item.height : item.width) * box.width / base.width * page.userUnit;
        if (!height || !advance) continue;
        const angle = Math.atan2(m.b,m.a) + (vertical ? Math.PI/2 : 0);
        const cos = Math.cos(angle), sin = Math.sin(angle);
        const shift = ((font?.ascent || .82)-.5)*height;
        const x = box.left + m.e + shift*sin, y = box.top + m.f - shift*cos;
        if (Math.max(y,y+sin*advance)+height < region.top || Math.min(y,y+sin*advance)-height > region.bottom) continue;
        // PDF.js may return a complete line as one item. Fit glyph advances to its known width.
        measure.font = '64px ' + (font?.fontFamily || 'sans-serif');
        const glyphs = Array.from(segmenter.segment(item.str), part => part.segment);
        const widths = glyphs.map(g => vertical ? 1 : measure.measureText(g).width || 1);
        const unit = advance / widths.reduce((a,b) => a+b,0);
        let offset = item.dir === 'rtl' ? advance : 0;
        for (const [i,g] of glyphs.entries()) {
          const w = widths[i]*unit, step = item.dir === 'rtl' ? -w : w;
          const cx = x + cos*(offset+step/2), cy = y + sin*(offset+step/2);
          offset += step;
          const rw = Math.abs(cos)*w + Math.abs(sin)*height;
          const rh = Math.abs(sin)*w + Math.abs(cos)*height;
          const rect = new DOMRect(cx-rw/2,cy-rh/2,rw,rh);
          if (overlaps(rect,region)) add(g,rect);
        }
      }
    }
    return hasText;
  }

  function select(chars, region, clip) {
    const rows = [];
    const imageRows = new Map();
    const covered = (x,y) => clip.masks?.some(([l,t,r,b]) => x>=l && x<r && y>=t && y<b);
    for (const c of chars.sort((a,b) => a.y-b.y || a.x-b.x)) {
      if (c.x < region.left || c.x > region.right || c.y < clip.top || c.y > clip.bottom || c.x < clip.left || c.x > clip.right) continue;
      if (covered(c.x,c.y)) continue;
      if (region.circle) {
        if (!contains(region.points,c.x,c.y)) continue;
      } else {
        const y = region.lineY(c.x);
        if (y<clip.top || y>clip.bottom || covered(c.x,y)) continue;
        const dy = (y-c.y)/c.rect.height;
        if (dy < -.28 || dy > 1.3) continue;
        c.score = Math.abs(dy-.48);
      }
      // Keep a photographed line together even if the camera was tilted.
      let row = c.line ? imageRows.get(c.line) : rows.at(-1);
      if (!row || (!c.line && (row[0].line || Math.abs(c.y-row[0].y) > .48*Math.max(c.rect.height,row[0].rect.height)))) {
        row = []; rows.push(row);
        if (c.line) imageRows.set(c.line,row);
      }
      row.push(c);
    }
    if (!region.circle && rows.length > 1) {
      const score = row => row.reduce((sum,c) => sum+c.score,0)/row.length;
      rows.sort((a,b) => score(a)-score(b));
      rows.length = 1;
    }
    return rows.map(row => row.sort((a,b) => a.x-b.x)).filter(row => row.some(c => c.text.trim()));
  }
  function selectedText(rows) {
    // Retain Markdown whitespace, indentation and logical line breaks in a
    // text file. Never read a non-whitespace gap hidden by another panel.
    const node = rows[0]?.[0]?.node;
    if (node?.parentElement.closest('pre') && rows.every(row=>row.every(c=>c.node===node))) {
      let out = '', end = 0;
      for (const c of rows.flat().sort((a,b)=>a.offset-b.offset)) {
        if (out && c.offset>end) {
          const gap = node.substringData(end,c.offset-end);
          out += /^\s+$/.test(gap) ? gap : gap.includes('\n') ? '\n' : ' ';
        }
        out += c.text;
        end = c.offset+c.text.length;
      }
      return out.trimEnd();
    }
    return rows.map(row => {
      let right = -Infinity, line = '';
      for (const {text,rect} of row) {
        if (line && !text.startsWith(' ') && rect.left-right > rect.height*.24) line += ' ';
        line += text;
        right = Math.max(right,rect.right);
      }
      return line.trim();
    }).join('\n');
  }
  // A shelf heading is a separate drag handle outside the editable Note or
  // preview. Only include the current document's title, never the surrounding UI.
  function currentDocument() {
    const target = workspace.querySelector('#editor:not([hidden]),#file-view:not([hidden]) .file-page:not([hidden]) .file-preview-body');
    if (!target) return null;
    const title = target.id === 'editor' ? workspace.querySelector('#linked-title:not([hidden])')
      : target.closest('.file-page')?.querySelector('.file-view-title h2');
    return {target,title};
  }
  async function extract({target,title},region,clip) {
    const chars = [];
    const add = (text,rect,node,offset) => chars.push({text,rect,node,offset,x:rect.left+rect.width/2,y:rect.top+rect.height/2});
    let hasText = true;
    if (title && overlaps(title.getBoundingClientRect(),region)) readDOM(title,region,add);
    if (!overlaps(target.getBoundingClientRect(),region)) return {hasText,rows:select(chars,region,clip)};
    if (target.querySelector('.pdf-stack')) hasText = await readPDF(target,region,add);
    else {
      const image = Array.from(target.querySelectorAll('img')).some(img =>
        img.complete && img.naturalWidth && img.checkVisibility?.() !== false &&
        overlaps(img.getBoundingClientRect(),region) && overlaps(img.getBoundingClientRect(),clip));
      if (image) return {image:true};
      readDOM(target,region,add);
    }
    return {hasText,rows:select(chars,region,clip)};
  }

  // For box and question mode the native client needs geometry only.
  // Selectable text and PDF text layers remain local for Option lookup.
  function selectionLayout(region) {
    const doc = currentDocument();
    if (!doc || document.body.classList.contains('shelf-controls-open')) return null;
    const clip = clipBounds();
    const rects = [];
    for (const el of [doc.target,doc.title]) {
      if (!el) continue;
      const b = el.getBoundingClientRect();
      const left = Math.max(b.left,clip.left,region.left), top = Math.max(b.top,clip.top,region.top);
      const right = Math.min(b.right,clip.right,region.right), bottom = Math.min(b.bottom,clip.bottom,region.bottom);
      if (right > left && bottom > top) rects.push([left,top,right,bottom]);
    }
    if (!rects.length) return null;
    const area = rects.reduce((sum,[l,t,r,b])=>sum+(r-l)*(b-t),0);
    // PDF canvases also contain plain text. Only explicit image elements
    // qualify for a local shortcut without asking the visual model.
    const picture = [...doc.target.querySelectorAll('img,svg image')].some(el=>{
      if (el.checkVisibility?.() === false || (el.tagName==='IMG' && !el.naturalWidth)) return false;
      const b = el.getBoundingClientRect();
      const overlap = rects.reduce((sum,[x,y,r,d])=>sum+
        Math.max(0,Math.min(r,b.right)-Math.max(x,b.left))*Math.max(0,Math.min(d,b.bottom)-Math.max(y,b.top)),0);
      return overlap >= area*.55;
    });
    return {source:sourceName(doc.target,region),rects,picture};
  }

  // Option-drag remains a separate one-shot lookup in the current file.
  async function finish({points,target,title,clip}, token) {
    overlay.remove();
    const region = gesture(points);
    if (!region) { report('请圈住文字，或沿文字下方横划',true); return; }
    try {
      const {rows,hasText,image} = await extract({target,title},region,clip);
      if (token !== revision || !target.isConnected || !target.getClientRects().length) return;
      if (image || (!hasText && !rows.length)) {
        waitingForImage = true;
        send('qaLookupImage');
        return;
      }
      const text = selectedText(rows);
      if (text) report(text.length > 8192 ? text.slice(0,8191)+'…' : text);
      else report(hasText ? '没有选中文字，请靠近文字再画一次' : '图片或扫描页没有可提取的文字',true);
    } catch {
      if (token === revision) { overlay.remove(); report('暂时无法读取这页文字，请稍后再试',true); }
    }
  }
  function sample(e) {
    const {points,path} = stroke;
    const x = e.clientX, y = e.clientY, p = points.at(-1);
    if (p && Math.hypot(x-p.x,y-p.y) < 1.5) return;
    points.push({x,y});
    const point = overlay.createSVGPoint();
    point.x = x; point.y = y;
    path.points.appendItem(point);
  }
  window.addEventListener('pointerdown', e => {
    blockClick = false;
    if (session || e.button !== 0 || stroke) return;
    clear();
    if (!(armed || e.altKey) || e.target.closest('button,input,select,textarea')) return;
    const doc = currentDocument();
    if (!doc || !(workspace.contains(e.target) || e.target === document.body)) return;
    const {target,title} = doc;
    // A loop may start just outside a heading, including the gap above the body.
    const near = el => {
      const rect = el?.getBoundingClientRect();
      return rect?.width && e.clientY >= rect.top-24 && e.clientY <= rect.bottom+24 &&
        e.clientX >= rect.left-36 && e.clientX <= rect.right+36;
    };
    if (!near(target) && !near(title)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    arm(false);
    const clip = clipBounds();
    if (!overlay.isConnected) document.body.append(overlay);
    const path = document.createElementNS(overlay.namespaceURI,'polyline');
    path.style.cssText = 'fill:none;stroke:#008d70;stroke-width:2.5;stroke-linecap:round;stroke-linejoin:round';
    overlay.replaceChildren(path);
    stroke = {target,title,path,id:e.pointerId,points:[],clip};
    blockClick = true;
    if (e.isTrusted) target.setPointerCapture(e.pointerId);
    sample(e);
  },true);
  window.addEventListener('pointermove',e => {
    if (stroke?.id !== e.pointerId) return;
    e.preventDefault(); e.stopImmediatePropagation(); sample(e);
  },true);
  window.addEventListener('pointerup',e => {
    if (stroke?.id !== e.pointerId) return;
    e.preventDefault(); e.stopImmediatePropagation(); sample(e);
    const done = stroke; stroke = null;
    finish(done,revision);
  },true);
  window.addEventListener('click',e => {
    if (blockClick && e.detail) { e.preventDefault(); e.stopImmediatePropagation(); blockClick = false; }
  },true);
  for (const event of ['lostpointercapture','pointercancel']) window.addEventListener(event,e => {
    if (stroke?.id === e.pointerId) cancelStroke();
  },true);
  window.addEventListener('keydown',e => {
    if (document.body.classList.contains('shelf-controls-open')) return;
    if (session && e.key === 'Backspace' && !e.target.isContentEditable &&
        !e.target.closest?.('input,textarea') && !e.isComposing) {
      e.preventDefault(); e.stopImmediatePropagation();
      if (!e.repeat) send('qaUndo');
      return;
    }
    if (e.key === 'Escape') {
      if (session) { send('qaCancel'); e.preventDefault(); e.stopImmediatePropagation(); }
      else { arm(false); clear(); }
    }
  },true);
  window.addEventListener('blur',() => { cancelStroke(); arm(false); });
  for (const event of ['scroll','resize','input']) window.addEventListener(event,resetLookup,true);
  window.addEventListener('pagehide',() => clear());
  const changes = new MutationObserver(resetLookup);
  changes.observe(document.getElementById('editor'),{childList:true,subtree:true,characterData:true});
  changes.observe(document.getElementById('file-view'),{attributes:true,subtree:true,attributeFilter:['hidden']});
  const surface = workspace.querySelector('.detached-document');
  if (surface) changes.observe(surface,{attributes:true,attributeFilter:['style']});
  const headerObserver = new ResizeObserver(updateToolbar);
  for (const bar of document.querySelectorAll('.detached-window-header,.document-tabs,.editor-toolbar-region'))
    headerObserver.observe(bar);
  lastTop = clipBounds().top;
  send('qaReady',{top:lastTop,left:clipBounds().left});
})();
