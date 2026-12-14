import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { adminApi } from "../../api/admin";
import { ApiError } from "../../api/client";
import { playersApi } from "../../api/players";
import type { VehicleModule, VehicleRow } from "../../api/vehicles";
import { VehiclePartAugments, resetVehiclePartAugmentCatalogForTests } from "./VehiclePartAugments";
import { VehicleTable } from "./VehicleTable";

vi.mock("../../api/admin", () => ({ adminApi: { itemCatalog: vi.fn() } }));
vi.mock("../../api/players", () => ({ playersApi: { augmentVehicleModule: vi.fn() } }));
vi.mock("../maps/instanceNames", () => ({ cachedInstanceNames: () => new Map(), resolveInstanceNames: () => Promise.resolve(new Map()) }));

const PSU = "OrnithopterMediumGenerator_PolarCap_6_Unique";
const AIR = "T6_Augment_Vehicle_AirHandling1";
const HEAT = "T6_Augment_Vehicle_HeatReduction1";
const GROUND = "T6_Augment_Vehicle_GroundHandling1";

const CATALOG = [AIR, HEAT, GROUND, "T6_Augment_Vehicle_Armor1"].map((id) => ({
  id, itemId: id, name: `Name of ${id.replace("T6_Augment_Vehicle_", "")}`, category: "augments", source: "augments"
}));

function psu(overrides: Partial<VehicleModule> = {}): VehicleModule {
  return {
    templateId: PSU, name: "Ornithopter PSU", condition: 90, maxCondition: 100, conditionPercent: 90,
    moduleId: "7001", augmentable: true, augmentSlots: 2, augments: [], ...overrides
  };
}

function vehicle(overrides: Partial<VehicleRow> = {}): VehicleRow {
  return {
    id: "5001", name: "Sihaya", type: "OrnithopterMedium", owner: "Duncan", shared_with: [],
    condition_percent: 90, current_fuel: 1, max_fuel: 2, fuel_percent: 50, map: "HaggaBasin", partition_id: 1,
    x: 1, y: 2, z: 3, lifecycle_state: "Default", ownerPlayerId: "1100", modules: [psu()], ...overrides
  } as VehicleRow;
}

function mount(options: { module?: VehicleModule; vehicle?: VehicleRow; confirm?: boolean } = {}) {
  const props = {
    vehicle: options.vehicle || vehicle(),
    module: options.module || psu(),
    confirmAction: vi.fn().mockResolvedValue(options.confirm ?? true),
    onError: vi.fn(),
    onSaved: vi.fn()
  };
  render(<VehiclePartAugments {...props} />);
  return props;
}

const editButton = () => screen.findByRole("button", { name: /Edit augments on Ornithopter PSU/ });

async function pick(name: string) {
  fireEvent.click(document.querySelector(".augment-dropdown-control") as HTMLElement);
  fireEvent.click(await screen.findByLabelText(new RegExp(name)));
}

beforeEach(() => {
  vi.clearAllMocks();
  resetVehiclePartAugmentCatalogForTests();
  vi.mocked(adminApi.itemCatalog).mockResolvedValue({ rows: CATALOG } as never);
  vi.mocked(playersApi.augmentVehicleModule).mockResolvedValue({ supported: true, result: { message: "Vehicle part augments were saved." } } as never);
});

describe("VehiclePartAugments", () => {
  it("lists the installed augments by name, or None", async () => {
    const { rerender } = render(<VehiclePartAugments vehicle={vehicle()} module={psu({ augments: [AIR, HEAT] })} confirmAction={vi.fn()} />);
    expect(await screen.findByText(/Augments: Name of AirHandling1, Name of HeatReduction1/)).toBeInTheDocument();
    rerender(<VehiclePartAugments vehicle={vehicle()} module={psu({ augments: [] })} confirmAction={vi.fn()} />);
    expect(screen.getByText("Augments: None")).toBeInTheDocument();
  });

  it("adds an augment beside the installed one and sends the complete list, grade and confirmation phrase to the owner", async () => {
    const props = mount({ module: psu({ augments: [AIR] }) });
    fireEvent.click(await editButton());
    await pick("Name of HeatReduction1");
    fireEvent.click(screen.getByRole("button", { name: "Apply 2 Augment(s)" }));
    await waitFor(() => expect(playersApi.augmentVehicleModule).toHaveBeenCalledTimes(1));
    expect(playersApi.augmentVehicleModule).toHaveBeenCalledWith("1100", {
      vehicleId: "5001", moduleId: "7001", augments: [AIR, HEAT], augmentQuality: 5, confirmation: "APPLY AUGMENTS"
    });
    // The API did not ask for a map stop, so one confirmation is all there is (see the map-stop tests below).
    expect(props.confirmAction).toHaveBeenCalledTimes(1);
    expect(props.confirmAction.mock.calls[0][1].details).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Vehicle", value: "Sihaya" }),
      expect.objectContaining({ label: "Augments", value: "Name of AirHandling1, Name of HeatReduction1" })
    ]));
    await waitFor(() => expect(props.onSaved).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("status")).toHaveTextContent("Vehicle part augments were saved.");
  });

  it("sends one request when Apply is clicked twice before the confirmation closes", async () => {
    let answer: (value: boolean) => void = () => undefined;
    const props = mount();
    props.confirmAction.mockReturnValue(new Promise<boolean>((resolve) => { answer = resolve; }));
    fireEvent.click(await editButton());
    await pick("Name of AirHandling1");
    const apply = screen.getByRole("button", { name: "Apply 1 Augment(s)" });
    fireEvent.click(apply);
    fireEvent.click(apply);
    answer(true);
    await waitFor(() => expect(playersApi.augmentVehicleModule).toHaveBeenCalledTimes(1));
    // The edit's own confirmation, once: the second click did nothing.
    expect(props.confirmAction).toHaveBeenCalledTimes(1);
  });

  it("removes every augment with an empty list", async () => {
    const props = mount({ module: psu({ augments: [AIR, HEAT] }) });
    fireEvent.click(await editButton());
    fireEvent.click(document.querySelector(".augment-dropdown-control") as HTMLElement);
    fireEvent.click(await screen.findByLabelText("Clear augments"));
    fireEvent.click(screen.getByRole("button", { name: "Remove All Augments" }));
    await waitFor(() => expect(playersApi.augmentVehicleModule).toHaveBeenCalledTimes(1));
    expect(vi.mocked(playersApi.augmentVehicleModule).mock.calls[0][1].augments).toEqual([]);
    expect(props.confirmAction.mock.calls[0][0]).toMatch(/Remove every augment/);
  });

  it("names the map in the first warning and says everyone on it is disconnected", async () => {
    const props = mount();
    fireEvent.click(await editButton());
    await pick("Name of AirHandling1");
    fireEvent.click(screen.getByRole("button", { name: "Apply 1 Augment(s)" }));
    await waitFor(() => expect(props.confirmAction).toHaveBeenCalled());
    const warning = String(props.confirmAction.mock.calls[0][1].warning);
    expect(warning).toMatch(/HaggaBasin/);
    expect(warning).toMatch(/disconnect/i);
  });

  // Verification round 2 (g): the API requires the stop to be acknowledged for a map that is running, and answers 409 with
  // the code map_stop_required and the map. The second dialog is shown only then, and the answer is sent back by name.
  const mapStopRequired = () => new ApiError("Applying this edit stops HaggaBasin and disconnects every player on it.", 409, { code: "map_stop_required", map: "HaggaBasin" });

  it("asks a second, dangerous confirmation that names the map when the API says a running map must be stopped, and sends the acknowledgement", async () => {
    const props = mount();
    vi.mocked(playersApi.augmentVehicleModule).mockRejectedValueOnce(mapStopRequired());
    fireEvent.click(await editButton());
    await pick("Name of AirHandling1");
    fireEvent.click(screen.getByRole("button", { name: "Apply 1 Augment(s)" }));
    await waitFor(() => expect(playersApi.augmentVehicleModule).toHaveBeenCalledTimes(2));
    expect(props.confirmAction).toHaveBeenCalledTimes(2);
    const [message, options] = props.confirmAction.mock.calls[1];
    expect(message).toMatch(/HaggaBasin/);
    expect(message).toMatch(/every player/i);
    expect(options.danger).toBe(true);
    const calls = vi.mocked(playersApi.augmentVehicleModule).mock.calls;
    expect(calls[0][1]).not.toHaveProperty("acknowledgeMapStop");
    expect(calls[1][1]).toMatchObject({ acknowledgeMapStop: "HaggaBasin", augments: [AIR] });
    await waitFor(() => expect(props.onSaved).toHaveBeenCalledTimes(1));
  });

  it("writes nothing more when the second confirmation is declined, and does not report an error", async () => {
    const props = mount();
    vi.mocked(playersApi.augmentVehicleModule).mockRejectedValueOnce(mapStopRequired());
    props.confirmAction.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    fireEvent.click(await editButton());
    await pick("Name of AirHandling1");
    fireEvent.click(screen.getByRole("button", { name: "Apply 1 Augment(s)" }));
    await waitFor(() => expect(props.confirmAction).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("button", { name: "Apply 1 Augment(s)" })).not.toBeDisabled());
    expect(playersApi.augmentVehicleModule).toHaveBeenCalledTimes(1);
    expect(props.onSaved).not.toHaveBeenCalled();
    expect(props.onError).not.toHaveBeenCalled();
  });

  it("asks no second confirmation when the API stops nothing (the map is not running)", async () => {
    const props = mount();
    fireEvent.click(await editButton());
    await pick("Name of AirHandling1");
    fireEvent.click(screen.getByRole("button", { name: "Apply 1 Augment(s)" }));
    await waitFor(() => expect(props.onSaved).toHaveBeenCalledTimes(1));
    expect(playersApi.augmentVehicleModule).toHaveBeenCalledTimes(1);
    expect(props.confirmAction).toHaveBeenCalledTimes(1);
  });

  it("asks only once for a vehicle that is not on a map (stored or unloaded), because no map is stopped", async () => {
    const props = mount({ vehicle: vehicle({ partition_id: null, map: "" }) });
    fireEvent.click(await editButton());
    await pick("Name of AirHandling1");
    fireEvent.click(screen.getByRole("button", { name: "Apply 1 Augment(s)" }));
    await waitFor(() => expect(playersApi.augmentVehicleModule).toHaveBeenCalledTimes(1));
    expect(props.confirmAction).toHaveBeenCalledTimes(1);
    expect(String(props.confirmAction.mock.calls[0][1].warning)).not.toMatch(/disconnect/i);
  });

  it("offers no apply while nothing has changed", async () => {
    mount({ module: psu({ augments: [AIR] }) });
    fireEvent.click(await editButton());
    expect(screen.getByRole("button", { name: "Apply 1 Augment(s)" })).toBeDisabled();
  });

  it("writes nothing when the confirmation is declined", async () => {
    const props = mount({ confirm: false });
    fireEvent.click(await editButton());
    await pick("Name of AirHandling1");
    fireEvent.click(screen.getByRole("button", { name: "Apply 1 Augment(s)" }));
    await waitFor(() => expect(props.confirmAction).toHaveBeenCalled());
    expect(playersApi.augmentVehicleModule).not.toHaveBeenCalled();
    expect(props.onSaved).not.toHaveBeenCalled();
  });

  it("shows the refusal, reports it, keeps the editor open and does not reload on failure", async () => {
    vi.mocked(playersApi.augmentVehicleModule).mockRejectedValue(new Error("Vehicle part augments require every character on the owner's account to be offline."));
    const props = mount();
    fireEvent.click(await editButton());
    await pick("Name of AirHandling1");
    fireEvent.click(screen.getByRole("button", { name: "Apply 1 Augment(s)" }));
    expect(await screen.findByRole("status")).toHaveTextContent(/to be offline/);
    expect(props.onError).toHaveBeenCalledWith(expect.stringMatching(/to be offline/));
    expect(props.onSaved).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Apply 1 Augment(s)" })).toBeEnabled();
  });

  it("keeps an installed augment the compatibility data does not list for this part, instead of dropping it on save", async () => {
    mount({ module: psu({ augments: [GROUND] }) });
    fireEvent.click(await editButton());
    await pick("Name of AirHandling1");
    fireEvent.click(screen.getByRole("button", { name: "Apply 2 Augment(s)" }));
    await waitFor(() => expect(playersApi.augmentVehicleModule).toHaveBeenCalledTimes(1));
    expect(vi.mocked(playersApi.augmentVehicleModule).mock.calls[0][1].augments).toEqual([GROUND, AIR]);
  });

  it("never offers more augments than the part has slots", async () => {
    mount({ module: psu({ augments: [AIR, HEAT] }) });
    fireEvent.click(await editButton());
    fireEvent.click(document.querySelector(".augment-dropdown-control") as HTMLElement);
    expect(await screen.findByLabelText(/Name of Armor1/)).toBeDisabled();
  });

  it.each([
    ["Travel", /In Transit/],
    ["VehicleBackup", /Vehicle Backup/],
    ["VehicleRecovery", /Stored for Recovery/]
  ])("does not open the editor for a vehicle that is %s", async (state, reason) => {
    mount({ vehicle: vehicle({ lifecycle_state: state }) });
    const button = await screen.findByRole("button", { name: reason });
    expect(button).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(button);
    expect(screen.queryByRole("button", { name: /Apply/ })).not.toBeInTheDocument();
  });

  it("does not open the editor for a vehicle with no owner on record", async () => {
    mount({ vehicle: vehicle({ ownerPlayerId: null }) });
    const button = await screen.findByRole("button", { name: /no owner on record/ });
    expect(button).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(button);
    expect(screen.queryByRole("button", { name: /Apply/ })).not.toBeInTheDocument();
  });

  it("waits for the augment list before the editor can open", async () => {
    let release: (value: unknown) => void = () => undefined;
    vi.mocked(adminApi.itemCatalog).mockReturnValue(new Promise((resolve) => { release = resolve; }) as never);
    mount({ module: psu({ augments: [AIR] }) });
    expect(screen.getByRole("button", { name: /still loading/ })).toHaveAttribute("aria-disabled", "true");
    release({ rows: CATALOG });
    expect(await editButton()).not.toHaveAttribute("aria-disabled");
  });
});

describe("VehicleTable components", () => {
  it("shows augments only on the parts that can carry them", async () => {
    const row = vehicle({ modules: [psu(), { templateId: "OrnithopterMediumEngine_6", name: "Ornithopter Engine", condition: 1, maxCondition: 2, conditionPercent: 50, moduleId: "7002", augmentable: false, augmentSlots: 0, augments: [] }] });
    render(<VehicleTable rows={[row]} confirmAction={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Show components for Sihaya/ }));
    expect(await screen.findByRole("button", { name: /Edit augments on Ornithopter PSU/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Edit augments on Ornithopter Engine/ })).not.toBeInTheDocument();
    expect(screen.getAllByText(/^Augments:/)).toHaveLength(1);
  });

  it("shows no augment control for a part from an older API that reports none", async () => {
    const row = vehicle({ modules: [{ templateId: PSU, name: "Ornithopter PSU", condition: 1, maxCondition: 2, conditionPercent: 50 }] });
    render(<VehicleTable rows={[row]} confirmAction={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Show components for Sihaya/ }));
    expect(await screen.findByText("Ornithopter PSU")).toBeInTheDocument();
    expect(screen.queryByText(/^Augments:/)).not.toBeInTheDocument();
  });
});
