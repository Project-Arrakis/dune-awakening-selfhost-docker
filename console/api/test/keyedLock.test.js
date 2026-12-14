import test from "node:test";
import assert from "node:assert/strict";
import * as keyedLockModule from "../src/keyedLock.js";

// Copilot review on the 1592 draft: edits to different vehicles on the same map must not overlap, because one
// request restarts the map while another, which saw it stopped, is still writing.
const lock = () => keyedLockModule.createKeyedLock();
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise((r) => setImmediate(r));

test("two runs on the same key never overlap and run in arrival order", async () => {
  const l = lock();
  const events = [];
  const gate = deferred();
  const first = l.run(["map"], async () => { events.push("a-start"); await gate.promise; events.push("a-end"); return "a"; });
  const second = l.run(["map"], async () => { events.push("b-start"); events.push("b-end"); return "b"; });
  await tick(); await tick();
  assert.deepEqual(events, ["a-start"], "b waits while a holds the key");
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), ["a", "b"]);
  assert.deepEqual(events, ["a-start", "a-end", "b-start", "b-end"]);
});

test("runs on different keys proceed together", async () => {
  const l = lock();
  const gate = deferred();
  const events = [];
  const a = l.run(["one"], async () => { events.push("a"); await gate.promise; });
  const b = l.run(["two"], async () => { events.push("b"); });
  await b;
  assert.deepEqual(events, ["a", "b"]);
  gate.resolve();
  await a;
});

test("a run that throws releases the key and the error reaches its caller", async () => {
  const l = lock();
  await assert.rejects(() => l.run(["map"], async () => { throw new Error("boom"); }), /boom/);
  assert.equal(await l.run(["map"], async () => "next"), "next");
});

test("runs that take the same keys in opposite order do not deadlock", async () => {
  const l = lock();
  const done = await Promise.race([
    Promise.all([l.run(["a", "b"], async () => { await tick(); return 1; }), l.run(["b", "a"], async () => { await tick(); return 2; })]),
    new Promise((resolve) => setTimeout(() => resolve("deadlock"), 2000))
  ]);
  assert.deepEqual(done, [1, 2]);
});

test("no keys means no waiting, and nothing is left behind afterwards", async () => {
  const l = lock();
  assert.equal(await l.run([], async () => "free"), "free");
  await l.run(["x", "y"], async () => {});
  assert.equal(l.pending(), 0);
});
