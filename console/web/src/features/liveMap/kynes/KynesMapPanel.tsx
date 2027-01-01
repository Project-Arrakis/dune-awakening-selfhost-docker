import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { api } from "../../../api/client";
import { liveMapApi, type LiveMapConfig, type LiveMapMarker, type LiveMapPartition } from "../../../api/liveMap";
import type { Task } from "../../../api/setup";
import { firstDefined } from "../../../lib/display";
import { friendlyInlineError } from "../../players/playerAdminUtils";
import { liveMapTeleportAllowed } from "../liveMapGeometry";
import { KYNES_URL, PICKED_MARK, buildLayers, isOnline, layerOf, markerKind, markerName, markerNote, matchesSearch, nearestBase, readKynesMessage, refusalText, rowsOfCopy, type Bounds, type KynesView, type PickedPlace } from "./kynesProtocol";
import { useSpaceAround } from "./useSpaceAround";
import "./kynesMap.css";

type ConfirmAction = (message: string, options?: { title?: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean; confirmAfterMs?: number; details?: { label: string; value: string; tone?: "danger" | "success" | "accent" }[] }) => Promise<boolean>;
export type KynesMapPanelProps = {
  onError: (error: string) => void;
  confirmAction: ConfirmAction;
  waitForTask: (task: Task) => Promise<Task>;
  taskTechnicalDetails: (task: Task) => string;
  onOpenBase: (baseId: string) => void;
  onOpenVehicle: (vehicleId: string) => void;
};
type World = { maps: Record<string, LiveMapConfig>; partitions: LiveMapPartition[] };
type Result = { status: "running" | "succeeded" | "failed"; title: string; message?: string };
type ArmedPick = { key: string; name: string };
// Where an online player was moved to, and where the database had them before: their place is saved some seconds later.
type Held = { x: number; y: number; z: number; partition: number; until: number; from: { x: number; y: number } };
type Read = { map: string; partition: number; rows: LiveMapMarker[]; readAt: number };

const POLL_MS = 5000;
// The map says it is ready within a second or two. Past this it is down, or a version without host layers.
const READY_MS = 15000;
// The height the current map uses for a picked place: the game drops the player to the ground.
const PICK_HEIGHT = 5000;
const MAX_RESULTS = 50;
// How long a refusal of the map, the reason a move was cancelled, or a good result stays on the page: longer than a read, so one that repeats stays.
const REFUSED_MS = 15000;
// As long as the Console's own map holds a new place.
const HOLD_MS = 20000;
// A double click on the map: its second click comes when the dialog is already there.
const DOUBLE_CLICK_MS = 600;
// A move waits this long at most for the read before it.
const READ_BEFORE_MOVE_MS = 2000;
const retryMs = (failures: number) => Math.min(60_000, 2000 * 2 ** Math.min(failures, 6));

const readMarkers = (actorMap: string) => api<{ rows: LiveMapMarker[]; overlays?: Record<string, string> }>(`/api/map/overlays?map=${encodeURIComponent(actorMap)}`);

const soon = <T,>(answer: Promise<T>, ms: number) => Promise.race([answer, new Promise<never>((_, reject) => { window.setTimeout(reject, ms); })]);

const keyOf = (row: LiveMapMarker) => `${row.type}:${row.id}`;
const playerIdOf = (row: LiveMapMarker) => String(firstDefined(row.action_player_id, row.fls_id, row.funcom_id, row.account_id, row.id) || "");

// The rows with the players who were just moved where they went. A hold ends with its time, or when the database has any other
// place than before the move: the new one, or wherever the player went since.
function withHeld({ rows, readAt }: Read, held: Record<string, Held>) {
  return rows.map((row) => {
    const hold = row.type === "player" ? held[playerIdOf(row)] : undefined;
    if (!hold || readAt >= hold.until || Number(row.partition_id) !== hold.partition) return row;
    return Number(row.x) === hold.from.x && Number(row.y) === hold.from.y ? { ...row, x: hold.x, y: hold.y, z: hold.z } : row;
  });
}

// Runs a read until it works once, waiting longer after each failure. Only the first failure is reported. Returns the stop.
function readUntilDone<T>(read: () => Promise<T>, done: (answer: T) => void, failed: (error: unknown) => void) {
  let live = true;
  let timer = 0;
  const attempt = async (failures: number) => {
    try {
      const answer = await read();
      if (live) done(answer);
    } catch (error) {
      if (!live) return;
      if (failures === 0) failed(error);
      timer = window.setTimeout(() => void attempt(failures + 1), retryMs(failures));
    }
  };
  void attempt(0);
  return () => { live = false; window.clearTimeout(timer); };
}

export function KynesMapPanel({ confirmAction, waitForTask, taskTechnicalDetails, onOpenBase, onOpenVehicle, address, onShowCurrentMap }: KynesMapPanelProps & { address: string; onShowCurrentMap: (view: KynesView | null) => void }) {
  const panelRef = useRef<HTMLElement | null>(null);
  const around = useSpaceAround(panelRef);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  // The frame is drawn once this page listens, so the map's first message is never missed.
  const [listening, setListening] = useState(false);
  // How often the map has said it is ready: a frame that loads again has lost its layers and gets them again.
  const [readyCount, setReadyCount] = useState(0);
  const ready = readyCount > 0;
  const [late, setLate] = useState(false);
  // Whether the map answers pick and focus. An older map refuses the type, and then the current map is the way to teleport.
  const [canPick, setCanPick] = useState(false);
  const [view, setView] = useState<KynesView | null>(null);
  const [world, setWorld] = useState<World | null>(null);
  const [bounds, setBounds] = useState<Record<string, Bounds>>({});
  const [boundsAsked, setBoundsAsked] = useState(0);
  const [read, setRead] = useState<Read | null>(null);
  const [reasons, setReasons] = useState<string[]>([]);
  const [autoRefresh, setAutoRefresh] = useState(true);
  // The reads that fail now, and why. Said beside the map, never in the page's banner: that one is shared, and it would push the map
  // away under the pointer.
  const [failed, setFailed] = useState<Partial<Record<"maps" | "bounds" | "markers", string>>>({});
  const [readAsked, setReadAsked] = useState(0);
  const [search, setSearch] = useState("");
  const [selectedKey, setSelectedKey] = useState("");
  // The player a place is being picked for, from the press of Teleport on: a later selection never changes who is moved. The ref
  // is what a message is checked against, so two points in one go cannot both count.
  const [picking, setPicking] = useState<ArmedPick | null>(null);
  const pickRef = useRef<ArmedPick | null>(null);
  const [notice, setNotice] = useState("");
  const [refused, setRefused] = useState<{ reason: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // The place the dialog asks about.
  const [place, setPlace] = useState<(PickedPlace & { of: KynesView }) | null>(null);
  // The mark the map is asked to move to and ring, once it has it. It then draws and names it whatever its own search and switches hide.
  const [shown, setShown] = useState<{ layer: string; id: string } | null>(null);
  const [held, setHeld] = useState<Record<string, Held>>({});
  const barRef = useRef<HTMLDivElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const passengerRef = useRef<HTMLSelectElement | null>(null);
  const teleportRef = useRef<HTMLButtonElement | null>(null);
  const bringRef = useRef<HTMLButtonElement | null>(null);
  // The button that opened what is asked in the bar: the keyboard goes back to it.
  const openedBy = useRef<typeof teleportRef | null>(null);
  // Whether the admin asked to bring a player to the marker selected, and whom.
  const [bringing, setBringing] = useState(false);
  const [destinationPlayer, setDestinationPlayer] = useState("");
  const [result, setResult] = useState<Result | null>(null);

  const send = useCallback((message: Record<string, unknown>) => {
    frameRef.current?.contentWindow?.postMessage({ kynes: 1, ...message }, window.location.origin);
  }, []);
  const clearLayers = useCallback(() => send({ type: "layers", map: "", partition: null, readAt: Date.now(), paused: false, layers: [] }), [send]);

  const config = view ? world?.maps[view.map] : undefined;
  const mapBounds = view ? bounds[view.map] : undefined;
  const partition = view?.partition ?? null;
  const rows = useMemo(
    () => (read && config && mapBounds && partition && read.map === config.actorMap && read.partition === partition ? rowsOfCopy(withHeld(read, held), config.actorMap, partition, mapBounds) : []),
    [read, held, config, mapBounds, partition]
  );
  const { layers, left } = useMemo(() => buildLayers(rows, place && place.of === view ? place : null), [rows, place, view]);
  const selected = rows.find((row) => keyOf(row) === selectedKey) || null;
  const partitionRow = config && world?.partitions.find((row) => row.map === config.actorMap && Number(row.partition_id) === partition);
  const copyName = config ? `${config.label}, ${partitionRow?.name || `partition ${partition}`}` : "";
  const onlinePlayers = rows.filter((row) => row.type === "player" && isOnline(row));
  const drawn = (row: LiveMapMarker) => layers.some((layer) => layer.id === layerOf(row) && layer.points.some((point) => point.id === String(row.id)));
  // What a teleport reads when it ends: the page as it is then, not as it was when the admin started it.
  const now = useRef({ rows, selectedKey, drawn, view, read, held });
  now.current = { rows, selectedKey, drawn, view, read, held };

  function startPick(row: LiveMapMarker) {
    openedBy.current = teleportRef;
    pickRef.current = { key: keyOf(row), name: markerName(row) };
    setPicking(pickRef.current);
    setNotice("");
    setResult(null);
  }
  // Without a reason (even an empty one) nothing is said: the admin ended it here.
  const endPick = useCallback((why?: string) => {
    if (!pickRef.current) return;
    if (why !== undefined) setNotice(`Teleport of ${pickRef.current.name} cancelled. ${why}`.trim());
    pickRef.current = null;
    setPicking(null);
  }, []);
  function choose(key: string) {
    if (key !== pickRef.current?.key) endPick("You selected another marker.");
    if (key !== selectedKey) {
      setBringing(false);
      setDestinationPlayer("");
      setResult((now) => (now?.status === "running" ? now : null));
    }
    setSelectedKey(key);
  }

  // The handler is replaced on every render and read through a ref: the listener itself is added once, before the frame.
  const onMessage = useRef<(data: unknown) => void>(() => {});
  onMessage.current = (data) => {
    const message = readKynesMessage(data);
    if (!message) return;
    if (message.type === "ready") {
      setReadyCount((count) => count + 1);
      setLate(false);
      setCanPick(true);
      endPick("The map was reloaded.");
    } else if (message.type === "view") {
      if (message.map !== view?.map || message.partition !== partition) endPick("");
      setView((now) => (now && now.map === message.map && now.partition === message.partition ? now : { map: message.map, partition: message.partition }));
    } else if (message.type === "refused") {
      if (message.reason === "type") { setCanPick(false); endPick("This map does not support picking a place."); return; }
      if (pickRef.current && message.reason === "map") { endPick("You cannot pick a place on this map."); return; }
      if (pickRef.current && message.reason === "partition") { endPick("The map could not tell which sietch it shows."); return; }
      setRefused({ reason: message.reason });
      if (message.reason === "outside") setBoundsAsked(Math.floor(Date.now() / 30_000)); // at most one new question in 30 seconds
    } else if (message.type === "select") {
      const row = rows.find((candidate) => layerOf(candidate) === message.layer && String(candidate.id) === message.id);
      if (row) choose(keyOf(row));
    } else if (message.type === "pick") {
      endPick("");
    } else if (pickRef.current && !busy && message.map === view?.map && message.partition === partition) {
      // A point nobody asked for, or one of another copy, moves nobody.
      const { key } = pickRef.current;
      const player = rows.find((row) => keyOf(row) === key);
      endPick(player ? undefined : "The player is no longer on this map.");
      if (player) void teleport(player, { x: message.x, y: message.y, z: PICK_HEIGHT }, "");
    }
  };

  useEffect(() => {
    const listen = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || !frameRef.current || event.source !== frameRef.current.contentWindow) return;
      onMessage.current(event.data);
    };
    window.addEventListener("message", listen);
    setListening(true);
    return () => window.removeEventListener("message", listen);
  }, []);

  useEffect(() => {
    if (ready) return undefined;
    const timer = window.setTimeout(() => setLate(true), READY_MS);
    return () => window.clearTimeout(timer);
  }, [ready]);

  const report = useCallback((read: "maps" | "bounds" | "markers", error: unknown) => setFailed((now) => ({ ...now, [read]: friendlyInlineError(error) })), []);
  const recovered = useCallback((read: "maps" | "bounds" | "markers") => setFailed((now) => {
    if (now[read] === undefined) return now;
    const { [read]: _, ...others } = now;
    return others;
  }), []);

  // A banner that came or went moved the map: a place picked now is not the one the admin aimed at.
  useEffect(() => { endPick("The map moved on the page. Press Teleport This Player to try again."); }, [around, endPick]);

  // The Console's own maps: the teleport bounds and the partitions' names.
  useEffect(() => readUntilDone(
    () => liveMapApi.markers("", "", false),
    (answer) => { setWorld({ maps: answer.maps || {}, partitions: answer.partitions || [] }); recovered("maps"); },
    (error) => report("maps", error)
  ), [report, recovered]);

  // The bounds the map draws, from the map: they follow its picture, not the Console's.
  useEffect(() => {
    if (!ready) return undefined;
    return readUntilDone(
      () => api<{ maps?: { key: string; bounds?: Bounds }[] }>(`${KYNES_URL}api/map/config`),
      (answer) => {
        setBounds(Object.fromEntries((answer.maps || []).flatMap((map) => (map.bounds ? [[map.key, map.bounds]] : []))));
        recovered("bounds");
      },
      (error) => report("bounds", error)
    );
  }, [ready, readyCount, boundsAsked, view?.map, report, recovered]);

  // Another copy: what was picked or selected belongs to the old one.
  useEffect(() => { setSelectedKey(""); setBringing(false); setDestinationPlayer(""); recovered("markers"); setRefused(null); }, [view, recovered]);

  useEffect(() => {
    if (!refused) return undefined;
    const timer = window.setTimeout(() => setRefused(null), REFUSED_MS);
    return () => window.clearTimeout(timer);
  }, [refused]);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(""), REFUSED_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);
  // A failed result stays until it is closed, as elsewhere in the Console.
  useEffect(() => {
    if (result?.status !== "succeeded") return undefined;
    const timer = window.setTimeout(() => setResult(null), REFUSED_MS);
    return () => window.clearTimeout(timer);
  }, [result]);

  // The map hears Escape only while the keyboard is in its frame.
  useEffect(() => {
    if (!picking) return undefined;
    const cancel = (event: KeyboardEvent) => { if (event.key === "Escape") endPick(""); };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [picking, endPick]);

  // Reads the copy shown, and again every few seconds. With auto refresh off, one read per copy that works and one after a teleport;
  // for an online player it reads on until the game must have saved where they are. A failed read (a 401 or 403 too) takes everything off the map at once, and is tried again later and later.
  const actorMap = config?.actorMap || "";
  useEffect(() => {
    if (!ready || !actorMap || !partition) return undefined;
    let live = true;
    let timer = 0;
    let failures = 0;
    const load = async () => {
      let again = autoRefresh ? POLL_MS : 0;
      try {
        const answer = await readMarkers(actorMap);
        if (!live) return;
        setRead({ map: actorMap, partition, rows: answer.rows || [], readAt: Date.now() });
        setReasons(Object.values(answer.overlays || {}).filter(Boolean));
        recovered("markers");
        failures = 0;
        const ends = Object.values(now.current.held).map((hold) => hold.until - Date.now()).filter((left) => left > 0);
        if (ends.length) again = Math.min(POLL_MS, ...ends);
      } catch (error) {
        if (!live) return;
        clearLayers();
        setRead(null);
        report("markers", error);
        endPick("The markers could not be loaded.");
        again = Math.max(again, retryMs(failures));
        failures += 1;
      }
      if (live && again) timer = window.setTimeout(load, again);
    };
    void load();
    return () => { live = false; window.clearTimeout(timer); };
  }, [ready, actorMap, partition, autoRefresh, readAsked, clearLayers, report, recovered, endPick]);

  useEffect(() => {
    if (!ready || !view || !partition || !read || !mapBounds || read.map !== actorMap || read.partition !== partition) return;
    send({ type: "layers", map: view.map, partition, readAt: read.readAt, paused: !autoRefresh, layers });
  }, [ready, readyCount, view, partition, read, mapBounds, actorMap, layers, autoRefresh, send]);

  // Sent once when the map gets ready too, with nothing to end: a map that cannot pick answers it with "refused type".
  useEffect(() => { if (ready) send({ type: "pick", on: picking !== null }); }, [picking, ready, readyCount, send]);

  // After the layers above, so the map has the mark.
  useEffect(() => { if (shown) send({ type: "focus", ...shown }); }, [shown, send]);

  // The dialog stands over the map's side panel, in line with the map (kynesMap.css).
  const asking = place !== null;
  // A class of the whole page, because the dialog is not inside this panel.
  useLayoutEffect(() => {
    if (!asking) return undefined;
    const page = document.documentElement;
    const measure = () => page.style.setProperty("--kynes-map-left", `${Math.round(frameRef.current?.getBoundingClientRect().left ?? 0)}px`);
    measure();
    page.classList.add("kynes-map-asking");
    window.addEventListener("resize", measure);
    return () => { page.classList.remove("kynes-map-asking"); window.removeEventListener("resize", measure); page.style.removeProperty("--kynes-map-left"); };
  }, [asking]);

  // A button that goes away takes the keyboard's place with it. It is given back only then: a focus that is
  // somewhere else stays there.
  useEffect(() => {
    if (document.activeElement && document.activeElement !== document.body) return;
    if (picking) cancelRef.current?.focus({ preventScroll: true });
    else if (bringing) passengerRef.current?.focus({ preventScroll: true });
    else if (!busy && openedBy.current) {
      (openedBy.current.current ?? barRef.current)?.focus({ preventScroll: true });
      openedBy.current = null;
    }
  }, [picking, bringing, busy]);

  async function teleport(player: LiveMapMarker, place: { x: number; y: number; z: number }, destination: string) {
    const playerId = playerIdOf(player);
    const online = isOnline(player);
    const playerName = markerName(player);
    const position = { x: Math.round(place.x), y: Math.round(place.y), z: Math.round(place.z) };
    if (!config || !partition || !view || !playerId) {
      setResult({ status: "failed", title: "Teleport Failed", message: playerId ? "Some details of the map are still loading. Try again in a moment." : "This player has no usable ID, so they cannot be teleported." });
      return;
    }
    const near = destination ? "" : nearestBase(rows, position);
    const done = (title: string, message: string, before?: LiveMapMarker) => {
      if (before) setHeld((others) => ({ ...others, [playerId]: { ...position, partition, until: Date.now() + HOLD_MS, from: { x: Number(before.x), y: Number(before.y) } } }));
      setResult({ status: "succeeded", title, message });
      setReadAsked((count) => count + 1);
    };
    if (!liveMapTeleportAllowed(position, config)) {
      setResult({ status: "failed", title: "Teleport Failed", message: "Players cannot be teleported there. Pick a place closer to the middle of the map." });
      return;
    }
    setBusy(true);
    if (!destination) {
      setPlace({ x: position.x, y: position.y, name: `${playerName} goes here`, of: view });
      setShown({ ...PICKED_MARK });
    }
    try {
      const confirmed = await confirmAction(destination ? `Teleport ${playerName} to ${destination}?` : "Move this player to the selected map location?", {
        title: `Teleport ${playerName}?`,
        confirmLabel: "Teleport",
        ...(destination ? {} : { confirmAfterMs: DOUBLE_CLICK_MS }),
        details: [
          { label: "Player", value: playerName, tone: online ? "success" : "danger" },
          { label: "Status", value: online ? "Online" : "Offline", tone: online ? "success" : "danger" },
          { label: "Map", value: copyName },
          { label: "Location", value: `X ${position.x}, Y ${position.y}, Z ${position.z}`, tone: "accent" },
          ...(near ? [{ label: "Nearest base", value: near }] : [])
        ]
      });
      setPlace(null);
      if (!confirmed) return;
      setBringing(false);
      setDestinationPlayer("");
      setResult({ status: "running", title: "Teleporting Player" });
      // Where the database has an online player now: they may have walked on since the page last read. Without an answer the last
      // read must do; the move itself is sent once, whatever becomes of this.
      const fresh = online ? await soon(readMarkers(config.actorMap), READ_BEFORE_MOVE_MS).catch(() => now.current.read) : null;
      const before = fresh?.rows?.find((row) => keyOf(row) === keyOf(player));
      const response = await liveMapApi.teleportPlayer({ playerId, ...position, partitionId: partition, yaw: 0, online });
      if (response.task) {
        const final = await waitForTask(response.task);
        if (final.status !== "succeeded") throw new Error(taskTechnicalDetails(final) || final.errorMessage || final.progressMessage || "Teleport failed.");
        done("Teleport Sent", `${playerName} was teleported to the selected location.`, before);
      } else if (response.supported === false) {
        setResult({ status: "failed", title: "Offline Teleport Not Available", message: response.reason || "Offline teleport is not supported by this database." });
      } else {
        done("Respawn Location Saved", response.message || `${playerName}'s respawn location was saved.`);
      }
    } catch (error) {
      setResult({ status: "failed", title: "Teleport Failed", message: friendlyInlineError(error) });
    } finally {
      setPlace(null);
      setBusy(false);
      // Back to the player, who is where they were or where they went, unless the admin has gone on to something else.
      const row = now.current.rows.find((candidate) => keyOf(candidate) === keyOf(player));
      if (!destination && row && now.current.view === view && now.current.selectedKey === keyOf(player) && now.current.drawn(row)) setShown({ layer: String(layerOf(row)), id: String(row.id) });
    }
  }

  function select(row: LiveMapMarker) {
    const wasPicking = pickRef.current !== null;
    choose(keyOf(row));
    if (!canPick) return;
    // Only so many markers go to the map, and it refuses to show one it was not sent.
    if (drawn(row)) setShown({ layer: String(layerOf(row)), id: String(row.id) });
    else setNotice((said) => [wasPicking && said, "This marker is not drawn on the map. The map shows 10,000 markers at most."].filter(Boolean).join(" "));
  }

  const found = search.trim() ? rows.filter((row) => matchesSearch(row, search)) : [];
  const running = partitionRow?.ready !== false;
  const passengers = onlinePlayers.filter((row) => keyOf(row) !== selectedKey);
  const passenger = passengers.find((row) => keyOf(row) === destinationPlayer) || null;
  // Nobody is chosen for the admin: a chosen player who leaves is not replaced by the next one.
  const passengerGone = destinationPlayer !== "" && !passenger;
  useEffect(() => { if (passengerGone) setDestinationPlayer(""); }, [passengerGone]);
  const selectedHeight = typeof selected?.z === "number" ? selected.z : PICK_HEIGHT;

  return <section ref={panelRef} className={`panel kynes-map-panel${result ? " with-result" : ""}`} style={around === null ? undefined : { "--kynes-map-around": `${around}px` } as CSSProperties}>
    <div className="kynes-map-toolbar">
      <h2>Live Map</h2>
      <button type="button" className={`switch-toggle live-map-auto-toggle ${autoRefresh ? "enabled" : "disabled"}`} aria-pressed={autoRefresh} onClick={() => setAutoRefresh((on) => !on)}><span className="switch-label">Auto-Refresh</span><strong className="switch-state">{autoRefresh ? "ON" : "OFF"}</strong></button>
      <button type="button" onClick={() => onShowCurrentMap(view)}>Open the Console Map</button>
      <div className="kynes-map-search">
        <input type="search" aria-label="Search players, vehicles, bases and storage" placeholder="Search players, vehicles, bases, storage" value={search} onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") setSearch(""); }} />
        {search.trim() !== "" && <div className="kynes-map-results">{found.length === 0
          ? <p className="muted">Nothing on this map matches your search.</p>
          : <ul aria-label="Search results" data-no-translate>
            {found.slice(0, MAX_RESULTS).map((row) => <li key={keyOf(row)}><button type="button" onClick={() => { select(row); setSearch(""); }}>{[markerName(row), markerKind(row), markerNote(row), row.sector].filter(Boolean).join(" · ")}</button></li>)}
          </ul>}</div>}
      </div>
    </div>
    {late && !ready && <p role="alert">The Kynes map is not responding. Open the Console map, or check that the map container is running Kynes v0.8.1 or later.</p>}
    {ready && !canPick && <p className="muted">This version of the Kynes map does not support picking a place. To teleport a player to a place, open the Console map.</p>}
    {/* What a screen reader is told about a move: one place that stays, whose text changes. What is seen stands below. */}
    <div className="sr-only" role="status">{picking
      ? <><span data-no-translate>{picking.name}</span> <span>Choose where you want to move this player.</span></>
      : result ? <><span>{result.title}</span> <span>{result.message}</span></>
        : notice ? <span data-no-translate>{notice}</span> : null}</div>
    <div className="kynes-map-stage">
      {listening && <iframe ref={frameRef} className="kynes-map-frame" src={address} title="Kynes map" />}
      {/* What comes and goes by itself lies on the map, clear of its zoom buttons: above the map it would push the map away
          under the pointer, a moment before the click that picks a place. */}
      {(Object.keys(failed).length > 0 || refused || notice || result) && <div className="kynes-map-messages" role="group" aria-label="Map messages" tabIndex={0}>
        {failed.markers !== undefined && <p role="alert"><span>The markers could not be loaded, so they were removed from the map. The Console keeps trying.</span> <span className="muted">{failed.markers}</span></p>}
        {(failed.maps !== undefined || failed.bounds !== undefined) && <p role="alert"><span>Some details of the map could not be loaded. The Console keeps trying.</span> <span className="muted">{failed.maps ?? failed.bounds}</span></p>}
        {refused && <p role="alert">{refusalText(refused.reason)}</p>}
        {notice && <p data-no-translate>{notice}</p>}
        {result && <div className={`result-panel home-task-result result-${result.status === "succeeded" ? "ok" : result.status === "failed" ? "fail" : "running"}`}>
          <strong className={result.status === "running" ? "loading-dots" : ""}>{result.title}</strong>
          {result.message && <p>{result.message}</p>}
          {result.status !== "running" && <button type="button" aria-label="Close the result" onClick={() => { setResult(null); barRef.current?.focus({ preventScroll: true }); }}>Close</button>}
        </div>}
      </div>}
    </div>
    {/* Its place is kept while nothing is selected, so a selection neither covers the map nor moves it. */}
    <div ref={barRef} className="kynes-map-selection" tabIndex={-1}>
      {picking ? <>
        <p className="kynes-map-who picking"><strong data-no-translate>{picking.name}</strong> <span>Choose where you want to move this player.</span></p>
        <div className="kynes-map-actions"><button ref={cancelRef} type="button" onClick={() => endPick()}>Cancel</button></div>
      </> : selected ? <div className="kynes-map-selected" role="group" aria-label="Selected marker">
        <p className="kynes-map-who" data-no-translate>
          <strong>{markerName(selected)}</strong> <span className="muted">{[markerKind(selected), markerNote(selected), selected.sector].filter(Boolean).join(" · ")}</span> <span className="muted kynes-map-position">{`X ${Math.round(Number(selected.x))}, Y ${Math.round(Number(selected.y))}`}</span>
        </p>
        {bringing && passengers.length > 0 && running ? <div key="bring" className="kynes-map-actions">
          <select ref={passengerRef} aria-label="Player to teleport here" value={passenger ? keyOf(passenger) : ""} onChange={(event) => setDestinationPlayer(event.target.value)}>
            <option value="">Choose a player</option>
            {passengers.map((row) => <option key={keyOf(row)} value={keyOf(row)} data-no-translate>{markerName(row)}</option>)}
          </select>
          <button type="button" disabled={busy || !passenger} onClick={() => passenger && void teleport(passenger, { x: Number(selected.x), y: Number(selected.y), z: selectedHeight }, markerName(selected))}>Teleport Here</button>
          <button type="button" onClick={() => { setBringing(false); setDestinationPlayer(""); }}>Cancel</button>
        </div> : <div key="actions" className="kynes-map-actions">
          {selected.type === "base" && <button type="button" onClick={() => onOpenBase(String(selected.id))}>Open in Bases</button>}
          {selected.type === "vehicle" && <button type="button" onClick={() => onOpenVehicle(String(selected.id))}>Open in Vehicles</button>}
          {selected.type === "player" && canPick && <button ref={teleportRef} type="button" disabled={busy} onClick={() => startPick(selected)}>Teleport This Player</button>}
          {passengers.length > 0 && running && <button ref={bringRef} type="button" disabled={busy} onClick={() => { openedBy.current = bringRef; setBringing(true); }}>Bring a Player Here</button>}
        </div>}
        <button type="button" className="kynes-map-clear" aria-label="Clear selection" onClick={() => { choose(""); barRef.current?.focus({ preventScroll: true }); }}><span aria-hidden="true">×</span></button>
      </div> : <div className="muted kynes-map-hints">
        <p>Select a marker to see its details and actions.</p>
        {left > 0 && <p>The map can show 10,000 markers at most, so some are missing.</p>}
        {reasons.map((reason) => <p key={reason}>{reason}</p>)}
      </div>}
    </div>
  </section>;
}
