"use strict";
// Keep library drags private to this view. Finder drops continue through the
// normal file upload handler and the two gestures never share a payload.
function enableReorder(tree) {
  let drag=null, preview=null, marker=null, timer, scrollFrame;
  const hint=el("div","move-hint");
  hint.hidden=true;
  shell.append(hint);

  function clearMarker(){
    if(marker)delete marker.dataset.drop;
    marker=null;
    clearTimeout(timer);
    cancelAnimationFrame(scrollFrame);
  }
  function finish(){
    if(!drag)return;
    const previous=drag;
    drag=null;
    clearMarker();
    hint.hidden=true;
    shell.classList.remove("moving");
    if(previous.external){preview=null;return}
    document.body.classList.remove("shelf-dragging");
    previous.source.classList.remove("moving-source");
    if(tree.hasPointerCapture(previous.pointer))tree.releasePointerCapture(previous.pointer);
    if(previous.active){
      // Avoid opening the old row on the click synthesized after a drag.
      const suppress=e=>{e.stopImmediatePropagation();e.preventDefault()};
      window.addEventListener("click",suppress,{capture:true,once:true});
      setTimeout(()=>window.removeEventListener("click",suppress,true),0);
    }
    preview=null;
  }
  function rackDestination(rack,x,y,book){
    const cabinet=rack.dataset.rack||null;
    const track=rack.querySelector(".rack-track");
    const args={parent:null,cabinet,onRack:true};
    if(!track.firstElementChild?.dataset.id){
      return {row:track,mode:"inside",args,label:(drag.external?"导入到":"移至")+"「"+cabinetName(cabinet)+"」"};
    }
    // The entire cover and the space between books are insertion targets.
    // Only the document tree can turn an existing book into a child.
    // In the gaps, choose the nearest visible tier first. Space beyond the
    // last book on a tier inserts after that book, even on a short final row.
    let row=book;
    if(!row){
      let dy=Infinity,dx=Infinity;
      for(const tile of track.children){
        const r=tile.getBoundingClientRect();
        const vertical=Math.abs(y-r.top-r.height/2);
        const horizontal=Math.abs(x-r.left-r.width/2);
        if(vertical<dy||(vertical===dy&&horizontal<dx)){
          row=tile;dy=vertical;dx=horizontal;
        }
        if(r.top>y&&vertical>dy)break;
      }
    }
    const box=row.getBoundingClientRect();
    const mode=x<box.left+box.width/2?"before":"after";
    const anchor=row.dataset.id;
    if(anchor===drag.node?.id)return null;
    return {row,mode,args:{...args,placement:mode,anchor},
      label:"放在「"+nodes.get(anchor).name+"」"+(mode==="before"?"之前":"之后")};
  }
  function destination(x,y,hit=ui.elementFromPoint(x,y)){
    const catalog=shell.classList.contains("catalog");
    if(capsuleBridge&&hit?.closest("#glasses-group")){
      return {row:$("#glasses"),mode:"inside",args:{workspace:true},
        label:drag.external?"仅加入工作台":drag.node.kind==="folder"?"将文件夹内的文档加入工作台":"加入工作台"};
    }
    if(drag.tab)return null;
    // The live editor sits behind the closed shadow host, so it can return
    // no shadow hit. Only the left column accepts Finder imports into the tree.
    if(drag.external&&capsuleBridge){
      const sidebar=catalog?$("#cabinets"):$("aside");
      if(!sidebar.contains(hit)&&(!catalog||x>=sidebar.getBoundingClientRect().right))
        return {row:$("#glasses"),mode:"inside",args:{workspace:true},label:"仅加入工作台"};
      if(!ready)return {mode:"invalid",label:"图书馆连接后可导入"};
      if(catalog&&!hit?.closest("[data-cabinet]"))
        return {args:{parent:null,cabinet:null,toCabinet:true},label:"独立成书"};
    }
    if(hit?.closest("#cabinets")){
      const row=hit.closest("[data-cabinet]");
      if(!row||(!drag.external&&drag.node.parent!==null))return null;
      const cabinet=row.dataset.cabinet;
      return {row,mode:"inside",args:{parent:null,toCabinet:true,cabinet},
        label:(drag.external?"导入到":"移至")+"「"+cabinetName(cabinet)+"」"};
    }
    if(drag.external&&hit?.closest("main")){
      const n=nodes.get(selected);
      return {args:{parent:n?.id??null},label:n?"导入到「"+n.name+"」":"独立成书"};
    }
    if(!hit?.closest("aside"))return null;
    const rack=hit.closest(".rack");
    if(rack){
      // Keep Finder's center drop for importing a child into a specific book.
      const book=hit.closest(".card");
      if(drag.external&&book){
        const box=book.getBoundingClientRect(),ratio=(x-box.left)/box.width;
        if(ratio>.27&&ratio<.73){
          const parent=book.dataset.id;
          return {row:book,mode:"inside",args:{parent},label:"导入到「"+nodes.get(parent).name+"」"};
        }
      }
      return rackDestination(rack,x,y,book);
    }
    if(!drag.external&&catalog)return null;
    const row=hit.closest("#tree [data-id]");
    if(!row){
      if(drag.external)return {args:{parent:null},label:"独立成书"};
      if(hit.closest(".search,.section,#status,#web-switch,button"))return null;
      // Gaps inside a tree are not valid targets: they should not silently
      // turn a nested document into a new book.
      if(hit!==tree&&!hit.closest("aside header,#create-book"))return null;
      return {row:hit===tree?tree:hit.closest("header,footer"),mode:"inside",
              args:{parent:null},label:"移到顶层，排在最后"};
    }
    const n=nodes.get(row.dataset.id);
    if(!n||n===drag.node)return null;
    const box=row.getBoundingClientRect();
    const ratio=(y-box.top)/box.height;
    const mode=ratio<.27?"before":ratio>.73?"after":"inside";
    const parent=mode==="inside"?n.id:n.parent;
    if(pathOf(nodes.get(parent)).includes(drag.node))
      return {row,mode:"invalid",label:"不能移入自己的下级"};
    if(mode==="inside")return {row,mode,args:{parent},label:(drag.external?"导入到「":"移入「")+n.name+"」"};
    return {row,mode,args:{parent,placement:mode,anchor:n.id},
            label:"放在「"+n.name+"」"+(mode==="before"?"之前":"之后")};
  }
  function paint(){
    const {x,y}=drag;
    const next=destination(x,y);
    const same=preview&&next&&preview.row===next.row&&preview.mode===next.mode;
    if(!same)clearMarker();
    else cancelAnimationFrame(scrollFrame);
    preview=next;
    hint.textContent=preview?.label||"移到目标条目，松开即可放置";
    hint.classList.toggle("invalid",!preview?.args);
    hint.hidden=false;
    hint.style.left=Math.max(6,Math.min(innerWidth-hint.offsetWidth-6,x+15))+"px";
    hint.style.top=(y+55<innerHeight?y+18:y-hint.offsetHeight-12)+"px";
    if(preview?.row&&!same){
      marker=preview.row;
      marker.dataset.drop=preview.mode;
      if(marker.dataset.id&&preview.mode==="inside"&&marker.querySelector("button.arrow:not(.open)")){
        timer=setTimeout(()=>{
          expanded.add(marker.dataset.id);
          drawTrees();
          if(drag)paint();
        },650);
      }
    }
    if(drag.external&&preview?.args?.workspace)return;
    const box=tree.getBoundingClientRect();
    if(x<box.left||x>box.right||y<box.top||y>box.bottom)return;
    const step=y<box.top+25?-6:y>box.bottom-25?6:0;
    if(step)scrollFrame=requestAnimationFrame(()=>{
      if(!drag)return;
      const before=tree.scrollTop;
      tree.scrollTop+=step;
      if(tree.scrollTop!==before)paint();
    });
  }
  // WebKit starts selecting text on mousedown, before the move threshold.
  // Block that default only for file handles, never for editable body text.
  function begin(e,source,node,tab){
    finish();
    e.preventDefault();
    drag={node,tab,source,pointer:e.pointerId,x:e.clientX,y:e.clientY,active:false};
  }
  for(const type of ["selectstart","dragstart","mousedown"]){
    document.addEventListener(type,e=>{if(drag&&!drag.external)e.preventDefault()},true);
  }
  ui.addEventListener("pointerdown",e=>{
    if(!ready||batch||!e.isPrimary||e.button!==0||e.target.closest("button:not(.title,[data-source]),input"))return;
    const source=e.target.closest("#tree [data-id],[data-source]");
    if(!source)return;
    const node=nodes.get(source.dataset.id||source.dataset.source);
    if(!node)return;
    begin(e,source,node);
  });
  if(merged)document.addEventListener("pointerdown",e=>{
    if(!e.isPrimary||e.button!==0||inLibrary||e.altKey||e.target===ui.host)return;
    const tab=e.target.closest(".tab-switch");
    const heading=e.target.closest(".file-view-title h2,#linked-title");
    if(!tab&&!heading)return;
    const id=tab?.dataset.viewId||document.querySelector("#workspace-tabs")?.dataset.activeId;
    if(id)begin(e,tab||heading,{kind:"tab"},id);
  });
  window.addEventListener("pointermove",e=>{
    if(!drag||drag.external||drag.pointer!==e.pointerId)return;
    if(!drag.active){
      if(Math.hypot(e.clientX-drag.x,e.clientY-drag.y)<5)return;
      tree.setPointerCapture(e.pointerId);
      drag.active=true;
      document.body.classList.add("shelf-dragging");
      const selection=window.getSelection();
      if(selection&&!selection.isCollapsed)selection.removeAllRanges();
      drag.source.classList.add("moving-source");
      shell.classList.add("moving");
      hideMenu();
    }
    drag.x=e.clientX;drag.y=e.clientY;
    paint();
  });
  window.addEventListener("pointerup",e=>{
    if(!drag||drag.external||drag.pointer!==e.pointerId)return;
    const {node,tab}=drag;
    const drop=drag.active?destination(e.clientX,e.clientY):null;
    finish();
    if(drop?.args?.workspace&&tab){
      run(async()=>{
        const added=await workspace("pin",{id:tab});
        await readCapsule();
        toast(added?"已加入工作台":"已在工作台");
      });
    }else if(drop?.args?.onRack)run(()=>placeBook(node,drop.args));
    else if(drop?.args?.toCabinet)run(()=>assignBooks([node.id],drop.args.cabinet));
    else if(drop?.args?.workspace)addToWorkspace(node);
    else if(drop?.args)update(node,"move",drop.args);
    else if(drop?.mode==="invalid")toast(drop.label);
  });
  // Finder supplies the files only at drop time. Resolve the same target as
  // the preview, then import a copy at that exact sibling or child position.
  // Closed shadow trees retarget native events at the host. Resolve a
  // Finder drop once, inside the same tree as the actual destination.
  function listenDrop(type,fn){
    ui.addEventListener(type,fn);
    if(merged)document.addEventListener(type,e=>{if(e.target!==ui.host)fn(e)});
  }
  listenDrop("dragover",e=>{
    e.preventDefault();
    if((!ready&&!capsuleBridge)||!Array.from(e.dataTransfer.types).includes("Files"))return;
    if(!drag?.external){finish();hideMenu();drag={external:true}}
    drag.x=e.clientX;drag.y=e.clientY;
    paint();
    e.dataTransfer.dropEffect=preview?.args?"copy":"none";
  });
  listenDrop("dragleave",e=>{
    if(drag?.external&&!e.relatedTarget)finish();
  });
  listenDrop("drop",e=>{
    e.preventDefault();
    if(!drag?.external){finish();drag={external:true}}
    const drop=destination(e.clientX,e.clientY,e.composedPath()[0]);
    finish();
    if(!ready&&!drop?.args?.workspace){toast("请等待云端连接成功后再导入");return}
    if(!drop?.args)return;
    const items=Array.from(e.dataTransfer.items).filter(item=>item.kind==="file");
    const files=items.map(item=>{
      const entry=item.webkitGetAsEntry?.();
      return entry?.isDirectory?entry:item.getAsFile();
    }).filter(Boolean);
    const entries=files.length?files:Array.from(e.dataTransfer.files);
    if(drop.args.workspace)addLocalFiles(entries);
    else upload(entries,drop.args);
  });
  tree.addEventListener("lostpointercapture",finish);
  window.addEventListener("pointercancel",finish);
  window.addEventListener("blur",finish);
  window.addEventListener("keydown",e=>{if(e.key==="Escape")finish()});
}
