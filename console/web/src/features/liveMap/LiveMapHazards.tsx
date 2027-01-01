import { useEffect, useId, useMemo, useReducer } from "react";
import type { LiveMapConfig } from "../../api/liveMap";
import { HAZARD_KINDS, hazardPathFor, hazardReady, workOutHazards, type HazardKind } from "./liveMapHazardSet";
import { nextTurn } from "./nextTurn";

// How long the outlines are worked on before the page gets a turn.
const SLICE_MS = 10;

/**
 * Hazard areas in the style of the game's map legend: quicksand striped, drumsand
 * filled with a dotted edge, radiation tinted with a dashed edge. Each kind is one
 * path of its areas' outlines: an even tint where areas overlap, and an edge
 * masked to the outside of them all.
 * The outlines are worked out after the first switch-on, a slice at a time, so the page keeps answering; each kind
 * is drawn when it is ready.
 * Line widths and stripe spacing are divided by zoom to stay constant on screen.
 */
export function LiveMapHazards({ config, zoom, kinds }: { config: LiveMapConfig; zoom: number; kinds: ReadonlySet<HazardKind> }) {
  const id = useId().replace(/:/g, "");
  const { key, width, height, minX, maxX, minY, maxY, flipY } = config;
  const wanted = HAZARD_KINDS.filter((kind) => kinds.has(kind)).join(" ");
  const ready = HAZARD_KINDS.filter((kind) => kinds.has(kind) && hazardReady(key, kind)).join(" ");
  const [, kindFinished] = useReducer((count: number) => count + 1, 0);
  // Switching a kind off, another map and leaving the page take the next slice back; what is done is kept.
  useEffect(() => {
    let callOff: (() => void) | undefined;
    const next = () => {
      const kind = HAZARD_KINDS.find((k) => wanted.split(" ").includes(k) && !hazardReady(key, k));
      if (!kind) return;
      callOff = nextTurn(() => {
        if (workOutHazards(key, kind, SLICE_MS)) kindFinished();
        next();
      });
    };
    next();
    return () => callOff?.();
  }, [key, wanted]);
  // Keyed on the geometry, not the object: every poll delivers a new config.
  const shown = useMemo(() => {
    const geometry = { key, width, height, minX, maxX, minY, maxY, flipY } as LiveMapConfig;
    return HAZARD_KINDS.filter((kind) => ready.split(" ").includes(kind))
      .map((kind) => ({ kind, path: <path d={hazardPathFor(geometry, kind)} /> }))
      .filter(({ path }) => path.props.d);
  }, [key, width, height, minX, maxX, minY, maxY, flipY, ready]);
  const px = 1 / Math.max(zoom, 0.01);
  if (shown.length === 0) return null;
  return <svg className="live-map-hazards" viewBox={`0 0 ${config.width} ${config.height}`} width={Math.floor(config.width * zoom)} height={Math.floor(config.height * zoom)} aria-hidden="true">
    <defs>
      <pattern id={`${id}-stripes`} patternUnits="userSpaceOnUse" width={8 * px} height={8 * px} patternTransform="rotate(45)">
        <rect className="stripe" width={2 * px} height={8 * px} />
      </pattern>
      {shown.map(({ kind, path }) => <mask key={kind} id={`${id}-${kind}-outside`} maskUnits="userSpaceOnUse" x={0} y={0} width={config.width} height={config.height}>
        <rect width={config.width} height={config.height} fill="white" />
        <g fill="black">{path}</g>
      </mask>)}
    </defs>
    {shown.map(({ kind, path }) => <g key={kind} className={`hazard-${kind}`} data-kind={kind}>
      <g className="fill">{path}</g>
      {kind === "quicksand" && <g className="stripes" fill={`url(#${id}-stripes)`}>{path}</g>}
      {/* Twice the width, masked to the outside half, so only the union's edge shows. */}
      <g className="edge" mask={`url(#${id}-${kind}-outside)`} strokeWidth={(kind === "drumsand" ? 6 : 3.2) * px}
        strokeDasharray={kind === "drumsand" ? `0 ${9 * px}` : kind.startsWith("radiation") ? `${10 * px} ${6 * px}` : undefined}>
        {path}
      </g>
    </g>)}
  </svg>;
}
