# The Kynes map in the Live Map

**Status:** Optional, off by default | **Last Updated:** December 2026

The Live Map page can show the [Kynes](https://github.com/Project-Arrakis/kynes) map in place of its own, with this
server's players, vehicles, bases and storage drawn on top. The map is a container of its own. The Console shows it in a
frame, gives it the markers in the browser, and keeps teleport to itself.

Off, the page is exactly as described in [live-map.md](live-map.md). On, that map stays one button away (**Open the Current
Map**): the 3D view of the Deep Desert and the table of locations are only there.

## What it needs

- **A Kynes image with host layers.** Host layers came after Kynes 0.7.9, and no release has them as of this writing. Picking
  a place, selecting a marker on the map and moving the map to a marker need a second Kynes change that follows it.
  With a map that has only the first, the markers and the page's own search work, and the page says to teleport to a
  place on the current map.
- **The image's digest.** Kynes publishes source, not images: build the image from a release tag, push it to a registry you
  control, and note the digest the push prints.
- **A Console API key** with `maps:read` and `realtime:read`, saved as `runtime/secrets/kynes-map-api-key.txt`, mode `0600`,
  owned by a user other than root. The map reads the public parts of the map with it.

## Turning it on

1. In `.env`:

   ```
   DUNE_KYNES_IMAGE=registry.example/kynes
   DUNE_KYNES_IMAGE_SHA256=<the 64 hex digits of the digest>
   ```

2. `runtime/scripts/kynes-map.sh enable`. It refuses a tag, a digest that is not one, and a missing key. It waits for the
   container's health check.
3. In `.env`, `DUNE_KYNES_MAP=1`, then recreate the Console container.

To turn it off, set `DUNE_KYNES_MAP=0` and recreate the Console container, then `runtime/scripts/kynes-map.sh disable`. Nothing is
stored, so there is nothing else to undo.

| Setting | Default | Meaning |
|---|---|---|
| `DUNE_KYNES_MAP` | `0` | `1`: the Live Map shows the Kynes map and the Console serves it under `/kynes/` |
| `DUNE_KYNES_MAP_PORT` | `3102` | the map's port on this host's loopback |
| `DUNE_KYNES_IMAGE`, `DUNE_KYNES_IMAGE_SHA256` | none | the image, by name and digest |
| `DUNE_KYNES_CONSOLE_URL` | this host, the Console's port | where the map reaches the Console |

The container reaches the Console over the Docker bridge. A Console that listens on loopback only (`ADMIN_BIND_HOST=127.0.0.1`),
a host firewall that drops the bridge, or an `ADMIN_ALLOWED_IPS` without the bridge's addresses stops it: the map then draws
its picture and fixed places but no live data. Each of these is a protection, so open it for the bridge only, never for
everyone.

## Who can reach the map

The map has no login and listens on the host's loopback only (`127.0.0.1:3102`). A process on the host can read it there; it holds
nothing of the Console's layers. Everyone else comes through the Console at `/kynes/`, which is closed by default:

- Every request, the stream included, needs a signed-in browser session that holds `maps:read`. The player tier is refused
  whatever a saved policy says. An API key does not open it.
- The login and the permission are asked again every 10 seconds while an answer is open, so sign-out ends the stream. An
  open map does not keep a login alive.
- `GET` and `HEAD` only, to one fixed address. A path with a percent sign, an empty segment or a dot segment is refused.
- A short list of headers goes to the map. The cookie, `Authorization` and the CSRF token are not on it. The visitor's
  address is sent as `x-dune-map-client`, which the Console always writes itself.
- A short list of headers comes back. `Set-Cookie` and redirects are not on it. The map's own framing headers are kept, and an answer
  without them gets the Console's, which refuse a frame.

The framed page has the Console's own origin, so its scripts could act as the signed-in admin. That is the reason for the
digest: read what you build, and change the digest only on purpose.

## The markers

The page reads `GET /api/map/overlays` for the copy the map shows, every 5 seconds, and hands the rows to the frame with
`postMessage`. They never go to the map's service. Only an id, a position, a name and a short note are handed over: account,
Funcom and FLS ids stay on the page. When a read fails, or the login ends, the markers go at once. The map drops them by itself after 30 seconds
without news, unless Auto-Refresh is off. The map takes 10,000 markers; storage is left out first, and the page says so.

## Teleport

- **To a place:** select a player on the map or in the search, **Teleport**, click the place, confirm. This works for an offline
  player too (their respawn location is saved). Dragging a marker is not offered here.
- **To a marker:** select it, choose an online player of the same copy, **Teleport Player Here**, confirm.

Both use the Console's own confirm dialog and `POST /api/map/teleport-player` (`maps:teleport`), as the current map does. A
place outside the map's teleport area is refused by the page and by the API.
