import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const bundled = fileURLToPath(new URL('../../MacOS/ZhixuKnowledge',import.meta.url));
const binary = existsSync(bundled) ? bundled : fileURLToPath(new URL('../build/ZhixuKnowledge',import.meta.url));

function invoke(args, signal, input) {
  signal.throwIfAborted();
  if (!existsSync(binary)) throw Error('缺少本机 PDF 和向量组件，请先运行 npm run build');
  return new Promise((resolve,reject) => {
    const child = execFile(binary,args,{
      signal,encoding:'buffer',maxBuffer:96*1024*1024,timeout:180000,
      env:{HOME:process.env.HOME}
    },(error,out,err)=>{
      if (signal.aborted) return reject(signal.reason);
      if (!error) return resolve(out);
      const reason = err.toString().trim();
      reject(Error(/^(PDF |无法打开 PDF|本地文本处理失败)/.test(reason) ? reason.slice(0,100) : '本机解析失败或超过单次处理上限'));
    });
    child.stdin.on('error',()=>{}); // Exit status is handled above.
    child.stdin.end(input);
  });
}

export async function extract(path,signal) {
  return JSON.parse(await invoke(['pages',path],signal));
}
export function render(path,page,signal) {
  return invoke(['render',path,String(page)],signal);
}
export async function embed(texts,signal) {
  if (!texts.length) return [];
  if (!existsSync(binary)) return texts.map(()=>({}));
  const rows = JSON.parse(await invoke(['embed'],signal,JSON.stringify(texts)));
  if (rows.length !== texts.length) throw Error('本机向量数量不匹配');
  return rows.map(({model,data})=>data ? {model,vector:Buffer.from(data,'base64')} : {});
}

export async function makePDF(title,text,signal) {
  const bytes=await invoke(['export'],signal,JSON.stringify({title,text}));
  if (bytes.subarray(0,5).toString()!=='%PDF-') throw Error('PDF 生成失败');
  return bytes;
}
