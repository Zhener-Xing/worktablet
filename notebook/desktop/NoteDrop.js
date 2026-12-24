// Loaded with private, bundled markdown-it and KaTeX modules. No imported HTML.
((markdownit, katex) => {
  'use strict';
  const editor = document.getElementById('editor');
  if (!editor) return;
  // WebKit flattens unstyled spans when inserting mid-paragraph.
  md.renderer.rules.tex = (tokens,i) => '<span style="display:inline-block" contenteditable="false">'+md.utils.escapeHtml(tokens[i].content)+'</span>';
  // Note's HTML allowlist retains plain spans and text. Keep the TeX in the
  // light DOM and render only in a shadow tree, including after save/reload.
  function typeset(span) {
    if (span.shadowRoot || span.closest('pre,code') || span.children.length) return;
    const raw = span.textContent.trim();
    const pair = delimiters.find(([a,b]) => raw.startsWith(a) && raw.endsWith(b) && raw.length>a.length+b.length);
    if (!pair || raw.length > 8192) return;
    const block = pair[0] === '$$' || pair[0] === '\\[';
    const tex = raw.slice(pair[0].length,-pair[1].length);
    try {
      const out = document.createElement('span');
      katex.render(tex,out,{output:'mathml',displayMode:block,throwOnError:true,trust:false,maxExpand:500,maxSize:20});
      const shadow = span.attachShadow({mode:'open'});
      const style = document.createElement('style');
      style.textContent = ':host{display:'+(block?'block!important;text-align:center;overflow-x:auto;padding:.35em 0':'inline-block;vertical-align:baseline')+'}math{font-size:1.1em}';
      shadow.append(style,out);
      span.contentEditable = 'false';
    } catch { /* Preserve source when KaTeX cannot parse it. */ }
  }
  function hydrate(root) {
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    if (root.tagName === 'SPAN') typeset(root);
    root.querySelectorAll('span').forEach(typeset);
  }
  hydrate(editor);
  new MutationObserver(changes => {
    for (const change of changes) for (const node of change.addedNodes) hydrate(node);
  }).observe(editor,{childList:true,subtree:true});

  const marker = document.createElement('div');
  marker.style.cssText = 'position:fixed;pointer-events:none;z-index:9999;width:3px;border-radius:2px;background:#009570;box-shadow:0 0 0 2px #d9fff0';
  function rangeAt(x,y) {
    if (!editor.isContentEditable || editor.hidden || editor.getAttribute('aria-readonly') === 'true') return null;
    const element = document.elementFromPoint(x,y);
    if (!element || !editor.contains(element) || element.closest('button,input,textarea,select')) return null;
    let range = document.caretRangeFromPoint(x,y);
    if (!range || !editor.contains(range.startContainer)) {
      range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
    }
    const atom = element.closest('[contenteditable=false]');
    if (atom && editor.contains(atom)) {
      const b = atom.getBoundingClientRect();
      if (x < b.left+b.width/2) range.setStartBefore(atom);
      else range.setStartAfter(atom);
    }
    range.collapse(true);
    return range;
  }
  function preview(x,y) {
    marker.remove();
    if (x == null) return;
    const range = rangeAt(x,y);
    if (!range) return;
    const r = range.getBoundingClientRect();
    Object.assign(marker.style,{left:(r.height?r.left:x)+'px',top:(r.height?r.top:y-11)+'px',height:(r.height||22)+'px'});
    document.body.append(marker);
  }
  function insert(x,y,text) {
    marker.remove();
    const range = rangeAt(x,y);
    if (!range) return false;
    const root = document.createElement('div');
    const parts = typeof text === 'string' ? [{markdown:text}] : text;
    if (!Array.isArray(parts)) return false;
    for (const part of parts) {
      if (typeof part?.image === 'string') {
        if (!/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(part.image)) return false;
        const image = document.createElement('img');
        image.src = part.image;
        image.alt = '选区截图';
        const paragraph = document.createElement('p');
        paragraph.append(image);
        root.append(paragraph);
      } else if (typeof part?.markdown === 'string') {
        root.insertAdjacentHTML('beforeend',md.render(part.markdown));
      } else return false;
    }
    // Inherit the paragraph at the insertion point for a single inline fragment.
    const html = root.children.length===1 && root.firstElementChild.tagName==='P'
      ? root.firstElementChild.innerHTML : root.innerHTML.trim();
    if (!html) return false;
    editor.focus({preventScroll:true});
    if (!editor.isContentEditable || !editor.contains(range.startContainer)) return false;
    const sel = getSelection();
    sel.removeAllRanges(); sel.addRange(range);
    const before = editor.innerHTML;
    document.execCommand('insertHTML',false,html);
    if (editor.innerHTML === before) return false;
    hydrate(editor);
    editor.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertFromDrop'}));
    return true;
  }
  window.zhixuNoteDrop = {preview,insert,accepts:(x,y)=>!!rangeAt(x,y)};
})(markdownit,katex);
