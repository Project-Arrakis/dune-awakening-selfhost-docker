import { useEffect, useRef, useState } from "react";
import { serverApi } from "../../api/server";
import { type Task } from "../../api/setup";
import { worldDataApi } from "../../api/worldData";
import { DataTable } from "../../components/common/DataTable";
import { loadFullCatalog, type CatalogItem } from "../../components/common/ItemCatalog";
import { confirmLargeQuantities } from "../../components/common/itemGiveRules";
import { useItemGiveForm } from "../../components/common/useItemGiveForm";

type ConfirmAction = (message: string, options?: { title?: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean; details?: { label: string; value: string; tone?: "accent" | "success" | "danger" }[] }) => Promise<boolean>;

type StoragePanelProps = {
  onError: (text: string) => void;
  confirmAction: ConfirmAction;
  formatMutationResult: (result: unknown) => string;
  waitForTask: (task: Task) => Promise<Task>;
};

export function StoragePanel({ onError, confirmAction, formatMutationResult, waitForTask }: StoragePanelProps) {
  const [rows, setRows] = useState<Record<string, unknown>[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Record<string, unknown> | null>(null);
  const [items, setItems] = useState<Record<string, unknown>[]>([]);
  // The typed item name stays free text (a name or an id). The shared form resolves it against the item
  // table for its stack size; choosing another name puts the quantity back to the default (#1580).
  const [itemName, setItemName] = useState("");
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  // Give and Fill share one quantity box; like every other give form it starts at 1 (a typed 100 would
  // otherwise be a hundred swords). The item table can arrive after a name was typed, so the stack size is
  // looked up again from the latest table when the request is made.
  const catalogRef = useRef<CatalogItem[]>([]);
  catalogRef.current = catalog;
  const openContainerId = useRef("");
  const form = useItemGiveForm();
  const quantityText = form.quantity;
  const [canGiveItem, setCanGiveItem] = useState(false);
  const [canFillItem, setCanFillItem] = useState(false);
  const [storageResult, setStorageResult] = useState("");
  const [storageResultIsError, setStorageResultIsError] = useState(false);
  const [restartStatus, setRestartStatus] = useState("");
  const [restartRunning, setRestartRunning] = useState(false);

  async function load() {
    onError("");
    setLoading(true);
    try {
      const result = await worldDataApi.storage();
      setRows(result.rows || []);
      setCanGiveItem(Boolean(result.capabilities?.storageGiveItem));
      setCanFillItem(Boolean(result.capabilities?.storageFillItem));
      setStorageResult("");
      setStorageResultIsError(false);
      if (!result.capabilities?.storageGiveItem && !result.capabilities?.storageFillItem) {
        setStorageResult("Storage operations require compatible dune.inventories and dune.items tables.");
      }
    } catch (error) {
      setStorageResult(error instanceof Error ? error.message : String(error));
      setStorageResultIsError(true);
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }

  function typeItemName(text: string) {
    const key = text.trim().toLowerCase();
    const match = key ? catalog.find((item) => item.name.toLowerCase() === key || item.id.toLowerCase() === key) : undefined;
    setItemName(text);
    form.setItem(match ?? (key ? { id: text.trim(), name: text.trim() } : null));
  }

  async function open(row: Record<string, unknown>) {
    // Another container: nothing typed for the previous one carries over.
    setItemName("");
    form.reset();
    const id = String(row.id);
    openContainerId.current = id;
    setSelected(row);
    void loadFullCatalog().then(setCatalog).catch(() => undefined);
    // A list that arrives after another container was opened must not replace the newer one.
    const loaded = (await worldDataApi.storageItems(id)).rows || [];
    if (openContainerId.current === id) setItems(loaded);
  }

  // Give and Fill: one request at a time (also while a confirmation is open). The form goes back to its
  // defaults only when the request succeeded, and the values stay after a failure.
  async function sendStorageRequest(kind: "give" | "fill") {
    if (!selected || form.quantityValue === null) return;
    const quantity = form.quantityValue;
    const typedName = itemName.trim().toLowerCase();
    const known = typedName ? catalogRef.current.find((row) => row.name.toLowerCase() === typedName || row.id.toLowerCase() === typedName) : undefined;
    const stackSize = known?.stackSize ?? form.item?.stackSize;
    const containerId = String(selected.id);
    await form.submit(async (isCurrent) => {
      onError("");
      let sent = false;
      try {
        if (!(await confirmLargeQuantities(confirmAction, [{ name: itemName, quantity, stackSize }], kind === "give" ? "Give" : "Fill"))) return false;
        const question = kind === "give"
          ? `Give ${quantity} x ${itemName} to storage ${containerId}?`
          : `Fill container ${containerId} with ${quantity} x ${itemName}? Only refined resources and components are allowed.`;
        if (!(await confirmAction(question))) return false;
        // What the row says the container is (a placeable chest or a vehicle) is sent as `expect`, so the server refuses, before
        // anything is written, an id that has since become something else.
        const expected = selected.type === "placeable" || selected.type === "vehicle" ? selected.type : undefined;
        const body = { itemName, quantity, confirmation: kind === "give" ? "GIVE ITEM TO STORAGE" : "FILL ITEM TO STORAGE" };
        const send = kind === "give" ? worldDataApi.storageGiveItem : worldDataApi.storageFillItem;
        const response = await (expected ? send(containerId, body, expected) : send(containerId, body));
        setStorageResult(formatMutationResult(response));
        setStorageResultIsError(false);
        // A container that refuses the item type answers 200 with nothing written: the form keeps its values for another try.
        const outcome = response.result as { skippedNotAccepted?: unknown[]; given?: unknown } | undefined;
        if (outcome?.skippedNotAccepted?.length || outcome?.given === 0) return false;
        sent = true;
        // The request is done: the name box starts over (the shared form resets the quantity) even if the list refresh below fails.
        if (isCurrent()) setItemName("");
        const refreshed = (await worldDataApi.storageItems(containerId)).rows || [];
        if (openContainerId.current === containerId) setItems(refreshed);
        return true;
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        setStorageResult(text);
        setStorageResultIsError(true);
        onError(text);
        return sent;
      }
    });
  }

  function giveStorageItem() {
    return sendStorageRequest("give");
  }

  function fillStorageItem() {
    return sendStorageRequest("fill");
  }

  async function applyRestart() {
    onError("");
    try {
      if (!(await confirmAction("Restart the Survival server to apply pending fills? All connected players will be disconnected for a few minutes.", { title: "Restart Survival Server", confirmLabel: "Restart Survival", danger: true }))) return;
      setRestartRunning(true);
      setRestartStatus("Restarting the Survival server...");
      const dispatched = await serverApi.restartService("survival");
      // restartService() may queue the restart instead of dispatching it
      // immediately (the restart-queue/gating feature merged from upstream
      // during #279's reconciliation) -- .task is only present for an
      // immediate dispatch. This button does not yet use restartGate/
      // runGatedRestart the way Server Control's/Services'/Bases' restart
      // actions do (see restartQueueGuard.ts), so a queued response is
      // surfaced as a status message rather than the full gating dialog
      // those panels show. Tracked as a follow-up to give this button the
      // same restartGate treatment.
      if (!dispatched.task) {
        setRestartRunning(false);
        setRestartStatus(dispatched.queued
          ? "Restart was queued instead of applied immediately (players are currently online). Check the Server Control tab to manage the queued restart."
          : "Restart could not be dispatched. Check the Server Control tab for details.");
        return;
      }
      const final = await waitForTask(dispatched.task);
      setRestartRunning(false);
      if (final.status === "succeeded") {
        setRestartStatus("Restart completed. Container fills are now visible in-game.");
      } else if (final.status === "failed") {
        setRestartStatus(`Restart failed: ${final.errorMessage || final.progressMessage || "check the task log for details."}`);
      } else {
        setRestartStatus("Restart is still running. Check the Server Control tab for the latest status.");
      }
    } catch (error) {
      setRestartRunning(false);
      const text = error instanceof Error ? error.message : String(error);
      setRestartStatus(text);
      onError(text);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  return <section className="panel"><div className="panel-title"><h2>Storage</h2><button onClick={() => void load()}>Refresh Storage</button><button disabled={restartRunning} onClick={() => void applyRestart()}>Apply Fills (Restart Survival)</button></div>{storageResultIsError && <p className="danger-note">{storageResult}</p>}{!storageResultIsError && storageResult && <p className="info-note">{storageResult}</p>}{restartStatus && <p className="info-note">{restartStatus}</p>}<p className="info-note">Fills become visible in-game after the Survival server restarts; the restart disconnects players for a few minutes.</p>{loading ? <p className="info-note"><span className="spinner" aria-hidden="true" /> Loading storage containers...</p> : <DataTable tableClassName="storage-table" rows={rows} onRowClick={open} />}{selected && <section className="drawer"><h3>Storage {String(selected.id)}</h3><div className="action-row"><a className="button-link" href={worldDataApi.storageExportUrl(String(selected.id))}>Export JSON</a><input value={itemName} onChange={(event) => typeItemName(event.target.value)} placeholder="Item name or ID" /><input value={quantityText} onChange={(event) => form.setQuantity(event.target.value)} className="small-input" type="number" min={1} max={1000000} step={1} aria-invalid={form.quantityError !== ""} placeholder="Qty" /><button disabled={!canGiveItem || restartRunning || form.submitting || form.quantityValue === null} onClick={() => void giveStorageItem()} title={!canGiveItem ? "Storage give-item schema not detected" : ""}>Give Item</button><button disabled={!canFillItem || restartRunning || form.submitting || form.quantityValue === null} onClick={() => void fillStorageItem()} title={!canFillItem ? "Storage fill-item schema not detected" : ""}>Fill Container</button></div>{form.quantityError && <p className="danger-note" role="alert">{form.quantityError}</p>}<p className="info-note">Fill Container accepts refined resources and components only, respecting slot and volume limits.</p><DataTable rows={items} /></section>}</section>;
}
