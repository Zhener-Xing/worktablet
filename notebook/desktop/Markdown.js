// Shared by Note drops and the desktop pet conversation inside a private script scope.
const md = markdownit({html:false,breaks:true,linkify:false});
md.disable(['image','autolink']);
md.validateLink = url => /^(https?:\/\/|mailto:)/i.test(url);
md.renderer.rules.fence = (tokens,i) => '<pre><code>'+md.utils.escapeHtml(tokens[i].content)+'</code></pre>';
// Intercept TeX before Markdown processes escapes, underscores or asterisks.
const delimiters = [['$$','$$'],['\\[','\\]'],['\\(','\\)'],['$','$']];
md.inline.ruler.before('escape','tex',(state,silent) => {
  const {src,pos,posMax} = state;
  for (const [open,close] of delimiters) {
    if (!src.startsWith(open,pos)) continue;
    const start = pos+open.length;
    if (open === '$' && /\s/.test(src[start])) continue;
    let end = src.indexOf(close,start);
    while (end > start) {
      let j = end;
      while (j > start && src[j-1] === '\\') j--;
      if ((end-j)%2 === 0) break;
      end = src.indexOf(close,end+1);
    }
    if (end < 0 || end+close.length > posMax) {
      // In a live reply the second dollar or closing bracket can arrive in a
      // later chunk. Leave the incomplete expression literal until then.
      if (!state.env.streaming || (open === '$' && src.slice(start,posMax).includes('\n'))) return false;
      if (!silent) state.push('text','',0).content = src.slice(pos,posMax);
      state.pos = posMax;
      return true;
    }
    if (end === start) return false;
    if (open === '$' && (/\s/.test(src[end-1]) || /\d/.test(src[end+1]) || src.slice(start,end).includes('\n'))) return false;
    if (!silent) state.push('tex','span',0).content = src.slice(pos,end+close.length);
    state.pos = end+close.length;
    return true;
  }
  return false;
});
