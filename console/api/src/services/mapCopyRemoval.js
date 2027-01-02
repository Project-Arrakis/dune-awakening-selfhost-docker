// What players would lose when a copy of a map (a second Deep Desert, a sietch)
// is removed. The scripts look, ask and make the backup; this only passes the
// question to the page and the answer back.

const CONFIRMED = /^[0-9]{1,6}:(?:[0-9]{1,12}|unread)(?:,[0-9]{1,6}:(?:[0-9]{1,12}|unread))*$/;

// The option for the command, or nothing when the page confirmed nothing. The
// command itself decides whether the value is enough.
export function abandonPlayerThingsArgs(value) {
  if (value === undefined || value === null || value === "") return [];
  if (typeof value !== "string" || value.length > 2000 || !CONFIRMED.test(value)) {
    throw new Error("Invalid confirmation for what players have in the removed copies.");
  }
  return [`--abandon-player-things=${value}`];
}

export function parseRemovalPreview(stdout) {
  const line = String(stdout || "").split(/\r?\n/).reverse().find((text) => text.startsWith("{"));
  const answer = JSON.parse(line || "");
  const whole = (number) => Number.isSafeInteger(number) && number >= 0;
  const valid = typeof answer.map === "string" && Array.isArray(answer.copies)
    && (answer.online === null || whole(answer.online))
    && (answer.confirm === "" || CONFIRMED.test(answer.confirm))
    && answer.copies.every((entry) => whole(entry.copy) && typeof entry.read === "boolean" && whole(entry.count)
      && Array.isArray(entry.things) && entry.things.every((thing) => typeof thing.kind === "string" && whole(thing.count)))
    // A copy that could not be read has to be confirmed.
    && answer.copies.every((entry) => (entry.read && entry.count === 0) || `,${answer.confirm}`.includes(`,${entry.copy}:`));
  if (!valid) throw new Error("Unexpected answer");
  return { map: answer.map, online: answer.online, copies: answer.copies, confirm: answer.confirm };
}

// run(operation, payload) runs the command. Never answers "nothing" for what
// could not be read.
export async function mapCopyRemovalPreview(run, { map, count }) {
  let result;
  try {
    result = await run("sietchesRemovalPreview", { map, count });
  } catch (error) {
    // No exit code: the question itself was refused before anything ran.
    if (error?.code === undefined) return { status: 400, body: { error: error?.message || "Invalid request" } };
    // During an update the Console can be newer than the scripts.
    if (/Unknown sietches command/.test(`${error.stdout || ""}${error.stderr || ""}`)) {
      return { status: 404, body: { error: "The server scripts do not know this check yet." } };
    }
    return { status: 502, body: { error: "The list of map copies could not be read." } };
  }
  try {
    return { status: 200, body: parseRemovalPreview(result.stdout) };
  } catch {
    return { status: 502, body: { error: "The list of what players have could not be understood." } };
  }
}

// Looks that run now. The same question at the same time gets the same answer:
// one look reads the whole database and can take some seconds.
const looking = new Map();

export function sharedMapCopyRemovalPreview(run, question) {
  const key = JSON.stringify([question.map, question.count]);
  if (!looking.has(key)) {
    looking.set(key, mapCopyRemovalPreview(run, question).finally(() => looking.delete(key)));
  }
  return looking.get(key);
}

// For the mock mode, which has no database.
export function sampleMapCopyRemovalPreview({ map, count }) {
  const copy = Number.isSafeInteger(count) && count > 0 ? count : 1;
  const things = [{ kind: "vehicles", count: 2 }, { kind: "buildings", count: 1 }];
  return { map, online: 0, copies: [{ copy, read: true, count: 3, things }], confirm: `${copy}:3` };
}
