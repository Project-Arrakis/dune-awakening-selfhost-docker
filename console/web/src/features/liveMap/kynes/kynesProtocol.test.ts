import { describe, expect, it } from "vitest";
import type { LiveMapMarker } from "../../../api/liveMap";
import { MAX_POINTS, buildLayers, markerName, matchesSearch, readKynesMessage, rowsOfCopy } from "./kynesProtocol";

const bounds = { minX: -100, maxX: 100, minY: -100, maxY: 100 };
const row = (more: Partial<LiveMapMarker>): LiveMapMarker => ({ id: 1, type: "base", name: "Base", map: "HaggaBasin", partition_id: 3, x: 1, y: 2, ...more });

describe("what may be sent to the map", () => {
  it("copies the listed fields and nothing else", () => {
    const { layers } = buildLayers([row({ id: 7, type: "player", name: "Chani", online_status: "Online", fls_id: "fls-secret", funcom_id: "funcom-secret", account_id: 99, action_player_id: "act-secret", class: "BP_X" })]);
    expect(layers).toEqual([{ id: "players-online", group: "Console", label: "Players online", color: "#4ade80", icon: "player", points: [{ id: "7", x: 1, y: 2, name: "Chani", note: "Online" }] }]);
    expect(JSON.stringify(layers)).not.toMatch(/secret|99|BP_X/);
  });

  it("takes only the rows of the copy shown, inside the map's bounds", () => {
    const rows = [
      row({ id: "in" }), row({ id: "edge", x: 100, y: -100 }), row({ id: "outside", x: 101 }), row({ id: "other copy", partition_id: 4 }),
      row({ id: "other map", map: "DeepDesert" }), row({ id: "no place", x: undefined }), row({ id: "null place", y: null as unknown as undefined }), row({ id: "spice", type: "spice" })
    ];
    expect(rowsOfCopy(rows, "HaggaBasin", 3, bounds).map((one) => one.id)).toEqual(["in", "edge"]);
  });

  it("keeps to the map's limits: ids once and up to 64 characters, texts cut, 10,000 points with storage cut first", () => {
    const { layers, left } = buildLayers([row({ id: "a" }), row({ id: "a" }), row({ id: "x".repeat(65) }), row({ id: "b", name: "n".repeat(90) })]);
    expect(layers[0].points.map((point) => point.id)).toEqual(["a", "b"]);
    expect(layers[0].points[1].name).toHaveLength(64);
    expect(left).toBe(2);
    const many = [...Array.from({ length: MAX_POINTS }, (_, id) => row({ id, type: "storage" })), row({ id: "base" }), row({ id: "p", type: "player" })];
    const full = buildLayers(many);
    expect(full.layers.map((layer) => [layer.id, layer.points.length])).toEqual([["players-offline", 1], ["bases", 1], ["storage", MAX_POINTS - 2]]);
    expect(full.left).toBe(2);
  });
});

describe("what is taken from the map", () => {
  it("reads the messages of the contract", () => {
    expect(readKynesMessage({ kynes: 1, type: "ready" })).toEqual({ type: "ready" });
    expect(readKynesMessage({ kynes: 1, type: "view", map: "PolarCap", partition: null })).toEqual({ type: "view", map: "PolarCap", partition: null });
    expect(readKynesMessage({ kynes: 1, type: "select", layer: "bases", id: "4", more: 1 })).toEqual({ type: "select", layer: "bases", id: "4" });
    expect(readKynesMessage({ kynes: 1, type: "point", map: "PolarCap", partition: 8, x: 1.5, y: -2 })).toEqual({ type: "point", map: "PolarCap", partition: 8, x: 1.5, y: -2 });
    expect(readKynesMessage({ kynes: 1, type: "pick", on: false })).toEqual({ type: "pick", on: false });
  });

  it.each([
    null, "ready", {}, { type: "ready" }, { kynes: 2, type: "ready" }, { kynes: 1, type: "toString" }, { kynes: 1, type: "view", map: "", partition: 1 }, { kynes: 1, type: "view", map: "M", partition: 0 },
    { kynes: 1, type: "point", map: "M", partition: 1, x: "1", y: 2 }, { kynes: 1, type: "point", map: "M", partition: 1, x: NaN, y: 2 }, { kynes: 1, type: "point", map: "M", x: 1, y: 2 },
    { kynes: 1, type: "select", layer: "bases", id: 4 }, { kynes: 1, type: "pick", on: true }
  ])("drops %j", (data) => { expect(readKynesMessage(data)).toBeNull(); });
});

it("searches the name, owner, type, sector and id", () => {
  const base = row({ id: 4711, name: "Sietch Tabr", owner_name: "Stilgar", sector: "C4" });
  for (const text of ["tabr", "STILGAR", "base", "c4", "4711"]) expect(matchesSearch(base, text)).toBe(true);
  for (const text of ["", "  ", "harkonnen"]) expect(matchesSearch(base, text)).toBe(false);
});

it("names a vehicle as the current map does, and keeps the names people chose as they are", () => {
  const thopter = row({ type: "vehicle", name: "/Game/Dune/Vehicles/BP_LightOrnithopter_CHOAM.BP_LightOrnithopter_CHOAM_C" });
  expect(markerName(thopter)).toBe("Light Ornithopter");
  for (const text of ["light ornithopter", "lightornithopter"]) expect(matchesSearch(thopter, text)).toBe(true);
  expect(buildLayers([thopter]).layers[0].points[0].name).toBe("Light Ornithopter");
  for (const name of ["Tank_Girl", "BP_Fan_C", "Buggy"]) {
    expect(markerName(row({ type: "player", name }))).toBe(name);
    expect(markerName(row({ type: "base", name }))).toBe(name);
  }
});
