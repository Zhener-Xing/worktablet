extension WorkbenchApp {
    func testPages() async {
        func eval(_ js:String) async throws -> Any? {
            try await withCheckedThrowingContinuation { c in
                mainWebView.callAsyncJavaScript(js,arguments:[:],in:nil,in:shelfWorld) { r in c.resume(with:r) }
            }
        }
        func pause(_ ms:Int=200) async throws { try await Task.sleep(for:.milliseconds(ms)) }
        func mouse(_ panel:NSWindow,_ type:NSEvent.EventType,_ point:NSPoint){
            let event=NSEvent.mouseEvent(with:type,location:point,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:panel.windowNumber,context:nil,eventNumber:1,clickCount:1,pressure:1)!
            panel.sendEvent(event)
        }
        func moveSticky(_ panel:StickyPanel, to dest:NSPoint){
            let anchor=NSPoint(x:34,y:165)
            mouse(panel,.leftMouseDown,anchor)
            mouse(panel,.leftMouseDragged,NSPoint(x:anchor.x+dest.x-panel.frame.minX,y:anchor.y+dest.y-panel.frame.minY))
            mouse(panel,.leftMouseUp,anchor)
        }
        func moveRow(_ id:String,_ dest:String,_ fraction:Double) async throws {
            let points=try await eval("""
            const get=(id,r)=>{
              const item=ui.querySelector(id==='cab-test'?'[data-cabinet="cab-test"]':id==='cab-other'?'[data-rack="cab-other"] .rack-track':'[data-id="'+id+'"]');
              const b=item.getBoundingClientRect();
              return item.matches('.card')?[b.left+b.width*r,b.top+b.height*.5]:[b.left+66,b.top+b.height*r];
            };
            return [...get('\(id)',0.5),...get('\(dest)',\(fraction))];
            """) as! [Double]
            let p1=mainWebView.convert(NSPoint(x:points[0],y:points[1]),to:nil)
            let p2=mainWebView.convert(NSPoint(x:points[2],y:points[3]),to:nil)
            NSApp.activate(ignoringOtherApps:true);mainWindow.makeKeyAndOrderFront(nil);try await pause(250)
            mouse(mainWindow,.leftMouseDown,p1);try await pause(160)
            mouse(mainWindow,.leftMouseDragged,NSPoint(x:p1.x+12,y:p1.y));try await pause(140)
            for i in 1...4 {
                mouse(mainWindow,.leftMouseDragged,NSPoint(x:p2.x+CGFloat(i),y:p2.y))
                try await pause(55)
            }
            print("move",id,dest,try await eval("return ui.querySelector('.move-hint').textContent") as Any)
            mouse(mainWindow,.leftMouseUp,p2);try await pause(380);_=try await eval("await serial")
        }
        do {
            try await pause(2100)
            let screen=mainWindow.screen!.visibleFrame
            mainWindow.setFrame(NSRect(x:screen.minX+320,y:screen.minY+50,width:755,height:590),display:true)
            // WebKit suspends layout animations in an occluded test window.
            NSApp.activate(ignoringOtherApps:true)
            mainWindow.makeKeyAndOrderFront(nil)
            for _ in 0..<40 {
                if NSApp.isActive && mainWindow.occlusionState.contains(.visible) { break }
                try await pause(100)
            }
            try await pause()
            print("data",try await eval("return [ready,children(null).map(n=>n.id),capsuleError]") as Any)
            print("capsule geometry",try await eval("""
            const samples=Array.from({length:15},(_,i)=>({id:'test-'+i,kind:'note',name:'Demo '+i}));
            const start=glasses.getBoundingClientRect().left;
            capsuleFiles=samples;renderCapsule();setCapsuleOpen(true);
            await new Promise(resolve=>setTimeout(resolve,400));
            const rect=capsule.getBoundingClientRect(),lens=glasses.getBoundingClientRect();
            if(rect.width<75||Math.abs(rect.right-lens.left)>1||Math.abs(lens.left-start)>1||capsuleList.scrollWidth<=capsuleList.clientWidth)throw Error('strip geometry '+[rect.width,rect.right,lens.left,start]);
            if(!$('#capsule-list svg.attachment-icon'))throw Error('missing workbench icon');
            capsuleList.scrollLeft=55;
            if(!capsuleList.scrollLeft)throw Error('cannot scroll');
            glasses.click();
            await new Promise(resolve=>setTimeout(resolve,390));
            if(!capsule.inert||capsule.offsetWidth!==0)throw Error('collapse failed');
            await readCapsule();
            return [rect.width,rect.right,lens.left,start];
            """) as Any)
            displayPage(1);try await pause()
            _=try await eval("""
            window.dropFinder=async(row,r,names,label)=>{
              const transfer=new DataTransfer();
              names.forEach(name=>transfer.items.add(new File(["example"],name,{type:"application/pdf"})));
              const b=row.getBoundingClientRect();
              for(const type of ["dragover","drop"]){
                row.dispatchEvent(new DragEvent(type,{dataTransfer:transfer,clientX:b.left+36,clientY:b.top+r*b.height,bubbles:true,cancelable:true,composed:true}));
                if(type==="dragover"&&(!$('.move-hint').textContent.includes(label)||$('main[data-drop],aside[data-drop],#tree[data-drop]')))throw Error('wrong drag preview '+$('.move-hint').textContent);
              }
              await serial;
            };
            window.confirmTestDialog=async value=>{
              const d=$('dialog');
              if(!d.open)throw Error('expected dialog');
              if(value!==undefined)$('dialog input').value=value;
              const closed=new Promise(resolve=>d.addEventListener('close',resolve,{once:true}));
              d.close('ok');await closed;await Promise.resolve();await serial;
            };
            if($('#cabinets').textContent.includes('未分类')||$('#cabinets [data-icon=plus]'))throw Error('unexpected cabinet shortcut');
            const verifyBook=(name,cabinet,kind)=>{
              const n=Array.from(nodes.values()).find(b=>b.name===name);
              if(!n||n.parent!==null||n.cabinet!==cabinet||n.shelf||n.kind!==kind)throw Error('unexpected new book state '+name);
              const cover=$('#tree .card[data-id="'+n.id+'"]');
              if(!inLibrary||selected!==null||!shell.classList.contains('catalog')||!$('main').hidden||cabinetFilter!==(cabinet||'all')||!cover||cover.closest('.rack').dataset.rack!==(cabinet||''))throw Error('creation left catalog '+name);
              return cover;
            };
            if($('#new').textContent!=='新建书本')throw Error('wrong library action');
            $('#new').click();
            if($('dialog h2').textContent!=='新建书本')throw Error('wrong book dialog');
            await confirmTestDialog('馆内新书');
            const cover=verifyBook('馆内新书',null,'note');
            cover.click();
            if(selected!==cover.dataset.id||!$('#editor'))throw Error('explicit book open failed');
            $('#back').click();
            nodes.delete(cover.dataset.id);drawTrees();
            $('#root').click();
            const createCabinet=Array.from(ui.querySelectorAll('#menu button')).find(b=>b.textContent==='新建书柜');
            if(!createCabinet)throw Error('missing catalog menu action');
            createCabinet.click();await confirmTestDialog('课程资料');
            if(cabinetFilter!=='all'||!$('[data-rack="cab-test"] .rack-empty'))throw Error('empty cabinet');
            filterBooks('cab-test');
            $('#search').value='查不到的书';drawTrees();
            $('#root').click();
            Array.from(ui.querySelectorAll('#menu button')).find(b=>b.textContent==='新建书本').click();
            await confirmTestDialog('柜内新书');
            const newBook=verifyBook('柜内新书','cab-test','note');
            $('#folder').click();await confirmTestDialog('柜内目录');
            const folderBook=verifyBook('柜内目录','cab-test','folder');
            const count=nodes.size;
            await dropFinder($(".card"),.5,["横架本地.pdf"],"仅加入工作台");
            const localOnly=capsuleFiles.find(f=>f.name==="横架本地.pdf");
            if(!localOnly||localOnly.libraryId||nodes.size!==count)throw Error('catalog right drop');
            await workspace("remove",{id:localOnly.id});await readCapsule();
            await dropFinder($('[data-cabinet="cab-test"]'),.5,["柜内导入.pdf"],"导入到「课程资料」");
            const imported=verifyBook('柜内导入.pdf','cab-test','file');
            imported.querySelector('.book-more').click();$('#menu .danger').click();
            if(!$('dialog').open||!$('dialog p').textContent.includes('访达'))throw Error('missing file confirmation');
            $('dialog .primary').click();
            await new Promise(resolve=>setTimeout(resolve,100));await serial;
            if(nodes.has(imported.dataset.id)||uploads.has(imported.dataset.id)||imported.isConnected||cabinetFilter!=='cab-test')throw Error('catalog file deletion failed');
            for(const b of [newBook,folderBook])nodes.delete(b.dataset.id);
            filterBooks('all');
            const rail=$('#cabinets').getBoundingClientRect(),tile=$('.card').getBoundingClientRect();
            if(!rail.width||rail.right>tile.left||tile.right>innerWidth)throw Error('catalog layout');
            """)
            try await moveRow("A","cab-test",0.5)
            _=try await eval("""
            if(nodes.get('A').cabinet!=='cab-test'||nodes.get('F').parent!=='A'||!nodes.get('A').shelf)throw Error('cabinet drop');
            $('#cabinet-list .cabinet-filter').click();
            if(ui.querySelectorAll('.card').length!==1||$('.card').dataset.id!=='A')throw Error('filter');
            $('#search').value='file';drawTrees();
            if($('.card')?.dataset.id!=='A')throw Error('search within cabinet');
            $('.cabinet-more').click();$('#menu button').click();await confirmTestDialog('毕业设计');
            if(!$('#cabinet-list').textContent.includes('毕业设计'))throw Error('rename');
            $('#cabinet-filters button').click();
            $('#tree [data-id="A"] .book-more').click();
            Array.from(ui.querySelectorAll('#menu button')).find(b=>b.textContent==='移出书柜').click();
            await serial;
            if(nodes.get('A').cabinet||ui.querySelectorAll('.card').length!==2)throw Error('remove from cabinet');
            $('#select').click();
            for(const id of ['A','B'])$('#tree [data-id="'+id+'"]').click();
            $('#file-books').click();
            if($('dialog select').textContent.includes('未分类'))throw Error('unexpected cabinet option');
            $('dialog select').value='cab-test';await confirmTestDialog();
            if(!children(null).every(n=>n.cabinet==='cab-test'))throw Error('batch');
            const [a,b]=Array.from(ui.querySelectorAll('.card'),t=>t.getBoundingClientRect());
            if(a.bottom!==b.bottom||a.right>=b.left)throw Error('books not on one shelf');
            """)
            try await moveRow("A","B",0.8)
            _=try await eval("""
            if(children(null).map(b=>b.id).join()!=='B,A')throw Error('rack order');
            $('#root').click();$('#menu button').click();await confirmTestDialog('设计参考');
            """)
            try await moveRow("A","cab-other",0.5)
            _=try await eval("""
            if(nodes.get('A').cabinet!=='cab-other'||nodes.get('B').cabinet!=='cab-test')throw Error('empty shelf drop');
            const tree=$('#tree');
            tree.scrollTop=(tree.scrollHeight-tree.clientHeight)/2;
            for(const item of tree.querySelectorAll('.card')){
              const r=item.getBoundingClientRect();
              if(ui.elementFromPoint(r.left+r.width/2,r.top+r.height/2)?.closest('.card')!==item)throw Error('test drag outside viewport');
            }
            """)
            try await moveRow("B","A",0.78)
            _=try await eval("""
            if(!children(null).every(b=>b.cabinet==='cab-other'&&b.shelf)||children(null).map(b=>b.id).join()!=='A,B'||nodes.get('F').parent!=='A')throw Error('cross rack drop');
            const extra=Array.from({length:12},(_,i)=>'extra-'+i);
            const names=['模拟电路','设计史','大学物理实验指导手册','信号与系统','计算机网络','算法导论','素描','文学选读','电路基础','电磁学','项目笔记','线性代数'];
            extra.forEach((id,i)=>nodes.set(id,{id,parent:null,cabinet:'cab-other',name:names[i],kind:'note',shelf:i%3===0,revision:1}));
            filterBooks('cab-other');
            const track=$('[data-rack="cab-other"] .rack-track');
            const tiers=()=>new Set(Array.from(track.children,b=>b.offsetTop)).size;
            const first=track.firstChild.getBoundingClientRect();
            if(first.width>100||first.height>135||tiers()<2||track.scrollWidth>track.clientWidth)throw Error('cabinet not wrapping');
            const previous=tiers();
            track.style.width='275px';
            if(tiers()<=previous||track.scrollWidth>track.clientWidth)throw Error('cabinet resize');
            track.style.width='';
            const next=Array.from(track.children).find(b=>b.offsetTop!==track.firstChild.offsetTop);
            window.secondTier=next.dataset.id;
            if(next.getBoundingClientRect().bottom>$('#tree').getBoundingClientRect().bottom)throw Error('second tier outside viewport');
            """)
            if let file=ProcessInfo.processInfo.environment["ZHIXU_QA_RACK_IMAGE"] {
                try await pause()
                let image=try await mainWebView.takeSnapshot(configuration:nil)
                try NSBitmapImageRep(data:image.tiffRepresentation!)?.representation(using:.png,properties:[:])?.write(to:URL(fileURLWithPath:file))
            }
            let secondTier=try await eval("return window.secondTier") as! String
            try await moveRow("A",secondTier,0.8)
            _=try await eval("""
            const ids=children(null).map(n=>n.id);
            if(ids.indexOf('A')!==ids.indexOf(window.secondTier)+1||nodes.get('F').parent!=='A'||nodes.get('A').cabinet!=='cab-other')throw Error('cross tier reorder');
            for(let i=0;i<12;i++)nodes.delete('extra-'+i);
            drawTrees();
            $('[data-cabinet="cab-other"] .cabinet-more').click();$('#menu .danger').click();await confirmTestDialog();
            $('#cabinet-list .cabinet-filter').click();
            $('.cabinet-more').click();$('#menu .danger').click();await confirmTestDialog();
            if(cabinetFilter!=='all'||ui.querySelectorAll('.card').length!==2)throw Error('expected all books');
            if(cabinets.size||children(null).length!==2||children(null).some(n=>n.cabinet||!n.shelf))throw Error('lost book');
            """)
            displayPage(0);try await pause()
            _=try await eval("$('#root').click();if($('#menu').textContent.includes('新建书柜')||$('#new').textContent!=='新建 Note')throw Error('incorrect shelf actions');hideMenu()")
            print("PASS library book creation, import, cabinet retention, explicit open and shelf actions")
            print("PASS cabinet creation, multi-tier shelves, resize, cross-tier reorder, empty and cross-shelf drop, search, rename, batch and safe removal")
            try await moveRow("F","B",0.5)
            guard try await eval("return nodes.get('F').parent==='B' && nodes.get('file').parent==='F'") as? Bool == true else {exit(10)}
            try await moveRow("F","X",0.14)
            guard try await eval("return children('B').map(n=>n.id).join(',')==='F,X'") as? Bool == true else {exit(11)}
            try await moveRow("B","F",0.5)
            guard try await eval("return nodes.get('B').parent===null") as? Bool == true else {exit(12)}
            _=try await eval("$('#sticky').click(); await serial")
            try await pause(400)
            guard let panel=stickies.panels["test1"] else {print("no sticky");exit(2)}
            print("start",panel.isVisible,panel.frame)
            panel.editor.insertText("测试：云端便签",replacementRange:NSRange(location:0,length:0))
            moveSticky(panel,to:NSPoint(x:screen.minX+30,y:screen.minY+140))
            try await pause(600)
            print("outside",panel.frame, panel.desktopOrigin as Any,try await eval("return [nodes.get('test1').body,nodes.get('test1').pos.x,dirty.size]") as Any)
            guard !mainWindow.frame.intersects(panel.frame),panel.desktopOrigin != nil else {exit(3)}
            let before=panel.frame
            mainWindow.setFrameOrigin(NSPoint(x:mainWindow.frame.minX+25,y:mainWindow.frame.minY+25))
            try await pause()
            guard before==panel.frame else {exit(4)}
            showLibrary(nil);try await pause()
            guard panel.isVisible else {exit(5)}
            showShelf(nil);NSApp.activate(ignoringOtherApps:true);try await pause(400)
            _=try await eval("$('#sticky').click(); await serial")
            try await pause()
            _=try await eval("$('#toggle-sticky').click()")
            try await pause()
            guard stickies.panels.count==2,stickies.panels.values.allSatisfy({!$0.isVisible}) else {exit(6)}
            _=try await eval("$('#toggle-sticky').click()")
            try await pause()
            guard stickies.panels.values.allSatisfy({$0.isVisible}) else {print("visibility",NSApp.isActive,mainWindow.isVisible,try await eval("return [stickyVisible,inLibrary]") as Any);exit(7)}
            moveSticky(panel,to:NSPoint(x:mainWindow.frame.minX+40,y:mainWindow.frame.minY+70))
            try await pause()
            guard panel.desktopOrigin==nil else {exit(8)}
            let inside=panel.frame
            mainWindow.setFrameOrigin(NSPoint(x:mainWindow.frame.minX+22,y:mainWindow.frame.minY))
            try await pause()
            guard panel.frame.minX==inside.minX+22 else {exit(9)}
            print("PASS sticky drag out, follow, toggle, reattach")
            print("menu and external file placement", try await eval("""
            $('#toggle-sticky').click();
            actions({preventDefault(){},clientX:60,clientY:280},nodes.get('F'));
            const w=$('#menu').getBoundingClientRect().width;
            if(w>180||$('#menu').scrollWidth>$('#menu').clientWidth)throw Error("menu width "+w);
            hideMenu();
            choose("F");await serial;
            const before=JSON.stringify([...nodes]),oldApi=api;
            let calls=0;
            api=async()=>{calls++;throw Error('local drop attempted a cloud request')};
            try{
              await dropFinder($("main"),.5,["right.pdf","right.docx"],"仅加入工作台");
              await dropFinder($("main header"),.5,["top.pptx"],"仅加入工作台");
              const dir={isDirectory:true,name:"local folder",createReader(){let sent=false;return {readEntries(cb){cb(sent?[]:[new File(["kept"],"local.txt")]);sent=true}}}};
              await addLocalFiles([dir]);
            }finally{api=oldApi}
            if(calls||before!==JSON.stringify([...nodes])||selected!=="F")throw Error('right drop changed library');
            const local=capsuleFiles.filter(f=>!f.shelfOnly);
            if(local.length!==4||local.some(f=>f.libraryId)||local.map(f=>f.name).join()!=="right.pdf,right.docx,top.pptx,local.txt")throw Error('local workbench files missing '+$('#toast').textContent);
            for(const file of local)await workspace("remove",{id:file.id});
            await readCapsule();
            await dropFinder($("#tree"),.96,["独立.pdf"],"独立成书");
            if(!children(null).some(n=>n.name==="独立.pdf"))throw Error('missing new book on left');
            const leftRow=()=>$('#tree [data-id="F"]');
            await dropFinder(leftRow(),.9,["first.pdf","second.docx"],"之后");
            if(children("B").map(n=>n.name).join(",")!=="F,first.pdf,second.docx,X")throw Error("wrong after order");
            await dropFinder(leftRow(),.1,["before.pptx"],"之前");
            if(children("B")[0].name!=="before.pptx")throw Error("wrong before order");
            choose("F");
            await dropFinder(leftRow(),.5,["inside.pdf"],"导入到「F」");
            if(children("F").at(-1).name!=="inside.pdf")throw Error("wrong parent");
            const dir={name:"import-folder",isDirectory:true,createReader:()=>{let done=false;return {readEntries:cb=>{cb(done?[]:[new File(["test"],"inside.txt")]);done=true}}}};
            await upload([dir],{parent:"F"});
            const folder=children("F").at(-1);
            if(folder.name!=="import-folder"||children(folder.id)[0].name!=="inside.txt")throw Error("nested folder");
            return [w,children("B").map(n=>n.name),children("F").map(n=>n.name)];
            """) as Any)
            print("PASS Finder left book, before/after and child import, right local-only with no library calls, no pane highlight")
            let points=try await eval("""
            const sample=nodes.get('X');
            Object.assign(sample,{kind:'note',name:'试验 <Note>',body:'第一行\\n第二行 <test>'});
            choose('X');await serial;
            window.assertShelfTab=id=>{
              const tabs=document.querySelectorAll('.tab-switch');
              if(tabs.length!==1||tabs[0].dataset.viewId!=='library-'+id||tabs[0].getAttribute('aria-selected')!=='true'||
                 !tabs[0].offsetWidth||document.querySelector('#workspace-tabs').dataset.libraryId!==id)throw Error('expected only shelf tab '+id);
            };
            window.assertShelfTab('X');
            if(capsuleFiles.some(f=>!f.shelfOnly))throw Error('ordinary note pinned');
            if(!document.querySelector('#qa-toggle')||!document.querySelector('#box-toggle')||!document.querySelector('#float-current-file'))throw Error('missing tools');
            const selection=window.getSelection(),range=document.createRange();
            range.selectNodeContents(document.getElementById('editor'));selection.removeAllRanges();selection.addRange(range);
            if(selection.isCollapsed)throw Error('selection test setup failed');
            const rect=selector=>{const b=($(selector)||document.querySelector(selector)).getBoundingClientRect();return [b.left+b.width/2,b.top+b.height/2]};
            return [...rect('#linked-title'),...rect('#glasses')];
            """) as! [Double]
            let src=mainWebView.convert(NSPoint(x:points[0],y:points[1]),to:nil)
            let dest=mainWebView.convert(NSPoint(x:points[2],y:points[3]),to:nil)
            mouse(mainWindow,.leftMouseDown,src);try await pause(60)
            mouse(mainWindow,.leftMouseDragged,NSPoint(x:src.x+10,y:src.y));try await pause(150)
            for i in 1...4 {
                mouse(mainWindow,.leftMouseDragged,NSPoint(x:dest.x+CGFloat(i),y:dest.y))
                try await pause(55)
            }
            print("hint",try await eval("return $('.move-hint').textContent") as Any)
            mouse(mainWindow,.leftMouseUp,dest);try await pause(500)
            print("after",try await eval("await serial;return [capsuleFiles.filter(f=>!f.shelfOnly).map(f=>f.name),$('#toast').textContent]") as Any)
            guard try await eval("""
            if(!capsuleFiles.some(f=>f.libraryId==='X'&&!f.shelfOnly))throw Error('drop failed');
            if(!window.getSelection().isCollapsed||document.body.classList.contains('shelf-dragging'))throw Error('text selected by drag');
            if(!document.querySelector('[data-view-id="library-X"][aria-selected=true]'))throw Error('no tab after pin');
            const other=children("F").find(n=>n.name==="inside.pdf");
            choose(other.id);await serial;
            window.assertShelfTab(other.id);
            if(capsuleFiles.filter(f=>!f.shelfOnly).length!==1||!capsuleFiles.find(f=>f.libraryId==='X'&&!f.shelfOnly))throw Error('shelf changed workbench');
            choose("X");await serial;
            await addToWorkspace(nodes.get("X"));
            if($('#toast').textContent!=='已在工作台'||glasses.getAttribute('aria-label')!=='工作台')throw Error('workbench label');
            window.anchorX=glasses.getBoundingClientRect().x;
            glasses.click();await serial;
            return !capsule.inert&&capsuleFiles.filter(f=>!f.shelfOnly).length===1&&$('#capsule-list .open-item').title==='试验 <Note>'&&nodes.get('X').parent==='B';
            """) as? Bool == true else {exit(28)}
            try await pause(430)
            guard try await eval("""
            const strip=capsule.getBoundingClientRect(),lens=glasses.getBoundingClientRect();
            if(strip.width<72||Math.abs(strip.right-lens.left)>1||Math.abs(lens.left-anchorX)>1)throw Error('bad roll-out '+[strip.width,strip.right,lens.left,anchorX]);
            if(!$('#capsule-list svg.attachment-icon'))throw Error('missing workbench icon');
            if(document.querySelector('#document-mode').getBoundingClientRect().right>strip.left)throw Error('strip covers editor tools');
            $('#capsule-list .open-item').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
            if($('#menu button').textContent!=='移出工作台')throw Error('missing removal');
            $('#menu').hidden=true;
            $('#capsule-list .open-item').click();await serial;
            return true;
            """) as? Bool == true, pageNavigation.selection==0 else {exit(13)}
            func workspace(_ js:String) async throws -> Any? {
                try await withCheckedThrowingContinuation { c in
                    mainWebView.callAsyncJavaScript(js,arguments:[:],in:nil,in:.page) { r in c.resume(with:r) }
                }
            }
            _=try await workspace("""
            const gesture=window.zhixuTextGesture;
            const title=document.getElementById('linked-title'),range=document.createRange();
            range.selectNodeContents(title);
            const {left:l,right:r,top:t,bottom:b}=range.getBoundingClientRect();
            const info=gesture.selectionLayout({left:l-3,top:t-3,right:r+3,bottom:b+3});
            if(!info?.rects.some(([x,y,u,v])=>x<=l&&y<=t&&u>=r&&v>=b) || 'text' in info)throw Error('linked title geometry');
            """)
            print("PASS linked title crop coordinates")
            for id in ["box-toggle","qa-toggle"] {
                _=try await workspace("document.getElementById('\(id)').click()")
                try await pause()
                guard try await workspace("return document.getElementById('\(id)').getAttribute('aria-pressed')==='true'") as? Bool == true else {exit(24)}
                _=try await workspace("document.getElementById('\(id)').click()")
                try await pause()
            }
            print("toolbar",try await eval("""
            const rect=e=>{const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height].join(' ')};
            if(!document.querySelector('.document-header').getBoundingClientRect().width||document.querySelector('#file-toggle').offsetWidth)throw Error('double capsule');
            if(document.querySelector('#document-mode').getBoundingClientRect().right>glasses.getBoundingClientRect().left)throw Error('overlap');
            return [rect($('#path')),rect(document.querySelector('#box-toggle')),rect(glasses),rect($('#status')),rect(document.querySelector('#editor'))];
            """) as Any)
            guard photos.page=="library-X" else {print("photo",photos.page as Any);exit(25)}
            guard try await workspace("""
            const editor=document.getElementById('editor');
            if(!editor.innerText.includes('第二行 <test>'))return false;
            document.getElementById('document-mode').click();
            editor.innerText='从工作台编辑';
            editor.dispatchEvent(new Event('input',{bubbles:true}));
            document.getElementById('document-mode').click();
            return true;
            """) as? Bool == true else {exit(14)}
            try await pause(500)
            guard try await eval("await serial;return nodes.get('X').body==='从工作台编辑'") as? Bool == true else {exit(15)}
            displayPage(0);try await pause()
            print("send files",try await eval("""
            const note=nodes.get('X');
            note.body='书架改动';changed(note);await run(save);await serial;
            await addToWorkspace(children('F').find(n=>n.name==='inside.pdf'));
            const t=new DataTransfer();
            t.items.add(new File(['测试'],'拖入.txt',{type:'text/plain'}));
            const sizeBefore=nodes.size;
            const box=glasses.getBoundingClientRect();
            for(const type of ['dragover','drop'])glasses.dispatchEvent(new DragEvent(type,{dataTransfer:t,clientX:box.x+12,clientY:box.y+10,bubbles:true,cancelable:true}));
            await serial;
            if(nodes.size!==sizeBefore||!capsuleFiles.some(f=>f.name==='拖入.txt'&&!f.libraryId))throw Error('glasses uploaded a local file');
            return [capsuleFiles.filter(f=>!f.shelfOnly).map(f=>f.name),$('#toast').textContent];
            """) as Any)
            _=try await eval("""
            const buttons=()=>Array.from(document.querySelectorAll('.tab-switch'),button=>button.dataset.viewId);
            const pinned=()=>capsuleFiles.filter(f=>!f.shelfOnly).map(f=>f.id).sort().join(',');
            const before=pinned();
            if(buttons().length!==3)throw Error('expected three workbench tabs before switching');
            const clickShelf=async id=>{
              $('#tree [data-id="'+id+'"]').click();await serial;
              window.assertShelfTab(id);
              if(pinned()!==before)throw Error('workbench list changed on shelf click');
            };
            const sample={...nodes.get('X'),id:'shelf-only',name:'普通书架文档',body:'临时正文'};
            nodes.set(sample.id,sample);drawTrees();
            await clickShelf(sample.id);
            if(document.getElementById('editor').textContent!==sample.body)throw Error('stale content');
            const reopen=async id=>{await workspace('open',{id})};
            await reopen('library-X');
            const other=capsuleFiles.find(f=>f.name==='拖入.txt');
            await reopen(other.id);
            if(buttons().join(',')!=='library-X,'+other.id)throw Error('workbench tabs cannot accumulate');
            await clickShelf('X');
            await clickShelf(sample.id);
            document.querySelector('.tab-close').click();await serial;await readCapsule();
            if(document.querySelector('.tab-switch')||pinned()!==before)throw Error('closing shelf tab changed membership');
            await clickShelf('X');
            """)
            print("PASS multiple workbench tabs to one shelf tab, no changes to membership, reopen and close")
            guard try await workspace("""
            const get=id=>document.getElementById(id);
            const list=await workspaceCapsule({action:'list'});
            if(list.length!==3||get('editor').textContent!=='书架改动')return false;
            await workspaceCapsule({action:'open',id:list.find(f=>f.name==='拖入.txt').id});
            return true;
            """) as? Bool == true else {exit(16)}
            try await pause(300)
            guard try await workspace("return document.getElementById('file-view').textContent.includes('测试')") as? Bool == true else {exit(17)}
            displayPage(0)
            loadWorkspace(mainWebView,workspaceURL)
            try await pause(1000)
            guard try await workspace("return (await workspaceCapsule({action:'list'})).length===3") as? Bool == true else {exit(18)}
            _=try await workspace("document.getElementById('float-current-file').click()")
            try await pause(1100)
            guard let floating=views.values.first, isFileWindow(floating.url) else {exit(19)}
            print("floating",floating.url as Any)
            guard try await floating.evaluateJavaScript("document.getElementById('file-view').textContent.includes('测试')") as? Bool == true else {exit(20)}
            _=try await workspace("""
            const list=await workspaceCapsule({action:'list'});
            await workspaceCapsule({action:'remove',id:list.find(f=>f.kind==='note').id});
            """)
            displayPage(0);try await pause(500)
            guard try await eval("await serial;await window.refreshCapsule();return capsuleFiles.filter(f=>!f.shelfOnly).length===2") as? Bool == true else {exit(21)}
            let doc=try await workspace("""
            const xml='<document><body><p><r><t>WORKBENCH-TEST</t></r></p></body></document>';
            return btoa(String.fromCharCode(...fflate.zipSync({'word/document.xml':fflate.strToU8(xml)})));
            """) as! String
            _=try await eval(#"""
                const ops = 'BT /F 20 Tf 40 210 Td (TEST WORD NEXT) Tj ET';
                const objects = ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
                  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 280] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>',
                  '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>','<< /Length '+ops.length+' >>\nstream\n'+ops+'\nendstream'];
                let src='%PDF-1.4\n', xref='xref\n0 6\n0000000000 65535 f \n';
                objects.forEach((o,i)=>{xref+=String(src.length).padStart(10,'0')+' 00000 n \n';src+=(i+1)+' 0 obj\n'+o+'\nendobj\n'});
                src+=xref+'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+src.length+'\n%%EOF';
            const pdf=new File([src],"sample.pdf",{type:"application/pdf"});
            const doc=new File([Uint8Array.from(atob("\#(doc)"),c=>c.charCodeAt(0))],"sample.docx");
            const folder=await importEntry({name:"batch",isDirectory:true,createReader(){let done=false;return {readEntries(cb){cb(done?[]:[doc,pdf]);done=true}}}},{parent:"B"});
            transfer="";
            await addToWorkspace(folder);
            await addToWorkspace(folder);
            """#)
            displayPage(0)
            _=try await workspace("""
            const list=await workspaceCapsule({action:"list"});
            if(list.length!==4)throw Error("folder duplicates");
            await workspaceCapsule({action:"open",id:list.find(f=>f.name==='sample.docx').id});
            """)
            try await pause(400)
            guard try await workspace("return document.querySelector('.word-preview')?.textContent.includes('WORKBENCH-TEST')") as? Bool == true else {exit(22)}
            _=try await workspace("""
            const list=await workspaceCapsule({action:"list"});
            await workspaceCapsule({action:"open",id:list.find(f=>f.name==='sample.pdf').id});
            """)
            for _ in 0..<20 {
                if try await workspace("return !!document.querySelector('.pdf-sheet canvas')") as? Bool == true {break}
                try await pause()
            }
            guard try await workspace("return !!document.querySelector('.pdf-sheet canvas')") as? Bool == true else {print(try await workspace("return document.getElementById('file-view').innerText") as Any);exit(23)}
            guard let agent = questions.workspace else { exit(70) }
            let workspaceState = await agent("get_workspace",[:])
            guard let pdfID = workspaceState["activeId"] as? String,
                  let tabs = workspaceState["tabs"] as? [[String:Any]],
                  tabs.contains(where: { $0["name"] as? String == "sample.pdf" }) else { print(workspaceState); exit(71) }
            let opened = await agent("open_document",["id":pdfID,"source":"workspace"])
            let jump = await agent("navigate_page",["page":1,"id":pdfID])
            let invalid = await agent("navigate_page",["page":500,"id":pdfID])
            guard opened["opened"] as? Bool == true,jump["page"] as? Int == 1,invalid["error"] != nil else {
                print(opened,jump,invalid);exit(72)
            }
            print("PASS Agent workspace, open, PDF navigation and out of range")
            _=try await eval("""
            await readCapsule();
            const pinned=capsuleFiles.find(f=>f.name==='sample.pdf');
            if(!await workspace("unpin",{id:pinned.id}))throw Error("unpin");
            await readCapsule();
            if(!capsuleFiles.find(f=>f.id===pinned.id)?.shelfOnly)throw Error("not unpinned");
            if(!document.querySelector('.pdf-sheet canvas'))throw Error("lost original");
            """)
            displayPage(1);try await pause()
            guard try await eval("return inLibrary&&shell.classList.contains('catalog')") as? Bool == true else {exit(26)}
            displayPage(0);try await pause()
            guard try await eval("return !inLibrary&&document.querySelector('.document-tabs').offsetWidth>0") as? Bool == true else {exit(27)}
            mainWindow.setContentSize(NSSize(width:700,height:540));try await pause()
            _=try await eval("glasses.click();await serial;")
            try await pause(440)
            _=try await eval("""
            if(capsuleList.scrollWidth<=capsuleList.clientWidth)throw Error('expected overflow in small window');
            capsuleList.scrollLeft=40;
            if(!capsuleList.scrollLeft)throw Error('cannot scroll');
            if(document.querySelector('#float-current-file').getBoundingClientRect().right>capsule.getBoundingClientRect().left)throw Error('tools covered');
            glasses.click();
            """)
            try await pause(340)
            guard try await eval("return capsule.inert&&capsule.offsetWidth===0") as? Bool == true else {exit(29)}
            _=try await eval("""
            const n={...nodes.get("X"),id:"clear-note",kind:"note",name:"撤销测试",body:"清空前的正文"};
            nodes.set(n.id,n);await addToWorkspace(n);
            """)
            let name="2026-12-22T12-00-00-000Z-00000000-0000-0000-0000-000000000001.jpg"
            let copy=photos.store.appendingPathComponent(name)
            let unrelated=photos.store.appendingPathComponent("untouched.jpg")
            try Data([4]).write(to:unrelated)
            try Data([1,2,3]).write(to:copy)
            try photos.persist(name,PhotoShelf.Placement(page:"other-page",rect:.zero,received:1))
            guard try await eval("""
            glasses.click();await serial;
            $('#capsule-clear').click();await serial;
            if(!capsuleFiles.every(f=>f.shelfOnly)||document.querySelector('.workspace-tab')||!document.querySelector('.pdf-sheet canvas'))throw Error('clear failed');
            if(!capsuleFiles.find(f=>f.libraryId==='clear-note')?.shelfOnly)throw Error('note missing');
            return !$('#clear-result').hidden&&$('#clear-result button').getBoundingClientRect().width>0;
            """) as? Bool == true, photos.placements.isEmpty,FileManager.default.fileExists(atPath:unrelated.path),!FileManager.default.fileExists(atPath:copy.path) else {exit(30)}
            guard try await eval("""
            $('#clear-result button').click();await serial;
            if(capsuleFiles.filter(f=>!f.shelfOnly).length!==4||!document.querySelector('.workspace-tab'))return false;
            choose("clear-note");await serial;
            return document.getElementById('editor').textContent==="清空前的正文";
            """) as? Bool == true, photos.placements[name]?.page=="other-page",FileManager.default.fileExists(atPath:copy.path) else {exit(31)}
            _=try await eval("""
            const ordinary={...nodes.get("clear-note"),id:"shelf-reload",name:"重载测试",body:"普通书架文档内容"};
            nodes.set(ordinary.id,ordinary);
            choose(ordinary.id);await serial;
            """)
            loadWorkspace(mainWebView,workspaceURL)
            try await pause(1100)
            guard try await eval("""
            await serial;await readCapsule();
            const tabs=document.querySelectorAll('.tab-switch');
            return tabs.length===1&&tabs[0].dataset.viewId==="library-shelf-reload"&&
              tabs[0].getAttribute('aria-selected')==='true'&&document.getElementById('editor').textContent==="普通书架文档内容"&&
              capsuleFiles.filter(f=>!f.shelfOnly).length===4;
            """) as? Bool == true else {exit(32)}
            print("PASS title drag without text selection, shelf tab switching, clear and undo with photo")
            print("PASS capsule roll left, stable button, icons, context menu, scrolling, collapse")
            print("PASS folder, DOCX and PDF previews, shelf navigation and unpin")
            NSApp.activate(ignoringOtherApps:true);mainWindow.makeKeyAndOrderFront(nil);try await pause()
            _=try await eval("""
            await upload([new File(['isolated test'], '外部文件.pdf',{type:'application/pdf'})],{parent:null});
            await serial;
            window.deleteTestId=selected;
            if(nodes.get(selected)?.kind!=='file'||document.querySelector('#workspace-tabs').dataset.libraryId!==selected)throw Error('missing active imported file');
            """)
            _=try await workspace("document.querySelector('#box-toggle').click()")
            try await pause()
            guard questions.ink.box != nil else {print("box mode not active");exit(33)}
            func clickControl(_ selector:String) async throws {
                let xy=try await eval("const r=$('\(selector)').getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]") as! [Double]
                let point=mainWebView.convert(NSPoint(x:xy[0],y:xy[1]),to:nil)
                for type in [NSEvent.EventType.leftMouseDown,.leftMouseUp] {
                    let event=NSEvent.mouseEvent(with:type,location:point,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:mainWindow.windowNumber,context:nil,eventNumber:1,clickCount:1,pressure:1)!
                    NSApp.sendEvent(event)
                    try await pause(80)
                }
                try await pause(200)
            }
            for confirm in [false,true] {
                _=try await eval("$('#more').click()")
                try await pause()
                try await clickControl("#menu .danger")
                guard try await eval("return $('dialog').open") as? Bool == true,questions.ink.controlsWindow === mainWindow else {print("delete prompt blocked");exit(34)}
                try await clickControl(confirm ? "dialog .primary" : "dialog button[type=button]")
                guard try await eval("await serial;return !$('dialog').open && nodes.has(window.deleteTestId)") as? Bool == !confirm,questions.ink.controlsWindow == nil,questions.ink.box != nil else {print("box captured confirmation");exit(35)}
            }
            _=try await workspace("document.querySelector('#box-toggle').click()")
            _=try await eval("""
            await serial;await readCapsule();
            if(nodes.has(window.deleteTestId)||uploads.has(window.deleteTestId)||capsuleFiles.some(f=>f.libraryId===window.deleteTestId)||capsuleFiles.filter(f=>!f.shelfOnly).length!==4||
               document.querySelector('#workspace-tabs').dataset.libraryId===window.deleteTestId||
               document.querySelector('[data-file-page="library-'+window.deleteTestId+'"]'))throw Error('deleted file remained open');
            """)
            print("PASS imported book deletion, cancel and confirm while boxing, linked preview cleanup")
            print("PASS drop to glasses, open, Note sync, Finder, dedup, file bytes, reload, floating, removal")
            exit(0)
        }catch{print(error as NSError);exit(1)}
    }
}
