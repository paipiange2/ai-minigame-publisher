import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { plan } from "../.agents/skills/easygame/scripts/adapt/plan.mjs";
import { build, runJob, resumeJob } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { createJob, jobStatus } from "../.agents/skills/easygame/scripts/adapt/jobs.mjs";
import { inventory, read, source, write } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { checkAssets, unpackCandidate } from "../.agents/skills/easygame/scripts/adapt/validate.mjs";
import { createZipFromDir } from "../.agents/skills/easygame/scripts/publish.mjs";

const fixture = fileURLToPath(new URL("./fixtures/portable/", import.meta.url));
const files = ["assets/star.svg", "css/ui.css", "index.html", "src/main.js", "src/score.js"];

function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adapt-"));
  const project = path.join(tmp, "game");
  const previous = process.env.EASYGAME_ADAPT_HOME;
  process.env.EASYGAME_ADAPT_HOME = path.join(tmp, "store");
  t.after(() => {
    if (previous === undefined) delete process.env.EASYGAME_ADAPT_HOME;
    else process.env.EASYGAME_ADAPT_HOME = previous;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  fs.cpSync(fixture, project, { recursive: true });
  return { tmp, project };
}

test("atomic record writes retry transient Windows rename locks", t => {
  const { tmp } = setup(t);
  const dir = path.join(tmp, "records");
  const original = fs.renameSync;
  let failures = 2;
  fs.renameSync = (from, to) => {
    if (failures-- > 0) throw Object.assign(new Error("locked"), { code: "EBUSY" });
    return original(from, to);
  };
  t.after(() => { fs.renameSync = original; });
  write(path.join(dir, "record.json"), { ok:true });
  assert.deepEqual(read(path.join(dir, "record.json")), { ok:true });
  assert.deepEqual(fs.readdirSync(dir), ["record.json"]);
});

test("frozen game ZIPs ignore staging times, but retain changes to asset bytes", t => {
  const {project,tmp}=setup(t);
  const asset=path.join(project,"assets/star.svg");
  const pack=()=>createZipFromDir(project,path.join(tmp,"game.zip"),{prefixDir:"game",reproducible:true}).sha256;
  const initial=pack();
  fs.utimesSync(asset,new Date(2001,0,1),new Date(2001,0,1));
  assert.equal(pack(),initial);
  fs.appendFileSync(asset,"<!-- changed -->");
  assert.notEqual(pack(),initial);
});

test("plan deduplicates targets and blocks YouTube without a ready hook", t => {
  const { project } = setup(t);
  const platforms = ["itch-io", "youtube-playables"];
  const { report, src } = plan(project, [...platforms, "itch-io"]);
  assert.deepEqual(src.tree.files.map(([name]) => name), files);
  assert.deepEqual(report.targets.map(target => target.platformId), platforms);
  assert.equal(report.targets[0].readiness, "ready");
  assert.deepEqual(report.targets[1].blockers, ["READY_HOOK_MISSING"]);
  assert.equal(plan(project, platforms).report.planId, report.planId);
  assert.throws(() => plan(project, ["invalid"]), { code: "BAD_PLATFORM" });
});

test("ready hook detection only accepts executable inline scripts", t => {
  const { project } = setup(t);
  const file = path.join(project, "index.html");
  const html = fs.readFileSync(file, "utf8");
  const hook = `<script>document.dispatchEvent(new Event("easygame:ready"));</script>`;
  fs.writeFileSync(file, html.replace("</body>", `<!-- ${hook} --><template>${hook}</template><script type="text/template">${hook}</script></body>`));
  assert.deepEqual(plan(project, ["youtube-playables"]).report.targets[0].blockers, ["READY_HOOK_MISSING"]);
  fs.writeFileSync(file, html.replace("</body>", `${hook}</body>`));
  assert.equal(plan(project, ["youtube-playables"]).report.targets[0].readiness, "ready");
});

test("an asset-only edit invalidates a queued plan before packaging", async t => {
  const { project } = setup(t);
  const { report } = plan(project, ["itch-io"]);
  const job = createJob(project, report);
  fs.appendFileSync(path.join(project, "assets/star.svg"), "<!-- changed -->");
  const result = await runJob(job.jobId);
  assert.equal(result.code, "PLAN_STALE");
  assert.equal(jobStatus(job.jobId).status, "failed");
  assert.equal(result.releaseId, undefined);
});

test("an interrupted worker recovers only intact checkpoints; the previous job is never overwritten",async t=>{
  const {project,tmp}=setup(t);
  const completed=await build(project,["itch-io"]);
  const orphan=createJob(project,plan(project,["itch-io"]).report);
  orphan.status="running";
  orphan.stagingId=completed.releaseId;
  orphan.targets=completed.targets;
  const dir=path.join(tmp,"store","jobs",orphan.jobId);
  fs.writeFileSync(path.join(dir,"job.json"),JSON.stringify(orphan));
  assert.equal(jobStatus(orphan.jobId).status,"interrupted");
  const restored=await resumeJob(orphan.jobId);
  assert.equal(restored.targets[0].restoredFrom,orphan.jobId,JSON.stringify(restored));
  assert.equal(restored.targets[0].archiveSha256,completed.targets[0].archiveSha256);
  assert.notEqual(restored.releaseId,completed.releaseId);
  fs.appendFileSync(path.join(completed.releaseDir,"itch-io/game.zip"),"bad");
  const corrupt=await resumeJob(orphan.jobId);
  assert.equal(corrupt.targets[0].code,"CHECKPOINT_CHANGED");
  assert.ok(!corrupt.releaseId);
  fs.appendFileSync(path.join(project,"index.html"),"<!-- changed -->");
  assert.throws(()=>resumeJob(orphan.jobId),{code:"PLAN_STALE"});
});

for (const [source, ref, replacement] of [
  ["index.html", "css/ui.css", "/css/ui.css"],
  ["css/ui.css", "../assets/star.svg", "../assets/Star.svg"],
  ["src/main.js", "./score.js", "./missing.js"]
]) {
  test(`resource check rejects ${replacement} from ${source}`, t => {
    const { project } = setup(t);
    assert.deepEqual(checkAssets(project), []);
    const file = path.join(project, source);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(ref, replacement));
    assert.throws(() => checkAssets(project), err =>
      err.code === "MISSING_RESOURCE" && err.message.includes(source) && err.message.includes(replacement));
  });
}

test("asset scan ignores commented and template-only tags but keeps line numbers", t => {
  const { project } = setup(t);
  const file = path.join(project, "index.html");
  const html = fs.readFileSync(file, "utf8");
  const inert = `<!-- <img src="missing-comment.png"> -->\n` +
    `<template><img src="missing-template.png"><script>const x = "url(missing-template.css)"</script></template>\n`;
  fs.writeFileSync(file, html.replace("<body>", `<body>${inert}`));
  assert.deepEqual(checkAssets(project), []);
  fs.appendFileSync(path.join(project, "css/ui.css"), `\n/* url(missing-comment.png) */\n`);
  assert.deepEqual(checkAssets(project), []);
  fs.writeFileSync(file, html.replace("</body>", `<template><img src="missing-open-template.png"></body>`));
  assert.deepEqual(checkAssets(project), []);
  fs.writeFileSync(file, html.replace("<body>", `<body><img\n src="missing-line.png">`));
  assert.throws(() => checkAssets(project), err => err.code === "MISSING_RESOURCE" && err.location.line === 5);
  fs.writeFileSync(file, html.replace("<body>", `<body><img src=missing-unquoted.png>`));
  assert.throws(() => checkAssets(project), err =>
    err.code === "MISSING_RESOURCE" && err.message.includes("missing-unquoted.png"));
  const inertImports = `<!-- <script>import "./missing-comment.js"</script> -->` +
    `<template><script>import "./missing-template.js"</script></template>` +
    `<div data-x='import "./missing-attr.js"'></div>`;
  fs.writeFileSync(file, html.replace("<body>", `<body>${inertImports}`));
  assert.deepEqual(checkAssets(project), []);
  fs.writeFileSync(file, html.replace("</body>", `<script type="module">\nimport "./missing-inline.js";\n</script></body>`));
  assert.throws(() => checkAssets(project), err =>
    err.code === "MISSING_RESOURCE" && err.message.includes("./missing-inline.js") && err.location.line === 6);
});

test("source profile ignores commented and template-only title and canvas", t => {
  const { project } = setup(t);
  const file = path.join(project, "index.html");
  const html = fs.readFileSync(file, "utf8");
  const decoy = `<!-- <title>Fake</title><canvas></canvas> -->` +
    `<template><title>Template</title><canvas></canvas></template>`;
  const configFile = path.join(project, "publish.config.json");
  const config = read(configFile);
  fs.writeFileSync(configFile, JSON.stringify({ adapt: config.adapt }));
  fs.writeFileSync(file, html.replace("<head>", `<head>${decoy}`));
  assert.deepEqual(source(project).profile.renderers, ["dom"]);
  assert.equal(source(project).profile.title, "点亮星星");
  fs.writeFileSync(file, html.replace("<title>点亮星星</title>", "<title>   </title>"));
  assert.equal(source(project).profile.title, "game");
  fs.writeFileSync(file, html.replace("<body>", "<body><canvas></canvas>"));
  assert.deepEqual(source(project).profile.renderers, ["canvas"]);
});

test("missing CSS asset prevents release for every target", async t => {
  const { project } = setup(t);
  fs.unlinkSync(path.join(project, "assets/star.svg"));
  const job = await build(project, ["itch-io", "taptap-play"]);
  assert.equal(job.code, "MISSING_RESOURCE");
  assert.deepEqual(job.targets.map(t => t.outcome), ["blocked", "blocked"]);
  assert.equal(job.releaseId, undefined);
});

test("partial build seals only the valid target; ZIP matches the manifest and preserves modules", async t => {
  const { project, tmp } = setup(t);
  fs.writeFileSync(path.join(project, ".env"), "private");
  const before = inventory(project);
  const job = await build(project, ["itch-io", "youtube-playables"]);
  assert.equal(job.status, "partial", job.error || JSON.stringify(job.targets));
  const [itch, youtube] = job.targets;
  assert.equal(youtube.outcome, "blocked");
  assert.equal(youtube.code, "READY_HOOK_MISSING");
  assert.equal(itch.outcome, itch.checks.browser.status === "passed" ? "verified" : "candidate");
  assert.deepEqual(inventory(project), before);
  const release = read(path.join(job.releaseDir, "release.json"));
  assert.deepEqual(release.targets.map(t => t.platformId), ["itch-io"]);
  const manifest = read(path.join(job.releaseDir, "itch-io", "manifest.json"));
  const zip = path.join(job.releaseDir, manifest.path);
  const bytes = fs.readFileSync(zip);
  assert.equal(bytes.length, manifest.zipBytes);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), manifest.archiveSha256);
  const dest = path.join(tmp, "unpacked");
  unpackCandidate(zip, dest, manifest.payloadTreeSha256);
  assert.deepEqual(inventory(dest).files.map(([name]) => name), files);
  assert.match(fs.readFileSync(path.join(dest, "index.html"), "utf8"), /name="easygame-target" content="itch-io"/);
  for (const name of files.filter(name => name !== "index.html")) {
    assert.deepEqual(fs.readFileSync(path.join(dest, name)), fs.readFileSync(path.join(project, name)));
  }
  assert.throws(() => unpackCandidate(zip, path.join(tmp, "wrong"), release.sourceTreeSha256),
    { code: "ZIP_MISMATCH" });
});
