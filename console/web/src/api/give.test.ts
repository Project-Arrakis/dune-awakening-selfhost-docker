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

  it("give one: a list of one with the list route's phrase; the answer is passed through unchanged", async () => {
    const answer = { supported: true, result: { ok: true, results: [{ templateId: "AzuriteOre", requested: 20, given: 20 }] } };
    vi.mocked(post).mockResolvedValue(answer as never);
    const got = await basesApi.giveContainerItem("1006", "40001", { itemId: "AzuriteOre", quantity: 20, confirmation: "GIVE ITEMS TO STORAGE" });
    expect(sent()).toEqual([{ path: "/api/give", body: {
      mode: "give", target: BASE_TARGET, items: [{ itemId: "AzuriteOre", quantity: 20 }], confirmation: "GIVE ITEMS TO STORAGE"
    } }]);
    expect(got).toEqual(answer);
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

describe("delete wrappers (fork issue #1744)", () => {
  it("base container: one stack (count omitted, not null), part of a stack, several stacks, everything", async () => {
    await basesApi.deleteContainerItem("1006", "40001", "9001", "DELETE ITEM");
    await basesApi.deleteContainerItem("1006", "40001", "9001", "DELETE ITEM", 150);
    await basesApi.deleteContainerItems("1006", "40001", ["9001", "9002"], "DELETE ITEMS");
    await basesApi.deleteAllContainerItems("1006", "40001", "DELETE ALL ITEMS");
    expect(sent()).toEqual([
      { path: "/api/give", body: { mode: "delete", target: BASE_TARGET, selection: { itemId: "9001" }, confirmation: "DELETE ITEM" } },
      { path: "/api/give", body: { mode: "delete", target: BASE_TARGET, selection: { itemId: "9001", count: 150 }, confirmation: "DELETE ITEM" } },
      { path: "/api/give", body: { mode: "delete", target: BASE_TARGET, selection: { itemIds: ["9001", "9002"] }, confirmation: "DELETE ITEMS" } },
      { path: "/api/give", body: { mode: "delete", target: BASE_TARGET, selection: { all: true }, confirmation: "DELETE ALL ITEMS" } }
    ]);
    expect(JSON.stringify(sent()[0].body)).not.toContain("count");
  });

  it("a player's inventory item: the player target with the item id, no count", async () => {
    await playersApi.deleteInventoryItem("873", "61716223", "DELETE ITEM");
    expect(sent()).toEqual([{ path: "/api/give", body: { mode: "delete", target: { type: "player", playerId: "873" }, selection: { itemId: "61716223" }, confirmation: "DELETE ITEM" } }]);
  });

  it("the answer of the old route is passed through unchanged, so the pages read the same fields", async () => {
    const answer = { supported: true, result: { ok: true, partial: true, removed: { itemId: "9001", count: 150, remaining: 350 }, deleteSafety: { safe: true } } };
    vi.mocked(post).mockResolvedValue(answer as never);
    expect(await basesApi.deleteContainerItem("1006", "40001", "9001", "DELETE ITEM", 150)).toEqual(answer);
  });

  it("a refusal rejects the way the pages already handle it: the wrapper adds no catch of its own", async () => {
    vi.mocked(post).mockRejectedValue(new Error("This base has a pending delete queued and cannot be modified. Cancel the delete first."));
    await expect(basesApi.deleteAllContainerItems("1006", "40001", "DELETE ALL ITEMS")).rejects.toThrow(/pending delete queued/);
    await expect(playersApi.deleteInventoryItem("873", "1", "DELETE ITEM")).rejects.toThrow(/pending delete queued/);
  });
});

describe("no page calls an old delete route", () => {
  const sources = import.meta.glob("../**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  // The URL of each of the eight old delete routes, as a page would build it from a template literal.
  const OLD_DELETE_ROUTES = [
    /\/containers\/\$\{[^}]*\}\/all-items/,
    /\/containers\/\$\{[^}]*\}\/items\/\$\{/,
    /\/storage\/(all-)?items/,
    /\/api\/storage\/\$\{[^}]*\}\/remove-items/
  ];
  it("finds the sources it scans", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(50);
  });
  it("has no source file that builds the URL of an old delete route (the items URL of a container is covered by the give scan above)", () => {
    const offenders: string[] = [];
    for (const [file, text] of Object.entries(sources)) {
      if (/\.test\.tsx?$/.test(file)) continue;
      for (const pattern of OLD_DELETE_ROUTES) {
        for (const match of text.matchAll(new RegExp(pattern.source, "g"))) offenders.push(`${file}: ${match[0]}`);
      }
      // The same path with PATCH (edit one item) is not a delete; only a DELETE call on an inventory item counts.
      for (const match of text.matchAll(/\/inventory\/\$\{/g)) {
        const around = text.slice(match.index, match.index + 260);
        if (/method: "DELETE"/.test(around)) offenders.push(`${file}: DELETE ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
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
      for (const pattern of OLD_ROUTES) {
        for (const match of text.matchAll(new RegExp(pattern.source, "g"))) {
          offenders.push(`${file}: ${match[0]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
