// How a refused mutation is answered by the shared mutation wrapper in server.js.

// The machine-readable code of a conflict error (for example research_locked_by_game or map_stop_required), plus the
// map it names when it names one, or nothing for any other error.
export function conflictCode(error) {
  if (!(error?.conflict && error.code)) return {};
  return error.map ? { code: String(error.code), map: String(error.map) } : { code: String(error.code) };
}

// A refusal because the game keeps the entry locked, or because a running map must be acknowledged before it is stopped, is
// a conflict with the state of the game (409 with a machine-readable code), not a malformed request (400).
export function mutationFailureStatus(error) {
  return error?.unsupported ? 501 : error?.conflict ? 409 : 400;
}
