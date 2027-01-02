import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  applyDoctorFixes,
  listDoctorBackups,
  planDoctorFixes,
  rollbackDoctorFixes
} from "../.agents/skills/easygame/scripts/project-doctor-fix.mjs";
import { createStudioServer } from "../.agents/skills/easygame/scripts/studio.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const PUBLISH_MJS = path.join(REPO, ".agents", "skills", "easygame", "scripts", "publish.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedBrokenProject(dir) {
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.mkdirSync(path.join(dir, "styles"), { recursive: true });
  fs.writeFileSync(path.join(dir, "assets", "star.png"), "PNG", "utf8");
  fs.writeFileSync(path.join(dir, "assets", "app.js"), "console.log('ok');\n", "utf8");
  fs.writeFileSync(path.join(dir, "styles", "main.css"), ".bg { background: url(/assets/star.png); }\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "openplay.json"),
    JSON.stringify({ feedOrientation: "landscape", customDetailEntryButton: true }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "index.html"),
    [
      "<!doctype html><html><head>",
      '<meta http-equiv="Content-Security-Policy" content="default-src *">',
      '<base href="./">',
      '<link rel="stylesheet" href="/styles/main.css">',
      '<link rel="icon" href="./assets/Star.png">',
      "</head><body>",
      '<a href="javascript:void(0)">help</a>',
      "<canvas></canvas>",
      '<script src="/assets/app.js"></script>',
      "</body></html>"
    ].join("\n"),
    "utf8"
  );
}

test("planDoctorFixes is strictly read-only, applyDoctorFixes creates backup and resolves P0 issues, and rollback restores exact originals with SHA-256 verification", () => {
  const tmp = makeTempDir("eg-doc-fix-");
  try {
    seedBrokenProject(tmp);
    const beforeHtml = fs.readFileSync(path.join(tmp, "index.html"), "utf8");
    const beforeCss = fs.readFileSync(path.join(tmp, "styles", "main.css"), "utf8");
    const beforeOpenplay = fs.readFileSync(path.join(tmp, "openplay.json"), "utf8");

    // Dry-run must not mutate files or create backup directory
    const preview = planDoctorFixes({ projectDir: tmp });
    assert.equal(preview.ok, true);
    assert.equal(preview.applied, false);
    assert.ok(preview.fixCount >= 7);
    assert.equal(fs.readFileSync(path.join(tmp, "index.html"), "utf8"), beforeHtml);
    assert.equal(fs.existsSync(path.join(tmp, ".easygame-doctor-backup")), false);

    // Apply creates backup and fixes HTML, CSS, case mismatch, CSP meta, base href, javascript:void(0), and openplay.json
    const applied = applyDoctorFixes({ projectDir: tmp, apply: true });
    assert.equal(applied.ok, true);
    assert.equal(applied.applied, true);
    assert.ok(applied.backupId);
    assert.ok(applied.backupDir);
    const absBak = path.join(tmp, applied.backupDir);
    assert.equal(fs.existsSync(path.join(absBak, "backup-manifest.json")), true);
    assert.equal(fs.readFileSync(path.join(absBak, "index.html"), "utf8"), beforeHtml);

    const fixedHtml = fs.readFileSync(path.join(tmp, "index.html"), "utf8");
    assert.equal(fixedHtml.includes("Content-Security-Policy"), false);
    assert.equal(fixedHtml.includes("<base"), false);
    assert.equal(fixedHtml.includes("javascript:void(0)"), false);
    assert.ok(fixedHtml.includes('href="#"'));
    assert.ok(fixedHtml.includes('href="./styles/main.css"'));
    assert.ok(fixedHtml.includes('href="./assets/star.png"'));
    assert.ok(fixedHtml.includes('src="./assets/app.js"'));

    const fixedCss = fs.readFileSync(path.join(tmp, "styles", "main.css"), "utf8");
    assert.ok(fixedCss.includes("url(../assets/star.png)"));

    const fixedOpenplay = JSON.parse(fs.readFileSync(path.join(tmp, "openplay.json"), "utf8"));
    assert.equal(fixedOpenplay.customDetailEntryButton, false);

    // Post-fix diagnosis confirms zero remaining errors for those rules
    const remainingIds = new Set(applied.report.findings.map(f => f.id));
    assert.equal(remainingIds.has("RESOURCE_ROOT_ABSOLUTE"), false);
    assert.equal(remainingIds.has("MISSING_RESOURCE"), false);
    assert.equal(remainingIds.has("XHS_CUSTOM_CSP_META"), false);
    assert.equal(remainingIds.has("XHS_BASE_HREF_FORBIDDEN"), false);
    assert.equal(remainingIds.has("XHS_JAVASCRIPT_URI"), false);
    assert.equal(remainingIds.has("DOUYIN_LANDSCAPE_FEED_BUTTON_CONFLICT"), false);

    // Verify listDoctorBackups + rollback restores exact original files
    const backups = listDoctorBackups(tmp);
    assert.equal(backups.length, 1);
    assert.equal(backups[0].id, applied.backupId);

    const rolled = rollbackDoctorFixes({ projectDir: tmp });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.restored, true);
    assert.equal(rolled.backupId, applied.backupId);
    assert.equal(fs.readFileSync(path.join(tmp, "index.html"), "utf8"), beforeHtml);
    assert.equal(fs.readFileSync(path.join(tmp, "styles", "main.css"), "utf8"), beforeCss);
    assert.equal(fs.readFileSync(path.join(tmp, "openplay.json"), "utf8"), beforeOpenplay);
    assert.ok(rolled.report.findings.some(f => f.id === "RESOURCE_ROOT_ABSOLUTE"));

    // Tampering with a backed-up file MUST abort rollback before mutating project files
    applyDoctorFixes({ projectDir: tmp, apply: true });
    const latestBak = listDoctorBackups(tmp)[0];
    const htmlFixedAgain = fs.readFileSync(path.join(tmp, "index.html"), "utf8");
    fs.writeFileSync(path.join(tmp, latestBak.backupDir, "index.html"), "TAMPERED", "utf8");
    assert.throws(
      () => rollbackDoctorFixes({ projectDir: tmp, backupId: latestBak.id }),
      err => err.code === "BACKUP_CORRUPT"
    );
    assert.equal(fs.readFileSync(path.join(tmp, "index.html"), "utf8"), htmlFixedAgain);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ENTRY_SUBDIR_UNCONFIGURED creates publish.config.json and rollback cleanly removes newly created file", () => {
  const tmp = makeTempDir("eg-doc-dist-");
  try {
    fs.mkdirSync(path.join(tmp, "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "dist", "index.html"), "<!doctype html><html><body><canvas></canvas></body></html>", "utf8");
    const cfgPath = path.join(tmp, "publish.config.json");
    assert.equal(fs.existsSync(cfgPath), false);

    const applied = applyDoctorFixes({ projectDir: tmp, apply: true });
    assert.equal(applied.applied, true);
    assert.ok(applied.fixes.some(f => f.ruleId === "ENTRY_SUBDIR_UNCONFIGURED"));
    assert.equal(fs.existsSync(cfgPath), true);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, "utf8")).entryDir, "dist");
    assert.equal(applied.report.findings.some(f => f.id === "ENTRY_SUBDIR_UNCONFIGURED"), false);

    const rolled = rollbackDoctorFixes({ projectDir: tmp });
    assert.equal(rolled.restored, true);
    assert.deepEqual(rolled.filesRemoved, ["publish.config.json"]);
    assert.equal(fs.existsSync(cfgPath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI doctor --project --fix/--backups/--rollback and Studio /api/doctor/fix + /api/doctor/rollback work end-to-end", async () => {
  const tmp = makeTempDir("eg-doc-fix-cli-");
  const ws = path.join(tmp, "ws");
  const proj = path.join(ws, "broken-game");
  fs.mkdirSync(proj, { recursive: true });
  seedBrokenProject(proj);

  // Reject --fix / --rollback without --project
  const badFix = spawnSync(process.execPath, [PUBLISH_MJS, "doctor", "--fix", "--json"], { encoding: "utf8", windowsHide: true });
  assert.equal(badFix.status, 2);
  const badRollback = spawnSync(process.execPath, [PUBLISH_MJS, "doctor", "--rollback", "--json"], { encoding: "utf8", windowsHide: true });
  assert.equal(badRollback.status, 2);

  // CLI dry-run does not modify files
  const dry = spawnSync(process.execPath, [PUBLISH_MJS, "doctor", "--project", proj, "--fix", "--json"], { encoding: "utf8", windowsHide: true });
  assert.equal(dry.status, 0, dry.stderr);
  const dryData = JSON.parse(dry.stdout);
  assert.equal(dryData.applied, false);
  assert.ok(dryData.fixCount >= 7);

  // Studio preview + confirm apply + backups list + rollback
  const server = createStudioServer({ workspaceDir: ws, adaptV3: true });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const resDry = await fetch(`http://127.0.0.1:${port}/api/doctor/fix`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectName: "broken-game", confirm: false })
    });
    assert.equal(resDry.status, 200);
    assert.equal((await resDry.json()).applied, false);

    const resApply = await fetch(`http://127.0.0.1:${port}/api/doctor/fix`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectName: "broken-game", confirm: true })
    });
    assert.equal(resApply.status, 200);
    const applied = await resApply.json();
    assert.equal(applied.applied, true);
    assert.ok(applied.backupId);
    assert.equal(applied.report.findings.some(f => f.id === "RESOURCE_ROOT_ABSOLUTE"), false);

    const resBackups = await fetch(`http://127.0.0.1:${port}/api/doctor/backups?projectName=broken-game`);
    assert.equal(resBackups.status, 200);
    const bakJson = await resBackups.json();
    assert.equal(bakJson.backups.length, 1);

    // CLI --backups also sees the backup
    const cliBak = spawnSync(process.execPath, [PUBLISH_MJS, "doctor", "--project", proj, "--backups", "--json"], { encoding: "utf8", windowsHide: true });
    assert.equal(cliBak.status, 0, cliBak.stderr);
    assert.equal(JSON.parse(cliBak.stdout).backups.length, 1);

    // Studio rollback restores original broken HTML cleanly
    const resRollback = await fetch(`http://127.0.0.1:${port}/api/doctor/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectName: "broken-game", backupId: applied.backupId })
    });
    assert.equal(resRollback.status, 200);
    const rb = await resRollback.json();
    assert.equal(rb.restored, true);
    assert.ok(rb.report.findings.some(f => f.id === "RESOURCE_ROOT_ABSOLUTE"));

    // CLI --fix --apply followed by CLI --rollback works end-to-end
    const cliApply = spawnSync(process.execPath, [PUBLISH_MJS, "doctor", "--project", proj, "--fix", "--apply", "--json"], { encoding: "utf8", windowsHide: true });
    assert.equal(cliApply.status, 0, cliApply.stderr);
    assert.equal(JSON.parse(cliApply.stdout).applied, true);

    const cliRollback = spawnSync(process.execPath, [PUBLISH_MJS, "doctor", "--project", proj, "--rollback", "--json"], { encoding: "utf8", windowsHide: true });
    assert.equal(cliRollback.status, 0, cliRollback.stderr);
    assert.equal(JSON.parse(cliRollback.stdout).restored, true);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
