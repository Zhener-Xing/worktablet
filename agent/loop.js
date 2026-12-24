import { openClient } from '../daily/tools/client.js';
import { deepseek, transcribe } from './models.js';
import { definitions, executor, readonly } from './tools.js';
import { context, toolMessage, compact } from './context.js';
import { Knowledge } from './knowledge.js';
import { defaultDirectory } from './store.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export async function runAgent(input, {
  model = deepseek, vision = transcribe, api, approve = () => false,
  signal:external, maxSteps = 8, maxCalls = 12, directory=defaultDirectory,
  engine, progress, onDelta, workspace, exportDir, policy, pdfPath, visionAll=false, refresh=false
} = {}) {
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 32 ||
      !Number.isInteger(maxCalls) || maxCalls < 0 || maxCalls > 48) throw Error('执行预算无效');
  const timeout = new AbortController();
  const signal = external ? AbortSignal.any([external,timeout.signal]) : timeout.signal;
  signal.throwIfAborted();
  let timer = setTimeout(()=>timeout.abort(),180000).unref();
  const extendForIndexing = () => {
    clearTimeout(timer);
    timer = setTimeout(()=>timeout.abort(),3600000).unref();
  };
  const trace = [];
  let client;
  const library = api ?? ((action,args) => {
    client ??= openClient(undefined,signal);
    return client.api(action,args);
  });
  const knowledge = new Knowledge({api:library,approve,signal,vision,engine,directory,progress,extendForIndexing});

  try {
    let request = input;
    if (input.image) {
      const text = await vision(input.image,signal);
      // Recognition alone bypasses the language model to preserve exact TeX.
      if (!input.prompt?.trim()) return {answer:text,steps:0,trace};
      request = {...input,selections:[...(input.selections ?? []),{source:'用户所选图片',text}]};
    }
    if (pdfPath) {
      const source = await knowledge.local(pdfPath,{visionAll,refresh});
      trace.push({name:'index_documents',ids:[source.id],status:source.pending.length?'partial':'ok'});
      const status = source.name+' · '+source.pages+' 页'+(source.cached?'，已复用本机索引':'，已建立本机索引')+
        (source.pending.length?'，待识别 '+source.pending.length+' 页（'+source.pending.slice(0,20).join('、')+'）':'')+
        (source.chunks && !source.semanticChunks?'\n当前系统未提供句向量，已保留文字检索。':'')+
        (source.warnings?.length?'\n'+source.warnings.join('\n'):'');
      if (!input.prompt?.trim()) return {answer:status,source,trace,steps:0};
      request = {...request,currentDocument:JSON.stringify(source)};
    }
    if (typeof request.prompt!=='string' || !request.prompt.trim()) throw Error('请输入任务');
    const memories = knowledge.db || (directory!==':memory:' && existsSync(join(directory,'index.sqlite')))
      ? await knowledge.store.recall(request.prompt) : [];
    const messages = context(request,memories);
    const execute = executor({api:library,approve,signal,trace,knowledge,workspace,exportDir,policy,
      selections:(request.selections??[]).map(({source,text})=>({source,text}))});
    const tools=policy ? definitions.filter(t=>readonly.has(t.function.name) || t.function.name===policy.action) : definitions;
    const seen = new Set();
    for (let steps = 1; steps <= maxSteps; steps++) {
      signal.throwIfAborted();
      progress?.('DeepSeek 正在处理 · 第 '+steps+' 轮');
      compact(messages);
      const reply = await model({messages,tools,signal,onDelta});
      signal.throwIfAborted();
      const calls = reply?.tool_calls ?? [];
      if (!Array.isArray(calls)) throw Error('模型返回的工具调用无效');
      if (!calls.length) {
        if (typeof reply?.content !== 'string' || !reply.content.trim()) throw Error('模型没有返回答复');
        return {answer:reply.content.trim(),steps,trace};
      }
      // A tool round can start with a conversational preamble. Discard that
      // preview before showing any permissions or starting the next round.
      onDelta?.(null);
      if (steps === maxSteps || seen.size + calls.length > maxCalls) throw Error('达到本轮执行上限，已停止');
      // Validate the entire batch before any side effect. Each call gets one response.
      for (const call of calls) {
        if (call?.type !== 'function' || typeof call.id !== 'string' || !call.id || seen.has(call.id) ||
            typeof call.function?.name !== 'string' || typeof call.function.arguments !== 'string')
          throw Error('工具调用格式无效或调用 ID 重复');
        seen.add(call.id);
      }
      messages.push({role:'assistant',content:reply.content ?? null,tool_calls:calls});
      for (const call of calls) {
        const before=trace.length;
        const result=await execute(call);
        if (trace.length>before) policy?.record(trace.at(-1));
        messages.push(toolMessage(call.id,result));
      }
    }
  } catch (error) {
    const failure = signal.aborted ? Error(timeout.signal.aborted ? '任务超时' : '任务已取消') : error;
    failure.trace = trace;
    throw failure;
  } finally { clearTimeout(timer); knowledge.close(); client?.close(); }
}
