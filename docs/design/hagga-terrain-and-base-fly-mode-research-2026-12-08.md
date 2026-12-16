# Hagga Basin Terrain, Base Rendering and Fly Mode — Research

**Status:** Research, not a commitment. Nothing in this document is built. | **Date:** 2026-12-08, updated 2026-12-10 with Phase 0 results (section 8)

**Question:** can the console draw a player's base on real, game-accurate terrain (the example: a base on top of a rock
formation in the Shield Wall), and can it offer a fly mode to move
freely around the base and see inside it?

**Short answer:** yes to both, with one real caveat. The terrain half is the same job the console already did for
the Deep Desert and Polar Sink, now for Hagga Basin. The base half needs per-piece data the console already reads
for blueprint export. Fly mode is not impossible; it is a new camera plus an interior cutaway, and it is much
cheaper if it is scoped to a few hundred metres around one base rather than the whole map. The caveat is that
the rock formation under the base is almost certainly a placed static mesh, not part of the height field, so a
height-field-only terrain would put the base in the wrong place vertically.

**How this was researched.** Sections 1 to 7 were written from this repository's own docs, code and tests, without
the game files or a database; where a claim was not checked it is marked *unverified*. Phase 0 (section 6) was then
run on the maintainer's machine, and section 8 records the results. **Where section 8 contradicts an earlier
section, section 8 is right**: the Hagga tile names and sizes, and the Nanite and world-space questions, differ
from what sections 2 and 3 assumed.

## 1. What already exists

| Piece | State | Where |
|---|---|---|
| Deep Desert drawn from the game's own meshes, tilt up to 60 degrees, rotate | Shipped | [live-map.md](../console/live-map.md#rendered-terrain-deep-desert), `console/web/src/features/liveMap/terrain/` |
| Polar Sink ground from landscape height maps and HLOD colour bakes, plus placed structures | Shipped, as a flat image | [live-map.md](../console/live-map.md#polar-sink-game-update-160) |
| Hagga Basin | **A flat PNG** (`hagga-basin.png`, 4096 px) | `LIVE_MAP_CONFIGS` in `console/api/src/duneDb.js` |
| Hagga world bounds | Known: X -456,752 to 354,547, Y -450,630 to 353,822 (about 8.1 km square) | same |
| Hagga region names, including Western Shield Wall (area id 8) | Extracted from the game paks | `runtime/data/hagga-regions.json` |
| WebGL2 terrain renderer with culling, depth read-back, picking, sector grid | Shipped, Deep Desert only | `terrain/renderer.ts` |
| Per-piece base data (type, x, y, z, yaw) | Read for blueprint and base-backup export | [blueprints.md](../console/blueprints.md), `console/api/src/baseBackups.js` |
| The extraction pipeline | **Not in the repo.** Developer-only; needs the game's paks and a local Oodle DLL | [live-map.md](../console/live-map.md#assets) |

The Deep Desert approach does not transfer unchanged. The Deep Desert is a mesh diorama the game builds from
12 layouts; the game ships no terrain texture for it. Hagga Basin is authored terrain that never changes between
Coriolis cycles, so there are no layouts, one build is permanent, and the Polar Sink recipe is the closer model.

## 2. How to get accurate terrain for Hagga Basin

Unreal terrain is three separate things, and each needs its own source. This follows what the Polar Sink work
documents; it was not re-derived here.

1. **Height.** The level's landscape sublevels (`heightmap_x*_y*`) hold the height. For Polar Sink the working
   decode was: the first 512x512 BGRA8 block of each tile's `.ubulk`, height in the R and G channels (a 16-bit
   value). Each tile is 4x4 subsections of 128 texels that repeat their shared edge; the repeats must be dropped
   (509 vertices) or a grid shows. *Verified for Polar Sink; unverified for Hagga.* Check that Hagga uses the same
   packing before assuming it.
2. **Ground colour.** The landscape's baked HLOD colour textures (`T_LANDSCAPE_heightmap_x*_y*_LOD1_Packed_D`)
   are an accurate far-view paint. Holes in the landscape (cave mouths) show as transparent or black and have to
   be filled. Cooked landscape material shaders are not readable, so true close-up layer painting (sand, gravel,
   rock blends) cannot be reproduced exactly. This is the same limit the docs already record for wear, dirt and frost.
3. **Rock and structures.** Placed static meshes in the world-partition cells. Polar Sink drew these at 16 samples
   per master pixel with base colour textures and per-material tints, skipping interiors, tiny pieces, foliage and
   anything under the ground.

**How good "accurate" can be, as a ladder:**

| Tier | Contents | Honest description |
|---|---|---|
| 1 | Height field + HLOD colour | Correct shape and broad colour of the ground. Rock outcrops that are meshes are missing. |
| 2 | Tier 1 + placed rock and structure meshes | Matches the in-game shape to within the mesh detail. This is the tier the user's base needs. |
| 3 | Tier 2 + the game's own materials | **Not achievable.** Cooked shaders are not readable. Tier 2 with borrowed diffuse (as the Deep Desert does) is the ceiling. |

**Cross-check built into the data.** Polar Sink validated its height decode by checking that resource spawn points
sit a median 5 uu from the height map. Hagga has permanent resource markers in `dune.markers`; the same test
works there and is the cheapest way to catch a wrong decode, offset or scale.

**Risks, in order of likelihood:**

- *Nanite.* Large UE5 worlds usually place Nanite meshes, and a cooked Nanite asset may not carry a plain triangle
  list. Polar Sink drew `SM_PROXY_*` far copies, which suggests lower-detail non-Nanite stand-ins exist. Unverified
  for Hagga rock. Check this first; it decides whether Tier 2 is straightforward or hard.
- *Size.* Hagga is about 8 km square. The Deep Desert pipeline ships 11.5 MB of terrain in total, so Hagga needs
  tiled and levelled height data, not one mesh.
- *Vertical datum.* Console coordinates are `dune.actors.transform` world units. The live-map docs say plainly
  that the image/world calibration is "not verified" for the actors endpoint. The height map and the actors must
  be tied to the same origin and scale, and the Phase 0 spawn-point test is how.
- *Licensing.* These are Funcom's assets. This repo is public, and ships derived assets for the Deep Desert today.
  Decide deliberately whether Hagga assets ship in the repo or are built locally by each operator from their own
  install (the server image already carries the paks).

## 3. Finding and placing the base

A player's base is a claim actor plus pieces. The console already joins these:
`buildings -> building_instances -> actor_fgl_entities -> actors`, with ownership from `permission_actor_rank`
at rank 1.

Untested sketch to find the claim actor (column names are taken from `liveMapBases`; run it read-only first):

```sql
select a.id, a.map, a.partition_id,
       ((a.transform).location).x as x, ((a.transform).location).y as y, ((a.transform).location).z as z
from dune.player_state ps
join dune.actors pl on pl.owner_account_id = ps.account_id
join dune.permission_actor_rank par on par.player_id = pl.id and par.rank = 1
join dune.actors a on a.id = par.permission_actor_id
where ps.character_name = '<character name>';
```

The region check is free: the console labels a position by the area of its nearest `dune.markers` row, and `hagga-regions.json` maps area ids to names (8 is the Western Shield Wall, 5 the Eastern).

**Pieces.** A blueprint export lists every piece as `{ building_type, x, y, z, rotation, provides_stability }` and
every placeable the same way; a real base is thousands of them (the docs' example has 2,217 pieces and 188
placeables). Rotation is yaw only in that format. Two things are *unverified* and decide the effort:

- Whether live `building_instances` rows carry a **world-space** transform, or one relative to the claim actor.
  One query against a real database answers it, and the world z of a foundation against the height field under
  it is a free correctness check.
- Whether each `building_type` (`Foundation_1`, wall, roof, stairs, ...) can be mapped to a static mesh through
  its `DA_BLD_*` data asset. The pak grep in [base-inventory.md](../console/base-inventory.md) shows these data
  assets exist, but also that the grep is lossy. Building kits are modular and few in number, so this is a few
  hundred meshes rather than thousands, and they are shared by every base.

**Why the rock matters.** "On top of a rock formation" means the foundations sit at the rock's height, not the
ground's. The Deep Desert docs already record this exact failure: a marker with no height of its own stands on the
sand, and on a rock top it is drawn at the rock's foot, under the rock. A Tier 1 terrain would show such a
base floating above or buried in the ground. Tier 2 is required for this base to look right.

## 4. Fly mode

It is not impossible. What makes it feasible is that a base is a set of discrete pieces, not baked geometry.

**What the existing renderer gives and lacks.**

- It has: a camera with tilt (max 60 degrees), yaw and a perspective that grows with tilt, per-frame culling,
  depth read-back for picking, floating-point render targets.
- It lacks: a free first-person camera (pitch to 90 degrees, any height, any direction), frustum culling (it culls
  to a top-down rectangle), terrain levels of detail (it draws the whole layout), and a depth range suited to
  looking from a few metres at things hundreds of metres away. Its depth mapping is built around an orthographic
  world-Z spread.

**What a fly mode needs, in build order:**

1. **A free camera.** WASD plus mouse look with pointer lock, speed control, and a "jump to base" button. Small
   once the renderer accepts an arbitrary view and projection matrix.
2. **Depth that works up close.** Reversed-Z with a floating-point depth buffer, near plane around 10 uu. At game
   scale (1 uu = 1 cm) an 8 km world needs this, or distant rock shimmers and near walls clip.
3. **Scoped terrain.** Draw full-detail terrain only within a radius of the base (a few hundred metres) and the
   coarse overview beyond. This is what makes it tractable; a whole-map fly mode needs a clipmap or quadtree LOD
   and is a much larger project.
4. **Seeing inside.** Interiors are only pieces, so no baked interior lighting is needed. Provide a Z cutaway
   (hide everything above a chosen height, for roofs and upper floors), an X-ray toggle for walls, and per-type
   hide toggles. Clip-plane by height is cheap in the existing shader style.
5. **Collision is optional.** A no-clip camera needs none. Walking mode would, and is out of scope here.
6. **Contents.** Containers and fabricators are placeables with known positions; show their names and, from the
   existing base-inventory data, their contents as labels. This is the part a player cannot get in the game.

**Decision for the owner:** build this on the existing hand-written WebGL2 renderer, or lazy-load a general 3D
library for the base viewer only. The first keeps one stack and one set of tests but means writing frustum
culling, reversed-Z and picking again; the second is faster to a working fly mode but adds a dependency and a second
way of drawing the same terrain. I lean to the existing renderer for terrain and a small separate viewer for the
base only if the first proves too tilted toward top-down assumptions.

## 5. Suggested plan

| Phase | Work | Output |
|---|---|---|
| 0 | The checks in section 6, against the real paks and one database | A go/no-go on Tier 2, and the coordinate tie-out |
| 1 | Hagga height field plus HLOD colour as tiled assets, drawn by the existing tilt renderer; validated with resource markers | Hagga Basin in 3D, top-down and tilted |
| 2 | Terrain blocks and rock meshes for the Shield Wall (and then the rest of Hagga) | Foundations land on the rock |
| 3 | Base pieces overlay from `building_instances`, with the `building_type` to mesh table | The base on the terrain, tilted |
| 4 | Free camera, reversed-Z, local-radius terrain, cutaway | Fly mode |

Phases 1 to 3 are useful on their own and carry most of the risk. Phase 4 is cheaper than it looks once 1 to 3 exist.

## 6. Phase 0 checks (cheap, decisive, not done)

1. Open one Hagga landscape tile and confirm the height packing matches Polar Sink's (R and G of the first 512x512
   BGRA8 block). Confirm tile grid, tile size and the landscape actor's scale and offset.
2. Overlay 50 permanent Hagga resource markers on the decoded height field and measure the median error. Polar
   Sink's was 5 uu.
3. Open one rock mesh from the Shield Wall cells. Is it Nanite-only, or does it keep a plain mesh or an
   `SM_PROXY_*` stand-in?
4. Run the claim-actor query for the example character, then read that base's `building_instances` rows. Are transforms world
   space? Does a foundation's z agree with the height field or a rock mesh beneath it?
5. Map ten distinct `building_type` values to meshes through their `DA_BLD_*` assets.

If check 3 fails (no usable rock mesh), fall back to using the HLOD bake only and show the base on a flat shaded
pad with a stated vertical error. That is honest and still useful, but it is not "on actual terrain".

## 7. Sources

- Repository evidence: [live-map.md](../console/live-map.md), [blueprints.md](../console/blueprints.md),
  [base-inventory.md](../console/base-inventory.md), [base-backups.md](../console/base-backups.md), and
  `runtime/data/hagga-regions.json`.
- Web search found no public documentation of Dune: Awakening's asset layout. It confirmed only that the game
  is Unreal Engine 5, and that UE5 extraction tools (FModel, CUE4Parse) need the engine version, an AES key where
  the archives are encrypted, and often a `.usmap` mapping file. Nothing found covers Dune's landscape or
  world-partition files, so section 2 rests on the repository's own measurements, not on outside sources.
  See the [Unreal landscape heightmap documentation](https://dev.epicgames.com/documentation/unreal-engine/importing-and-exporting-landscape-heightmaps-in-unreal-engine)
  for how World Partition splits a landscape into streaming proxies.
- Game8's guide places the Western Shield Wall as a Hagga Basin subregion; it gave no coordinates.

## 8. Phase 0 results (2026-12-10)

Run on the maintainer's machine against a read-only database and the game client install (58 pak files, 42 GB),
using the existing extraction stack (CUE4Parse and the local Oodle DLL). Nothing was written to production and no
player data or game assets were published. The numbers below are for the example base and are not repeated here
with its identity.

**Hagga terrain, as it really is**

- The tiles are not `heightmap_x*_y*` (that name is Polar Sink only). Hagga has 64 tile levels in an 8x8 grid,
  `Maps/Arrakis/SOC_1/Tiles/SOS-MinorErg_x{0-7}_y{0-7}`, each with a `.ubulk`. One landscape streaming proxy per
  tile, rooted at `-457200 + 101600 * tile` in x and y, scale 100, root z 0. A quad is 100 cm and a tile is 1,016
  quads (101,600 cm), so the grid spans -457,200 to +355,600.
- Each tile has 64 components of 127 quads. The height map is one 1024x1024 BGRA8 texture, mip 0 at `.ubulk`
  offset 0, checked byte for byte against the engine's own decode. It is the same two-byte scheme as Polar Sink:
  `z_cm = ((R<<8 | G) - 32768) / 128 * 100`. Components repeat their shared edge vertex; dropping the repeats gives
  1017x1017 vertices per tile.
- **The tile landscape alone is wrong on the Shield Wall.** Against permanent resource markers it was off by a
  median 193 m, with no constant offset or scale. The plateau and the rocks are not in the tile landscape.
- They are in **terrain blocks**: about 600 `BP_TerrainBlockActor` placements in the region sublevels (for the
  Shield Wall, `Survival_1_ShieldWall`). Each block names a base level and an `_Art` level, and the `_Art` level
  carries its own landscape (for example 36 components of 126 quads, two subsections) plus static meshes.
- Composing block placements, block landscapes and rock meshes matched the markers: of the 36 markers within 400 m
  of the example base, median error 1 cm, 30 within 1 cm, 35 within 1 m, no offset or scale. The block frame needs
  no extra transform. (The one miss was a marker 289 m away whose supporting block was not loaded.)
- This settles the Nanite risk in section 2 in the good direction: all 87 distinct rock meshes near the base load
  as plain triangle lists, single level of detail, about 180 to 11,000 vertices. None is Nanite or an `SM_PROXY_*`
  stand-in. All are exportable.

**Base pieces**

- `building_instances.transform` is `real[]` with lower bound 0, `[x, y, z, qx, qy, qz, qw]` in Unreal centimetres,
  and it is **world space**, not relative to the claim actor. Placeable positions (`dune.actors.transform`) are
  world space too. Unlike the blueprint export format, the database keeps the full quaternion, not yaw alone.
- Pieces link to a base through `building_instances.owner_entity_id` to `actor_fgl_entities.entity_id` to
  `actor_id` (the claim totem); placeables link the same way.
- `DA_BLD_*` assets do not hold meshes (they are tech-tree nodes). The mapping is the `DT_BuildingData_*` tables
  (Atreides, Harkonnen, Sardaukar, Smugglers, Watershippers, Choam and variants, MiniSets, Blockout), keyed by
  `building_type`, field `m_StaticMesh`. All 228 distinct types across four real bases resolved and load as
  triangle lists, cosmetics included.

**Still open**

- Foundation heights against the surface below are plausible but not clean: median 3.4 m above the highest surface,
  with the top tenth up to 36.8 m (ledges and overhangs). Not yet explained.
- Piece rotation has not been checked against Unreal's coordinate conventions, so placement is unproven.
- No render has been made yet, and the output so far is OBJ, not glTF. No Hagga area outline was computed.
- The plan in section 5 still holds, with one change: Phases 1 and 2 must handle terrain blocks and their own
  landscapes, not just the tile grid, and the console loader must tolerate missing assets as the Deep Desert's does.
