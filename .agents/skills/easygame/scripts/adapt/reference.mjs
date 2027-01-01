import { createRequire } from "node:module";
import { fail } from "./snapshot.mjs";

// Resolve names locally. Do not put the parsed tree, the whole file or
// bindings from outside the authorized excerpt in the request.
const require=createRequire(import.meta.url);
function refuse() {
  fail("NO_SAFE_CONTEXT","未能在报错位置确认可用的近似变量，请人工核对");
}

function near(a,b) {
  if (a===b || Math.abs(a.length-b.length)>1) return false;
  if (a.length>b.length) return near(b,a);
  let i=0;
  while (a[i]===b[i]) i++;
  if (a.length<b.length) return a.slice(i)===b.slice(i+1);
  return a.slice(i+1)===b.slice(i+1) ||
    (a[i]===b[i+1] && a[i+1]===b[i] && a.slice(i+2)===b.slice(i+2));
}

export function referenceContext({code,line,column,missing,snippet}) {
  if (!/^[a-zA-Z_$][\w$]{2,63}$/.test(missing) || !Number.isInteger(column)) refuse();
  let scope;
  try {
    const ast=require("acorn").parse(code,{ecmaVersion:"latest",sourceType:"module",ranges:true,locations:true});
    scope=require("eslint-scope").analyze(ast,{ecmaVersion:2022,sourceType:"module",ignoreEval:false});
  } catch { refuse(); }
  const unresolved=scope.globalScope.through.filter(({identifier:n})=>
    n.name===missing && n.loc.start.line===line && n.loc.start.column===column-1);
  if (unresolved.length!==1 || !unresolved[0].isReadOnly()) refuse();
  const ref=unresolved[0],token=ref.identifier;
  if (code.slice(token.start,token.end)!==missing) refuse();
  const visible=new Set(snippet.match(/[a-zA-Z_$][\w$]*/g));
  const seen=new Set(), choices=[];
  for(let s=ref.from;s && s.type!=="global";s=s.upper) {
    if (s.dynamic) refuse();
    for (const variable of s.variables) {
      const {name,defs}=variable;
      if (seen.has(name)) continue;
      seen.add(name);
      if (!visible.has(name) || !near(missing,name) || defs.length!==1) continue;
      const [def]=defs;
      if (!["Variable","Parameter","FunctionName"].includes(def.type) ||
          (def.type!=="FunctionName" && def.node.end>token.start && def.type!=="Parameter")) continue;
      choices.push(name);
    }
  }
  if (!choices.length || choices.length>5) refuse();
  return {missing,offset:column-1,choices};
}
