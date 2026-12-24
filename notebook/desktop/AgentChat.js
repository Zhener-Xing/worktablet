// markdown-it escapes raw HTML. Keep links inert and never fetch remote images.
md.renderer.rules.link_open = (tokens,i) => '<span class="link" title="'+md.utils.escapeHtml(tokens[i].attrGet('href') || '')+'">';
md.renderer.rules.link_close = () => '</span>';
md.renderer.rules.tex = (tokens,i,options,env) => {
  const raw = tokens[i].content;
  if (env.math.has(raw)) return env.math.get(raw);
  const [open,close] = delimiters.find(([open]) => raw.startsWith(open));
  const displayMode = open === '$$' || open === '\\[';
  if (raw.length <= 8192) {
    try {
      const math = katex.renderToString(raw.slice(open.length,-close.length),{
        output:'mathml',displayMode,throwOnError:true,trust:false,maxExpand:500,maxSize:20
      });
      const html = '<span class="'+(displayMode ? 'display' : 'inline')+'">'+math+'</span>';
      env.math.set(raw,html);
      return html;
    } catch { /* Keep the original delimiters for invalid or unsupported TeX. */ }
  }
  return md.utils.escapeHtml(raw);
};

function element(parent,tag,cls,text) {
  const child = document.createElement(tag);
  child.className = cls;
  if (text) child.textContent = text;
  parent.append(child);
  return child;
}
const feed = document.querySelector('main');
let preview;
function message(role,source,streaming = false) {
  const row = preview ?? element(feed,'article',role);
  if (!preview) {
    element(row,'header','');
    element(row,'div','message');
    row.math = new Map();
  }
  row.className = role === 'question' ? role : 'answer';
  row.classList.toggle('streaming',streaming);
  const label = role === 'question' ? '我' : role === 'interrupted' ? 'DeepSeek · 已中断' : 'DeepSeek';
  if (row.firstChild.textContent !== label) row.firstChild.textContent = label;
  const body = row.lastChild;
  try {
    // Markdown may revise earlier blocks (e.g. a table header). Parse only
    // this answer, reuse its typeset formulas and retain unchanged DOM nodes.
    const next = document.createElement('template');
    next.innerHTML = md.render(source,{streaming,math:row.math});
    let old = body.firstChild;
    while (next.content.firstChild) {
      const block = next.content.firstChild;
      if (!old) { body.append(next.content); break; }
      const sibling = old.nextSibling;
      if (old.isEqualNode(block)) block.remove();
      else old.replaceWith(block);
      old = sibling;
    }
    while (old) {
      const sibling = old.nextSibling;
      old.remove();
      old = sibling;
    }
  } catch { body.textContent = source; }
  if (!streaming) delete row.math;
  preview = streaming ? row : null;
  return row;
}

window.present = ({entries,hint,steps,completed,draft}) => {
  const scroller = document.scrollingElement;
  const wasStreaming = !!preview;
  const follow = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  document.querySelector('aside').textContent = hint;
  let target;
  for (const entry of entries) target = message(entry.role,entry.source);
  if (draft) message('answer',draft,true);
  else if (preview) {
    preview.remove();
    preview = null;
  }
  const plan = document.querySelector('footer');
  plan.replaceChildren();
  if (steps.length && !draft) {
    target = element(plan,'strong','', '任务进度  '+completed+' / '+steps.length);
    for (const step of steps) {
      const active = step.state === 'running';
      const icon = active ? '●' : step.state === 'done' ? '✓' : '○';
      const row = element(plan,'div',active ? 'active' : '',icon+'  '+step.title);
      if (active) target = row;
    }
  }
  // Respect scrolling up to read an earlier paragraph, including at completion.
  if (draft || wasStreaming) {
    if (follow || !wasStreaming) scroller.scrollTop = scroller.scrollHeight;
  } else if (target) target.scrollIntoView({block:'start'});
};
