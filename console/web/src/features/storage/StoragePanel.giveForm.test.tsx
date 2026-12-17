import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { adminApi } from "../../api/admin";
import { worldDataApi } from "../../api/worldData";
import { StoragePanel } from "./StoragePanel";

vi.mock("../../api/server", () => ({ serverApi: { restartService: vi.fn() } }));
vi.mock("../../api/worldData", () => ({
  worldDataApi: {
    storage: vi.fn(),
    storageItems: vi.fn(),
    storageGiveItem: vi.fn(),
    storageFillItem: vi.fn(),
    storageExportUrl: vi.fn(() => "/export")
  }
}));
vi.mock("../../api/admin", () => ({ adminApi: { itemCatalog: vi.fn() } }));

type Confirm = (message: string, options?: Record<string, unknown>) => Promise<boolean>;
const confirmAction = vi.fn<Confirm>();
const onError = vi.fn();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

async function openContainer(label = "Dev-1") {
  fireEvent.click(await screen.findByText(label));
  await screen.findByPlaceholderText("Item name or ID");
  // The item table loads in the background; give it a moment so a typed name can be matched.
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

const nameInput = () => screen.getByPlaceholderText("Item name or ID") as HTMLInputElement;
const quantityInput = () => screen.getByPlaceholderText("Qty") as HTMLInputElement;
const giveButton = () => screen.getByRole("button", { name: "Give Item" }) as HTMLButtonElement;
const fillButton = () => screen.getByRole("button", { name: "Fill Container" }) as HTMLButtonElement;
const typeName = (value: string) => fireEvent.change(nameInput(), { target: { value } });
const typeQuantity = (value: string) => fireEvent.change(quantityInput(), { target: { value } });
const largeAsks = () => confirmAction.mock.calls.filter((call) => call[1]?.title === "Confirm Large Quantity");

beforeEach(() => {
  vi.clearAllMocks();
  confirmAction.mockReset();
  confirmAction.mockResolvedValue(true);
  vi.mocked(adminApi.itemCatalog).mockResolvedValue({
    rows: [
      { id: "CopperIngot", itemId: "CopperIngot", name: "Copper Ingot", category: "resource", source: "Resources", stackSize: 500 },
      { id: "Sword", itemId: "Sword", name: "Sword", category: "weapons", source: "Weapons", stackSize: 1 }
    ]
  } as never);
  vi.mocked(worldDataApi.storage).mockResolvedValue({
    rows: [{ id: 105, actor_name: "Dev-1" }, { id: 106, actor_name: "Dev-2" }],
    capabilities: { storageGiveItem: true, storageFillItem: true }
  });
  vi.mocked(worldDataApi.storageItems).mockResolvedValue({ rows: [], capabilities: {} });
  vi.mocked(worldDataApi.storageGiveItem).mockReset();
  vi.mocked(worldDataApi.storageFillItem).mockReset();
});

function renderPanel() {
  render(<StoragePanel onError={onError} confirmAction={confirmAction} formatMutationResult={() => "done"} waitForTask={async (task) => task} />);
}

describe("Storage give and fill form (issue 1580)", () => {
  it("choosing another item name puts the quantity back to the default of 1", async () => {
    renderPanel();
    await openContainer();
    typeName("Copper Ingot");
    typeQuantity("40");
    expect(quantityInput().value).toBe("40");
    typeName("Sword");
    expect(quantityInput().value).toBe("1");
  });

  it("goes back to the defaults after a successful give and keeps the values after a failed one", async () => {
    vi.mocked(worldDataApi.storageGiveItem).mockRejectedValueOnce(new Error("database is unreachable")).mockResolvedValueOnce({ supported: true });
    renderPanel();
    await openContainer();
    typeName("Copper Ingot");
    typeQuantity("40");
    fireEvent.click(giveButton());
    await waitFor(() => expect(onError).toHaveBeenCalledWith("database is unreachable"));
    await waitFor(() => expect(giveButton().disabled).toBe(false));
    expect(nameInput().value).toBe("Copper Ingot");
    expect(quantityInput().value).toBe("40");
    fireEvent.click(giveButton());
    await waitFor(() => expect(worldDataApi.storageGiveItem).toHaveBeenCalledTimes(2));
    expect(vi.mocked(worldDataApi.storageGiveItem).mock.calls[1][1]).toMatchObject({ itemName: "Copper Ingot", quantity: 40 });
    await waitFor(() => expect(nameInput().value).toBe(""));
    expect(quantityInput().value).toBe("1");
  });

  it("keeps the values when the container refused the item and nothing was written", async () => {
    vi.mocked(worldDataApi.storageGiveItem).mockResolvedValueOnce({ supported: true, result: { ok: true, given: 0, skippedNotAccepted: [{ templateId: "CopperIngot" }] } } as never);
    vi.mocked(worldDataApi.storageFillItem).mockResolvedValueOnce({ supported: true, result: { ok: true, given: 0, skippedNotAccepted: [{ templateId: "CopperIngot" }] } } as never);
    renderPanel();
    await openContainer();
    typeName("Copper Ingot");
    typeQuantity("40");
    fireEvent.click(giveButton());
    await waitFor(() => expect(worldDataApi.storageGiveItem).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(giveButton().disabled).toBe(false));
    expect(nameInput().value).toBe("Copper Ingot");
    expect(quantityInput().value).toBe("40");
    fireEvent.click(fillButton());
    await waitFor(() => expect(worldDataApi.storageFillItem).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fillButton().disabled).toBe(false));
    expect(nameInput().value).toBe("Copper Ingot");
    expect(quantityInput().value).toBe("40");
  });

  it("goes back to the defaults after a successful fill and keeps the values after a failed one", async () => {
    vi.mocked(worldDataApi.storageFillItem).mockRejectedValueOnce(new Error("storage is full")).mockResolvedValueOnce({ supported: true });
    renderPanel();
    await openContainer();
    typeName("Copper Ingot");
    typeQuantity("40");
    fireEvent.click(fillButton());
    await waitFor(() => expect(onError).toHaveBeenCalledWith("storage is full"));
    await waitFor(() => expect(fillButton().disabled).toBe(false));
    expect(nameInput().value).toBe("Copper Ingot");
    expect(quantityInput().value).toBe("40");
    fireEvent.click(fillButton());
    await waitFor(() => expect(worldDataApi.storageFillItem).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(nameInput().value).toBe(""));
    expect(quantityInput().value).toBe("1");
  });

  it("still resets the form when the list refresh after a successful give fails", async () => {
    vi.mocked(worldDataApi.storageGiveItem).mockResolvedValue({ supported: true });
    renderPanel();
    await openContainer();
    typeName("Copper Ingot");
    typeQuantity("40");
    vi.mocked(worldDataApi.storageItems).mockRejectedValueOnce(new Error("refresh failed"));
    fireEvent.click(giveButton());
    await waitFor(() => expect(onError).toHaveBeenCalledWith("refresh failed"));
    await waitFor(() => expect(nameInput().value).toBe(""));
    expect(quantityInput().value).toBe("1");
  });

  it("asks first above the stack size, names the item and the count, and sends nothing until confirmed", async () => {
    vi.mocked(worldDataApi.storageGiveItem).mockResolvedValue({ supported: true });
    renderPanel();
    await openContainer();
    typeName("Copper Ingot");
    typeQuantity("501");
    const answer = deferred<boolean>();
    confirmAction.mockImplementationOnce(() => answer.promise);
    fireEvent.click(giveButton());
    await waitFor(() => expect(largeAsks()).toHaveLength(1));
    expect(largeAsks()[0][0]).toContain("Copper Ingot");
    expect(largeAsks()[0][0]).toContain("501");
    expect(worldDataApi.storageGiveItem).not.toHaveBeenCalled();
    answer.resolve(true);
    await waitFor(() => expect(worldDataApi.storageGiveItem).toHaveBeenCalledTimes(1));
    expect(vi.mocked(worldDataApi.storageGiveItem).mock.calls[0][1]).toMatchObject({ itemName: "Copper Ingot", quantity: 501 });
  });

  it("keeps the values and sends nothing when the large amount is declined", async () => {
    renderPanel();
    await openContainer();
    typeName("Sword");
    typeQuantity("2");
    confirmAction.mockImplementationOnce(async () => false);
    fireEvent.click(fillButton());
    await waitFor(() => expect(largeAsks()).toHaveLength(1));
    await waitFor(() => expect(fillButton().disabled).toBe(false));
    expect(worldDataApi.storageFillItem).not.toHaveBeenCalled();
    expect(nameInput().value).toBe("Sword");
    expect(quantityInput().value).toBe("2");
  });

  it("uses 1000 as the limit for a name the item table does not know", async () => {
    vi.mocked(worldDataApi.storageGiveItem).mockResolvedValue({ supported: true });
    renderPanel();
    await openContainer();
    typeName("Some Unlisted Thing");
    typeQuantity("1000");
    fireEvent.click(giveButton());
    await waitFor(() => expect(worldDataApi.storageGiveItem).toHaveBeenCalledTimes(1));
    expect(largeAsks()).toHaveLength(0);
    await waitFor(() => expect(nameInput().value).toBe(""));
    typeName("Some Unlisted Thing");
    typeQuantity("1001");
    confirmAction.mockImplementationOnce(async () => false);
    fireEvent.click(giveButton());
    await waitFor(() => expect(largeAsks()).toHaveLength(1));
    expect(largeAsks()[0][0]).toContain("1,001");
  });

  it.each(["0", "-3", "1.5", ""])("does not send quantity %j and shows why", async (value) => {
    renderPanel();
    await openContainer();
    typeName("Copper Ingot");
    typeQuantity(value);
    expect(giveButton().disabled).toBe(true);
    expect(fillButton().disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toMatch(/quantity/i);
    expect(quantityInput().value).toBe(value);
    expect(worldDataApi.storageGiveItem).not.toHaveBeenCalled();
    expect(worldDataApi.storageFillItem).not.toHaveBeenCalled();
  });

  it("sends once when the button is clicked twice while the request is running", async () => {
    const gate = deferred<{ supported: boolean }>();
    vi.mocked(worldDataApi.storageGiveItem).mockReturnValue(gate.promise);
    renderPanel();
    await openContainer();
    typeName("Copper Ingot");
    typeQuantity("40");
    fireEvent.click(giveButton());
    fireEvent.click(giveButton());
    await waitFor(() => expect(worldDataApi.storageGiveItem).toHaveBeenCalledTimes(1));
    expect(giveButton().disabled).toBe(true);
    expect(fillButton().disabled).toBe(true);
    gate.resolve({ supported: true });
    await waitFor(() => expect(nameInput().value).toBe(""));
    expect(worldDataApi.storageGiveItem).toHaveBeenCalledTimes(1);
  });

  it("starts from the defaults when another container is opened", async () => {
    renderPanel();
    await openContainer("Dev-1");
    typeName("Copper Ingot");
    typeQuantity("40");
    fireEvent.click(screen.getByText("Dev-2"));
    await waitFor(() => expect(screen.getByText("Storage 106")).toBeTruthy());
    expect(nameInput().value).toBe("");
    expect(quantityInput().value).toBe("1");
  });

  it("starts a non-stackable item at quantity 1, not 100", async () => {
    renderPanel();
    await openContainer();
    typeName("Sword");
    expect(quantityInput().value).toBe("1");
  });

  it("asks first even when the item table finished loading after the name was typed", async () => {
    vi.mocked(worldDataApi.storageGiveItem).mockResolvedValue({ supported: true });
    renderPanel();
    fireEvent.click(await screen.findByText("Dev-1"));
    // Typed in the same tick as the click: the item table has not been delivered to the panel yet.
    typeName("Sword");
    typeQuantity("2");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    confirmAction.mockImplementationOnce(async () => false);
    fireEvent.click(giveButton());
    await waitFor(() => expect(largeAsks()).toHaveLength(1));
    expect(largeAsks()[0][0]).toContain("Sword");
    expect(worldDataApi.storageGiveItem).not.toHaveBeenCalled();
  });

  it("keeps the next item the user typed while the first request was still running", async () => {
    const gate = deferred<{ supported: boolean }>();
    vi.mocked(worldDataApi.storageGiveItem).mockReturnValue(gate.promise);
    renderPanel();
    await openContainer();
    typeName("Copper Ingot");
    typeQuantity("40");
    fireEvent.click(giveButton());
    await waitFor(() => expect(worldDataApi.storageGiveItem).toHaveBeenCalledTimes(1));
    typeName("Sword");
    typeQuantity("1");
    gate.resolve({ supported: true });
    await waitFor(() => expect(giveButton().disabled).toBe(false));
    expect(nameInput().value).toBe("Sword");
    expect(quantityInput().value).toBe("1");
  });

  it("does not show a list that finished loading for a container that is no longer open", async () => {
    let finishFirst: (value: never) => void = () => {};
    vi.mocked(worldDataApi.storageItems).mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve as never; }));
    renderPanel();
    fireEvent.click(await screen.findByText("Dev-1"));
    vi.mocked(worldDataApi.storageItems).mockResolvedValueOnce({ rows: [{ template_id: "SecondContainerItem" }], capabilities: {} } as never);
    fireEvent.click(await screen.findByText("Dev-2"));
    await screen.findByText("SecondContainerItem");
    finishFirst({ rows: [{ template_id: "FirstContainerItem" }], capabilities: {} } as never);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.queryByText("FirstContainerItem")).toBeNull();
    expect(screen.getByText("SecondContainerItem")).toBeTruthy();
  });
});

describe("Storage give and fill name the kind of container the row shows (fork issue #1738)", () => {
  it("sends the row's kind as expect, and nothing when the row has no kind", async () => {
    vi.mocked(worldDataApi.storage).mockResolvedValue({
      rows: [{ id: 105, actor_name: "Dev-1", type: "placeable" }, { id: 106, actor_name: "Dev-2", type: "vehicle" }, { id: 107, actor_name: "Dev-3" }],
      capabilities: { storageGiveItem: true, storageFillItem: true }
    });
    vi.mocked(worldDataApi.storageGiveItem).mockResolvedValue({ supported: true, result: { ok: true, given: 1 } });
    vi.mocked(worldDataApi.storageFillItem).mockResolvedValue({ supported: true, result: { ok: true, given: 1 } });
    renderPanel();
    await openContainer("Dev-2");
    typeName("Copper Ingot");
    fireEvent.click(giveButton());
    await waitFor(() => expect(worldDataApi.storageGiveItem).toHaveBeenCalledTimes(1));
    expect(vi.mocked(worldDataApi.storageGiveItem).mock.calls[0]).toEqual(["106", { itemName: "Copper Ingot", quantity: 1, confirmation: "GIVE ITEM TO STORAGE" }, "vehicle"]);
    fireEvent.click(fillButton());
    await waitFor(() => expect(worldDataApi.storageFillItem).toHaveBeenCalledTimes(1));
    expect(vi.mocked(worldDataApi.storageFillItem).mock.calls[0][2]).toBe("vehicle");
  });

  it("a row without a kind is sent without expect", async () => {
    vi.mocked(worldDataApi.storage).mockResolvedValue({ rows: [{ id: 107, actor_name: "Dev-3" }], capabilities: { storageGiveItem: true, storageFillItem: true } });
    vi.mocked(worldDataApi.storageGiveItem).mockResolvedValue({ supported: true, result: { ok: true, given: 1 } });
    renderPanel();
    await openContainer("Dev-3");
    typeName("Copper Ingot");
    fireEvent.click(giveButton());
    await waitFor(() => expect(worldDataApi.storageGiveItem).toHaveBeenCalledTimes(1));
    expect(vi.mocked(worldDataApi.storageGiveItem).mock.calls[0]).toHaveLength(2);
  });
});
