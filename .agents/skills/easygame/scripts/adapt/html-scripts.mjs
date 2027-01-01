// Locate script elements outside HTML comments, raw-text elements and inert
// template contents. This is not a DOM parser; it only keeps script boundaries
// reliable enough to decide which inline code is executable.
export function executableScript(attrs) {
  const match = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
  const type = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim().toLowerCase();
  return type === "" || type === "module" || type === "text/javascript" || type === "application/javascript";
}

export function scriptSrc(attrs) {
  const match = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

const rawText = new Set(["style","textarea","title","xmp","noembed","noframes","iframe","noscript"]);

function tagEnd(text, from) {
  let quote="";
  for (let j=from; j<text.length; j++) {
    const ch=text[j];
    if (quote) { if (ch===quote) quote=""; continue; }
    if (ch==='"' || ch==="'") { quote=ch; continue; }
    if (ch===">") return j;
  }
  return -1;
}

// Keep source offsets intact while removing comments and inert raw text from
// markup scanning. Script and style bodies are handled by their own scanners.
export function maskInertHtml(text) {
  const ranges=[];
  const templateStarts=[];
  let i=0;
  while (i<text.length) {
    const open=text.indexOf("<",i);
    if (open<0) break;
    if (text.startsWith("<!--",open)) {
      const end=text.indexOf("-->",open+4);
      ranges.push([open,end<0?text.length:end+3]);
      if (end<0) break;
      i=end+3;
      continue;
    }
    const raw=/^<(\/?)([a-z][\w:-]*)(?=[\t\n\f\r />])/i.exec(text.slice(open,open+64));
    if (!raw) { i=open+1; continue; }
    const closing=!!raw[1], name=raw[2].toLowerCase();
    const end=tagEnd(text,open+raw[0].length);
    if (end<0) break;
    if (closing) {
      if (name==="template" && templateStarts.length) {
        ranges.push([templateStarts.pop(),open]);
      }
      i=end+1;
      continue;
    }
    if (name==="template") { templateStarts.push(end+1); i=end+1; continue; }
    if (name==="plaintext") { ranges.push([end+1,text.length]); break; }
    if (name!=="script" && !rawText.has(name)) { i=end+1; continue; }
    const close=new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`,"ig");
    close.lastIndex=end+1;
    const found=close.exec(text);
    if (!found) {
      if (name!=="style") ranges.push([end+1,text.length]);
      break;
    }
    if (name!=="style") ranges.push([end+1,found.index]);
    const closeEnd=tagEnd(text,close.lastIndex);
    if (closeEnd<0) break;
    i=closeEnd+1;
  }
  for (const start of templateStarts) ranges.push([start,text.length]);
  if (!ranges.length) return text;
  const chars=[...text];
  for (const [start,end] of ranges)
    for (let j=start; j<end && j<chars.length; j++)
      if (chars[j]!=="\n" && chars[j]!=="\r") chars[j]=" ";
  return chars.join("");
}

export function htmlScripts(text) {
  const scripts=[];
  let template=0;
  let i=0;
  while (i<text.length) {
    const open=text.indexOf("<",i);
    if (open<0) break;
    if (text.startsWith("<!--",open)) {
      const end=text.indexOf("-->",open+4);
      i=end<0?text.length:end+3;
      continue;
    }
    const raw=/^<(\/?)([a-z][\w:-]*)(?=[\t\n\f\r />])/i.exec(text.slice(open,open+64));
    if (!raw) { i=open+1; continue; }
    const closing=!!raw[1], name=raw[2].toLowerCase();
    const end=tagEnd(text,open+raw[0].length);
    if (end<0) break;
    if (closing) {
      if (name==="template" && template>0) template--;
      i=end+1;
      continue;
    }
    if (name==="template") { template++; i=end+1; continue; }
    if (name==="plaintext") break;
    if (name!=="script" && !rawText.has(name)) { i=end+1; continue; }
    const attrs=text.slice(open+raw[0].length,end);
    const close=new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`,"ig");
    close.lastIndex=end+1;
    const found=close.exec(text);
    if (!found) break;
    const closeEnd=tagEnd(text,close.lastIndex);
    if (closeEnd<0) break;
    if (name==="script" && template===0)
      scripts.push({attrs,code:text.slice(end+1,found.index),tagEnd:end});
    i=closeEnd+1;
  }
  return scripts;
}

export function htmlTitle(text) {
  let template=0;
  for (let i=0; i<text.length;) {
    const open=text.indexOf("<",i);
    if (open<0) break;
    if (text.startsWith("<!--",open)) {
      const end=text.indexOf("-->",open+4);
      if (end<0) break;
      i=end+3;
      continue;
    }
    const raw=/^<(\/?)([a-z][\w:-]*)(?=[\t\n\f\r />])/i.exec(text.slice(open,open+64));
    if (!raw) { i=open+1; continue; }
    const closing=!!raw[1], name=raw[2].toLowerCase();
    const end=tagEnd(text,open+raw[0].length);
    if (end<0) break;
    if (closing) {
      if (name==="template" && template>0) template--;
      i=end+1;
      continue;
    }
    if (name==="template") { template++; i=end+1; continue; }
    if (name==="plaintext") break;
    if (name!=="script" && !rawText.has(name)) { i=end+1; continue; }
    const close=new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`,"ig");
    close.lastIndex=end+1;
    const found=close.exec(text);
    if (!found) break;
    const closeEnd=tagEnd(text,close.lastIndex);
    if (closeEnd<0) break;
    if (name==="title" && template===0) return text.slice(end+1,found.index).trim();
    i=closeEnd+1;
  }
  return "";
}
