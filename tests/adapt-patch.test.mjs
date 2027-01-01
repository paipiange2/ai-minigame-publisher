import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyPatch } from "../.agents/skills/easygame/scripts/adapt/patch.mjs";

const event = 'document.dispatchEvent(new Event("easygame:ready"));';
const context = { taskId: "job_1:youtube-playables:1", issue: "READY_HOOK_MISSING" };
const sha = source => createHash("sha256").update(source).digest("hex");

function fixture(t, sources = { "main.js": "draw();\n" }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adapt-patch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, contents] of Object.entries(sources)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), contents);
  }
  const read = file => fs.readFileSync(path.join(root, file), "utf8");
  const edit = (before, after, file = "main.js") => ({ file, before, after, baseSha256: sha(sources[file] || "") });
  const run = (edits, extra = {}, options = {}) => applyPatch(root, {
    schemaVersion: 1, ...context, reason: "补齐就绪通知", edits, expectedChecks: ["interactive-once"], ...extra
  }, { ...context, files: Object.keys(sources), ...options });
  return { root, edit, read, run };
}

test("literal edits use original offsets, preserve BOM/CRLF and report actual changed lines", t => {
  const file = "src/main.js";
  const { edit, read, run } = fixture(t, { [file]: "\uFEFFconst a = 1, b = 2;\r\ndraw();\r\nbind();" });
  const edits = [edit("bind();", `bind();\r\n${event}`, file), edit("2", "3", file), edit("1", "2", file)];
  const result = run(edits);
  assert.deepEqual(result.files, [file]);
  assert.match(result.parser, /^(acorn|fallback)$/);
  assert.equal(read(file), `\uFEFFconst a = 2, b = 3;\r\ndraw();\r\nbind();\r\n${event}`);
  assert.match(result.diff, /^--- a\/src\/main\.js\n\+\+\+ b\/src\/main\.js\n@@ -1,1 \+1,1 @@/);
  assert.ok(result.diff.includes("-\uFEFFconst a = 1, b = 2;\r\n+\uFEFFconst a = 2, b = 3;"));
  assert.ok(result.diff.includes(`+${event}\n`));
  assert.throws(() => run(edits), { code: "PATCH_STALE" });
});

test("schema, context, size, line and edit limits reject before writing", t => {
  const { edit, run, read } = fixture(t);
  const good = edit("draw();", event);
  for (const bad of [{ schemaVersion: 2 }, { reason: "" }, { expectedChecks: [] }, { command: "bad" },
    { edits: [] }, { edits: [{ ...good, passed: true }] }, { edits: [edit("", event)] }, { edits: [edit("draw();", "\ud800")] }])
    assert.throws(() => run([good], bad), { code: "PATCH_SCHEMA" });
  for (const bad of [{ taskId: "other" }, { issue: "other" }])
    assert.throws(() => run([good], bad), { code: "PATCH_CONTEXT" });
  for (const edits of [Array(17).fill(good), [edit("draw();", "中".repeat(22000))], [edit("draw();", "\r".repeat(200))]])
    assert.throws(() => run(edits), { code: "PATCH_LIMIT" });
  assert.equal(read("main.js"), "draw();\n");
});

test("reject ambiguous (including overlapping matches), missing and intersecting edits", t => {
  const { edit, run } = fixture(t, { "main.js": "const label = 'aaa'; draw(); draw();" });
  for (const target of ["aa", "draw();", "missing"])
    assert.throws(() => run([edit(target, "x")]), { code: "PATCH_MATCH" });
  assert.throws(() => run([edit("label", "x"), edit("bel =", "n =")]), { code: "PATCH_OVERLAP" });
});

test("validate the entire batch before any write; allow multiple files and module syntax", t => {
  const file = "lib.mjs";
  const { edit, run, read, root } = fixture(t, { "main.js": "draw();", [file]: "export const delay = 5;" });
  const first = edit("draw();", `draw();\n${event}`), second = edit("5", "6", file);
  const original = fs.statSync(path.join(root, "main.js"));
  for (const [bad, code] of [[{ ...second, baseSha256: sha("") }, "PATCH_STALE"], [edit("5", "(", file), "PATCH_SYNTAX"]]) {
    assert.throws(() => run([first, bad]), { code });
    assert.equal(read("main.js"), "draw();");
    assert.equal(fs.statSync(path.join(root, "main.js")).ino, original.ino);
    assert.equal(read(file), "export const delay = 5;");
    assert.deepEqual(fs.readdirSync(root).sort(), [file, "main.js"]);
  }
  const result = run([first, second]);
  assert.match(result.diff, /\+\+\+ b\/lib.mjs/);
  assert.equal(read(file), "export const delay = 6;");
});

test("a failed second rename restores the first file and clears staging files", t => {
  const sources = { "a.js": "draw();", "b.js": "bind();" };
  const { edit, run, read, root } = fixture(t, sources);
  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (to === path.join(root, "b.js")) throw Object.assign(new Error("locked"), { code: "EBUSY" });
      return rename(from, to);
    };
    assert.throws(() => run(Object.entries(sources).map(([file, text]) => edit(text, text + event, file))), { code: "EBUSY" });
  } finally {
    fs.renameSync = rename;
  }
  assert.deepEqual(fs.readdirSync(root).sort(), Object.keys(sources));
  for (const [file, text] of Object.entries(sources)) assert.equal(read(file), text);
});

test("a transient rename lock retries without leaving staging files", t => {
  const { edit, run, read, root } = fixture(t, { "main.js": "draw();" });
  const rename = fs.renameSync;
  let failures = 2;
  try {
    fs.renameSync = (from, to) => {
      if (to === path.join(root, "main.js") && failures-- > 0)
        throw Object.assign(new Error("locked"), { code: "EBUSY" });
      return rename(from, to);
    };
    run([edit("draw();", `draw();\n${event}`)]);
  } finally {
    fs.renameSync = rename;
  }
  assert.match(read("main.js"), /easygame:ready/);
  assert.deepEqual(fs.readdirSync(root), ["main.js"]);
});

test("even allowed paths cannot address protected files, aliases, traversal or links", t => {
  const { root, edit, run } = fixture(t);
  const target = path.join(root, "main.js");
  const good = edit("draw();", event);
  assert.throws(() => run([good], {}, { files: ["else.js"] }), { code: "PATCH_FILE" });
  fs.linkSync(target, path.join(root, "linked.js"));
  fs.symlinkSync(root, path.join(root, "sub"), "junction");
  for (const file of ["main.js", "linked.js", "sub/main.js", target, "../main.js", "src/../main.js", "src\\main.js",
    ".hidden/a.js", "main.js:stream.js", "index.htm", "other.html", "main.css", "tests/game.js", "validate.mjs",
    "platform-rules.js", "snapshots/game.js", "publish.config.js", "credentials.js", "package-lock.js", "vendor/game.js",
    "node_modules/a.js", "wx-sdk.js", "sdk/official.js"])
    assert.throws(() => run([{ ...good, file }], {}, { files: [file] }), { code: "PATCH_FILE" }, file);
});

test("only executable inline script bodies can change, never HTML or script boundaries", t => {
  const html = `<!DOCTYPE html><title>title</title><!-- <script>fake();</script> -->
<div title="<script>attr();</script>">body</div>
<textarea><script>text();</script></textarea>
<script type="application/json">{"rules":1}</script>
<script src="app.js">external();</script>
<SCRIPT data-id=">" type="module">draw();</SCRIPT>
<script>const x = 1;</script>`;
  const file = "index.html";
  const { edit, read, run } = fixture(t, { [file]: html });
  for (const before of ["title</title>", "fake();", "attr();", "body", "text();", '{"rules":1}', "external();",
    'data-id=">"', "draw();</SCRIPT>", "</SCRIPT>\n<script>const"]) {
    assert.throws(() => run([edit(before, event, file)]), { code: "PATCH_HTML" }, before);
  }
  assert.throws(() => run([edit("draw();", 'const s = "</sCrIPT ><img>";', file)]), { code: "PATCH_HTML" });
  assert.equal(read(file), html);
  run([edit("draw();", `draw();${event}`, file), edit("x = 1", "x = 2", file)]);
  assert.equal(read(file), html.replace("draw();", `draw();${event}`).replace("x = 1", "x = 2"));
});

test("detect risks in complete statements on both sides of partial replacements", t => {
  const source = `let score = 1; if (n >= 55) win(); if (n < 42) { gameOver(); } draw(); const url = "https://old.example";`;
  const { edit, read, run } = fixture(t, { "main.js": source });
  for (const [before, after] of [["1", "2"], ["55", "3"], ["42", "6"], ["old", "new"], ["win();", "draw();"]])
    assert.throws(() => run([edit(before, after)]), { code: "PATCH_REVIEW" });
  for (const code of ["eval('1')", "new Function('1')()", "window['eval']('1')", "import('./x.js')",
    "fetch('/api')", 'new Image().src="//bad.example"', "navigator.geolocation.getCurrentPosition(draw)",
    "navigator.mediaDevices.getUserMedia({audio:true})", "Notification.requestPermission()", "setTimeout('bad',0)",
    "gameOver = false", "state.points++", "document.cookie = 'a=b'", "window.\\u0065val('x')"]) {
    assert.throws(() => run([edit("draw();", code)]), { code: "PATCH_REVIEW" }, code);
  }
  assert.equal(read("main.js"), source);
});

test("scope checks ignore strings, comments, siblings and unrelated properties", t => {
  const code = `const note = "const host = 1"; /* let host; */
function elsewhere(host) { host.ready(); }
function boot() { draw(); }`;
  const { edit, run, read } = fixture(t, { "main.js": code });
  for (const after of ["draw(); host.ready.firstFrame();", "draw(); other.call();", "draw(); window.x = missing;"])
    assert.throws(() => run([edit("draw();", after)]), { code: "PATCH_SCOPE" });
  assert.equal(read("main.js"), code);
  run([edit("draw();", `draw(); ${event}`)]);
});

test("accept the documented ready hook only with a visible binding", t => {
  const code = "const host = window.host;\ndrawFrame();\nbindInput();";
  const { edit, run, read } = fixture(t, { "main.js": code });
  const before = "drawFrame();\nbindInput();";
  const after = "drawFrame();\nhost.ready.firstFrame();\nbindInput();\nhost.ready.interactive();";
  run([edit(before, after)]);
  assert.equal(read("main.js"), code.replace(before, after));
});

test("Acorn resolves parameter and import bindings but rejects out-of-block references", t => {
  const file = "boot.mjs";
  const code = `import { draw } from "./draw.js";
function init({host}) { draw(); }
{ const local = window.local; }
init(window);`;
  const { edit, run, read } = fixture(t, { [file]: code });
  assert.throws(() => run([edit("init(window);", "local.ready();", file)]), { code: "PATCH_SCOPE" });
  const edits = [edit("draw();", "draw(); host.ready.firstFrame();", file)];
  const probe = fixture(t);
  if (probe.run([probe.edit("draw();", `draw();${event}`)]).parser === "acorn") {
    assert.equal(run(edits).parser, "acorn");
    assert.match(read(file), /host\.ready/);
  } else {
    assert.throws(() => run(edits), { code: "PATCH_SCOPE" });
  }
});

test("offline H5 example: add a ready event without editing the JSON rules or score logic", t => {
  const file = "index.html";
  const original = fs.readFileSync(new URL("../examples/demo-h5/index.html", import.meta.url), "utf8");
  const html = original.replace(event, "");
  const { edit, read, run } = fixture(t, { [file]: html });
  run([edit("startGame();", `startGame();\n${event}`, file)]);
  assert.equal(read(file), html.replace("startGame();", `startGame();\n${event}`));
});
