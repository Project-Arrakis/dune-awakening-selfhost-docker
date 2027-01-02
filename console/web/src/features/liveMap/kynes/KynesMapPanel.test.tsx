import { act, cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../../api/client";
import { liveMapApi } from "../../../api/liveMap";
import { LiveMapEntry } from "./LiveMapEntry";
import { setKynesMapEnabled } from "./kynesSetting";

vi.mock("../../../api/client", async (original) => ({ ...(await original<typeof import("../../../api/client")>()), api: vi.fn() }));
vi.mock("../../../api/liveMap", () => ({ liveMapApi: { markers: vi.fn(), teleportPlayer: vi.fn() } }));
vi.mock("../LiveMapPanel", () => ({ LiveMapPanel: () => <p>today's map</p> }));

// What a screen reader is told stands on the page a second time, unseen: the tests look at what is seen.
configure({ defaultIgnore: "script, style, .sr-only, .sr-only *" });
const told = () => document.querySelector(".kynes-map-panel .sr-only")!;

const BOUNDS = { minX: -1000, maxX: 1000, minY: -1000, maxY: 1000 };
const HAGGA = { key: "HaggaBasin", label: "Hagga Basin", actorMap: "HaggaBasin", teleportBounds: { minX: -500, maxX: 500, minY: -500, maxY: 500 }, ...BOUNDS };
const ROWS = [
  { id: 7, type: "player", name: "Chani", map: "HaggaBasin", partition_id: 3, x: 10, y: 20, z: 30, online_status: "Offline", action_player_id: "act-7", fls_id: "fls-7" },
  { id: 8, type: "player", name: "Stilgar", map: "HaggaBasin", partition_id: 3, x: 11, y: 21, z: 31, online_status: "Online", action_player_id: "act-8" },
  { id: 4, type: "base", name: "Sietch Tabr", map: "HaggaBasin", partition_id: 3, x: 40, y: 50, z: 60, owner_name: "Stilgar" },
  { id: 5, type: "vehicle", name: "BP_Buggy_C", map: "HaggaBasin", partition_id: 4, x: 1, y: 2, z: 3 }
];

type Sent = { kynes: number; type: string; [key: string]: unknown };
let sent: Sent[];
let props: Parameters<typeof LiveMapEntry>[0];

const frame = () => screen.getByTitle("Kynes map") as HTMLIFrameElement;
function fromMap(data: unknown, { origin = window.location.origin, source = frame().contentWindow as MessageEventSource | null } = {}) {
  act(() => { window.dispatchEvent(new MessageEvent("message", { data: { kynes: 1, ...(data as object) }, origin, source })); });
}
const layersSent = () => sent.filter((message) => message.type === "layers");

async function open({ picks = true } = {}) {
  render(<LiveMapEntry {...props} />);
  vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(((message: Sent, origin: string) => {
    expect(origin).toBe(window.location.origin);
    sent.push(message);
  }) as typeof window.postMessage);
  fromMap({ type: "ready" });
  if (!picks) fromMap({ type: "refused", reason: "type" });
  fromMap({ type: "view", map: "HaggaBasin", partition: 3 });
  await waitFor(() => expect(layersSent().length).toBeGreaterThan(0));
}

// The Kynes map is loaded when it is first shown. Loaded once here, it is there at once in every test.
beforeAll(async () => {
  setKynesMapEnabled(true);
  const view = render(<LiveMapEntry confirmAction={async () => false} waitForTask={async (task) => task} taskTechnicalDetails={() => ""} onError={() => {}} onOpenBase={() => {}} onOpenVehicle={() => {}} />);
  await screen.findByTitle("Kynes map");
  view.unmount();
});

beforeEach(() => {
  sent = [];
  setKynesMapEnabled(true);
  props = { onError: vi.fn(), confirmAction: vi.fn(async () => true), waitForTask: vi.fn(async (task) => task), taskTechnicalDetails: () => "", onOpenBase: vi.fn(), onOpenVehicle: vi.fn() };
  vi.mocked(api).mockReset().mockImplementation((async (path: string) => (path.startsWith("/kynes/") ? { maps: [{ key: "HaggaBasin", bounds: BOUNDS }] } : { rows: ROWS, overlays: {} })) as typeof api);
  vi.mocked(liveMapApi.markers).mockReset().mockResolvedValue({ maps: { HaggaBasin: HAGGA }, partitions: [{ map: "HaggaBasin", partition_id: 3, name: "Sietch Abbir", marker_count: 0, ready: true }] } as never);
  vi.mocked(liveMapApi.teleportPlayer).mockReset().mockResolvedValue({ ok: true, message: "Saved." });
});

it("shows today's map, and no frame, unless the server switched the Kynes map on", () => {
  for (const value of [false, undefined, "1"]) {
    setKynesMapEnabled(value);
    const view = render(<LiveMapEntry {...props} />);
    expect(screen.getByText("today's map")).toBeInTheDocument();
    expect(screen.queryByTitle("Kynes map")).toBeNull();
    view.unmount();
  }
  expect(api).not.toHaveBeenCalled();
});

it("keeps today's map one button away", () => {
  render(<LiveMapEntry {...props} />);
  expect(frame().getAttribute("src")).toBe("/kynes/");
  fireEvent.click(screen.getByText("Open the Console Map"));
  expect(screen.getByText("today's map")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Back to the Kynes Map"));
  expect(frame()).toBeInTheDocument();
});

it("sends the layers of the copy shown, with the time of the read and no account ids", async () => {
  await open();
  const message = layersSent().at(-1)!;
  expect(message).toMatchObject({ kynes: 1, map: "HaggaBasin", partition: 3, paused: false });
  expect(Math.abs(Date.now() - Number(message.readAt))).toBeLessThan(5000);
  expect((message.layers as { id: string }[]).map((layer) => layer.id)).toEqual(["players-online", "players-offline", "bases"]);
  expect(JSON.stringify(sent)).not.toMatch(/act-|fls-/);
});

it("Console data goes to the frame only: every request is the Console's own API or a plain read of the map's config", async () => {
  await open();
  expect([...new Set(vi.mocked(api).mock.calls.map((call) => JSON.stringify(call)))].sort()).toEqual(['["/api/map/overlays?map=HaggaBasin"]', '["/kynes/api/map/config"]']);
});

it("ignores messages of another window or origin", async () => {
  render(<LiveMapEntry {...props} />);
  fromMap({ type: "ready" }, { origin: "https://evil.example" });
  fromMap({ type: "ready" }, { source: window });
  fromMap({ type: "view", map: "HaggaBasin", partition: 3 }, { source: null });
  await act(async () => { await Promise.resolve(); });
  expect(api).not.toHaveBeenCalled();
});

it("takes everything off the map when a read fails", async () => {
  await open();
  vi.mocked(api).mockImplementation((async (path: string) => { if (path.startsWith("/api/")) throw new Error("Your account does not have permission"); return { maps: [{ key: "HaggaBasin", bounds: BOUNDS }] }; }) as typeof api);
  // The switch starts a read at once.
  fireEvent.click(screen.getByText("Auto-Refresh"));
  expect((await screen.findByText(/could not be loaded/)).closest("p")).toHaveTextContent("Your account does not have permission");
  expect(layersSent().at(-1)!.layers).toEqual([]);
});

it("says so to the map when auto refresh is off", async () => {
  await open();
  fireEvent.click(screen.getByText("Auto-Refresh"));
  await waitFor(() => expect(layersSent().at(-1)!.paused).toBe(true));
});

it("sends the layers again to a frame that loaded again", async () => {
  await open();
  const before = layersSent().length;
  fromMap({ type: "ready" });
  await waitFor(() => expect(layersSent().length).toBeGreaterThan(before));
});

it("moves an offline player: select, Teleport, pick, confirm", async () => {
  await open();
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  fireEvent.click(screen.getByText("Teleport This Player"));
  expect(sent.at(-1)).toEqual({ kynes: 1, type: "pick", on: true });
  fromMap({ type: "point", map: "HaggaBasin", partition: 3, x: 100.4, y: -200.6 });
  await screen.findByText("Respawn Location Saved");
  expect(props.confirmAction).toHaveBeenCalledWith("Move this player to the selected map location?", expect.objectContaining({
    title: "Teleport Chani?",
    // The second click of a double click on the map lands on the dialog.
    confirmAfterMs: 600,
    details: [
      { label: "Player", value: "Chani", tone: "danger" }, { label: "Status", value: "Offline", tone: "danger" },
      { label: "Map", value: "Hagga Basin, Sietch Abbir" }, { label: "Location", value: "X 100, Y -201, Z 5000", tone: "accent" },
      { label: "Nearest base", value: "Sietch Tabr, 3 m away" }
    ]
  }));
  expect(liveMapApi.teleportPlayer).toHaveBeenCalledExactlyOnceWith({ playerId: "act-7", x: 100, y: -201, z: 5000, yaw: 0, partitionId: 3, online: false });
});

it("moves nobody without the dialog's yes", async () => {
  vi.mocked(props.confirmAction).mockResolvedValue(false);
  await open();
  fromMap({ type: "select", layer: "players-online", id: "8" });
  fireEvent.click(screen.getByText("Teleport This Player"));
  fromMap({ type: "point", map: "HaggaBasin", partition: 3, x: 1, y: 1 });
  await waitFor(() => expect(props.confirmAction).toHaveBeenCalledTimes(1));
  await act(async () => { await Promise.resolve(); });
  expect(liveMapApi.teleportPlayer).not.toHaveBeenCalled();
});

it("ignores a point nobody asked for, one of another copy, a second one, and one outside the teleport bounds", async () => {
  await open();
  const point = { type: "point", map: "HaggaBasin", partition: 3, x: 1, y: 1 };
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  fromMap(point);
  fireEvent.click(screen.getByText("Teleport This Player"));
  fromMap({ ...point, partition: 4 });
  fromMap({ ...point, map: "DeepDesert" });
  expect(props.confirmAction).not.toHaveBeenCalled();
  fromMap({ ...point, x: 501 });
  await screen.findByText(/cannot be teleported there/);
  fromMap(point);
  expect(props.confirmAction).not.toHaveBeenCalled();
});

it("ends the pick when the map ends it, and when the copy changes", async () => {
  await open();
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  fireEvent.click(screen.getByText("Teleport This Player"));
  fromMap({ type: "pick", on: false });
  expect(screen.queryByText(/Choose where you want/)).toBeNull();
  fireEvent.click(screen.getByText("Teleport This Player"));
  fromMap({ type: "view", map: "HaggaBasin", partition: 4 });
  expect(screen.queryByText(/Choose where you want/)).toBeNull();
  expect(screen.queryByLabelText("Selected marker")).toBeNull();
});

it("teleports an online player to a marker, at the marker's height", async () => {
  await open();
  fromMap({ type: "select", layer: "bases", id: "4" });
  // The list of players is there only when it is asked for.
  expect(screen.queryByLabelText("Player to teleport here")).toBeNull();
  fireEvent.click(screen.getByText("Bring a Player Here"));
  expect(screen.getByText("Teleport Here")).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Player to teleport here"), { target: { value: "player:8" } });
  fireEvent.click(screen.getByText("Teleport Here"));
  await waitFor(() => expect(liveMapApi.teleportPlayer).toHaveBeenCalledExactlyOnceWith({ playerId: "act-8", x: 40, y: 50, z: 60, yaw: 0, partitionId: 3, online: true }));
  fireEvent.click(await screen.findByText("Open in Bases"));
  expect(props.onOpenBase).toHaveBeenCalledWith("4");
});

it("a chosen player who leaves is not replaced by another", async () => {
  const rows = [...ROWS, { ...ROWS[1], id: 9, name: "Gurney", action_player_id: "act-9" }];
  const reads = (now: unknown[]) => vi.mocked(api).mockImplementation((async (path: string) => (path.startsWith("/kynes/") ? { maps: [{ key: "HaggaBasin", bounds: BOUNDS }] } : { rows: now, overlays: {} })) as typeof api);
  reads(rows);
  await open();
  fromMap({ type: "select", layer: "bases", id: "4" });
  fireEvent.click(screen.getByText("Bring a Player Here"));
  const choice = () => screen.getByLabelText("Player to teleport here") as HTMLSelectElement;
  fireEvent.change(choice(), { target: { value: "player:9" } });
  expect(screen.getByText("Teleport Here")).toBeEnabled();
  reads(ROWS);
  fireEvent.click(screen.getByText("Auto-Refresh"));
  await waitFor(() => expect(choice().value).toBe(""));
  expect(screen.getByText("Teleport Here")).toBeDisabled();
  // Back again: still nobody until the admin chooses.
  reads(rows);
  fireEvent.click(screen.getByText("Auto-Refresh"));
  await screen.findByText("Gurney");
  expect(choice().value).toBe("");
});

it("another selection during a pick ends it, says so, and moves nobody", async () => {
  await open();
  const start = () => { fromMap({ type: "select", layer: "players-offline", id: "7" }); fireEvent.click(screen.getByText("Teleport This Player")); };
  const others = [
    () => fromMap({ type: "select", layer: "players-online", id: "8" }),
    () => fromMap({ type: "select", layer: "bases", id: "4" }),
    () => { fireEvent.change(screen.getByRole("searchbox"), { target: { value: "stilgar" } }); fireEvent.click(screen.getAllByText(/Stilgar · Player/)[0]); }
  ];
  for (const other of others) {
    start();
    other();
    expect(screen.getByText(/Teleport of Chani cancelled\. You selected another marker/)).toBeInTheDocument();
    expect(sent.filter((message) => message.type === "pick").at(-1)).toMatchObject({ on: false });
    fromMap({ type: "point", map: "HaggaBasin", partition: 3, x: 1, y: 1 });
  }
  expect(props.confirmAction).not.toHaveBeenCalled();
});

it("selecting the same player again keeps the pick", async () => {
  await open();
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  fireEvent.click(screen.getByText("Teleport This Player"));
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  fromMap({ type: "point", map: "HaggaBasin", partition: 3, x: 1, y: 1 });
  await waitFor(() => expect(props.confirmAction).toHaveBeenCalledTimes(1));
});

it("two points in one go ask once", async () => {
  await open();
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  fireEvent.click(screen.getByText("Teleport This Player"));
  act(() => {
    for (const x of [1, 2]) window.dispatchEvent(new MessageEvent("message", { data: { kynes: 1, type: "point", map: "HaggaBasin", partition: 3, x, y: 1 }, origin: window.location.origin, source: frame().contentWindow }));
  });
  await screen.findByText("Respawn Location Saved");
  expect(props.confirmAction).toHaveBeenCalledTimes(1);
});

it("a pick the map refuses ends with the reason", async () => {
  await open();
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  for (const [reason, text] of [["map", /cannot pick a place on this map/], ["partition", /could not tell which sietch/]] as const) {
    fireEvent.click(screen.getByText("Teleport This Player"));
    fromMap({ type: "refused", reason });
    fromMap({ type: "pick", on: false });
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/Choose where you want/)).toBeNull();
  }
});

it("Escape on the page ends the pick", async () => {
  await open();
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  fireEvent.click(screen.getByText("Teleport This Player"));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(sent.at(-1)).toEqual({ kynes: 1, type: "pick", on: false });
});

it("shows why the map refused the markers", async () => {
  await open();
  for (const [reason, text] of [["too-many-points", /more markers than the map can show/], ["outside", /outside the area of this map/], ["color", /did not accept the last update/]] as const) {
    fromMap({ type: "refused", reason });
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(`\\b${reason}$`))).toBeNull();
  }
});

it("tries again after a failed first read, of each of the three reads", async () => {
  vi.useFakeTimers();
  try {
    const failed = new Set<string>();
    const once = (name: string) => { if (!failed.has(name)) { failed.add(name); throw new Error("busy"); } };
    vi.mocked(api).mockImplementation((async (path: string) => { once(path); return path.startsWith("/kynes/") ? { maps: [{ key: "HaggaBasin", bounds: BOUNDS }] } : { rows: ROWS, overlays: {} }; }) as typeof api);
    const world = { maps: { HaggaBasin: HAGGA }, partitions: [] };
    vi.mocked(liveMapApi.markers).mockRejectedValueOnce(new Error("busy")).mockResolvedValue(world as never);
    render(<LiveMapEntry {...props} />);
    vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(((message: Sent) => { sent.push(message); }) as typeof window.postMessage);
    // Off, so that only a retry can bring the markers.
    fireEvent.click(screen.getByText("Auto-Refresh"));
    fromMap({ type: "ready" });
    fromMap({ type: "view", map: "HaggaBasin", partition: 3 });
    // In steps: each read starts once the one before it is on the page.
    for (let i = 0; i < 6; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
    expect(failed.size).toBe(2);
    expect(layersSent().at(-1)!.layers).not.toEqual([]);
    expect(screen.queryByText(/could not be loaded/)).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("finds a marker by its owner and shows it on the map", async () => {
  await open();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "tabr" } });
  fireEvent.click(screen.getByText(/Sietch Tabr/));
  expect(screen.getByLabelText("Selected marker")).toHaveTextContent("Owner: Stilgar");
  // The list lies over the map, so it goes once something was chosen.
  expect(screen.queryByLabelText("Search results")).toBeNull();
  expect(sent.at(-1)).toEqual({ kynes: 1, type: "focus", layer: "bases", id: "4" });
});

it("with a map that cannot pick: layers and search work, focus and pick are not sent again, and the page says what to use", async () => {
  await open({ picks: false });
  expect(screen.getByText(/does not support picking a place/)).toBeInTheDocument();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "chani" } });
  fireEvent.click(screen.getByText(/Chani/));
  expect(screen.getByLabelText("Selected marker")).toBeInTheDocument();
  expect(screen.queryByText("Teleport")).toBeNull();
  expect(sent.some((message) => message.type === "focus" || (message.type === "pick" && message.on === true))).toBe(false);
});

it("says so when the map does not answer", () => {
  vi.useFakeTimers();
  try {
    render(<LiveMapEntry {...props} />);
    act(() => { vi.advanceTimersByTime(15001); });
    expect(screen.getByRole("alert")).toHaveTextContent("is not responding");
  } finally { vi.useRealTimers(); }
});

it("nothing that comes and goes while the map is used stands above it, so the map never moves under the pointer", async () => {
  await open();
  const afterMap = (element: Element) => expect(frame().compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  afterMap(screen.getByLabelText("Selected marker"));
  fireEvent.click(screen.getByText("Teleport This Player"));
  afterMap(screen.getByText(/Choose where you want/));
  fromMap({ type: "pick", on: false });
  afterMap(screen.getByText(/Teleport of Chani cancelled/));
  fromMap({ type: "refused", reason: "outside" });
  afterMap(screen.getByText(/outside the area/));
  fireEvent.click(screen.getByText("Teleport This Player"));
  fromMap({ type: "point", map: "HaggaBasin", partition: 3, x: 501, y: 1 });
  afterMap(await screen.findByText("Teleport Failed"));
});

it("while a place is picked only the question and Cancel are shown, so they cover little of the map", async () => {
  await open();
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  fireEvent.click(screen.getByText("Teleport This Player"));
  expect(screen.getByText(/Choose where you want/)).toBeInTheDocument();
  expect(screen.queryByText("Bring a Player Here")).toBeNull();
  fireEvent.click(screen.getByText("Cancel"));
  expect(screen.getByText("Bring a Player Here")).toBeInTheDocument();
});

it("the result of a move can be closed, and goes when another marker is selected", async () => {
  await open();
  const move = async () => {
    fromMap({ type: "select", layer: "players-offline", id: "7" });
    fireEvent.click(screen.getByText("Teleport This Player"));
    fromMap({ type: "point", map: "HaggaBasin", partition: 3, x: 1, y: 1 });
    await screen.findByText("Respawn Location Saved");
  };
  await move();
  fireEvent.click(screen.getByLabelText("Close the result"));
  expect(screen.queryByText("Respawn Location Saved")).toBeNull();
  await move();
  fromMap({ type: "select", layer: "bases", id: "4" });
  expect(screen.queryByText("Respawn Location Saved")).toBeNull();
});

it("takes a good result off the map by itself, and leaves a failed one until it is closed", async () => {
  await open();
  vi.useFakeTimers();
  try {
    const move = async (x: number) => {
      fromMap({ type: "select", layer: "players-offline", id: "7" });
      fireEvent.click(screen.getByText("Teleport This Player"));
      fromMap({ type: "point", map: "HaggaBasin", partition: 3, x, y: 1 });
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    };
    await move(1);
    expect(screen.getByText("Respawn Location Saved")).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.queryByText("Respawn Location Saved")).toBeNull();
    await move(501);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.getByText("Teleport Failed")).toBeInTheDocument();
  } finally { vi.useRealTimers(); }
});

// Answers of the Console's reads that can be switched off and on again.
function failingReads() {
  const now = { down: "" };
  vi.mocked(api).mockImplementation((async (path: string) => {
    if (now.down && path.startsWith(now.down)) throw new Error("The database is busy.");
    return path.startsWith("/kynes/") ? { maps: [{ key: "HaggaBasin", bounds: BOUNDS }] } : { rows: ROWS, overlays: {} };
  }) as typeof api);
  const wait = async () => { for (let i = 0; i < 12; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(2_500); }); };
  return { now, wait };
}

it("says beside the map that a read failed and why, never in the page's shared banner, and stops saying it when the read works again", async () => {
  await open();
  vi.useFakeTimers();
  try {
    const { now, wait } = failingReads();
    fireEvent.click(screen.getByText("Auto-Refresh"));
    fireEvent.click(screen.getByText("Auto-Refresh"));
    now.down = "/api/"; await wait();
    expect(screen.getByText(/could not be loaded, so they were removed/).closest("p")).toHaveTextContent("The database is busy.");
    expect(frame().compareDocumentPosition(screen.getByText(/so they were removed/)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    now.down = ""; await wait(); await wait();
    expect(screen.queryByText(/could not be loaded/)).toBeNull();
    // The banner belongs to the whole page: putting an error there moves the map, and clearing it would take away another part's.
    expect(props.onError).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("a failed read ends a pick and says so, and the click after the recovery moves nobody", async () => {
  await open();
  vi.useFakeTimers();
  try {
    const { now, wait } = failingReads();
    // Off and on, so that the next read waits on this test's clock.
    fireEvent.click(screen.getByText("Auto-Refresh"));
    fireEvent.click(screen.getByText("Auto-Refresh"));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    fromMap({ type: "select", layer: "players-offline", id: "7" });
    fireEvent.click(screen.getByText("Teleport This Player"));
    now.down = "/api/"; await wait();
    expect(screen.queryByText(/Choose where you want/)).toBeNull();
    expect(sent.filter((message) => message.type === "pick").at(-1)).toMatchObject({ on: false });
    now.down = ""; await wait(); await wait();
    fromMap({ type: "point", map: "HaggaBasin", partition: 3, x: 1, y: 1 });
    expect(props.confirmAction).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("says why a pick ended when a read fails", async () => {
  await open();
  const { now } = failingReads();
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  fireEvent.click(screen.getByText("Teleport This Player"));
  now.down = "/api/";
  fireEvent.click(screen.getByText("Auto-Refresh"));
  expect(await screen.findByText(/Teleport of Chani cancelled\. The markers could not be loaded\./)).toBeInTheDocument();
});

it("shows the picked place on the map while the dialog asks, and takes it away after the answer", async () => {
  let answer = (_: boolean) => {};
  vi.mocked(props.confirmAction).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  await open();
  const place = () => (layersSent().at(-1)!.layers as { id: string; points: unknown[] }[]).find((layer) => layer.id === "picked-place");
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  fireEvent.click(screen.getByText("Teleport This Player"));
  expect(place()).toBeUndefined();
  fromMap({ type: "point", map: "HaggaBasin", partition: 3, x: 100, y: -200 });
  await waitFor(() => expect(place()?.points).toEqual([{ id: "place", x: 100, y: -200, name: "Chani goes here" }]));
  // The map always draws, rings and names the mark it is asked for, whatever its own search or switches hide; it has the mark by then.
  expect(sent.at(-1)).toEqual({ kynes: 1, type: "focus", layer: "picked-place", id: "place" });
  expect(sent.slice(0, -1).some((message) => message.type === "layers" && JSON.stringify(message).includes("Chani goes here"))).toBe(true);
  // The style sheet moves the dialog aside for this class, so that it does not cover the place.
  expect(document.documentElement).toHaveClass("kynes-map-asking");
  await act(async () => answer(false));
  expect(place()).toBeUndefined();
  expect(sent.at(-1)).toEqual({ kynes: 1, type: "focus", layer: "players-offline", id: "7" });
  expect(document.documentElement).not.toHaveClass("kynes-map-asking");
});

it("reads the markers once after a teleport with Auto-Refresh off, so the next move uses the new position", async () => {
  await open();
  fireEvent.click(screen.getByText("Auto-Refresh"));
  await waitFor(() => expect(layersSent().at(-1)!.paused).toBe(true));
  const reads = () => vi.mocked(api).mock.calls.filter(([path]) => String(path).startsWith("/api/map/overlays")).length;
  const before = reads();
  vi.mocked(api).mockImplementation((async (path: string) => (path.startsWith("/kynes/") ? { maps: [{ key: "HaggaBasin", bounds: BOUNDS }] } : { rows: ROWS.map((row) => (row.id === 7 ? { ...row, x: 300, y: 310 } : row)), overlays: {} })) as typeof api);
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  fireEvent.click(screen.getByText("Teleport This Player"));
  fromMap({ type: "point", map: "HaggaBasin", partition: 3, x: 300, y: 310 });
  await screen.findByText("Respawn Location Saved");
  await waitFor(() => expect(screen.getByLabelText("Selected marker")).toHaveTextContent("X 300, Y 310"));
  expect(reads()).toBe(before + 1);
});

it("a marker the map was not sent is not asked of the map: the page says it is not drawn", async () => {
  const many = Array.from({ length: 10_001 }, (_, i) => ({ id: 1000 + i, type: "storage", name: `Chest ${i}`, map: "HaggaBasin", partition_id: 3, x: 1, y: 1, z: 1 }));
  vi.mocked(api).mockImplementation((async (path: string) => (path.startsWith("/kynes/") ? { maps: [{ key: "HaggaBasin", bounds: BOUNDS }] } : { rows: many, overlays: {} })) as typeof api);
  await open();
  // Said below the map, where it cannot move the map when it comes.
  expect(frame().compareDocumentPosition(screen.getByText(/10,000 markers at most/)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Chest 10000" } });
  fireEvent.click(screen.getByText(/Chest 10000/));
  expect(screen.getByText("This marker is not drawn on the map. The map shows 10,000 markers at most.")).toBeInTheDocument();
  expect(sent.some((message) => message.type === "focus")).toBe(false);
});

it("shows whether auto refresh is on", async () => {
  await open();
  expect(screen.getByRole("button", { name: /Auto-Refresh/ })).toHaveTextContent("ON");
  fireEvent.click(screen.getByText("Auto-Refresh"));
  expect(screen.getByRole("button", { name: /Auto-Refresh/ })).toHaveTextContent("OFF");
});

it("comes back from the current map to the map and copy it was on", async () => {
  await open();
  expect(frame().getAttribute("src")).toBe("/kynes/");
  fireEvent.click(screen.getByText("Open the Console Map"));
  fireEvent.click(screen.getByText("Back to the Kynes Map"));
  expect(frame().getAttribute("src")).toBe("/kynes/#map=HaggaBasin-3");
});

it("the selection stands beside the map, never over it, in a place that is there from the start", async () => {
  await open();
  const map = frame().parentElement!;
  const bar = screen.getByText(/Select a marker/).closest(".kynes-map-selection")!;
  expect(map).not.toContainElement(bar as HTMLElement);
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  expect(screen.getByLabelText("Selected marker").closest(".kynes-map-selection")).toBe(bar);
  fireEvent.click(screen.getByText("Teleport This Player"));
  expect(screen.getByText(/Choose where you want/).closest(".kynes-map-selection")).toBe(bar);
  fireEvent.click(screen.getByText("Cancel"));
  fireEvent.click(screen.getByLabelText("Clear selection"));
  expect(screen.getByText(/Select a marker/).closest(".kynes-map-selection")).toBe(bar);
});

it("names the kind of a marker as a word of its own", async () => {
  await open();
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  expect(screen.getByLabelText("Selected marker")).toHaveTextContent("Player · Offline");
  fromMap({ type: "select", layer: "bases", id: "4" });
  expect(screen.getByLabelText("Selected marker")).toHaveTextContent("Base · ");
});

it("asking to bring a player belongs to one marker: another selection, or Cancel, puts the list away", async () => {
  await open();
  fromMap({ type: "select", layer: "bases", id: "4" });
  fireEvent.click(screen.getByText("Bring a Player Here"));
  expect(screen.queryByText("Open in Bases")).toBeNull();
  fireEvent.click(screen.getByText("Cancel"));
  expect(screen.getByText("Open in Bases")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Bring a Player Here"));
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  expect(screen.queryByLabelText("Player to teleport here")).toBeNull();
});

it("fills what the rest of the page leaves of the window, and follows it", async () => {
  const resized: (() => void)[] = [];
  vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { resized.push(callback); } observe() {} disconnect() {} });
  let top = 90;
  const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const [y, height] = this.tagName === "FOOTER" ? [top + 600, 50] : [top, 576];
    return { top: y, bottom: y + height, height, left: 0, right: 0, width: 0, x: 0, y, toJSON: () => ({}) } as DOMRect;
  });
  try {
    render(<main style={{ paddingBottom: "20px" }}><LiveMapEntry {...props} /><footer /></main>);
    const around = () => (document.querySelector(".kynes-map-panel") as HTMLElement).style.getPropertyValue("--kynes-map-around");
    // 90 above, 74 from the panel's lower edge to the footer's, 20 under it.
    expect(around()).toBe("184px");
    top = 150;
    act(() => resized.forEach((callback) => callback()));
    expect(around()).toBe("244px");
    // Something of the page pushed the map down: a place picked now would be another one than the admin aimed at.
    fromMap({ type: "ready" });
    fromMap({ type: "view", map: "HaggaBasin", partition: 3 });
    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/map/overlays?map=HaggaBasin"));
    await act(async () => { await Promise.resolve(); });
    fromMap({ type: "select", layer: "players-offline", id: "7" });
    fireEvent.click(screen.getByText("Teleport This Player"));
    // A fraction of a pixel is no move.
    top = 151;
    act(() => resized.forEach((callback) => callback()));
    expect(around()).toBe("244px");
    expect(screen.getByText(/Choose where you want/)).toBeInTheDocument();
    top = 90;
    act(() => resized.forEach((callback) => callback()));
    expect(screen.getByText(/Teleport of Chani cancelled\. The map moved on the page\. Press Teleport This Player to try again\./)).toBeInTheDocument();
  } finally { rect.mockRestore(); vi.unstubAllGlobals(); }
});

// Two online players whose places in the database the test changes, and a teleport that works at once.
async function movingPlayers() {
  const at: Record<number, { x: number; y: number }> = { 8: { x: 11, y: 21 }, 9: { x: 60, y: 70 } };
  const rows = [...ROWS, { ...ROWS[1], id: 9, name: "Gurney", action_player_id: "act-9" }];
  vi.mocked(api).mockImplementation((async (path: string) => (path.startsWith("/kynes/") ? { maps: [{ key: "HaggaBasin", bounds: BOUNDS }] } : { rows: rows.map((row) => ({ ...row, ...at[Number(row.id)] })), overlays: {} })) as typeof api);
  vi.mocked(liveMapApi.teleportPlayer).mockImplementation((async ({ online }: { online: boolean }) => (online ? { ok: true, task: { id: "t", status: "succeeded" } } : { ok: true, message: "Saved." })) as never);
  await open();
  fireEvent.click(screen.getByText("Auto-Refresh"));
  await waitFor(() => expect(layersSent().at(-1)!.paused).toBe(true));
  const reads = () => vi.mocked(api).mock.calls.filter(([path]) => String(path).startsWith("/api/map/overlays")).length;
  const pass = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
  const move = async (id: string, x: number, y: number, layer = "players-online") => {
    fromMap({ type: "select", layer, id });
    fireEvent.click(screen.getByText("Teleport This Player"));
    fromMap({ type: "point", map: "HaggaBasin", partition: 3, x, y });
    await pass(100);
  };
  const shown = (id: string) => { const point = (layersSent().at(-1)!.layers as { points: { id: string; x: number; y: number }[] }[]).flatMap((layer) => layer.points).find((one) => one.id === id)!; return [point.x, point.y]; };
  return { at, reads, pass, move, shown };
}

it("holds the new place of an online player for 20 seconds at most, and reads on until then with Auto-Refresh off", async () => {
  const { reads, pass, move, shown } = await movingPlayers();
  vi.useFakeTimers();
  try {
    await move("8", 300, 310);
    expect(screen.getByText("Teleport Sent")).toBeInTheDocument();
    // The database still has the old place.
    expect(shown("8")).toEqual([300, 310]);
    expect(screen.getByLabelText("Selected marker")).toHaveTextContent("X 300, Y 310");
    await pass(19_000);
    expect(shown("8")).toEqual([300, 310]);
    await pass(1_500);
    expect(shown("8")).toEqual([11, 21]);
    const after = reads();
    await pass(60_000);
    expect(reads()).toBe(after);
  } finally { vi.useRealTimers(); }
});

it("ends the hold as soon as the database has another place, wherever that is, and brings a player there", async () => {
  const { at, pass, move, shown } = await movingPlayers();
  vi.useFakeTimers();
  try {
    await move("8", 300, 310);
    at[8] = { x: 222, y: 233 };
    await pass(5_000);
    expect(shown("8")).toEqual([222, 233]);
    fireEvent.click(screen.getByText("Bring a Player Here"));
    fireEvent.change(screen.getByLabelText("Player to teleport here"), { target: { value: "player:9" } });
    fireEvent.click(screen.getByText("Teleport Here"));
    await pass(100);
    expect(liveMapApi.teleportPlayer).toHaveBeenLastCalledWith(expect.objectContaining({ playerId: "act-9", x: 222, y: 233 }));
    // Saved once more before the move was: with Auto-Refresh off the page still reads the place that comes after it.
    at[8] = { x: 333, y: 344 };
    await pass(5_000);
    expect(shown("8")).toEqual([333, 344]);
  } finally { vi.useRealTimers(); }
});

it("holds each player for their own time, and an offline player not at all", async () => {
  const { pass, move, shown } = await movingPlayers();
  vi.useFakeTimers();
  try {
    await move("7", 200, 210, "players-offline");
    expect(screen.getByText("Respawn Location Saved")).toBeInTheDocument();
    expect(shown("7")).toEqual([10, 20]);
    await move("8", 300, 310);
    await pass(12_000);
    await move("9", 400, 410);
    await pass(9_000);
    expect(shown("8")).toEqual([11, 21]);
    expect(shown("9")).toEqual([400, 410]);
    await pass(12_000);
    expect(shown("9")).toEqual([60, 70]);
  } finally { vi.useRealTimers(); }
});

it("knows a player who walked on since the last read: the hold starts from where they are when they are sent", async () => {
  const { at, pass, move, shown } = await movingPlayers();
  vi.useFakeTimers();
  try {
    // Auto-Refresh is off, so the page still has the place of its last read.
    at[8] = { x: 77, y: 88 };
    await move("8", 300, 310);
    expect(shown("8")).toEqual([300, 310]);
    fireEvent.click(screen.getByText("Bring a Player Here"));
    fireEvent.change(screen.getByLabelText("Player to teleport here"), { target: { value: "player:9" } });
    fireEvent.click(screen.getByText("Teleport Here"));
    await pass(100);
    expect(liveMapApi.teleportPlayer).toHaveBeenLastCalledWith(expect.objectContaining({ playerId: "act-9", x: 300, y: 310 }));
  } finally { vi.useRealTimers(); }
});

it.each([["fails", () => Promise.reject(new Error("busy"))], ["never comes back", () => new Promise(() => {})]])("a read before the move that %s neither stops the move nor repeats it, and takes nothing off the map", async (_, answer) => {
  const { pass, move, shown } = await movingPlayers();
  const working = vi.mocked(api).getMockImplementation()!;
  vi.useFakeTimers();
  try {
    vi.mocked(api).mockImplementationOnce(answer as never);
    await move("8", 300, 310);
    await pass(3_000);
    expect(liveMapApi.teleportPlayer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ playerId: "act-8", x: 300, y: 310 }));
    expect(vi.mocked(api).getMockImplementation()).toBe(working);
    expect(shown("8")).toEqual([300, 310]);
    expect(layersSent().some((message) => (message.layers as unknown[]).length === 0)).toBe(false);
  } finally { vi.useRealTimers(); }
});

it("stops the reads after a move when the page is left, and 20 seconds after it on another map", async () => {
  const { reads, pass, move } = await movingPlayers();
  vi.useFakeTimers();
  try {
    await move("8", 300, 310);
    await pass(5_000);
    fromMap({ type: "view", map: "HaggaBasin", partition: 4 });
    await pass(20_000);
    const after = reads();
    await pass(60_000);
    expect(reads()).toBe(after);
    fromMap({ type: "view", map: "HaggaBasin", partition: 3 });
    await pass(100);
    await move("9", 400, 410);
    cleanup();
    const left = reads();
    await pass(60_000);
    expect(reads()).toBe(left);
  } finally { vi.useRealTimers(); }
});

it("rings the second picked place too, when another player was selected while the first move ran", async () => {
  let finish = (_: unknown) => {};
  vi.mocked(liveMapApi.teleportPlayer).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve as typeof finish; }));
  await open();
  const rung = () => sent.filter((message) => message.type === "focus" && message.layer === "picked-place").length;
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  fireEvent.click(screen.getByText("Teleport This Player"));
  fromMap({ type: "point", map: "HaggaBasin", partition: 3, x: 100, y: 100 });
  await waitFor(() => expect(liveMapApi.teleportPlayer).toHaveBeenCalledTimes(1));
  expect(rung()).toBe(1);
  fromMap({ type: "select", layer: "players-online", id: "8" });
  await act(async () => finish({ ok: true, message: "Saved." }));
  fireEvent.click(screen.getByText("Teleport This Player"));
  fromMap({ type: "point", map: "HaggaBasin", partition: 3, x: 200, y: 200 });
  await waitFor(() => expect(rung()).toBe(2));
});

it("keeps the keyboard where the admin is: Cancel, the player list, and back to the button", async () => {
  await open();
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  const press = (name: string) => { const button = screen.getByRole("button", { name }); button.focus(); fireEvent.click(button); };
  press("Teleport This Player");
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  press("Cancel");
  expect(screen.getByRole("button", { name: "Teleport This Player" })).toHaveFocus();
  press("Bring a Player Here");
  expect(screen.getByLabelText("Player to teleport here")).toHaveFocus();
  press("Cancel");
  expect(screen.getByRole("button", { name: "Bring a Player Here" })).toHaveFocus();
  // A focus that is somewhere else by then is left alone.
  press("Teleport This Player");
  screen.getByRole("searchbox").focus();
  fromMap({ type: "pick", on: false });
  expect(screen.getByRole("searchbox")).toHaveFocus();
  press("Clear selection");
  expect(document.activeElement).toBe(document.querySelector(".kynes-map-selection"));
});

it("tells a screen reader from one place that is always there", async () => {
  await open();
  const place = told();
  expect(place).toHaveAttribute("role", "status");
  expect(place).toBeEmptyDOMElement();
  fromMap({ type: "select", layer: "players-offline", id: "7" });
  fireEvent.click(screen.getByText("Teleport This Player"));
  expect(place).toHaveTextContent("Chani Choose where you want to move this player.");
  fromMap({ type: "pick", on: false });
  expect(place).toHaveTextContent("Teleport of Chani cancelled.");
  fireEvent.click(screen.getByText("Teleport This Player"));
  fromMap({ type: "point", map: "HaggaBasin", partition: 3, x: 1, y: 1 });
  await screen.findByText("Respawn Location Saved");
  expect(place).toHaveTextContent("Respawn Location Saved Saved.");
  expect(told()).toBe(place);
  expect(document.querySelectorAll('.kynes-map-panel [role="status"], .kynes-map-panel [aria-live]')).toHaveLength(1);
});

it("the messages on the map can be scrolled with the keyboard", async () => {
  await open();
  fromMap({ type: "refused", reason: "id" });
  expect(screen.getByText("The map could not find this marker. Wait for the next update, then select it again.").closest(".kynes-map-messages")).toHaveAttribute("tabindex", "0");
  expect(screen.getByRole("group", { name: "Map messages" })).toBeInTheDocument();
});
