
(() => {
  'use strict';
  const $=id=>document.getElementById(id),editor=$('editor'),key='workglass-notes-v1',legacyKey='workglass-single-editor-v1';
  const detachedId=new URLSearchParams(location.search).get('floating'),detachedToken=new URLSearchParams(location.search).get('windowToken');
  const icon=name=>`<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const escape=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let range=null,saveTimer,statusTimer,toastTimer,menuAnchor=null,paintStyle=null,findIndex=0,lastQuery='',currentColor='#e66a74',currentHighlight='#fff2a6',lastSaved=null,locked=false;
  let isEditing=false,publishedHtml=null,publishedAt=null,documentDirty=false;
  const shelfMode=window.zhixuDesktop&&!detachedId;
  const linkedTitle=document.createElement('h1');
  linkedTitle.id='linked-title';linkedTitle.hidden=true;
  editor.before(linkedTitle);
  let noteRecords=[],activeNoteId='editor';
  function validURL(url,image=false){try{const parsed=new URL(url);return ['http:','https:'].includes(parsed.protocol)||(!image&&parsed.protocol==='mailto:')||(image&&/^data:image\/(png|jpeg|gif|webp);base64,/i.test(url));}catch{return false;}}
  function sanitize(html){
    const root=document.createElement('div');root.innerHTML=html;
    const allowed=new Set('P DIV SPAN BR H1 H2 H3 H4 B STRONG I EM U S STRIKE SUP SUB BLOCKQUOTE PRE CODE UL OL LI A IMG HR LABEL INPUT FONT TABLE TBODY THEAD TR TD TH'.split(' '));
    const blocked=new Set('SCRIPT STYLE IFRAME OBJECT EMBED SVG MATH META LINK BASE TEMPLATE FORM'.split(' '));
    const properties=['font-size','font-family','color','background-color','text-align','line-height','font-weight','font-style','text-decoration','margin-left'];
    for(const el of [...root.querySelectorAll('*')]){
      if(blocked.has(el.tagName)){el.remove();continue;}if(!allowed.has(el.tagName)){el.replaceWith(...el.childNodes);continue;}
      const attrs=Object.fromEntries([...el.attributes].map(a=>[a.name,a.value]));
      const style=properties.map(p=>[p,el.style.getPropertyValue(p)]).filter(([,v])=>v&&!/url\s*\(|expression|@import/i.test(v));
      for(const a of [...el.attributes])el.removeAttribute(a.name);for(const [p,v]of style)el.style.setProperty(p,v);
      if(el.tagName==='FONT'){if(/^#[\da-f]{3,8}$/i.test(attrs.color||''))el.style.color=attrs.color;if(/^[1-7]$/.test(attrs.size||''))el.setAttribute('size',attrs.size);}
      if(el.tagName==='A'){if(attrs.href&&validURL(attrs.href)){el.href=attrs.href;el.target='_blank';el.rel='noopener noreferrer';}}
      if(el.tagName==='IMG'){if(!attrs.src||!validURL(attrs.src,true)){el.remove();continue;}el.src=attrs.src;el.alt=attrs.alt||'图片';}
      if(el.tagName==='INPUT'){if(attrs.type!=='checkbox'){el.remove();continue;}el.type='checkbox';if('checked'in attrs)el.setAttribute('checked','');}
      if(attrs.class==='todo')el.className='todo';
    }
    return root.innerHTML;
  }
  function notify(text){$('toast').textContent=text;$('toast').classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').classList.remove('show'),2400);}
  function status(text,error=false){clearTimeout(statusTimer);$('save-status').textContent=text;$('save-status').className='save-status visible'+(error?' error':'');if(detachedId){$('detached-window-status').textContent=text;$('detached-window-status').classList.toggle('error',error);}if(!error)statusTimer=setTimeout(()=>$('save-status').classList.remove('visible'),1800);}
  function noteName(html){const root=document.createElement('div');root.innerHTML=html;return (root.querySelector('h1')?.textContent.trim()||root.textContent.trim().split('\n')[0]||'未命名 Note').slice(0,100);}
  function normalizeNote(note){const html=sanitize(note.html),published=typeof note.publishedHtml==='string'?sanitize(note.publishedHtml):null;return {...note,id:String(note.id),name:note.name||noteName(html),kind:'note',type:'application/x-zhixu-note',html,publishedHtml:note.mode==='editing'?published:html,publishedAt:note.publishedAt||null,mode:note.mode==='editing'?'editing':'readonly',created:note.created||Date.now(),updated:note.updated||Date.now(),inCapsule:!!note.inCapsule,size:new Blob([html]).size,blob:new Blob([html],{type:'text/html'})};}
  try{lastSaved=localStorage.getItem(key);if(lastSaved){const saved=JSON.parse(lastSaved);if(saved.version===1&&Array.isArray(saved.notes)&&saved.notes.length&&saved.notes.every(note=>note&&typeof note.id==='string'&&typeof note.html==='string')){noteRecords=saved.notes.map(note=>normalizeNote({...note,mode:'readonly'}));activeNoteId=noteRecords.some(note=>note.id===saved.lastNoteId&&!note.removedAt)?saved.lastNoteId:noteRecords.find(note=>!note.removedAt)?.id??null;}else locked=true;}else{const legacy=JSON.parse(localStorage.getItem(legacyKey)||'null');if(legacy&&typeof legacy.html==='string')editor.innerHTML=sanitize(legacy.html);noteRecords=[normalizeNote({id:'editor',html:editor.innerHTML,mode:'readonly',publishedHtml:legacy?.publishedHtml,publishedAt:legacy?.publishedAt,inCapsule:false})];}}catch{locked=true;status('本地存储不可用',true);}
  if(!noteRecords.length)noteRecords=[normalizeNote({id:'editor',html:editor.innerHTML})];
  function loadNote(note){linkedTitle.textContent=note.libraryId?note.name:'';linkedTitle.hidden=!note.libraryId||editor.hidden;activeNoteId=note.id;isEditing=note.mode!=='readonly';publishedHtml=note.publishedHtml;publishedAt=note.publishedAt;editor.innerHTML=sanitize(isEditing?note.html:publishedHtml||note.html);range=null;documentDirty=false;applyMode();updateCount();refreshRail();}
  function persistNotes(){if(locked){status('自动保存已暂停，请保留当前页面',true);return false;}try{if(localStorage.getItem(key)!==lastSaved){locked=true;status('其他页面更新了内容，自动保存已暂停',true);return false;}const data=JSON.stringify({version:1,lastNoteId:activeNoteId,notes:noteRecords.map(({blob,...note})=>note)});localStorage.setItem(key,data);lastSaved=data;return true;}catch{status('本地保存失败，请保留当前页面',true);return false;}}
  function save({publish=false}={}){clearTimeout(saveTimer);if(!publish&&!documentDirty)return !locked;const note=noteRecords.find(item=>item.id===activeNoteId);if(!note)return false;const before={...note},timestamp=Date.now(),html=editor.innerHTML;Object.assign(note,{html,name:note.libraryId?note.name:noteName(html),updated:timestamp,mode:publish?'readonly':isEditing?'editing':'readonly',publishedHtml:publish?html:publishedHtml,publishedAt:publish?timestamp:publishedAt,size:new Blob([html]).size,blob:new Blob([html],{type:'text/html'})});const text=note.libraryId?editor.innerText:undefined;markLibraryEdit(note,before,text);const stored=detachedId?sendDetached('save',{html,publish,text})?.ok:persistNotes();if(!stored){Object.assign(note,before);if(detachedId)status('保存未成功，请保留此窗口',true);return false;}if(detachedId)lastSaved=localStorage.getItem(key);documentDirty=false;signalLibrary(note);if(publish){publishedHtml=html;publishedAt=timestamp;}status(publish?'文稿已更新':'已自动保存');return true;}
  function applyMode(){const editable=isNoteView()&&isEditing&&!floatingWindows.has(activeView);document.body.classList.toggle('read-only',!editable);editor.contentEditable=String(editable);editor.setAttribute('aria-readonly',String(!editable));$('document-mode').textContent=isEditing?'更新':'编辑';$('document-mode').title=isEditing?'保存文稿并进入只读状态':'进入编辑状态';$('toolbar').inert=!editable;editor.querySelectorAll('input[type="checkbox"]').forEach(input=>input.disabled=!editable);if(!editable){closeMenu();paintStyle=null;editor.classList.remove('painting');$('paint').classList.remove('active');$('paint').setAttribute('aria-pressed','false');range=null;}}
  $('document-mode').onclick=()=>{if(!isNoteView()||floatingWindows.has(activeView))return;if(isEditing){if(save({publish:true})){isEditing=false;applyMode();}else notify('更新未保存成功，已保留编辑状态');}else{isEditing=true;documentDirty=true;if(!save()){isEditing=false;documentDirty=false;notify('无法进入编辑，请先保留当前页面');}applyMode();if(isEditing)editor.focus({preventScroll:true});}};
  $('share-document').onclick=()=>notify('分享功能稍后接入');
  function changed(){if(!isEditing)return;documentDirty=true;const note=noteRecords.find(item=>item.id===activeNoteId);if(note&&!note.libraryId)note.name=noteName(editor.innerHTML);updateCount();clearTimeout(saveTimer);saveTimer=setTimeout(save,450);refreshRail();renderWorkspaceTabs();renderAttachments();}
  function remember(){const sel=getSelection();if(sel.rangeCount&&editor.contains(sel.anchorNode)&&editor.contains(sel.focusNode))range=sel.getRangeAt(0).cloneRange();}
  function restore(){editor.focus();const sel=getSelection();sel.removeAllRanges();if(range&&editor.contains(range.commonAncestorContainer))sel.addRange(range);else{const next=document.createRange();next.selectNodeContents(editor);next.collapse(false);sel.addRange(next);}}
  function command(name,value=null){if(!isEditing||!isNoteView()||floatingWindows.has(activeView))return;restore();document.execCommand(name,false,value);remember();changed();updateToolbar();}
  function insert(html){command('insertHTML',html);}
  function fontSize(value){if(!isEditing||!isNoteView()||floatingWindows.has(activeView))return;restore();document.execCommand('fontSize',false,'7');for(const el of editor.querySelectorAll('font[size="7"]')){el.removeAttribute('size');el.style.fontSize=value+'px';}remember();changed();}
  function updateToolbar(){const sel=getSelection();if(!editor.contains(sel.anchorNode))return;for(const b of $('toolbar').querySelectorAll('[aria-pressed][data-command]')){const active=document.queryCommandState(b.dataset.command);b.classList.toggle('active',active);b.setAttribute('aria-pressed',String(active));}const block=document.queryCommandValue('formatBlock').toLowerCase();$('block').value=['h1','h2','h3'].includes(block)?block:'p';const node=sel.anchorNode?.nodeType===Node.ELEMENT_NODE?sel.anchorNode:sel.anchorNode?.parentElement;if(node){const size=String(Math.round(parseFloat(getComputedStyle(node).fontSize)));if([...$('size').options].some(o=>o.value===size))$('size').value=size;}}
  function updateCount(){$('count').textContent=editor.textContent.replace(/\s/g,'').length+'字';}
  function refreshRail(){const headings=[...editor.querySelectorAll('h1,h2,h3')];$('heading-rail').innerHTML=headings.map((h,i)=>`<button class="heading-mark ${i===0?'active':''}" data-heading="${i}" title="${escape(h.textContent||'标题')}" aria-label="定位到${escape(h.textContent||'标题')}"></button>`).join('');updateRail();}
  function updateRail(){let current=0;const headings=[...editor.querySelectorAll('h1,h2,h3')];headings.forEach((h,i)=>{if(h.getBoundingClientRect().top<150)current=i;});$('heading-rail').querySelectorAll('button').forEach((b,i)=>b.classList.toggle('active',i===current));}
  function closeMenu(){menuAnchor?.setAttribute('aria-expanded','false');menuAnchor=null;$('popover').classList.remove('open');$('popover').innerHTML='';$('popover').onkeydown=null;}
  function showMenu(anchor,html,actions){if(menuAnchor===anchor){closeMenu();return;}remember();closeMenu();menuAnchor=anchor;anchor.setAttribute('aria-expanded','true');const pop=$('popover');pop.innerHTML=html;pop.classList.add('open');const rect=anchor.getBoundingClientRect();pop.style.left=Math.max(7,Math.min(rect.left,innerWidth-pop.offsetWidth-7))+'px';pop.style.top=Math.min(rect.bottom+6,innerHeight-pop.offsetHeight-8)+'px';pop.onmousedown=e=>e.preventDefault();pop.onclick=e=>{const button=e.target.closest('[data-action]');if(button){const action=actions[button.dataset.action];closeMenu();action?.();}};}
  function menu(anchor,items){showMenu(anchor,items.map((item,i)=>item.separator?'<div class="menu-divider"></div>':`<button class="menu-button" role="menuitem" data-action="${i}">${item.icon?icon(item.icon):''}${escape(item.text)}${item.shortcut?`<span class="menu-shortcut">${escape(item.shortcut)}</span>`:''}</button>`).join(''),Object.fromEntries(items.map((item,i)=>[String(i),item.action])));}
  function palette(anchor,highlight=false){const colors=highlight?['#fff2a6','#daf5dc','#d9eeff','#f3ddff','#ffe2dc','#f4f4f4','#ffe5bb','#d5f3ed','#e2e8ff','#ffffff']:['#202124','#62666a','#9da3a0','#e66a74','#d78c3c','#d3b73e','#00a86b','#3987c9','#7563bb','#ffffff'];showMenu(anchor,`<div class="palette">${colors.map((c,i)=>`<button class="swatch" style="background:${c}" title="${c}" aria-label="${highlight?'高亮':'文字'}颜色 ${c}" role="menuitem" data-action="${i}"></button>`).join('')}</div><button class="menu-button" role="menuitem" data-action="reset">${highlight?'清除高亮':'默认文字颜色'}</button>`,{...Object.fromEntries(colors.map((c,i)=>[String(i),()=>{if(highlight){currentHighlight=c;command('hiliteColor',c);}else{currentColor=c;$('color-icon').style.setProperty('--color',c);command('foreColor',c);}}])),reset:()=>command(highlight?'hiliteColor':'foreColor',highlight?'transparent':'#202124')});}
  function linkDialog(){if(!isEditing||!isNoteView()||floatingWindows.has(activeView))return;remember();$('link-text').value=getSelection().toString();$('link-url').value='';$('link-dialog').showModal();$('link-url').focus();}
  function insertTask(){insert('<div class="todo"><input type="checkbox"><span>待办事项</span></div><p><br></p>');}
  function selectedBlocks(){restore();const sel=getSelection(),r=sel.getRangeAt(0);const blocks=[...editor.querySelectorAll('p,h1,h2,h3,li,blockquote,pre,div.todo')].filter(el=>r.intersectsNode(el));if(!blocks.length){let node=sel.anchorNode.nodeType===1?sel.anchorNode:sel.anchorNode.parentElement;while(node&&node.parentElement!==editor)node=node.parentElement;if(node&&node!==editor)blocks.push(node);}return blocks;}
  $('toolbar').addEventListener('mousedown',e=>{if(e.target.closest('button'))e.preventDefault();});
  $('toolbar').addEventListener('click',e=>{const b=e.target.closest('[data-command]');if(b)command(b.dataset.command);});
  $('block').onchange=()=>command('formatBlock',$('block').value);$('size').onchange=()=>fontSize($('size').value);
  $('color').onclick=()=>command('foreColor',currentColor);$('color-menu').onclick=()=>palette($('color-menu'));$('highlight').onclick=()=>command('hiliteColor',currentHighlight);$('highlight-menu').onclick=()=>palette($('highlight-menu'),true);
  const alignMenu=anchor=>menu(anchor,[{text:'左对齐',icon:'align-left',action:()=>{command('justifyLeft');$('align').innerHTML=icon('align-left');}},{text:'居中对齐',icon:'align-center',action:()=>{command('justifyCenter');$('align').innerHTML=icon('align-center');}},{text:'右对齐',icon:'align-right',action:()=>{command('justifyRight');$('align').innerHTML=icon('align-right');}},{text:'两端对齐',icon:'align-justify',action:()=>{command('justifyFull');$('align').innerHTML=icon('align-justify');}}]);
  $('align').onclick=()=>alignMenu($('align'));$('align-menu').onclick=()=>alignMenu($('align-menu'));
  $('text-options').onclick=()=>menu($('text-options'),[{text:'上标',action:()=>command('superscript')},{text:'下标',action:()=>command('subscript')},{text:'清除格式',icon:'eraser',action:()=>command('removeFormat')}]);
  $('spacing').onclick=()=>menu($('spacing'),[1.5,1.75,2,2.5].map(value=>({text:value+' 倍行距',action:()=>{selectedBlocks().forEach(el=>el.style.lineHeight=value);remember();changed();}})));
  $('task').onclick=insertTask;$('link').onclick=linkDialog;
  $('insert').onclick=()=>menu($('insert'),[{text:'正文',action:()=>command('formatBlock','p')},{text:'标题',action:()=>command('formatBlock','h2')},{text:'待办清单',icon:'task',action:insertTask},{text:'引用',icon:'quote',action:()=>command('formatBlock','blockquote')},{text:'分割线',icon:'line',action:()=>command('insertHorizontalRule')},{text:'代码块',icon:'code',action:()=>command('formatBlock','pre')},{separator:true},{text:'图片',icon:'image',action:()=>{remember();$('image-input').click();}},{text:'表格',icon:'table',action:()=>insert('<table><tbody>'+Array.from({length:3},()=>'<tr>'+Array.from({length:3},()=>'<td><br></td>').join('')+'</tr>').join('')+'</tbody></table><p><br></p>')}]);
  $('more').onclick=()=>showMenu($('more'),`<div class="more-row"><button class="tool" role="menuitem" data-action="quote" title="引用" aria-label="引用">${icon('quote')}</button><button class="tool" role="menuitem" data-action="line" title="分割线" aria-label="分割线">${icon('line')}</button><button class="tool" role="menuitem" data-action="code" title="代码块" aria-label="代码块">${icon('code')}</button><button class="tool" role="menuitem" data-action="find" title="文内查找" aria-label="文内查找">${icon('search')}</button></div>`,{quote:()=>command('formatBlock','blockquote'),line:()=>command('insertHorizontalRule'),code:()=>command('formatBlock','pre'),find:()=>{$('find-dialog').showModal();$('find-input').focus();}});
  $('paint').onclick=()=>{if(paintStyle){paintStyle=null;editor.classList.remove('painting');$('paint').classList.remove('active');$('paint').setAttribute('aria-pressed','false');return;}remember();const sel=getSelection();if(!sel.rangeCount||!editor.contains(sel.anchorNode)){notify('先在正文中选中要复制格式的文字');return;}const el=sel.anchorNode.nodeType===1?sel.anchorNode:sel.anchorNode.parentElement,style=getComputedStyle(el);paintStyle={bold:document.queryCommandState('bold'),italic:document.queryCommandState('italic'),underline:document.queryCommandState('underline'),strikeThrough:document.queryCommandState('strikeThrough'),color:style.color,size:parseFloat(style.fontSize)};editor.classList.add('painting');$('paint').classList.add('active');$('paint').setAttribute('aria-pressed','true');notify('现在选中需要应用格式的文字');};
  editor.addEventListener('mouseup',()=>{remember();if(paintStyle&&!getSelection().isCollapsed){const style=paintStyle;paintStyle=null;editor.classList.remove('painting');$('paint').classList.remove('active');$('paint').setAttribute('aria-pressed','false');for(const name of ['bold','italic','underline','strikeThrough'])if(document.queryCommandState(name)!==style[name])command(name);command('foreColor',style.color);fontSize(style.size);}});
  document.addEventListener('selectionchange',()=>{remember();updateToolbar();});editor.addEventListener('input',changed);
  editor.addEventListener('change',e=>{if(e.target.type==='checkbox'){e.target.toggleAttribute('checked',e.target.checked);changed();}});
  editor.addEventListener('paste',e=>{e.preventDefault();remember();const html=e.clipboardData.getData('text/html');if(html)insert(sanitize(html));else command('insertText',e.clipboardData.getData('text/plain'));});
  editor.addEventListener('drop',e=>{e.preventDefault();if(document.body.classList.contains('with-shelf')&&e.dataTransfer.files.length)return;notify('可通过左上角「+」插入图片');});
  editor.addEventListener('click',e=>{const a=e.target.closest('a');if(a){e.preventDefault();if((e.metaKey||e.ctrlKey)&&validURL(a.href))window.open(a.href,'_blank','noopener,noreferrer');else notify('按住 ⌘ / Ctrl 点击打开链接');}});
  $('link-form').onsubmit=e=>{e.preventDefault();const url=$('link-url').value.trim(),text=$('link-text').value.trim()||url;if(!validURL(url)){notify('请输入有效的 http://、https:// 或 mailto: 地址');$('link-url').focus();return;}$('link-dialog').close();insert(`<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${escape(text)}</a>`);};
  document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>$(b.dataset.close).close());
  $('find-input').oninput=()=>{findIndex=0;lastQuery='';$('find-status').textContent='';};
  $('find-form').onsubmit=e=>{e.preventDefault();const query=$('find-input').value;if(!query)return;const nodes=[],walker=document.createTreeWalker(editor,NodeFilter.SHOW_TEXT);let node;while(node=walker.nextNode())nodes.push(node);const allText=nodes.map(n=>n.textContent).join(''),matches=[];let offset=0;while((offset=allText.toLocaleLowerCase().indexOf(query.toLocaleLowerCase(),offset))!==-1){matches.push(offset);offset+=query.length;}if(!matches.length){$('find-status').textContent='没有找到匹配的内容';return;}if(query!==lastQuery)findIndex=0;lastQuery=query;findIndex%=matches.length;let start=matches[findIndex],end=start+query.length,base=0,startNode,endNode,startOffset,endOffset;for(const n of nodes){const next=base+n.length;if(!startNode&&start<next){startNode=n;startOffset=start-base;}if(end<=next){endNode=n;endOffset=end-base;break;}base=next;}if(startNode&&endNode){const found=document.createRange();found.setStart(startNode,startOffset);found.setEnd(endNode,endOffset);range=found.cloneRange();const selection=getSelection();selection.removeAllRanges();selection.addRange(found);startNode.parentElement.scrollIntoView({block:'center',behavior:'smooth'});}$('find-status').textContent=`第 ${findIndex+1} 处，共 ${matches.length} 处`;findIndex++;};
  $('find-dialog').addEventListener('close',()=>{if(range)restore();});
  $('image-input').onchange=()=>{const file=$('image-input').files[0];$('image-input').value='';if(!file)return;if(!['image/png','image/jpeg','image/gif','image/webp'].includes(file.type)||file.size>1.5*1024*1024){notify('请选择小于 1.5 MB 的 PNG、JPG、GIF 或 WebP 图片');return;}const reader=new FileReader();reader.onload=()=>insert(`<p><img src="${reader.result}" alt="${escape(file.name)}"></p><p><br></p>`);reader.onerror=()=>notify('图片读取失败');reader.readAsDataURL(file);};
  $('heading-rail').onclick=e=>{const b=e.target.closest('[data-heading]');if(b)editor.querySelectorAll('h1,h2,h3')[Number(b.dataset.heading)]?.scrollIntoView({block:'start',behavior:'smooth'});};
  document.addEventListener('click',e=>{if(!e.target.closest('#popover')&&!menuAnchor?.contains(e.target))closeMenu();});window.addEventListener('resize',closeMenu);window.addEventListener('scroll',updateRail,{passive:true});
  document.addEventListener('keydown',e=>{if(e.key==='Escape'){closeMenu();paintStyle=null;editor.classList.remove('painting');$('paint').classList.remove('active');$('paint').setAttribute('aria-pressed','false');}if((e.metaKey||e.ctrlKey)&&!document.querySelector('dialog[open]')){if(e.key.toLowerCase()==='s'){e.preventDefault();save();}if(e.key.toLowerCase()==='k'){e.preventDefault();closeMenu();linkDialog();}}});
  window.addEventListener('pagehide',save);document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')save();});window.addEventListener('storage',e=>{if((e.key===key||e.key===null)&&e.newValue!==lastSaved){if(detachedId){lastSaved=e.newValue;return;}locked=true;clearTimeout(saveTimer);status('其他页面更新了内容，自动保存已暂停',true);}});
  // The file capsule keeps attachments separate from the document's edit state.
  const capsule=$('file-capsule'),attachmentInput=$('attachment-input'),uploadPanel=$('file-upload-panel');
  let capsuleOpen=false,attachments=noteRecords.filter(note=>!note.removedAt),attachmentBusy=false;
  let activeView=activeNoteId,openedFileIds=activeNoteId?[activeNoteId]:[],tabsRestored=false;
  const viewScroll=new Map(),filePages=new Map(),fileUrls=new Map(),tabsKey='workglass-file-tabs-v1';
  const floatingWindows=new Map();let floatingWatch=null;
  function sendDetached(action,payload={}){try{return window.opener&&!window.opener.closed?window.opener.zhixuFloatingBridge?.(detachedToken,action,payload,window):null;}catch{return null;}}
  function updateDetachedHeader(){if(!detachedId)return;const file=attachments.find(item=>item.id===detachedId);if(!file)return;$('detached-window-icon').innerHTML=fileGraphic(file.kind);$('detached-window-name').textContent=file.name;$('detached-window-name').title=file.name;document.title=file.name;}
  function applyFloatingLayout(){
    if(detachedId){updateDetachedHeader();return;}
    const button=$('float-current-file');button.disabled=activeView===null;
  }
  function releaseFloating(id,flush=true){const entry=floatingWindows.get(id);if(!entry)return true;try{if(flush&&!entry.win.closed&&entry.win.zhixuFlushDetached?.()===false){notify('浮窗中的修改尚未保存，请先保留这个窗口');return false;}}catch{}
    entry.intentional=true;floatingWindows.delete(id);try{entry.win.zhixuClosingIntent=true;entry.win.close();}catch{}
    if(!floatingWindows.size){clearInterval(floatingWatch);floatingWatch=null;}return true;
  }
  function restoreFloating(id){
    const entry=floatingWindows.get(id);
    if(!entry||!save()||!releaseFloating(id,true))return false;
    const fromShelf=!canTab(id);
    if(!fromShelf)addTab(id,entry.index);
    selectWorkspaceTab(id,{fromShelf});
    window.scrollTo(0,entry.scroll||0);window.focus();return true;
  }
  function finishFloatingClose(id){const entry=floatingWindows.get(id);if(!entry||entry.intentional)return;releaseFloating(id,false);renderWorkspaceTabs();renderAttachments();setCapsuleOpen(true);}
  function openFloatingFile(){
    if(detachedId||activeView===null)return;
    if(floatingWindows.has(activeView)){restoreFloating(activeView);return;}
    if(!save()){notify('当前修改没有保存成功，请先保留文稿');return;}
    const id=activeView,file=attachments.find(item=>item.id===id);if(!file)return;
    const token=globalThis.crypto?.randomUUID?.()||`${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const width=Math.min(680,Math.max(380,screen.availWidth-80)),height=Math.min(680,Math.max(350,screen.availHeight-110)),left=Math.max(0,Math.min(screen.availWidth-width,window.screenX+window.outerWidth-width-30)),top=Math.max(0,Math.min(screen.availHeight-height,window.screenY+80));
    const url=new URL(location.href);url.search='';url.hash='';url.searchParams.set('floating',id);url.searchParams.set('windowToken',token);
    const win=window.open(url.href,`zhixu-floating-${id}`,`popup=yes,width=${width},height=${height},left=${left},top=${top},resizable=yes,scrollbars=yes`);
    if(!win){notify('浏览器拦截了独立窗口，请允许此页面弹出窗口后再试');return;}
    floatingWindows.set(id,{win,token,scroll:window.scrollY,index:openedFileIds.indexOf(id),intentional:false});
    if(!closeFileTab(id,{keepFloating:true})){releaseFloating(id,false);renderWorkspaceTabs();return;}
    if(!floatingWatch)floatingWatch=setInterval(()=>{for(const [fileId,entry]of [...floatingWindows])if(entry.win.closed)finishFloatingClose(fileId);},700);
    win.focus();
  }
  window.zhixuFloatingBridge=(token,action,payload,source)=>{
    const pair=[...floatingWindows].find(([,entry])=>entry.token===token&&entry.win===source);if(!pair)return {ok:false};const [id,entry]=pair;
    if(action==='get')return {ok:true,file:attachments.find(file=>file.id===id)};
    if(action==='save'){
      const note=noteRecords.find(item=>item.id===id);if(!note||typeof payload?.html!=='string')return {ok:false};
      if(documentDirty&&activeNoteId!==id&&!save())return {ok:false};
      const before={...note},html=sanitize(payload.html),timestamp=Date.now();Object.assign(note,{html,name:note.libraryId?note.name:noteName(html),updated:timestamp,size:new Blob([html]).size,blob:new Blob([html],{type:'text/html'})});markLibraryEdit(note,before,payload.text);if(payload.publish){note.mode='readonly';note.publishedHtml=html;note.publishedAt=timestamp;}
      if(!persistNotes()){Object.assign(note,before);return {ok:false};}
      if(activeNoteId===id){editor.innerHTML=html;isEditing=note.mode!=='readonly';publishedHtml=note.publishedHtml;publishedAt=note.publishedAt;documentDirty=false;updateCount();refreshRail();}
      signalLibrary(note);renderWorkspaceTabs();renderAttachments();return {ok:true,name:note.name};
    }
    if(action==='restore')return {ok:restoreFloating(id)};
    if(action==='close'){if(!releaseFloating(id,true))return {ok:false};renderWorkspaceTabs();renderAttachments();setCapsuleOpen(true);return {ok:true};}
    if(action==='native-close'){setTimeout(()=>finishFloatingClose(id),0);return {ok:true};}
    return {ok:false};
  };
  function bootDetachedFile(){
    let file=attachments.find(item=>item.id===detachedId);const received=sendDetached('get');if(received?.ok&&received.file){file=received.file;if(file.kind==='note'){file=normalizeNote(file);noteRecords=noteRecords.filter(item=>item.id!==file.id);noteRecords.push(file);}attachments=attachments.filter(item=>item.id!==file.id);attachments.push(file);}
    if(file){openedFileIds=[file.id];if(file.kind==='note')loadNote(file);selectWorkspaceTab(file.id,{persist:false});updateDetachedHeader();$('detached-window-status').textContent=file.kind==='note'?(isEditing?'已保存':'只读'):'只读';}
    else{activeView=null;editor.hidden=true;$('file-view').hidden=false;$('file-view').innerHTML='<div class="workspace-empty">未找到这个文件，请从主工作台重新打开。</div>';}
    document.documentElement.classList.remove('detached-loading');
  }
  $('float-current-file').onclick=openFloatingFile;
  if(detachedId){
    window.zhixuFlushDetached=()=>save();
    $('restore-detached-file').onclick=()=>{if(save()){const result=sendDetached('restore');if(!result?.ok)status('主工作台未连接，请保留此窗口',true);}};
    $('close-detached-file').onclick=()=>{if(!save())return;const result=sendDetached('close');if(!result?.ok&&(!window.opener||window.opener.closed))window.close();};
    const drag=$('detached-window-header');let move=null;
    drag.addEventListener('pointerdown',e=>{if(e.button!==0||e.target.closest('button'))return;move={x:e.screenX,y:e.screenY,left:window.screenX,top:window.screenY};if(window.zhixuDesktop)window.webkit.messageHandlers.zhixuWindow.postMessage({action:'beginMove'});drag.setPointerCapture(e.pointerId);e.preventDefault();});
    drag.addEventListener('pointermove',e=>{if(move){if(window.zhixuDesktop)window.webkit.messageHandlers.zhixuWindow.postMessage({action:'move',x:Math.round(move.left+e.screenX-move.x),y:Math.round(move.top+e.screenY-move.y)});else window.moveTo(Math.round(move.left+e.screenX-move.x),Math.round(move.top+e.screenY-move.y));}});
    drag.addEventListener('pointerup',()=>{move=null;});drag.addEventListener('lostpointercapture',()=>{move=null;});
    const grip=$('detached-window-resizer');let resize=null;
    grip.addEventListener('pointerdown',e=>{if(e.button!==0)return;resize={x:e.screenX,y:e.screenY,width:window.outerWidth,height:window.outerHeight};if(window.zhixuDesktop)window.webkit.messageHandlers.zhixuWindow.postMessage({action:'beginResize'});grip.setPointerCapture(e.pointerId);e.preventDefault();});
    grip.addEventListener('pointermove',e=>{if(resize){const width=Math.max(360,Math.round(resize.width+e.screenX-resize.x)),height=Math.max(280,Math.round(resize.height+e.screenY-resize.y));if(window.zhixuDesktop)window.webkit.messageHandlers.zhixuWindow.postMessage({action:'resize',width,height});else window.resizeTo(width,height);}});
    grip.addEventListener('pointerup',()=>{resize=null;});grip.addEventListener('lostpointercapture',()=>{resize=null;});
    const scroller=$('workspace-content'),surface=document.createElement('div'),scrollCanvas=document.createElement('div');surface.className='detached-document';scrollCanvas.className='detached-scroll-canvas';surface.append(...scroller.childNodes);scrollCanvas.append(surface);scroller.append(scrollCanvas);
    let fileZoom=1,layoutFrame=0,pan=null,gestureZoom=1;
    function updateFileLayout(){cancelAnimationFrame(layoutFrame);layoutFrame=requestAnimationFrame(()=>{const width=scroller.clientWidth;surface.style.width=width+'px';surface.style.transform=`scale(${fileZoom})`;scrollCanvas.style.width=Math.ceil(Math.max(width,surface.scrollWidth)*fileZoom)+'px';scrollCanvas.style.height=Math.ceil(Math.max(surface.offsetHeight,surface.scrollHeight)*fileZoom)+'px';scroller.classList.toggle('can-pan',scroller.scrollWidth>scroller.clientWidth+1&&(!isNoteView()||!isEditing));});}
    let pdfZoomTimer=null;
    function schedulePdfRepaint(){if(isNoteView()||attachments.find(file=>file.id===activeView)?.kind!=='pdf')return;window.zhixuPdfZooming=true;clearTimeout(pdfZoomTimer);pdfZoomTimer=setTimeout(()=>{window.zhixuPdfZooming=false;filePages.get(activeView)?.pdfRefresh?.();},250);}
    function zoomFile(value,clientX,clientY){const old=fileZoom,box=scroller.getBoundingClientRect(),x=Number.isFinite(clientX)?clientX-box.left:scroller.clientWidth/2,y=Number.isFinite(clientY)?clientY-box.top:scroller.clientHeight/2,docX=(scroller.scrollLeft+x)/old,docY=(scroller.scrollTop+y)/old;fileZoom=Math.max(.5,Math.min(5,value));$('file-zoom-fit').textContent=Math.round(fileZoom*100)+'%';updateFileLayout();schedulePdfRepaint();requestAnimationFrame(()=>{scroller.scrollLeft=Math.max(0,docX*fileZoom-x);scroller.scrollTop=Math.max(0,docY*fileZoom-y);});}
    $('file-zoom-in').onclick=()=>zoomFile(fileZoom*1.25);$('file-zoom-out').onclick=()=>zoomFile(fileZoom/1.25);$('file-zoom-fit').onclick=()=>{zoomFile(1,0,0);requestAnimationFrame(()=>{scroller.scrollLeft=0;});};
    window.zhixuZoomFile=direction=>zoomFile(direction===0?1:fileZoom*(direction>0?1.25:.8));
    new ResizeObserver(updateFileLayout).observe(surface);new ResizeObserver(updateFileLayout).observe(scroller);updateFileLayout();
    scroller.addEventListener('wheel',e=>{if(e.ctrlKey||e.metaKey){e.preventDefault();zoomFile(fileZoom*Math.exp(-e.deltaY*.008),e.clientX,e.clientY);}},{passive:false});
    scroller.addEventListener('gesturestart',e=>{e.preventDefault();gestureZoom=fileZoom;},{passive:false});scroller.addEventListener('gesturechange',e=>{e.preventDefault();zoomFile(gestureZoom*e.scale,e.clientX,e.clientY);},{passive:false});
    scroller.addEventListener('pointerdown',e=>{if(e.button!==0||scroller.scrollWidth<=scroller.clientWidth+1||e.target.closest('button,a,input,select,[contenteditable="true"]'))return;pan={x:e.clientX,y:e.clientY,left:scroller.scrollLeft,top:scroller.scrollTop};scroller.setPointerCapture(e.pointerId);scroller.classList.add('is-panning');e.preventDefault();});
    scroller.addEventListener('pointermove',e=>{if(pan){scroller.scrollLeft=pan.left+pan.x-e.clientX;scroller.scrollTop=pan.top+pan.y-e.clientY;}});const stopPan=()=>{pan=null;scroller.classList.remove('is-panning');};scroller.addEventListener('pointerup',stopPan);scroller.addEventListener('lostpointercapture',stopPan);
    window.addEventListener('beforeunload',e=>{if(window.zhixuClosingIntent)return;if(!save()){e.preventDefault();e.returnValue='';return;}sendDetached('native-close');});
  }else window.addEventListener('beforeunload',e=>{
    for(const entry of floatingWindows.values())try{if(!entry.win.closed&&entry.win.zhixuFlushDetached?.()===false){e.preventDefault();e.returnValue='';return;}}catch{}
    for(const id of [...floatingWindows.keys()])releaseFloating(id,false);
  });
  window.zhixuPrepareDesktopClose=()=>{if(!save())return false;for(const entry of floatingWindows.values())try{if(!entry.win.closed&&entry.win.zhixuFlushDetached?.()===false)return false;}catch{return false;}return true;};
  const attachmentDb=new Promise(resolve=>{
    try{const request=indexedDB.open('workglass-editor-attachments-v1',1);request.onupgradeneeded=()=>request.result.createObjectStore('files',{keyPath:'id'});request.onsuccess=()=>resolve(request.result);request.onerror=()=>resolve(null);request.onblocked=()=>resolve(null);}catch{resolve(null);}
  });
  function fileKind(file){if(file.kind==='note'&&typeof file.html==='string')return 'note';const ext=file.name.split('.').pop().toLowerCase(),type=file.type||'';if(['doc','docx'].includes(ext)||type==='application/msword'||type.includes('wordprocessingml'))return 'word';if(ext==='pdf'||type==='application/pdf')return 'pdf';if(['ppt','pptx','pps','ppsx'].includes(ext)||type.includes('presentationml')||type==='application/vnd.ms-powerpoint')return 'ppt';return 'file';}
  function fileSize(bytes){if(bytes<1024)return bytes+' B';if(bytes<1048576)return (bytes/1024).toFixed(1)+' KB';return (bytes/1048576).toFixed(1)+' MB';}
  function isNoteView(id=activeView){return id!==null&&noteRecords.some(note=>note.id===id);}
  function isPinned(file){
    return !!file&&!file.removedAt&&!file.shelfOnly&&(file.kind!=='note'||file.inCapsule);
  }
  function canTab(id){return !shelfMode||isPinned(attachments.find(file=>file.id===id))}
  function addTab(id,index=openedFileIds.length){
    if(canTab(id)&&!openedFileIds.includes(id)&&!floatingWindows.has(id))openedFileIds.splice(Math.max(0,index),0,id);
  }
  function rememberTabs(){if(detachedId)return;try{localStorage.setItem(tabsKey,JSON.stringify({version:2,ids:openedFileIds,active:activeView}));}catch{}}
  function renderWorkspaceTabs(){
    const active=attachments.find(f=>f.id===activeView);
    // An ordinary shelf file can occupy the current tab without being pinned.
    if(shelfMode)openedFileIds=openedFileIds.filter(id=>canTab(id)||(id===activeView&&active?.shelfOnly));
    const strip=$('workspace-tabs');
    strip.dataset.activeId=activeView||'';
    strip.dataset.activeName=active?.name||'';
    strip.dataset.libraryId=active?.libraryId||'';
    linkedTitle.hidden=!active?.libraryId||active.kind!=='note';
    if(!linkedTitle.hidden)linkedTitle.textContent=active.name;
    document.body.classList.toggle('no-capsule-tabs',!!shelfMode&&!openedFileIds.length);
    const tabs=openedFileIds.map(id=>attachments.find(file=>file.id===id)).filter(Boolean);
    $('workspace-tabs').innerHTML=tabs.length?tabs.map(tab=>`<div class="workspace-tab ${activeView===tab.id?'selected':''}" role="presentation"><button type="button" class="tab-switch" role="tab" id="workspace-tab-${escape(tab.id)}" data-view-id="${escape(tab.id)}" aria-selected="${activeView===tab.id}" aria-controls="${isNoteView(tab.id)?'editor':'file-view'}" tabindex="${(activeView===tab.id||(!openedFileIds.includes(activeView)&&tab===tabs[0]))?'0':'-1'}" title="${escape(tab.name)}">${fileGraphic(tab.kind)}<span class="tab-name">${escape(tab.name)}</span></button><button type="button" class="tab-close" data-close-tab="${escape(tab.id)}" aria-label="关闭标签页：${escape(tab.name)}" title="关闭标签页">${icon('close')}</button></div>`).join(''):'<span class="empty-tabs-hint">从书架或工作台打开文档</span>';
    if(shelfMode){
      const view=$('file-view');
      if(activeView&&openedFileIds.includes(activeView))view.setAttribute('aria-labelledby','workspace-tab-'+activeView);
      else view.removeAttribute('aria-labelledby');
    }
    $('document-mode').hidden=!isNoteView();$('document-mode').disabled=!isNoteView()||floatingWindows.has(activeView);$('document-mode').title=isNoteView()?(isEditing?'保存文稿并进入只读状态':'进入编辑状态'):'打开一份 Note 后可以编辑';applyFloatingLayout();
  }
  function selectWorkspaceTab(id,{persist=true,fromShelf=false}={}){
    if(id!==null&&!attachments.some(file=>file.id===id))return false;
    if(isNoteView()&&!save()){notify('当前文稿尚未保存成功，请保留这个页签');return false;}
    if(activeView!==id)filePages.get(activeView)?.pdfPause?.();
    viewScroll.set(activeView,window.scrollY);
    // Change the visible tabs only after a successful save. Membership, photos
    // and floating windows are independent of this navigation.
    if(shelfMode&&fromShelf)openedFileIds=[id];
    activeView=id;closeMenu();closeUpload();hideFileTooltip();
    const main=isNoteView();document.body.classList.toggle('file-tab-active',!main);editor.hidden=!main;$('file-view').hidden=main;
    if(main){if(activeNoteId!==id)loadNote(noteRecords.find(note=>note.id===id));else applyMode();}
    else if(id===null){for(const page of filePages.values())page.hidden=true;let empty=$('file-view').querySelector('.workspace-empty');if(!empty){empty=document.createElement('div');empty.className='workspace-empty';empty.innerHTML=icon('document')+'<span>选择书架中的文档，<br>或打开工作台查看文件。</span>';$('file-view').append(empty);}empty.hidden=false;$('file-view').removeAttribute('aria-labelledby');}
    else{const file=attachments.find(item=>item.id===id);const empty=$('file-view').querySelector('.workspace-empty');if(empty)empty.hidden=true;showFilePage(file);$('file-view').setAttribute('aria-labelledby','workspace-tab-'+id);}
    if(!main)applyMode();renderWorkspaceTabs();renderAttachments();window.scrollTo(0,viewScroll.get(id)||0);if(persist)rememberTabs();
    if(persist)tabsRestored=true;
    if(!detachedId&&persist){
      document.dispatchEvent(new Event('shelf-active'));
    }
    $('workspace-tabs').querySelector('[aria-selected="true"]')?.scrollIntoView({block:'nearest',inline:'nearest'});
    return true;
  }
  function openFileTab(id,{fromShelf=false}={}){
    const floating=floatingWindows.get(id);
    if(floating&&!floating.win.closed){
      if(window.zhixuDesktop)window.webkit.messageHandlers.zhixuWindow.postMessage({action:'focusFile',id});
      floating.win.focus();return;
    }
    if(floating)finishFloatingClose(id);
    if(!fromShelf)addTab(id);
    if(selectWorkspaceTab(id,{fromShelf}))$('workspace-tabs').querySelector('[aria-selected="true"]')?.focus({preventScroll:true});
  }
  function disposeFilePage(id){const page=filePages.get(id);page?.pdfDispose?.();page?.pdfObserver?.disconnect();page?.pdfTask?.destroy().catch(()=>{});page?.remove();filePages.delete(id);if(fileUrls.has(id)){URL.revokeObjectURL(fileUrls.get(id));fileUrls.delete(id);}viewScroll.delete(id);}
  function closeFileTab(id,{keepFloating=false}={}){
    if(!openedFileIds.includes(id))return keepFloating&&activeView===id&&selectWorkspaceTab(openedFileIds.at(-1)??null);
    if(!keepFloating&&floatingWindows.has(id)&&!releaseFloating(id,true))return false;
    const note=noteRecords.find(item=>item.id===id);
    if(note&&!note.shelfOnly){if(id===activeNoteId&&!save()){notify('保存未成功，已保留文稿页签');return false;}const wasArchived=note.inCapsule;note.inCapsule=true;if(!persistNotes()){note.inCapsule=wasArchived;notify('暂时无法保存，已保留文稿页签');return false;}}
    const order=[...openedFileIds],index=order.indexOf(id),remaining=openedFileIds.filter(value=>value!==id);
    if(activeView===id){const next=keepFloating?(order[index+1]??order[index-1]??null):(remaining[Math.max(0,index-1)]??remaining[0]??null);if(!selectWorkspaceTab(next))return false;}
    openedFileIds=remaining;renderWorkspaceTabs();renderAttachments();rememberTabs();tabsRestored=true;if(note)setCapsuleOpen(true);
    disposeFilePage(id);$('workspace-tabs').querySelector('[aria-selected="true"]')?.focus({preventScroll:true});return true;
  }
  function restoreWorkspaceTabs(){
    if(tabsRestored)return;
    tabsRestored=true;
    if(detachedId){bootDetachedFile();return}
    try{
      const saved=JSON.parse(localStorage.getItem(tabsKey)||'null');
      if(!Array.isArray(saved?.ids))return;
      const ids=saved.version===2?saved.ids:['editor',...saved.ids];
      const current=attachments.find(f=>f.id===saved.active);
      const available=new Set(attachments.map(f=>f.id));
      openedFileIds=[...new Set(ids.filter(id=>available.has(id)&&(canTab(id)||(current?.shelfOnly&&id===current.id))))];
      // Older versions stored the active shelf document separately with no tab.
      if(shelfMode&&current?.shelfOnly&&!openedFileIds.length)openedFileIds=[current.id];
      const selected=current?.id??openedFileIds[0]??null;
      if(!documentDirty)selectWorkspaceTab(selected,{persist:false});
      else renderWorkspaceTabs();
    }catch{}
  }
  function createNote(){
    if(!save()){notify('请先保存当前文稿，再新建 Note');return;}
    const timestamp=Date.now(),id=globalThis.crypto?.randomUUID?.()||`note-${timestamp}-${Math.random().toString(36).slice(2)}`,note=normalizeNote({id,name:'未命名 Note',html:'<h1>未命名 Note</h1><p><br></p>',created:timestamp,updated:timestamp,mode:'readonly',inCapsule:!!shelfMode});noteRecords.push(note);attachments.push(note);
    if(!persistNotes()){noteRecords=noteRecords.filter(item=>item.id!==id);attachments=attachments.filter(item=>item.id!==id);notify('无法保存新 Note，请保留当前页面');return;}
    addTab(id);selectWorkspaceTab(id);$('document-mode').focus({preventScroll:true});notify('已新建 Note，点击「编辑」开始记录');
  }
  function fileURL(file){if(!fileUrls.has(file.id)){const blob=file.kind==='pdf'?new Blob([file.blob],{type:'application/pdf'}):file.blob;fileUrls.set(file.id,URL.createObjectURL(blob));}return fileUrls.get(file.id);}
  function downloadFile(file){const link=document.createElement('a');link.href=fileURL(file);link.download=file.name;document.body.append(link);link.click();link.remove();}
  function unavailablePreview(file,message){return `<div class="preview-unavailable">${fileGraphic(file.kind)}<h3>当前文件暂不能直接预览</h3><p>${escape(message)}</p><button type="button" class="file-download" data-download-original>下载原文件</button></div>`;}
  async function showFilePage(file){
    for(const [id,page]of filePages)page.hidden=id!==file.id;
    if(filePages.has(file.id)){filePages.get(file.id).pdfRefresh?.();return;}
    const page=document.createElement('section');page.className='file-page';page.dataset.filePage=file.id;page.innerHTML=`<header class="file-view-head">${fileGraphic(file.kind)}<div class="file-view-title"><h2>${escape(file.name)}</h2><p>${{word:'Word 文档',pdf:'PDF 文档',ppt:'PPT 演示文稿',file:'文件'}[file.kind]} · ${fileSize(file.size)}</p></div><button type="button" class="file-download" data-download-original>下载原文件</button></header><div class="file-preview-body" aria-busy="true"><div class="preview-loading"><span class="loading-ring"></span><span>正在打开文件…</span></div></div>`;
    page.addEventListener('click',e=>{if(e.target.closest('[data-download-original]'))downloadFile(file);});filePages.set(file.id,page);$('file-view').append(page);const body=page.querySelector('.file-preview-body');
    try{
      const ext=file.name.split('.').pop().toLowerCase();
      if(file.kind==='pdf')await renderPdfFile(file,body,page);
      else if(ext==='docx'){const zip=await officeArchive(file);body.innerHTML=`<article class="word-preview">${wordPreview(zip)}</article><p class="office-preview-note">Word 内容预览</p>`;}
      else if(ext==='pptx'){const zip=await officeArchive(file);body.innerHTML=`<div class="slide-stack">${powerpointPreview(zip)}</div><p class="office-preview-note">PPT 内容预览</p>`;}
      else if(/^image\/(png|jpeg|gif|webp|bmp)$/.test(file.type)||['png','jpg','jpeg','gif','webp','bmp'].includes(ext)){const image=document.createElement('img');image.className='image-preview';image.alt=file.name;image.src=fileURL(file);body.replaceChildren(image);}
      else if((file.type.startsWith('text/')||['txt','md','json','csv','log'].includes(ext))&&file.size<2*1024*1024){const pre=document.createElement('pre');pre.className='text-preview';pre.textContent=await file.blob.text();body.replaceChildren(pre);}
      else body.innerHTML=unavailablePreview(file,['doc','ppt','pps'].includes(ext)?'旧版 Office 格式暂不支持页内预览。可下载原文件打开，或转换为 .docx / .pptx 后加入。':'可以下载原文件，使用电脑上的应用打开。');
    }catch(error){body.innerHTML=unavailablePreview(file,error.message||'文件暂时无法解析，可以下载原文件打开。');}
    body.setAttribute('aria-busy','false');
  }
  // The desktop editor uses a synthetic base URL. Serve predefined CMaps
  // from the bundle, without fetching paths supplied by a PDF. Worker
  // transfers can detach byte buffers, so each request gets a fresh array.
  class LocalPdfData {
    async fetch({kind,filename}){
      if(kind!=='cMapUrl'||!Object.hasOwn(worktabletPdfMaps,filename))throw new Error('PDF resource unavailable');
      return Uint8Array.from(atob(worktabletPdfMaps[filename]),c=>c.charCodeAt(0));
    }
  }
  async function renderPdfFile(file,body,page){
    const library=await window.loadLocalPdf();if(!page.isConnected)return;
    const task=library.getDocument({
      data:new Uint8Array(await file.blob.arrayBuffer()),isEvalSupported:false,useSystemFonts:true,verbosity:0,
      BinaryDataFactory:LocalPdfData,useWorkerFetch:false,cMapPacked:true
    });page.pdfTask=task;
    const pdf=await task.promise;if(!page.isConnected)return;
    const firstPage=await pdf.getPage(1),firstSize=firstPage.getViewport({scale:1}),stack=document.createElement('div');stack.className='pdf-stack';body.replaceChildren(stack);
    const sheets=[],states=new Map();let disposed=false,qualityTimer=null;
    const active=()=>!disposed&&page.isConnected&&activeView===file.id&&!$('file-view').hidden;
    for(let i=1;i<=pdf.numPages;i++){const figure=document.createElement('figure');figure.className='pdf-page';figure.innerHTML=`<div class="pdf-sheet" style="aspect-ratio:${firstSize.width}/${firstSize.height}" data-pdf-page="${i}"><canvas role="img" aria-label="PDF 第 ${i} 页"></canvas><span class="pdf-page-text"></span></div><figcaption class="slide-caption">${i} / ${pdf.numPages}</figcaption>`;stack.append(figure);const sheet=figure.querySelector('.pdf-sheet');sheets.push(sheet);states.set(sheet,{generation:0,task:null,requestedWidth:0,pagePromise:null,textReady:false});}
    const render=async(sheet,highQuality=false)=>{
      if(!active())return;const state=states.get(sheet),number=Number(sheet.dataset.pdfPage);state.pagePromise??=number===1?Promise.resolve(firstPage):pdf.getPage(number);const pdfPage=await state.pagePromise;if(!active())return;
      const base=pdfPage.getViewport({scale:1});sheet.style.aspectRatio=`${base.width}/${base.height}`;
      const cssWidth=highQuality?sheet.getBoundingClientRect().width:sheet.clientWidth,dpr=Math.min(window.devicePixelRatio||1,2),rawWidth=Math.max(1,cssWidth)*dpr,rawHeight=rawWidth*base.height/base.width;
      const limit=Math.min(1,8192/rawWidth,8192/rawHeight,Math.sqrt(16*1024*1024/(rawWidth*rawHeight))),width=Math.max(1,Math.floor(rawWidth*limit)),current=sheet.querySelector('canvas');if(!current)return;
      if(state.task&&Math.abs(state.requestedWidth-width)<Math.max(2,width*.06))return;if(!state.task&&sheet.dataset.renderState==='ready'&&Math.abs(current.width-width)<Math.max(2,width*.06))return;
      state.task?.cancel();const generation=++state.generation;state.requestedWidth=width;const viewport=pdfPage.getViewport({scale:width/base.width}),canvas=document.createElement('canvas');canvas.setAttribute('role','img');canvas.setAttribute('aria-label',`PDF 第 ${number} 页`);canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);sheet.dataset.rendering='true';
      const rendering=pdfPage.render({canvas,canvasContext:canvas.getContext('2d',{alpha:false}),viewport,background:'rgb(255,255,255)'});state.task=rendering;
      try{await rendering.promise;if(!active()||generation!==state.generation){canvas.width=canvas.height=0;return;}const previous=sheet.querySelector('canvas');previous.replaceWith(canvas);previous.width=previous.height=0;sheet.dataset.renderState='ready';sheet.dataset.pixelWidth=String(canvas.width);if(!state.textReady){state.textReady=true;pdfPage.getTextContent().then(text=>{if(!disposed)sheet.querySelector('.pdf-page-text').textContent=text.items.map(item=>item.str||'').join(' ');}).catch(()=>{});}}
      catch(error){canvas.width=canvas.height=0;if(error?.name!=='RenderingCancelledException'&&generation===state.generation&&active()&&sheet.dataset.renderState!=='ready'){sheet.innerHTML='<div class="pdf-page-error">本页暂时无法显示，可下载原文件查看。</div>';sheet.dataset.renderState='error';}}
      finally{if(generation===state.generation){state.task=null;delete sheet.dataset.rendering;}}
    };
    const reduce=sheet=>{const state=states.get(sheet),canvas=sheet.querySelector('canvas');if(!canvas||sheet.dataset.renderState!=='ready'||state.task)return;const width=Math.ceil(sheet.clientWidth*Math.min(window.devicePixelRatio||1,2));if(canvas.width<width*1.5)return;const reduced=document.createElement('canvas');reduced.width=width;reduced.height=Math.ceil(width*canvas.height/canvas.width);reduced.setAttribute('role','img');reduced.setAttribute('aria-label',canvas.getAttribute('aria-label'));reduced.getContext('2d',{alpha:false}).drawImage(canvas,0,0,reduced.width,reduced.height);canvas.replaceWith(reduced);canvas.width=canvas.height=0;sheet.dataset.pixelWidth=String(reduced.width);};
    const refresh=()=>{if(!active()||window.zhixuPdfZooming)return;const box=detachedId?$('workspace-content').getBoundingClientRect():{top:0,bottom:innerHeight};for(const sheet of sheets){const rect=sheet.getBoundingClientRect();if(rect.bottom>box.top-100&&rect.top<box.bottom+100)render(sheet,true).catch(()=>{});else reduce(sheet);}};
    const refreshSoon=()=>{if(!active())return;clearTimeout(qualityTimer);qualityTimer=setTimeout(refresh,250);};page.pdfRefresh=refresh;
    page.pdfPause=()=>{clearTimeout(qualityTimer);for(const [sheet,state]of states){state.generation++;state.task?.cancel();state.task=null;delete sheet.dataset.rendering;}};
    const scroller=detachedId?$('workspace-content'):window;let observer=null,resizeObserver=null;
    page.pdfDispose=()=>{disposed=true;page.pdfPause();observer?.disconnect();resizeObserver?.disconnect();scroller.removeEventListener('scroll',refreshSoon);for(const sheet of sheets){const canvas=sheet.querySelector('canvas');if(canvas)canvas.width=canvas.height=0;}};
    await render(sheets[0]);if(disposed||!page.isConnected)return;
    if('IntersectionObserver'in window){observer=new IntersectionObserver(entries=>{for(const entry of entries)if(entry.isIntersecting){observer.unobserve(entry.target);render(entry.target).then(refreshSoon).catch(()=>{});}},{root:detachedId?$('workspace-content'):null,rootMargin:'400px'});page.pdfObserver=observer;sheets.slice(1).forEach(sheet=>observer.observe(sheet));}
    resizeObserver=new ResizeObserver(refreshSoon);resizeObserver.observe(stack);scroller.addEventListener('scroll',refreshSoon,{passive:true});refreshSoon();
  }
  async function officeArchive(file){
    if(file.size>80*1024*1024)throw new Error('文件较大，建议下载后使用电脑上的应用打开。');
    if(!globalThis.fflate)throw new Error('本地预览组件没有加载，请刷新后再试。');
    let total=0;return fflate.unzipSync(new Uint8Array(await file.blob.arrayBuffer()),{filter:item=>{if(!/\.(xml|rels|png|jpe?g|gif|webp|bmp)$/i.test(item.name))return false;total+=item.originalSize;if(item.originalSize>30*1024*1024||total>160*1024*1024)throw new Error('文件中的内容较大，建议下载原文件打开。');return true;}});
  }
  const xmlNames=(root,name)=>Array.from(root?.getElementsByTagName('*')||[]).filter(node=>node.localName===name),xmlFirst=(root,name)=>xmlNames(root,name)[0],xmlChildren=(root,name)=>Array.from(root?.children||[]).filter(node=>!name||node.localName===name);
  function xmlAttr(node,name,fallback=''){if(!node)return fallback;return Array.from(node.attributes||[]).find(attr=>attr.localName===name)?.value??fallback;}
  function xmlPart(zip,path,required=false){const data=zip[path];if(!data){if(required)throw new Error('文件中缺少可预览的文档内容。');return null;}const xml=new DOMParser().parseFromString(fflate.strFromU8(data),'application/xml');if(xml.getElementsByTagName('parsererror').length){if(required)throw new Error('文档内容格式无法解析。');return null;}return xml;}
  function resolvePart(part,target){if(/^[a-z]+:/i.test(target)||target.startsWith('//'))return null;let segments=target.startsWith('/')?[]:part.split('/').slice(0,-1);for(const segment of decodeURI(target).split('/')){if(segment==='..')segments.pop();else if(segment&&segment!=='.')segments.push(segment);}return segments.join('/');}
  function packageRels(zip,part){const parts=part.split('/'),name=parts.pop(),xml=xmlPart(zip,[...parts,'_rels',name+'.rels'].join('/'));return Object.fromEntries(xmlNames(xml,'Relationship').map(node=>[xmlAttr(node,'Id'),{path:xmlAttr(node,'TargetMode')==='External'?null:resolvePart(part,xmlAttr(node,'Target')),type:xmlAttr(node,'Type')} ]));}
  function imageData(zip,path){if(!path||!zip[path])return null;const ext=path.split('.').pop().toLowerCase(),mime={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',bmp:'image/bmp'}[ext];if(!mime)return null;const data=zip[path];let binary='';for(let i=0;i<data.length;i+=24576)binary+=String.fromCharCode(...data.subarray(i,i+24576));return 'data:'+mime+';base64,'+btoa(binary);}
  function hexColor(value,fallback=''){return /^[\da-f]{6}$/i.test(value||'')?'#'+value:fallback;}
  function wordPreview(zip){
    const xml=xmlPart(zip,'word/document.xml',true),body=xmlFirst(xml,'body'),rels=packageRels(zip,'word/document.xml');
    const render=node=>{
      if(node.nodeType!==1)return '';
      const name=node.localName;
      if(name==='t')return escape(node.textContent);if(name==='tab')return '&emsp;';if(name==='br'||name==='cr')return '<br>';
      if(name==='drawing'||name==='pict'){return xmlNames(node,'blip').map(blip=>{const image=imageData(zip,rels[xmlAttr(blip,'embed')]?.path);return image?`<img src="${image}" alt="文档内图片">`:'';}).join('');}
      if(name==='r'){
        const properties=xmlChildren(node,'rPr')[0],content=xmlChildren(node).filter(child=>child.localName!=='rPr').map(render).join('');let style='';
        if(properties){if(xmlFirst(properties,'b')&&xmlAttr(xmlFirst(properties,'b'),'val')!=='0')style+='font-weight:700;';if(xmlFirst(properties,'i')&&xmlAttr(xmlFirst(properties,'i'),'val')!=='0')style+='font-style:italic;';if(xmlFirst(properties,'u')&&xmlAttr(xmlFirst(properties,'u'),'val')!=='none')style+='text-decoration:underline;';const color=hexColor(xmlAttr(xmlFirst(properties,'color'),'val'));if(color)style+='color:'+color+';';const size=Number(xmlAttr(xmlFirst(properties,'sz'),'val'));if(size>0&&size<200)style+='font-size:'+(size/2)+'pt;';}
        return style?`<span style="${style}">${content}</span>`:content;
      }
      if(name==='p'){
        const props=xmlChildren(node,'pPr')[0],styleName=xmlAttr(xmlFirst(props,'pStyle'),'val'),heading=/^(?:heading|标题)\s*([1-3])$/i.exec(styleName),tag=heading?'h'+heading[1]:'p';let style='';const align=xmlAttr(xmlFirst(props,'jc'),'val');if(['center','right','left','both'].includes(align))style='text-align:'+(align==='both'?'justify':align)+';';const content=xmlChildren(node).filter(child=>child.localName!=='pPr').map(render).join('');return `<${tag} ${xmlFirst(props,'numPr')?'class="word-list"':''} style="${style}">${content||'<br>'}</${tag}>`;
      }
      if(name==='tbl')return '<table><tbody>'+xmlChildren(node,'tr').map(render).join('')+'</tbody></table>';
      if(name==='tr')return '<tr>'+xmlChildren(node,'tc').map(render).join('')+'</tr>';
      if(name==='tc')return '<td>'+xmlChildren(node).filter(child=>child.localName!=='tcPr').map(render).join('')+'</td>';
      if(['pPr','rPr','sectPr','tblPr','tblGrid'].includes(name))return '';
      return xmlChildren(node).map(render).join('');
    };
    const html=xmlChildren(body).map(render).join('');if(!html.trim())throw new Error('这份文档中没有可预览的正文。');return html;
  }
  function powerpointPreview(zip){
    const presentation=xmlPart(zip,'ppt/presentation.xml'),presentationRels=packageRels(zip,'ppt/presentation.xml');
    let paths=xmlNames(presentation,'sldId').map(node=>presentationRels[node.getAttribute('r:id')||xmlAttr(node,'id')]?.path).filter(Boolean);
    if(!paths.length)paths=Object.keys(zip).filter(path=>/^ppt\/slides\/slide\d+\.xml$/.test(path)).sort((a,b)=>Number(a.match(/slide(\d+)/)[1])-Number(b.match(/slide(\d+)/)[1]));
    if(!paths.length)throw new Error('这份演示文稿中没有可预览的幻灯片。');
    const slideSize=xmlFirst(presentation,'sldSz'),width=Number(xmlAttr(slideSize,'cx'))||12192000,height=Number(xmlAttr(slideSize,'cy'))||6858000,canvasWidth=960,canvasHeight=canvasWidth*height/width,ratio=canvasWidth/(width/12700);
    const themeColors={dk1:'#202124',lt1:'#ffffff',tx1:'#202124',bg1:'#ffffff',accent1:'#4472c4',accent2:'#ed7d31',accent3:'#a5a5a5',accent4:'#ffc000',accent5:'#5b9bd5',accent6:'#70ad47'};
    const colorOf=(node,fallback)=>{const rgb=xmlFirst(node,'srgbClr'),scheme=xmlFirst(node,'schemeClr');return rgb?hexColor(xmlAttr(rgb,'val'),fallback):scheme?(themeColors[xmlAttr(scheme,'val')]||fallback):fallback;};
    return paths.map((path,index)=>{
      const slide=xmlPart(zip,path,true),rels=packageRels(zip,path),tree=xmlFirst(slide,'spTree'),layoutPath=Object.values(rels).find(rel=>rel.type.endsWith('/slideLayout'))?.path,layout=layoutPath?xmlPart(zip,layoutPath):null;let fallbackY=35;
      const layoutShapes=xmlNames(layout,'sp');
      const position=node=>{let transform=xmlFirst(node,'xfrm');if(!transform){const placeholder=xmlFirst(node,'ph');if(placeholder){const match=layoutShapes.find(shape=>{const ph=xmlFirst(shape,'ph');return ph&&xmlAttr(ph,'idx')===xmlAttr(placeholder,'idx')&&(!xmlAttr(placeholder,'type')||xmlAttr(ph,'type')===xmlAttr(placeholder,'type'));});transform=xmlFirst(match,'xfrm');}}if(!transform){const text=xmlNames(node,'t').map(n=>n.textContent).join('');const y=fallbackY,h=Math.max(65,Math.ceil(text.length/65)*32);fallbackY+=h+18;return {x:48,y,w:864,h};}const off=xmlFirst(transform,'off'),ext=xmlFirst(transform,'ext');return {x:(Number(xmlAttr(off,'x'))||0)/width*canvasWidth,y:(Number(xmlAttr(off,'y'))||0)/width*canvasWidth,w:(Number(xmlAttr(ext,'cx'))||width*.85)/width*canvasWidth,h:(Number(xmlAttr(ext,'cy'))||height*.2)/width*canvasWidth};};
      const renderShape=node=>{
        const box=position(node),{x,y,w,h}=box;if(node.localName==='pic'){const blip=xmlFirst(node,'blip'),image=imageData(zip,rels[xmlAttr(blip,'embed')]?.path);return image?`<image x="${x}" y="${y}" width="${w}" height="${h}" href="${image}" preserveAspectRatio="xMidYMid meet"/>`:'';}
        if(!['sp','graphicFrame'].includes(node.localName))return '';
        const shapeProps=xmlChildren(node,'spPr')[0],solid=xmlChildren(shapeProps,'solidFill')[0],fill=solid?colorOf(solid,'transparent'):'transparent',line=xmlChildren(shapeProps,'ln')[0],stroke=line?colorOf(line,'transparent'):'transparent',geometry=xmlAttr(xmlFirst(shapeProps,'prstGeom'),'prst');
        let shape=geometry==='ellipse'?`<ellipse cx="${x+w/2}" cy="${y+h/2}" rx="${w/2}" ry="${h/2}" fill="${fill}" stroke="${stroke}"/>`:`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${geometry==='roundRect'?8:0}" fill="${fill}" stroke="${stroke}"/>`;
        const paragraphs=xmlNames(xmlFirst(node,'txBody')||node,'p');if(!paragraphs.length)return shape;
        const text=paragraphs.map(paragraph=>{const props=xmlChildren(paragraph,'pPr')[0],align={ctr:'center',r:'right',just:'justify'}[xmlAttr(props,'algn')]||'left';let parts=xmlChildren(paragraph).filter(n=>['r','fld','br'].includes(n.localName));if(!parts.length&&xmlFirst(paragraph,'t'))parts=[paragraph];const runs=parts.map(run=>{if(run.localName==='br')return '<br>';const properties=xmlFirst(run,'rPr')||xmlFirst(props,'defRPr'),size=(Number(xmlAttr(properties,'sz'))||Number(xmlAttr(xmlFirst(paragraph,'endParaRPr'),'sz'))||2200)/100*ratio,color=colorOf(properties,'#28362e');let style=`font-size:${Math.min(size,180)}px;color:${color};`;if(xmlAttr(properties,'b')==='1')style+='font-weight:700;';if(xmlAttr(properties,'i')==='1')style+='font-style:italic;';return `<span style="${style}">${xmlNames(run,'t').map(t=>escape(t.textContent)).join('')}</span>`;}).join('');return `<p style="text-align:${align}">${runs||'<br>'}</p>`;}).join('');
        return shape+`<foreignObject x="${x+6}" y="${y+4}" width="${Math.max(1,w-12)}" height="${Math.max(1,h-8)}"><div xmlns="http://www.w3.org/1999/xhtml" class="ppt-text" style="height:100%;font-size:${22*ratio}px">${text}</div></foreignObject>`;
      };
      const background=colorOf(xmlFirst(slide,'bg')||xmlFirst(layout,'bg'),'#ffffff');
      return `<section class="slide-card" aria-label="第 ${index+1} 页幻灯片"><svg class="ppt-slide-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${canvasWidth} ${canvasHeight}" role="img" aria-label="第 ${index+1} 页幻灯片内容"><rect width="100%" height="100%" fill="${background}"/>${xmlChildren(tree).map(renderShape).join('')}</svg><div class="slide-caption">${index+1} / ${paths.length}</div></section>`;
    }).join('');
  }
  $('workspace-tabs').onclick=e=>{const close=e.target.closest('[data-close-tab]');if(close){closeFileTab(close.dataset.closeTab);return;}const tab=e.target.closest('[data-view-id]');if(tab)selectWorkspaceTab(tab.dataset.viewId);};
  $('workspace-tabs').onkeydown=e=>{const tabs=[...openedFileIds],index=tabs.indexOf(activeView);let next;if(e.key==='ArrowRight')next=tabs[(index+1)%tabs.length];if(e.key==='ArrowLeft')next=tabs[(index-1+tabs.length)%tabs.length];if(e.key==='Home')next=tabs[0];if(e.key==='End')next=tabs.at(-1);if(next){e.preventDefault();selectWorkspaceTab(next);$('workspace-tabs').querySelector('[aria-selected="true"]')?.focus({preventScroll:true});}if(e.key==='Delete'&&activeView!==null){e.preventDefault();closeFileTab(activeView);}};
  $('capsule-files').onclick=e=>{const button=e.target.closest('[data-file-id]');if(button)openFileTab(button.dataset.fileId);};
  const storeAttachmentRecord=file=>storeAttachmentRecords([file]);
  async function storeAttachmentRecords(files){
    if(!files.length)return true;
    try{const db=await attachmentDb;if(!db)return false;return await new Promise(resolve=>{const tx=db.transaction('files','readwrite');const store=tx.objectStore('files');for(const file of files)store.put(file);tx.oncomplete=()=>resolve(true);tx.onerror=()=>resolve(false);tx.onabort=()=>resolve(false);});}catch{return false;}
  }
  let removingFile=false;
  async function removeCapsuleFile(id){
    const file=attachments.find(item=>item.id===id);if(!file||removingFile)return;
    removingFile=true;
    try{
      if(!save()){notify('保存未成功，已保留文件');return;}
      const floating=floatingWindows.get(id);try{if(floating&&!floating.win.closed&&floating.win.zhixuFlushDetached?.()===false){notify('悬浮窗口尚未保存，已保留文件');return;}}catch{notify('无法保存悬浮窗口，已保留文件');return;}
      const index=openedFileIds.indexOf(id),wasActive=activeView===id,oldRemovedAt=file.removedAt;
      // Keep a recoverable local record; removing never touches the computer's original file.
      file.removedAt=Date.now();
      const stored=file.kind==='note'?persistNotes():await storeAttachmentRecord(file);
      if(!stored){if(oldRemovedAt===undefined)delete file.removedAt;else file.removedAt=oldRemovedAt;notify('移除未保存成功，已保留文件');return;}
      releaseFloating(id,false);
      if(activeView===id){const currentIndex=openedFileIds.indexOf(id);selectWorkspaceTab(openedFileIds[currentIndex+1]??openedFileIds[currentIndex-1]??null);}
      openedFileIds=openedFileIds.filter(value=>value!==id);attachments=attachments.filter(item=>item.id!==id);
      if(activeNoteId===id){activeNoteId=null;documentDirty=false;editor.innerHTML='';range=null;}
      disposeFilePage(id);
      renderWorkspaceTabs();renderAttachments();rememberTabs();
      notify('已移除「'+file.name+'」');clearTimeout(toastTimer);
      const undo=document.createElement('button');undo.type='button';undo.className='toast-undo';undo.textContent='撤销';undo.setAttribute('aria-label','撤销移除');$('toast').append(undo);
      undo.onclick=async()=>{
        if(removingFile)return;removingFile=true;undo.disabled=true;
        try{
          if(attachments.some(f=>f.id===file.id)){notify('已重新加入工作台');return;}
          if(!save()){notify('当前文稿尚未保存，请稍后撤销');return;}
          delete file.removedAt;
          if(!(file.kind==='note'?persistNotes():await storeAttachmentRecord(file))){file.removedAt=Date.now();notify('撤销未保存成功');return;}
          attachments.push(file);attachments.sort((a,b)=>(a.created||0)-(b.created||0));
          if(index>=0&&!openedFileIds.includes(id))openedFileIds.splice(Math.min(index,openedFileIds.length),0,id);
          if(wasActive)selectWorkspaceTab(id);else{renderWorkspaceTabs();renderAttachments();rememberTabs();}
          setCapsuleOpen(true);notify('已恢复「'+file.name+'」');
        }finally{removingFile=false;}
      };
      toastTimer=setTimeout(()=>$('toast').classList.remove('show'),8000);
    }finally{removingFile=false;document.dispatchEvent(new Event('capsule-changed'));}
  }
  function showCapsuleFileMenu(button,point){
    closeMenu();closeUpload();hideFileTooltip();menu(button,[{text:'移除该文件',icon:'trash',action:()=>removeCapsuleFile(button.dataset.fileId)}]);
    const pop=$('popover');pop.querySelector('button')?.classList.add('menu-remove');
    if(point){pop.style.left=Math.max(7,Math.min(point.x,innerWidth-pop.offsetWidth-7))+'px';pop.style.top=Math.max(7,Math.min(point.y,innerHeight-pop.offsetHeight-7))+'px';}
    else pop.querySelector('button')?.focus();
    pop.onkeydown=e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();closeMenu();button.focus();}};
  }
  $('capsule-files').addEventListener('contextmenu',e=>{const button=e.target.closest('[data-file-id]');if(!button)return;e.preventDefault();showCapsuleFileMenu(button,{x:e.clientX,y:e.clientY});});
  $('capsule-files').addEventListener('keydown',e=>{if(e.key==='ContextMenu'||(e.shiftKey&&e.key==='F10')){const button=e.target.closest('[data-file-id]');if(button){e.preventDefault();showCapsuleFileMenu(button);}}});
  function positionUpload(){if(uploadPanel.hidden)return;const box=document.body.classList.contains('with-shelf')?{right:innerWidth-22,bottom:55}:capsule.getBoundingClientRect();uploadPanel.style.left=Math.max(12,Math.min(box.right-uploadPanel.offsetWidth,innerWidth-uploadPanel.offsetWidth-12))+'px';uploadPanel.style.top=(box.bottom+10)+'px';}
  function setCapsuleOpen(open){capsuleOpen=open;capsule.classList.toggle('expanded',open);$('file-toggle').setAttribute('aria-expanded',String(open));$('file-toggle').title=open?'收起工作台文件列表':'展开工作台文件列表';$('capsule-content').inert=!open;$('capsule-content').setAttribute('aria-hidden',String(!open));if(!open){closeUpload();hideFileTooltip();}}
  // The desktop shelf talks to the existing capsule, including its undo,
  // floating windows and tab state. Never pass library credentials here.
  const capsuleItems=(all=false)=>attachments.filter(file=>isPinned(file)||(all&&file.shelfOnly&&!file.removedAt));
  const linkedHTML=text=>'<div>'+ (escape(text).replace(/\n/g,'<br>')||'<br>')+'</div>';
  function markLibraryEdit(note,before,text){
    if(!note.libraryId||note.html===before.html||typeof text!=='string')return;
    note.libraryDraft=note.html===linkedHTML(note.libraryBase)?note.libraryBase:text;
  }
  function signalLibrary(note){
    if(!detachedId&&note.libraryId&&typeof note.libraryDraft==='string')
      window.webkit?.messageHandlers?.zhixuWindow?.postMessage({action:'libraryEdit',id:note.libraryId});
  }
  function commitLinkedNote(file,patch){
    const before={...file};
    Object.assign(file,patch);
    if(!persistNotes()){
      for(const key of Object.keys(patch))delete file[key];
      Object.assign(file,before);
      throw Error('工作台未能保存 Note，请检查本机存储空间');
    }
  }
  // Only the membership flags are reversible. Never roll back edits to a document.
  async function changeMembership(changes){
    const notes=changes.filter(({file})=>file.kind==='note');
    const previous=notes.map(({file})=>({file,flags:membership(file)}));
    for(const {file,flags} of notes)Object.assign(file,flags);
    const rollback=()=>{for(const {file,flags} of previous)Object.assign(file,flags)};
    if(notes.length&&!persistNotes()){rollback();throw Error('未能保存 Note，已停止操作')}
    const media=changes.filter(({file})=>file.kind!=='note');
    if(!await storeAttachmentRecords(media.map(({file,flags})=>({...file,...flags})))){
      rollback();
      if(notes.length)persistNotes();
      throw Error('未能保存工作台文件，请检查本机存储空间');
    }
    for(const {file,flags} of media)Object.assign(file,flags);
  }
  const membership=({shelfOnly,inCapsule,removedAt})=>({shelfOnly,inCapsule,removedAt});
  const clearedBatches=new Map();
  async function clearCapsule(token,undo){
    if(removingFile||attachmentBusy||incoming)throw Error('正在处理文件，请稍后重试');
    if(!window.zhixuPrepareDesktopClose())throw Error('请先保存文稿和悬浮窗口');
    removingFile=true;
    try{
      if(undo){
        const batch=clearedBatches.get(token);
        if(!batch)return 0;
        const restore=batch.entries.filter(({file})=>file.libraryId?attachments.includes(file)&&file.shelfOnly:!attachments.some(f=>f.id===file.id));
        await changeMembership(restore);
        for(const {file,index} of restore)if(!file.libraryId)attachments.splice(index,0,file);
        batch.tabs.forEach((id,i)=>addTab(id,i));
        if(!activeView&&batch.active)selectWorkspaceTab(batch.active);
        clearedBatches.delete(token);
        renderWorkspaceTabs();rememberTabs();renderAttachments();
        return restore.length;
      }
      const items=capsuleItems();
      if(!items.length)return 0;
      const batch={active:activeView,tabs:[...openedFileIds],entries:items.map(file=>({file,index:attachments.indexOf(file),flags:membership(file)}))};
      await changeMembership(items.map(file=>({file,flags:file.libraryId?{shelfOnly:true,inCapsule:false}:{removedAt:Date.now()}})));
      const clearedIds=new Set(items.map(file=>file.id));
      openedFileIds=openedFileIds.filter(id=>!clearedIds.has(id));
      clearedBatches.set(token,batch);
      setTimeout(()=>clearedBatches.delete(token),30000);
      for(const file of items){
        releaseFloating(file.id,false);
        if(!file.libraryId){
          if(activeView===file.id)selectWorkspaceTab(null);
          if(activeNoteId===file.id){activeNoteId=null;documentDirty=false;editor.innerHTML='';range=null}
          disposeFilePage(file.id);
        }
      }
      attachments=attachments.filter(file=>!file.removedAt);
      renderWorkspaceTabs();rememberTabs();renderAttachments();
      return items.length;
    }finally{removingFile=false}
  }
  let finishLoading;
  const capsuleLoaded=new Promise(resolve=>{finishLoading=resolve});
  let incoming=null;
  if(!detachedId&&window.zhixuDesktop)window.workspaceCapsule=async request=>{
    await capsuleLoaded;
    const {action,id,name,body}=request;
    if(action==='agentState'){
      const tabs=attachments.filter(f=>openedFileIds.includes(f.id)||f.id===activeView||floatingWindows.has(f.id))
        .map(f=>({id:f.id,name:f.name,kind:f.kind,libraryId:f.libraryId||null,floating:floatingWindows.has(f.id)}));
      const sheets=Array.from(filePages.get(activeView)?.querySelectorAll('[data-pdf-page]')||[]);
      const first=sheets.find(el=>{const r=el.getBoundingClientRect();return r.bottom>80&&r.top<innerHeight});
      return {tabs,activeId:activeView||null,page:first?Number(first.dataset.pdfPage):null,pages:sheets.length,editing:isEditing};
    }
    if(action==='agentPage'){
      const active=attachments.find(f=>f.id===activeView);
      if(!active||active.kind!=='pdf'||(id&&active.id!==id&&active.libraryId!==id))throw Error('请先打开目标 PDF');
      if(!Number.isSafeInteger(request.page)||request.page<1)throw Error('页码无效');
      for(let attempt=0;attempt<120;attempt++){
        if(activeView!==active.id)throw Error('当前文稿已改变');
        const sheets=filePages.get(activeView)?.querySelectorAll('[data-pdf-page]');
        if(sheets?.length){
          const sheet=sheets[request.page-1];
          if(!sheet)throw Error('页码越界，共 '+sheets.length+' 页');
          sheet.scrollIntoView({block:'start',behavior:'instant'});
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          const rect=sheet.getBoundingClientRect();
          if(activeView!==active.id||rect.top>=innerHeight||rect.bottom<=0)throw Error('未能跳转到指定页');
          return {id:active.id,page:request.page,pages:sheets.length};
        }
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      throw Error('PDF 仍在加载，请稍后再试');
    }
    if(action==='flush')return window.zhixuPrepareDesktopClose();
    if(action==='libraryDeleted'){
      const ids=new Set(request.ids);
      const files=attachments.filter(f=>f.libraryId&&ids.has(f.libraryId));
      if(!files.length)return false;
      if(!window.zhixuPrepareDesktopClose())throw Error('请先保存文稿和悬浮窗口');
      // Invalidate only the cached copies of the confirmed cloud deletion.
      // Mark them removed before closing tabs so a restart cannot reopen them.
      const removed=new Set(files.map(f=>f.id));
      await changeMembership(files.map(file=>({file,flags:{removedAt:Date.now()}})));
      openedFileIds=openedFileIds.filter(tab=>!removed.has(tab));
      if(removed.has(activeView))selectWorkspaceTab(openedFileIds.at(-1)??null);
      for(const file of files){
        releaseFloating(file.id,false);
        disposeFilePage(file.id);
      }
      attachments=attachments.filter(f=>!removed.has(f.id));
      if(removed.has(activeNoteId)){activeNoteId=null;documentDirty=false;editor.innerHTML='';range=null}
      renderWorkspaceTabs();rememberTabs();renderAttachments();
      return true;
    }
    if(action==='clear'||action==='undoClear')return clearCapsule(request.token,action==='undoClear');
    if(action==='active'){
      const active=attachments.find(f=>f.id===activeView);
      return {libraryId:active?.libraryId||null,restored:!!localStorage.getItem(tabsKey)};
    }
    if(action==='add'){openUpload();return true}
    if(action==='list')return capsuleItems(request.includeShelf).map(f=>({id:f.id,name:f.name,kind:f.kind,libraryId:f.libraryId||null,shelfOnly:!!f.shelfOnly}));
    if(action==='pin'||action==='unpin'){
      const item=attachments.find(f=>f.id===id);
      const pin=action==='pin';
      if(!item||(!pin&&!item.libraryId)||pin===capsuleItems().includes(item))return false;
      const patch={shelfOnly:!pin,inCapsule:pin};
      if(item.kind==='note')commitLinkedNote(item,patch);
      else{
        if(!await storeAttachmentRecord({...item,...patch}))throw Error('收藏失败，请检查本机存储空间');
        Object.assign(item,patch);
      }
      if(pin)addTab(id);
      else openedFileIds=openedFileIds.filter(tab=>tab!==id);
      renderWorkspaceTabs();rememberTabs();renderAttachments();
      return true;
    }
    if(action==='open'||action==='remove'){
      if(!capsuleItems(action==='open').some(f=>f.id===id))throw Error('该文件已移出工作台');
      if(action==='open'){
        openFileTab(id,{fromShelf:request.fromShelf===true});
        if(request.edit&&activeView===id&&isNoteView()&&!isEditing)$('document-mode').click();
        if(activeView!==id&&!floatingWindows.has(id))throw Error('当前文稿尚未保存');
      }else{
        await removeCapsuleFile(id);
        if(attachments.some(f=>f.id===id))throw Error('无法移除，请先保存工作台修改');
      }
      return true;
    }
    const file=attachments.find(f=>f.libraryId===id);
    if(action==='sync'){
      if(!file)return {missing:true};
      if(file.kind==='note'){
        if(documentDirty&&activeNoteId===file.id&&!save())throw Error('请先保存工作台修改');
        if(typeof file.libraryDraft==='string'){
          if(body===file.libraryDraft)commitLinkedNote(file,{libraryBase:body,libraryDraft:undefined});
          else if(body===file.libraryBase)return {draft:file.libraryDraft};
          else throw Error('「'+file.name+'」两边都已修改，已保留两个版本，请核对');
        }
        if(file.libraryBase!==body||file.name!==name){
          const floating=floatingWindows.get(file.id);
          if(floating&&!floating.win.closed&&floating.win.zhixuFlushDetached?.()===false)throw Error('请先保存浮窗中的修改');
          if(typeof file.libraryDraft==='string')throw Error('浮窗中有新修改，请核对后重试');
          const patch={name,updated:Date.now()};
          if(file.libraryBase!==body){
            if(file.html!==linkedHTML(file.libraryBase)&&/<(img|table|input)\b/i.test(file.html))
              throw Error('工作台含图片、表格或待办，请先备份「'+name+'」再替换正文');
            const html=linkedHTML(body);
            Object.assign(patch,{html,publishedHtml:html,libraryBase:body,blob:new Blob([html],{type:'text/html'}),size:new Blob([html]).size});
          }
          commitLinkedNote(file,patch);
          if(activeNoteId===file.id)loadNote(file);
          floating?.win.zhixuRefreshLinked?.(file);
        }else return {};
      }else if(file.name!==name){
        const updated={...file,name};
        if(!await storeAttachmentRecord(updated))throw Error('工作台文件名保存失败');
        Object.assign(file,updated);
        const heading=filePages.get(file.id)?.querySelector('.file-view-title h2');
        if(heading)heading.textContent=name;
      }else return {};
      renderAttachments();renderWorkspaceTabs();
      return {};
    }
    if(action==='ack'){
      if(file?.kind==='note')commitLinkedNote(file,{libraryBase:body,libraryDraft:file.libraryDraft===body?undefined:file.libraryDraft});
      return true;
    }
    if(action==='abort'){incoming=null;return true}
    if(file)return false;
    const record={id:'library-'+id,libraryId:id,name,created:Date.now(),shelfOnly:!!request.shelfOnly};
    if(action==='note'){
      const index=noteRecords.findIndex(n=>n.id===record.id);
      const previous=noteRecords[index];
      const html=previous?.libraryBase===body&&!previous.libraryDraft?previous.html:linkedHTML(body);
      const note=normalizeNote({...record,kind:'note',html,libraryBase:body,inCapsule:true});
      if(index<0)noteRecords.push(note);else noteRecords[index]=note;
      if(!persistNotes()){
        if(index<0)noteRecords.pop();else noteRecords[index]=previous;
        throw Error('工作台 Note 保存失败，请检查本机存储空间');
      }
      attachments.push(note);
    }else if(action==='begin'){
      const source=request.local?{id,name,created:Date.now()}:record;
      incoming={...source,transferId:id,type:request.type,size:request.size,parts:[],length:0};
      return true;
    }else if(action==='chunk'&&incoming?.transferId===id){
      const bytes=Uint8Array.from(atob(request.data),c=>c.charCodeAt(0));
      incoming.parts.push(new Blob([bytes]));incoming.length+=bytes.length;
      return true;
    }else if(action==='finish'&&incoming?.transferId===id){
      const {parts,length,transferId,...item}=incoming;
      incoming=null;
      if(length!==item.size)throw Error('文件接收不完整，请重试');
      item.blob=new Blob(parts,{type:item.type});
      item.kind=fileKind(item);
      if(!await storeAttachmentRecord(item))throw Error('工作台文件保存失败，请检查本机存储空间');
      attachments.push(item);
    }else throw Error('文件传输已中断，请重试');
    const added=attachments.at(-1);
    if(isPinned(added)){addTab(added.id);renderWorkspaceTabs();rememberTabs()}
    renderAttachments();setCapsuleOpen(true);
    return true;
  };
  if(detachedId)window.zhixuRefreshLinked=file=>{
    const note=noteRecords.find(n=>n.id===detachedId);
    if(note&&file.id===detachedId){Object.assign(note,file);loadNote(note);updateDetachedHeader()}
  };
  function renderAttachments(){hideFileTooltip();const labels={word:'Word',pdf:'PDF',ppt:'PPT',file:'文件',note:'Note'},visible=capsuleItems();$('capsule-files').innerHTML=visible.map(file=>`<span class="attached-file-item" role="listitem" aria-label="${labels[file.kind]}：${escape(file.name)}"><button type="button" class="attached-file ${activeView===file.id?'active':''}" data-file-id="${escape(file.id)}" data-file-kind="${file.kind}" data-file-name="${escape(file.name)}" aria-label="打开${labels[file.kind]}：${escape(file.name)}">${fileGraphic(file.kind)}</button></span>`).join('');capsule.style.setProperty('--capsule-content-width',(43+visible.length*38)+'px');requestAnimationFrame(()=>{$('capsule-files').scrollLeft=$('capsule-files').scrollWidth;positionUpload();});}
  let fileTooltipTimer,hoveredFile=null;
  function hideFileTooltip(){clearTimeout(fileTooltipTimer);if(hoveredFile)hoveredFile.removeAttribute('aria-describedby');hoveredFile=null;$('file-name-tooltip').hidden=true;}
  function queueFileTooltip(button){hideFileTooltip();hoveredFile=button;fileTooltipTimer=setTimeout(()=>{if(hoveredFile!==button||!button.isConnected||!capsuleOpen)return;const tooltip=$('file-name-tooltip');tooltip.textContent=button.dataset.fileName;tooltip.hidden=false;button.setAttribute('aria-describedby','file-name-tooltip');const box=button.getBoundingClientRect(),tip=tooltip.getBoundingClientRect();tooltip.style.left=Math.max(12,Math.min(box.left+box.width/2-tip.width/2,innerWidth-tip.width-12))+'px';tooltip.style.top=Math.max(8,Math.min(box.bottom+9,innerHeight-tip.height-10))+'px';},650);}
  $('capsule-files').addEventListener('mouseover',e=>{const button=e.target.closest('[data-file-id]');if(button&&!button.contains(e.relatedTarget))queueFileTooltip(button);});
  $('capsule-files').addEventListener('mouseout',e=>{const button=e.target.closest('[data-file-id]');if(button&&!button.contains(e.relatedTarget))hideFileTooltip();});
  $('capsule-files').addEventListener('focusin',e=>{const button=e.target.closest('[data-file-id]');if(button)queueFileTooltip(button);});$('capsule-files').addEventListener('focusout',hideFileTooltip);$('capsule-files').addEventListener('scroll',hideFileTooltip,{passive:true});document.addEventListener('pointerdown',hideFileTooltip);window.addEventListener('scroll',hideFileTooltip,{passive:true});window.addEventListener('resize',hideFileTooltip);
  function closeUpload(){uploadPanel.hidden=true;$('capsule-add').setAttribute('aria-expanded','false');$('file-drop-zone').classList.remove('drag-over');}
  function openUpload(){if(!capsuleOpen)setCapsuleOpen(true);uploadPanel.hidden=false;$('capsule-add').setAttribute('aria-expanded','true');positionUpload();$('choose-files').focus({preventScroll:true});}
  async function addAttachments(fileList){
    const files=Array.from(fileList||[]);if(!files.length||attachmentBusy)return;
    attachmentBusy=true;$('capsule-add').disabled=true;$('choose-files').disabled=true;
    const start=Date.now(),added=files.map((file,index)=>({id:globalThis.crypto?.randomUUID?.()||`file-${start}-${index}-${Math.random().toString(36).slice(2)}`,name:file.name,size:file.size,type:file.type,kind:fileKind(file),created:start+index,blob:file}));
    let stored=false;try{const db=await attachmentDb;if(db)stored=await new Promise(resolve=>{const tx=db.transaction('files','readwrite');for(const file of added)tx.objectStore('files').add(file);tx.oncomplete=()=>resolve(true);tx.onerror=()=>resolve(false);tx.onabort=()=>resolve(false);});}catch{}
    attachments.push(...added);if(shelfMode){for(const file of added)addTab(file.id);renderWorkspaceTabs();rememberTabs()}renderAttachments();setCapsuleOpen(true);closeUpload();attachmentBusy=false;$('capsule-add').disabled=false;$('choose-files').disabled=false;$('capsule-add').focus({preventScroll:true});
    if(stored)notify(`已加入 ${added.length} 个文件`);else{$('file-storage-hint').textContent='本次临时保留';notify('文件已加入，但浏览器无法保存文件，关闭页面后将丢失');}
  }
  $('file-toggle').onclick=()=>setCapsuleOpen(!capsuleOpen);$('capsule-add').onclick=()=>uploadPanel.hidden?openUpload():closeUpload();$('close-file-upload').onclick=()=>{closeUpload();$('capsule-add').focus();};$('choose-files').onclick=()=>attachmentInput.click();attachmentInput.onchange=()=>{addAttachments(attachmentInput.files);attachmentInput.value='';};
  let backupBusy=false;
  window.zhixuDownloadWorkspaceBackup=async()=>{
    if(detachedId||backupBusy)return;backupBusy=true;
    try{
      if(!window.zhixuPrepareDesktopClose())throw new Error('请先保存当前文稿');
      const files=attachments.filter(file=>file.kind!=='note');if(files.reduce((total,file)=>total+file.size,0)>120*1024*1024)throw new Error('文件总量超过 120 MB，请分批迁移文件');
      const media=[];for(const file of files){const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=()=>reject(new Error('无法读取文件：'+file.name));reader.readAsDataURL(file.blob);});media.push({id:file.id,name:file.name,type:file.type,created:file.created,data});}
      const backup={format:'zhixu-workspace',version:1,exportedAt:Date.now(),notes:noteRecords.filter(note=>!note.removedAt).map(({blob,...note})=>note),files:media,tabs:{ids:openedFileIds,active:activeView}};
      const url=URL.createObjectURL(new Blob([JSON.stringify(backup)],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download='worktablet-'+new Date().toISOString().slice(0,10)+'.zhixu';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);closeUpload();
    }catch(error){notify(error.message||'备份导出失败');}finally{backupBusy=false;}
  };
  window.zhixuImportWorkspace=async input=>{
    if(detachedId||backupBusy)throw new Error('请稍后再导入');backupBusy=true;
    try{
      if(!window.zhixuPrepareDesktopClose())throw new Error('请先保存当前文稿');
      const data=typeof input==='string'?JSON.parse(input):input;
      if(!data||data.format!=='zhixu-workspace'||data.version!==1||!Array.isArray(data.notes)||!Array.isArray(data.files)||data.notes.length+data.files.length>1000)throw new Error('这不是有效的工作台备份');
      if(data.notes.some(note=>!note||typeof note.id!=='string'||typeof note.html!=='string'||note.html.length>5*1024*1024)||data.files.some(file=>!file||typeof file.id!=='string'||typeof file.name!=='string'||typeof file.data!=='string'||file.data.length>160*1024*1024))throw new Error('备份内容不完整或文件过大');
      const map=new Map(),unique=()=>globalThis.crypto?.randomUUID?.()||`import-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const notes=data.notes.map(note=>{const id=unique();map.set(note.id,id);return normalizeNote({...note,id,shelfOnly:false,libraryId:undefined,libraryBase:undefined,libraryDraft:undefined,mode:'readonly',inCapsule:true,removedAt:undefined});});
      let total=0;const files=data.files.map(file=>{const raw=atob(file.data);total+=raw.length;if(total>120*1024*1024)throw new Error('备份文件总量超过 120 MB');const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0)),id=unique();map.set(file.id,id);const result={id,name:file.name.slice(0,500),type:typeof file.type==='string'?file.type:'application/octet-stream',size:bytes.length,created:Number(file.created)||Date.now(),blob:new Blob([bytes],{type:file.type||'application/octet-stream'})};result.kind=fileKind(result);return result;});
      const db=await attachmentDb;if(files.length&&!db)throw new Error('浏览器文件存储不可用，暂时不能导入文件');
      if(files.length)await new Promise((resolve,reject)=>{const tx=db.transaction('files','readwrite');files.forEach(file=>tx.objectStore('files').add(file));tx.oncomplete=resolve;tx.onerror=()=>reject(new Error('文件保存失败，未导入备份'));tx.onabort=tx.onerror;});
      noteRecords.push(...notes);
      if(!persistNotes()){noteRecords=noteRecords.filter(note=>!notes.includes(note));if(files.length){const tx=db.transaction('files','readwrite');files.forEach(file=>tx.objectStore('files').delete(file.id));}throw new Error('笔记保存失败，未导入备份');}
      attachments.push(...notes,...files);
      const ids=Array.isArray(data.tabs?.ids)?data.tabs.ids.map(id=>map.get(id)).filter(Boolean):[];openedFileIds.push(...ids);
      renderAttachments();renderWorkspaceTabs();rememberTabs();setCapsuleOpen(true);closeUpload();notify(`已导入 ${notes.length} 份 Note、${files.length} 个文件`);return {notes:notes.length,files:files.length};
    }finally{backupBusy=false;}
  };
  $('export-workspace-backup').onclick=()=>window.zhixuDownloadWorkspaceBackup();$('import-workspace-backup').onclick=()=>$('backup-input').click();
  $('backup-input').onchange=async()=>{const file=$('backup-input').files[0];$('backup-input').value='';if(!file)return;try{if(file.size>180*1024*1024)throw new Error('备份文件过大');await window.zhixuImportWorkspace(await file.text());}catch(error){notify(error.message||'备份导入失败');}};

  $('new-note-icon').innerHTML=fileGraphic('note');$('new-note-option').onclick=createNote;
  for(const target of [capsule,$('file-drop-zone')]){
    target.addEventListener('dragenter',e=>{if(!Array.from(e.dataTransfer?.types||[]).includes('Files'))return;e.preventDefault();e.stopPropagation();target.classList.add('drag-over');if(target===capsule)setCapsuleOpen(true);});
    target.addEventListener('dragover',e=>{if(!Array.from(e.dataTransfer?.types||[]).includes('Files'))return;e.preventDefault();e.stopPropagation();e.dataTransfer.dropEffect='copy';target.classList.add('drag-over');});
    target.addEventListener('dragleave',e=>{if(!target.contains(e.relatedTarget))target.classList.remove('drag-over');});
    target.addEventListener('drop',e=>{e.preventDefault();e.stopPropagation();target.classList.remove('drag-over');addAttachments(e.dataTransfer.files);});
  }
  // Dropping a desktop file outside the import area must not navigate away.
  window.addEventListener('dragover',e=>{if(Array.from(e.dataTransfer?.types||[]).includes('Files'))e.preventDefault();});window.addEventListener('drop',e=>{if(Array.from(e.dataTransfer?.types||[]).includes('Files'))e.preventDefault();});
  document.addEventListener('click',e=>{if(!uploadPanel.hidden&&!uploadPanel.contains(e.target)&&!capsule.contains(e.target))closeUpload();});document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!uploadPanel.hidden){closeUpload();$('capsule-add').focus();}});window.addEventListener('resize',positionUpload);capsule.addEventListener('transitionend',positionUpload);
  function loaded(){restoreWorkspaceTabs();finishLoading()}
  attachmentDb.then(db=>{if(!db){loaded();return;}try{const tx=db.transaction('files','readonly'),request=tx.objectStore('files').getAll();request.onsuccess=()=>{const existing=request.result.filter(file=>file&&!file.removedAt&&typeof file.id==='string'&&typeof file.name==='string'&&file.blob instanceof Blob).map(file=>({...file,kind:fileKind(file)})).sort((a,b)=>a.created-b.created);const ids=new Set(attachments.map(file=>file.id));attachments=[...existing.filter(file=>!ids.has(file.id)),...attachments];renderAttachments();if(attachments.some(file=>file.kind!=='note'||file.inCapsule))setCapsuleOpen(true);loaded();};request.onerror=loaded;}catch{loaded();}});
  linkedTitle.ondblclick=()=>document.dispatchEvent(new Event('shelf-rename'));
  const initialNote=noteRecords.find(note=>note.id===activeNoteId&&!note.removedAt);if(initialNote)loadNote(initialNote);else selectWorkspaceTab(null,{persist:false});renderAttachments();renderWorkspaceTabs();if(locked)status('自动保存不可用，请保留当前页面',true);
})();
