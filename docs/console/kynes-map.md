# The Kynes map in the Live Map

**Status:** Optional, off by default | **Last Updated:** December 2026

The Live Map page can show the [Kynes](https://github.com/Project-Arrakis/kynes) map in place of its own, with this
server's players, vehicles, bases and storage drawn on top. The map is a container of its own. The Console shows it in a
frame, gives it the markers in the browser, and keeps teleport to itself.

Off, the page is exactly as described in [live-map.md](live-map.md). On, that map stays one button away (**Open the Console
Map**): the 3D view of the Deep Desert and the table of locations are only there.

## What it needs

- **An image of Kynes. v0.9.1 is recommended** (commit `445a14633da7050b14d6765bf8eafbda203b50a6`) and was tested with this page. v0.8.0 is the oldest that works: it is
  the first that takes the Console's markers, can pick a place, reports a selected marker and moves to one. An older one shows its own
  map only, and the page says that it is not responding.
- **The image's digest.** Kynes publishes source, not images: build the image from a release tag, push it to a registry you
  control, and note the digest the push prints.
- **A Console API key** with `maps:read` and `realtime:read`, saved as `runtime/secrets/kynes-map-api-key.txt`, mode `0600`,
  owned by the owner of `runtime/secrets`. The map runs as that user and reads the public parts of the map with the key. If
  root owns the installation, give this one file another owner, for example `chown 10001`: the map does not run as root. The repair of
  file owners at every server start leaves this file as it is then, and the feed reader's token too. Where root owns the files but another user starts the servers, or
  `DUNE_HOST_UID` is not root, that repair gives the key to that user: run `enable` again after it, so that the map runs as the new owner. On any other installation a key of another user is refused, because
  the system backup copies `runtime/secrets` whole and could not read it.

## Turning it on

1. In `.env`:

   ```
   DUNE_KYNES_IMAGE=registry.example/kynes
   DUNE_KYNES_IMAGE_SHA256=<the 64 hex digits of the digest>
   ```

2. `runtime/scripts/kynes-map.sh enable`. It refuses a tag, a digest that is not one, and a missing key. It waits for the
   container's health check, then asks the Console from inside the container, with the key, for the maps. When something
   fails it says why and removes the container it made, except when only the Console does not answer and a map ran before. A container
   from before that was not replaced yet stays.
3. In `.env`, `DUNE_KYNES_MAP=1`, then recreate the Console container.

To change the image, change the digest, run `enable` again and recreate the Console container: it shows only a container of the
digest it was started with.

To turn it off:

1. Set `DUNE_KYNES_MAP=0` in `.env` and recreate the Console container.
2. `runtime/scripts/kynes-map.sh disable` stops the map and removes its container and network.
3. If you do not want it back, revoke the map's API key in the Console and delete `runtime/secrets/kynes-map-api-key.txt`, and
   `runtime/secrets/kynes-map-feed-token.txt` if there is one. Until the key is
   revoked the key can still read the maps.

`runtime/generated/kynes-map/places.json`, if you made one, stays until you delete it. Nothing else is stored.

**Before you go back to a Console version without this feature, run `kynes-map.sh disable`.** The older version does not have the script,
and the container would keep running. If that has happened, `docker rm -f dune-kynes-map` removes it.

| Setting | Default | Meaning |
|---|---|---|
| `DUNE_KYNES_MAP` | `0` | `1`: the Live Map shows the Kynes map and the Console serves it under `/kynes/` |
| `DUNE_KYNES_IMAGE`, `DUNE_KYNES_IMAGE_SHA256` | none | the image, by name and digest |
| `DUNE_KYNES_FEED_URL` | none | the address of a [feed reader](#the-feed-reader-optional); its token goes in a file |
| `DUNE_KYNES_CONSOLE_URL` | the address of `ADMIN_BIND_HOST`, the Console's port | where the map reaches the Console |

The container reaches the Console over its own Docker network, at the address the Console listens on:

- `ADMIN_BIND_HOST=auto`, as shipped, is the first private address of the host. `enable` works it out as the Console does. Run
  `enable` again when that address changes.
- An IPv4 address is used as it is, and `0.0.0.0` is reached through Docker's host gateway.
- A Console on loopback only (`127.0.0.1`) cannot be reached from a container, and `enable` refuses. A host name or an IPv6
  address needs `DUNE_KYNES_CONSOLE_URL`.

`enable` also stops when `ADMIN_ALLOWED_IPS` does not have the container's address (it names the address to add) or a host firewall drops it. Both are protections, so open
them for the map's network only, never for everyone.

`enable` pulls the image before it replaces anything, and prints the image of the map that runs until then. When the new container does not
work it is removed and no map runs: put back what was changed in `.env` and run `enable` again. Until then the Console's own map still
works. When only the Console does not answer, for example because it restarts, a map that ran before is left running.

## Hazard areas and more places (optional)

The Console's list of places does not carry the quicksand, drumsand and radiation areas, so the map draws them from a file of yours. Make
`places.json` from your own copy of the game's files with Kynes's `scripts/places-from-export.js` (see "Hazard areas" in Kynes's
`docs/map.md`), put it in `runtime/generated/kynes-map/`, readable by the owner of the key file, and run `enable` again. It must be a
file in that folder, not a link to another place, and at most 16 MB. `enable` warns when the map cannot use it; the map runs all the same,
without hazard areas. A later version of the file is read without a restart. The file is game data: keep it out of a public repository.

## What the framed map adds

Compared with the page's own map. "Comes" means it is in the frame as soon as the map is on; the rest says what it needs.

| Kynes v0.9.1 shows | The Console's own map | With the framed map |
|---|---|---|
| Players, vehicles, bases, storage, with select, search and teleport | has it | comes, from the Console's own reads |
| One entry per running sietch in one Map list | a map button and a partition list | comes |
| Live sandworms, sandstorms (blizzards on the Polar Sink), the storm's area and path | no | comes where the Console's [Realtime Data](realtime.md) agent runs |
| Coriolis storm | countdown and seed as text | countdown comes; the storm on the map needs Realtime Data |
| Prescience card (what is coming, and when) | no | comes; spice and ships with the feed reader |
| Spice fields: blooming and idle | has it | comes |
| Ground that bubbles before a bloom, with the time when the reader sends it | no | comes with the feed reader |
| Worm breaches and roaming worms, fallen ships | no | comes with the feed reader |
| Resource nodes with the spent ones marked, complete lists | the Console's own list | the Console's list comes; the rest comes with the feed reader, when it offers the lists |
| Hazard areas in the game's outline | has it on Hagga Basin, worked out in the browser one kind after the other, off by default (see [live-map.md](live-map.md)) | comes with `places.json` (above); the map draws them itself |
| Places the Console does not list, Trial of Aql, cave sizes | no | comes with `places.json` |
| Plants of the whole map | as markers | comes, as far as the Console lists them |
| Markers grouped where they crowd, hover cards, details card, keyboard steps, distance from a point | popups on click | comes |
| Map styles (light, dark, radar), saved filters | Console skins, saved default layers | comes; kept in the browser, apart from the Console's |
| Release notes panel | no | comes |
| Overmap | no | **missing:** needs its picture and places |
| Members' sub-fiefs with pictures, own bases after a Steam sign-in | no | **missing** on purpose: the Console shows every base itself |
| Copy link to a place | no | **missing** on purpose: the map hides it in a frame |

Only the Console's own map has: the 3D view and this week's terrain of the Deep Desert, the sharp picture when zoomed in,
region outlines and names, the "Found here" list of a place, the table of locations, the Coriolis seed and the partition's state, and the
Console's languages (the framed map is in English).

## The feed reader (optional)

Some things are neither in the database nor in Realtime Data: worm breaches, roaming worms, ground that bubbles before a spice bloom, fallen
ships, and which resource nodes are spent. A **feed reader** supplies them. It is a program of its own that runs on the game host and reads
the running game servers; it is not part of this repository. What it must send is in Kynes's `docs/map.md` ("Feed contract"). Without one the
map works, and those layers stay empty.

1. **Let the reader listen where only this host and its containers find it.** The best place is Docker's own address on this host, which this
   prints (`172.17.0.1` on most hosts):

   ```bash
   docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}'
   ```

   Start the reader on that address and a free port. Docker makes the address, so the reader must start after Docker. A reader that already
   listens on a private address of this host works as well. One on loopback (`127.0.0.1`) does not: in a container that is the container.
2. Save the reader's token, one line, as `runtime/secrets/kynes-map-feed-token.txt`, mode `0600`, with the same owner as the map's key. The
   token is accepted only as a file, never in `.env`.
3. In `.env`, `DUNE_KYNES_FEED_URL=http://172.17.0.1:18088` with your address and port. With `http` it must be a private IPv4 address: every
   host name is refused, `localhost` and names such as `feed.internal` included. With `https` a name works too. IPv6 is not supported here.
4. `runtime/scripts/kynes-map.sh enable`. It refuses an address the map could not use and a token file it cannot take, before it touches the
   map that runs. When the map runs, `enable` says whether it is connected to the reader, and why if it is not. The map keeps trying, so
   nothing needs to be repeated once the reader is back. If the map does not start with the reader at all, `enable` starts it without, and
   says so.

`runtime/scripts/kynes-map.sh status` says whether a reader is set and whether the running map uses it. To change the address, change it in
`.env` and run `enable` again.

On a server with two or more sietches of one map, the reader must name the sietch of each thing. What it does not name is shown on none of
them, and the map says so.

The map reads the token once, when it starts. To change it, for example because someone may have seen it: change it at the reader, save
the new one in the file, and run `enable` again. To stop using the reader, clear `DUNE_KYNES_FEED_URL`, run `enable` again and delete the token file.

### Who can reach the reader

Nothing here opens a port. The map's container calls the reader; the reader never calls the map.

| From | To the reader | To its data through the map |
|---|---|---|
| The map's container | yes, with the token | |
| Other programs and containers on this host | the address, but every answer needs the token | the map's own address has no login (see [below](#who-can-reach-the-map)) |
| Another computer, reader on Docker's address | not by default; someone on the same local network could add a route to it by hand, and the token still stops them | only through the Console: a signed-in session with `maps:read` |
| Another computer, reader on a private address of the host | that network can reach the address, as before this setting; let the host's firewall allow only the map's network | the same |
| The internet | not through anything here: nothing here publishes the reader. Never forward its port | the same |

- With http the token is sent unencrypted. To a reader on this host it does not leave the host. To a reader on another computer anyone on the
  way can read it, and with it the reader's data: `enable` warns, and https is the way. The certificate must be one that is publicly
  trusted, because one of your own cannot be given to the map here yet.
- Plain http does not prove who answers. A program on this host that takes the reader's address while the reader is down would be sent the
  token, and could show the map false data. Run nothing on the host that you would not trust with that.
- The token is mounted read-only into the map's container alone. It is not in the container's settings, so `docker inspect` does not show it,
  and `enable` never prints it. The system backup contains it, as it does every file in `runtime/secrets`.
- Whoever can open the Live Map sees what the reader sends, worm breaches at their exact place included.
- If the host's firewall drops traffic from containers, allow the map's network (`docker network inspect dune-kynes-map`) to reach the
  reader's address and port, and nothing more.

## Who can reach the map

The map has no login and no port on the host. It answers on its own Docker network, where a program on the host can read it; it holds
nothing of the Console's layers. Everyone else comes through the Console at `/kynes/`, which is closed by default:

- The Console asks Docker where the container is, and passes a request on only while `dune-kynes-map` runs the image and digest
  set in `.env`. Another program or another image in its place is not shown (503).
- Every request, the stream included, needs a signed-in browser session that holds `maps:read`. The player tier is refused
  whatever a saved policy says. An API key does not open it.
- The login and the permission are asked again every 10 seconds while an answer is open, so sign-out ends the stream. An
  open map does not keep a login alive.
- `GET` and `HEAD` only, to that one address. A path with a percent sign, an empty segment or a dot segment is refused.
- A short list of headers goes to the map. The cookie, `Authorization` and the CSRF token are not on it. The visitor's
  address is sent as `x-dune-map-client`, which the Console always writes itself.
- A short list of headers comes back. `Set-Cookie` and redirects are not on it. The map's own framing headers are kept, and an answer
  without them gets the Console's, which refuse a frame.

The framed page has the Console's own origin, so its scripts could act as the signed-in admin. That is the reason for the
digest: read what you build, and change the digest only on purpose.

## The markers

The page reads `GET /api/map/overlays` for the sietch the map shows, every 5 seconds, and hands the rows to the frame with
`postMessage`. They never go to the map's service. Only an id, a position, a name and a short note are handed over: account,
Funcom and FLS ids stay on the page. When a read fails, or the login ends, the markers go at once, and the page says why beside the map. The map drops them by itself after 30 seconds
without news, unless Auto-Refresh is off. The map takes 10,000 markers; storage is left out first, and the page says so. A marker
that was left out is still found by the search; the page says that it is not drawn.

## Teleport

What you select is shown in a bar below the map. The bar is always there, and messages lie on the map's lower edge, so the map does not move
while you work.

- **To a place:** select a player on the map or in the search, press **Teleport This Player** and click or tap the place. The map rings the
  place and names it, and the Console asks before it moves anyone. **Teleport** in that dialog waits for about half a second, so a double
  click on the map confirms nothing. The dialog names the nearest base with its distance, because on a phone it covers the map. Selecting
  something else before the click ends the move and says so; a failed read of the markers does too, or anything else that moves the map on
  the page. This works for an offline player too (their respawn location is saved). Dragging a marker is not offered here, and picking a
  place needs a mouse or a touch screen: the map has no way to do it with the keyboard.
- **To a marker:** select it, **Bring a Player Here**, choose an online player of the same sietch, **Teleport Here**, confirm.

Both use the Console's own confirm dialog and `POST /api/map/teleport-player` (`maps:teleport`), as the Console's own map does. The
game saves the place of an online player some seconds after a move, so the page reads the markers once more just before it sends one. Until
the database has another place than before the move, and for 20 seconds at most, the page shows the player where you sent them. With
Auto-Refresh off, the markers are read once after a teleport, and for an online player every 5 seconds in that time. A place outside the map's teleport area is refused by the page and by the API.
