import type { LiveMapMarker } from "../../../api/liveMap";
import { friendlyMarkerName } from "../liveMapNames";

// The messages between this page and the Kynes map it shows in a frame (docs/embedding.md, "Messages", in the Kynes
// repository). Pure functions: what may be sent is built here, and what arrives is checked here.

export const KYNES_URL = "/kynes/";
export const MAX_POINTS = 10_000;
const MAX_ID = 64;
const MAX_TEXT = 64;

export type Bounds = { minX: number; maxX: number; minY: number; maxY: number };
export type KynesView = { map: string; partition: number | null };
export type KynesLayerId = "players-online" | "players-offline" | "vehicles" | "bases" | "storage";
export type KynesPoint = { id: string; x: number; y: number; name: string; note?: string };
export type KynesLayer = { id: KynesLayerId | "picked-place"; group: string; label: string; color: string; icon: "player" | "vehicle" | "base" | "storage"; points: KynesPoint[] };
export type KynesMessage =
  | { type: "ready" }
  | { type: "view"; map: string; partition: number | null }
  | { type: "refused"; reason: string }
  | { type: "select"; layer: string; id: string }
  | { type: "point"; map: string; partition: number; x: number; y: number }
  | { type: "pick"; on: false };

const LAYERS: Omit<KynesLayer, "points">[] = [
  { id: "players-online", group: "Console", label: "Players online", color: "#4ade80", icon: "player" },
  { id: "players-offline", group: "Console", label: "Players offline", color: "#94a3b8", icon: "player" },
  { id: "bases", group: "Console", label: "Bases", color: "#60a5fa", icon: "base" },
  { id: "vehicles", group: "Console", label: "Vehicles", color: "#fbbf24", icon: "vehicle" },
  // Last, so it is what is cut when a server has more than the map takes.
  { id: "storage", group: "Console", label: "Storage", color: "#c084fc", icon: "storage" }
];

const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const isPartition = (value: unknown): value is number => Number.isInteger(value) && Number(value) > 0;

// One message of the map, or null. The caller has checked the window and the origin; the page behind them is a program of
// its own all the same, so every field is checked before it is used.
export function readKynesMessage(data: unknown): KynesMessage | null {
  if (!data || typeof data !== "object") return null;
  const message = data as Record<string, unknown>;
  if (message.kynes !== 1) return null;
  switch (message.type) {
    case "ready": return { type: "ready" };
    case "view":
      if (!isText(message.map, MAX_TEXT) || (message.partition !== null && !isPartition(message.partition))) return null;
      return { type: "view", map: message.map, partition: message.partition as number | null };
    case "refused": return typeof message.reason === "string" && /^[A-Za-z-]{1,40}$/.test(message.reason) ? { type: "refused", reason: message.reason } : null;
    case "select": return isText(message.layer, MAX_ID) && isText(message.id, MAX_ID) ? { type: "select", layer: message.layer, id: message.id } : null;
    case "point":
      if (!isText(message.map, MAX_TEXT) || !isPartition(message.partition) || !Number.isFinite(message.x) || !Number.isFinite(message.y)) return null;
      return { type: "point", map: message.map, partition: message.partition, x: Number(message.x), y: Number(message.y) };
    case "pick": return message.on === false ? { type: "pick", on: false } : null;
    default: return null;
  }
}

export const isOnline = (row: LiveMapMarker) => String(row.online_status || "").toLowerCase() === "online";

export function layerOf(row: LiveMapMarker): KynesLayerId | null {
  if (row.type === "player") return isOnline(row) ? "players-online" : "players-offline";
  if (row.type === "vehicle") return "vehicles";
  if (row.type === "base") return "bases";
  return row.type === "storage" ? "storage" : null;
}

const KINDS: Record<string, string> = { player: "Player", vehicle: "Vehicle", base: "Base", storage: "Storage" };
export const markerKind = (row: LiveMapMarker) => KINDS[String(row.type)] || "";

export function markerName(row: LiveMapMarker) {
  const raw = String(row.name || row.id);
  // A name a person chose is shown as it is: it is how the admin knows who or what is moved.
  if (row.type === "player" || row.type === "base") return raw;
  if (row.type === "vehicle") return friendlyMarkerName(row);
  return raw.replace(/^\/Game\/.*\//, "").replace(/^BP_/, "").replace(/_C$/, "").replaceAll("_", " ");
}

export function markerNote(row: LiveMapMarker) {
  const owner = row.owner_name ? `Owner: ${String(row.owner_name)}` : "";
  if (row.type === "player") return isOnline(row) ? "Online" : "Offline";
  if (row.type === "base") return [row.base_type, owner].filter(Boolean).map(String).join(" · ");
  if (row.type === "storage") return row.item_count === undefined || row.item_count === null ? owner : `Items: ${Number(row.item_count) || 0}`;
  return owner;
}

// Why the map dropped a message (its fixed words), as the admin is told. A word without a sentence here is a fault of this page.
const REFUSALS: Record<string, string> = {
  outside: "A marker is outside the area of this map, so the markers were not updated.",
  "too-many-points": "There are more markers than the map can show, so the markers were not updated.",
  map: "The map does not know the area these markers belong to, so the markers were not updated.",
  partition: "The map does not know the sietch these markers belong to, so the markers were not updated.",
  readAt: "The time of the last update is not valid, so the markers were not updated.",
  id: "The map could not find this marker. Wait for the next update, then select it again."
};
export const refusalText = (reason: string) => (Object.hasOwn(REFUSALS, reason) ? REFUSALS[reason] : "The map did not accept the last update, so the markers were not updated.");

const inside = (row: LiveMapMarker, bounds: Bounds) => {
  if (row.x === undefined || row.x === null || row.y === undefined || row.y === null) return false;
  const x = Number(row.x), y = Number(row.y);
  return Number.isFinite(x) && Number.isFinite(y) && x >= bounds.minX && x <= bounds.maxX && y >= bounds.minY && y <= bounds.maxY;
};

// The address that opens the map on that map and copy (its own page links), or on its default.
export const kynesAddress = (view: KynesView | null) => (view ? `${KYNES_URL}#map=${encodeURIComponent(view.map)}${view.partition ? `-${view.partition}` : ""}` : KYNES_URL);

// The rows of the copy shown that the map can draw. One point outside the map's bounds would refuse the whole message.
export function rowsOfCopy(rows: LiveMapMarker[], actorMap: string, partition: number, bounds: Bounds) {
  return rows.filter((row) => row.map === actorMap && Number(row.partition_id) === partition && layerOf(row) !== null && inside(row, bounds));
}

// The place picked for a teleport, drawn while the Console asks whether to go on.
export type PickedPlace = { x: number; y: number; name: string };
export const PICKED_MARK = { layer: "picked-place", id: "place" };
const pickedLayer = ({ x, y, name }: PickedPlace): KynesLayer => ({ id: "picked-place", group: "Console", label: "Picked place", color: "#f472b6", icon: "player", points: [{ id: PICKED_MARK.id, x, y, name: name.slice(0, MAX_TEXT) }] });

// The base closest to a place, by name and distance: what an admin knows the place by. World units are centimetres.
export function nearestBase(rows: LiveMapMarker[], place: { x: number; y: number }) {
  let best: { name: string; distance: number } | null = null;
  for (const row of rows) {
    if (row.type !== "base") continue;
    const distance = Math.hypot(Number(row.x) - place.x, Number(row.y) - place.y);
    if (!best || distance < best.distance) best = { name: markerName(row), distance };
  }
  if (!best) return "";
  const metres = Math.round(best.distance / 100);
  return `${best.name}, ${metres < 1000 ? `${metres} m` : `${(metres / 1000).toFixed(1)} km`} away`;
}

// The layers for those rows. Only the listed fields are copied: account, Funcom and FLS ids stay on this page.
export function buildLayers(rows: LiveMapMarker[], place: PickedPlace | null = null): { layers: KynesLayer[]; left: number } {
  const layers: KynesLayer[] = place ? [pickedLayer(place)] : [];
  const most = MAX_POINTS - layers.length;
  let sent = 0;
  for (const layer of LAYERS) {
    const seen = new Set<string>();
    const points: KynesPoint[] = [];
    for (const row of rows) {
      const id = String(row.id ?? "");
      if (layerOf(row) !== layer.id || !id || id.length > MAX_ID || seen.has(id) || sent >= most) continue;
      seen.add(id);
      sent += 1;
      const note = markerNote(row).slice(0, MAX_TEXT);
      points.push({ id, x: Number(row.x), y: Number(row.y), name: markerName(row).slice(0, MAX_TEXT), ...(note ? { note } : {}) });
    }
    if (points.length) layers.push({ ...layer, points });
  }
  return { layers, left: rows.length - sent };
}

export function matchesSearch(row: LiveMapMarker, search: string) {
  const wanted = search.trim().toLowerCase();
  return Boolean(wanted) && [markerName(row), row.name, row.owner_name, row.type, row.sector, row.id].some((value) => String(value ?? "").toLowerCase().includes(wanted));
}
