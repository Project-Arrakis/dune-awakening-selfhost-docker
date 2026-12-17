// The old give, fill and add routes: a call counter and the deprecation notice (fork issue #1702, part 2).
//
// POST /api/give replaces nine routes. They keep working; each answers with the RFC 9745 Deprecation header and a Link to the
// successor, and each call is counted. The operator removes the old routes only after two releases, 90 days, a count of zero
// and their own word, so the count has to outlive a restart: it is a small JSON file written in batches.
//
// The count holds numbers and two timestamps per route. It never holds a request body, an item, a player, a base, a user or
// an address. A count that cannot be read or written is a warning, never an error for the give itself.

import { existsSync, readFileSync, renameSync } from "node:fs";
import { writeJsonAtomic, writeJsonAtomicAsync } from "./jsonStore.js";

// The nine routes, as a method and a path pattern. The key is what the count and the status route show.
export const OLD_GIVE_ROUTES = [
  { key: "POST /api/bases/:baseId/containers/:containerId/give-item", method: "POST", pattern: /^\/api\/bases\/[^/]+\/containers\/[^/]+\/give-item$/ },
  { key: "POST /api/bases/:baseId/containers/:containerId/give-items", method: "POST", pattern: /^\/api\/bases\/[^/]+\/containers\/[^/]+\/give-items$/ },
  { key: "POST /api/bases/:baseId/containers/:containerId/fill-item", method: "POST", pattern: /^\/api\/bases\/[^/]+\/containers\/[^/]+\/fill-item$/ },
  { key: "POST /api/bases/:baseId/containers/:containerId/items", method: "POST", pattern: /^\/api\/bases\/[^/]+\/containers\/[^/]+\/items$/ },
  { key: "POST /api/storage/:storageId/give-item", method: "POST", pattern: /^\/api\/storage\/[^/]+\/give-item$/ },
  { key: "POST /api/storage/:storageId/fill-item", method: "POST", pattern: /^\/api\/storage\/[^/]+\/fill-item$/ },
  // Added with the player target of the unified route (fork issue #1734). A counter file from the release before has no entry
  // for these three; they start at zero.
  { key: "POST /api/players/:playerId/give-item", method: "POST", pattern: /^\/api\/players\/[^/]+\/give-item$/ },
  { key: "POST /api/players/:playerId/give-item-id", method: "POST", pattern: /^\/api\/players\/[^/]+\/give-item-id$/ },
  { key: "POST /api/players/:playerId/give-items", method: "POST", pattern: /^\/api\/players\/[^/]+\/give-items$/ }
];

export function oldGiveRouteKey(method, path) {
  const found = OLD_GIVE_ROUTES.find((route) => route.method === method && route.pattern.test(path));
  return found ? found.key : null;
}

// The day the routes were deprecated (the day the unified route was added). RFC 9745 wants a date, not "true". Sunset is a
// different promise (the day the route stops working) and is left out until the operator sets one.
export const GIVE_ROUTE_DEPRECATION_DATE = "2026-12-15T00:00:00Z";

export function deprecationHeaders() {
  return {
    Deprecation: `@${Math.floor(Date.parse(GIVE_ROUTE_DEPRECATION_DATE) / 1000)}`,
    Link: '</api/give>; rel="successor-version"'
  };
}

const emptyEntry = () => ({ calls: 0, firstCallAt: null, lastCallAt: null });

function cleanEntry(raw) {
  const calls = Number(raw?.calls);
  if (!Number.isSafeInteger(calls) || calls < 0) return emptyEntry();
  const stamp = (value) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null);
  return { calls, firstCallAt: stamp(raw.firstCallAt), lastCallAt: stamp(raw.lastCallAt) };
}

export function createGiveRouteCounter({ file, flushMs = 30000, writeJson = writeJsonAtomicAsync, writeJsonSync = writeJsonAtomic, warn = (line) => console.warn(line), now = () => new Date() }) {
  const routes = Object.fromEntries(OLD_GIVE_ROUTES.map((route) => [route.key, emptyEntry()]));
  let dirty = false;
  let timer = null;
  let flushing = null;
  let inFlight = 0;
  let lastWriteError = null;
  let warnedWrite = false;

  const say = (line) => { try { warn(line); } catch { /* a broken logger must not break a give */ } };

  const load = () => {
    if (!existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || !parsed.routes || typeof parsed.routes !== "object" || Array.isArray(parsed.routes)) throw new Error("wrong shape");
      for (const key of Object.keys(routes)) if (parsed.routes[key]) routes[key] = cleanEntry(parsed.routes[key]);
    } catch (error) {
      const aside = `${file}.corrupt-${now().toISOString().replace(/[:.]/g, "-")}`;
      try {
        renameSync(file, aside);
        say(`give-route call count could not be read (${error.message}); the file was moved aside and counting starts again from zero.`);
      } catch (moveError) {
        say(`give-route call count could not be read (${error.message}) and could not be moved aside (${moveError.message}); counting starts again from zero in memory.`);
      }
    }
  };
  load();

  const persist = async () => {
    if (!dirty) return true;
    const body = { version: 1, routes: JSON.parse(JSON.stringify(routes)) };
    dirty = false;
    inFlight += 1;
    try {
      await writeJson(file, body, 0o600);
      lastWriteError = null;
      warnedWrite = false;
      return true;
    } catch (error) {
      dirty = true;
      lastWriteError = error?.message || "write failed";
      if (!warnedWrite) {
        warnedWrite = true;
        say(`give-route call count could not be written (${lastWriteError}); counting continues in memory.`);
      }
      return false;
    } finally {
      inFlight -= 1;
    }
  };

  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    flushing = (flushing || Promise.resolve()).then(persist, persist);
    return flushing;
  };

  return {
    record(key) {
      try {
        const entry = routes[key];
        if (!entry) return;
        const stamp = now().toISOString();
        entry.calls += 1;
        entry.firstCallAt ??= stamp;
        entry.lastCallAt = stamp;
        dirty = true;
        if (flushMs > 0 && !timer) {
          timer = setTimeout(() => { timer = null; flush().catch(() => {}); }, flushMs);
          timer.unref?.();
        }
      } catch { /* counting must never fail a give */ }
    },
    flush,
    // For the process exit hook, where an async write would not finish. Same rules: a failure is a warning, never a throw.
    flushSync() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!dirty) return true;
      try {
        writeJsonSync(file, { version: 1, routes: JSON.parse(JSON.stringify(routes)) }, 0o600);
        dirty = false;
        lastWriteError = null;
        return true;
      } catch (error) {
        lastWriteError = error?.message || "write failed";
        say(`give-route call count could not be written (${lastWriteError}); counting continues in memory.`);
        return false;
      }
    },
    close() { if (timer) { clearTimeout(timer); timer = null; } },
    snapshot() {
      return {
        routes: JSON.parse(JSON.stringify(routes)),
        persisted: !dirty && inFlight === 0 && lastWriteError === null,
        lastWriteError
      };
    }
  };
}
