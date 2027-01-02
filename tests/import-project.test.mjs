import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createZipFromDir } from "../.agents/skills/easygame/scripts/publish.mjs";
import { createStudioServer } from "../.agents/skills/easygame/scripts/studio.mjs";
import {
  importGitRepo,
  importZipBuffer,
  importZipFile,
  precheckZipArchive,
  sanitizeProjectFolderName,
  validateGitRepoUrl
} from "../.agents/skills/easygame/scripts/import-project.mjs";
import { pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const DEMO = path.join(REPO, "examples", "demo-h5");
const PUBLISH_MJS = path.join(REPO, ".agents", "skills", "easygame", "scripts", "publish.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildCraftedZip(entries) {
  // Minimal stored PKZIP builder to test malicious headers (ZIP Slip, symlinks, declared size bombs)
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const dataBuf = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || "", "utf8");
    const declaredSize = e.declaredSize ?? dataBuf.length;
    const extAttrs = e.externalAttrs ?? 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(declaredSize, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, dataBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x0314, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(declaredSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(extAttrs, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += 30 + nameBuf.length + dataBuf.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("sanitizeProjectFolderName blocks traversal, empty, and Windows reserved names", () => {
  assert.equal(sanitizeProjectFolderName("my-game.zip"), "my-game");
  assert.equal(sanitizeProjectFolderName("  星光 捕手.zip "), "星光-捕手");
  assert.throws(() => sanitizeProjectFolderName(".."), /INVALID_PROJECT_NAME|无效/);
  assert.throws(() => sanitizeProjectFolderName("CON.zip"), /INVALID_PROJECT_NAME|无效/);
  assert.throws(() => sanitizeProjectFolderName("   "), /INVALID_PROJECT_NAME|无效/);
});

test("importZipBuffer unwraps nested container folders, runs inspect/doctor, and guards overwrite", () => {
  const tmp = makeTempDir("eg-imp-nested-");
  try {
    const src = path.join(tmp, "src-nested");
    const nested = path.join(src, "release-v1", "inner-game");
    fs.mkdirSync(nested, { recursive: true });
    fs.cpSync(DEMO, nested, { recursive: true });

    const zipPath = path.join(tmp, "nested-demo.zip");
    createZipFromDir(src, zipPath, { reproducible: true });

    const ws = path.join(tmp, "ws");
    fs.mkdirSync(ws, { recursive: true });

    const res = importZipFile(zipPath, { workspaceDir: ws });
    assert.equal(res.ok, true);
    assert.equal(res.projectName, "nested-demo");
    assert.equal(res.unwrappedLevels, 2);
    assert.equal(res.detectedKind, "h5-web");
    assert.equal(fs.existsSync(path.join(res.projectDir, "index.html")), true);
    assert.ok(res.doctorSummary.pass > 0);

    // Second import without overwrite fails with PROJECT_EXISTS
    assert.throws(
      () => importZipFile(zipPath, { workspaceDir: ws }),
      err => err.code === "PROJECT_EXISTS"
    );

    // Explicit overwrite succeeds
    const res2 = importZipFile(zipPath, { workspaceDir: ws, overwrite: true });
    assert.equal(res2.ok, true);
    assert.equal(res2.projectName, "nested-demo");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("precheckZipArchive and importZipBuffer reject ZIP Slip, symlinks, and unpacked size bombs", () => {
  const tmp = makeTempDir("eg-imp-sec-");
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(ws, { recursive: true });
  try {
    const slipZip = buildCraftedZip([{ name: "../escape.txt", data: "pwned" }]);
    assert.throws(() => importZipBuffer({ zipBuffer: slipZip, workspaceDir: ws, projectName: "slip" }));
    assert.equal(fs.existsSync(path.join(tmp, "escape.txt")), false);

    const symlinkZip = buildCraftedZip([{ name: "link.txt", data: "/etc/passwd", externalAttrs: (0o120777 << 16) >>> 0 }]);
    assert.throws(
      () => precheckZipArchive(symlinkZip),
      err => err.code === "ZIP_SYMLINK_FORBIDDEN"
    );

    const bombZip = buildCraftedZip([{ name: "huge.bin", data: "x", declaredSize: 200 * 1024 * 1024 }]);
    assert.throws(
      () => precheckZipArchive(bombZip),
      err => err.code === "ZIP_UNPACKED_TOO_LARGE"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI publish.mjs import and Studio POST /api/projects/import-zip both import ZIPs cleanly", async () => {
  const tmp = makeTempDir("eg-imp-cli-");
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const zipPath = path.join(tmp, "star-demo.zip");
  createZipFromDir(DEMO, zipPath, { reproducible: true });

  const server = createStudioServer({ workspaceDir: ws, adaptV3: true });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    // 1. CLI import
    const cli = spawnSync(
      process.execPath,
      [PUBLISH_MJS, "import", zipPath, "--workspace", ws, "--name", "cli-imported", "--json"],
      { encoding: "utf8", windowsHide: true }
    );
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    const cliReport = JSON.parse(cli.stdout);
    assert.equal(cliReport.ok, true);
    assert.equal(cliReport.projectName, "cli-imported");
    assert.equal(fs.existsSync(path.join(ws, "cli-imported", "index.html")), true);

    // 2. Studio raw binary ZIP upload
    const bytes = fs.readFileSync(zipPath);
    const resBin = await fetch(`http://127.0.0.1:${port}/api/projects/import-zip?fileName=studio-bin.zip`, {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: bytes
    });
    assert.equal(resBin.status, 200);
    const binData = await resBin.json();
    assert.equal(binData.ok, true);
    assert.equal(binData.projectName, "studio-bin");
    assert.ok(binData.projects.some(p => p.name === "studio-bin"));

    // 3. Studio JSON base64 upload & duplicate rejection
    const resJson = await fetch(`http://127.0.0.1:${port}/api/projects/import-zip`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "studio-json.zip", zipBase64: bytes.toString("base64") })
    });
    assert.equal(resJson.status, 200);
    const jsonData = await resJson.json();
    assert.equal(jsonData.projectName, "studio-json");

    const dup = await fetch(`http://127.0.0.1:${port}/api/projects/import-zip?fileName=studio-bin.zip`, {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: bytes
    });
    assert.equal(dup.status, 400);
    assert.equal((await dup.json()).ok, false);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("validateGitRepoUrl enforces https-only, blocks credentials and flag injection", () => {
  assert.equal(validateGitRepoUrl("https://github.com/example/my-game.git").defaultName, "my-game");
  assert.throws(() => validateGitRepoUrl("ssh://git@github.com/a/b.git"), err => err.code === "INVALID_GIT_URL");
  assert.throws(() => validateGitRepoUrl("file:///tmp/repo"), err => err.code === "INVALID_GIT_URL");
  assert.throws(() => validateGitRepoUrl("https://user:pass@github.com/a/b.git"), err => err.code === "INVALID_GIT_URL");
  assert.throws(() => validateGitRepoUrl("--upload-pack=evil"), err => err.code === "INVALID_GIT_URL");
  assert.throws(() => validateGitRepoUrl("https://github.com/a/b.git?x=1"), err => err.code === "INVALID_GIT_URL");
});

test("importGitRepo, CLI publish.mjs import-git, and Studio POST /api/projects/import-git shallow-clone safely and strip .git", async () => {
  const tmp = makeTempDir("eg-imp-git-");
  const repoDir = path.join(tmp, "origin-repo");
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(path.join(repoDir, "games", "star"), { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.cpSync(DEMO, path.join(repoDir, "games", "star"), { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com"
  };
  const git = (args) => {
    const r = spawnSync("git", args, { cwd: repoDir, encoding: "utf8", env: gitEnv, windowsHide: true });
    assert.equal(r.status, 0, r.stderr || r.stdout);
  };
  git(["init"]);
  git(["add", "."]);
  git(["commit", "-m", "init"]);

  const repoUrl = pathToFileURL(repoDir).href;
  const prevAllow = process.env.EASYGAME_ALLOW_LOCAL_GIT;
  process.env.EASYGAME_ALLOW_LOCAL_GIT = "1";
  const server = createStudioServer({ workspaceDir: ws, adaptV3: true });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    // Direct API with subdir
    const direct = importGitRepo({
      repoUrl,
      workspaceDir: ws,
      subdir: "games/star",
      projectName: "git-star",
      allowLocalFile: true
    });
    assert.equal(direct.ok, true);
    assert.equal(direct.sourceType, "git");
    assert.equal(direct.detectedKind, "h5-web");
    assert.equal(fs.existsSync(path.join(direct.projectDir, "index.html")), true);
    assert.equal(fs.existsSync(path.join(direct.projectDir, ".git")), false, ".git must be stripped");

    // Duplicate without overwrite fails
    assert.throws(
      () => importGitRepo({ repoUrl, workspaceDir: ws, subdir: "games/star", projectName: "git-star", allowLocalFile: true }),
      err => err.code === "PROJECT_EXISTS"
    );

    // Invalid branch flag injection rejected
    assert.throws(
      () => importGitRepo({ repoUrl, workspaceDir: ws, branch: "--evil", allowLocalFile: true }),
      err => err.code === "INVALID_GIT_REF"
    );

    // CLI publish.mjs import-git
    const cli = spawnSync(
      process.execPath,
      [PUBLISH_MJS, "import-git", repoUrl, "--subdir", "games/star", "--workspace", ws, "--name", "cli-git-game", "--json"],
      { encoding: "utf8", env: { ...process.env, EASYGAME_ALLOW_LOCAL_GIT: "1" }, windowsHide: true }
    );
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    const cliData = JSON.parse(cli.stdout);
    assert.equal(cliData.projectName, "cli-git-game");
    assert.equal(fs.existsSync(path.join(ws, "cli-git-game", "index.html")), true);

    // Studio POST /api/projects/import-git
    const res = await fetch(`http://127.0.0.1:${port}/api/projects/import-git`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoUrl, subdir: "games/star", projectName: "studio-git-game" })
    });
    assert.equal(res.status, 200);
    const studioData = await res.json();
    assert.equal(studioData.ok, true);
    assert.equal(studioData.projectName, "studio-git-game");
    assert.ok(studioData.projects.some(p => p.name === "studio-git-game"));
  } finally {
    if (prevAllow === undefined) delete process.env.EASYGAME_ALLOW_LOCAL_GIT;
    else process.env.EASYGAME_ALLOW_LOCAL_GIT = prevAllow;
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
