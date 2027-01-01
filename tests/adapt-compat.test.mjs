import test from "node:test";
import assert from "node:assert/strict";
import { lock, score, validate } from "../scripts/compat.mjs";

test("V3 small-2: freeze unique inputs and all six target decisions before building", () => {
  validate(lock);
  assert.deepEqual(lock.platforms, [
    "itch-io", "taptap-play", "bilibili-toy", "youtube-playables", "crazygames", "telegram-miniapp"
  ]);
  assert.deepEqual(lock.samples.map(s => [s.id, s.category, s.matrix.map(x => x[0]).join("")]), [
    ["stars", "canvas", "ssssss"], ["portable", "multi", "sssess"], ["slime-swell", "assets", "ssssss"],
    ["relay", "audio", "sssess"]
  ]);
  const copy = { ...lock.samples[0], id: "reskin", dir: "copy" };
  assert.throws(() => validate({ ...lock, samples: [...lock.samples, copy] }), /Duplicate sha256/);
});

test("failures and missing tools keep their denominator; exploratory successes cannot offset them", () => {
  const passed = { built: true, boot: true, interaction: true, verified: true };
  assert.deepEqual(score([
    { scope: "support", ...passed },
    { scope: "support", ...passed, verified: false, official: "not_run" },
    { scope: "support", built: true, baseline: "not_run" },
    { scope: "support", outcome: "blocked" },
    { scope: "support", outcome: "not_run" },
    { scope: "explore", ...passed },
    { scope: "handoff", built: true },
    { scope: "unsupported" }
  ]), { total: 8, supported: 5, built: 3, boot: 2, interaction: 2, verified: 1, officialPending: 1 });
});
