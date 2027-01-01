import { lazy, useState } from "react";
import { LiveMapPanel } from "../LiveMapPanel";
import type { KynesMapPanelProps } from "./KynesMapPanel";
import { kynesAddress } from "./kynesProtocol";
import { kynesMapEnabled } from "./kynesSetting";

// With its style sheet: without the setting the page loads neither.
const KynesMapPanel = lazy(() => import("./KynesMapPanel").then((module) => ({ default: module.KynesMapPanel })));

// What the Live Map tab opens: today's map, unless the server has the Kynes map switched on (issue #1870). Today's map stays
// one button away, because the 3D view and the table are only there.
export function LiveMapEntry(props: KynesMapPanelProps) {
  const [current, setCurrent] = useState(false);
  // Where the Kynes map opens: after a look at today's map, where it was left.
  const [address, setAddress] = useState(kynesAddress(null));
  if (!kynesMapEnabled()) return <LiveMapPanel {...props} />;
  if (!current) return <KynesMapPanel {...props} address={address} onShowCurrentMap={(view) => { setAddress(kynesAddress(view)); setCurrent(true); }} />;
  return <>
    <div className="action-row"><button type="button" onClick={() => setCurrent(false)}>Back to the Kynes Map</button></div>
    <LiveMapPanel {...props} />
  </>;
}
