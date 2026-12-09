import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";

// How the base is kept as a JSON file when it is deleted. "client" downloads it
// to the operator's computer first; "server" has the Console write it to its
// base backup folder (runtime/backups/bases) before the delete; "none" skips
// the file (the automatic database backup still runs).
export type DeleteBackupMode = "client" | "server" | "none";

export type DeleteBaseTarget = { id: string; name: string; pieceCount: number; placeableCount: number; queued: boolean };

const OPTIONS: { mode: DeleteBackupMode; title: string; help: string }[] = [
  { mode: "client", title: "Download a base backup file to this computer", help: "Saved by your browser before the delete is requested. If the download fails, nothing is deleted." },
  { mode: "server", title: "Save a base backup file on the server", help: "Written to runtime/backups/bases (or the folder set by CONSOLE_BASE_BACKUP_DIR) and checked before the delete runs. If it cannot be written, nothing is deleted." },
  { mode: "none", title: "No base backup file", help: "Only the automatic full database backup is taken." }
];

// "Delete Base": the permanent delete, with the choice of keeping the base as a
// base backup JSON (importable in Base Backups) first.
export function DeleteBaseDialog({ base, onConfirm, onClose }: { base: DeleteBaseTarget; onConfirm: (mode: DeleteBackupMode) => void; onClose: () => void }) {
  const [mode, setMode] = useState<DeleteBackupMode>("client");
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();
    return () => opener?.focus();
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const label = base.name || `base ${base.id}`;
  return <div className="modal-overlay" role="presentation" onMouseDown={onClose}>
    <section className="confirm-modal danger confirm-modal-wide" role="dialog" aria-modal="true" aria-labelledby="delete-base-title" onMouseDown={(event) => event.stopPropagation()}>
      <div className="confirm-modal-title">
        <h3 id="delete-base-title">Delete Base</h3>
        <button ref={closeButtonRef} className="icon-action" aria-label="Close dialog" onClick={onClose}><X size={18} /></button>
      </div>
      <p>Delete <strong>{label}</strong>? This permanently deletes the base and everything built or stored in it.</p>
      <dl className="confirm-modal-details">
        <div><dt>Building Pieces</dt><dd className="danger">{base.pieceCount.toLocaleString()}</dd></div>
        <div><dt>Placeables</dt><dd className="danger">{base.placeableCount.toLocaleString()}</dd></div>
      </dl>
      <fieldset className="delete-base-backup-choice">
        <legend>Keep a copy of the base</legend>
        {OPTIONS.map((option) => <label key={option.mode} className="delete-base-backup-option">
          <input type="radio" name="delete-base-backup" value={option.mode} checked={mode === option.mode} onChange={() => setMode(option.mode)} />
          <span><strong>{option.title}</strong><small>{option.help}</small></span>
        </label>)}
      </fieldset>
      <div className="confirm-modal-warning">
        {base.queued
          ? "A full database backup is taken automatically before the delete runs. If this base's map is running, the delete is queued and applied the next time that map restarts or stops. A server-side file is written now, as the base is at this moment."
          : "A full database backup is taken automatically before the delete runs, straight to the database. A running game server may not reflect the removal in-game until the map server restarts."}
      </div>
      <div className="confirm-modal-actions">
        <button onClick={onClose}>Cancel</button>
        <button className="danger" onClick={() => onConfirm(mode)}>Delete</button>
      </div>
    </section>
  </div>;
}
