import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import toast from "react-hot-toast";
import Modal from "./Modal.jsx";
import { api } from "../lib/api.js";
import { formatSupplyRequestCollectionDay } from "../lib/supplyRequests.js";
import { useAuth } from "../hooks/useAuth.jsx";
import { ATP_HELP_TEXT } from "../lib/inventoryStockDisplay.js";
import { withOperationalOverride } from "../lib/inventoryAccess.js";
import { setUnsavedWork } from "../lib/unsavedWork.js";
import "./supply-requests/supplyWorkspace.css";

function qty(value) {
  if (value === null || value === undefined || value === "") return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function packingLines(fulfilment) {
  return (fulfilment.items || []).map((line) => ({
    id: line.id,
    picked_quantity: qty(line.picked_quantity),
    fulfilled_quantity: qty(line.fulfilled_quantity),
  }));
}

export default function OperatorFulfilmentPanel({ request, open, onClose, onUpdated, emergencyOverride = false }) {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [detail, setDetail] = useState(null);
  const [lines, setLines] = useState([]);
  const [showPicked, setShowPicked] = useState(false);
  const [partialReason, setPartialReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [overrideReason, setOverrideReason] = useState(request?.__overrideReason || "");
  const [preview, setPreview] = useState(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [reconReason, setReconReason] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [loadKey, setLoadKey] = useState(0);

  useEffect(() => {
    if (!open || !request?.id) return undefined;
    let cancelled = false;
    async function loadDetail() {
    setLoading(true); setLoadError(""); setDetail(null); setLines([]);
    await api
      .get(`/restock-requests/${request.id}/fulfilment`)
      .then((payload) => {
        if (cancelled) return;
        const fulfilment = payload.fulfilment || payload.request?.fulfilment;
        setDetail(fulfilment);
        const nextLines = packingLines(fulfilment || {});
        setLines(nextLines);
        setShowPicked(nextLines.some((line) => line.picked_quantity !== line.fulfilled_quantity));
        setPartialReason(fulfilment?.partial_reason || "");
      })
      .catch((error) => { if (!cancelled) setLoadError(error.message || "Could not load fulfilment."); })
      .finally(() => { if (!cancelled) setLoading(false); });
    }
    void loadDetail();
    return () => {
      cancelled = true;
    };
  }, [open, request?.id, request?.__overrideReason, loadKey]);

  useEffect(() => {
    setUnsavedWork("fulfilment", Boolean(open && request?.id));
    return () => setUnsavedWork("fulfilment", false);
  }, [open, request?.id]);

  const requireOverride = isAdmin || emergencyOverride || Boolean(request?.__override);
  function withOverride(payload) {
    if (!requireOverride) return payload;
    return withOperationalOverride(user, payload, overrideReason || request?.__overrideReason || "");
  }

  const linkageRequired =
    Boolean(request?.linkage_required)
    || Boolean(request?.reconciliation_required)
    || Boolean(detail?.linkage_required)
    || Boolean(detail?.reconciliation_required);
  const fulfilmentLocked = String(request?.status) === "ready" && !linkageRequired;
  const overrideBlocked = requireOverride && String(overrideReason || "").trim().length < 10;

  const summary = useMemo(
    () =>
      (detail?.items || []).map((line) => {
        const draft = lines.find((row) => Number(row.id) === Number(line.id)) || {};
        return {
          ...line,
          picked_quantity: qty(draft.picked_quantity),
          fulfilled_quantity: qty(draft.fulfilled_quantity),
        };
      }),
    [detail, lines],
  );
  const shortages = summary.filter((line) => qty(line.reserved_quantity) < qty(line.requested_quantity));
  const hasShortage = shortages.length > 0;
  const packIsPartial = summary.some((line) => line.fulfilled_quantity < qty(line.requested_quantity));
  const hasPackedItems = summary.some((line) => line.fulfilled_quantity > 0);
  const validQuantities = summary.every((line) =>
    Number.isInteger(line.fulfilled_quantity) && line.fulfilled_quantity >= 0
    && Number.isInteger(line.picked_quantity) && line.picked_quantity >= line.fulfilled_quantity
    && line.picked_quantity <= qty(line.reserved_quantity)
    && line.fulfilled_quantity <= qty(line.requested_quantity));
  const canMarkReady = hasPackedItems && validQuantities && (!packIsPartial || partialReason.trim().length >= 10);

  function packReservedItems() {
    setLines(summary.map((line) => ({
      id: line.id,
      picked_quantity: qty(line.reserved_quantity),
      fulfilled_quantity: qty(line.reserved_quantity),
    })));
  }

  function updatePackedQuantity(id, value) {
    const packed = qty(value);
    setLines((current) => current.map((line) => {
      if (line.id !== id) return line;
      const separatelyPicked = line.picked_quantity > line.fulfilled_quantity ? line.picked_quantity : 0;
      return {
        ...line,
        fulfilled_quantity: packed,
        picked_quantity: showPicked ? line.picked_quantity : Math.max(separatelyPicked, packed),
      };
    }));
  }

  async function save({ refresh = false } = {}) {
    if (!request?.id) return;
    setSaving(true);
    try {
      const changes = refresh ? { resolve_shortages: true } : {
        lines,
        expected_updated_at: detail.fulfilment.updated_at,
        partial_approved: false,
        partial_reason: packIsPartial ? partialReason.trim() : "",
      };
      const payload = await api.patch(`/restock-requests/${request.id}/fulfilment`, withOverride(changes));
      setDetail(payload.fulfilment);
      setLines(packingLines(payload.fulfilment));
      toast.success(refresh ? "Reservations refreshed. Check the batches again before marking ready." : "Packing draft saved.");
      await onUpdated?.();
    } catch (error) {
      toast.error(error.message || "Could not update fulfilment.");
    } finally {
      setSaving(false);
    }
  }

  async function markReady() {
    if (!request?.id) return;
    setSaving(true);
    try {
      await api.patch(`/restock-requests/${request.id}`, withOverride({
        status: "ready",
        packing: {
          lines,
          expected_updated_at: detail.fulfilment.updated_at,
          partial_approved: packIsPartial,
          partial_reason: packIsPartial ? partialReason.trim() : "",
        },
      }));
      toast.success("Supply marked ready.");
      await onUpdated?.();
      onClose?.();
    } catch (error) {
      toast.error(error.message || "Could not mark supply ready.");
    } finally {
      setSaving(false);
    }
  }

  async function openReconciliationPreview() {
    if (!request?.id || previewLoading || saving) return;
    setPreviewLoading(true);
    try {
      const payload = await api.get(`/restock-requests/${request.id}/reconcile/preview`);
      setPreview(payload.preview || payload);
      setReconReason("");
      setPreviewOpen(true);
    } catch (error) {
      toast.error(error.message || "Could not load the request review.");
    } finally {
      setPreviewLoading(false);
    }
  }

  async function confirmReconciliation() {
    if (!request?.id || saving) return;
    if (String(reconReason || "").trim().length < 10) {
      toast.error("Enter a review note of at least 10 characters.");
      return;
    }
    setSaving(true);
    try {
      const payload = await api.post(`/restock-requests/${request.id}/reconcile`, withOverride({
        reason: String(reconReason).trim(),
        preview_token: preview?.preview_token,
      }));
      const fulfilment = payload.fulfilment || payload.request?.fulfilment;
      if (fulfilment) {
        setDetail(fulfilment);
        const nextLines = packingLines(fulfilment);
        setLines(nextLines);
        setShowPicked(nextLines.some((line) => line.picked_quantity !== line.fulfilled_quantity));
        setPartialReason(fulfilment.partial_reason || "");
      }
      setPreviewOpen(false);
      setPreview(null);
      toast.success(payload.explanation || "Fulfilment linked.");
      await onUpdated?.(payload);
    } catch (error) {
      toast.error(error.message || "Could not apply this review.");
    } finally {
      setSaving(false);
    }
  }

  async function reconcile() {
    await openReconciliationPreview();
  }

  return (
    <>
    <Modal
      open={open}
      onClose={() => { if (!saving) onClose?.(); }}
      title={`Fulfil request #${request?.id || ""}`}
      description={
        request
          ? `Dr. ${request.doctor_name} · collect ${formatSupplyRequestCollectionDay(request.collection_date)}`
          : "Pick reserved stock and lock the pack."
      }
      size="xl"
      className="supply-preparation-dialog"
    >
      {loading || (!detail && !loadError) ? <p role="status" className="py-8 text-sm text-slate-600">Loading pack details…</p> : loadError ? <div role="alert" className="rounded-2xl bg-rose-50 p-4 text-sm text-rose-800">{loadError}<button type="button" onClick={() => setLoadKey(value => value + 1)} className="ml-3 min-h-11 rounded-full border border-rose-200 px-4">Retry</button></div> : <>
      {requireOverride ? (
        <div className="mb-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-950">
          <p className="font-semibold">Emergency operational override</p>
          <p className="mt-1 text-xs">
            Routine picking and readiness are operator actions. Enter a reason of at least 10 characters to proceed.
          </p>
          <textarea
            value={overrideReason}
            onChange={(event) => setOverrideReason(event.target.value)}
            rows={3}
            className="mt-2 w-full rounded-xl border border-rose-200 px-3 py-2"
            placeholder="Why an operator cannot complete this action now"
          />
        </div>
      ) : null}
      {linkageRequired ? (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          <p className="font-semibold">Stock information needs review</p>
          <p className="mt-1 text-xs">
            Check the proposed quantities and batches before applying them. Opening the review does not change stock.
          </p>
          <button
            type="button"
            disabled={saving || previewLoading || overrideBlocked}
            onClick={reconcile}
            className="mt-3 min-h-11 rounded-xl bg-[#2d8f98] px-3 py-2 text-xs font-bold text-white disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-600"
          >
            {previewLoading ? "Loading review…" : "Review stock information"}
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {fulfilmentLocked ? (
            <p className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
              The pack is ready. Confirm handover once you have handed over the supplies.
            </p>
          ) : null}
          {hasShortage ? (
            <section aria-label="Stock shortages" className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950">
              <h3 className="flex items-center gap-2 font-semibold">
                <AlertTriangle aria-hidden="true" className="size-4 shrink-0" /> Stock shortages
              </h3>
              <ul className="mt-2 divide-y divide-amber-200">
                {shortages.map((line) => (
                  <li key={line.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-1.5">
                    <span className="min-w-0 break-words font-medium">{line.item_name}</span>
                    <span className="font-semibold tabular-nums">{qty(line.requested_quantity)} requested · {qty(line.reserved_quantity)} reserved</span>
                  </li>
                ))}
              </ul>
              {!fulfilmentLocked ? (
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                  <p className="max-w-lg">Approve a partial pack with a reason, or refresh reservations after new stock arrives.</p>
                  <button
                    type="button"
                    disabled={saving || overrideBlocked}
                    onClick={() => save({ refresh: true })}
                    className="min-h-11 rounded-xl border border-amber-300 bg-white px-3 font-semibold disabled:opacity-50"
                  >
                    Refresh reservations
                  </button>
                </div>
              ) : null}
            </section>
          ) : null}
          {!fulfilmentLocked ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-slate-600">Check the batches against the physical pack before recording quantities.</p>
              <button
                type="button"
                disabled={saving || !summary.some((line) => qty(line.reserved_quantity) > 0)}
                onClick={packReservedItems}
                className="min-h-11 w-full rounded-xl bg-[#17626a] px-4 text-sm font-semibold text-white disabled:opacity-50 sm:w-auto"
              >
                Pack all reserved items
              </button>
            </div>
          ) : null}

          <div className="overflow-x-auto rounded-2xl border border-slate-200">
            <table className="min-w-full text-sm">
              <thead className="bg-slate-50 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="px-3 py-2 text-left">Item</th>
                  <th className="px-3 py-2 text-right">Requested</th>
                  <th className="px-3 py-2 text-right">Reserved</th>
                  {hasShortage ? <th className="px-3 py-2 text-right" title={ATP_HELP_TEXT}>Available</th> : null}
                  {showPicked ? <th className="px-3 py-2 text-right">Picked</th> : null}
                  <th className="px-3 py-2 text-right">Packed</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {summary.map((line) => (
                  <tr key={line.id}>
                    <td className="px-3 py-2">
                      <div className="font-semibold text-slate-800">{line.item_name}</div>
                      <div className="text-[11px] text-slate-400">
                        {(line.allocations || [])
                          .map((batch) =>
                            `B${batch.batch_id} ${batch.is_non_expiring ? "non-expiring" : batch.expiry_date || "expiry missing"} ×${batch.quantity}`,
                          )
                          .join(" · ") || "No batches"}
                      </div>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{qty(line.requested_quantity)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{qty(line.reserved_quantity)}</td>
                    {hasShortage ? <td className="px-3 py-2 text-right tabular-nums">{qty(line.available_to_promise)}</td> : null}
                    {showPicked ? <td className="px-3 py-2 text-right">
                      <input
                        type="number"
                        aria-label={`Picked quantity for ${line.item_name}`}
                        min="0"
                        disabled={fulfilmentLocked || saving}
                        className="min-h-11 w-16 rounded-lg border border-slate-200 px-2 py-1 text-right disabled:bg-slate-100"
                        value={qty(line.picked_quantity)}
                        onChange={(event) =>
                          setLines((current) =>
                            current.map((row) =>
                              Number(row.id) === Number(line.id)
                                ? {
                                    ...row,
                                    picked_quantity:
                                      event.target.value === "" ? 0 : Number(event.target.value),
                                  }
                                : row,
                            ),
                          )
                        }
                      />
                    </td> : null}
                    <td className="px-3 py-2 text-right">
                      <input
                        type="number"
                        aria-label={`Packed quantity for ${line.item_name}`}
                        min="0"
                        disabled={fulfilmentLocked || saving}
                        max={line.reserved_quantity}
                        className="min-h-11 w-16 rounded-lg border border-slate-200 px-2 py-1 text-right disabled:bg-slate-100"
                        value={qty(line.fulfilled_quantity)}
                        onChange={(event) => updatePackedQuantity(line.id, event.target.value)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {fulfilmentLocked ? null : (
            <div className="grid gap-3 border-t border-slate-200 pt-3">
              {!validQuantities ? (
                <p className="text-sm text-rose-700" role="alert">Use whole quantities within the reservation. Every packed unit must also be picked.</p>
              ) : null}
              {packIsPartial && hasPackedItems ? (
                <label className="block text-sm font-semibold text-slate-700">
                  Reason for partial fulfilment
                  <textarea
                    value={partialReason}
                    onChange={(event) => setPartialReason(event.target.value)}
                    disabled={saving}
                    placeholder="Enter at least 10 characters"
                    className="mt-1 block w-full rounded-2xl border border-slate-200 px-3 py-2 text-sm font-normal"
                    rows={2}
                  />
                </label>
              ) : null}
              <button
                type="button"
                disabled={saving || overrideBlocked || !canMarkReady}
                onClick={markReady}
                className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-[#17626a] px-4 text-sm font-bold text-white disabled:opacity-50 sm:w-auto sm:justify-self-end"
              >
                <CheckCircle2 aria-hidden="true" className="size-4" />
                {packIsPartial && hasPackedItems ? "Approve partial & mark ready" : "Mark supply ready"}
              </button>
              <details key={request?.id} className="rounded-xl border border-slate-200 px-3">
                <summary className="min-h-11 cursor-pointer py-2.5 text-sm font-semibold text-slate-700">
                  More packing options
                </summary>
                <div className="flex flex-wrap gap-2 pb-3">
                  <button
                    type="button"
                    disabled={saving || overrideBlocked || !validQuantities}
                    onClick={() => save()}
                    className="min-h-11 rounded-xl border border-slate-200 px-3 text-sm font-semibold text-slate-700 disabled:opacity-50"
                  >
                    Save packing draft
                  </button>
                  <button
                    type="button"
                    aria-pressed={showPicked}
                    disabled={saving}
                    onClick={() => setShowPicked(!showPicked)}
                    className="min-h-11 rounded-xl border border-slate-200 px-3 text-sm font-semibold text-slate-700 disabled:opacity-50"
                  >
                    {showPicked ? "Hide picked quantities" : "Adjust picked quantities"}
                  </button>
                  {!hasShortage ? (
                    <button
                      type="button"
                      disabled={saving || overrideBlocked}
                      onClick={() => save({ refresh: true })}
                      className="min-h-11 rounded-xl border border-slate-200 px-3 text-sm font-semibold text-slate-700 disabled:opacity-50"
                    >
                      Refresh reservations
                    </button>
                  ) : null}
                </div>
              </details>
            </div>
          )}
        </div>
      )}
      </>}
    </Modal>
    <Modal
      open={previewOpen}
      onClose={() => {
        if (saving) return;
        setPreviewOpen(false);
      }}
      title={`Review stock information #${preview?.request_number || request?.id || ""}`}
      description="This preview does not change inventory until you confirm."
      size="xl"
    >
      {preview ? (
        <div className="space-y-4 text-sm text-slate-700">
          <div className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3">
            <p><strong>Request #{preview.request_number}</strong> · {preview.current_status} → {preview.resulting_status}</p>
            <p>Dr. {preview.doctor_name} · collect {formatSupplyRequestCollectionDay(preview.collection_date)}</p>
            <p className="mt-2 text-xs">{preview.explanation}</p>
          </div>
          <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-amber-950">
            {preview.warning}
          </div>
          <div className="overflow-x-auto rounded-2xl border border-slate-200">
            <table className="min-w-full text-xs">
              <thead className="bg-slate-50 uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="px-3 py-2 text-left">Item</th>
                  <th className="px-3 py-2 text-right">Requested</th>
                  <th className="px-3 py-2 text-right">Currently reserved</th>
                  <th className="px-3 py-2 text-right">Proposed reserved</th>
                  <th className="px-3 py-2 text-right">Proposed picked</th>
                  <th className="px-3 py-2 text-right">Proposed fulfilled</th>
                  <th className="px-3 py-2 text-right" title={ATP_HELP_TEXT}>Available</th>
                  <th className="px-3 py-2 text-right">Shortage</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(preview.lines || []).map((line) => (
                  <tr key={line.request_item_id}>
                    <td className="px-3 py-2">
                      <div className="font-semibold text-slate-800">{line.item_name}</div>
                      <ul className="mt-1 space-y-0.5 text-[11px] text-slate-500">
                        {(line.allocations || []).length ? (line.allocations || []).map((batch) => (
                          <li key={`${batch.batch_id}-${batch.quantity}`}>
                            Batch {batch.batch_id} · {batch.expiry_date || (batch.is_non_expiring ? "Non-expiring" : "Expiry missing")} · qty {batch.quantity} · {batch.usability}
                          </li>
                        )) : <li>No eligible batches</li>}
                      </ul>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{qty(line.requested_quantity)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{qty(line.currently_reserved)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{qty(line.proposed_reserved)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{qty(line.proposed_picked)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{qty(line.proposed_fulfilled)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{qty(line.available_to_promise)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-rose-700">{qty(line.shortage_quantity)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {preview.partial_fulfilment ? (
            <p className="text-xs font-semibold text-amber-800">
              Partial fulfilment is proposed. Confirmation will not auto-approve it.
            </p>
          ) : null}
          <label className="block text-xs font-semibold uppercase tracking-wider text-slate-500">
            Review note
            <textarea
              value={reconReason}
              onChange={(event) => setReconReason(event.target.value.slice(0, 500))}
              rows={3}
              minLength={10}
              placeholder="Explain what was checked (at least 10 characters)"
              className="mt-1 w-full rounded-2xl border border-slate-200 px-3 py-2 text-sm font-normal normal-case text-slate-800"
            />
          </label>
          <div className="flex flex-wrap justify-end gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => setPreviewOpen(false)}
              className="min-h-11 rounded-xl border border-slate-200 px-4 text-sm font-semibold text-slate-700"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || String(reconReason || "").trim().length < 10}
              onClick={confirmReconciliation}
              className="min-h-11 rounded-xl bg-[#2d8f98] px-4 text-sm font-bold text-white disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-600"
            >
              {saving ? "Applying…" : "Apply review"}
            </button>
          </div>
        </div>
      ) : (
        <p className="text-sm text-slate-500">Loading preview…</p>
      )}
    </Modal>
    </>
  );
}
