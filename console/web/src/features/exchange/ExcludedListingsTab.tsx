import { useCallback, useEffect, useRef, useState } from "react";
import { excludedListingsApi, type ExcludedListingOutcome, type ExcludedListingRow, type ExcludedListingsPreview, type ExcludedListingsResult } from "../../api/exchange";

const CONFIRMATION_PHRASE = "CANCEL EXCLUDED LISTINGS";
const SELLER_MESSAGE = "Each seller finds the item under Collected in the Exchange screen and the fee refund under Take Solari; nothing is delivered to a backpack. Open exchange windows may need to be reopened.";

type Props = { onError: (text: string) => void };

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function whole(value: string | null | undefined) {
  try { return BigInt(value || "0").toLocaleString(); } catch { return "0"; }
}

const OUTCOME_LABEL: Record<ExcludedListingOutcome["outcome"], string> = {
  done: "Cancelled",
  skipped: "Skipped, nothing written",
  failed: "Failed, rolled back",
  unknown: "Unknown, check this order",
  "not-attempted": "Not attempted"
};

export function ExcludedListingsTab({ onError }: Props) {
  const [preview, setPreview] = useState<ExcludedListingsPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [withoutRefund, setWithoutRefund] = useState(false);
  const [phrase, setPhrase] = useState("");
  const [typedCount, setTypedCount] = useState("");
  const [applying, setApplying] = useState(false);
  const [result, setResult] = useState<ExcludedListingsResult | null>(null);
  const requestId = useRef(0);

  // The server answers once for both modes (its rows say which are ready without a refund, and it gives each mode's plan hash),
  // so the refund tick is worked out here and never asks again: each ask makes the server read the fee of every partition.
  const load = useCallback(async (refresh = false) => {
    const current = ++requestId.current;
    setLoading(true);
    onError("");
    try {
      const next = await excludedListingsApi.preview(refresh ? { refresh: true } : {});
      if (requestId.current === current) setPreview(next);
    } catch (error) {
      if (requestId.current === current) { setPreview(null); onError(errorText(error)); }
    } finally {
      if (requestId.current === current) setLoading(false);
    }
  }, [onError]);

  useEffect(() => { void load(); }, [load]);

  const rowReady = (row: ExcludedListingRow) => (withoutRefund && row.readyWithoutRefund !== undefined ? row.readyWithoutRefund : row.status === "ready");
  const readyRows = preview ? preview.rows.filter(rowReady) : [];
  const ready = preview ? (withoutRefund ? readyRows.length : preview.totals.ready) : 0;
  const refusedCount = preview ? preview.rows.length - readyRows.length : 0;
  const sumUnits = (pick: (row: ExcludedListingRow) => string) => readyRows.reduce((total, row) => { try { return total + BigInt(pick(row) || "0"); } catch { return total; } }, BigInt(0)).toString();
  const planHash = preview ? (withoutRefund ? preview.planHashes?.withoutRefund ?? preview.planHash : preview.planHash) : "";
  const maxOrders = preview?.limits?.maxOrders ?? 0;
  const needsCount = ready > maxOrders;
  const feeKnown = preview?.fee?.status === "known";
  const blockers: string[] = [];
  if (preview) {
    if (!preview.supported) blockers.push(preview.reason || "Unsupported by this game database.");
    else {
      if (loading) blockers.push("The list is being refreshed: wait for it before cancelling.");
      if (ready === 0) blockers.push("Nothing is ready to cancel.");
      if (!preview.cancelCode?.verified) blockers.push("The cancel code is not verified for this game build, so the sweep cannot run yet.");
      if (!preview.gameState?.ready) blockers.push(preview.gameState?.reason || "The game is not ready.");
      if (preview.jobRunning) blockers.push("A Market Bot job is running; wait until it finishes.");
      if (!feeKnown && !withoutRefund) blockers.push("The listing fee is unknown: tick \"Cancel without fee refund\" or fix the setting.");
      if (phrase !== (preview.confirmationPhrase || CONFIRMATION_PHRASE)) blockers.push(`Type ${preview.confirmationPhrase || CONFIRMATION_PHRASE} to confirm.`);
      if (needsCount && typedCount.trim() !== String(ready)) blockers.push(`More than ${maxOrders} listings: type the number ${ready} to confirm.`);
    }
  }

  async function apply() {
    if (!preview || blockers.length > 0 || applying) return;
    setApplying(true);
    onError("");
    try {
      const outcome = await excludedListingsApi.apply({
        confirmation: phrase,
        planHash,
        cancelWithoutFeeRefund: withoutRefund,
        ...(needsCount ? { typedCount: typedCount.trim() } : {})
      });
      setResult(outcome);
      setPhrase("");
      setTypedCount("");
      await load();
    } catch (error) {
      onError(errorText(error));
      await load();
    } finally {
      setApplying(false);
    }
  }

  return (
    <div className="excluded-listings">
      <p className="action-help-note">
        Players can list some items on the Exchange that should never be there (Processed Ice, Solaris Coin and the items the game marks as not exchangeable). This tab finds those player listings, shows them first, and can cancel them through the game&apos;s own cancel. Expected, and to be checked in the game before the first real run: the item is not moved, it waits in the exchange inventory until the seller collects it, and the listing fee is refunded to their exchange wallet (the refund is an estimate, worked out from the fee setting). A backup is always taken before anything changes.
      </p>

      <div className="action-row">
        <button onClick={() => void load(true)} disabled={loading || applying}>Refresh</button>
        <label className="excluded-listings-check">
          <input type="checkbox" checked={withoutRefund} onChange={(event) => setWithoutRefund(event.target.checked)} disabled={applying} />
          Cancel without fee refund
        </label>
      </div>

      {loading && !preview && <div className="loading-panel"><span className="spinner" aria-hidden="true" /><strong className="loading-dots">Reading Listings</strong></div>}

      {preview && !preview.supported && <p className="action-help-note">{preview.reason || "Unsupported by this game database."}</p>}

      {preview?.supported && (
        <>
          <div className="excluded-listings-facts" aria-label="Sweep Conditions">
            <div><span>Listing fee</span><strong>{feeKnown ? `${preview.fee?.percent}% (estimate)` : "Unknown"}</strong><em>{feeKnown ? preview.fee?.source : preview.fee?.reason}</em></div>
            <div><span>Cancel code</span><strong>{preview.cancelCode?.verified ? "Verified for this build" : "Not verified for this build"}</strong></div>
            <div><span>Game</span><strong>{preview.gameState?.ready ? "Ready" : "Not ready"}</strong>{!preview.gameState?.ready && <em>{preview.gameState?.reason}</em>}</div>
            <div><span>Listings</span><strong>{ready.toLocaleString()} ready, {refusedCount.toLocaleString()} refused</strong></div>
          </div>
          {preview.exclusionSet?.note ? <p className="action-help-note" role="note">{preview.exclusionSet.note}</p> : null}
          <p className="action-help-note">{preview.fee?.note} The refund is only the current listing&apos;s fee.</p>

          {preview.rows.length === 0
            ? <p className="empty-state">No player listings of excluded items.</p>
            : (
              <div className="table-wrap exchange-table-wrap">
                <table className="data-table excluded-listings-table">
                  <thead><tr><th>Item</th><th>Order</th><th>Exchange</th><th className="exchange-num">Units listed</th><th className="exchange-num">Units left</th><th className="exchange-num">Price per unit</th><th className="exchange-num">Est. fee</th><th>Status</th></tr></thead>
                  <tbody>
                    {preview.rows.map((row) => (
                      <tr key={row.orderNumber} className={rowReady(row) ? undefined : "excluded-listings-refused"}>
                        <td className="excluded-listings-name">{row.templateId}</td>
                        <td><code>{row.orderNumber}</code></td>
                        <td>{row.exchangeId}</td>
                        <td className="exchange-num">{whole(row.unitsListed)}</td>
                        <td className="exchange-num">{whole(row.unitsRemaining)}</td>
                        <td className="exchange-num exchange-price">{whole(row.pricePerUnit)}</td>
                        <td className="exchange-num exchange-price">{row.estimatedFee === null ? "Unknown" : whole(row.estimatedFee)}</td>
                        <td>{rowReady(row) ? "Ready" : `Refused: ${row.reason}`}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr><td colSpan={3}>Ready to cancel</td><td className="exchange-num">{whole(sumUnits((row) => row.unitsListed))}</td><td className="exchange-num">{whole(sumUnits((row) => row.unitsRemaining))}</td><td /><td className="exchange-num">{feeKnown && !withoutRefund ? whole(preview.totals.estimatedFee) : "No refund"}</td><td /></tr>
                  </tfoot>
                </table>
              </div>
            )}

          <div className="excluded-listings-confirm">
            <label>
              Type {preview.confirmationPhrase || CONFIRMATION_PHRASE} to confirm
              <input value={phrase} onChange={(event) => setPhrase(event.target.value)} autoComplete="off" spellCheck={false} aria-label="Confirmation phrase" disabled={applying} />
            </label>
            {needsCount && (
              <label>
                Type the number of listings ({ready.toLocaleString()}) to confirm
                <input value={typedCount} inputMode="numeric" onChange={(event) => setTypedCount(event.target.value.replace(/\D/g, "").slice(0, 6))} autoComplete="off" aria-label="Listing count" disabled={applying} />
              </label>
            )}
            <button className="danger" onClick={() => void apply()} disabled={blockers.length > 0 || applying || loading}>{applying ? "Cancelling Listings" : "Cancel Listings"}</button>
            {blockers.length > 0 && ready > 0 && <ul className="excluded-listings-blockers" aria-label="Why the button is off">{blockers.map((text) => <li key={text}>{text}</li>)}</ul>}
          </div>
        </>
      )}

      {result && (
        <div className="excluded-listings-result" role="status" aria-label="Sweep Result">
          <h3>Result</h3>
          <p><strong>{result.done.toLocaleString()}</strong> cancelled, <strong>{result.skipped.toLocaleString()}</strong> skipped, <strong>{result.failed.toLocaleString()}</strong> failed{result.unknown ? `, ${result.unknown.toLocaleString()} unknown (check them)` : ""}{result.notAttempted ? `, ${result.notAttempted.toLocaleString()} not attempted` : ""}. Refunded {whole(result.creditedSolari)} Solari.</p>
          {result.warnings?.map((text) => <p key={text} className="action-help-note" role="alert">{text}</p>)}
          <p>Backup: {result.backup.taken ? (result.backup.name || "taken") : "none needed"}. Ledger: <code>{result.ledgerFile || "none"}</code></p>
          {result.rows.length > 0 && (
            <div className="table-wrap exchange-table-wrap">
              <table className="data-table excluded-listings-table">
                <thead><tr><th>Item</th><th>Order</th><th className="exchange-num">Units</th><th>Outcome</th></tr></thead>
                <tbody>
                  {result.rows.map((row) => (
                    <tr key={row.orderNumber}>
                      <td className="excluded-listings-name">{row.templateId}</td>
                      <td><code>{row.orderNumber}</code></td>
                      <td className="exchange-num">{whole(row.unitsListed)}</td>
                      <td>{OUTCOME_LABEL[row.outcome]}{row.reason ? `: ${row.reason}` : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="action-help-note">{result.message || SELLER_MESSAGE}</p>
        </div>
      )}
    </div>
  );
}
