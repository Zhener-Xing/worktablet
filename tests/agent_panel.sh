#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p build
root=$(mktemp -d "$PWD/build/agent-panel.XXXXXX")
mkdir -p "$root/daily" "$root/build"
cp -R agent "$root/"
cp -R daily/package.json daily/tools "$root/daily/"
swiftc -swift-version 5 -module-cache-path /tmp/zhixu-swift-module-cache agent/Knowledge.swift -o "$root/build/ZhixuKnowledge"
swift -module-cache-path /tmp/zhixu-swift-module-cache tests/agent_pdf_fixture.swift "$root/manual.pdf"
# Stub both transports, keeping the CLI, registry and confirmations intact.
cat > "$root/daily/tools/client.js" <<'JS'
exports.openClient = () => ({
  close(){},
  async api(action,args) {
    if(action !== "create" || args.name !== "测试数学") throw Error("unexpected mutation");
    return {name:args.name,id:"example",revision:1,shelf:1};
  }
});
JS
cat > "$root/agent/models.js" <<'JS'
export const transcribe = image => {
  if (image[0]!==255 || image[1]!==216) throw Error('unexpected scan');
  return '$$x^2$$';
};
export async function deepseek({messages,signal,onDelta,tools}) {
  if (messages[0].content.includes("任务规划器")) return {content:JSON.stringify({steps:[{kind:"compose",title:"整理示例"}]})};
  if (messages[0].content.includes("交付核验员")) return {content:'{"ok":true}'};
  const last = messages.at(-1);
  if (tools?.some(t=>t.function.name==="start_task") && /请整理示例|长任务暂停测试/.test(last.content)) {
    return {tool_calls:[{type:"function",id:"plan",function:{name:"start_task",arguments:JSON.stringify({skill:"study-notes"})}}]};
  }
  if(last.content.includes("长任务暂停测试")){
    await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  }
  if (last.content.includes("当前步骤")) return {content:"完成长任务"};
  if (last.role === "tool") {
    const result = JSON.parse(last.content);
    if (result.page===2) return {content:result.text};
    return {content:result.denied ? "已拒绝" : result.id==="example" ? "已创建测试书" : "未知结果"};
  }
  if (last.content.includes("回读扫描页")) {
    const id = last.content.match(/local-[a-f0-9]{24}/)?.[0];
    return {tool_calls:[{id:"read",type:"function",function:{name:'read_index',arguments:JSON.stringify({id,page:2})}}]};
  }
  if(!last.content.includes("分式示例") || !last.content.includes("frac")) throw Error("missing selection");
  if (last.content.includes("测试流式")) {
    const parts = ['**边写边排**\n\n$$\\frac{1}', '{2}$', '$\n\n', '生成结束'];
    for (const part of parts) {
      onDelta(part);
      await new Promise(resolve=>setTimeout(resolve,350));
    }
    return {content:parts.join('')};
  }
  if (last.content.includes("测试停止")) {
    onDelta('停止前的内容');
    await new Promise(resolve=>setTimeout(resolve,10000));
    return {content:"迟到的内容"};
  }
  onDelta('工具轮临时文字');
  return {tool_calls:[{id:"test",type:"function",function:{name:"create_book",arguments:'{"name":"测试数学","shelf":true}'}}]};
}
JS
swiftc -D ZHIXU_QA -swift-version 5 -target "$(uname -m)-apple-macos14.0" -module-cache-path /tmp/zhixu-swift-module-cache \
  notebook/desktop/{PetBubble,AgentRunner,QuestionSession,AgentChat,NoteDrop,SelectionCrop,CloudSession,DoubaoSelection,ScreenInk,BoxSelection,PhotoShelf}.swift tests/agent_panel.swift -o "$root/check"
"$root/check" "$root/manual.pdf"
