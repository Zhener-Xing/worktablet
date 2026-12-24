let countForTest=0;
const uploads=new Map();let fileCounter=Date.now();
api=async(action,args={})=>{
 if(action==="createCabinet")return {id:cabinets.size?"cab-other":"cab-test",name:args.name,revision:1};
 if(action==="renameCabinet")return {...args,revision:args.revision+1};
 if(action==="fileBooks"||action==="deleteCabinet")return {};
 if(action==="delete"){
   const root=nodes.get(args.id);
   if(!root||Array.from(nodes.values()).filter(n=>pathOf(n).includes(root)).length!==args.count)throw Error("invalid delete count");
   for(const n of nodes.values())if(pathOf(n).includes(root))uploads.delete(n.id);
   return {};
 }
 if(action==="shelf"){
   if(!args.ids.length||args.ids.some(id=>nodes.get(id)?.parent!==null))throw Error("invalid shelf request");
   return {};
 }
 if(action==="list")return {items:[["A",null],["B",null],["F","A"],["X","B"],["file","F"]].map(([id,parent],i)=>({id,parent,kind:id==="file"?"file":"folder",body:"",name:id,shelf:!parent,sortOrder:i,revision:1})),chunkSize:10000};
 if(action==="create"&&args.kind==="upload"){
  const n={...args,id:"local"+(++fileCounter),revision:1};
  uploads.set(n.id,n);return n;
 }
 if(action==="read")return {data:uploads.get(args.id).data};
 if(action==="part"){uploads.get(args.id).data=args.data;return {}}
 if(action==="finish")return {...uploads.get(args.id),kind:"file",shelf:uploads.get(args.id).parent===null};
 if(action==="create")return {...args,id:args.kind==="sticky"?"test"+(++countForTest):"item"+(++fileCounter),shelf:args.parent===null,body:"",revision:1};
 if(action==="save")return {...args,revision:args.revision+1};
 if(action==="move"){
   const s=children(args.parent).map(n=>n.id).filter(id=>id!==args.id);
   s.splice(args.anchor?s.indexOf(args.anchor)+(args.placement==="after"?1:0):s.length,0,args.id);
   return {...nodes.get(args.id),parent:args.parent,siblings:s,revision:args.revision+1};
 }
 throw Error(action);
};
window.refreshLibrary();
