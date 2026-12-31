import { useState } from "react";
import { LiveMapPanel } from "../LiveMapPanel";
import { KynesMapPanel, type KynesMapPanelProps } from "./KynesMapPanel";
import { kynesMapEnabled } from "./kynesSetting";

// What the Live Map tab opens: today's map, unless the server has the Kynes map switched on (issue #1870). Today's map stays
// one button away, because the 3D view and the table are only there.
export function LiveMapEntry(props: KynesMapPanelProps) {
  const [current, setCurrent] = useState(false);
  if (!kynesMapEnabled()) return <LiveMapPanel {...props} />;
  if (!current) return <KynesMapPanel {...props} onShowCurrentMap={() => setCurrent(true)} />;
  return <>
    <div className="action-row"><button type="button" onClick={() => setCurrent(false)}>Back to the Kynes Map</button></div>
    <LiveMapPanel {...props} />
  </>;
}
