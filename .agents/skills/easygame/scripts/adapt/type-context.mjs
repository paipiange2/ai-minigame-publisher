import { createRequire } from "node:module";
import { fail } from "./snapshot.mjs";

const require=createRequire(import.meta.url);
const refuse=()=>fail("NO_SAFE_CONTEXT","无法证明异步返回值或方法接收者的来源，请人工核对");
const member=n=>n?.type==="MemberExpression" && !n.computed && !n.optional && n.property.type==="Identifier";
const fn=n=>["FunctionDeclaration","FunctionExpression","ArrowFunctionExpression"].includes(n.type);

// Match the actual failing property, not a similarly named expression on
// another line. ASTs, scopes and source outside the excerpt stay local.
export function typeContext({code,line,column,property,receiver:arrayReceiver,callerLine,callerColumn,first,last}) {
  let ast,manager;
  try {
    ast=require("acorn").parse(code,{ecmaVersion:"latest",sourceType:"module",ranges:true,locations:true});
    manager=require("eslint-scope").analyze(ast,{ecmaVersion:2022,sourceType:"module"});
  } catch { refuse(); }
  const parents=new Map(),hits=[];
  function walk(n,p) {
    if (!n?.type) return;
    parents.set(n,p);
    if (member(n) && n.property.name===property && n.property.loc.start.line===line &&
        n.property.loc.start.column===column-1) hits.push(n);
    for(const child of Object.values(n)) {
      if(Array.isArray(child)) child.forEach(c=>walk(c,n));
      else if(child?.type) walk(child,n);
    }
  }
  try { walk(ast); } catch { refuse(); }
  if(hits.length!==1) refuse();
  const fault=hits[0],object=fault.object;
  function owner(n) {
    while(n && !fn(n)) n=parents.get(n);
    return n;
  }
  const visible=n=>n.loc.start.line>=first && n.loc.end.line<=last;
  const refs=manager.scopes.flatMap(s=>s.references);
  function binding(id,single=true) {
    const ref=refs.find(r=>r.identifier===id);
    const v=ref?.resolved;
    if(!v || !ref.isReadOnly() || v.defs.length!==1 ||
       v.references.some(r=>r.isWrite() && !r.init) ||
       (single && v.references.filter(r=>r.isRead()).length!==1)) refuse();
    for(let s=ref.from;s && s.type!=="global";s=s.upper) if(s.dynamic) refuse();
    if(arrayReceiver!==undefined) {
      for(let s=v.scope.upper;s;s=s.upper) if(s.set.has(id.name)) refuse();
    }
    const def=v.defs[0];
    if(!visible(def.node)) refuse();
    return def;
  }
  function constant(id) {
    const def=binding(id);
    if(def.parent?.kind!=="const" || def.parent.declarations.length!==1 ||
       def.node.id.type!=="Identifier" || def.node.end>id.start) refuse();
    return def.node;
  }
  function adjacent(decl,use) {
    const statement=parents.get(decl),block=parents.get(statement);
    if(block?.type!=="BlockStatement") refuse();
    const next=block.body[block.body.indexOf(statement)+1];
    if(!next || !["ExpressionStatement","VariableDeclaration","ReturnStatement"].includes(next.type) ||
       use.start<next.start || use.end>next.end) refuse();
    return next;
  }
  function candidate(kind,node,at,insert) {
    if(node.loc.start.line!==node.loc.end.line || !visible(node)) refuse();
    return {kind,line:node.loc.start.line,offset:at-(code.lastIndexOf("\n",at-1)+1),insert};
  }
  const caller=()=>refs.find(({identifier:n})=>n.loc.start.line===callerLine &&
    n.loc.start.column===callerColumn-1)?.identifier;
  if (arrayReceiver===undefined && object.type==="Identifier" && ["classList","style","dataset","addEventListener"].includes(property)) {
    const target=owner(fault),name=caller(),call=parents.get(name);
    if(target?.type!=="FunctionDeclaration" || target.params.length!==1 || target.params[0].type!=="Identifier" ||
       binding(object,false).name!==target.params[0] || call?.type!=="CallExpression" ||
       call.callee!==name || call.arguments.length || call.optional || binding(name,false).node!==target ||
       parents.get(call)?.type!=="ExpressionStatement" || code.slice(call.start,call.end)!==`${name.name}()`) refuse();
    return {kind:"element",line:call.loc.start.line,name:name.name};
  }
  function resolvedArray(value) {
    const directResolve=call=>call?.type==="CallExpression" && !call.optional && member(call.callee) &&
      call.callee.object.type==="Identifier" && call.callee.object.name==="Promise" &&
      call.callee.property.name==="resolve";
    if(!directResolve(value) || value.arguments.length!==1 || value.arguments[0].type!=="ArrayExpression") refuse();
    // Inspect the entire parsed script, including code outside the excerpt.
    // The constructor must never escape or be accessed through a global alias.
    if(manager.scopes.some(s=>s.set.has("Promise"))) refuse();
    const indirect=new Set(["window","globalThis","global","self","parent","top","frames","opener","eval","Function"]);
    for(const ref of refs) {
      const id=ref.identifier;
      if(!ref.resolved && indirect.has(id.name)) refuse();
      if(id.name!=="Promise") continue;
      const access=parents.get(id),call=parents.get(access);
      if(ref.resolved || !ref.isReadOnly() || !directResolve(call) || call.callee!==access) refuse();
    }
    for(const [node,parent] of parents) {
      if(node.type==="ThisExpression" && !owner(node)) refuse();
      const key=node.type==="MemberExpression"?node.property:parent?.type==="ObjectPattern"?node.key:null;
      if(!key) continue;
      if(node.computed && key.type!=="Literal") refuse();
      if(["Promise","defaultView","constructor"].includes(key.name??key.value)) refuse();
    }
  }
  function asyncLoader(id,consumer) {
    const loader=binding(id,false);
    const body=loader.type==="FunctionName"?loader.node:loader.parent?.kind==="const" && loader.node.init;
    if(!body?.async || body.generator || !fn(body) || body===consumer) refuse();
    if(arrayReceiver===undefined) return;
    if(loader.type!=="FunctionName" && (loader.node.id.type!=="Identifier" ||
       loader.parent.declarations.length!==1 || loader.node.end>id.start)) refuse();
    const block=body.body;
    if(block.type==="ArrayExpression") return;
    if(block.type!=="BlockStatement") return resolvedArray(block);
    const lastStatement=block.body.at(-1);
    if(lastStatement?.type!=="ReturnStatement") refuse();
    const value=lastStatement.argument,prefix=block.body.slice(0,-1);
    if(value?.type==="Identifier") {
      // Only the return may read this binding. No suspension or other statement
      // may separate the local array declaration from its return.
      const decl=constant(value);
      if(decl.init?.type!=="ArrayExpression" || parents.get(decl)!==prefix.pop()) refuse();
    } else if(value?.type!=="ArrayExpression") {
      // Only a direct, proven Promise.resolve(array) may follow return await.
      resolvedArray(value?.type==="AwaitExpression" ? value.argument : value);
    }
    if(prefix.some(s=>s.type!=="ExpressionStatement" || s.expression.type!=="AwaitExpression")) refuse();
  }
  if(arrayReceiver!==undefined) {
    const use=parents.get(fault),consumer=owner(fault);
    if(!["map","join"].includes(property) || object.type!=="Identifier" || object.name!==arrayReceiver ||
       use?.type!=="CallExpression" || use.callee!==fault || use.optional || !visible(use) ||
       !consumer?.async || consumer.generator) refuse();
    const decl=constant(object),call=decl.init;
    if(owner(decl)!==consumer || call?.type!=="CallExpression" || call.optional ||
       call.callee.type!=="Identifier") refuse();
    const next=adjacent(decl,use);
    for(let n=use;n!==next;n=parents.get(n)) {
      if(["ConditionalExpression","LogicalExpression","ChainExpression","ClassExpression"].includes(n.type)) refuse();
    }
    asyncLoader(call.callee,consumer);
    return candidate("await",decl,call.start,"await ");
  }
  if(member(object)) {
    const consumer=owner(fault);
    const receiver=object.object;
    const batch=receiver.type==="MemberExpression" && receiver.computed && !receiver.optional &&
      receiver.property.type==="Literal" && Number.isSafeInteger(receiver.property.value);
    const id=batch?receiver.object:receiver;
    if(id.type!=="Identifier") refuse();
    const decl=constant(id),call=decl.init;
    if(!consumer?.async || consumer.generator || owner(decl)!==consumer ||
       !call || call.optional ||
       ["then","catch","finally","constructor","prototype","__proto__"].includes(object.property.name)) refuse();
    adjacent(decl,fault);
    if(batch) {
      // Join only a dense array of known async calls or a dense literal
      // mapped by one async callback. Keep the original evaluation order.
      if(manager.scopes.some(s=>s.set.has("Promise"))) refuse();
      let list=call;
      if(call.type==="CallExpression") {
        const map=call.callee;
        if(!member(map) || map.property.name!=="map" || call.arguments.length!==1) refuse();
        const mapper=call.arguments[0];
        if(mapper.type==="Identifier") asyncLoader(mapper,consumer);
        else if(!fn(mapper) || !mapper.async || mapper.generator) refuse();
        list=map.object.type==="Identifier"?constant(map.object).init:map.object;
        if(list?.type!=="ArrayExpression" ||
           list.elements.some(n=>n?.type!=="Literal" || !["string","number"].includes(typeof n.value))) refuse();
      } else if(call.type==="ArrayExpression") {
        for(const item of call.elements) {
          if(item?.type!=="CallExpression" || item.optional || item.callee.type!=="Identifier") refuse();
          asyncLoader(item.callee,consumer);
        }
      } else refuse();
      if(list?.type!=="ArrayExpression" || list.elements.length<2 || list.elements.length>64 ||
         receiver.property.value<0 || receiver.property.value>=list.elements.length) refuse();
      const fix=candidate("awaitAll",decl,call.start,"await Promise.all(");
      return {...fix,end:fix.offset+call.end-call.start};
    }
    if(call.type!=="CallExpression" || call.callee.type!=="Identifier") refuse();
    asyncLoader(call.callee,consumer);
    return candidate("await",decl,call.start,"await ");
  }
  if(object.type!=="ThisExpression") refuse();
  const method=parents.get(owner(fault)),literal=parents.get(method),declaration=parents.get(literal);
  if(!method?.method || method.computed || method.kind!=="init" || literal?.type!=="ObjectExpression" ||
     declaration?.type!=="VariableDeclarator" || declaration.init!==literal ||
     literal.properties.some(p=>p.type!=="Property" || p.computed || p.kind!=="init" || p.key.type!=="Identifier") ||
     new Set(literal.properties.map(p=>p.key.name)).size!==literal.properties.length ||
     !literal.properties.some(p=>p.key.name===property && !p.method)) refuse();
  const use=caller(),call=parents.get(use);
  if(call?.type!=="CallExpression" || call.optional || call.callee!==use) refuse();
  const alias=constant(call.callee),access=alias.init;
  adjacent(alias,call);
  if(!member(access) || access.property.name!==method.key.name || access.object.type!=="Identifier" ||
     constant(access.object)!==declaration || owner(alias)!==owner(call) ||
     code.slice(access.object.start,access.object.end)!==access.object.name) refuse();
  return candidate("bind",alias,access.end,`.bind(${access.object.name})`);
}
