// Deny-by-default route allowlist for the `player` console tier, beyond playerTierGate.js (#1276).
//
// Operator contract: a `player` session sees only its own character, the
// bases/vehicles/storage it owns (permission rank 1, not co-owner or shared),
// and its guild including the roster. It never sees another player's
// information.
//
// Applied through enforcePlayerTier in server.js after the IAM policy check. The IAM
// policy alone is not enough: a stored policy file replaces the default player policy
// entirely, and several routes `server:read` unlocks return host details. Every route
// listed here is either world data with no host or player detail, or is scoped to the
// caller inside its own handler or reduced by a view below. A route not listed is
// refused for the player tier, so adding a route elsewhere cannot silently expose it.
//
// Widening this list is a reviewed change: test/playerRouteAllowlist.test.js
// pins the exact set reachable by default.

import { resolveSessionTier } from "./policy.js";

// Routes outside /api/players and /api/guilds that a player may reach. Deliberately no
// /api/server/performance (host CPU, memory, disk) or /api/server/restart-history (raw
// operator rows): the player Home needs neither. Those two prefixes
// are gated by playerTierGate.js (ID-based ownership); everything else is "open" there and
// is refused unless listed here.
const PLAYER_EXACT_GET_ROUTES = new Set([
  // Home: server health only. /api/server/status is reduced to a safe projection
  // (playerServerStatusView). /api/server/readiness and /api/map/status are NOT
  // here: they return raw CLI output / per-partition server ids and ports.
  "/api/server/status",
  // No /api/map/* routes: the player tier has no Live Map (operator decision, #1276).
  // Owned assets: the handlers force the caller's own id and rank-1 access,
  // ignore any client-supplied filter and strip other players' names.
  "/api/bases",
  "/api/vehicles",
  "/api/storage",
]);

// resolveSessionTier maps the legacy "observer" alias to player, same as the request gate.
const isPlayerSession = (session) => resolveSessionTier(session) === "player";

// The one write a player may make: suggesting a translation correction (parity with
// upstream). The i18n handler still requires the session's CSRF token.
const PLAYER_TRANSLATION_SUGGESTION_PATH = "/api/i18n/suggestions";

export function playerMayCall(method, path) {
  if (typeof method !== "string" || typeof path !== "string") return false;
  const verb = method.toUpperCase();
  if (verb === "POST" && path === PLAYER_TRANSLATION_SUGGESTION_PATH) return true;
  return verb === "GET" && PLAYER_EXACT_GET_ROUTES.has(path);
}

// Bases and vehicles list rows carry `shared_with`: the names and ranks of every
// other player with access. A player may see the assets they own, never who
// else is on them (#1276).
//
// The same view also drops what is not the caller's: totalVehicles is a count
// over every vehicle on the server, and a failed query's `reason` carries raw
// database error text.
//
// `owner` is the rank-1 holder's name, which for a vehicle re-permissioned to
// someone else is another player; every row the caller sees is theirs, so it is
// shown as "You".
export function redactSharedWith(result) {
  if (!result) return result;
  const out = { ...result };
  if (Array.isArray(result.rows)) {
    out.rows = result.rows.map((row) => {
      const next = { ...row, shared_with: [] };
      for (const key of ["owner", "owner_name"]) if (key in next) next[key] = "You";
      return next;
    });
  }
  if ("totalVehicles" in out) out.totalVehicles = Number(out.totalCount) || 0;
  if ("reason" in out) out.reason = "This list is unavailable right now.";
  return out;
}

// Pawn actor id of the session's linked character, or null when it is not a
// positive safe integer (unlinked, or the "0" getLinkedPlayer falls back to).
export function ownPawnId(linked) {
  const id = Number(linked?.player_pawn_id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

// Options for duneDb.listBases / listVehicles for a player session. Everything
// the client could use to widen the scope (playerId, access) is fixed here;
// only paging, sort and search pass through, and page size is capped.
export function ownedListOptions(linked, query) {
  const playerId = ownPawnId(linked);
  if (playerId === null) return null;
  const size = Number(query?.pageSize);
  return {
    playerId,
    access: "owner",
    rankOneOnly: true,
    q: typeof query?.q === "string" ? query.q : "",
    page: query?.page ?? 0,
    includeGenerators: false,
    pageSize: Number.isSafeInteger(size) && size >= 1 && size <= 200 ? size : 50,
    // shared_with would order the caller's rows by how many other players have access.
    sortColumn: query?.sortColumn && query.sortColumn !== "shared_with" ? query.sortColumn : "name",
    sortDirection: query?.sortDirection || "asc",
    ...(query?.status ? { status: query.status } : {}),
  };
}

// /api/server/status for a player: overall state, title, region, mode,
// population and the per-map game server states. Everything else the CLI prints
// (raw stdout, server ip, battlegroup id, container names, listener ports,
// RabbitMQ and FLS details) is dropped.
export function playerServerStatusView(body) {
  const data = body?.data || {};
  const summary = data.summary || {};
  return {
    schemaVersion: body?.schemaVersion ?? 1,
    ok: body?.ok === true,
    data: {
      summary: { overall: summary.overall ?? null, title: summary.title ?? null, region: summary.region ?? null, mode: summary.mode ?? null, population: summary.population ?? null },
      gameServers: Array.isArray(data.gameServers) ? data.gameServers.map((g) => ({ map: g?.map ?? null, status: g?.status ?? null, uptime: g?.uptime ?? null })) : [],
    },
  };
}

// Body of GET /api/bases | /api/vehicles | /api/storage for a `player` session.
// Dependencies are injected so the whole handler runs under test against a real
// database without a running server. `notLinked` is returned (not thrown) for an
// unlinked character; a linked one whose pawn id is not a positive integer gets `notSpawned` instead.
export async function playerOwnedAssetsBody({ duneDb, db, session, path, query, linkInstructions }) {
  const linked = await duneDb.getLinkedPlayer(db, session.userId);
  const options = ownedListOptions(linked, query);
  if (!linked) {
    return { capabilities: {}, totalCount: 0, rows: [], notLinked: true, reason: linkInstructions.reason, linkInstructions };
  }
  // Linked, but no spawned character yet (pawn id missing or "0"): linking again would not help.
  if (!options) {
    return { capabilities: {}, totalCount: 0, rows: [], notSpawned: true, reason: "Your character hasn't entered the world yet, so there is nothing to list." };
  }
  if (path === "/api/storage") return redactSharedWith(await duneDb.listOwnedStorage(db, linked.player_controller_id));
  const result = path === "/api/bases" ? await duneDb.listBases(db, options) : await duneDb.listVehicles(db, options);
  return redactSharedWith(result);
}

// What the public map may draw for ONE verified account: where its own bases and
// vehicles are, nothing else. Rank 1 only (the same contract as the player tier, #1276), unless
// the caller asks for access=all (#1881): then also the bases it co-owns or is an associate of,
// from duneDb.listMapBases, and every point has two more fields. `access` says which; a row with any
// other value is dropped. `partition_id` is the copy of the map the thing stands on, the id
// /api/map/partitions lists; null when it is on none or not known.
// Fields are picked one by one, so a column added to the lists later cannot ride along.
const MAP_ACCESS = new Set(["owner", "co-owner", "shared"]);
const mapCopy = (v) => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
const finiteNumber = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Math.round(Number(v)) : null);
export function ownedMapPoints(kind, rows, accessOf = null) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const x = finiteNumber(row?.x);
    const y = finiteNumber(row?.y);
    const id = row?.base_id ?? row?.id;
    const access = accessOf?.(row);
    if (x === null || y === null || id === undefined || id === null || (accessOf && !MAP_ACCESS.has(access))) continue;
    const name = String(row.name ?? row.custom_name ?? row.type ?? "").slice(0, 80);
    out.push({ kind, id: String(id).slice(0, 32), name, map: String(row.map || row.actor_map || "").slice(0, 32), x, y, z: finiteNumber(row.z) ?? 0, ...(accessOf ? { access, partition_id: mapCopy(row.partition_id) } : {}) });
  }
  return out;
}

// The account for GET /api/map/owned comes in the `x-account-hash` header (64 hex, the SHA-256
// of the SteamID64), never in the URL: URLs reach proxy and access logs. A hash in the query
// is refused, so a client that still sends it cannot leave hashes in a log.
export function ownedAccountHashFrom(headers, searchParams) {
  if (searchParams?.has("accountHash")) return { error: "Send the account hash in the x-account-hash header, not the URL." };
  const raw = headers?.["x-account-hash"];
  const hash = String(Array.isArray(raw) ? raw[0] : raw || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) return { error: "x-account-hash must be 64 hex characters (SHA-256 of the SteamID64)." };
  return { hash };
}

// ?access= of GET /api/map/owned: "owner" (the default) or "all". Opt-in, because a map that does not
// read `access` would draw every row as the player's own. Anything else is refused, not guessed.
export function ownedMapAccessFrom(searchParams) {
  const asked = searchParams?.getAll("access") ?? [];
  if (asked.length === 0) return { access: "owner" };
  if (asked.length === 1 && (asked[0] === "owner" || asked[0] === "all")) return { access: asked[0] };
  return { error: "access must be owner or all." };
}

// Body of GET /api/map/owned (the hash is read by ownedAccountHashFrom). `found:false` for a hash
// that matches no character or one that has not entered the world, with no hint which.
// `truncated` (access=all only): more than 200 bases or more than 200 vehicles, the rest is not sent.
export async function ownedMapBody({ duneDb, db, accountHash, access = "owner" }) {
  const linked = await duneDb.pawnForAccountHash(db, accountHash);
  const options = ownedListOptions(linked, { pageSize: 200 });
  if (!options) return { found: false, points: [] };
  const [bases, vehicles] = await Promise.all([
    access === "all" ? duneDb.listMapBases(db, options.playerId) : duneDb.listBases(db, { ...options, includeGenerators: false }),
    duneDb.listVehicles(db, options),
  ]);
  if (access !== "all") return { found: true, points: [...ownedMapPoints("base", bases?.rows), ...ownedMapPoints("vehicle", vehicles?.rows)] };
  return {
    found: true,
    truncated: bases.truncated || Number(vehicles?.totalCount) > options.pageSize,
    points: [...ownedMapPoints("base", bases.rows, (row) => row.access), ...ownedMapPoints("vehicle", vehicles?.rows, () => "owner")],
  };
}

// A player may not order bases by `shared_with`: the order alone would reveal how many
// other players have access to each base.
export function effectiveSortColumn(session, requested) {
  return isPlayerSession(session) && requested === "shared_with" ? "name" : requested;
}

// The `access` filter for /api/players/<id>/bases|vehicles: a player always gets
// owner-only, whatever the query asked for; other tiers keep the requested value.
export function effectiveAccess(session, requested) {
  return isPlayerSession(session) ? "owner" : requested;
}

// Player-tier view of a bases/vehicles list; other tiers get the result untouched.
export function ownedViewForSession(session, result) {
  return isPlayerSession(session) ? redactSharedWith(result) : result;
}

// Status body for a session: players get the reduced projection.
export function statusBodyForSession(session, body) {
  return isPlayerSession(session) ? playerServerStatusView(body) : body;
}
