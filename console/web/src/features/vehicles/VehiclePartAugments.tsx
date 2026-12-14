import { useEffect, useState } from "react";
import { adminApi } from "../../api/admin";
import { ApiError } from "../../api/client";
import { playersApi } from "../../api/players";
import type { VehicleModule, VehicleRow } from "../../api/vehicles";
import { AugmentDropdown } from "../../components/common/AugmentDropdown";
import { ItemGradeSelect } from "../../components/common/ItemCatalog";
import { filterAugmentsForItem, formatAugmentOptions } from "../../lib/augmentEligibility";

type ConfirmAction = (message: string, options?: { title?: string; confirmLabel?: string; warning?: string; danger?: boolean; details?: { label: string; value: string; tone?: "accent" | "success" | "danger" }[] }) => Promise<boolean>;

type CatalogAugment = { id: string; name: string };

// One catalog read serves every part on the page. Cleared on failure so the
// next open retries instead of keeping an empty list.
let augmentCatalogRequest: Promise<CatalogAugment[]> | null = null;

export function resetVehiclePartAugmentCatalogForTests() {
  augmentCatalogRequest = null;
}

function loadAugmentCatalog(): Promise<CatalogAugment[]> {
  if (!augmentCatalogRequest) {
    augmentCatalogRequest = adminApi.itemCatalog("", 10000).then((result) => (result.rows || [])
      .filter((item) => (item.category || "").toLowerCase().includes("augment") || (item.source || "").toLowerCase() === "augments")
      .map((item) => ({ id: item.itemId || item.id, name: item.name }))).catch(() => {
      augmentCatalogRequest = null;
      return [];
    });
  }
  return augmentCatalogRequest;
}

// A vehicle in these states belongs to the game's own travel or recovery
// logic; the server refuses an edit there, so the control says so up front.
const BLOCKED_STATES: Record<string, string> = {
  Travel: "This vehicle is In Transit, so its parts cannot be edited.",
  VehicleBackup: "This vehicle is in Vehicle Backup, so its parts cannot be edited.",
  VehicleRecovery: "This vehicle is Stored for Recovery, so its parts cannot be edited."
};

function readableAugment(id: string) {
  return id.replace(/^T\d+_Augment_(Vehicle_)?/i, "").replace(/([a-z])([A-Z0-9])/g, "$1 $2").replace(/_/g, " ").trim() || id;
}

export function VehiclePartAugments({ vehicle, module, confirmAction, onError, onSaved }: {
  vehicle: VehicleRow;
  module: VehicleModule;
  confirmAction: ConfirmAction;
  onError?: (text: string) => void;
  onSaved?: () => void;
}) {
  const installed = Array.isArray(module.augments) ? module.augments : [];
  const slots = Number(module.augmentSlots) || 2;
  const [catalog, setCatalog] = useState<CatalogAugment[]>([]);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>(installed);
  const [grade, setGrade] = useState("5");
  const [applying, setApplying] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let live = true;
    void loadAugmentCatalog().then((rows) => { if (live) setCatalog(rows); });
    return () => { live = false; };
  }, []);

  const catalogReady = catalog.length > 0;
  const ownerPlayerId = vehicle.ownerPlayerId ? String(vehicle.ownerPlayerId) : "";
  const blockedReason = BLOCKED_STATES[String(vehicle.lifecycle_state || "")]
    || (!ownerPlayerId ? "This vehicle has no owner on record, so its parts cannot be edited." : "")
    || (!catalogReady ? "The augment list is still loading." : "");
  const eligible = formatAugmentOptions(filterAugmentsForItem({ templateId: module.templateId, category: "", source: "" }, catalog), grade);
  // An installed augment the compatibility data does not list for this part must
  // stay selectable: the dropdown drops any selected id that has no option, which
  // would turn a save into a silent removal.
  const options = [...eligible, ...installed.filter((id) => !eligible.some((option) => option.id === id)).map((id) => ({ id, name: readableAugment(id) }))];
  const nameOf = (id: string) => catalog.find((entry) => entry.id === id)?.name || readableAugment(id);
  const unchanged = selected.length === installed.length && selected.every((id) => installed.includes(id));
  const vehicleLabel = String(vehicle.name || `vehicle ${vehicle.id}`);
  // A vehicle on a map is edited by stopping that map if it is running. The Console has no reliable count of the players
  // on a map, so the first warning names the map; the API then refuses until a running map's stop is acknowledged by
  // name, and only that refusal opens the second, dangerous confirmation. A stored or unloaded vehicle is on no map.
  const mapName = Number(vehicle.partition_id) > 0 ? String(vehicle.map || `partition ${vehicle.partition_id}`) : "";

  function openEditor() {
    setSelected(installed);
    setMessage("");
    setOpen(true);
  }

  async function apply() {
    if (blockedReason || unchanged || applying) return;
    setApplying(true);
    const removing = selected.length === 0;
    const confirmed = await confirmAction(
      removing ? `Remove every augment from this ${module.name}?` : `Set ${selected.length} augment(s) on this ${module.name}?`,
      {
        title: "Apply Augments",
        confirmLabel: "Apply",
        warning: mapName
          ? `The owner must be offline. A full backup is taken first. If ${mapName} is running it is stopped and started again, which disconnects every player on ${mapName} until it is back.`
          : "The owner must be offline. A full backup is taken first. The vehicle is on no map, so no map is stopped.",
        details: [
          { label: "Vehicle", value: vehicleLabel, tone: "accent" },
          { label: "Template", value: module.templateId, tone: "accent" },
          { label: "Aug. Grade", value: String(grade), tone: "accent" },
          { label: "Augments", value: selected.length ? selected.map(nameOf).join(", ") : "None", tone: removing ? "danger" : "success" }
        ]
      }
    );
    if (!confirmed) {
      setApplying(false);
      return;
    }
    setMessage("");
    try {
      const request = {
        vehicleId: String(vehicle.id),
        moduleId: String(module.moduleId),
        augments: selected,
        augmentQuality: Number(grade) || 1,
        confirmation: "APPLY AUGMENTS"
      };
      let response;
      try {
        response = await playersApi.augmentVehicleModule(ownerPlayerId, request);
      } catch (error) {
        // The API refuses to stop a running map unless the request names it. Only then is the operator asked, so a
        // vehicle whose map is not running (nothing to stop) is edited after the one confirmation above.
        const stopMap = error instanceof ApiError && error.body?.code === "map_stop_required" ? String(error.body.map || "") : "";
        if (!stopMap) throw error;
        const stopConfirmed = await confirmAction(
          `Stop ${stopMap} and disconnect every player on it?`,
          {
            title: "Disconnect Players",
            confirmLabel: `Stop ${stopMap} and apply`,
            danger: true,
            warning: `${stopMap} is running. Everyone playing on it is kicked while it restarts, which can take several minutes. The Console cannot tell you how many players are on it.`,
            details: [{ label: "Map", value: stopMap, tone: "danger" }]
          }
        );
        if (!stopConfirmed) return;
        response = await playersApi.augmentVehicleModule(ownerPlayerId, { ...request, acknowledgeMapStop: stopMap });
      }
      const text = String((response.result as { message?: string } | undefined)?.message || "");
      setMessage(text);
      setOpen(false);
      onSaved?.();
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      setMessage(text);
      onError?.(text);
    } finally {
      setApplying(false);
    }
  }

  return (
    <div className="vehicles-component-augments" onClick={(event) => event.stopPropagation()}>
      <span className="vehicles-component-meta">
        Augments: {installed.length ? installed.map(nameOf).join(", ") : "None"}
      </span>
      {!open && <button
        type="button"
        className="vehicles-component-augment-edit"
        title={blockedReason || `Edit augments on ${module.name}`}
        aria-label={blockedReason ? `Cannot edit augments on ${module.name}: ${blockedReason}` : `Edit augments on ${module.name} (${vehicleLabel})`}
        aria-disabled={blockedReason ? true : undefined}
        onClick={() => { if (!blockedReason) openEditor(); }}
      >+A</button>}
      {open && <div className="vehicles-component-augment-editor">
        <AugmentDropdown options={options} value={selected} maxSelected={slots} onChange={(next) => setSelected(next.slice(0, slots))} />
        <label className="vehicles-component-augment-grade">Aug. Grade
          <ItemGradeSelect value={grade} minGrade={1} onChange={setGrade} />
        </label>
        <div className="action-line">
          <button type="button" disabled={applying || unchanged} onClick={() => void apply()}>{applying ? "Applying..." : selected.length ? `Apply ${selected.length} Augment(s)` : "Remove All Augments"}</button>
          <button type="button" disabled={applying} onClick={() => setOpen(false)}>Cancel</button>
        </div>
      </div>}
      {message && <span className="vehicles-component-meta" role="status">{message}</span>}
    </div>
  );
}
