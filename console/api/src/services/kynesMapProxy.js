// The way to the optional Kynes map (issue #1870, docs/console/kynes-map.md). The map runs as a container of its own on this
// host's loopback and has no login; its page is shown in a frame of the Live Map page, under /kynes/ on the Console's own
// address. Only /api/ paths pass the Console's central login and policy gate, so this path carries its own, and it is closed
// by default: every request (page, script, picture, stream) needs a signed-in browser session that holds maps:read.
//
// The framed page runs with the Console's origin. That is accepted (issue #1870) because the map is pinned to an exact image
// digest and there is one fixed upstream, which is why neither the request nor a setting can name another host here.
//
// This module takes what it needs as arguments and imports only from auth.js, so it can be carried to upstream's Console.
import http from "node:http";
import { isIP } from "node:net";
import { json, withSecurityHeaders } from "../auth.js";

const PREFIX = "/kynes";
const HOST = "127.0.0.1";
const DEFAULT_PORT = 3102;
// The header the map takes the visitor's address from (KYNES_CLIENT_IP_HEADER in docker-compose.kynes-map.yml).
const CLIENT_HEADER = "x-dune-map-client";
// The tiers that may see the Live Map. An allow list: the player tier has no Live Map whatever a saved policy says, and a
// tier added later stays out until it is added here.
const TIERS = new Set(["owner", "admin", "moderator"]);

// What goes to the map. No cookie, Authorization, CSRF token, Referer or forwarding header.
const REQUEST_HEADERS = ["accept", "accept-encoding", "accept-language", "if-none-match", "if-modified-since", "last-event-id"];
// What comes back. No Set-Cookie, Location or cross-origin permission.
const RESPONSE_HEADERS = [
  "content-type", "content-length", "content-encoding", "etag", "last-modified", "vary", "retry-after", "x-accel-buffering",
  "content-security-policy", "x-frame-options", "x-content-type-options", "referrer-policy", "permissions-policy",
  "cross-origin-resource-policy", "cross-origin-opener-policy"
];

export const kynesMapEnabled = (env = process.env) => env.DUNE_KYNES_MAP === "1";

// The map's port on this host's loopback, or null for a value that is not a port.
export function kynesMapPort(env = process.env) {
  const raw = String(env.DUNE_KYNES_MAP_PORT || "").trim();
  if (!raw) return DEFAULT_PORT;
  const port = /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
  return port >= 1 && port <= 65535 ? port : null;
}

export const isKynesMapPath = (url) => typeof url === "string" && /^\/kynes(?:[/?]|$)/.test(url);

// The path to ask the map for, or null. The raw text of the request is judged, never a tidied copy: the map's own addresses
// need no percent sign, no empty segment and no dot segment, so a path that has one is refused.
export function kynesUpstreamPath(url) {
  const at = url.indexOf("?");
  const path = at < 0 ? url : url.slice(0, at);
  const query = at < 0 ? "" : url.slice(at);
  if (path.length > 512 || !path.startsWith(`${PREFIX}/`) || !/^[A-Za-z0-9._~/-]+$/.test(path)) return null;
  if (path.includes("//") || path.split("/").some((part) => part === "." || part === "..")) return null;
  if (query.length > 1024 || !/^[A-Za-z0-9?._~&=+,:-]*$/.test(query)) return null;
  return path + query;
}

// Everything here is behind a login, so no shared cache may keep it. The map's own rules for the browser's cache stay.
function cacheControl(value) {
  if (!value) return "no-store";
  const rest = String(value).split(",").map((part) => part.trim()).filter((part) => part && !/^(public|private|s-maxage=.*)$/i.test(part));
  return ["private", ...rest].join(", ");
}

export function createKynesMapProxy({
  enabled = kynesMapEnabled(),
  port = kynesMapPort(),
  peekSession, // auth.peekSession: does not renew the login, so an open map does not keep an abandoned one alive
  evaluate, // policy.evaluate(session, action)
  clientAddress = (req) => req.socket?.remoteAddress,
  recheckMs = 10_000,
  headersTimeoutMs = 15_000,
  idleTimeoutMs = 60_000, // the map's stream sends a line every 15 seconds
  maxOpen = 256,
  maxOpenPerSession = 32
}) {
  const openBySession = new Map();
  let open = 0;

  const refuse = (res, status, error, headers = {}) => json(res, status, { error }, { "cache-control": "no-store", ...headers });
  const mayView = (session) => Boolean(session) && !session.scope && TIERS.has(session.tier) && Boolean(evaluate(session, "maps:read"));

  function handle(req, res) {
    if (!enabled) return refuse(res, 404, "The Kynes map is not switched on.");
    const session = peekSession(req);
    if (!session) return refuse(res, 401, "Your browser login session expired. Refresh the page, then sign in again.");
    if (!mayView(session)) return refuse(res, 403, "Your account does not have permission to access this resource.");
    if (req.method !== "GET" && req.method !== "HEAD") return refuse(res, 405, "The Kynes map is read-only.", { allow: "GET, HEAD" });
    const path = kynesUpstreamPath(req.url);
    if (!path) return refuse(res, 404, "Not found");
    if (port === null) return refuse(res, 503, "DUNE_KYNES_MAP_PORT is not a port number.");
    const mine = openBySession.get(session.id) || 0;
    if (open >= maxOpen || mine >= maxOpenPerSession) return refuse(res, 429, "Too many open map requests. Try again in a moment.", { "retry-after": "5" });
    return pass(req, res, path, session.id);
  }

  function pass(req, res, path, sessionId) {
    const headers = {};
    for (const name of REQUEST_HEADERS) if (typeof req.headers[name] === "string") headers[name] = req.headers[name];
    const address = String(clientAddress(req) || "").replace(/^::ffff:/i, "");
    if (isIP(address)) headers[CLIENT_HEADER] = address;

    openBySession.set(sessionId, (openBySession.get(sessionId) || 0) + 1);
    open += 1;
    let finished = false;
    const upstream = http.request({ host: HOST, port, method: req.method, path, headers, agent: false });
    // An answer can outlive the login that asked for it (the stream does for hours), so the login and the permission are
    // asked again for as long as one is open.
    const recheck = setInterval(() => { if (!mayView(peekSession(req))) finish(); }, recheckMs);
    const slow = setTimeout(() => fail(), headersTimeoutMs);

    function finish() {
      if (finished) return;
      finished = true;
      clearInterval(recheck);
      clearTimeout(slow);
      upstream.destroy();
      if (!res.writableEnded) res.destroy();
      const left = openBySession.get(sessionId) - 1;
      if (left > 0) openBySession.set(sessionId, left);
      else openBySession.delete(sessionId);
      open -= 1;
    }

    function fail(status = 503, error = "The Kynes map is not answering.") {
      if (finished) return;
      if (!res.headersSent) refuse(res, status, error);
      finish();
    }

    upstream.on("error", () => fail());
    upstream.on("response", (answer) => {
      clearTimeout(slow);
      if (finished) return answer.destroy();
      const status = answer.statusCode;
      if (status < 200 || (status >= 300 && status < 400 && status !== 304)) return fail(502, "The Kynes map gave an answer that is not passed on.");
      const out = {};
      for (const name of RESPONSE_HEADERS) if (answer.headers[name] !== undefined) out[name] = answer.headers[name];
      out["cache-control"] = cacheControl(answer.headers["cache-control"]);
      // The map's own framing headers win. A missing one is filled with the Console's, which refuse a frame.
      res.writeHead(status, withSecurityHeaders(out));
      upstream.setTimeout(idleTimeoutMs, finish);
      answer.on("error", finish);
      answer.on("aborted", finish);
      answer.pipe(res);
      return undefined;
    });
    res.on("error", finish);
    res.on("close", finish);
    upstream.end();
  }

  return { handles: (req) => isKynesMapPath(req.url), handle, open: () => open };
}
