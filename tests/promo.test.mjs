import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createStudioServer } from '../.agents/skills/easygame/scripts/studio.mjs';
import { openBrowser } from '../.agents/skills/easygame/scripts/adapt/validate.mjs';
import { applyKit,generate,kitFile } from '../.agents/skills/easygame/scripts/promo.mjs';
import { extractZipSafe,inspectImageBasic } from '../.agents/skills/easygame/scripts/publish.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const registry=JSON.parse(fs.readFileSync(path.join(root,'.agents/skills/easygame/resources/platforms.json')));
const targets=registry.platforms.filter(p=>['bilibili-toy','xiaohongshu-widget','crazygames'].includes(p.id));
function setup(t,fixture='tests/fixtures/portable') {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'easygame-promo-test-'));
  const game=path.join(dir,'workspace','game');
  fs.cpSync(path.join(root,fixture),game,{recursive:true});
  const prior=process.env.EASYGAME_ADAPT_HOME;
  process.env.EASYGAME_ADAPT_HOME=path.join(dir,'cache');
  t.after(()=>{
    if (prior===undefined) delete process.env.EASYGAME_ADAPT_HOME; else process.env.EASYGAME_ADAPT_HOME=prior;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  return {dir,game};
}
async function listen(t,server) {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  return `http://127.0.0.1:${server.address().port}`;
}
async function browserFor(t) {
  const browser=await openBrowser();
  if (browser) t.after(()=>browser.close());
  else {assert.notEqual(process.env.EASYGAME_REQUIRE_BROWSER,'1'); t.skip('Chromium unavailable');}
  return browser;
}

test('preflight evaluates all platforms and detects missing assets without packing',async t=>{
  const {game}=setup(t);
  fs.unlinkSync(path.join(game,'src/score.js'));
  const result=await generate(game,registry,registry.platforms,{parts:'check'});
  assert.equal(result.check.rows.length,18);
  assert.equal(Object.values(result.check.counts).reduce((a,b)=>a+b),18);
  const row=id=>result.check.rows.find(r=>r.id===id);
  assert.equal(row('roblox-build').status,'incompatible');
  assert.match(row('crazygames').blockers.join(' '),/score.js/);
  assert.match(row('xiaohongshu-widget').blockers.join(' '),/图标.*封面/);
  assert.ok(!result.check.recommended.includes('crazygames'));
  assert.ok(!fs.existsSync(path.join(game,'dist-publish')));
});

test('copy supports six locales offline, guards edits, and rejects stale material',async t=>{
  const {game}=setup(t);
  const configFile=path.join(game,'publish.config.json');
  const original=fs.readFileSync(configFile,'utf8');
  const kit=await generate(game,registry,targets,{parts:'copy',languages:'zh-CN,en,es,ko,fr,ja'});
  assert.equal(Object.keys(kit.copy).length,6);
  assert.ok(kit.copy.ja.summary.includes('点亮星星'));
  assert.equal(kit.copySource,'template');
  assert.equal(fs.readFileSync(configFile,'utf8'),original);
  assert.throws(()=>kitFile(game,kit.id,'../publish.config.json'));
  await assert.rejects(applyKit(game,{id:kit.id,locale:'zh-CN',copy:{...kit.copy['zh-CN'],title:'x'.repeat(15)}}),/14/);
  fs.appendFileSync(path.join(game,'index.html'),'<!--new-->');
  await assert.rejects(applyKit(game,{id:kit.id,locale:'en'}),/工程已变化/);
});

test('AI uses only a listing brief, validates the returned localization and renders original cover art',async t=>{
  const {game}=setup(t);
  const browser=await browserFor(t); if (!browser) return;
  const page=await browser.newPage({viewport:{width:150,height:150}});
  await page.setContent('<body style="background:linear-gradient(45deg,#f03,#ff0)"></body>');
  const png=(await page.screenshot()).toString('base64');
  const requests=[];
  const url=await listen(t,http.createServer(async(req,res)=>{
    let data='';for await(const chunk of req) data+=chunk;
    requests.push([req.url,data]);
    const row={title:'Light the Stars',slogan:'Shine!',tags:['Stars','Casual'],category:'Casual',summary:'Tap a star to light it up.'};
    res.end(JSON.stringify(req.url.endsWith('generations')?{data:[{b64_json:png}]}:{choices:[{message:{content:JSON.stringify({en:row})}}]}));
  }));
  const settings={enabled:true,baseUrl:url+'/v1',apiKey:'secret-in-test',model:'local'};
  const kit=await generate(game,registry,targets,{ai:'both',parts:'copy,art',imageModel:'test',languages:'en'},settings);
  assert.equal(kit.copy.en.title,'Light the Stars');
  assert.equal(kit.artSource,'ai',kit.warnings.join(' '));
  assert.equal(kit.art.length,5);
  assert.deepEqual(requests.map(([url])=>url),['/v1/chat/completions','/v1/images/generations']);
  assert.doesNotMatch(JSON.stringify(requests),/secret-in-test|#restart|index\.html|src\/main/);
  assert.doesNotMatch(JSON.stringify(kit),/secret-in-test/);
  const bad=await generate(game,registry,targets,{ai:'copy',parts:'copy',languages:'ja'},settings);
  assert.equal(bad.copySource,'template');
  assert.equal(bad.partial,true);
});

test('Studio records gameplay, downloads the kit, edits and applies a locale with backup',async t=>{
  const {dir,game}=setup(t,'examples/demo-h5');
  const browser=await browserFor(t); if (!browser) return;
  const url=await listen(t,createStudioServer({workspaceDir:path.dirname(game),settingsPath:path.join(dir,'settings.json'),credentialsPath:path.join(dir,'credentials.json')}));
  const page=await browser.newPage();
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('dialog',d=>d.accept());
  await page.goto(url+'/?tab=promo');
  const done=page.waitForResponse(r=>r.url().endsWith('/api/promo'),{timeout:90000});
  await page.click('#promoRun');
  const kit=await (await done).json();
  assert.ok(kit.ok,kit.error);
  assert.equal(kit.media?.verified,true,kit.warnings.join(' '));
  assert.ok(kit.media.screenshots.length>=2);
  await page.waitForSelector('#promoLanguage');
  assert.equal(await page.locator('.promo-rows .job-record').count(),18);
  await page.waitForFunction(()=>[...document.querySelectorAll('#promoKit img')].every(img=>img.complete && img.naturalWidth));
  const zip=await page.getByRole('link',{name:'下载素材 ZIP'}).getAttribute('href');
  const files=path.join(dir,'contents');
  fs.mkdirSync(files);
  extractZipSafe(Buffer.from(await (await fetch(url+zip)).arrayBuffer()),files);
  assert.equal(JSON.parse(fs.readFileSync(path.join(files,'report.json'))).id,kit.id);
  for (const [name,w,h] of [['icon',512,512],['cover',900,1200],['square',1080,1080],['banner',1280,720],['story',1080,1920]]) {
    const info=inspectImageBasic(path.join(files,name+'.png'));
    assert.deepEqual([info.width,info.height],[w,h]);
  }
  if (spawnSync('ffmpeg',['-version'],{windowsHide:true}).status===0) {
    assert.equal(kit.partial,false,kit.warnings.join(' '));
    for (const ext of ['mp4','gif']) {
      const decoded=spawnSync('ffmpeg',['-loglevel','error','-i',path.join(files,'gameplay.'+ext),'-f','framemd5','-'],{windowsHide:true,encoding:'utf8'});
      assert.equal(decoded.status,0,decoded.stderr);
      const frames=decoded.stdout.split(/\r?\n/).filter(l=>/^0,/.test(l));
      assert.ok(frames.length>40 && new Set(frames.map(l=>l.split(',').at(-1))).size>1);
    }
  } else {
    t.diagnostic('FFmpeg unavailable; skipped MP4/GIF frame decoding assertions');
    assert.match(kit.warnings.join(' '),/FFmpeg/);
  }
  const original=JSON.parse(fs.readFileSync(path.join(game,'publish.config.json')));
  await page.fill('#promoTitle','点星挑战');
  await page.selectOption('#promoLanguage','en');
  await page.selectOption('#promoLanguage','zh-CN');
  assert.equal(await page.inputValue('#promoTitle'),'点星挑战');
  const applied=page.waitForResponse(r=>r.url().endsWith('/api/promo/apply'));
  const checked=page.waitForResponse(r=>r.url().endsWith('/api/promo'));
  await page.click('#applyPromo');
  const result=await (await applied).json();
  assert.ok(result.ok,result.error);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(game,result.backup))),original);
  const saved=JSON.parse(fs.readFileSync(path.join(game,'publish.config.json')));
  assert.equal(saved.title,'点星挑战');
  assert.ok(fs.existsSync(path.join(game,saved.platforms['xiaohongshu-widget'].icon)));
  const report=await (await checked).json();
  assert.doesNotMatch(report.check.rows.find(r=>r.id==='xiaohongshu-widget').blockers.join(' '),/图标|短简介|封面/);
  assert.ok(await page.getByRole('link',{name:'下载素材 ZIP'}).isVisible());
  assert.ok(await page.isDisabled('#applyPromo'));
  const out=path.join(dir,'pack');
  const pack=spawnSync(process.execPath,[path.join(root,'.agents/skills/easygame/scripts/publish.mjs'),'pack',game,'--platforms','crazygames','--out',out,'--json'],{windowsHide:true,encoding:'utf8'});
  assert.equal(pack.status,0,pack.stderr);
  const gameZip=fs.readdirSync(out,{recursive:true}).find(f=>f.endsWith('.zip'));
  const unpacked=path.join(dir,'game-zip');
  fs.mkdirSync(unpacked);
  extractZipSafe(fs.readFileSync(path.join(out,gameZip)),unpacked);
  const names=fs.readdirSync(unpacked,{recursive:true}).join('\n');
  assert.match(names,/index\.html/);
  assert.doesNotMatch(names,/dist-publish|studio-backup|materials\.zip|gameplay\.mp4/);
  assert.deepEqual(errors,[]);
});
