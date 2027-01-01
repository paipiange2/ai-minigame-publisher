import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { confirmRelease, destinationFor, issueScope, remoteReceipt } from "../.agents/skills/easygame/scripts/adapt/delivery.mjs";
import { digest, inventory, read, write } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";

const publish = fileURLToPath(new URL("../.agents/skills/easygame/scripts/publish.mjs", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/portable/", import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eg-delivery-"));
const project = path.join(tmp, "game");
const original = path.join(tmp, "original");
const configPath = path.join(project, "publish.config.json");
const previous = process.env.EASYGAME_ADAPT_HOME;
const itch = "itch-io", tap = "taptap-play", toy = "bilibili-toy";
let job;

test.before(async () => {
  fs.cpSync(fixture, project, { recursive: true });
  write(configPath, { ...read(configPath), cover: "cover.png", exclude: ["cover.png"], platforms: {
    [itch]: { target: "tester/stars:beta", account: "tester", apiKey: "fake-private-key" },
    [tap]: { devId: "12", appId: "34", screenOrientation: 0 },
    [toy]: { mode: "update", toyId: "123" }
  } });
  fs.writeFileSync(path.join(project, "cover.png"), "original-cover");
  process.env.EASYGAME_ADAPT_HOME = original;
  job = await build(project, [itch, tap, toy, "crazygames"]);
  assert.ok(job.releaseId, job.error);
  assert.ok(job.targets.every(t => ["verified", "candidate"].includes(t.outcome)), JSON.stringify(job.targets));

  // Intercept every binary lookup and launch, even if official CLIs are installed.
  fs.writeFileSync(path.join(tmp, "mock.mjs"), `
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import { fileURLToPath } from "node:url";
    const fake = fileURLToPath(new URL("./fake.mjs", import.meta.url));
    const spawn = child.spawnSync;
    child.spawnSync = (bin, args, options) => {
      if (["where.exe", "which"].includes(bin)) return { status: 0, stdout: fake };
      if (bin !== fake) throw Error("unexpected command " + bin);
      return spawn(process.execPath, [fake, ...args], options);
    };
    syncBuiltinESMExports();
    if (process.env.EXPIRE) Date.now = () => Number(process.env.EXPIRE);
  `);
  fs.writeFileSync(path.join(tmp, "fake.mjs"), `
    import fs from "node:fs";
    import { digest, inventory } from ${JSON.stringify(new URL("../.agents/skills/easygame/scripts/adapt/snapshot.mjs", import.meta.url).href)};
    const [step, ...args] = process.argv.slice(2);
    const sha = step === "update" ? inventory(args[1]).sha : ["app","audit:submit"].includes(step) ? null : digest(fs.readFileSync(args[0]));
    fs.appendFileSync(process.env.CALLS, JSON.stringify({ cwd: process.cwd(), step, args, sha }) + "\\n");
    if (process.env.FAIL === step) {
      console.log(JSON.stringify({status: "failed"})); process.exitCode = 1;
    } else if (process.env.TIMEOUT === step) {
      console.error("timed out"); process.exitCode = 1;
    } else if (step==="app") {
      const action=args[0], bindFile=process.env.CALLS+".main";
      const bound=fs.existsSync(bindFile);
      let result;
      if(action==="list-packages"){
        const id=process.env.REPLACED || (bound?"12345":null);
        result={list:[{package_id:"12345",type:"h5",status:"ready"}],
          current_bindings:id?[{slot:"main",package_id:id}]:[],
          package_slots:{main:{available:true,expected:id?{kind:"h5",h5_version_id:id}:{kind:"none"}}}};
      }else if(action==="select-package"){
        const body=JSON.parse(fs.readFileSync("bind-main.json"));
        if(body.slot!=="main"||body.expected.kind!=="none"||body.package.id!=="12345") throw Error("bad bind");
        fs.writeFileSync(bindFile,body.package.id);
        result={package_id:body.package.id};
      }else if(action==="prepare-review-snapshot") result={version_id:"345",status:"ready"};
      else if(action==="precheck-review") result={version_id:"345",preaudit_status:"passed",blockers:process.env.BLOCK?[{}]:[]};
      else throw Error("unexpected operation");
      console.log(JSON.stringify({ok:true,data:{status:"completed",result}}));
    } else if (process.env.EMPTY !== step) {
      const status = step === "audit:submit" ? "submitted" : "uploaded";
      console.log(JSON.stringify({data: {status, task_id: "local-42", h5VersionId:step==="upload-h5-package"?12345:undefined}}));
    }
  `);
});

test.after(() => {
  if (previous === undefined) delete process.env.EASYGAME_ADAPT_HOME;
  else process.env.EASYGAME_ADAPT_HOME = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function setup(mockChecks = true) {
  const home = fs.mkdtempSync(path.join(tmp, "case-"));
  process.env.EASYGAME_ADAPT_HOME = home;
  for (const name of ["jobs", "releases"]) fs.cpSync(path.join(original, name), path.join(home, name), { recursive: true });
  const dir = path.join(home, "releases", job.releaseId);
  // In the browser-free CI job simulate prior browser receipts only for mock
  // deliveries. Verification tests always exercise the unmodified build.
  if (mockChecks && job.baseline.status === "not_run") {
    const release = read(path.join(dir, "release.json"));
    for (const t of release.targets.filter(t => !t.official)) {
      t.checks.browser = { status: "passed", environment: "mock-browser" };
      t.checksDigest = digest(t.checks);
      t.outcome = "verified";
      write(path.join(dir, t.platformId, "manifest.json"), { ...t, sourceTreeSha256: release.sourceTreeSha256 });
    }
    write(path.join(dir, "release.json"), release);
    write(path.join(home, "jobs", job.jobId, "job.json"), { ...job, targets: release.targets, releaseDigest: digest(release) });
  }
  const calls = path.join(home, "calls.ndjson");
  const out = `${home}-out`;
  function cli(ids, command, flags = [], env = {}) {
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(path.join(tmp, "mock.mjs")).href,
      publish, command, project, "--out", out, "--release", job.releaseId, "--platforms", ids, "--json", ...flags],
      { encoding: "utf8", env: { ...process.env, CALLS: calls, ...env } });
    assert.ok(result.stdout, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.ok(!result.stdout.includes("fake-private-key"));
    return report;
  }
  return { home, dir, out, cli,
    plan: ids => cli(ids, "plan"),
    submit: (ids, scope, env) => cli(ids, "run", ["--execute", "--confirm-submit", "--scope", scope], env),
    calls: () => fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").map(JSON.parse) : [] };
}

test("verify replays the original archive and directory, never rebuilds or rewrites a release", async () => {
  const { home, dir } = setup(false);
  const entry = path.join(project, "index.html"), bytes = fs.readFileSync(entry);
  const before = inventory(dir).sha, jobs = inventory(path.join(home, "jobs")).sha;
  fs.writeFileSync(entry, "not a game");
  try {
    const report = await verifyRelease(job.releaseId, [tap, toy, "crazygames"]);
    assert.equal(report.releaseId, job.releaseId);
    assert.deepEqual(report.targets.map(t => t.platformId), [tap, toy, "crazygames"]);
    assert.equal(report.status, "partial", JSON.stringify(report.targets));
    for (const row of report.targets) {
      assert.equal(row.checks?.zip, "passed", row.reason);
      assert.equal(row.checks.browser.status, job.baseline.status);
      if (job.baseline.status === "passed") {
        assert.equal(row.checks.browser.interaction, job.baseline.interaction);
        assert.ok(fs.statSync(path.join(row.evidence, "start.png")).size > 0);
      }
    }
    assert.equal(report.targets[2].outcome, "candidate");
    assert.equal(report.targets[2].checks.official, "not_run");
    assert.equal(inventory(dir).sha, before);
    assert.equal(inventory(path.join(home, "jobs")).sha, jobs);
    assert.deepEqual(fs.readdirSync(path.join(home, "releases")), [job.releaseId]);
  } finally { fs.writeFileSync(entry, bytes); }
});

test("verify fails closed on unregistered targets, ZIP or directory drift", async () => {
  const { dir, plan } = setup(false);
  await assert.rejects(verifyRelease(job.releaseId, ["youtube-playables"]), { code: "BAD_PLATFORM" });
  await assert.rejects(verifyRelease(job.releaseId, [itch, itch]), { code: "BAD_PLATFORM" });
  fs.appendFileSync(path.join(dir, itch, "game.zip"), "!");
  fs.appendFileSync(path.join(dir, toy, "payload", "assets/star.svg"), "!");
  const report = await verifyRelease(job.releaseId, [itch, toy]);
  assert.equal(report.status, "failed");
  assert.deepEqual(report.targets.map(t => t.code), ["RELEASE_STALE", "RELEASE_STALE"]);
  assert.equal(plan(itch).code, "RELEASE_STALE");
  assert.equal(plan(toy).code, "RELEASE_STALE");
});

test("adapt verify CLI reports the existing release even if the original entry disappears", () => {
  const { home } = setup(false);
  const entry = path.join(project, "index.html"), bytes = fs.readFileSync(entry);
  fs.unlinkSync(entry);
  try {
    const cli = spawnSync(process.execPath, [path.join(path.dirname(publish), "adapt.mjs"),
      "verify", job.releaseId, "--platforms", tap, "--json"], { encoding: "utf8" });
    assert.equal(cli.status, job.baseline.status === "passed" ? 0 : 3, cli.stdout + cli.stderr);
    const result = JSON.parse(cli.stdout);
    assert.equal(result.releaseId, job.releaseId);
    assert.deepEqual(result.targets.map(t => t.platformId), [tap]);
    assert.deepEqual(fs.readdirSync(path.join(home, "jobs")), [job.jobId]);
  } finally { fs.writeFileSync(entry, bytes); }
});

test("Bilibili requires an explicit create or a valid update; auditing is not live", () => {
  const confirm = cfg => {
    const destination = destinationFor(toy, cfg, false);
    const scopeDigest = digest(destination);
    return confirmRelease({ scopeDigest, destinations:[destination], prepared:[{outcome:"verified"}] }, issueScope(scopeDigest).scope);
  };
  for (const cfg of [{}, {toyId:"123"}, {mode:"create",toyId:"123"}, {mode:"updat"},
    {mode:"update"}, {mode:"update",toyId:"0"}, {mode:"update",toyId:"123x"}])
    assert.throws(()=>confirm(cfg),{code:"BAD_DESTINATION"});
  assert.equal(confirm({mode:"create"}).destinations[0].mode,"create");
  assert.equal(confirm({mode:"update",toyId:"123"}).destinations[0].toyId,"123");
  assert.equal(remoteReceipt({exitCode:0,stdout:'{"data":{"status":"auditing"}}'},"toy").status,"submitted");
});

test("expired, mismatched, replayed and candidate confirmations never launch a CLI", () => {
  const { plan, submit, calls } = setup();
  const ids = `${itch},${tap}`;
  const review = plan(ids);
  assert.equal(review.destinations[0].action, "update_live_channel");
  assert.equal(review.destinations[0].channel, "beta");
  assert.equal(submit(ids, review.scope, { EXPIRE: String(review.expiresAt) }).code, "SCOPE_EXPIRED");
  const { scope } = plan(ids);
  assert.equal(submit(`${tap},${itch}`, scope).code, "RELEASE_STALE");
  assert.equal(submit(ids, scope).code, "SCOPE_REPLAY");
  assert.equal(submit("crazygames", plan("crazygames").scope).code, "NOT_VERIFIED");
  assert.deepEqual(calls(), []);
});

test("source asset, excluded cover, remote account, and validation changes invalidate the review", () => {
  const { plan, submit, calls, dir } = setup();
  for (const [file, replacement] of [
    [path.join(project, "assets/star.svg"), "edited"],
    [path.join(project, "cover.png"), "edited"],
    [configPath, fs.readFileSync(configPath, "utf8").replace('"tester"', '"other"')],
    [path.join(dir, itch, "manifest.json"), "{}"]
  ]) {
    const { scope } = plan(itch);
    const before = fs.readFileSync(file);
    fs.writeFileSync(file, replacement);
    try { assert.equal(submit(itch, scope).code, "RELEASE_STALE", file); }
    finally { fs.writeFileSync(file, before); }
    assert.equal(submit(itch, scope).code, "SCOPE_REPLAY");
  }
  assert.deepEqual(calls(), []);
});

test("mock CLIs consume the checked bytes, record receipts, and retry only definite failures", () => {
  const { plan, submit, calls, dir, out } = setup();
  const ids = `${tap},${toy},${itch}`;
  const { scope } = plan(ids);
  const first = submit(ids, scope, { FAIL: "push" });
  assert.deepEqual(first.results?.map(r => r.status), ["submitted", "uploaded", "failed"], JSON.stringify(first));
  const writes=()=>calls().filter(c=>c.step!=="app");
  const [upload, audit, update, push] = writes();
  assert.deepEqual(calls().filter(c=>c.step==="app").map(c=>c.args[0]),[
    "list-packages","select-package","list-packages","prepare-review-snapshot","precheck-review","prepare-review-snapshot","list-packages"
  ]);
  assert.equal(upload.cwd, path.join(dir, tap));
  assert.equal(upload.args[0], "game.zip");
  assert.equal(upload.sha, job.targets.find(t => t.platformId === tap).archiveSha256);
  assert.equal(audit.step, "audit:submit");
  assert.equal(update.args[1], path.join(dir, toy, "payload"));
  assert.equal(update.sha, job.targets.find(t => t.platformId === toy).payloadTreeSha256);
  assert.equal(push.args[1], "tester/stars:beta");
  assert.equal(push.sha, job.targets.find(t => t.platformId === itch).archiveSha256);
  const history = read(path.join(out, "publish-history.json"));
  assert.equal(history.entries[0].platforms[0].receipt.remote[1].taskId, "local-42");
  for (const file of ["publish-history.json", "publish-report.json", "launchpad.html"])
    assert.ok(!fs.readFileSync(path.join(out, file), "utf8").includes(scope));
  assert.equal(submit(ids, scope).code, "SCOPE_REPLAY");
  assert.equal(submit(tap, plan(tap).scope).code, "ALREADY_SUBMITTED");
  assert.equal(writes().length, 4);
  const retry = submit(ids, plan(ids).scope);
  assert.deepEqual(retry.results.map(r => r.status), ["blocked", "blocked", "uploaded"]);
  assert.equal(writes().length, 5);
  assert.equal(calls().at(-1).step, "push");
});

test("preview is deduplicated, itch preview stays local, uncertain receipts require reconciliation", () => {
  const { plan, cli, submit, calls } = setup();
  cli(itch, "run", ["--execute"]);
  assert.deepEqual(calls(), []);
  assert.equal(cli(toy, "run", ["--execute"]).results[0].status, "uploaded");
  assert.equal(cli(toy, "run", ["--execute"]).code, "ALREADY_SUBMITTED");
  for (const [id, env] of [[itch, { TIMEOUT: "push" }], [tap, { EMPTY: "upload-h5-package" }]]) {
    const result = submit(id, plan(id).scope, env);
    assert.equal(result.results[0].status, "unknown");
    assert.equal(result.ok, false);
    assert.equal(submit(id, plan(id).scope).code, "ALREADY_SUBMITTED");
  }
  assert.deepEqual(calls().map(c => c.step), ["update", "push", "upload-h5-package"]);
});

test("TapTap preserves an uploaded draft when audit fails and prevents a second upload", () => {
  const { plan, submit, calls } = setup();
  const report = submit(tap, plan(tap).scope, { FAIL: "audit:submit" });
  assert.equal(report.ok, false);
  assert.equal(report.results[0].status, "uploaded");
  assert.equal(report.results[0].receipt.code, "AUDIT_FAILED");
  assert.equal(submit(tap, plan(tap).scope).code, "ALREADY_SUBMITTED");
  assert.deepEqual(calls().filter(c=>c.step!=="app").map(c => c.step), ["upload-h5-package", "audit:submit"]);
});

test("TapTap does not review another main package or override a review blocker",()=>{
  for(const [env,code] of [[{REPLACED:"888"},"BIND_CONFLICT"],[{BLOCK:"1"},"REVIEW_REQUIRED"]]) {
    const {plan,submit,calls}=setup();
    const result=submit(tap,plan(tap).scope,env);
    assert.equal(result.results[0].code,code,JSON.stringify(result));
    assert.equal(result.ok,false);
    assert.ok(!calls().some(c=>c.step==="audit:submit"));
    if(env.REPLACED) assert.ok(!calls().some(c=>c.args[0]==="select-package"));
    assert.equal(submit(tap,plan(tap).scope).code,"ALREADY_SUBMITTED");
  }
});
