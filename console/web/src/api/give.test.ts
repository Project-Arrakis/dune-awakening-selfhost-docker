import { beforeEach, describe, expect, it, vi } from "vitest";
import { post } from "./client";
import { basesApi } from "./bases";
import { playersApi } from "./players";
import { worldDataApi } from "./worldData";

// Every give call of the Console's pages goes through POST /api/give (fork issue #1738). These tests pin the request each wrapper
// sends and the answer shape the pages read.
vi.mock("./client", () => ({ api: vi.fn(), post: vi.fn() }));

const sent = () => vi.mocked(post).mock.calls.map(([path, body]) => ({ path, body }));
const BASE_TARGET = { type: "baseContainer", baseId: "1006", containerId: "40001" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(post).mockResolvedValue({ supported: true, result: { ok: true } } as never);
});

describe("base container wrappers", () => {
  it("give several: a give request for the container with the list route's phrase", async () => {
    await basesApi.giveContainerItems("1006", "40001", [{ itemId: "Stone", quantity: 2 }, { itemName: "Scrap Metal", quantity: 1 }], "GIVE ITEMS TO STORAGE");
    expect(sent()).toEqual([{ path: "/api/give", body: {
      mode: "give", target: BASE_TARGET, items: [{ itemId: "Stone", quantity: 2 }, { itemName: "Scrap Metal", quantity: 1 }], confirmation: "GIVE ITEMS TO STORAGE"
    } }]);
  });

  it("give one: a list of one, and the answer's single-item fields are lifted out of results[0] for the page", async () => {
    vi.mocked(post).mockResolvedValue({
      supported: true,
      result: { ok: true, results: [{ templateId: "AzuriteOre", requested: 20, given: 20, clamped: false, attempted: true }], skippedNotAccepted: [{ templateId: "X", name: "X" }] }
    } as never);
    const answer = await basesApi.giveContainerItem("1006", "40001", { itemId: "AzuriteOre", quantity: 20, confirmation: "GIVE ITEMS TO STORAGE" });
    expect(sent()).toEqual([{ path: "/api/give", body: {
      mode: "give", target: BASE_TARGET, items: [{ itemId: "AzuriteOre", quantity: 20 }], confirmation: "GIVE ITEMS TO STORAGE"
    } }]);
    expect(answer.result).toMatchObject({ ok: true, given: 20, requested: 20, clamped: false, skippedNotAccepted: [{ templateId: "X", name: "X" }] });
    expect("results" in (answer.result as object)).toBe(false);
  });

  it("fill: a fill request with one item", async () => {
    await basesApi.fillContainerItem("1006", "40001", { itemId: "SteelBar", quantity: 0, confirmation: "FILL ITEM TO STORAGE" });
    expect(sent()).toEqual([{ path: "/api/give", body: { mode: "fill", target: BASE_TARGET, items: [{ itemId: "SteelBar", quantity: 0 }], confirmation: "FILL ITEM TO STORAGE" } }]);
  });

  it("add: an add request with the item's grade and augments", async () => {
    await basesApi.addContainerItem("1006", "40001", { itemId: "Sword", quantity: 1, quality: 3, augments: ["A1"], augmentQuality: 2 }, "ADD ITEM TO CONTAINER");
    expect(sent()).toEqual([{ path: "/api/give", body: {
      mode: "add", target: BASE_TARGET, items: [{ itemId: "Sword", quantity: 1, quality: 3, augments: ["A1"], augmentQuality: 2 }], confirmation: "ADD ITEM TO CONTAINER"
    } }]);
  });
});

describe("Storage wrappers", () => {
  it("give and fill name the container by actor id, with the phrase, and pass expect only when the page knows the kind", async () => {
    await worldDataApi.storageGiveItem("4242", { itemName: "Scrap Metal", quantity: 5, confirmation: "GIVE ITEM TO STORAGE" });
    await worldDataApi.storageFillItem("4242", { itemName: "Scrap Metal", quantity: 5, confirmation: "FILL ITEM TO STORAGE" }, "placeable");
    await worldDataApi.storageGiveItem("77", { itemName: "Scrap Metal", quantity: 5, confirmation: "GIVE ITEM TO STORAGE" }, "vehicle");
    expect(sent()).toEqual([
      { path: "/api/give", body: { mode: "give", target: { type: "storage", actorId: "4242" }, items: [{ itemName: "Scrap Metal", quantity: 5 }], confirmation: "GIVE ITEM TO STORAGE" } },
      { path: "/api/give", body: { mode: "fill", target: { type: "storage", actorId: "4242", expect: "placeable" }, items: [{ itemName: "Scrap Metal", quantity: 5 }], confirmation: "FILL ITEM TO STORAGE" } },
      { path: "/api/give", body: { mode: "give", target: { type: "storage", actorId: "77", expect: "vehicle" }, items: [{ itemName: "Scrap Metal", quantity: 5 }], confirmation: "GIVE ITEM TO STORAGE" } }
    ]);
  });
});

describe("player wrappers", () => {
  it("giveItems: a player give that always runs as a list, with no phrase, so one entry keeps the list answer", async () => {
    await playersApi.giveItems("Player#1", [{ itemId: "Stone", quantity: 2 }]);
    expect(sent()).toEqual([{ path: "/api/give", body: { mode: "give", target: { type: "player", playerId: "Player#1" }, items: [{ itemId: "Stone", quantity: 2 }], asList: true } }]);
  });

  it("giveItems carries the Admin Tools history scope and label", async () => {
    await playersApi.giveItems("Player#1", [{ itemId: "WaterPack_Consumable", quantity: 10, durability: 1 }], { historyScope: "admin-tools", historyFriendly: "Hydrate All" });
    expect(sent()[0].body).toMatchObject({ mode: "give", asList: true, historyScope: "admin-tools", historyFriendly: "Hydrate All" });
  });

  it("giveItemId: one item by id, not a list: the answer stays the queued task", async () => {
    await playersApi.giveItemId("Player#1", { itemId: "ProcessedIce", quantity: 100 });
    expect(sent()).toEqual([{ path: "/api/give", body: { mode: "give", target: { type: "player", playerId: "Player#1" }, items: [{ itemId: "ProcessedIce", quantity: 100 }] } }]);
  });
});

describe("no page calls an old give route", () => {
  const sources = import.meta.glob("../**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  const OLD_ROUTES = [
    /\/containers\/\$\{[^}]*\}\/(give-items?|fill-item)/,
    /\/containers\/\$\{[^}]*\}\/items`/,
    /\/api\/storage\/\$\{[^}]*\}\/(give-item|fill-item)/,
    /\/api\/players\/\$\{[^}]*\}\/(give-items?|give-item-id)/
  ];
  it("finds the sources it scans", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(50);
  });
  it("has no source file that builds the URL of an old give, fill or add route", () => {
    const offenders: string[] = [];
    for (const [file, text] of Object.entries(sources)) {
      if (/\.test\.tsx?$/.test(file)) continue;
      // A DELETE on .../items is the old delete route (a later change); only a give, fill or add counts here.
      for (const pattern of OLD_ROUTES) {
        for (const match of text.matchAll(new RegExp(pattern.source, "g"))) {
          const around = text.slice(Math.max(0, match.index - 40), match.index + match[0].length + 160);
          if (pattern.source.includes("items`") && /method: "DELETE"/.test(around)) continue;
          offenders.push(`${file}: ${match[0]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
