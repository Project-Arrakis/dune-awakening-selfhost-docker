import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api/client";
import { mapsApi } from "../../api/maps";
import { MapsPanel } from "./MapsPanel";

vi.mock("../../api/maps", () => ({
  mapsApi: new Proxy({} as Record<string, unknown>, {
    get: (target, prop: string) => {
      if (!target[prop]) {
        target[prop] = vi.fn().mockResolvedValue({
          stdout: "", exitCode: 0, rows: [], placements: [], tradeCenters: [], partitions: [], fields: [],
          partition: [], game: [], engine: [], global: [], capabilities: {}, values: {}, sampledAt: ""
        });
      }
      return target[prop];
    }
  })
}));
vi.mock("../../api/setup", () => ({ setupApi: new Proxy({} as Record<string, unknown>, {
  get: (target, prop: string) => {
    if (!target[prop]) target[prop] = vi.fn().mockResolvedValue({});
    return target[prop];
  }
}) }));

const api = mapsApi as unknown as Record<string, ReturnType<typeof vi.fn>>;
const MAPS = JSON.stringify({ maps: [
  { map: "Survival_1", status: "Ready", mode: "Core Map", memory: "12 GB", partitionId: "" },
  { map: "DeepDesert_1", status: "Ready", mode: "Always On", memory: "8 GB", partitionId: "" }
] });
const SERVERS = [
  "1 | Survival_1 | 0 | | server1 | 7777 | 7888 | true | true",
  "31 | Survival_1 | 1 | | server2 | 7778 | 7889 | true | true",
  "8 | DeepDesert_1 | 0 | | server3 | 7779 | 7890 | true | true",
  "9 | DeepDesert_1 | 1 | | server4 | 7780 | 7891 | true | true"
].join("\n");
const SIETCHES = [
  "DIMENSION  DISPLAY NAME                     PASSWORD",
  "0          Hagga Basin                      (unset)",
  "1          Sietch Abbir                     (unset)"
].join("\n");
const task = (status: string, lines: string[] = []) => ({ id: "task-1", status, logLines: lines.map((line) => ({ line })) });

function renderPanel(outcome = task("succeeded")) {
  localStorage.removeItem("arrakis.mapsTab");
  sessionStorage.clear();
  localStorage.setItem("arrakis.mapsOpenGroups", JSON.stringify(["core", "worlds", "hubs", "dungeons", "story", "dlc", "ecolab", "overland", "events"]));
  const props = {
    onError: vi.fn(),
    confirmAction: vi.fn().mockResolvedValue(true),
    confirmSettingsRestart: vi.fn().mockResolvedValue("immediate"),
    waitForTaskWithUpdates: vi.fn().mockResolvedValue(outcome),
    taskTechnicalDetails: (done: { logLines?: { line: string }[] }) => (done.logLines || []).map((line) => line.line).join("\n"),
    restartGate: vi.fn().mockResolvedValue("immediate")
  };
  render(<MapsPanel {...props as unknown as Parameters<typeof MapsPanel>[0]} />);
  return props;
}

async function editMap(name: RegExp) {
  const row = await waitFor(() => {
    const found = [...document.querySelectorAll("tr")].find((node) => node.querySelector("td.actions-column")
      && !node.querySelector(".sietch-child-meta") && name.test(node.querySelector("td")?.textContent || ""));
    expect(found).toBeTruthy();
    return found as HTMLElement;
  });
  fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
}
async function chooseLayout(count: string) {
  await editMap(/Deep Desert/);
  fireEvent.click(await screen.findByRole("radio", { name: (name) => name.startsWith(count) }));
  fireEvent.click(screen.getByRole("button", { name: "Apply Layout" }));
}
async function chooseSietches(count: string) {
  await editMap(/Hagga Basin|Survival_1/);
  fireEvent.change(screen.getByLabelText("Active Sietches"), { target: { value: count } });
  fireEvent.click(screen.getByRole("button", { name: "Save Map Settings" }));
}

beforeEach(() => {
  vi.clearAllMocks();
  api.status.mockResolvedValue({ maps: { stdout: MAPS }, services: { stdout: SERVERS }, readiness: { stdout: "" } });
  api.sietchDimensions.mockImplementation((_map?: string, ids?: boolean) => Promise.resolve({ stdout: ids ? "1\n31\n" : SIETCHES, exitCode: 0 }));
  api.combatState.mockResolvedValue({ partitions: [{ partitionId: "8", configuredState: "PVE" }, { partitionId: "9", configuredState: "PVP" }] });
  api.updateSietches.mockResolvedValue({ task: task("running") });
  api.updateDeepdesert.mockResolvedValue({ task: task("running") });
  api.removalPreview.mockResolvedValue({ map: "DeepDesert_1", online: 0, copies: [{ copy: 1, read: true, count: 13, things: [{ kind: "vehicles", count: 13 }] }], confirm: "1:13" });
});

describe("removing copies on the Maps page", () => {
  it("sends what was confirmed with a smaller Deep Desert layout", async () => {
    const props = renderPanel();
    await chooseLayout("1");
    const dialog = await screen.findByRole("dialog", { name: "Remove Deep Desert Instances?" });
    await within(dialog).findByText("Instance 2");
    expect(dialog).toHaveTextContent("The one that stays is PvE.");
    expect(api.removalPreview).toHaveBeenCalledWith("DeepDesert_1", 1);
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove and Apply Layout" }));
    await waitFor(() => expect(api.updateDeepdesert).toHaveBeenCalledWith(expect.objectContaining({ instances: 1, singleRole: "pve", fromInstances: 2, abandonPlayerThings: "1:13" })));
    expect(props.confirmAction).not.toHaveBeenCalled();
  });

  it("names the backup when the removal is done", async () => {
    renderPanel(task("succeeded", ["Backup made and checked: runtime/backups/db/sample-1.backup"]));
    await chooseLayout("1");
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog).findByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove and Apply Layout" }));
    await screen.findByText(/^The database was backed up first: sample-1\.backup\. You can restore it on the Backups page\./);
  });

  it("keeps the reason of a refusal on screen until it is dismissed", async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    renderPanel(task("failed", ["Refused: a database restore is running.", "Nothing was removed."]));
    await chooseLayout("1");
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog).findByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove and Apply Layout" }));
    const card = (await screen.findByText("Nothing was removed. The reason is in the technical details.")).closest(".home-task-result") as HTMLElement;
    expect(card.classList.contains("result-persistent")).toBe(true);
    expect(card.querySelector("details pre")?.textContent).toMatch(/restore is running/);
    expect(scrolled.mock.contexts).toContain(card);
    fireEvent.click(within(card).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByText(/Nothing was removed/)).toBeNull());
  });

  it("says that players are online, and the card stays", async () => {
    renderPanel(task("failed", ["Making a database backup first...", "Refused: 2 players are online in the Deep Desert, and all its instances have to be empty for this.", "Nothing was removed."]));
    await chooseLayout("1");
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog).findByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove and Apply Layout" }));
    const card = (await screen.findByText(/^Nothing was removed, because 2 players are online there/)).closest(".home-task-result") as HTMLElement;
    expect(card.classList.contains("result-persistent")).toBe(true);
    within(card).getByRole("button", { name: "Dismiss" });
  });

  it("says what a running removal does: first the backup, then the removal", async () => {
    const props = renderPanel();
    let finish: (value: unknown) => void = () => undefined;
    let update: (value: unknown) => void = () => undefined;
    props.waitForTaskWithUpdates.mockImplementation((_task: unknown, onUpdate: (value: unknown) => void) => {
      update = onUpdate;
      return new Promise((resolve) => { finish = resolve; });
    });
    await chooseLayout("1");
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog).findByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove and Apply Layout" }));
    await waitFor(() => expect(props.waitForTaskWithUpdates).toHaveBeenCalled());
    act(() => update(task("running", ["Making a database backup first..."])));
    await screen.findByText(/^Making a database backup\. .*Nothing is removed until it is done\.$/);
    act(() => update(task("running", ["Making a database backup first...", "Backup made and checked: a.backup"])));
    await screen.findByText("The database backup is made. Now the removal is running.");
    await act(async () => finish(task("succeeded", ["Backup made and checked: a.backup"])));
    await screen.findByText(/^The database was backed up first: a\.backup\./);
  });

  it("names the backup after a save with several steps", async () => {
    api.removalPreview.mockResolvedValue({ map: "Survival_1", online: 0, copies: [{ copy: 1, read: true, count: 0, things: [] }], confirm: "" });
    const props = renderPanel();
    props.waitForTaskWithUpdates.mockResolvedValueOnce(task("succeeded", ["Backup made and checked: runtime/backups/db/sample-2.backup"]))
      .mockResolvedValue(task("succeeded", ["Saved."]));
    api.saveMapSettings.mockResolvedValue({ task: task("running") });
    await editMap(/Hagga Basin|Survival_1/);
    fireEvent.change(screen.getByLabelText("Active Sietches"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Memory"), { target: { value: "16" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Map Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Sietches?" });
    await within(dialog).findByText("Players have nothing here.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove and Save" }));
    await screen.findByText(/The database was backed up first: sample-2\.backup\./);
    expect(api.saveMapSettings).toHaveBeenCalled();
  });

  it("changes nothing when the removal is cancelled", async () => {
    renderPanel();
    await chooseLayout("1");
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.updateDeepdesert).not.toHaveBeenCalled();
  });

  it("adds an instance as before, without the check", async () => {
    api.removalPreview.mockRejectedValue(new ApiError("Not found", 404));
    const props = renderPanel();
    await chooseLayout("3");
    await waitFor(() => expect(api.updateDeepdesert).toHaveBeenCalledWith(expect.objectContaining({ instances: 3 })));
    expect(api.updateDeepdesert.mock.calls[0][0]).not.toHaveProperty("abandonPlayerThings");
    expect(props.confirmAction).toHaveBeenCalledTimes(1);
    expect(api.removalPreview).not.toHaveBeenCalled();
  });

  it("blocks a removal while the server does not know the check", async () => {
    api.removalPreview.mockRejectedValue(new ApiError("Not found", 404));
    renderPanel();
    await chooseSietches("1");
    const dialog = await screen.findByRole("dialog", { name: "Remove Sietches?" });
    await within(dialog).findByText("The Console is still being updated.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.updateSietches).not.toHaveBeenCalled();
  });

  it("removes sietches before it saves anything else, and stops there when it is refused", async () => {
    api.removalPreview.mockResolvedValue({ map: "Survival_1", online: 0, copies: [{ copy: 1, read: true, count: 2, things: [{ kind: "buildings", count: 2 }] }], confirm: "1:2" });
    renderPanel(task("failed", ["Refused: 1 thing that may belong to players appeared in Hagga Basin copy 1 since the list was shown.", "Nothing was removed."]));
    await editMap(/Hagga Basin|Survival_1/);
    fireEvent.change(screen.getByLabelText("Active Sietches"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Memory"), { target: { value: "16" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Map Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Sietches?" });
    await within(dialog).findByText("Sietch Abbir");
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove and Save" }));
    await screen.findByText(/has changed since you looked/);
    expect(api.updateSietches.mock.calls.map(([body]) => body)).toEqual([expect.objectContaining({ action: "set-active", count: 1, abandonPlayerThings: "1:2" })]);
    expect(api.saveMapSettings).not.toHaveBeenCalled();
  });
});
