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
type Read = { map: string; partition: number; rows: LiveMapMarker[]; readAt: number };

const POLL_MS = 5000;
// The map says it is ready within a second or two. Past this it is down, or a version without host layers.
const READY_MS = 15000;
// The height the current map uses for a picked place: the game drops the player to the ground.
const PICK_HEIGHT = 5000;
const MAX_RESULTS = 50;

const keyOf = (row: LiveMapMarker) => `${row.type}:${row.id}`;
const playerIdOf = (row: LiveMapMarker) => String(firstDefined(row.action_player_id, row.fls_id, row.funcom_id, row.account_id, row.id) || "");

export function KynesMapPanel({ onError, confirmAction, waitForTask, taskTechnicalDetails, onOpenBase, onOpenVehicle, onShowCurrentMap }: KynesMapPanelProps & { onShowCurrentMap: () => void }) {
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
  const [picking, setPicking] = useState(false);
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

  // The handler is replaced on every render and read through a ref: the listener itself is added once, before the frame.
  const onMessage = useRef<(data: unknown) => void>(() => {});
  onMessage.current = (data) => {
    const message = readKynesMessage(data);
    if (!message) return;
    if (message.type === "ready") {
      setReadyCount((count) => count + 1);
      setLate(false);
      setCanPick(true);
      setPicking(false);
    } else if (message.type === "view") {
      setView((now) => (now && now.map === message.map && now.partition === message.partition ? now : { map: message.map, partition: message.partition }));
    } else if (message.type === "refused") {
      if (message.reason === "type") { setCanPick(false); setPicking(false); }
      if (message.reason === "outside") setBoundsAsked(Math.floor(Date.now() / 30_000)); // at most one new question in 30 seconds
    } else if (message.type === "select") {
      const row = rows.find((candidate) => layerOf(candidate) === message.layer && String(candidate.id) === message.id);
      if (row) setSelectedKey(keyOf(row));
    } else if (message.type === "pick") {
      setPicking(false);
    } else if (picking && !busy && message.map === view?.map && message.partition === partition) {
      // A point nobody asked for, or one of another copy, moves nobody.
      setPicking(false);
      if (selected?.type === "player") void teleport(selected, { x: message.x, y: message.y, z: PICK_HEIGHT }, "");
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

  // The Console's own maps: the teleport bounds and the partitions' names.
  useEffect(() => {
    let live = true;
    liveMapApi.markers("", "", false)
      .then((answer) => { if (live) setWorld({ maps: answer.maps || {}, partitions: answer.partitions || [] }); })
      .catch((error) => { if (live) onError(friendlyInlineError(error)); });
    return () => { live = false; };
  }, [onError]);

  // The bounds the map draws, from the map: they follow its picture, not the Console's.
  useEffect(() => {
    if (!ready) return undefined;
    let live = true;
    api<{ maps?: { key: string; bounds?: Bounds }[] }>(`${KYNES_URL}api/map/config`)
      .then((answer) => { if (live) setBounds(Object.fromEntries((answer.maps || []).flatMap((map) => (map.bounds ? [[map.key, map.bounds]] : [])))); })
      .catch((error) => { if (live) onError(friendlyInlineError(error)); });
    return () => { live = false; };
  }, [ready, readyCount, boundsAsked, view?.map, onError]);

  // Another copy: what was picked or selected belongs to the old one.
  useEffect(() => { setSelectedKey(""); setPicking(false); setReadFailed(false); }, [view]);

  // Reads the copy shown, and again every few seconds. With auto refresh off, one read per copy. A failed read (a 401 or 403
  // too) takes everything off the map at once.
  const actorMap = config?.actorMap || "";
  useEffect(() => {
    if (!ready || !actorMap || !partition) return undefined;
    let live = true;
    let timer = 0;
    const load = async () => {
      try {
        const answer = await api<{ rows: LiveMapMarker[]; overlays?: Record<string, string> }>(`/api/map/overlays?map=${encodeURIComponent(actorMap)}`);
        if (!live) return;
        setRead({ map: actorMap, partition, rows: answer.rows || [], readAt: Date.now() });
        setReasons(Object.values(answer.overlays || {}).filter(Boolean));
        setReadFailed(false);
      } catch (error) {
        if (!live) return;
        clearLayers();
        setRead(null);
        setReadFailed(true);
        onError(friendlyInlineError(error));
      }
      if (live && autoRefresh) timer = window.setTimeout(load, POLL_MS);
    };
    void load();
    return () => { live = false; window.clearTimeout(timer); };
  }, [ready, actorMap, partition, autoRefresh, clearLayers, onError]);

  useEffect(() => {
    if (!ready || !view || !partition || !read || !mapBounds || read.map !== actorMap || read.partition !== partition) return;
    send({ type: "layers", map: view.map, partition, readAt: read.readAt, paused: !autoRefresh, layers });
  }, [ready, readyCount, view, partition, read, mapBounds, actorMap, layers, autoRefresh, send]);

  // Sent once when the map gets ready too, with nothing to end: a map that cannot pick answers it with "refused type".
  useEffect(() => { if (ready) send({ type: "pick", on: picking }); }, [picking, ready, readyCount, send]);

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
    setSelectedKey(keyOf(row));
    if (canPick) send({ type: "focus", layer: layerOf(row), id: String(row.id) });
  }

  const found = search.trim() ? rows.filter((row) => matchesSearch(row, search)) : [];
  const running = partitionRow?.ready !== false;
  const passengers = onlinePlayers.filter((row) => keyOf(row) !== selectedKey);
  const passenger = passengers.find((row) => keyOf(row) === destinationPlayer) || passengers[0];
  const selectedHeight = typeof selected?.z === "number" ? selected.z : PICK_HEIGHT;

  return <section className="panel">
    <div className="panel-title">
      <div><h2>Live Map</h2><p className="muted">The Kynes map with the players, vehicles, bases and storage of this server on it.</p></div>
    </div>
    <div className="action-row">
      <button type="button" className={`switch-toggle live-map-auto-toggle ${autoRefresh ? "enabled" : "disabled"}`} aria-pressed={autoRefresh} onClick={() => setAutoRefresh((on) => !on)}>Auto-Refresh</button>
      <button type="button" onClick={onShowCurrentMap}>Open the Current Map</button>
      <input type="search" aria-label="Search players, vehicles, bases and storage" placeholder="Search players, vehicles, bases, storage" value={search} onChange={(event) => setSearch(event.target.value)} />
    </div>
    {late && !ready && <p role="alert">The Kynes map did not answer. Open the current map, or check that the map service runs a version with host layers.</p>}
    {ready && !canPick && <p className="muted">This version of the Kynes map cannot pick a place. Use the current map to teleport to a place.</p>}
    {readFailed && <p role="alert">The markers could not be read, so they were taken off the map.</p>}
    {left > 0 && <p className="muted">Some markers are not shown: the map takes 10,000 at a time.</p>}
    {reasons.map((reason) => <p key={reason} className="muted">{reason}</p>)}
    {search.trim() !== "" && (found.length === 0
      ? <p className="muted">Nothing on the map shown matches.</p>
      : <ul className="kynes-map-results" aria-label="Search results" data-no-translate>
        {found.slice(0, MAX_RESULTS).map((row) => <li key={keyOf(row)}><button type="button" onClick={() => select(row)}>{[markerName(row), row.type, markerNote(row), row.sector].filter(Boolean).join(" · ")}</button></li>)}
      </ul>)}
    {selected && <div className="result-panel" role="group" aria-label="Selected marker">
      <strong data-no-translate>{markerName(selected)}</strong>
      <p className="muted" data-no-translate>{[selected.type, markerNote(selected), selected.sector, `X ${Math.round(Number(selected.x))}, Y ${Math.round(Number(selected.y))}`].filter(Boolean).join(" · ")}</p>
      <div className="action-row">
        {selected.type === "base" && <button type="button" onClick={() => onOpenBase(String(selected.id))}>Open in Bases</button>}
        {selected.type === "vehicle" && <button type="button" onClick={() => onOpenVehicle(String(selected.id))}>Open in Vehicles</button>}
        {selected.type === "player" && canPick && !picking && <button type="button" disabled={busy} onClick={() => setPicking(true)}>Teleport</button>}
        {passenger && running && <>
          <select aria-label="Player to teleport here" value={keyOf(passenger)} onChange={(event) => setDestinationPlayer(event.target.value)} data-no-translate>
            {passengers.map((row) => <option key={keyOf(row)} value={keyOf(row)}>{markerName(row)}</option>)}
          </select>
          <button type="button" disabled={busy} onClick={() => void teleport(passenger, { x: Number(selected.x), y: Number(selected.y), z: selectedHeight }, markerName(selected))}>Teleport Player Here</button>
        </>}
        <button type="button" onClick={() => { setSelectedKey(""); setPicking(false); }}>Close</button>
      </div>
      {picking && <p role="status">Click the place on the map to move this player to. <button type="button" onClick={() => setPicking(false)}>Cancel</button></p>}
    </div>}
    {result && <div className={`result-panel home-task-result result-${result.status === "succeeded" ? "ok" : result.status === "failed" ? "fail" : "running"}`} aria-live="polite">
      <strong className={result.status === "running" ? "loading-dots" : ""}>{result.title}</strong>
      {result.message && <p>{result.message}</p>}
    </div>}
    {listening && <iframe ref={frameRef} className="kynes-map-frame" src={KYNES_URL} title="Kynes map" />}
  </section>;
}
