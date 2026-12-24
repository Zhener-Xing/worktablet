"use strict";
const merged=!!window.shelfRoot;
const ui=window.shelfRoot||document;
const shell=merged?ui.querySelector(".shell"):document.body;
const $=s=>ui.querySelector(s);
const icons = {
  cabinet:"M3 3h18v17H3z M3 11.5h18 M6 6v5 M9 6v5 M13 6l2 5 M6 15v5 M10 15v5 M16 15v5 M5 20v2 M19 20v2",
  glasses:"M2 13.5a4.25 4.25 0 1 0 8.5 0 4.25 4.25 0 0 0-8.5 0 M13.5 13.5a4.25 4.25 0 1 0 8.5 0 4.25 4.25 0 0 0-8.5 0 M10.5 13q1.5-1.3 3 0 M2.2 12.1l1.7-5.4q.4-1.3 2-1.3 M21.8 12.1l-1.7-5.4q-.4-1.3-2-1.3",
  close:"M6 6l12 12M6 18 18 6",
  book:"M6 3h13v18H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M4 19a2 2 0 0 1 2-2h13 M9 3v8l2-2 2 2V3",
  books:"M3 4h4v16H3z M10 4v16 M14 5l4-1 4 15-4 1z",
  shelf:"M3 20h18 M5 16V5h4v11z M12 16V4 M15 6l4 10",
  plus:"M5 12h14M12 5v14", search:"M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
  note:"M5 3h10l4 4v14H5z M14 3v5h5 M9 12h6 M9 16h4",
  file:"M5 3h10l4 4v14H5z M14 3v5h5",
  folder:"M2 6a1 1 0 0 1 1-1h6l2 2h10a1 1 0 0 1 1 1v11H2z",
  edit:"M11 4H4v16h16v-7M9 15l1-4L19 2l3 3-9 9z",
  arrow:"M9 6l6 6-6 6", more:"M5 12h.1M12 12h.1M19 12h.1",
  upload:"M12 16V3M7 8l5-5 5 5M4 15v5h16v-5",
  download:"M12 3v12M7 10l5 5 5-5M4 16v4h16v-4",
  sticky:"M4 4h16v10l-6 6H4zM14 20v-6h6",
  remove:"M5 12h14", move:"M3 12h18M15 6l6 6-6 6",
  trash:"M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7"
};
icons.newFolder=icons.folder+" M9 13h6M12 10v6";
function el(tag,cls="",text=""){
  const e=document.createElement(tag); e.className=cls; e.textContent=text; return e;
}
function icon(name){
  const ns="http://www.w3.org/2000/svg", svg=document.createElementNS(ns,"svg");
  const path=document.createElementNS(ns,"path");
  for(const [k,v] of Object.entries({viewBox:"0 0 24 24",fill:"none",stroke:"currentColor","stroke-width":name==="more"?3.5:1.65,"stroke-linecap":"round","stroke-linejoin":"round","aria-hidden":"true"})) svg.setAttribute(k,v);
  path.setAttribute("d",icons[name]); svg.append(path); return svg;
}
ui.querySelectorAll("[data-icon]").forEach(e=>e.append(icon(e.dataset.icon)));
function button(label,fn,img,cls=""){
  const b=el("button",cls,label);
  if(img)b.prepend(icon(img));
  b.onclick=e=>{e.stopPropagation();hideMenu();fn(e)};
  return b;
}
function tip(b,title){b.title=title;b.setAttribute("aria-label",title);return b}
const nodes=new Map(), dirty=new Set(), chosen=new Set(), expanded=new Set();
const cabinets=new Map();
let cabinetFilter="all";
const cabinetName=id=>cabinets.get(id)?.name||"全部图书";
const creationCabinet=()=>inLibrary&&cabinets.has(cabinetFilter)?cabinetFilter:null;
const covers=["#599080","#ae8466","#7888a4","#c2a261","#9281a0","#729392"];
const colors=["#fff6bf","#ffe4c4","#e8f5d8","#e4eefc","#f8e2ee"];
const bridge=window.webkit?.messageHandlers?.library;
const stickyWindows=window.webkit?.messageHandlers?.desktopStickies;
let selected=null,ready=false,batch=false,chunkSize,topZ=1,uploadParent,stickyVisible=true;
let toastTimer,saveTimer,working=0,saveError="",transfer="",serial=Promise.resolve();
const children=parent=>Array.from(nodes.values()).filter(n=>n.parent===parent && n.kind!=="sticky")
  .sort((a,b)=>(a.sortOrder??2147483647)-(b.sortOrder??2147483647));
function pathOf(n){
  const result=[];
  while(n){ result.unshift(n); n=nodes.get(n.parent); }
  return result;
}
function toast(text,duration=3300){
  clearTimeout(toastTimer);$("#toast").textContent=text;$("#toast").hidden=false;
  toastTimer=setTimeout(()=>$("#toast").hidden=true,duration);
}
function status(){
  for(const b of ui.querySelectorAll("#new,#root,#folder,#sticky,#toggle-sticky,#select,#add-books,#upload,#more"))b.disabled=!ready;
  const s=$("#status");
  s.textContent=transfer || (saveError?"重试保存":!ready?"重新连接":dirty.size?"待保存":working?"同步中…":capsuleError?"同步异常":"已同步");
  s.classList.toggle("error",!!saveError||!!capsuleError||!ready);
}
async function api(action,args={}){
  const data={action,...args};
  const result=bridge?await bridge.postMessage(data):await fetch("/api/library",{
    method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+sessionStorage.getItem("dailyToken")},body:JSON.stringify(data)
  }).then(r=>r.json());
  if(result.error)throw Error(result.error);
  return result;
}
// Queue mutations, including immediate navigation after editing. A newer edit survives an earlier response.
function run(fn){
  working++;status();
  const task=serial.then(fn).catch(e=>{toast(e.message||String(e),6500);return false}).finally(()=>{working--;status()});
  serial=task;
  return task;
}
function changed(n){
  dirty.add(n.id);status();clearTimeout(saveTimer);saveTimer=setTimeout(()=>run(save),420);
}
async function save(){
  clearTimeout(saveTimer);
  for(const id of Array.from(dirty)){
    const n=nodes.get(id);
    const snapshot=JSON.stringify([n.body,n.pos]);
    try{
      const saved=await api("save",{id,revision:n.revision,body:n.body||"",pos:n.pos});
      n.revision=saved.revision;n.updated=saved.updated;
      if(snapshot===JSON.stringify([n.body,n.pos])){dirty.delete(id);if(n.kind==="note")queueLinkedSync(id)}
      saveError="";
    }catch(e){saveError=e.message||String(e);throw e}
  }
  return !dirty.size;
}
window.flushLibrary=async()=>{
  if(transfer)return false;
  if(merged&&!await workspace("flush"))return false;
  if(!await run(save))return false;
  await serial;
  return !dirty.size && !working;
};
function dialog(title,description="",value=null,options=null,ok="确定"){
  const d=$("dialog"),input=$("dialog input"),select=$("dialog select");
  $("dialog h2").textContent=title;$("dialog p").textContent=description;
  input.hidden=value===null;input.disabled=input.hidden;input.value=value??"";
  select.hidden=!options;select.replaceChildren(...(options||[]));
  $("dialog .primary").textContent=ok;
  $("dialog button[type=button]").onclick=()=>d.close("cancel");
  d.returnValue="";d.showModal();
  if(!input.hidden){input.focus();input.select()}
  return new Promise(resolve=>d.onclose=()=>resolve(d.returnValue!=="ok"?null:options?select.value:value!==null?input.value.trim():true));
}
function hideMenu(){$("#menu").hidden=true;closeCapsule()}
if(merged){
  // Native box selection runs before WebKit hit testing. A modal in the
  // closed shelf shadow root must explicitly claim its clicks and keys.
  let lastControls;
  const updateControls=()=>{
    const controlsOpen=$("dialog").open||!$("#menu").hidden;
    if(controlsOpen===lastControls)return;
    lastControls=controlsOpen;
    document.body.classList.toggle("shelf-controls-open",controlsOpen);
    window.webkit?.messageHandlers?.dailyNavigation?.postMessage({controlsOpen});
  };
  const watchControls=new MutationObserver(updateControls);
  watchControls.observe($("dialog"),{attributeFilter:["open"]});
  watchControls.observe($("#menu"),{attributeFilter:["hidden"]});
  updateControls();
}
function menu(x,y,entries){
  const m=$("#menu");
  m.replaceChildren(...entries.map(([label,image,fn,cls])=>button(label,fn,image,cls)));
  m.hidden=false;m.style.left=Math.max(6,Math.min(x,innerWidth-m.offsetWidth-8))+"px";
  m.style.top=Math.max(6,Math.min(y,innerHeight-m.offsetHeight-8))+"px";
}
ui.addEventListener("pointerdown",e=>{if(!e.target.closest("#menu,#glasses-group"))hideMenu()});
document.addEventListener("keydown",e=>{
  if(e.key==="Escape")hideMenu();
  if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==="s"){e.preventDefault();run(save)}
});
function newMenu(e,parent){
  const r=e.currentTarget.getBoundingClientRect();
  const book=inLibrary&&parent===null;
  const entries=[
    [book?"新建书本":"新建 Note",book?"book":"note",()=>create("note",parent)],["新建文件夹","newFolder",()=>create("folder",parent)],["导入文件","upload",()=>pick(parent)]
  ];
  if(parent===null&&shell.classList.contains("catalog"))
    entries.unshift(["新建书柜","cabinet",()=>editCabinet()]);
  menu(r.left,r.bottom+5,entries);
}
function actions(e,n){
  e.preventDefault();
  const entries=[
    ["新建下级 Note","note",()=>create("note",n.id)],["新建下级文件夹","newFolder",()=>create("folder",n.id)],
    ["导入到此处","upload",()=>pick(n.id)],["重命名","edit",()=>rename(n)],["移动到…","move",()=>move(n)]
  ];
  if(capsuleBridge)entries.splice(3,0,["加入工作台","glasses",()=>addToWorkspace(n)]);
  if(!n.parent){
    if(inLibrary&&cabinets.size)entries.push(["放入书柜…","cabinet",()=>pickCabinet([n.id])]);
    if(inLibrary&&n.cabinet)entries.push(["移出书柜","remove",()=>run(()=>assignBooks([n.id],null))]);
    entries.push([n.shelf?"移出书架":"放入书架","shelf",()=>shelf([n.id],!n.shelf)]);
  }
  if(n.kind==="file")entries.push(["下载原件","download",()=>download(n)]);
  entries.push(["删除","trash",()=>remove(n),"danger"]);
  menu(e.clientX,e.clientY,entries);
}
// Both pages use the same documents and pending saves. A book stays in the
// library when removed from the shelf, but must disappear from the shelf editor.
let inLibrary=false, shelfSelection=null, shelfSearch="", shelfScroll=0;
const onShelf=n=>!!pathOf(n)[0]?.shelf;
const firstBook=()=>children(null).find(n=>n.shelf)?.id||null;
function choose(id,focus=false,open=true){
  selected=id;
  if(!inLibrary&&id&&!onShelf(nodes.get(id)))selected=firstBook();
  if(!inLibrary)shelfSelection=selected;
  for(const n of pathOf(nodes.get(selected)))expanded.add(n.id);
  drawTrees();detail();
  if(focus)$("#editor")?.focus();
  const item=nodes.get(selected);
  if(merged&&open&&!inLibrary&&item&&item.kind!=="folder")openShelfItem(item,focus);
}
window.setDailyPage=(page,pickBooks=false)=>{
  const library=page==="library";
  if(library===inLibrary&&!pickBooks)return;
  if(!inLibrary){
    shelfSearch=$("#search").value;
    shelfScroll=$("#detail").scrollTop;
  }
  hideMenu();
  if($("dialog").open)$("dialog").close("cancel");
  inLibrary=library;
  if(merged){
    document.body.classList.toggle("shelf-library",library);
    shell.classList.toggle("library",library);
  }
  document.title=library?"worktablet · 图书馆":"worktablet · 书架";
  $("#shelf-title").hidden=library;
  $("#library-title").hidden=!library;
  $("#new").replaceChildren(icon(library?"book":"edit"),library?"新建书本":"新建 Note");
  $("#add-books").hidden=library;
  $("#web-switch").textContent=library?"返回书架":"图书馆";
  const hint=library?"搜索书名或内容":"搜索书架";
  $("#search").placeholder=hint;$("#search").setAttribute("aria-label",hint);
  $("#search").value=library?"":shelfSearch;
  chosen.clear();batch=library&&pickBooks;
  if(pickBooks)cabinetFilter="all";
  choose(library?null:((!shelfSelection||onShelf(nodes.get(shelfSelection)))?shelfSelection:firstBook()),false,false);
  if(!library)$("#detail").scrollTop=shelfScroll;
  if(merged&&!library)window.refreshCapsule();
};
function navigate(page,pickBooks=false){
  const native=window.webkit?.messageHandlers?.dailyNavigation;
  if(native)native.postMessage(pickBooks?"pick":page);
  else window.setDailyPage(page,pickBooks);
}
function coverColor(n){
  let hash=0;
  for(const c of n.id)hash=(hash*31+c.charCodeAt(0))>>>0;
  return covers[hash%covers.length];
}
function bookCover(n){
  const cover=el("i","cover");
  cover.style.backgroundColor=coverColor(n);
  return cover;
}
function entry(n,depth){
  const row=el("div","row"+(selected===n.id?" active":""));
  row.dataset.id=n.id;row.tabIndex=0;row.title=n.name;
  row.style.paddingLeft=2+Math.min(depth*15,65)+"px";
  const kids=children(n.id),open=expanded.has(n.id);
  const toggle=()=>{
    if(open)expanded.delete(n.id);else expanded.add(n.id);
    drawTrees();
  };
  if(kids.length&&!$("#search").value.trim())row.append(tip(button("",toggle,"arrow","arrow"+(open?" open":"")),open?"折叠":"展开"));
  else row.append(el("span","arrow"));
  row.append(!n.parent?bookCover(n):icon(n.kind),el("span","label",n.name));
  row.append(tip(button("",e=>newMenu(e,n.id),"plus","tail"),"新建下级或导入文件"));
  row.append(tip(button("",e=>actions(e,n),"more","tail"),"更多操作"));
  row.onclick=()=>choose(n.id);
  row.onkeydown=e=>{if(e.target===row&&e.key==="Enter")row.click()};
  row.oncontextmenu=e=>actions(e,n);
  const wrap=el("div",n.parent?"":"book");
  wrap.append(row);
  if(open&&!$("#search").value.trim())for(const child of kids)wrap.append(entry(child,depth+1));
  return wrap;
}
function filterBooks(id){
  cabinetFilter=id;
  $("#search").value="";
  drawTrees();
  $("#tree").scrollTop=0;
}
async function editCabinet(current=null){
  const name=await dialog(current?"重命名书柜":"新建书柜","",current?.name||"新书柜",null,current?"保存":"新建");
  if(!name||name===current?.name)return;
  return run(async()=>{
    const saved=current?await api("renameCabinet",{id:current.id,revision:current.revision,name}):await api("createCabinet",{name});
    cabinets.set(saved.id,saved);
    if(!current&&inLibrary&&!selected){
      filterBooks("all");
      $("#tree .rack:last-child")?.scrollIntoView({block:"nearest"});
      $("#cabinet-list .cabinet-row:last-child")?.scrollIntoView({block:"nearest"});
    }else drawTrees();
  });
}
async function deleteCabinet(c){
  if(!await dialog("删除书柜「"+c.name+"」？","书本仍可在「全部图书」中找到，上架状态保持不变。",null,null,"删除书柜"))return;
  return run(async()=>{
    await api("deleteCabinet",{id:c.id,revision:c.revision});
    for(const n of nodes.values())if(n.cabinet===c.id)n.cabinet=null;
    cabinets.delete(c.id);
    if(cabinetFilter===c.id)cabinetFilter="all";
    drawTrees();
    toast("书柜已删除，书本已保留");
  });
}
async function fileBooks(ids,cabinet){
  await api("fileBooks",{ids,cabinet});
  for(const id of ids)nodes.get(id).cabinet=cabinet;
}
async function assignBooks(ids,cabinet){
  await fileBooks(ids,cabinet);
  if(batch){batch=false;chosen.clear()}
  drawTrees();
  toast(ids.length+(cabinet?" 本书已移至「"+cabinetName(cabinet)+"」":" 本书已移出书柜"));
}
async function placeBook(n,{cabinet,anchor,placement}){
  await save();
  const changedCabinet=(n.cabinet??null)!==cabinet;
  if(changedCabinet)await fileBooks([n.id],cabinet);
  // The existing server stores cabinet membership separately from root order.
  // Empty shelves and drops into the current slot need no order write.
  if(anchor){
    const ids=children(null).filter(b=>(b.cabinet??null)===cabinet).map(b=>b.id);
    const offset=placement==="before"?-1:1;
    if(ids.indexOf(n.id)!==ids.indexOf(anchor)+offset){
      try{await persistMove(n,{parent:null,anchor,placement})}
      catch(e){
        if(!changedCabinet)throw e;
        drawTrees();
        throw Error("书柜已更改，排序未保存。"+e.message);
      }
    }
  }
  drawTrees();
  $("#tree .card[data-id='"+CSS.escape(n.id)+"']")?.scrollIntoView({block:"nearest",inline:"nearest"});
}
async function pickCabinet(ids){
  if(!ids.length||!cabinets.size)return;
  const previous=nodes.get(ids[0])?.cabinet;
  const options=Array.from(cabinets.values(),c=>new Option(c.name,c.id,false,c.id===previous));
  if(batch&&ids.some(id=>nodes.get(id)?.cabinet))options.push(new Option("移出书柜",""));
  const dest=await dialog("放入书柜",ids.length===1?nodes.get(ids[0]).name:"已选择 "+ids.length+" 本书",null,options,"确定");
  if(dest!==null)return run(()=>assignBooks(ids,dest||null));
}
function drawCabinets(roots){
  const count=new Map();
  for(const n of roots){
    const id=n.cabinet;
    if(!id)continue;
    count.set(id,(count.get(id)||0)+1);
  }
  function row(id){
    const c=cabinets.get(id),name=cabinetName(id);
    const line=el("div","cabinet-row"+(cabinetFilter===id?" current":""));
    const b=button("",()=>filterBooks(id),c?"cabinet":"books","cabinet-filter");
    b.append(el("span","label",name),el("span","cabinet-count",String(id==="all"?roots.length:count.get(id)||0)));
    b.title=name;
    b.setAttribute("aria-pressed",String(id===cabinetFilter));
    line.append(b);
    if(c){
      line.dataset.cabinet=id;
      const options=e=>{
        e.preventDefault();
        const r=line.getBoundingClientRect();
        menu(r.left,r.bottom+4,[["重命名","edit",()=>editCabinet(c)],["删除书柜","trash",()=>deleteCabinet(c),"danger"]]);
      };
      line.append(tip(button("",options,"more","cabinet-more"),"管理「"+name+"」"));
      line.oncontextmenu=options;
    }
    return line;
  }
  $("#cabinet-filters").replaceChildren(row("all"));
  $(".cabinet-heading").hidden=!cabinets.size;
  const list=$("#cabinet-list");
  list.replaceChildren(...Array.from(cabinets.keys(),row));
}
$("#file-books").onclick=()=>pickCabinet([...chosen]);
function card(n){
  const tile=el("div","card"+(chosen.has(n.id)?" checked":""));
  tile.tabIndex=0;tile.dataset.id=n.id;tile.title=n.name;
  tile.style.setProperty("--cloth",coverColor(n));
  const type=({note:"书本",file:"文件",folder:"文件夹"})[n.kind];
  if(n.updated)tile.title+=" · "+new Date(n.updated).toLocaleDateString("zh-CN");
  const imprint=el("span","imprint",type);
  imprint.prepend(icon(n.kind==="note"?"book":n.kind));
  tile.append(el("strong","",n.name),imprint);
  if(batch){
    const check=el("input");check.type="checkbox";check.checked=chosen.has(n.id);
    check.setAttribute("aria-label","选择"+n.name);
    check.tabIndex=-1;tile.append(check);
  }else{
    if(n.shelf)tile.append(tip(el("span","bookmark"),"已上架"));
    const foot=el("div","card-actions");
    foot.append(tip(button("",()=>shelf([n.id],!n.shelf),n.shelf?"remove":"plus"),n.shelf?"移出书架":"放入书架"));
    foot.append(tip(button("",e=>{
      const r=e.currentTarget.getBoundingClientRect();
      actions({preventDefault(){},clientX:r.left,clientY:r.bottom+4},n);
    },"more","book-more"),"更多操作"));
    tile.append(foot);
  }
  tile.onclick=()=>{
    if(!batch){$("#search").value="";choose(n.id);return}
    if(chosen.has(n.id))chosen.delete(n.id);else chosen.add(n.id);
    drawTrees();
  };
  tile.onkeydown=e=>{if(e.target===tile&&["Enter"," "].includes(e.key)){e.preventDefault();tile.click()}};
  tile.oncontextmenu=e=>actions(e,n);
  return tile;
}
// Each cabinet flows across as many ledges as needed at the current width.
function rack(id,books){
  const section=el("section","rack");
  section.dataset.rack=id||"";
  const name=cabinetName(id);
  section.setAttribute("aria-label",name);
  if(id){
    const heading=el("div","rack-heading");
    const title=el("h2","",name);
    title.title=name;
    heading.append(title,el("span","cabinet-count",books.length+" 本"));
    section.append(heading);
  }
  const track=el("div","rack-track");
  track.append(...books.map(card));
  if(!books.length)track.append(el("span","rack-empty","拖放书本到这里"));
  section.append(track);
  return section;
}
function drawRacks(tree,list,searching){
  const groups=new Map([[null,[]]]);
  for(const id of cabinets.keys())if(cabinetFilter==="all"||cabinetFilter===id)groups.set(id,[]);
  for(const book of list)(groups.get(book.cabinet)||groups.get(null)).push(book);
  const rows=[];
  for(const [id,books] of groups){
    if(books.length||(id&&!searching))rows.push(rack(id,books));
  }
  tree.replaceChildren(...rows);
}
function drawTrees(){
  const catalog=inLibrary&&selected===null&&ready;
  shell.classList.toggle("catalog",catalog);
  $("main").hidden=catalog;
  $("#back").hidden=!inLibrary||catalog||!ready;
  $("#back").textContent="‹ 返回"+cabinetName(cabinetFilter);
  $("#cabinets").hidden=!catalog;
  tip($("#root"),catalog?"新建书柜、书本或导入文件":"新建一本书");
  $(".section").hidden=!catalog;
  $("#sticky-layer").hidden=catalog||!stickyVisible;
  stickyWindows?.postMessage({catalog});
  if(catalog)$("#library-title").after($("#glasses-group"),$("#status"));
  else $("main .tools").prepend($("#glasses-group"),$("#status"));
  $("#create-book").hidden=catalog&&batch;
  $("#batch").hidden=!catalog||!batch;
  $("#select").textContent=batch?"取消":"多选";
  $("#shelve").textContent="放入书架 ("+chosen.size+")";$("#shelve").disabled=!chosen.size;
  $("#file-books").disabled=!chosen.size;
  $("#file-books").hidden=!cabinets.size;
  const roots=children(null),books=roots.filter(n=>n.shelf);
  $("#total").textContent=books.length;
  const q=$("#search").value.trim().toLowerCase();
  let list=inLibrary?roots:books;
  if(q){
    const matches=[...nodes.values()].filter(n=>n.kind!=="sticky"&&(inLibrary||onShelf(n))&&(n.name+"\n"+(n.body||"")).toLowerCase().includes(q));
    if(catalog){
      const found=new Set(matches.map(n=>pathOf(n)[0]));
      list=roots.filter(n=>found.has(n));
    }else list=matches;
  }
  if(catalog){
    drawCabinets(roots);
    if(cabinetFilter!=="all")list=list.filter(n=>n.cabinet===cabinetFilter);
  }
  $("#count").textContent=(q?"搜索结果 ":cabinetName(cabinetFilter)+" ")+list.length;
  const tree=$("#tree");
  tree.setAttribute("aria-label",catalog?cabinetName(cabinetFilter):inLibrary?"全部图书":"书架");
  if(catalog)drawRacks(tree,list,!!q);
  else tree.replaceChildren(...list.map(n=>entry(n,0)));
  if(ready&&!tree.childElementCount)
    tree.append(el("div","empty",q?"没有匹配的内容":inLibrary?"点击 + 新建第一本书":"书架上还没有书"));
}
function toggleBatch(on){
  chosen.clear();batch=on;$("#search").value="";drawTrees();
}
function shelf(ids,value){
  run(async()=>{
    await api("shelf",{ids,value});
    for(const id of ids)nodes.get(id).shelf=value;
    if(!onShelf(nodes.get(shelfSelection)))shelfSelection=firstBook();
    chosen.clear();batch=false;
    if(!inLibrary&&selected&&!onShelf(nodes.get(selected)))choose(firstBook());
    else drawTrees();
    toast(value?"已放入书架":"已移出书架，仍保留在图书馆");
  });
}
function detail(){
  const n=nodes.get(selected),d=$("#detail"),path=$("#path");
  if(merged){
    const folder=!inLibrary&&n?.kind==="folder";
    shell.classList.toggle("folder",folder);
    document.body.classList.toggle("shelf-folder",folder);
  }
  if($("main").hidden){d.replaceChildren();path.replaceChildren();return}
  path.replaceChildren(button(inLibrary?"图书馆":"书架",()=>choose(null)));
  for(const p of pathOf(n))path.append(icon("arrow"),tip(button(p.name,()=>choose(p.id)),p.name));
  if(n&&merged){
    const last=path.lastElementChild;
    last.dataset.source=n.id;
    last.title="点按重命名，拖到工作台添加";
    last.onclick=()=>rename(n);
  }
  path.scrollLeft=path.scrollWidth;
  $("#more").hidden=!n;
  $("#destination").textContent=n?"导入到「"+n.name+"」":"导入为新书";
  d.replaceChildren();d.scrollTop=0;
  if(merged&&!inLibrary&&n?.kind!=="folder")return;
  if(!n){
    const welcome=el("div","welcome");
    welcome.append(icon("shelf"),el("h2","",firstBook()?"我的书架":"书架上还没有书"),
      el("p","empty",firstBook()?"从左侧选择一本书继续阅读。":"从图书馆选书，或新建一本 Note。"),
      button("选书上架",()=>navigate("library",true),"books","primary"));
    d.append(welcome);return;
  }
  const info=el("div","eyebrow",({file:"文件",note:"Note",folder:"文件夹"})[n.kind]+"   ·   "+new Date(n.updated).toLocaleDateString("zh-CN"));
  info.prepend(icon(n.kind));
  info.dataset.source=n.id;
  if(capsuleBridge)info.title="拖到右上角即可加入工作台";
  d.append(info,tip(button(n.name,()=>rename(n),null,"title"),"点击重命名"));
  d.querySelector(".title").dataset.source=n.id;
  if(n.kind==="note"){
    const editor=el("textarea");editor.id="editor";editor.placeholder="在这里写下笔记…";editor.value=n.body||"";
    const resize=()=>{editor.style.height="0";editor.style.height=editor.scrollHeight+"px"};
    editor.oninput=()=>{n.body=editor.value;changed(n);resize()};
    d.append(editor);resize();
  }
  if(n.kind==="file"){
    const size=n.size<1024?n.size+" B":n.size<1048576?(n.size/1024).toFixed(1)+" KB":(n.size/1048576).toFixed(2)+" MB";
    d.append(button("下载原件 · "+size,()=>download(n),"download","primary"));
  }
}
// Remember where creation started so a slow response cannot reopen a page the user left.
function libraryOrigin(parent){
  return inLibrary&&parent===null?{selected,filter:cabinetFilter}:null;
}
async function showNewBooks(books,origin,target=origin.filter){
  // The existing service automatically shelves new roots, including completed uploads.
  const added=books.filter(n=>n.shelf);
  let warning="";
  if(added.length){
    try{
      await api("shelf",{ids:added.map(n=>n.id),value:false});
      for(const n of added)n.shelf=false;
    }catch(e){warning="书本已保存，但未能移出书架。"+e.message}
  }
  if(!inLibrary||selected!==origin.selected||cabinetFilter!==origin.filter){
    drawTrees();
  }else{
    cabinetFilter=target;
    $("#search").value="";chosen.clear();batch=false;
    choose(null,false,false);
    const tile=$("#tree .card[data-id='"+CSS.escape(books.at(-1).id)+"']");
    tile?.scrollIntoView({block:"nearest"});
    tile?.focus({preventScroll:true});
  }
  return warning;
}
async function create(kind,parent){
  const origin=libraryOrigin(parent);
  const book=origin&&kind==="note";
  const cabinet=parent?null:creationCabinet();
  const hint=parent?"保存到「"+nodes.get(parent).name+"」":origin?
    "在「"+cabinetName(cabinet)+"」中创建，之后可随时放入书架。":"新书会同时放入书架";
  const name=await dialog(book?"新建书本":kind==="note"?"新建 Note":"新建文件夹",hint,
    book?"未命名书本":kind==="note"?"未命名 Note":"新文件夹",null,origin?"新建":"确定");
  if(!name)return;
  return run(async()=>{
    const n=await api("create",{kind,name,parent,cabinet});nodes.set(n.id,n);
    if(origin){
      const warning=await showNewBooks([n],origin);
      if(warning)toast(warning,6500);
      return;
    }
    $("#search").value="";chosen.clear();batch=false;choose(n.id,true);
  });
}
async function persistMove(n,args){
  const r=await api("move",{id:n.id,revision:n.revision,...args});
  Object.assign(n,{revision:r.revision,parent:r.parent,shelf:r.shelf,updated:r.updated,cabinet:r.cabinet});
  r.siblings.forEach((id,index)=>{const item=nodes.get(id);if(item)item.sortOrder=index});
}
function update(n,action,args){
  run(async()=>{
    await save();
    if(action==="move"){
      await persistMove(n,args);
      $("#search").value="";
      for(const ancestor of pathOf(n).slice(0,-1))expanded.add(ancestor.id);
      if(selected&&!inLibrary&&!onShelf(nodes.get(selected)))choose(firstBook());
      else {
        drawTrees();
        if(pathOf(nodes.get(selected)).includes(n))detail();
      }
      $("#tree [data-id='"+CSS.escape(n.id)+"']")?.scrollIntoView({block:"nearest"});
      toast("已移动「"+n.name+"」");
    }else{
      const r=await api(action,{id:n.id,revision:n.revision,...args});
      Object.assign(n,{revision:r.revision,name:r.name,updated:r.updated});
      queueLinkedSync(n.id);
      choose(selected,false,false);
    }
  });
}
async function rename(n){
  const name=await dialog("重命名","",n.name);
  if(name&&name!==n.name)update(n,"rename",{name});
}
async function move(n){
  const options=[new Option("图书馆顶层（单独成书）","")];
  for(const p of nodes.values()){
    const path=pathOf(p);
    if(p.kind!=="sticky"&&!path.includes(n))options.push(new Option(path.map(v=>v.name).join(" / "),p.id,false,p.id===n.parent));
  }
  const parent=await dialog("移动到","下级内容将一起移动。",null,options,"移动");
  if(parent!==null&&(parent||null)!==n.parent)update(n,"move",{parent:parent||null});
}
async function remove(n,confirmed=false){
  const group=Array.from(nodes.values()).filter(v=>pathOf(v).includes(n));
  const ids=group.map(v=>v.id);
  let message=group.length>1?"将一并删除 "+(group.length-1)+" 项下级内容，无法撤销。":"此操作无法撤销。";
  if(group.some(v=>v.kind==="file"))message+="访达中的原文件会保留。";
  if(capsuleFiles.some(f=>!f.shelfOnly&&ids.includes(f.libraryId)))message+="关联的工作台文件也会移除。";
  if(!confirmed&&!await dialog(n.kind==="sticky"?"删除便签？":"删除「"+n.name+"」？",message,null,null,"删除"))return;
  return run(async()=>{
    const linked=merged&&n.kind!=="sticky"&&capsuleFiles.some(f=>ids.includes(f.libraryId));
    if(linked&&!await workspace("flush"))throw Error("请先保存工作台中的修改再删除");
    await api("delete",{id:n.id,count:group.length});
    for(const id of ids){nodes.delete(id);dirty.delete(id);chosen.delete(id);expanded.delete(id)}
    if(!dirty.size)saveError="";
    if(n.kind==="sticky"){renderSticky();return}
    if(ids.includes(shelfSelection))shelfSelection=firstBook();
    if(ids.includes(selected))choose(n.parent);
    else drawTrees();
    if(merged){
      try{
        if(await workspace("libraryDeleted",{ids}))await readCapsule();
      }catch(e){throw Error("图书馆已删除，工作台预览未清理。"+e.message)}
    }
    toast("已删除「"+n.name+"」");
  });
}
function pick(parent){uploadParent=parent;$("#files").click()}
function encode(bytes){
  let text="";
  for(let i=0;i<bytes.length;i+=32768)text+=String.fromCharCode(...bytes.subarray(i,i+32768));
  return btoa(text);
}
async function uploadFile(file,parent,cabinet){
  let pending;
  try{
    pending=await api("create",{parent,name:file.name,kind:"upload",size:file.size,cabinet});
    for(let start=0;start<file.size;start+=chunkSize){
      const bytes=new Uint8Array(await file.slice(start,start+chunkSize).arrayBuffer());
      await api("part",{id:pending.id,index:start/chunkSize,data:encode(bytes)});
      transfer="上传 "+Math.floor((start+bytes.length)*100/file.size)+"%";status();
    }
    return await api("finish",{id:pending.id});
  }catch(e){
    if(pending)await api("abort",{id:pending.id}).catch(()=>{});
    throw e;
  }
}
async function directoryFiles(entry){
  const reader=entry.createReader(),entries=[];
  while(true){
    const page=await new Promise((resolve,reject)=>reader.readEntries(resolve,reject));
    if(!page.length)break;
    for(const child of page)if(!child.name.startsWith(".")&&!child.name.startsWith("~$"))entries.push(child);
  }
  return entries.sort((a,b)=>a.name.localeCompare(b.name,"zh-CN",{numeric:true}));
}
async function importEntry(entry,slot){
  const {parent,cabinet=null}=slot;
  transfer="上传中…";status();
  let n,contents;
  if(entry.isDirectory){
    contents=await directoryFiles(entry);
    n=await api("create",{parent,kind:"folder",name:entry.name,cabinet});
  }else{
    const file=entry.isFile?await new Promise((resolve,reject)=>entry.file(resolve,reject)):entry;
    n=await uploadFile(file,parent,cabinet);
  }
  nodes.set(n.id,n);
  if(slot.anchor){
    try{await persistMove(n,slot)}
    catch(e){throw Error("已保存到目标层级，但排序失败，请刷新后调整位置。"+e.message)}
    // Keep Finder selection order when inserting multiple files after one row.
    if(slot.placement==="after")slot.anchor=n.id;
  }
  if(contents){
    for(const child of contents)await importEntry(child,{parent:n.id});
  }
  return n;
}
function upload(files,slot){
  if(!files.length)return;
  if(!ready){toast("请等待图书馆连接成功后再导入");return}
  if(slot.parent===null&&slot.cabinet===undefined)slot.cabinet=creationCabinet();
  const origin=libraryOrigin(slot.parent);
  return run(async()=>{
    const errors=[];
    let last=null;const imports=[];
    for(const entry of files){
      try{last=await importEntry(entry,slot);imports.push(last)}
      catch(e){errors.push(entry.name+" · "+(e.message||e))}
    }
    transfer="";
    let warning="";
    if(origin&&last){
      warning=await showNewBooks(imports,origin,slot.toCabinet?(slot.cabinet??"all"):origin.filter);
    }else{
      batch=false;chosen.clear();$("#search").value="";
      if(last)choose(last.id);
      else drawTrees();
    }
    if(errors.length)toast("导入未全部完成，已保存的内容会保留。"+errors[0],7000);
    else if(warning)toast(warning,6500);
    else toast(files.length===1?"已保存 "+last.name:"已保存 "+files.length+" 项");
  });
}
function download(n){
  run(async()=>{
    const chunks=[];
    try{
      for(let start=0;start<n.size;start+=chunkSize){
        transfer="下载 "+Math.floor(start/n.size*100)+"%";status();
        const {data}=await api("read",{id:n.id,index:start/chunkSize});
        chunks.push(Uint8Array.from(atob(data),c=>c.charCodeAt(0)));
      }
      const blob=new Blob(chunks,{type:"application/octet-stream"});
      if(blob.size!==n.size)throw Error("下载不完整，请重试");
      const link=el("a");link.href=URL.createObjectURL(blob);link.download=n.name;
      document.body.append(link);link.click();link.remove();
      setTimeout(()=>URL.revokeObjectURL(link.href),120000);
    } finally {transfer=""}
  });
}
$("#files").onchange=e=>{upload([...e.target.files],{parent:uploadParent});e.target.value=""};
const stickyNotes=()=>Array.from(nodes.values()).filter(n=>n.kind==="sticky");
window.desktopStickyEvent=({id,action,text,x,y})=>{
  const n=nodes.get(id);
  if(!n||n.kind!=="sticky")return;
  if(action==="delete"){remove(n,true);return}
  if(action==="edit"&&typeof text==="string")n.body=text;
  else if(action==="move"&&Number.isFinite(x)&&Number.isFinite(y))Object.assign(n.pos,{x,y});
  else if(action==="front")n.pos.z=++topZ;
  else return;
  changed(n);
};
function showStickies(value){
  stickyVisible=value;$("#sticky-layer").hidden=!value||shell.classList.contains("catalog");
  $("#toggle-sticky").classList.toggle("on",value&&stickyNotes().length>0);
  stickyWindows?.postMessage({visible:value});
}
function place(card,pos){
  pos.x=Math.min(Math.max(pos.x,6),innerWidth-216);
  pos.y=Math.min(Math.max(pos.y,6),innerHeight-190);
  Object.assign(card.style,{left:pos.x+"px",top:pos.y+"px",backgroundColor:pos.color,zIndex:pos.z});
}
function renderSticky(focus=null){
  const layer=$("#sticky-layer");layer.replaceChildren();
  const stickies=stickyNotes();
  topZ=Math.max(1,...stickies.map(n=>n.pos.z));
  if(stickyWindows){
    $("#toggle-sticky").classList.toggle("on",stickyVisible&&stickies.length>0);
    stickyWindows.postMessage({notes:stickies,visible:stickyVisible,focus});
    return;
  }
  stickies.forEach((n,i)=>{
    const card=el("article","sticky-note"),bar=el("div","sticky-note-bar"),area=el("textarea","sticky-note-body");
    card.dataset.sticky=n.id;
    card.style.setProperty("--sticky-rot",((i%5)-2)*.7+"deg");
    const p=n.pos;
    place(card,p);area.value=n.body||"";area.placeholder="写点什么…";
    const front=()=>{if(p.z<topZ){p.z=++topZ;place(card,p);changed(n)}};
    area.oninput=()=>{n.body=area.value;changed(n)};
    area.onfocus=()=>{front();card.classList.add("is-focused")};
    area.onblur=()=>card.classList.remove("is-focused");
    bar.append(el("span","sticky-note-grip"),tip(button("×",()=>remove(n),null,"sticky-note-del"),"删除便签"));
    bar.onpointerdown=e=>{
      if(e.button!==0||e.target.closest("button"))return;
      e.preventDefault();front();bar.setPointerCapture(e.pointerId);
      const dx=e.clientX-p.x,dy=e.clientY-p.y;
      card.classList.add("is-dragging");
      bar.onpointermove=ev=>{p.x=ev.clientX-dx;p.y=ev.clientY-dy;place(card,p)};
      bar.onlostpointercapture=()=>{bar.onpointermove=null;card.classList.remove("is-dragging");changed(n)};
    };
    card.append(bar,area);layer.append(card);
  });
  showStickies(stickyVisible);
}
$("#sticky").onclick=()=>run(async()=>{
  const count=stickyNotes().length;
  const pos={x:innerWidth*.45+(count%6)*20,y:100+(count%6)*24,z:++topZ,color:colors[count%colors.length]};
  const n=await api("create",{kind:"sticky",pos});nodes.set(n.id,n);
  stickyVisible=true;renderSticky(n.id);$("#sticky-layer article:last-child textarea")?.focus();
});
$("#toggle-sticky").onclick=()=>showStickies(!stickyVisible);
$("#new").onclick=()=>create("note",null);
$("#folder").onclick=()=>create("folder",null);
$("#root").onclick=e=>newMenu(e,null);
$("#upload").onclick=()=>pick(selected);
$("#more").onclick=e=>actions(e,nodes.get(selected));
$("#search").oninput=drawTrees;
$("#select").onclick=()=>toggleBatch(!batch);
$("#add-books").onclick=()=>navigate("library",true);
$("#back").onclick=()=>{$("#search").value="";choose(null)};
$("#web-switch").hidden=!!bridge;
$("#web-switch").onclick=()=>navigate(inLibrary?"shelf":"library");
$("#shelve").onclick=()=>shelf([...chosen],true);
$("#status").onclick=e=>{
  if(!saveError){if(dirty.size)run(save);else window.refreshLibrary();return}
  menu(e.clientX,e.clientY,[
    ["重试保存","upload",()=>run(save)],
    ["导出未保存的文字","download",()=>{
      const text=Array.from(dirty,id=>{
        const n=nodes.get(id);
        return (n.name||"便签")+"\n"+(n.body||"");
      }).join("\n\n");
      const link=el("a");
      link.href=URL.createObjectURL(new Blob([text],{type:"text/plain;charset=utf-8"}));
      link.download="worktablet-未同步文字.txt";document.body.append(link);link.click();link.remove();
      setTimeout(()=>URL.revokeObjectURL(link.href),120000);
    }],
    ["放弃未保存的更改","trash",async()=>{
      if(!await dialog("恢复云端版本？","所有未保存的笔记和便签修改都会丢失，请先导出需要保留的文字。",null,null,"放弃更改"))return;
      clearTimeout(saveTimer);dirty.clear();saveError="";await window.refreshLibrary();
    },"danger"]
  ]);
};
window.onresize=()=>{
  for(const card of $("#sticky-layer").children)place(card,nodes.get(card.dataset.sticky).pos);
  const editor=$("#editor");if(editor){editor.style.height="0";editor.style.height=editor.scrollHeight+"px"}
};
window.refreshLibrary=()=>run(async()=>{
  await save();
  if(!bridge&&!sessionStorage.getItem("dailyToken")){
    const field=$("dialog input");field.type="password";
    const token=await dialog("连接图书馆","请输入设备访问令牌。","");
    field.type="text";if(!token)return;
    sessionStorage.setItem("dailyToken",token);
  }
  try{
    const data=await api("list");
    if(dirty.size)throw Error("有编辑中的文字，请保存后刷新");
    nodes.clear();chosen.clear();chunkSize=data.chunkSize;
    cabinets.clear();
    for(const c of data.cabinets||[])cabinets.set(c.id,c);
    if(!cabinets.has(cabinetFilter))cabinetFilter="all";
    for(const n of data.items)nodes.set(n.id,n);
    ready=true;saveError="";
    if(!shelfSelection||!onShelf(nodes.get(shelfSelection)))shelfSelection=firstBook();
    choose(nodes.has(selected)?selected:inLibrary?null:shelfSelection,false,!merged);
    renderSticky();
    if(capsuleBridge)window.refreshCapsule(true);
  } catch(e){
    if(!bridge)sessionStorage.removeItem("dailyToken");
    if(!ready)$("#detail").replaceChildren(el("p","empty","暂时无法连接云端。点击上方「重新连接」重试。"));
    throw e;
  }
});
// The workspace is the single source of membership. Keep only a list of
// display metadata here. Files cross the WebView boundary in bounded chunks.
const capsuleBridge=window.webkit?.messageHandlers?.workspaceCapsule;
const workspace=(action,args={})=>capsuleBridge.postMessage({action,...args});
const glasses=$("#glasses"),capsule=$("#capsule");
let capsuleFiles=[],capsuleError="";
const glassesGroup=$("#glasses-group"),capsuleList=$("#capsule-list");
glassesGroup.hidden=!capsuleBridge;
function setCapsuleOpen(open){
  glassesGroup.classList.toggle("expanded",open);
  glasses.setAttribute("aria-expanded",String(open));
  capsule.inert=!open;
  capsule.setAttribute("aria-hidden",String(!open));
}
function closeCapsule(){
  if(!capsule.inert)setCapsuleOpen(false);
}
async function dismissFile(file){
  if(!await dialog("移出「"+file.name+"」？",file.libraryId?"将从工作台移除，图书馆里的原件会保留。":"将从工作台移除并关闭该文档。",null,null,"移出"))return;
  run(async()=>{
    await save();
    await syncLinked(nodes.get(file.libraryId));
    await workspace(file.libraryId?"unpin":"remove",{id:file.id});
    await readCapsule();
    toast("已移出工作台");
  });
}
function renderCapsule(){
  const pinned=capsuleFiles.filter(f=>!f.shelfOnly);
  glasses.classList.toggle("sync-error",!!capsuleError);
  glasses.title=capsuleError||"工作台 · 拖到这里添加文件";
  const current=document.querySelector("#workspace-tabs")?.dataset.activeId;
  const key=JSON.stringify(pinned.map(f=>[f.id,f.kind,f.name]));
  if(capsuleList.dataset.contents!==key){
    capsuleList.dataset.contents=key;
    const focused=ui.activeElement?.dataset.fileId;
    const items=pinned.map(file=>{
      const open=button("",()=>run(async()=>{
        await save();
        try{await syncLinked(nodes.get(file.libraryId))}catch(e){toast(e.message,6500)}
        await workspace("open",{id:file.id});
      }),null,"open-item");
      open.dataset.fileId=file.id;
      open.title=file.name;
      open.setAttribute("aria-label","打开「"+file.name+"」");
      // Only the bundled file-type artwork is markup. Names stay plain text.
      open.innerHTML=fileGraphic(file.kind);
      const removeMenu=(x,y)=>menu(x,y,[["移出工作台","remove",()=>dismissFile(file),"danger"]]);
      open.oncontextmenu=e=>{e.preventDefault();removeMenu(e.clientX,e.clientY)};
      open.onkeydown=e=>{
        if(e.key==="ContextMenu"||(e.shiftKey&&e.key==="F10")){
          e.preventDefault();
          const box=open.getBoundingClientRect();removeMenu(box.left,box.bottom+5);
          $("#menu button").focus();
        }
      };
      const item=el("div","capsule-entry");
      item.setAttribute("role","listitem");item.append(open);
      return item;
    });
    if(!items.length)items.push(el("span","capsule-empty","拖入文件"));
    capsuleList.replaceChildren(...items);
    capsule.style.setProperty("--strip-width",(72+(pinned.length?36*pinned.length:62))+"px");
    if(focused)items.find(row=>row.firstChild?.dataset?.fileId===focused)?.firstChild.focus();
  }
  for(const b of capsuleList.querySelectorAll(".open-item"))b.classList.toggle("current",b.dataset.fileId===current);
}
capsuleList.addEventListener("wheel",e=>{
  if(Math.abs(e.deltaY)<=Math.abs(e.deltaX)||capsuleList.scrollWidth<=capsuleList.clientWidth)return;
  e.preventDefault();
  capsuleList.scrollLeft+=e.deltaY*(e.deltaMode===1?32:1);
},{passive:false});
async function readCapsule(){
  capsuleFiles=await workspace("list",{includeShelf:merged});
  renderCapsule();
}
async function syncLinked(n){
  if(!n||!["note","file"].includes(n.kind)||dirty.has(n.id)||!capsuleFiles.some(f=>f.libraryId===n.id))return;
  const {id,name,kind,revision}=n,body=n.body||"";
  const result=await workspace("sync",{id,name,body});
  const item=capsuleFiles.find(f=>f.libraryId===id);
  if(!result.missing&&item&&item.name!==name){item.name=name;renderCapsule()}
  if(kind!=="note"||typeof result.draft!=="string"||dirty.has(id))return;
  const saved=await api("save",{id,revision,body:result.draft});
  n.revision=saved.revision;n.updated=saved.updated;
  if(!dirty.has(id)){
    n.body=result.draft;
    if(selected===id&&(!merged||inLibrary))detail();
  }
  await workspace("ack",{id,body:result.draft});
}
function queueLinkedSync(id){
  if(capsuleFiles.some(f=>f.libraryId===id))run(async()=>{
    try{await syncLinked(nodes.get(id))}
    catch(e){capsuleError=e.message;renderCapsule();throw e}
  });
}
window.linkedEdit=queueLinkedSync;
window.refreshCapsule=(initial=false)=>run(async()=>{
  capsuleError="";
  try{
    await readCapsule();
    for(const f of capsuleFiles){
      if(!f.libraryId)continue;
      try{await syncLinked(nodes.get(f.libraryId))}
      catch(e){capsuleError=e.message;toast(capsuleError,6500)}
    }
    renderCapsule();
    if(merged&&initial)await resumeShelf();
  }catch(e){capsuleError=e.message||"文件列表暂不可用";renderCapsule();throw e}
});
glasses.onclick=()=>{
  if(!capsule.inert){closeCapsule();return}
  $("#menu").hidden=true;
  renderCapsule();
  setCapsuleOpen(true);
  window.refreshCapsule();
};
async function sendDocument(n,shelfOnly=false){
  const {id,name,size}=n;
  const existing=capsuleFiles.find(f=>f.libraryId===id);
  if(existing){
    await syncLinked(n);
    if(!shelfOnly&&existing.shelfOnly)return workspace("pin",{id:existing.id});
    return false;
  }
  if(n.kind==="note")return workspace("note",{id,name,body:n.body||"",shelfOnly});
  const ext=name.split(".").pop().toLowerCase();
  const type=({jpg:"image/jpeg",jpeg:"image/jpeg",png:"image/png",gif:"image/gif",webp:"image/webp",
    pdf:"application/pdf",txt:"text/plain"})[ext]||"application/octet-stream";
  return transferToWorkspace({id,name,size,type,shelfOnly},chunkSize,async start=>
    (await api("read",{id,index:start/chunkSize})).data);
}
async function transferToWorkspace(meta,step,read){
  const {id,size}=meta;
  try{
    if(!await workspace("begin",meta))return false;
    for(let start=0;start<size;start+=step){
      transfer=(meta.shelfOnly?"打开文件 ":"加入工作台 ")+Math.floor(start/size*100)+"%";status();
      const data=await read(start);
      await workspace("chunk",{id,data});
    }
    return await workspace("finish",{id});
  }catch(e){await workspace("abort",{id}).catch(()=>{});throw e}
  finally{transfer="";status()}
}
// Local attachments never acquire a library ID or enter the cloud upload queue.
function addLocalFiles(entries){
  return run(async()=>{
    const step=2*1024*1024,errors=[];
    let added=0;
    async function add(entry){
      try{
        if(entry.isDirectory){
          for(const child of await directoryFiles(entry))await add(child);
          return;
        }
        const file=entry.isFile?await new Promise((resolve,reject)=>entry.file(resolve,reject)):entry;
        const {name,size,type}=file;
        const id="file-"+crypto.getRandomValues(new Uint32Array(4)).join("-");
        if(await transferToWorkspace({id,name,size,type,local:true},step,async start=>
          encode(new Uint8Array(await file.slice(start,start+step).arrayBuffer()))))added++;
      }catch(e){errors.push(entry.name+" · "+(e.message||e))}
    }
    for(const entry of entries)await add(entry);
    if(added)await readCapsule();
    if(errors.length)toast("已加入 "+added+" 项，"+errors.length+" 项失败。"+errors[0],6500);
    else toast(added?"已加入工作台 · "+added+" 个文件":"没有可加入工作台的文件");
  });
}
async function sendToWorkspace(items){
  await save();
  const docs=[];
  function collect(n){
    if(n.kind!=="folder")docs.push(n);
    for(const child of children(n.id))collect(child);
  }
  for(const n of items)if(n.kind==="folder")collect(n);else docs.push(n);
  if(!docs.length){toast("这个文件夹里没有可加入工作台的文档");return}
  await readCapsule();
  let added=0;
  const errors=[];
  for(const n of docs){
    try{if(await sendDocument(n))added++}
    catch(e){errors.push(n.name+" · "+e.message)}
  }
  await readCapsule();
  if(errors.length)throw Error("已加入 "+added+" 项，"+errors.length+" 项失败。"+errors[0]);
  toast(added?"已加入工作台 · "+(docs.length===1?docs[0].name:added+" 项"):"已在工作台");
}
function addToWorkspace(n){return run(()=>sendToWorkspace([n]))}
// A shelf click replaces the tab strip, even for a file already in the workbench.
let openRequest=0;
async function resumeActiveTab(){
  const active=await workspace("active"),n=nodes.get(active.libraryId);
  choose(n&&onShelf(n)?n.id:null,false,false);
}
async function resumeShelf(){
  if(inLibrary)return;
  const active=await workspace("active");
  if(active.restored){
    const n=nodes.get(active.libraryId);
    choose(n&&onShelf(n)?n.id:null,false,false);
  }else if(selected){
    const initial=nodes.get(selected);
    if(initial?.kind==="note")openShelfItem(initial);
    else if(initial?.kind==="folder"){
      const note=children(initial.id).find(n=>n.kind==="note");
      if(note)choose(note.id);
    }
  }
}
function openShelfItem(n,edit=false){
  const request=++openRequest;
  return run(async()=>{
    if(request!==openRequest||selected!==n.id||inLibrary)return;
    await save();
    await readCapsule();
    try{await sendDocument(n,true)}
    catch(error){
      if(selected===n.id)await resumeActiveTab();
      throw error;
    }
    await readCapsule();
    const file=capsuleFiles.find(f=>f.libraryId===n.id);
    if(!file)throw Error("文档暂时无法打开");
    if(request===openRequest&&selected===n.id&&!inLibrary)
      await workspace("open",{id:file.id,edit,fromShelf:true});
  });
}
if(merged){
  const header=document.querySelector(".document-header");
  const setToolWidths=()=>{
    if(inLibrary)return;
    const width=$("main .tools").offsetWidth;
    const editorWidth=Array.from(header.children).reduce((sum,e)=>sum+(e.offsetWidth?e.offsetWidth+6:0),14);
    document.body.style.setProperty("--shelf-tools",width+"px");
    document.body.style.setProperty("--editor-tools",editorWidth+"px");
    $("#path").scrollLeft=$("#path").scrollWidth;
  };
  const sizes=new ResizeObserver(setToolWidths);
  for(const tool of [header,...header.children,$("main .tools")])sizes.observe(tool);
  document.addEventListener("pointerdown",e=>{if(!e.composedPath().includes(ui.host))hideMenu()});
  document.addEventListener("shelf-active",()=>{
    if(!ready)return;
    const id=document.querySelector("#workspace-tabs").dataset.libraryId;
    const n=nodes.get(id),target=n&&onShelf(n)?id:null;
    if(inLibrary){shelfSelection=target;return}
    if(target!==selected)choose(target,false,false);
  });
  document.addEventListener("capsule-changed",()=>{
    if(ready&&!capsule.inert)window.refreshCapsule();
  });
  document.addEventListener("shelf-rename",()=>{if(selected&&!inLibrary)rename(nodes.get(selected))});
  let clearTimer;
  $("#capsule-clear").onclick=()=>run(async()=>{
    closeCapsule();
    if(!await save())throw Error("请先保存修改");
    const token=String(Date.now());
    const result=await workspace("clear",{token});
    const notice=$("#clear-result");
    if(!result.files&&!result.photos){toast(result.error||"工作台里没有文件或照片");return}
    clearTimeout(clearTimer);
    const undo=button("撤销",()=>run(async()=>{
      const restored=await workspace("undoClear",{token});
      notice.hidden=true;
      await readCapsule();
      toast(restored.error||"已撤销清空");
    }));
    notice.replaceChildren("已清空 "+result.files+" 个文件、"+result.photos+" 张照片",undo);
    notice.hidden=false;
    clearTimer=setTimeout(()=>notice.hidden=true,15000);
    if(result.error)toast(result.error);
    await readCapsule();
  });
  $("#capsule-add").onclick=()=>{
    closeCapsule();
    if(inLibrary)navigate("shelf");
    run(()=>workspace("add"));
  };
}
if(merged)window.agentWorkspace=async(method,args)=>{
  try{
    if(method==="get_workspace")return await workspace("agentState");
    if(method==="navigate_page")return await workspace("agentPage",{id:args.id||null,page:args.page});
    if(method==="flush")return {ok:await window.flushLibrary()};
    if(method==="refresh")return {ok:await window.refreshLibrary()!==false};
    if(method!=="open_document"||!args.id)throw Error("文稿请求无效");
    if(!await window.flushLibrary())throw Error("请先保存工作台修改");
    let file;
    if(args.source==="workspace"){
      file=(await workspace("list",{includeShelf:true})).find(f=>f.id===args.id);
    }else{
      if(await window.refreshLibrary()===false)throw Error("图书馆刷新失败");
      const item=nodes.get(args.id);
      if(!item||!["file","note"].includes(item.kind))throw Error("请指定文稿或 Note 的 ID");
      const sent=await run(async()=>{
        await readCapsule();
        await sendDocument(item,true);
        await readCapsule();
        return capsuleFiles.find(f=>f.libraryId===args.id);
      });
      file=sent;
    }
    if(!file)throw Error("文稿不可用");
    await workspace("open",{id:file.id});
    const state=await workspace("agentState");
    if(state.activeId!==file.id&&!state.tabs.some(t=>t.id===file.id&&t.floating))throw Error("未能打开文稿");
    return {opened:true,id:file.id,name:file.name,libraryId:file.libraryId||null};
  }catch(error){return {error:error.message||"工作台操作失败"}}
};
enableReorder($("#tree"));
window.refreshLibrary();
