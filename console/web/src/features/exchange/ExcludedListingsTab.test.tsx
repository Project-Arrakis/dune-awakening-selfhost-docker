import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { excludedListingsApi, type ExcludedListingsPreview } from "../../api/exchange";
import { ExcludedListingsTab } from "./ExcludedListingsTab";

vi.mock("../../api/exchange", () => ({
  excludedListingsApi: { preview: vi.fn(), apply: vi.fn() }
}));

const PHRASE = "CANCEL EXCLUDED LISTINGS";

function preview(overrides: Partial<ExcludedListingsPreview> = {}): ExcludedListingsPreview {
  return {
    supported: true,
    reason: "",
    fee: { status: "known", percent: "2.0", source: "UserGame.ini via the Console settings reader: partition 1 of Survival_1", reason: "", refundEnabled: true, note: "The fee is not stored by the game: the refund is recomputed from the setting, so it is an estimate." },
    cancelCode: { verified: true, build: 2200000 },
    gameState: { ready: true, reason: "" },
    jobRunning: false,
    limits: { maxOrders: 50, hardMaxOrders: 1000 },
    rows: [
      { orderNumber: "11", templateId: "ProcessedIce", exchangeId: "77", unitsListed: "100", unitsRemaining: "100", pricePerUnit: "50", estimatedFee: "100", status: "ready", readyWithoutRefund: true, reason: "" },
      { orderNumber: "12", templateId: "SolarisCoin", exchangeId: "77", unitsListed: "10", unitsRemaining: "4", pricePerUnit: "1000", estimatedFee: "200", status: "refused", readyWithoutRefund: false, reason: "Partly sold: the seller keeps what is left; the operator decides." }
    ],
    totals: { ready: 1, refused: 1, unitsListed: "100", unitsRemaining: "100", estimatedFee: "100" },
    confirmationPhrase: PHRASE,
    planHash: "f".repeat(64),
    planHashes: { refund: "f".repeat(64), withoutRefund: "e".repeat(64) },
    ...overrides
  };
}

const done = {
  status: "done" as const, done: 1, skipped: 0, failed: 0, notAttempted: 0, refused: 1, creditedSolari: "100",
  backup: { taken: true, name: "exchange-sweep.backup" }, ledgerFile: "runtime/generated/market-bot/excluded-listings-x.jsonl", planHash: "f".repeat(64),
  rows: [{ orderNumber: "11", templateId: "ProcessedIce", exchangeId: "77", unitsListed: "100", unitsRemaining: "100", pricePerUnit: "50", estimatedFee: "100", status: "ready" as const, reason: "", outcome: "done" as const, fee: "100" }],
  message: "Each seller finds the item under Collected in the Exchange screen and the fee refund under Take Solari; nothing is delivered to a backpack. Open exchange windows may need to be reopened."
};

beforeEach(() => {
  vi.mocked(excludedListingsApi.preview).mockReset();
  vi.mocked(excludedListingsApi.apply).mockReset();
});

describe("ExcludedListingsTab", () => {
  it("shows the preview with order numbers (no seller hash), refusals with reasons, the fee as an estimate and the totals", async () => {
    vi.mocked(excludedListingsApi.preview).mockResolvedValue(preview());
    render(<ExcludedListingsTab onError={vi.fn()} />);
    expect(await screen.findByText("ProcessedIce")).toBeTruthy();
    expect(screen.getByText("11")).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Order" })).toBeTruthy();
    expect(screen.queryByRole("columnheader", { name: "Seller" })).toBeNull();
    expect(screen.getByText(/Refused: Partly sold/)).toBeTruthy();
    expect(screen.getByText("2.0% (estimate)")).toBeTruthy();
    expect(screen.getByText("1 ready, 1 refused")).toBeTruthy();
    expect(screen.getByText(/only the current listing/)).toBeTruthy();
  });

  it("keeps the button off until the phrase is typed, then sends the plan hash and the phrase", async () => {
    vi.mocked(excludedListingsApi.preview).mockResolvedValue(preview());
    vi.mocked(excludedListingsApi.apply).mockResolvedValue(done);
    render(<ExcludedListingsTab onError={vi.fn()} />);
    const button = await screen.findByRole("button", { name: "Cancel Listings" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Confirmation phrase"), { target: { value: "cancel excluded listings" } });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Confirmation phrase"), { target: { value: PHRASE } });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(excludedListingsApi.apply).toHaveBeenCalledWith({ confirmation: PHRASE, planHash: "f".repeat(64), cancelWithoutFeeRefund: false }));
    expect(await screen.findByRole("status", { name: "Sweep Result" })).toBeTruthy();
    expect(screen.getByText(/exchange-sweep\.backup/)).toBeTruthy();
    expect(screen.getByText(/runtime\/generated\/market-bot\/excluded-listings-x\.jsonl/)).toBeTruthy();
    expect(screen.getByText(/Collected in the Exchange screen/)).toBeTruthy();
    expect(screen.getByText(/Take Solari/)).toBeTruthy();
    expect(screen.getByText("Cancelled")).toBeTruthy();
  });

  it("keeps Cancel Listings off while the list is being refreshed, so a stale plan cannot be sent", async () => {
    vi.mocked(excludedListingsApi.preview).mockResolvedValueOnce(preview());
    render(<ExcludedListingsTab onError={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText("Confirmation phrase"), { target: { value: PHRASE } });
    const button = screen.getByRole("button", { name: "Cancel Listings" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    let finish: (value: ExcludedListingsPreview) => void = () => {};
    vi.mocked(excludedListingsApi.preview).mockReturnValueOnce(new Promise<ExcludedListingsPreview>((resolve) => { finish = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(excludedListingsApi.preview).toHaveBeenLastCalledWith({ refresh: true });
    await waitFor(() => expect((screen.getByRole("button", { name: "Cancel Listings" }) as HTMLButtonElement).disabled).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Cancel Listings" }));
    expect(excludedListingsApi.apply).not.toHaveBeenCalled();
    finish(preview());
    await waitFor(() => expect((screen.getByRole("button", { name: "Cancel Listings" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("shows an order whose commit outcome is unknown as a thing to check, not as failed", async () => {
    vi.mocked(excludedListingsApi.preview).mockResolvedValue(preview());
    vi.mocked(excludedListingsApi.apply).mockResolvedValue({
      ...done, status: "aborted", done: 0, unknown: 1,
      rows: [{ ...done.rows[0], outcome: "unknown", reason: "The commit may or may not have happened: check the order in the ledger and in the game before running again." }]
    });
    render(<ExcludedListingsTab onError={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText("Confirmation phrase"), { target: { value: PHRASE } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel Listings" }));
    expect(await screen.findByText(/Unknown, check this order/)).toBeTruthy();
    expect(screen.getByText(/may or may not have happened/)).toBeTruthy();
  });

  it("explains why the button is off: unverified cancel code, game not ready, a running job, nothing ready", async () => {
    vi.mocked(excludedListingsApi.preview).mockResolvedValue(preview({ cancelCode: { verified: false, build: 2200000 }, gameState: { ready: false, reason: "1 partition(s) are not ready yet (starting)." }, jobRunning: true }));
    render(<ExcludedListingsTab onError={vi.fn()} />);
    const list = await screen.findByLabelText("Why the button is off");
    expect(list.textContent).toContain("cancel code is not verified");
    expect(list.textContent).toContain("not ready yet");
    expect(list.textContent).toContain("Market Bot job is running");
    expect(screen.getByText("Not verified for this build")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Cancel Listings" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the note when the game list is unavailable and none when it is in force", async () => {
    vi.mocked(excludedListingsApi.preview).mockResolvedValue(preview({
      exclusionSet: { state: "unavailable", gameBuild: "", gameCount: 0, note: "Game list unavailable: only Processed Ice and Solaris Coin are selected until the list is back." }
    }));
    const first = render(<ExcludedListingsTab onError={vi.fn()} />);
    expect(await screen.findByText(/Game list unavailable/)).toBeTruthy();
    first.unmount();
    vi.mocked(excludedListingsApi.preview).mockResolvedValue(preview({ exclusionSet: { state: "ok", gameBuild: "1.6.0.1", gameCount: 661, note: "" } }));
    render(<ExcludedListingsTab onError={vi.fn()} />);
    expect(await screen.findByText("Listing fee")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/Game list unavailable/)).toBeNull());
  });

  it("fee unknown: shows Unknown, needs the no-refund tick, and the tick needs no new request: the other mode's plan hash is sent", async () => {
    vi.mocked(excludedListingsApi.preview).mockResolvedValue(preview({
      fee: { status: "unknown", percent: null, source: "", reason: "The fee setting differs between partition 1 and partition 2.", refundEnabled: true, note: "n" },
      rows: [{ orderNumber: "11", templateId: "ProcessedIce", exchangeId: "77", unitsListed: "100", unitsRemaining: "100", pricePerUnit: "50", estimatedFee: null, status: "ready", readyWithoutRefund: true, reason: "" }]
    }));
    render(<ExcludedListingsTab onError={vi.fn()} />);
    expect(await screen.findByText("The fee setting differs between partition 1 and partition 2.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Confirmation phrase"), { target: { value: PHRASE } });
    expect((screen.getByRole("button", { name: "Cancel Listings" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByLabelText("Why the button is off").textContent).toContain("fee is unknown");
    fireEvent.click(screen.getByLabelText("Cancel without fee refund"));
    await waitFor(() => expect((screen.getByRole("button", { name: "Cancel Listings" }) as HTMLButtonElement).disabled).toBe(false));
    expect(excludedListingsApi.preview).toHaveBeenCalledTimes(1);
    vi.mocked(excludedListingsApi.apply).mockResolvedValue(done);
    fireEvent.click(screen.getByRole("button", { name: "Cancel Listings" }));
    await waitFor(() => expect(excludedListingsApi.apply).toHaveBeenCalledWith({ confirmation: PHRASE, planHash: "e".repeat(64), cancelWithoutFeeRefund: true }));
  });

  it("a listing refused only because the seller has no wallet is ready without a refund, computed on the screen, and the refund total is dropped", async () => {
    vi.mocked(excludedListingsApi.preview).mockResolvedValue(preview({
      rows: [
        { orderNumber: "11", templateId: "ProcessedIce", exchangeId: "77", unitsListed: "100", unitsRemaining: "100", pricePerUnit: "50", estimatedFee: "100", status: "ready", readyWithoutRefund: true, reason: "" },
        { orderNumber: "19", templateId: "ProcessedIce", exchangeId: "77", unitsListed: "6", unitsRemaining: "6", pricePerUnit: "10", estimatedFee: "1", status: "refused", readyWithoutRefund: true, reason: "The seller has no exchange wallet, so the fee cannot be refunded." }
      ],
      totals: { ready: 1, refused: 1, unitsListed: "100", unitsRemaining: "100", estimatedFee: "100" }
    }));
    render(<ExcludedListingsTab onError={vi.fn()} />);
    expect(await screen.findByText("1 ready, 1 refused")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Cancel without fee refund"));
    expect(await screen.findByText("2 ready, 0 refused")).toBeTruthy();
    expect(screen.getByText("No refund")).toBeTruthy();
    expect(excludedListingsApi.preview).toHaveBeenCalledTimes(1);
  });

  it("says in plain words that the item waits in the exchange inventory and that the refund is an estimate", async () => {
    vi.mocked(excludedListingsApi.preview).mockResolvedValue(preview());
    render(<ExcludedListingsTab onError={vi.fn()} />);
    expect(await screen.findByText(/waits in the exchange inventory until the seller collects it/)).toBeTruthy();
    expect(screen.getByText(/to be checked in the game before the first real run/)).toBeTruthy();
    expect(screen.queryByText(/stays with the seller/)).toBeNull();
    expect(screen.getByText(/refund is an estimate/i)).toBeTruthy();
  });

  it("shows the warnings of a run (a guard lost during it) next to the result", async () => {
    vi.mocked(excludedListingsApi.preview).mockResolvedValue(preview());
    vi.mocked(excludedListingsApi.apply).mockResolvedValue({ ...done, warnings: ["The run guard was lost during the run; a second sweep could have started."] });
    render(<ExcludedListingsTab onError={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText("Confirmation phrase"), { target: { value: PHRASE } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel Listings" }));
    expect(await screen.findByText(/a second sweep could have started/)).toBeTruthy();
  });

  it("above the cap the count must be typed too and is sent", async () => {
    vi.mocked(excludedListingsApi.preview).mockResolvedValue(preview({ limits: { maxOrders: 0, hardMaxOrders: 1000 } }));
    vi.mocked(excludedListingsApi.apply).mockResolvedValue(done);
    render(<ExcludedListingsTab onError={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText("Confirmation phrase"), { target: { value: PHRASE } });
    expect((screen.getByRole("button", { name: "Cancel Listings" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Listing count"), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel Listings" }));
    await waitFor(() => expect(excludedListingsApi.apply).toHaveBeenCalledWith({ confirmation: PHRASE, planHash: "f".repeat(64), cancelWithoutFeeRefund: false, typedCount: "1" }));
  });

  it("an unsupported schema shows the reason and offers nothing to run", async () => {
    vi.mocked(excludedListingsApi.preview).mockResolvedValue(preview({ supported: false, reason: "Unsupported by the detected schema. Missing: dune.dune_exchange_users.", rows: [], totals: { ready: 0, refused: 0, unitsListed: "0", unitsRemaining: "0", estimatedFee: "0" } }));
    render(<ExcludedListingsTab onError={vi.fn()} />);
    expect(await screen.findByText(/Missing: dune.dune_exchange_users/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel Listings" })).toBeNull();
  });

  it("a refused apply reports the server's message and previews again", async () => {
    const onError = vi.fn();
    vi.mocked(excludedListingsApi.preview).mockResolvedValue(preview());
    vi.mocked(excludedListingsApi.apply).mockRejectedValue(new Error("The list changed since the preview."));
    render(<ExcludedListingsTab onError={onError} />);
    fireEvent.change(await screen.findByLabelText("Confirmation phrase"), { target: { value: PHRASE } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel Listings" }));
    await waitFor(() => expect(onError).toHaveBeenCalledWith("The list changed since the preview."));
    await waitFor(() => expect(excludedListingsApi.preview).toHaveBeenCalledTimes(2));
  });
});
