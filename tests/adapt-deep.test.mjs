import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { checkDepth, scenarios } from "../scripts/deep-replay.mjs";
import { lock } from "../scripts/compat.mjs";
import { read } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";

const endings = {
  "three-vault":["触雷", "安全撤离"],
  "phaser-ballast":["吊架倾覆", "平稳起吊"],
  "dom-ferry":["挑战失败", "挑战成功"]
};

test("each route loses, probes, resets, wins, probes, resets and plays again", () => {
  for (const [id, [loss, win]] of Object.entries(endings)) {
    const steps = scenarios[id];
    assert.ok(steps.length <= 30);
    const resets = steps.flatMap((s,i) => ["#reset","#restart"].includes(s.click) ? [i] : []);
    assert.equal(resets.length, 2);
    const [a,b] = resets;
    for (const [round, result] of [[steps.slice(0,a),loss], [steps.slice(a+1,b),win]]) {
      const end = round.findIndex(s => s.text === result);
      assert.ok(end >= 0 && round.slice(0,end+1).filter(s => s.click).length >= 2, id);
      assert.ok(round.slice(end+1).some(s => s.click), id);
    }
    assert.ok(steps.slice(b+1).filter(s => s.click).length >= 2, id);
  }
});

// Point EASYGAME_DEEP_RUN at a particular runs/deep-*; never pick another worker's run.
const dir = process.env.EASYGAME_DEEP_RUN;
test("six real traces per sample; reject incomplete or ineffective replay evidence",
  { skip:!dir }, () => {
    const report = read(path.join(dir, "report.json"));
    assert.equal(report.rows.length, 18);
    for (const id of Object.keys(endings)) {
      const sample = report.samples.find(s => s.id === id);
      const job = read(path.join(dir, "jobs", sample.jobId, "job.json"));
      const rows = report.rows.filter(r => r.sample === id);
      assert.deepEqual(rows.map(r => r.platform), lock.platforms);
      for (const row of rows) {
        const target = job.targets.find(t => t.platformId === row.platform);
        const trace = read(path.join(dir, row.evidence));
        const verify = () => checkDepth(id, trace, target);
        const result = verify();
        assert.deepEqual(result.effectiveByRound, row.effectiveByRound);
        const input = trace.steps[1];
        const before = input.before;
        input.before = input.actual;
        assert.throws(verify, /No input effect|had no effect/);
        input.before = before;
        for (const n of result.postGameClicks) {
          const probe = trace.steps[n - 1];
          probe.before = "unexpected state";
          assert.throws(verify, /Settlement changed/);
          probe.before = probe.actual;
        }
        trace.steps.pop();
        assert.throws(verify, /Replay length drift/);
      }
    }
  });
