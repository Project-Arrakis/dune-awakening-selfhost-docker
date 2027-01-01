import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog, type ConfirmDialogOutcome, type ConfirmDialogRequest } from "./ConfirmDialog";

function baseRequest(overrides: Partial<ConfirmDialogRequest> = {}): ConfirmDialogRequest {
  return {
    title: "Confirm restart",
    message: "Are you sure?",
    confirmLabel: "Confirm",
    cancelLabel: "Cancel",
    danger: false,
    resolve: vi.fn(),
    ...overrides
  };
}

function renderDialog(overrides: Partial<ConfirmDialogRequest> = {}) {
  const onClose = vi.fn<(outcome: ConfirmDialogOutcome) => void>();
  const request = baseRequest(overrides);
  render(<ConfirmDialog request={request} onClose={onClose} />);
  return { request, onClose };
}

describe("ConfirmDialog", () => {
  it("renders only Cancel and Confirm when no tertiary/quaternary label is set", () => {
    renderDialog();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restart Immediately" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Restart later" })).toBeNull();
  });

  it("renders a 3rd tertiary button and resolves it distinctly from confirm/cancel", () => {
    const { onClose } = renderDialog({ tertiaryLabel: "Restart Immediately" });
    fireEvent.click(screen.getByRole("button", { name: "Restart Immediately" }));
    expect(onClose).toHaveBeenCalledWith("tertiary");
  });

  it("groups Cancel + quaternary apart from tertiary + confirm when a 4th choice is offered", () => {
    const { onClose } = renderDialog({ tertiaryLabel: "Restart Immediately", quaternaryLabel: "Restart later" });
    // All four render.
    for (const label of ["Cancel", "Restart later", "Restart Immediately", "Confirm"]) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
    }
    // The grouped layout wrapper is present (divider between clusters).
    expect(document.querySelector(".confirm-modal-actions-grouped")).toBeTruthy();
    expect(document.querySelector(".confirm-modal-action-divider")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Restart later" }));
    expect(onClose).toHaveBeenCalledWith("quaternary");
  });

  it("widens the modal for a 4-button dialog the same way it does for a 3-button one", () => {
    renderDialog({ tertiaryLabel: "Restart Immediately", quaternaryLabel: "Restart later" });
    expect(document.querySelector(".confirm-modal.confirm-modal-wide")).toBeTruthy();
  });
});

describe("ConfirmDialog that opened under the pointer (confirmAfterMs)", () => {
  afterEach(() => { vi.useRealTimers(); });
  const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  function openLate() {
    vi.useFakeTimers();
    const { onClose } = renderDialog({ confirmAfterMs: 600 });
    return { onClose, confirm: screen.getByRole("button", { name: "Confirm" }) };
  }
  const click = (element: Element) => { fireEvent.pointerDown(element); fireEvent.mouseDown(element); fireEvent.pointerUp(element); fireEvent.click(element); };
  const enter = (element: Element, repeat = false) => { fireEvent.keyDown(element, { key: "Enter", repeat }); fireEvent.click(element); };

  it.each([50, 200, 400])("the second click, %i ms after the first, confirms nothing and a click after it does", (gap) => {
    const { onClose, confirm } = openLate();
    pass(gap);
    click(confirm);
    enter(confirm);
    expect(onClose).not.toHaveBeenCalled();
    pass(600 - gap);
    click(confirm);
    expect(onClose).toHaveBeenCalledExactlyOnceWith("confirm");
  });

  it("does not count a press that began too early and ended later", () => {
    const { onClose, confirm } = openLate();
    pass(400);
    fireEvent.pointerDown(confirm);
    pass(400);
    fireEvent.click(confirm);
    expect(onClose).not.toHaveBeenCalled();
    click(confirm);
    expect(onClose).toHaveBeenCalledExactlyOnceWith("confirm");
  });

  it("does not count Enter that was held down from before", () => {
    const { onClose, confirm } = openLate();
    pass(400);
    enter(confirm);
    pass(400);
    enter(confirm, true);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyUp(confirm, { key: "Enter" });
    enter(confirm);
    expect(onClose).toHaveBeenCalledExactlyOnceWith("confirm");
  });

  it("shows that the button waits, keeps it in reach, and takes a screen reader's own press after that", () => {
    const { onClose, confirm } = openLate();
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    expect(confirm).toBeEnabled();
    pass(600);
    expect(confirm).not.toHaveAttribute("aria-disabled");
    fireEvent.click(confirm);
    expect(onClose).toHaveBeenCalledExactlyOnceWith("confirm");
  });

  it("the second click beside the dialog does not close it, and Cancel, the cross and Escape work at once", () => {
    const { onClose } = openLate();
    pass(200);
    fireEvent.mouseDown(document.querySelector(".modal-overlay")!);
    expect(onClose).not.toHaveBeenCalled();
    click(screen.getByRole("button", { name: "Cancel" }));
    click(screen.getByRole("button", { name: "Close dialog" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose.mock.calls).toEqual([["cancel"], ["cancel"], ["cancel"]]);
    pass(600);
    fireEvent.mouseDown(document.querySelector(".modal-overlay")!);
    expect(onClose).toHaveBeenCalledTimes(4);
  });

  // The app keeps one dialog mounted and hands it one request after the other.
  function openInTurn(next: Partial<ConfirmDialogRequest>) {
    vi.useFakeTimers();
    const onClose = vi.fn<(outcome: ConfirmDialogOutcome) => void>();
    const first = baseRequest({ confirmAfterMs: 600 });
    const second = baseRequest({ title: "Restart the server?", ...next });
    const view = render(<ConfirmDialog request={first} onClose={(outcome) => { onClose(outcome); view.rerender(<ConfirmDialog request={null} onClose={onClose} />); }} />);
    return { onClose, openNext: () => { onClose.mockClear(); view.rerender(<ConfirmDialog request={second} onClose={onClose} />); } };
  }
  const leave = {
    "No": () => click(screen.getByRole("button", { name: "Cancel" })),
    "the cross": () => click(screen.getByRole("button", { name: "Close dialog" })),
    "Escape": () => { fireEvent.keyDown(window, { key: "Escape" }); }
  };
  it.each(Object.keys(leave) as (keyof typeof leave)[])("left by %s while it waited, it does not hold up the next dialog", (way) => {
    for (const confirmAfterMs of [undefined, 600]) {
      const { onClose, openNext } = openInTurn({ confirmAfterMs });
      pass(200);
      leave[way]();
      expect(onClose).toHaveBeenCalledExactlyOnceWith("cancel");
      openNext();
      if (confirmAfterMs) pass(confirmAfterMs);
      // A bare click: what a screen reader, or voice control, sends.
      fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
      expect(onClose).toHaveBeenCalledExactlyOnceWith("confirm");
      cleanup();
    }
  });

  it("takes a bare click again once an early press is over", () => {
    for (const early of [
      (on: Element) => { fireEvent.pointerDown(on); fireEvent.pointerUp(on); },
      (on: Element) => { fireEvent.pointerDown(on); fireEvent.pointerCancel(on); },
      (on: Element) => { fireEvent.keyDown(on, { key: "Tab" }); fireEvent.keyUp(on, { key: "Tab" }); }
    ]) {
      const { onClose, confirm } = openLate();
      pass(300);
      early(confirm);
      pass(700);
      fireEvent.click(confirm);
      expect(onClose).toHaveBeenCalledExactlyOnceWith("confirm");
      cleanup();
    }
  });

  it("does not count the click of a press that began too early, however late it is let go", () => {
    for (const [down, up, wait] of [
      [() => fireEvent.pointerDown(window), () => fireEvent.pointerUp(window), 0],
      // On a touch screen the click can come some time after the finger has gone.
      [() => fireEvent.pointerDown(window), () => fireEvent.pointerUp(window), 300],
      // The space bar presses a button when it is let go.
      [() => fireEvent.keyDown(window, { key: " " }), () => fireEvent.keyUp(window, { key: " " }), 0]
    ] as const) {
      const { onClose, confirm } = openLate();
      pass(500);
      down();
      pass(2_000);
      up();
      pass(wait);
      fireEvent.click(confirm);
      expect(onClose).not.toHaveBeenCalled();
      pass(500);
      fireEvent.click(confirm);
      expect(onClose).toHaveBeenCalledExactlyOnceWith("confirm");
      cleanup();
    }
  });

  it("leaves every other dialog as it is", () => {
    const { onClose } = renderDialog();
    expect(screen.getByRole("button", { name: "Confirm" })).not.toHaveAttribute("aria-disabled");
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onClose).toHaveBeenCalledExactlyOnceWith("confirm");
  });
});
