import { useId, useMemo } from "react";
import type { LiveMapConfig } from "../../api/liveMap";
import { HAZARD_KINDS, hazardPathFor, type HazardKind } from "./liveMapHazardSet";

/**
 * Hazard areas in the style of the game's map legend: quicksand striped, drumsand
 * filled with a dotted edge, radiation tinted with a dashed edge. Each kind is one
 * path of its areas' outlines: an even tint where areas overlap, and an edge
 * masked to the outside of them all.
 * Line widths and stripe spacing are divided by zoom to stay constant on screen.
 */
export function LiveMapHazards({ config, zoom, kinds }: { config: LiveMapConfig; zoom: number; kinds: ReadonlySet<HazardKind> }) {
  const id = useId().replace(/:/g, "");
  const { key, width, height, minX, maxX, minY, maxY, flipY } = config;
  const wanted = HAZARD_KINDS.filter((kind) => kinds.has(kind)).join(" ");
  // Keyed on the geometry, not the object: every poll delivers a new config.
  const shown = useMemo(() => {
    const geometry = { key, width, height, minX, maxX, minY, maxY, flipY } as LiveMapConfig;
    return HAZARD_KINDS.filter((kind) => wanted.split(" ").includes(kind))
      .map((kind) => ({ kind, path: <path d={hazardPathFor(geometry, kind)} /> }))
      .filter(({ path }) => path.props.d);
  }, [key, width, height, minX, maxX, minY, maxY, flipY, wanted]);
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
