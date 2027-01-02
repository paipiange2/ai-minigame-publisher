import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const runs = path.join(root, "runs");
fs.mkdirSync(runs, { recursive: true });
const cwd = fs.mkdtempSync(path.join(runs, "install-"));
const profile = path.join(cwd, "fresh user");
const skill = ".agents/skills/easygame";
const defaultBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH || (
  process.platform === "linux" && process.env.HOME ? path.join(process.env.HOME, ".cache", "ms-playwright")
    : process.platform === "darwin" && process.env.HOME ? path.join(process.env.HOME, "Library", "Caches", "ms-playwright")
    : null
);
const env = { ...process.env, USERPROFILE: profile, HOME: profile, NO_OPEN_STUDIO: "1",
  ...(defaultBrowsersPath && fs.existsSync(defaultBrowsersPath) ? { PLAYWRIGHT_BROWSERS_PATH: defaultBrowsersPath } : {}),
  CI: "true", TMP: cwd, TEMP: cwd, TMPDIR: cwd, EASYGAME_ADAPT_HOME: path.join(cwd, "store") };
function run(command, args, codes = [0]) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 90000, windowsHide: true });
  if (result.error) throw result.error;
  assert.ok(codes.includes(result.status), `${command} ${args.join(" ")}: ${result.stderr}\n${result.stdout}`);
  return result.stdout;
}

// package-skill writes relative to its own location; leave the developer's dist intact.
console.log(cwd);
fs.cpSync(path.join(root, skill), path.join(cwd, skill), { recursive: true });
run(process.execPath, [`${skill}/scripts/package-skill.mjs`]);
const zip = "dist/easygame-skill.zip";
if (process.platform === "win32") {
  const sysTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  run(fs.existsSync(sysTar) ? sysTar : "tar.exe", ["-xf", zip]);
  run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", "easygame/scripts/install-global.ps1"]);
} else {
  run("unzip", ["-q", zip]);
  run("bash", ["easygame/scripts/install-global.sh"]);
}

const installed = path.join(profile, skill, "scripts");
assert.ok(fs.statSync(path.join(installed, "../references/adapt-v3.md")).size);
assert.ok(fs.statSync(path.join(installed, "../references/studio-v33.md")).size);
const version = fs.readFileSync(path.join(installed,'../SKILL.md'),'utf8').match(/^version: (.+)$/m)[1];
// Exercise the public launcher, including startup and profile migration, in
// the disposable user account. Tests of createStudioServer alone bypass it.
run(process.execPath, ["--input-type=module", "-e", `
  import { startStudioServer } from ${JSON.stringify(pathToFileURL(path.join(installed,"studio.mjs")).href)};
  const { server, url } = await startStudioServer({ openBrowser: false, workspaceDir: process.cwd(), port: 0 });
  try {
    const response = await fetch(url);
    const html = await response.text();
    if (!response.ok || !['adaptHistory','publishJobs','checkEnvironment','promoRun','promoCheck','importZipBtn','importGitBtn','fixProjectDoctorBtn','rollbackProjectDoctorBtn'].every(id=>html.includes(id)))
      throw Error('Studio missing V3 controls');
    const state = await (await fetch(url+'/api/state')).json();
    if (state.version !== ${JSON.stringify(version)}) throw Error('Unexpected Studio version');
  } finally { server.close(); }
`]);
const cli = (name, args, codes) => JSON.parse(run(process.execPath,
  [path.join(installed, `${name}.mjs`), ...args, "--json"], codes));
fs.cpSync(path.join(root, "tests/fixtures/portable"), path.join(cwd, "game"), { recursive: true });
assert.equal(cli('publish',['version']).version,version);
cli("publish", ["list"]);
cli("publish", ["inspect", "game"]);
const docDry = cli("publish", ["doctor", "--project", "game", "--fix"]);
assert.equal(docDry.ok, true);
assert.equal(docDry.applied, false);
const check = cli('publish',['preflight','game','--platforms','itch-io,crazygames']);
assert.equal(check.check.rows.length,2);
const kit = cli('publish',['promo','game','--parts','copy','--languages','zh-CN,en']);
assert.deepEqual(Object.keys(kit.copy),['zh-CN','en']);
assert.ok(fs.statSync(path.join(kit.output,'materials.zip')).size);
cli("publish", ["pack", "game", "--platforms", "itch-io", "--out", "legacy"]);
assert.ok(fs.statSync(path.join(cwd, "legacy/publish-report.json")).size);
const targets = ["itch-io", "taptap-play"];
const args = ["game", "--platforms", targets.join(",")];
const plan = cli("adapt", ["plan", ...args]);
assert.deepEqual(plan.targets.map(t => t.platformId), targets);
const job = cli("adapt", ["build", ...args], [0, 3]);
assert.deepEqual(job.targets.map(t => t.platformId), targets);
const saved = cli("adapt", ["status", job.jobId], job.status === "partial" ? [3] : [0]);
assert.equal(saved.status, job.status);
assert.equal(saved.releaseId, job.releaseId);
for (const t of job.targets) {
  assert.ok(["candidate", "verified"].includes(t.outcome), t.reason);
  assert.equal(t.checks.zip, "passed");
  assert.equal(t.checks.assets, "passed");
  assert.ok(fs.statSync(path.join(job.releaseDir, t.platformId, "game.zip")).size);
  if (process.env.EASYGAME_REQUIRE_BROWSER === "1") assert.equal(t.checks.browser.status, "passed");
  console.log(t.platformId, t.outcome, t.checks.browser.status);
}
