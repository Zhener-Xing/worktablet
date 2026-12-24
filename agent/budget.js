import { setTimeout as wait } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultDirectory } from './store.js';

export function configuredLimits(directory=defaultDirectory,overrides={}) {
  let config={};
  if (directory!==':memory:') {
    try { config=JSON.parse(readFileSync(join(directory,'budget.json'),'utf8')); }
    catch(error) { if(error.code!=='ENOENT') throw Error('任务预算文件 budget.json 不可用'); }
  }
  return limits({...config,...overrides});
}

export function limits(input={}) {
  const result={tokens:250000,requests:64,minutes:90,visionPages:200,...input};
  for(const key of ['tokens','requests','minutes','visionPages']) {
    if (!Number.isSafeInteger(result[key]) || result[key]<1) throw Error('预算须为正整数');
  }
  if (result.rates) for (const key of ['input','output','page']) {
    if (!Number.isFinite(result.rates[key]) || result.rates[key]<0) throw Error('单价配置无效');
  }
  if (result.yuan!==undefined && (!result.rates || !Number.isFinite(result.yuan) || result.yuan<=0))
    throw Error('费用预算需要配置单价和金额');
  return result;
}

export function metered(task,model,vision,checkpoint,event,check) {
  const u=task.usage, max=task.limits;
  let reserved=0,reservedCost=0;
  const priceFor=(input,output,pages)=>!max.rates?0:
    (input*max.rates.input+output*max.rates.output)/1e6+pages*max.rates.page;
  const cost=()=>priceFor(u.input,u.output,u.visionPages);
  function verify(tokens,price) {
    check();
    if (u.input+u.output+reserved+tokens>max.tokens || cost()+reservedCost+price>(max.yuan??Infinity))
      throw Error('达到任务 token 或费用预算');
  }
  return {
    async model(request) {
      const estimate=Math.ceil(Buffer.byteLength(JSON.stringify([request.messages,request.tools]))/2);
      const price=priceFor(estimate,8192,0);
      for (let attempt=0; ;attempt++) {
        verify(estimate+8192,price);
        if (u.requests>=max.requests) throw Error('达到任务请求次数预算');
        reserved+=estimate+8192;
        reservedCost+=price;
        u.requests++;
        checkpoint();
        const start=Date.now();
        let usage,answer;
        try {
          answer=await model({...request,onUsage:value=>{usage=value;}});
          return answer;
        } catch(error) {
          if (attempt || request.signal.aborted || !/连接失败|HTTP (429|50[0234])|ECONNRESET|ETIMEDOUT/.test(error.message)) throw error;
          request.onDelta?.(null);
          event('retry',{reason:'模型暂时不可用'});
        } finally {
          reserved-=estimate+8192;
          reservedCost-=price;
          const input=usage?.prompt_tokens??estimate;
          const output=usage?.completion_tokens??Math.ceil(Buffer.byteLength(JSON.stringify(answer??''))/2);
          if (!usage) u.estimated++;
          u.input+=input;
          u.output+=output;
          if (max.rates) u.cost=cost();
          event('model',{input,output,ms:Date.now()-start,ok:!!answer});
        }
        await wait(400,undefined,{signal:request.signal});
      }
    },
    async vision(bytes,signal) {
      verify(0,priceFor(0,0,1));
      if (u.visionPages>=max.visionPages) throw Error('达到识图预算');
      u.visionPages++;
      if(max.rates) u.cost=cost();
      checkpoint();
      return vision(bytes,signal);
    }
  };
}
