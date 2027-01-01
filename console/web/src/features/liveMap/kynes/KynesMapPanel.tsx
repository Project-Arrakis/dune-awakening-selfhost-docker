import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../../api/client";
import { liveMapApi, type LiveMapConfig, type LiveMapMarker, type LiveMapPartition } from "../../../api/liveMap";
import type { Task } from "../../../api/setup";
import { firstDefined } from "../../../lib/display";
import { friendlyInlineError } from "../../players/playerAdminUtils";
import { liveMapTeleportAllowed } from "../liveMapGeometry";
import { KYNES_URL, buildLayers, isOnline, layerOf, markerName, markerNote, matchesSearch, readKynesMessage, rowsOfCopy, type Bounds, type KynesView } from "./kynesProtocol";
import "./kynesMap.css";

type ConfirmAction = (message: string, options?: { title?: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean; details?: { label: string; value: string; tone?: "danger" | "success" | "accent" }[] }) => Promise<boolean>;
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
type Read = { map: string; partition: number; rows: LiveMapMarker[]; readAt: number };

const POLL_MS = 5000;
// The map says it is ready within a second or two. Past this it is down, or a version without host layers.
const READY_MS = 15000;
// The height the current map uses for a picked place: the game drops the player to the ground.
const PICK_HEIGHT = 5000;
const MAX_RESULTS = 50;
// How long a refusal of the map, the reason a move was cancelled, or a good result stays on the page: longer than a read, so one that repeats stays.
const REFUSED_MS = 15000;
const retryMs = (failures: number) => Math.min(60_000, 2000 * 2 ** Math.min(failures, 6));

const keyOf = (row: LiveMapMarker) => `${row.type}:${row.id}`;
const playerIdOf = (row: LiveMapMarker) => String(firstDefined(row.action_player_id, row.fls_id, row.funcom_id, row.account_id, row.id) || "");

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

export function KynesMapPanel({ onError, confirmAction, waitForTask, taskTechnicalDetails, onOpenBase, onOpenVehicle, address, onShowCurrentMap }: KynesMapPanelProps & { address: string; onShowCurrentMap: (view: KynesView | null) => void }) {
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
  const [readFailed, setReadFailed] = useState(false);
  const [search, setSearch] = useState("");
  const [selectedKey, setSelectedKey] = useState("");
  // The player a place is being picked for, from the press of Teleport on: a later selection never changes who is moved. The ref
  // is what a message is checked against, so two points in one go cannot both count.
  const [picking, setPicking] = useState<ArmedPick | null>(null);
  const pickRef = useRef<ArmedPick | null>(null);
  const [notice, setNotice] = useState("");
  const [refused, setRefused] = useState<{ reason: string } | null>(null);
  const [busy, setBusy] = useState(false);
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
    () => (read && config && mapBounds && partition && read.map === config.actorMap && read.partition === partition ? rowsOfCopy(read.rows, config.actorMap, partition, mapBounds) : []),
    [read, config, mapBounds, partition]
  );
  const { layers, left } = useMemo(() => buildLayers(rows), [rows]);
  const selected = rows.find((row) => keyOf(row) === selectedKey) || null;
  const partitionRow = config && world?.partitions.find((row) => row.map === config.actorMap && Number(row.partition_id) === partition);
  const copyName = config ? `${config.label}, ${partitionRow?.name || `partition ${partition}`}` : "";
  const onlinePlayers = rows.filter((row) => row.type === "player" && isOnline(row));

  function startPick(row: LiveMapMarker) {
    pickRef.current = { key: keyOf(row), name: markerName(row) };
    setPicking(pickRef.current);
    setNotice("");
    setResult(null);
  }
  const endPick = useCallback((why = "") => {
    if (!pickRef.current) return;
    if (why) setNotice(`The move of ${pickRef.current.name} was cancelled: ${why}.`);
    pickRef.current = null;
    setPicking(null);
  }, []);
  function choose(key: string) {
    if (key !== pickRef.current?.key) endPick(key ? "another marker was selected" : "the selection was closed");
    if (key !== selectedKey) setResult((now) => (now?.status === "running" ? now : null));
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
      endPick("the map was loaded again");
    } else if (message.type === "view") {
      if (message.map !== view?.map || message.partition !== partition) endPick("the map shows another map or copy");
      setView((now) => (now && now.map === message.map && now.partition === message.partition ? now : { map: message.map, partition: message.partition }));
    } else if (message.type === "refused") {
      if (message.reason === "type") { setCanPick(false); endPick("this map cannot pick a place"); return; }
      if (pickRef.current && message.reason === "map") { endPick("the map cannot pick a place on this chart"); return; }
      if (pickRef.current && message.reason === "partition") { endPick("the map does not know which copy it shows"); return; }
      setRefused({ reason: message.reason });
      if (message.reason === "outside") setBoundsAsked(Math.floor(Date.now() / 30_000)); // at most one new question in 30 seconds
    } else if (message.type === "select") {
      const row = rows.find((candidate) => layerOf(candidate) === message.layer && String(candidate.id) === message.id);
      if (row) choose(keyOf(row));
    } else if (message.type === "pick") {
      endPick("it was ended on the map");
    } else if (pickRef.current && !busy && message.map === view?.map && message.partition === partition) {
      // A point nobody asked for, or one of another copy, moves nobody.
      const { key } = pickRef.current;
      const player = rows.find((row) => keyOf(row) === key);
      endPick(player ? "" : "the player is no longer on the map shown");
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

  // The page's error banner is shared: an error of these reads is taken back when the last of them works again, and no other is.
  const failing = useRef(new Set<string>());
  const report = useCallback((read: string, error: unknown) => {
    failing.current.add(read);
    onError(friendlyInlineError(error));
  }, [onError]);
  const recovered = useCallback((read: string) => {
    if (failing.current.delete(read) && failing.current.size === 0) onError("");
  }, [onError]);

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
  useEffect(() => { setSelectedKey(""); setDestinationPlayer(""); setReadFailed(false); setRefused(null); }, [view]);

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
    const cancel = (event: KeyboardEvent) => { if (event.key === "Escape") endPick("Escape was pressed"); };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [picking, endPick]);

  // Reads the copy shown, and again every few seconds. With auto refresh off, one read per copy that works. A failed read
  // (a 401 or 403 too) takes everything off the map at once, and is tried again later and later.
  const actorMap = config?.actorMap || "";
  useEffect(() => {
    if (!ready || !actorMap || !partition) return undefined;
    let live = true;
    let timer = 0;
    let failures = 0;
    const load = async () => {
      let again = autoRefresh ? POLL_MS : 0;
      try {
        const answer = await api<{ rows: LiveMapMarker[]; overlays?: Record<string, string> }>(`/api/map/overlays?map=${encodeURIComponent(actorMap)}`);
        if (!live) return;
        setRead({ map: actorMap, partition, rows: answer.rows || [], readAt: Date.now() });
        setReasons(Object.values(answer.overlays || {}).filter(Boolean));
        setReadFailed(false);
        recovered("markers");
        failures = 0;
      } catch (error) {
        if (!live) return;
        clearLayers();
        setRead(null);
        setReadFailed(true);
        if (failures === 0) report("markers", error);
        again = Math.max(again, retryMs(failures));
        failures += 1;
      }
      if (live && again) timer = window.setTimeout(load, again);
    };
    void load();
    return () => { live = false; window.clearTimeout(timer); };
  }, [ready, actorMap, partition, autoRefresh, clearLayers, report, recovered]);

  useEffect(() => {
    if (!ready || !view || !partition || !read || !mapBounds || read.map !== actorMap || read.partition !== partition) return;
    send({ type: "layers", map: view.map, partition, readAt: read.readAt, paused: !autoRefresh, layers });
  }, [ready, readyCount, view, partition, read, mapBounds, actorMap, layers, autoRefresh, send]);

  // Sent once when the map gets ready too, with nothing to end: a map that cannot pick answers it with "refused type".
  useEffect(() => { if (ready) send({ type: "pick", on: picking !== null }); }, [picking, ready, readyCount, send]);

  async function teleport(player: LiveMapMarker, place: { x: number; y: number; z: number }, destination: string) {
    const playerId = playerIdOf(player);
    const online = isOnline(player);
    const playerName = markerName(player);
    const position = { x: Math.round(place.x), y: Math.round(place.y), z: Math.round(place.z) };
    if (!config || !partition || !playerId) {
      setResult({ status: "failed", title: "Teleport Failed", message: "This player marker does not include a usable admin player ID." });
      return;
    }
    if (!liveMapTeleportAllowed(position, config)) {
      setResult({ status: "failed", title: "Teleport Failed", message: "That place is outside the area a player can be moved to." });
      return;
    }
    setBusy(true);
    try {
      const confirmed = await confirmAction(destination ? `Teleport ${playerName} to ${destination}?` : "Move this player to the selected map location?", {
        title: `Teleport ${playerName}?`,
        confirmLabel: "Teleport",
        details: [
          { label: "Player", value: playerName, tone: online ? "success" : "danger" },
          { label: "Status", value: online ? "Online" : "Offline", tone: online ? "success" : "danger" },
          { label: "Map", value: copyName },
          { label: "Location", value: `X ${position.x}, Y ${position.y}, Z ${position.z}`, tone: "accent" }
        ]
      });
      if (!confirmed) return;
      setResult({ status: "running", title: "Teleporting Player" });
      const response = await liveMapApi.teleportPlayer({ playerId, ...position, partitionId: partition, yaw: 0, online });
      if (response.task) {
        const final = await waitForTask(response.task);
        if (final.status !== "succeeded") throw new Error(taskTechnicalDetails(final) || final.errorMessage || final.progressMessage || "Teleport failed.");
        setResult({ status: "succeeded", title: "Teleport Sent", message: `${playerName} was teleported to the selected location.` });
      } else if (response.supported === false) {
        setResult({ status: "failed", title: "Offline Teleport Not Available", message: response.reason || "Offline teleport is not supported by this database." });
      } else {
        setResult({ status: "succeeded", title: "Respawn Location Saved", message: response.message || `${playerName}'s respawn location was saved.` });
      }
    } catch (error) {
      setResult({ status: "failed", title: "Teleport Failed", message: friendlyInlineError(error) });
    } finally {
      setBusy(false);
    }
  }

  function select(row: LiveMapMarker) {
    choose(keyOf(row));
    if (canPick) send({ type: "focus", layer: layerOf(row), id: String(row.id) });
  }

  const found = search.trim() ? rows.filter((row) => matchesSearch(row, search)) : [];
  const running = partitionRow?.ready !== false;
  const passengers = onlinePlayers.filter((row) => keyOf(row) !== selectedKey);
  const passenger = passengers.find((row) => keyOf(row) === destinationPlayer) || null;
  // Nobody is chosen for the admin: a chosen player who leaves is not replaced by the next one.
  const passengerGone = destinationPlayer !== "" && !passenger;
  useEffect(() => { if (passengerGone) setDestinationPlayer(""); }, [passengerGone]);
  const selectedHeight = typeof selected?.z === "number" ? selected.z : PICK_HEIGHT;

  return <section className="panel">
    <div className="panel-title">
      <div><h2>Live Map</h2><p className="muted">The Kynes map with the players, vehicles, bases and storage of this server on it.</p></div>
    </div>
    <div className="action-row">
      <button type="button" className={`switch-toggle live-map-auto-toggle ${autoRefresh ? "enabled" : "disabled"}`} aria-pressed={autoRefresh} onClick={() => setAutoRefresh((on) => !on)}><span className="switch-label">Auto-Refresh</span><strong className="switch-state">{autoRefresh ? "ON" : "OFF"}</strong></button>
      <button type="button" onClick={() => onShowCurrentMap(view)}>Open the Current Map</button>
      <div className="kynes-map-search">
        <input type="search" aria-label="Search players, vehicles, bases and storage" placeholder="Search players, vehicles, bases, storage" value={search} onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") setSearch(""); }} />
        {search.trim() !== "" && <div className="kynes-map-results">{found.length === 0
          ? <p className="muted">Nothing on the map shown matches.</p>
          : <ul aria-label="Search results" data-no-translate>
            {found.slice(0, MAX_RESULTS).map((row) => <li key={keyOf(row)}><button type="button" onClick={() => { select(row); setSearch(""); }}>{[markerName(row), row.type, markerNote(row), row.sector].filter(Boolean).join(" · ")}</button></li>)}
          </ul>}</div>}
      </div>
    </div>
    {late && !ready && <p role="alert">The Kynes map did not answer. Open the current map, or check that the map service runs Kynes v0.8.0 or later.</p>}
    {ready && !canPick && <p className="muted">This version of the Kynes map cannot pick a place. Use the current map to teleport to a place.</p>}
    {left > 0 && <p className="muted">Some markers are not shown: the map takes 10,000 at a time.</p>}
    {reasons.map((reason) => <p key={reason} className="muted">{reason}</p>)}
    {listening && <iframe ref={frameRef} className="kynes-map-frame" src={address} title="Kynes map" />}
    {/* All that comes and goes while the map is used stands after it and sticks to the lower edge of the window: above the map it
        would push the map away under the pointer, a moment before the click that picks a place. */}
    {(readFailed || picking || selected || notice || refused || result) && <div className="kynes-map-tray">
      {readFailed && <p role="alert">The markers could not be read, so they were taken off the map.</p>}
      {refused && <p role="alert">The map did not accept what this page sent: <span data-no-translate>{refused.reason}</span></p>}
      {notice && <p role="status" data-no-translate>{notice}</p>}
      {result && <div className={`result-panel home-task-result result-${result.status === "succeeded" ? "ok" : result.status === "failed" ? "fail" : "running"}`} aria-live="polite">
        <strong className={result.status === "running" ? "loading-dots" : ""}>{result.title}</strong>
        {result.message && <p>{result.message}</p>}
        {result.status !== "running" && <button type="button" aria-label="Close the result" onClick={() => setResult(null)}>Close</button>}
      </div>}
      {picking && <p role="status" className="kynes-map-picking"><strong data-no-translate>{picking.name}</strong> <span>Click the place on the map to move this player to.</span> <button type="button" onClick={() => endPick()}>Cancel</button></p>}
      {selected && !picking && <div className="kynes-map-selected" role="group" aria-label="Selected marker">
        <div>
          <strong data-no-translate>{markerName(selected)}</strong>
          <p className="muted" data-no-translate>{[selected.type, markerNote(selected), selected.sector, `X ${Math.round(Number(selected.x))}, Y ${Math.round(Number(selected.y))}`].filter(Boolean).join(" · ")}</p>
        </div>
        <div className="action-row">
          {selected.type === "base" && <button type="button" onClick={() => onOpenBase(String(selected.id))}>Open in Bases</button>}
          {selected.type === "vehicle" && <button type="button" onClick={() => onOpenVehicle(String(selected.id))}>Open in Vehicles</button>}
          {selected.type === "player" && canPick && <button type="button" disabled={busy} onClick={() => startPick(selected)}>Teleport</button>}
          {passengers.length > 0 && running && <>
            <select aria-label="Player to teleport here" value={passenger ? keyOf(passenger) : ""} onChange={(event) => setDestinationPlayer(event.target.value)}>
              <option value="">Choose a player</option>
              {passengers.map((row) => <option key={keyOf(row)} value={keyOf(row)} data-no-translate>{markerName(row)}</option>)}
            </select>
            <button type="button" disabled={busy || !passenger} onClick={() => passenger && void teleport(passenger, { x: Number(selected.x), y: Number(selected.y), z: selectedHeight }, markerName(selected))}>Teleport Player Here</button>
          </>}
          <button type="button" onClick={() => choose("")}>Close</button>
        </div>
      </div>}
    </div>}
  </section>;
}
