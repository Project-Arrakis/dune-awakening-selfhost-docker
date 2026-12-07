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
