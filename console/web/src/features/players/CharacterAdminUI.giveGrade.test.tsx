import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CharacterAdminUI } from "./CharacterAdminUI";
import { adminApi } from "../../api/admin";
import { playersApi } from "../../api/players";

vi.mock("./PlayerSummary", () => ({ PlayerSummary: ({ actions }: { actions?: ReactNode }) => <div data-testid="summary">{actions}</div> }));
vi.mock("./PlayerDetailTab", () => ({ PlayerDetailTab: () => <div>Inventory</div> }));
vi.mock("./PlayerTeleportControls", () => ({ PlayerTeleportControls: () => <div>Teleport controls</div> }));

// #1640: the catalog row says whether an item takes a grade. The real Give Items form and its queued-item edit
// follow it: a disabled picker showing 0 for a resource, and 0 in the request whatever was chosen before.
const catalogRows = [
  { id: "Granite", itemId: "Granite", name: "Granite", category: "resource", source: "Resources", stackSize: 500, takesGrade: false },
  { id: "Sword", itemId: "Sword", name: "Sword", category: "weapons", source: "Weapons", stackSize: 1, takesGrade: true },
  { id: "OldApiItem", itemId: "OldApiItem", name: "Old Api Item", category: "misc", source: "Misc", stackSize: 10 }
];

function adminElement() {
  return <CharacterAdminUI detail={{ player: { online_status: "Online" }, capabilities: {} }} fallback={{}}
    dbPlayerId="1" actionPlayerId="synthetic" playerName="Test Player" onError={vi.fn()} onRefresh={vi.fn()}
    onClose={vi.fn()} confirmAction={vi.fn().mockResolvedValue(true)} waitForTask={vi.fn().mockResolvedValue({ status: "succeeded" })}
    formatMutationResult={() => ""} restartGate={vi.fn()} />;
}

async function openGiveItems() {
  render(adminElement());
  fireEvent.click(screen.getAllByRole("button", { name: "Give Items" })[0]);
  await screen.findByRole("button", { name: /Granite/ });
}

const pick = async (name: RegExp) => fireEvent.click(await screen.findByRole("button", { name }));
const gradeSelect = () => screen.getByLabelText("Grade") as HTMLSelectElement;

beforeEach(() => {
  vi.spyOn(adminApi, "itemCatalog").mockResolvedValue({ rows: catalogRows } as never);
  vi.spyOn(playersApi, "inventory").mockResolvedValue({} as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Give Items grade picker follows the catalog's takesGrade", () => {
  it("is disabled at 0 for a resource and enabled for gear, and keeps working for a row without the flag", async () => {
    await openGiveItems();
    await pick(/Sword/);
    expect(gradeSelect().disabled).toBe(false);
    fireEvent.change(gradeSelect(), { target: { value: "5" } });
    expect(gradeSelect().value).toBe("5");
    await pick(/Granite/);
    expect(gradeSelect().disabled).toBe(true);
    expect(gradeSelect().value).toBe("0");
    await pick(/Old Api Item/);
    expect(gradeSelect().disabled).toBe(false);
  });

  it("sends grade 0 for a resource even after a grade was picked on the item before it", async () => {
    const give = vi.spyOn(playersApi, "giveItems").mockResolvedValue({ ok: true, results: [] });
    await openGiveItems();
    await pick(/Sword/);
    fireEvent.change(gradeSelect(), { target: { value: "5" } });
    await pick(/Granite/);
    fireEvent.click(screen.getByRole("button", { name: /^Give (Item|Package)$/ }));
    await waitFor(() => expect(give).toHaveBeenCalledTimes(1));
    const sent = JSON.stringify(give.mock.calls[0]);
    expect(sent).toContain("Granite");
    expect(sent).not.toMatch(/"quality":5/);
  });

  it("the queued item's edit shows a disabled 0 picker for a resource and an enabled one for gear", async () => {
    await openGiveItems();
    await pick(/Granite/);
    fireEvent.click(screen.getByRole("button", { name: "Add Item" }));
    await pick(/Sword/);
    fireEvent.click(screen.getByRole("button", { name: "Add Item" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Edit" })).toHaveLength(2));
    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
    const resourceGrade = screen.getAllByRole("combobox").filter((el) => (el as HTMLSelectElement).title === "This item takes no grade");
    expect(resourceGrade).toHaveLength(1);
    expect((resourceGrade[0] as HTMLSelectElement).disabled).toBe(true);
    expect((resourceGrade[0] as HTMLSelectElement).value).toBe("0");
  });
});
