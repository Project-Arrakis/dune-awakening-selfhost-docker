import test from "node:test";
import assert from "node:assert/strict";
import { buildDuneArgs } from "../src/runner.js";
import { actionForRoute } from "../src/actions.js";
import { abandonPlayerThingsArgs, mapCopyRemovalPreview, parseRemovalPreview, sharedMapCopyRemovalPreview } from "../src/services/mapCopyRemoval.js";

const answer = {
  map: "DeepDesert_1",
  online: 0,
  copies: [
    { copy: 1, read: true, count: 3, things: [{ kind: "characters", count: 1 }, { kind: "vehicles", count: 2 }] },
    { copy: 2, read: true, count: 0, things: [] }
  ],
  confirm: "1:3"
};
const asks = (run) => mapCopyRemovalPreview(run, { map: "DeepDesert_1", count: 1 });
const failed = (fields) => async () => { throw Object.assign(new Error("failed"), { code: 1, stdout: "", stderr: "" }, fields); };

test("the confirmed value reaches the commands that can remove a copy", () => {
  const abandonPlayerThings = "1:13,2:unread";
  const option = "--abandon-player-things=1:13,2:unread";
  assert.deepEqual(buildDuneArgs("sietchesSetActive", { map: "Survival_1", count: 1, abandonPlayerThings }), ["sietches", "set-active", "Survival_1", "1", option]);
  assert.deepEqual(buildDuneArgs("sietchesSetMax", { map: "Survival_1", count: 1, abandonPlayerThings }), ["sietches", "set-max", "Survival_1", "1", option]);
  assert.deepEqual(buildDuneArgs("sietchesReconcile", { map: "Survival_1", abandonPlayerThings }), ["sietches", "reconcile", "Survival_1", option]);
  assert.deepEqual(buildDuneArgs("deepdesertAction", { instances: 1, abandonPlayerThings }), ["deepdesert", "layout", "set", "1", "--third-role", "pve", "--yes", "--force", option]);
  assert.deepEqual(buildDuneArgs("deepdesertAction", { instances: 1, singleRole: "pvp", fromInstances: 2, abandonPlayerThings }),
    ["deepdesert", "layout", "set", "1", "--single-role", "pvp", "--from-count", "2", "--yes", "--force", option]);
  assert.deepEqual(buildDuneArgs("deepdesertAction", { action: "disable", abandonPlayerThings }), ["deepdesert", "dual", "disable", "--yes", "--force", option]);
});

test("without a confirmed value nothing is confirmed", () => {
  for (const abandonPlayerThings of [undefined, null, ""]) {
    assert.deepEqual(buildDuneArgs("sietchesSetActive", { map: "Survival_1", count: 1, abandonPlayerThings }), ["sietches", "set-active", "Survival_1", "1"]);
  }
});

test("a confirmed value of another form is refused", () => {
  for (const abandonPlayerThings of ["yes", true, 13, "1", "1:", "1:13,", "1:-1", "1:13 --force", "1:13\n2:1", ["1:13"], { a: 1 }, "1:1,".repeat(900) + "1:1"]) {
    assert.throws(() => buildDuneArgs("sietchesSetActive", { map: "Survival_1", count: 1, abandonPlayerThings }), /Invalid confirmation/);
    assert.throws(() => buildDuneArgs("deepdesertAction", { instances: 1, abandonPlayerThings }), /Invalid confirmation/);
    assert.throws(() => buildDuneArgs("deepdesertAction", { instances: 1, singleRole: "pve", fromInstances: 2, abandonPlayerThings }), /Invalid confirmation/);
  }
});

test("a confirmed value of 2000 characters is the longest", () => {
  const value = (length) => "1:1,".repeat(length / 4 - 1) + "1:10";
  assert.equal(value(2000).length, 2000);
  assert.deepEqual(abandonPlayerThingsArgs(value(2000)), [`--abandon-player-things=${value(2000)}`]);
  assert.throws(() => abandonPlayerThingsArgs(`${value(2000)}0`), /Invalid confirmation/);
});

test("the same question at the same time is one look, and a failed one is not kept", async () => {
  let looks = 0;
  const run = async () => { looks += 1; if (looks === 2) throw Object.assign(new Error("failed"), { code: 1 }); return { stdout: JSON.stringify(answer) }; };
  const ask = (count) => sharedMapCopyRemovalPreview(run, { map: "DeepDesert_1", count });
  assert.deepEqual((await Promise.all([ask(1), ask(1)])).map((reply) => reply.status), [200, 200]);
  assert.equal(looks, 1);
  assert.equal((await ask(1)).status, 502);
  assert.equal((await ask(1)).status, 200);
  await Promise.all([ask(1), ask(2)]);
  assert.equal(looks, 5);
});

test("the look runs the command that changes nothing, for who may read maps", () => {
  assert.deepEqual(buildDuneArgs("sietchesRemovalPreview", { map: "DeepDesert_1", count: 1 }), ["sietches", "removal-preview", "DeepDesert_1", "1"]);
  assert.throws(() => buildDuneArgs("sietchesRemovalPreview", { map: "DeepDesert_1", count: 0 }));
  assert.throws(() => buildDuneArgs("sietchesRemovalPreview", { map: "DeepDesert_1; id", count: 1 }));
  assert.equal(actionForRoute("/api/maps/removal-preview", "GET"), "maps:read");
});

test("the list comes back as it is", async () => {
  const stdout = `a warning first\n${JSON.stringify(answer)}\n`;
  assert.deepEqual(await asks(async (operation, payload) => {
    assert.equal(operation, "sietchesRemovalPreview");
    assert.deepEqual(payload, { map: "DeepDesert_1", count: 1 });
    return { stdout };
  }), { status: 200, body: answer });
});

test("what could not be read is never an empty list", async () => {
  const unread = { map: "DeepDesert_1", online: null, copies: [{ copy: 1, read: false, count: 0, things: [] }], confirm: "1:unread" };
  assert.deepEqual(parseRemovalPreview(JSON.stringify(unread)), unread);
  const bad = [
    "", "no list", "{}", JSON.stringify({ ...unread, confirm: "" }), JSON.stringify({ ...answer, confirm: "" }),
    JSON.stringify({ ...answer, confirm: "2:3" }), JSON.stringify({ ...answer, confirm: "11:3" }), JSON.stringify({ ...answer, confirm: "1:3;x" }),
    ...[undefined, -1, "0", 1.5].map((online) => JSON.stringify({ ...answer, online })),
    JSON.stringify({ ...answer, copies: [{ copy: 1 }] }), JSON.stringify(answer).slice(0, -5)
  ];
  for (const stdout of bad) assert.equal((await asks(async () => ({ stdout }))).status, 502, stdout);
  const answered = await asks(failed({ stderr: "The list of copies of DeepDesert_1 could not be read." }));
  assert.equal(answered.status, 502);
  assert.equal((await asks(failed({ code: null, signal: "SIGKILL" }))).status, 502);
});

test("older server scripts and wrong questions have their own answer", async () => {
  assert.equal((await asks(failed({ code: 2, stdout: "Unknown sietches command: removal-preview\n" }))).status, 404);
  assert.equal((await mapCopyRemovalPreview(async (operation, payload) => buildDuneArgs(operation, payload), { map: "DeepDesert_1", count: 0 })).status, 400);
});
