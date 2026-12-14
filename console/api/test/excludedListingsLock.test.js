// Excluded listings sweep (#1651): the sweep shares the one `running` lock of the Market Bot
// scheduler, so it can never overlap a seed, a buyback or an unseed, and none of them can start
// while it runs.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAddonJobScheduler } from "../src/addonJobs.js";

function scheduler() {
  const root = mkdtempSync(join(tmpdir(), "sweep-lock-"));
  const instance = createAddonJobScheduler({ repoRoot: root, mockMode: true }, { getDb: () => null, runDuneImpl: async () => ({ code: 0, stdout: "", stderr: "" }), auditImpl: () => {}, log: { error() {} } });
  return { instance, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("runExclusive holds the shared lock while it runs and releases it afterwards, even on failure", async () => {
  const { instance, cleanup } = scheduler();
  try {
    assert.equal(instance.isRunning(), false);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const running = instance.runExclusive("excluded-listings-sweep", async () => { await gate; return "ok"; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(instance.isRunning(), true);
    await assert.rejects(() => instance.runExclusive("excluded-listings-sweep", async () => "second"), /already in progress/);
    await assert.rejects(() => instance.runNow({ job: "seed" }), /already in progress/);
    await assert.rejects(() => instance.runNow({ job: "unseed", exchangeId: "1" }), /already in progress/);
    release();
    assert.equal(await running, "ok");
    assert.equal(instance.isRunning(), false);
    await assert.rejects(() => instance.runExclusive("excluded-listings-sweep", async () => { throw new Error("boom"); }), /boom/);
    assert.equal(instance.isRunning(), false, "the lock is released after a failure");
    assert.equal(await instance.runExclusive("excluded-listings-sweep", async () => 1), 1);
  } finally { cleanup(); }
});
