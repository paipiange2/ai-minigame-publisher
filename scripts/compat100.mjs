import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprint, lock, run, score, validate } from "./compat.mjs";

const base = fileURLToPath(new URL("../",import.meta.url));
const counts = {small:4, crisp:47, dom:15, three:15, phaser:10, assets:9};
const categories = {canvas:25,multi:15,dom:15,three:15,phaser:10,audio:10,assets:10};
const root = path.join(base,"runs/eg100");
const filename = group => path.join(base,"tests/compat",group+".json");
const load = file => JSON.parse(fs.readFileSync(file,"utf8"));

async function prepare(group,freeze) {
  if (group==="small") return lock;
  const {generate} = await import(`./corpus/${group}.mjs`);
  fs.mkdirSync(root,{recursive:true});
  const games = await generate(root);
  assert.equal(games.length,counts[group],group);
  const samples = games.map(({id,title,category,upstream})=>{
    assert.match(id,/^[a-z0-9-]+$/);
    const dir=`runs/eg100/${id}`;
    return {id,title,category,...(upstream?{upstream}:{}),dir,
      sha256:fingerprint(path.join(base,dir)),matrix:lock.platforms.map(()=>"support")};
  });
  const matrix={version:"3.0-100-"+group,platforms:lock.platforms,samples};
  validate(matrix);
  if (freeze) fs.writeFileSync(filename(group),JSON.stringify(matrix,null,2)+"\n",{flag:"wx"});
  assert.deepEqual(matrix,load(filename(group)),`Input drift: ${group}`);
  return matrix;
}

export function combine(groups,reports) {
  const samples=groups.flatMap(g=>g.samples);
  const matrix={version:"3.0-100",platforms:lock.platforms,samples};
  validate(matrix);
  assert.deepEqual(Object.fromEntries(Object.keys(categories).map(k=>[k,samples.filter(s=>s.category===k).length])),categories);
  assert.equal(samples.length,100);
  const rows=[];
  const sources=[];
  for (const [i,g] of groups.entries()) {
    const r=reports[i];
    assert.deepEqual(r.lock,g,"Report must match the frozen group");
    assert.equal(r.rows.length,6*g.samples.length);
    for (const s of g.samples) for (const [index,p] of lock.platforms.entries()) {
      const hits=r.rows.filter(row=>row.sample===s.id && row.platform===p);
      assert.equal(hits.length,1,`Missing or duplicate: ${s.id} ${p}`);
      const [row]=hits;
      assert.equal(row.scope,s.matrix[index]);
      if (row.interaction) assert.ok(row.built && row.boot && row.baseline==="passed" && row.browser && row.archiveSha256 && row.payloadTreeSha256);
      rows.push(row);
    }
    sources.push({group:g.version,os:r.os,node:r.node});
  }
  const byPlatform=Object.fromEntries(lock.platforms.map(p=>[p,score(rows.filter(r=>r.platform===p))]));
  const byCategory=Object.fromEntries(Object.keys(categories).map(k=>[k,score(rows.filter(r=>samples.some(s=>s.id===r.sample&&s.category===k)))]));
  return {lock:matrix,sources,summary:score(rows),byPlatform,byCategory,rows};
}

async function main() {
  const [cmd,...args]=process.argv.slice(2);
  assert.ok(["freeze","run","merge","ci"].includes(cmd),"freeze|run <group...> | merge <six report paths> | ci");
  const all=Object.keys(counts);
  if(cmd==="merge") {
    assert.equal(args.length,all.length,all.join(", "));
    const groups=all.map(k=>k==="small"?lock:load(filename(k)));
    const result=combine(groups,args.map(load));
    result.sources.forEach((s,i)=>s.path=path.relative(base,args[i]));
    const out=path.join(base,"runs/compat100-report.json");
    fs.writeFileSync(out,JSON.stringify(result,null,2));
    console.table(result.byPlatform);
    console.log(out,result.summary);
    if(result.rows.some(r=>r.changed||r.scope==="support"&&!r.interaction)) process.exitCode=1;
    return;
  }
  const groups=args.length?args:all;
  const jobs=Number(process.env.EASYGAME_JOBS||3);
  assert.ok(Number.isInteger(jobs)&&jobs>=1&&jobs<=6);
  if(cmd==="ci") {
    assert.equal(args.length,0,"CI requires all frozen groups");
    const matrices=[],reports=[],paths=[];
    // Check every lock before opening a browser. Keep CI separate from the
    // original run used to audit AI repairs and never re-freeze a sample.
    for(const group of all) matrices.push(await prepare(group,false));
    for(const matrix of matrices) {
      const file=path.join(await run(matrix,jobs),"report.json");
      reports.push(load(file));
      paths.push(path.relative(base,file));
    }
    const merged=combine(matrices,reports);
    merged.sources.forEach((s,i)=>s.path=paths[i]);
    fs.writeFileSync(path.join(base,"runs/compat100-ci.json"),JSON.stringify(merged,null,2));
    console.table(merged.byCategory);
    console.log(merged.summary);
    return;
  }
  for(const group of groups) {
    assert.ok(all.includes(group),group);
    const matrix=await prepare(group,cmd==="freeze");
    console.log(group,matrix.samples.length);
    if(cmd==="run") await run(matrix,jobs);
  }
}
if(process.argv[1]===fileURLToPath(import.meta.url)) await main();
