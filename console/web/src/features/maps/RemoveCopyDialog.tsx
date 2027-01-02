import { X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError } from "../../api/client";
import { mapsApi, type MapRemovalPreview } from "../../api/maps";
import { modalFocus } from "../../components/common/accessibility";

// Asks before copies of a map (Deep Desert instances, sietches) are removed.
// It looks itself what players have there: the answer has to be fresh, and a
// save that removes nothing never opens it.
export type RemoveCopyQuestion = {
  title: string;
  // What else this save does.
  message: string;
  // Where nobody may be.
  emptyRule: string;
  confirmLabel: string;
  map: string;
  // How many copies stay.
  count: number;
  // The database counts copies from 0, the page shows its own names.
  copyName: (copy: number) => string;
};
// What was shown and confirmed, for the command. Empty: nothing to lose.
export type RemoveCopyAnswer = { abandonPlayerThings?: string };
export type RemoveCopyRequest = RemoveCopyQuestion & { resolve: (answer: RemoveCopyAnswer | null) => void };

type Look =
  | { state: "looking" }
  | { state: "seen"; preview: MapRemovalPreview }
  | { state: "updating" }
  | { state: "failed" };

// The names the command uses, as the page shows them.
const KINDS: Record<string, { label: string }> = {
  "characters": { label: "Characters" },
  "character data records (belong to a character)": { label: "Character Data Records" },
  "vehicles": { label: "Vehicles" },
  "buildings": { label: "Buildings" },
  "placed objects (containers included)": { label: "Placed Objects, Containers Included" },
  "map markers (home markers included)": { label: "Map Markers, Home Markers Included" },
  "other things": { label: "Other Things" }
};

export function RemoveCopyDialog({ request, onClose }: { request: RemoveCopyRequest | null; onClose: (answer: RemoveCopyAnswer | null) => void }) {
  return request ? createPortal(<OpenDialog request={request} onClose={onClose} />, document.body) : null;
}

function OpenDialog({ request, onClose }: { request: RemoveCopyRequest; onClose: (answer: RemoveCopyAnswer | null) => void }) {
  const [look, setLook] = useState<Look>({ state: "looking" });
  const [attempt, setAttempt] = useState(0);
  const [understood, setUnderstood] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const id = useId();
  const { map, count } = request;

  useEffect(() => {
    let current = true;
    setLook({ state: "looking" });
    setUnderstood(false);
    mapsApi.removalPreview(map, count).then(
      // An answer of another form is not an empty list.
      (preview) => { if (current) setLook(Array.isArray(preview?.copies) && typeof preview.confirm === "string" ? { state: "seen", preview } : { state: "failed" }); },
      (error: unknown) => {
        // 404: the page is newer than the server's scripts, or than its API.
        if (current) setLook({ state: error instanceof ApiError && error.status === 404 ? "updating" : "failed" });
      }
    );
    return () => { current = false; };
  }, [map, count, attempt]);

  // Never the button that removes.
  useEffect(() => { cancelRef.current?.focus(); }, []);

  useEffect(() => {
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.isComposing) onClose(null);
    }
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  const copies = look.state === "seen" ? look.preview.copies : [];
  // Somebody else can have removed them since this page was loaded.
  const nothingLeft = look.state === "seen" && copies.length === 0;
  const online = look.state === "seen" ? look.preview.online : 0;
  const canAsk = look.state === "seen" && !nothingLeft && online === 0;
  const needsTick = canAsk && look.preview.confirm !== "";
  const canGo = canAsk && (!needsTick || understood);
  const mayHaveCharacters = copies.some((entry) => !entry.read || entry.things.some((thing) => thing.kind === "characters"));

  return <div ref={modalFocus} className="modal-overlay" role="presentation" onMouseDown={() => onClose(null)}>
    <section className="confirm-modal confirm-modal-wide danger remove-copy-dialog" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-message`} onMouseDown={(event) => event.stopPropagation()}>
      <div className="confirm-modal-title">
        <h3 id={`${id}-title`}>{request.title}</h3>
        <button type="button" className="icon-action" aria-label="Close dialog" onClick={() => onClose(null)}><X size={18} /></button>
      </div>
      <p id={`${id}-message`}>{request.message}</p>
      {/* A browser lets the keyboard into a list that scrolls. The focus loop has to know it. */}
      <div className="remove-copy-look" role="region" aria-label="What players have there" tabIndex={0} aria-live="polite" aria-busy={look.state === "looking"}>
        {look.state === "looking" && <p><span className="loading-dots">Checking what players have there</span></p>}
        {look.state === "updating" && <div className="confirm-modal-warning">
          <strong>The Console is still being updated.</strong>
          <p>What players have there cannot be checked yet, so nothing can be removed. Wait until the update is done, reload this page, and try again.</p>
        </div>}
        {look.state === "failed" && <div className="confirm-modal-warning">
          <strong>What players have there could not be checked.</strong>
          <p>Nothing was changed. The game database may be busy or stopped.</p>
        </div>}
        {nothingLeft && <div className="confirm-modal-warning">
          <strong>There is nothing to remove any more.</strong>
          <p>Nothing was changed. This page shows an older state. Reload it to see what is there now.</p>
        </div>}
        {copies.length > 0 && online === 0 && <p>Players online there: <strong>0</strong></p>}
        {copies.length > 0 && online !== 0 && <div className="confirm-modal-warning">
          <strong>{online === null ? "Whether players are online there could not be read." : online === 1 ? "1 player is online there." : `${online.toLocaleString()} players are online there.`}</strong>
          <p>Nothing can be removed now. {request.emptyRule}</p>
          {/* The page cannot tell a crashed server from a busy one. The command looks, and names the way out. */}
          {online !== null && <>
            <p>If nobody is there, a crashed server may have left this number behind. Then run this on the command line. If that server is not running, the answer shows how to clear the number:</p>
            <p><code>{map === "DeepDesert_1" ? `dune deepdesert layout set ${count}` : `dune sietches set-active ${map} ${count}`}</code></p>
          </>}
        </div>}
        {copies.map((entry) => <div key={entry.copy} className="remove-copy-things">
          <h4>{request.copyName(entry.copy)}</h4>
          {entry.things.length > 0 && <table><tbody>
            {entry.things.map((thing) => <tr key={thing.kind}>
              <th scope="row">{KINDS[thing.kind]?.label ?? thing.kind}</th>
              <td>{thing.count.toLocaleString()}</td>
            </tr>)}
          </tbody></table>}
          {entry.read && entry.things.length === 0 && <p>Players have nothing here.</p>}
          {!entry.read && <div className="confirm-modal-warning">
            <strong>Not everything here could be read.</strong>
            <p>Players may have more here than this list shows.</p>
          </div>}
        </div>)}
        {needsTick && <p>After the removal, players cannot reach these things. They stay in the database.</p>}
        {needsTick && mayHaveCharacters && <p>Characters are not deleted either. What the game does with a character who was last there has not been checked.</p>}
        {canAsk && <p>If the database backup fails, nothing is removed.</p>}
      </div>
      {needsTick && <label className="remove-copy-tick">
        <input type="checkbox" checked={understood} onChange={(event) => setUnderstood(event.target.checked)} />
        <span>I understand that players lose access to what is listed here.</span>
      </label>}
      <div className="confirm-modal-actions">
        <button type="button" ref={cancelRef} onClick={() => onClose(null)}>{look.state === "looking" || canAsk ? "Cancel" : "Close"}</button>
        {(look.state === "failed" || (copies.length > 0 && online !== 0)) && <button type="button" onClick={() => { cancelRef.current?.focus(); setAttempt((n) => n + 1); }}>Check Again</button>}
        {(look.state === "looking" || canAsk) && <button type="button" className="danger" disabled={!canGo} onClick={() => {
          if (look.state === "seen") onClose(look.preview.confirm ? { abandonPlayerThings: look.preview.confirm } : {});
        }}>{request.confirmLabel}</button>}
      </div>
    </section>
  </div>;
}

// The backup a removal made, for the result on the page.
export function removalBackupNote(text: string): string | undefined {
  const name = /^Backup made and checked: (?:.*\/)?([^/\n]+)$/m.exec(text)?.[1].trim();
  return name && `The database was backed up first: ${name}. You can restore it on the Backups page.`;
}

// What a task that removes copies is doing, or why it stopped, in the words of
// this page. The command's own text stays under "Technical details".
export function removalTaskMessage(text: string, failed: boolean): string | undefined {
  if (failed) {
    if (/^The instances are removed, but the layout is not finished\./m.test(text)) {
      return "The instances are removed, but the layout is not finished, because a player went into the Deep Desert. The command that finishes it is in the technical details.";
    }
    if (!/Nothing was removed\./.test(text)) return undefined;
    const online = /^Refused: (\d+) players? (?:is|are) online /m.exec(text)?.[1];
    if (online) {
      return `Nothing was removed, because ${online === "1" ? "1 player is" : `${online} players are`} online there or left a few minutes ago. Try again when nobody is there.`;
    }
    if (/^Refused: this has to be confirmed|^Refused: .*(?:since the list was shown| can be read now| was added in the meantime)\./m.test(text)) {
      return "Nothing was removed. What players have there has changed since you looked. Try again to see the new list.";
    }
    if (/^Refused: the database backup /m.test(text)) {
      return "Nothing was removed, because the database backup failed. Check the free disk space, then try again.";
    }
    return "Nothing was removed. The reason is in the technical details.";
  }
  if (/^Backup made and checked: /m.test(text)) return "The database backup is made. Now the removal is running.";
  if (/^Making a database backup first\.\.\.$/m.test(text)) return "Making a database backup. This can take from a few seconds to some minutes. Nothing is removed until it is done.";
  return undefined;
}
