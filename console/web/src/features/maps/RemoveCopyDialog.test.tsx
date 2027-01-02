import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api/client";
import { mapsApi, type MapRemovalPreview } from "../../api/maps";
import { RemoveCopyDialog, removalBackupNote, removalTaskMessage, type RemoveCopyRequest } from "./RemoveCopyDialog";

const THINGS: MapRemovalPreview = {
  map: "DeepDesert_1",
  copies: [
    { copy: 1, read: true, count: 1302, things: [{ kind: "characters", count: 1 }, { kind: "vehicles", count: 1301 }] },
    { copy: 2, read: true, count: 0, things: [] }
  ],
  confirm: "1:1302"
};
const NOTHING: MapRemovalPreview = { map: "DeepDesert_1", copies: [{ copy: 1, read: true, count: 0, things: [] }], confirm: "" };
const UNREAD: MapRemovalPreview = { map: "DeepDesert_1", copies: [{ copy: 1, read: false, count: 2, things: [{ kind: "vehicles", count: 2 }] }], confirm: "1:unread" };

const question: RemoveCopyRequest = {
  title: "Remove Deep Desert Instances?",
  message: "The Deep Desert will go from 3 instances to 1.",
  confirmLabel: "Remove and Apply Layout",
  map: "DeepDesert_1",
  count: 1,
  copyName: (copy) => `Instance ${copy + 1}`,
  resolve: () => undefined
};

function open(answer: MapRemovalPreview | Error) {
  const look = vi.spyOn(mapsApi, "removalPreview");
  if (answer instanceof Error) look.mockRejectedValue(answer); else look.mockResolvedValue(answer);
  const onClose = vi.fn();
  render(<RemoveCopyDialog request={question} onClose={onClose} />);
  return { look, onClose };
}
const removeButton = () => screen.getByRole("button", { name: "Remove and Apply Layout" }) as HTMLButtonElement;

beforeEach(() => { vi.restoreAllMocks(); });

describe("RemoveCopyDialog", () => {
  it("lists what players have, and removes only after the tick", async () => {
    const { look, onClose } = open(THINGS);
    expect(removeButton().disabled).toBe(true);
    const rows = await screen.findAllByRole("row");
    expect(rows.map((row) => row.textContent)).toEqual(["Characters1", `Vehicles${(1301).toLocaleString()}`]);
    expect(look).toHaveBeenCalledWith("DeepDesert_1", 1);
    expect(screen.getByText("Instance 2").parentElement?.textContent).not.toMatch(/nothing/);
    expect(screen.getByText("Instance 3").parentElement?.textContent).toBe("Instance 3Players have nothing here.");
    expect(removeButton().disabled).toBe(true);
    fireEvent.click(removeButton());
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: "I understand that players lose access to all of this." }));
    fireEvent.click(removeButton());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith({ abandonPlayerThings: "1:1302" });
  });

  it("asks nothing more when players have nothing there, and confirms nothing", async () => {
    const { onClose } = open(NOTHING);
    await screen.findByText("Players have nothing here.");
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(removeButton());
    expect(onClose).toHaveBeenCalledWith({});
  });

  it("says what could not be read, never that there is nothing", async () => {
    const { onClose } = open(UNREAD);
    expect((await screen.findByText("Not everything here could be read.")).closest(".remove-copy-things")?.textContent).toMatch(/^Instance 2Vehicles2/);
    expect(screen.queryByText("Players have nothing here.")).toBeNull();
    expect(removeButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(removeButton());
    expect(onClose).toHaveBeenCalledWith({ abandonPlayerThings: "1:unread" });
  });

  it("removes nothing while the Console is still being updated", async () => {
    open(new ApiError("Not found", 404));
    await screen.findByText("The Console is still being updated.");
    expect(screen.queryByRole("button", { name: "Remove and Apply Layout" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Check Again" })).toBeNull();
  });

  it("removes nothing when the check fails, and can check again", async () => {
    const { look } = open(new ApiError("The list of map copies could not be read.", 502));
    await screen.findByText("What players have there could not be checked.");
    expect(screen.queryByRole("button", { name: "Remove and Apply Layout" })).toBeNull();
    look.mockResolvedValue(NOTHING);
    fireEvent.click(screen.getByRole("button", { name: "Check Again" }));
    await screen.findByText("Players have nothing here.");
    expect(look).toHaveBeenCalledTimes(2);
    expect(document.activeElement?.textContent).toBe("Cancel");
  });

  it("takes an answer of another form as a failed check", async () => {
    open({} as MapRemovalPreview);
    await screen.findByText("What players have there could not be checked.");
    expect(screen.queryByText("Players have nothing here.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove and Apply Layout" })).toBeNull();
  });

  it("starts on Cancel; Escape, a click outside and the cross cancel", async () => {
    const { onClose } = open(THINGS);
    await screen.findByText("Instance 2");
    const dialog = screen.getByRole("dialog", { name: "Remove Deep Desert Instances?" });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
    fireEvent.mouseDown(dialog);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.mouseDown(dialog.parentElement as HTMLElement);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close dialog" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onClose.mock.calls).toEqual([[null], [null], [null], [null]]);
  });

  it("has a tab stop on the list, so that the focus loop reaches the tick when the list scrolls", async () => {
    open(THINGS);
    await screen.findByText("Instance 2");
    expect(screen.getByRole("region", { name: "What players have there" }).tabIndex).toBe(0);
  });

  it("ignores an answer that comes after it was closed", async () => {
    let answer: (value: MapRemovalPreview) => void = () => undefined;
    vi.spyOn(mapsApi, "removalPreview").mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const view = render(<RemoveCopyDialog request={question} onClose={vi.fn()} />);
    view.rerender(<RemoveCopyDialog request={null} onClose={vi.fn()} />);
    await act(async () => { answer(THINGS); });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("removalBackupNote", () => {
  it("names the backup, and only when one was made", () => {
    expect(removalBackupNote("Making a database backup first...\nBackup made and checked: runtime/backups/db/a-1.backup\nDone"))
      .toBe("The database was backed up first: a-1.backup. You can restore it on the Backups page.");
    expect(removalBackupNote("Applying layout")).toBeUndefined();
  });
});

describe("removalTaskMessage", () => {
  const before = "Deep Desert copy 1 (the game counts from 0) holds nothing that may belong to players.\nMaking a database backup first...";
  it("says what a running removal does", () => {
    expect(removalTaskMessage("Applying layout", false)).toBeUndefined();
    expect(removalTaskMessage(before, false)).toMatch(/^Making a database backup\./);
    expect(removalTaskMessage(`${before}\nBackup made and checked: a.backup\n`, false)).toMatch(/^The database backup is made\./);
  });
  it("says why nothing was removed", () => {
    const stopped = (reason: string) => removalTaskMessage(`${before}\n${reason}\nNothing was removed.`, true);
    expect(stopped("Refused: the database backup failed. Check the free disk space, then run the command again.")).toMatch(/backup failed/);
    expect(stopped("Refused: 2 things that may belong to players appeared in Deep Desert copy 1 since the list was shown. Look at the list above, then run the command again.")).toMatch(/has changed since you looked/);
    expect(stopped("Refused: What players have in Deep Desert copy 1 can be read now. Look at the list above, then run the command again.")).toMatch(/has changed since you looked/);
    expect(stopped("Refused: this has to be confirmed, and nobody can be asked here. --yes and --force do not count for it.")).toMatch(/has changed since you looked/);
    expect(stopped("Refused: what players have in Deep Desert copy 1 could not be read again after the backup. Run the command again.")).toMatch(/The reason is in the technical details/);
    expect(stopped("Refused: a database restore is running.")).toMatch(/The reason is in the technical details/);
  });
  it("does not say so for another failure", () => {
    expect(removalTaskMessage("Backup made and checked: a.backup\nDirector did not start", true)).toBeUndefined();
  });
});
