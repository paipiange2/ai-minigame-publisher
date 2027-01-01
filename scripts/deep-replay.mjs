// node scripts/deep-replay.mjs — local, independent of the 100-game score.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { fingerprint, lock, validate } from "./compat.mjs";
import { checkReplay } from "./audit100.mjs";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { digest, inventory, read, source } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const expect = (expect, text) => ({ expect, text });
const click = (click, expect, text, position) =>
  ({ click, ...(position ? { position } : {}), expect, text });

function vault() {
  const count = n => `已探明 ${n} / 13`;
  const reset = click("#reset", "output", count(0));
  // Project the centres of the 4x4 board (orthographic camera, z scale 0.8).
  const dig = (i, text) => click("canvas", "output", text, {
    x: (2 + 2 * (i % 4)) / 10, y: (26 + 16 * Math.floor(i / 4)) / 100
  });
  return [
    expect("output", count(0)),
    dig(1, count(1)), dig(3, count(2)), dig(2, "触雷"), dig(0, "触雷"), reset,
    dig(0, count(4)), // empty corner reveals 0,1,4,5
    ...[3,6,7,9,10,11,12,13].map((cell,i) => dig(cell, count(i + 5))),
    dig(15, "安全撤离"), dig(2, "安全撤离"), reset,
    dig(7, count(1)), dig(0, count(5))
  ];
}

function ballast() {
  const place = (arm, text) => click("#board canvas", "#state", text,
    { x:(200 + 52 * arm) / 400, y:222 / 440 });
  const initial = "力矩 0 · 已放 0/4";
  const reset = click("#restart", "#state", initial);
  // Loads 5,3,4,2. Clicking an occupied arm undoes placements during play.
  const opening = [
    place(-1, "力矩 -5 · 已放 1/4"), place(1, "力矩 -2 · 已放 2/4"),
    place(2, "力矩 6 · 已放 3/4")
  ];
  return [
    expect("#state", initial),
    ...opening, place(3, "吊架倾覆"), place(-1, "吊架倾覆"), reset,
    ...opening, place(-3, "平稳起吊"), place(-1, "平稳起吊"), reset,
    place(2, "力矩 10 · 已放 1/4"), place(-2, "力矩 4 · 已放 2/4"),
    place(2, initial), place(3, "力矩 15 · 已放 1/4")
  ];
}

function ferry() {
  const cross = (i, bank) => click(`#b${i}`, `#b${i}`, "狐鹅谷"[i] + " · " + bank);
  const back = click("#b3", "#info", "船在西岸");
  // Click the board over the disabled solo button, without forcing the button.
  const end = (status, moves) => [
    expect("#status", status),
    click("#board", "#meter", `第 ${moves} 步`, { x:0.75, y:0.75 }),
    expect("main:not(:has(#board button:enabled)) #status", status),
    click("#reset", "#status", "进行中"), expect("#meter", "第 0 步")
  ];
  return [
    expect("#status", "进行中"),
    cross(1,"东"), back, cross(0,"东"), click("#b3", "#info", "狐吃掉了鹅"),
    ...end("挑战失败", 4),
    cross(1,"东"), back, cross(2,"东"), cross(1,"西"), cross(0,"东"), back, cross(1,"东"),
    ...end("挑战成功", 7),
    cross(1,"东"), back, expect("#meter", "第 2 步")
  ];
}

export const scenarios = { "three-vault":vault(), "phaser-ballast":ballast(), "dom-ferry":ferry() };

// These positions are evidence assertions only, never replay API extensions.
const postGame = { "three-vault":[5,17], "phaser-ballast":[6,12], "dom-ferry":[7,19] };
for (const [id,steps] of Object.entries(scenarios)) {
  for(const [i,step] of steps.entries()) {
    if (!step.click) continue;
    if (postGame[id].includes(i+1)) step.stableMs=180;
    else step.requireChange=true;
  }
}

export function checkDepth(id, trace, target) {
  checkReplay(trace, target, scenarios[id]);
  const rounds = [0,0,0];
  let resets = 0;
  for (const { step, click, before, actual } of trace.steps) {
    if (!click) continue;
    assert.equal(typeof before, "string", `Missing state at step ${step}`);
    if (postGame[id].includes(step)) {
      assert.equal(before, actual, `Settlement changed at step ${step}`);
    } else {
      assert.notEqual(before, actual, `No input effect at step ${step}`);
      if (click === "#reset" || click === "#restart") resets++;
      else rounds[resets]++;
    }
  }
  assert.equal(resets, 2);
  assert.ok(rounds.every(n => n >= 2));
  return { steps:trace.steps.length, effectiveByRound:rounds, postGameClicks:postGame[id], resets };
}

function prepare(id, out) {
  const group = id.split("-")[0];
  const file = path.join(root, "tests/compat", `${group}.json`);
  const matrix = read(file);
  assert.deepEqual(matrix.platforms, lock.platforms);
  const samples = matrix.samples.filter(s => s.id === id);
  assert.equal(samples.length, 1);
  const [sample] = samples;
  assert.equal(sample.dir, `runs/eg100/${id}`);
  assert.equal(sample.category, group);
  assert.ok(sample.matrix.every(x => x === "support"));
  validate({ platforms:matrix.platforms, samples });
  const original = path.join(root, sample.dir);
  const project = path.join(out, "copies", id);
  fs.cpSync(original, project, { recursive:true });
  assert.equal(fingerprint(project), sample.sha256);
  const config = path.join(project, "publish.config.json");
  const data = read(config);
  data.adapt.replay = scenarios[id];
  fs.writeFileSync(config, JSON.stringify(data, null, 2) + "\n");
  return { id, original, project, file, lockHash:digest(fs.readFileSync(file)),
    sample, copyHash:fingerprint(project), tree:source(project).tree.sha };
}

function report(out, inputs, jobs) {
  const rows = [], samples = [];
  const relative = file => path.relative(out, file).replaceAll("\\", "/");
  for (const [i, input] of inputs.entries()) {
    const { id, sample, original, project, file, lockHash, copyHash, tree } = input;
    const { value:job, reason } = jobs[i];
    const dir = path.join(out, "jobs", job?.jobId ?? "missing");
    const baseline = path.join(dir, "baseline/replay.json");
    const item = { ...sample, lockHash, copyHash, jobId:job?.jobId, releaseId:job?.releaseId,
      baseline:relative(baseline), passed:false };
    samples.push(item);
    try {
      assert.equal(digest(fs.readFileSync(file)), lockHash);
      assert.equal(fingerprint(original), sample.sha256);
      assert.equal(fingerprint(project), copyHash);
      item.integrity = "passed";
      if (reason) throw reason;
      assert.equal(job.baseline?.status, "passed", job.error);
      checkDepth(id, read(baseline), { platformId:"source", payloadTreeSha256:tree,
        checks:{ browser:job.baseline } });
      assert.deepEqual(job.targets.map(t => t.platformId).sort(), [...lock.platforms].sort());
      item.passed = true;
    } catch (error) {
      item.error = error.message;
      console.error(id, item.error);
    }
    for (const platform of lock.platforms) {
      const target = job?.targets.find(t => t.platformId === platform);
      const trace = path.join(dir, "targets", platform, "evidence/replay.json");
      const row = { sample:id, platform, evidence:relative(trace), outcome:target?.outcome,
        official:target?.checks?.official, passed:false };
      rows.push(row);
      try {
        assert.ok(item.passed, item.error);
        assert.ok(["verified","candidate"].includes(target.outcome), target.reason);
        assert.equal(target.checks.browser.status, "passed");
        const release = path.join(job.releaseDir, platform);
        assert.equal(digest(fs.readFileSync(path.join(release, "game.zip"))), target.archiveSha256);
        assert.equal(inventory(path.join(release, "payload")).sha, target.payloadTreeSha256);
        Object.assign(row, checkDepth(id, read(trace), target), { passed:true,
          archiveSha256:target.archiveSha256, payloadTreeSha256:target.payloadTreeSha256 });
      } catch (error) {
        row.error = error.message;
        if (item.passed) console.error(id, platform, row.error);
      }
    }
  }
  const passed = rows.filter(r => r.passed);
  const summary = { total:rows.length, passed:passed.length,
    steps:passed.reduce((sum,r) => sum + r.steps, 0),
    byPlatform:Object.fromEntries(lock.platforms.map(p => [p, passed.filter(r => r.platform === p).length])) };
  fs.writeFileSync(path.join(out,"report.json"), JSON.stringify({ summary, samples, rows }, null, 2) + "\n");
  console.log(summary);
  if (passed.length !== rows.length) process.exitCode = 1;
}

async function main() {
  const out = fs.mkdtempSync(path.join(root, "runs/deep-"));
  console.log(out);
  Object.assign(process.env, { EASYGAME_ADAPT_HOME:out, TMP:out, TEMP:out, TMPDIR:out });
  const inputs = Object.keys(scenarios).map(id => prepare(id, out));
  const jobs = await Promise.allSettled(inputs.map(({ project }) =>
    build(project, lock.platforms, { mode:"off" })));
  report(out, inputs, jobs);
  if (process.argv.includes("--verify") && !process.exitCode) {
    const child=spawnSync(process.execPath,["--test","tests/adapt-deep.test.mjs"],{
      stdio:"inherit",cwd:root,windowsHide:true,env:{...process.env,EASYGAME_DEEP_RUN:out}
    });
    if (child.error) throw child.error;
    if (child.status!==0) process.exitCode=1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
