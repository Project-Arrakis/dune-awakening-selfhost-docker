// GET /api/players/by-platform: one platform account id in, one character out.
//
// It exists so a collector that already holds a Steam id (a signed-in player on the hosted
// portal) can resolve the character without listing every player and reading every profile.
// The route answers only the character's actor id and name. It never echoes the platform id
// and returns nothing positional, so it reveals less than the profile route a `players:read`
// key can already call for every character.
//
// The id travels in the `x-platform-id` request header, never in the URL: URLs reach proxy
// access logs and the audit log (audit() writes req.url verbatim). An id in the query string
// is refused, so a client that sends it there cannot leave ids in a log. The id is not logged,
// not placed in an error message and not counted in any metric by this module.

import { createApiKeyRateLimiter } from "./rateLimit.js";

const PLATFORM_ID_PATTERNS = Object.freeze({ steam: /^[0-9]{17}$/ });

// -> { platform, id } or { error }. Error texts are fixed strings and never carry the input.
export function platformLookupInputFrom(headers, searchParams) {
  for (const name of ["platformId", "platform_id", "id", "steamId"]) {
    if (searchParams?.has(name)) return { error: "Send the platform id in the x-platform-id header, not the URL." };
  }
  const platforms = searchParams ? searchParams.getAll("platform") : [];
  if (platforms.length > 1) return { error: "platform must be given once." };
  const platform = String(platforms[0] ?? "steam").toLowerCase();
  const pattern = PLATFORM_ID_PATTERNS[platform];
  if (!pattern) return { error: "platform must be steam." };
  const raw = headers?.["x-platform-id"];
  if (Array.isArray(raw)) return { error: "x-platform-id must be sent once." };
  const id = String(raw ?? "");
  if (!pattern.test(id)) return { error: "x-platform-id must be the 17-digit Steam id." };
  return { platform, id };
}

// -> { status, body }. 200 { actor_id, character_name } for exactly one character; 404
// { found: false } for none; 409 { ambiguous: true, matches } for more than one (a count and no
// list, so a caller refuses instead of guessing).
export async function platformLookupResult({ duneDb, db, platform, id }) {
  const found = await duneDb.characterForPlatformId(db, platform, id);
  const matches = Number(found?.matches) || 0;
  if (matches === 0) return { status: 404, body: { found: false } };
  if (matches > 1) return { status: 409, body: { found: false, ambiguous: true, matches } };
  return { status: 200, body: { found: true, actor_id: String(found.actor_id), character_name: String(found.character_name ?? "") } };
}

// Per caller (API key id; a browser session id as a fallback) lookups per minute. A fixed one-minute
// window, so a caller may spend all of it in a burst. It bounds how fast a stolen key can walk
// guessed ids; the key's own per-key limit still applies first. In memory, keyed by the key id,
// never by a platform id.
export const PLATFORM_LOOKUP_LIMIT_PER_MINUTE = 30;
export const PLATFORM_LOOKUP_LIMITED_MESSAGE = "Too many lookups. Try again shortly.";
export const PLATFORM_LOOKUP_AUDIT_ACTION = "players.platform-lookup";
const PLATFORM_LOOKUP_AUDIT_PATH = "/api/players/by-platform";

export function createPlatformLookupLimiter(options = {}) {
  // The shared ceiling is not wanted here: each caller is bounded on its own.
  return createApiKeyRateLimiter({ globalMaxRequests: Number.MAX_SAFE_INTEGER, ...options });
}

function limiterKeyFor(req) {
  const keyId = req.authApiKey?.id || req.authSession?.apiKeyId;
  if (keyId) return `key:${keyId}`;
  return `session:${req.authSession?.id || "anonymous"}`;
}

// The route. `audit(auditReq, action, detail)` and `send(res, status, body, headers)` come from
// server.js. The audit row is built from a request with the path only (audit() writes req.url
// verbatim, and a client could have put an id in the query) and carries the key name and the
// result class (found, none, ambiguous, limited) and nothing else: no platform id, no actor id.
export function createPlatformLookupRoute({ duneDb, getDb, audit, send, errorPayload, limiter = createPlatformLookupLimiter(), limitPerMinute = PLATFORM_LOOKUP_LIMIT_PER_MINUTE }) {
  return async function platformLookupRoute(req, res, url) {
    const headers = { "cache-control": "no-store" };
    if (req.method !== "GET") return send(res, 405, { error: "Method not allowed" }, headers);
    const asked = platformLookupInputFrom(req.headers, url.searchParams);
    if (asked.error) return send(res, 400, { error: asked.error }, headers);
    const note = (result) => audit(
      { method: req.method, url: PLATFORM_LOOKUP_AUDIT_PATH, socket: req.socket, authSession: req.authSession },
      PLATFORM_LOOKUP_AUDIT_ACTION,
      { result, keyName: req.authApiKey?.name || "" }
    );
    const verdict = limiter.record(limiterKeyFor(req), limitPerMinute);
    if (!verdict.allowed) {
      note("limited");
      return send(res, 429, { error: PLATFORM_LOOKUP_LIMITED_MESSAGE }, { ...headers, "retry-after": String(verdict.retryAfterSeconds) });
    }
    try {
      const out = await platformLookupResult({ duneDb, db: getDb(), platform: asked.platform, id: asked.id });
      note(out.status === 200 ? "found" : out.status === 404 ? "none" : "ambiguous");
      return send(res, out.status, out.body, headers);
    } catch (error) {
      const payload = errorPayload(error, error.unsupported ? 501 : 500);
      // The id is only ever a bound parameter, but an error text is never allowed to carry it.
      const message = String(payload.body.error || "").split(asked.id).join("[id]");
      return send(res, payload.status, { supported: false, error: message, reason: message }, headers);
    }
  };
}
