import { Fragment, useEffect, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import toast from "react-hot-toast";
import SectionCard from "./SectionCard.jsx";
import ConfirmDialog from "./ConfirmDialog.jsx";
import { api } from "../lib/api.js";
import { useAuth } from "../hooks/useAuth.jsx";
import { useIsMobile, DENSE_TABLE_BREAKPOINT } from "../hooks/useIsMobile.js";
import { canCountStocktake, canReviewStocktake, withOperationalOverride } from "../lib/inventoryAccess.js";
import StocktakeEntry from "./StocktakeEntry.jsx";
import { ShipmentHold, ShortageFields, SurplusLotFields } from "./StocktakeLineDetails.jsx";
import { surplusLotReady } from "../lib/stocktakeReview.js";
import EmergencyOverrideDialog from "./EmergencyOverrideDialog.jsx";

function isBlankCount(value) {
  return value === null || value === undefined || String(value).trim() === "";
}

function formatCountDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function formatSignedCount(value) {
  if (value == null || value === "") return "—";
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  if (n === 0) return "0";
  return n > 0 ? `+${n}` : `−${Math.abs(n)}`;
}

function formatCountValue(value) {
  if (value == null || value === "") return "—";
  const n = Number(value);
  return Number.isFinite(n) ? String(n) : "—";
}

function formatSavedAt(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

function lineMovements(line) {
  return Array.isArray(line?.movements_since) ? line.movements_since : [];
}

function isCountMismatch(line) {
  return Number(line?.variance || 0) !== 0;
}

function hasUnexplainedMovement(line) {
  return Number(line?.unexplained_movement_quantity || 0) !== 0;
}

function countStatusLabel(status) {
  return {
    draft: "Not started",
    in_progress: "In progress",
    recount_required: "Recount required",
    submitted: "Awaiting approval",
    approved: "Approved",
    rejected: "Rejected",
    applied: "Completed",
    cancelled: "Cancelled",
  }[status] || status;
}

function InventoryStocktakePanel({ folders = [], items = [], doctors = [], onApplied, sessions = [], requestedSessionId = "", choosingLocation, onNavigate, countSummary }) {
  const { user } = useAuth();
  const canCount = canCountStocktake(user);
  const canReview = canReviewStocktake(user);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const isMobile = useIsMobile(DENSE_TABLE_BREAKPOINT);
  const [scope, setScope] = useState("");
  const [historyStatus, setHistoryStatus] = useState("");
  const [historyQuery, setHistoryQuery] = useState("");
  const [sheetQuery, setSheetQuery] = useState("");
  const [scopePreview, setScopePreview] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [retry, setRetry] = useState(0);
  const [showRecord, setShowRecord] = useState(false);
  const [detailsDirty, setDetailsDirty] = useState(false);
  const [active, setActive] = useState(null);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmFullOpen, setConfirmFullOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [reviewMismatchesOnly, setReviewMismatchesOnly] = useState(false);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [lastSavedAt, setLastSavedAt] = useState("");
  const [applying, setApplying] = useState(false);
  const [baselineOpen, setBaselineOpen] = useState(false);
  const bagDoctors = useMemo(
    () => (Array.isArray(doctors) ? doctors.filter((doctor) => doctor?.id) : []),
    [doctors],
  );
  const stockFolders = useMemo(
    () => (Array.isArray(folders)
      ? folders.filter((folder) => String(folder?.name || "").trim().toLowerCase() !== "services")
      : []),
    [folders],
  );
  const stockItems = useMemo(
    () => (Array.isArray(items)
      ? items.filter((item) => String(item?.item_kind || "stock") === "stock")
      : []),
    [items],
  );
  const isBagScope = String(scope).startsWith("bag:");
  const bagDoctorId = isBagScope ? Number(String(scope).slice(4)) || null : null;
  const selectedBagDoctor = bagDoctorId
    ? bagDoctors.find((doctor) => Number(doctor.id) === bagDoctorId)
    : null;
  const scopedItems = useMemo(() => {
    if (isBagScope) return [];
    return scope && scope !== "all"
      ? stockItems.filter((item) => String(item.folder_id) === String(scope))
      : stockItems;
  }, [stockItems, scope, isBagScope]);
  const selectedFolderName = !scope
    ? "No location selected"
    : isBagScope
      ? `${String(selectedBagDoctor?.full_name || "Doctor").trim()}'s bag`
      : scope === "all"
        ? "All OCS folders"
        : stockFolders.find((folder) => String(folder.id) === String(scope))?.name || "Selected folder";
  const fullCatalogue = scope === "all" || isBagScope;
  const scopeChosen = Boolean(scope);
  const historyQueryText = historyQuery.trim().toLowerCase();
  const historyMatches = useMemo(() => {
    return (sessions || []).filter((session) => {
      if (!isClosedSession(session.status)) return false;
      if (historyStatus && String(session.status) !== historyStatus) return false;
      if (!historyQueryText) return true;
      const haystack = [
        `count #${session.id}`,
        session.folder_name,
        countStatusLabel(session.status),
        session.assigned_counter_name,
        session.created_by_name,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      const digits = historyQueryText.replace(/\D/g, "");
      return haystack.includes(historyQueryText) || (digits && String(session.id) === digits);
    });
  }, [sessions, historyStatus, historyQueryText]);

  useEffect(() => {
    setLoadError("");
    if (!scopeChosen) {
      setScopePreview(null);
      return undefined;
    }
    let cancelled = false;
    const params = new URLSearchParams();
    if (isBagScope && bagDoctorId) {
      params.set("doctor_id", String(bagDoctorId));
    } else if (!fullCatalogue && scope) {
      params.set("folder_id", String(scope));
    }
    const suffix = params.toString() ? `?${params.toString()}` : "";
    api
      .get(`/inventory/stocktake/scope${suffix}`)
      .then((payload) => {
        if (!cancelled) setScopePreview(payload);
      })
      .catch((error) => {
        if (!cancelled) setLoadError(error.message || "Could not load the location.");
      });
    return () => {
      cancelled = true;
    };
  }, [scope, fullCatalogue, scopeChosen, isBagScope, bagDoctorId, retry]);

  useEffect(() => {
    if (!requestedSessionId) return;
    let current = true;
    setLoadError("");
    api.get(`/inventory/stocktake/sessions/${encodeURIComponent(requestedSessionId)}`)
      .then(({ session }) => {
        if (!current) return;
        setActive(session);
        setReviewMismatchesOnly(session.status === "submitted" && canReview && session.discrepancy_count > 0);
        setLastSavedAt(session.last_saved_at || "");
      })
      .catch((error) => {
        if (current) setLoadError(error.message || "Could not open this count.");
      });
    return () => { current = false; };
  }, [requestedSessionId, canReview, retry]);

  async function startStocktakeSession({ confirmAll = false } = {}) {
    if (!scopeChosen) return;
    if (fullCatalogue && !confirmAll) {
      setConfirmFullOpen(true);
      return;
    }
    setCreating(true);
    try {
      const payload = await api.post("/inventory/stocktake/sessions", {
        folder_id: isBagScope || fullCatalogue ? null : Number(scope),
        doctor_id: bagDoctorId,
        confirm_all: fullCatalogue || isBagScope,
        expected_item_count: scopePreview?.item_count ?? scopedItems.length,
        scope_token: scopePreview?.scope_token,
      });
      onNavigate({ sessionId: payload.session.id });
      toast.success("Stock count started. Enter the quantities on the shelf.");
    } catch (error) {
      if (error.status === 409) {
        setConfirmFullOpen(false);
        setScopePreview(null);
        setRetry((value) => value + 1);
      }
      toast.error(error.message || "Could not start the stock count.");
    } finally {
      setCreating(false);
    }
  }

  async function createSession() {
    await startStocktakeSession();
  }

  function isClosedSession(status) {
    return ["rejected", "cancelled", "applied"].includes(status);
  }

  async function cancelSession() {
    if (!active) return;
    setSaving(true);
    try {
      await api.post(`/inventory/stocktake/sessions/${active.id}/cancel`);
      onNavigate({});
      setCancelOpen(false);
      toast.success("Stock count cancelled. Stock was not changed.");
      await onApplied?.();
    } catch (error) {
      toast.error(error.message || "Could not cancel this count.");
    } finally {
      setSaving(false);
    }
  }

  async function review(decision) {
    if (!active) return;
    if (decision === "rejected" && String(rejectReason).trim().length < 10) {
      toast.error("A reason of at least 10 characters is required to reject this session.");
      return;
    }
    try {
      if (decision === "approved") {
        const missingCost = (active.items || []).find(
          (line) => line.needs_shortage_cost && !line.left_unchanged && !(Number(line.shortage_unit_cost) > 0),
        );
        if (missingCost) {
          toast.error(
            `Add a cost for ${missingCost.item_name} before this count can record wastage for units that have no lot.`,
          );
          return;
        }
        if (surplusPayloadLines().length) await saveNewLots();
      }
      const payload = await api.post(`/inventory/stocktake/sessions/${active.id}/review`, {
        decision,
        reason: rejectReason,
      });
      setActive(payload.session);
      setRejectReason("");
      if (decision === "rejected") {
        toast.success("Stock count rejected.");
      } else if (payload.session?.status === "applied") {
        toast.success("This count is now the official stock count.");
      } else {
        toast.success("Approved. Apply differences to update stock.");
      }
      await onApplied?.();
    } catch (error) {
      toast.error(error.message || "Could not review this session.");
    }
  }

  function surplusPayloadLines() {
    return (active?.items || [])
      .filter((line) => line.needs_new_lot || line.needs_shortage)
      .map((line) => ({
        id: line.id,
        surplus_expiry_date: line.surplus_expiry_date || "",
        surplus_is_non_expiring: Boolean(line.surplus_is_non_expiring),
        surplus_unit_cost: line.surplus_unit_cost ?? "",
        surplus_supplier_name: line.surplus_supplier_name || "",
        surplus_received_date: line.surplus_received_date || "",
        shortage_reason: line.shortage_reason || "",
        shortage_unit_cost: line.shortage_unit_cost ?? "",
        shortage_doctor_id: line.shortage_doctor_id || null,
      }));
  }

  async function saveNewLots() {
    if (!active) return;
    const lines = surplusPayloadLines();
    if (!lines.length) return;
    setSaving(true);
    try {
      const payload = await api.patch(`/inventory/stocktake/sessions/${active.id}/new-lots`, { lines });
      setActive(payload.session);
      setDetailsDirty(false);
      toast.success("Count details saved.");
    } catch (error) {
      toast.error(error.message || "Could not save new lot details.");
      throw error;
    } finally {
      setSaving(false);
    }
  }

  async function applySession() {
    if (!active || applying) return;
    const unexplainedShortage = (active.items || []).some((line) => line.needs_shortage && !line.left_unchanged && !["wasted", "expired"].includes(line.shortage_reason));
    if (unexplainedShortage) {
      toast.error("Mark the missing supply as wasted or expired.");
      return;
    }
    const missingCost = (active.items || []).find(
      (line) => line.needs_shortage_cost && !line.left_unchanged && !(Number(line.shortage_unit_cost) > 0),
    );
    if (missingCost) {
      toast.error(`Add a cost for ${missingCost.item_name} before this count can record wastage for units that have no lot.`);
      return;
    }
    const missingLot = (active.items || []).some((line) => line.needs_new_lot && !line.left_unchanged && !surplusLotReady(line));
    if (missingLot) {
      toast.error("Enter the new lot expiry, supplier, and delivery date before applying.");
      return;
    }
    const surplusLines = surplusPayloadLines();
    setApplying(true);
    try {
      const payload = await api.post(`/inventory/stocktake/sessions/${active.id}/apply`, {
        lines: surplusLines,
      });
      setActive(payload.session);
      toast.success(payload.idempotent ? "Adjustments were already applied." : "Approved variances applied.");
      await onApplied?.();
    } catch (error) {
      if (error.status === 409 && error.data?.session) {
        setActive(error.data.session);
      }
      toast.error(error.message || "Could not apply this session.");
    } finally {
      setApplying(false);
    }
  }

  async function setOpeningBalance() {
    if (!active?.can_set_opening_balance || applying) return;
    setApplying(true);
    try {
      const { session } = await api.post(`/inventory/stocktake/sessions/${active.id}/opening-balance`, { confirm: true });
      setActive(session);
      setReviewMismatchesOnly(false);
      setBaselineOpen(false);
      toast.success("Warehouse opening balance recorded.");
      await onApplied?.();
    } catch (error) {
      toast.error(error.message || "Could not record the opening balance.");
    } finally {
      setApplying(false);
    }
  }

  async function exportSession() {
    if (!active) return;
    try {
      const { blob, filename } = await api.getBlob(`/inventory/stocktake/sessions/${active.id}/export.csv`);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename || `stock-count-${active.id}.csv`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      toast.error(error.message || "CSV export failed.");
    }
  }

  function updateSurplus(id, patch) {
    setDetailsDirty(true);
    setActive((current) => ({
      ...current,
      items: current.items.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    }));
  }

  const rows = active?.items || [];
  const submitted = ["submitted", "approved", "rejected", "applied"].includes(active?.status);
  const recountRequired = active?.status === "recount_required";
  const countedNow = (active?.items || []).filter((line) => !line.left_unchanged && !isBlankCount(line.physical_quantity)).length;
  const leftUnchangedCount = (active?.items || []).filter((line) => line.left_unchanged).length;
  const canCancelCount = Boolean(
    (canCount || canReview) &&
      active &&
      ["draft", "in_progress", "recount_required", "submitted", "approved"].includes(active.status),
  );
  const canEditCounts = Boolean(canCount && active && ["draft", "in_progress", "recount_required"].includes(active.status));
  const total = Number(active?.item_count || rows.length);
  const surplusRows = rows.filter((line) => line.needs_new_lot && !line.left_unchanged);
  const canEditNewLots = Boolean(
    (canCount || canReview) && active && ["draft", "in_progress", "recount_required", "submitted", "approved"].includes(active.status),
  );
  const surplusLotsReady = surplusRows.every((line) => surplusLotReady(line));
  const shortageReady = rows
    .filter((line) => line.needs_shortage && !line.left_unchanged)
    .every(
      (line) =>
        ["wasted", "expired"].includes(line.shortage_reason) &&
        (!line.needs_shortage_cost || Number(line.shortage_unit_cost) > 0),
    );
  const mismatchRows = rows.filter((line) => !line.left_unchanged && (isCountMismatch(line) || hasUnexplainedMovement(line)));
  const sheetQueryText = sheetQuery.trim().toLowerCase();
  function matchesSheet(line) {
    if (!sheetQueryText) return true;
    return String(line.item_name || "").toLowerCase().includes(sheetQueryText);
  }
  const visibleRows = (submitted && reviewMismatchesOnly ? mismatchRows : rows).filter(matchesSheet);
  const sheetColumnCount = 2 + (submitted ? 5 : 0) + (recountRequired ? 1 : 0);
  const overlapping = scopeChosen && scopePreview?.open_session;
  const resume = overlapping && (sessions.find((entry) => entry.id === overlapping.id) || overlapping);
  const openCounts = sessions.filter((entry) => !isClosedSession(entry.status));
  const activeLocation = sessions.find((entry) => entry.id === active?.id)?.folder_name ||
    (active?.owner_doctor_id
      ? `${bagDoctors.find((doctor) => doctor.id === active.owner_doctor_id)?.full_name || "Doctor"}'s bag`
      : active?.folder_id ? stockFolders.find((folder) => folder.id === active.folder_id)?.name : "All OCS folders");
  const collapsedRecord = active && (isClosedSession(active.status) || (!canReview && submitted));
  const recordMessage = {
    cancelled: "This count was cancelled. It made no changes to stock.",
    rejected: "The administrator rejected this count. It made no changes to stock.",
    applied: active?.opening_balance_applied ? "Warehouse opening balance recorded. All quantity differences from this count are closed." : "This count has been recorded in stock.",
    submitted: "Sent to the administrator for review.",
    approved: "Approved. The administrator can now record the differences.",
  }[active?.status];
  const primary = "inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[#23797f] px-4 text-sm font-semibold text-white disabled:opacity-50";
  const secondary = "inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-200 px-4 text-sm font-semibold text-slate-700";
  const showHome = !requestedSessionId && !choosingLocation;
  async function leaveRecord(options) {
    if (detailsDirty) {
      try { await saveNewLots(); } catch { return; }
    }
    onNavigate(options);
  }
  function openLabel(entry) {
    if (entry.status === "recount_required" && canCount) {
      return entry.conflict_count ? `Recount ${entry.conflict_count} ${entry.conflict_count === 1 ? "item" : "items"}` : "Recount items";
    }
    if (["submitted", "approved"].includes(entry.status)) return canReview ? "Review count" : "View count";
    return canCount ? "Continue count" : "View count";
  }

  return (
    <>
    <SectionCard title={choosingLocation ? "Where are you counting?" : undefined}>
      {loadError && <div role="alert" className="mb-3 text-sm text-rose-800">{loadError} <button type="button" className={secondary} onClick={() => setRetry((value) => value + 1)}>Try again</button></div>}
      {requestedSessionId && !active && <>
        {!loadError && <p role="status">Opening count…</p>}
        {loadError && <button type="button" className={secondary} onClick={() => onNavigate({})}>All counts</button>}
      </>}
      {showHome && <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div><h3 className="font-semibold text-slate-900">Open counts</h3>
            {!openCounts.length && <p className="mt-1 text-sm text-slate-600">No counts are open.</p>}
            {!canCount && <p className="mt-1 text-sm text-slate-600">Operators count stock. Administrators review submitted counts.</p>}
          </div>
          <button type="button" className={canCount ? primary : secondary} onClick={() => onNavigate({ newCount: true })}>
            {canCount && <Plus className="size-4" />}{canCount ? "New stock count" : "Emergency operational override"}
          </button>
        </div>
        {openCounts.length > 0 && <ul className="divide-y divide-slate-200">
          {openCounts.map((entry) => <li key={entry.id}>
            <button type="button" onClick={() => onNavigate({ sessionId: entry.id })}
              className="flex min-h-14 w-full flex-wrap items-center justify-between gap-2 py-3 text-left">
              <span><strong className="block text-sm text-slate-900">{entry.folder_name}</strong>
                <span className="text-xs text-slate-600">Count #{entry.id} · {countStatusLabel(entry.status)}</span></span>
              <span className="text-sm font-semibold text-[#23797f]">{openLabel(entry)}</span>
            </button>
          </li>)}
        </ul>}
      </div>}
      {choosingLocation && !requestedSessionId && <>
      <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-end">
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs font-semibold uppercase tracking-wide text-slate-500">
          Location
          <select
            value={scope}
            onChange={(event) => {
              setScope(event.target.value);
              setScopePreview(null);
              setConfirmFullOpen(false);
            }}
            className="min-h-11 rounded-xl border border-slate-200 px-3 py-2 text-sm font-normal normal-case text-slate-800"
          >
            <option value="">Select a location…</option>
            <optgroup label="Warehouse">
              <option value="all">All OCS folders</option>
              {stockFolders.map((folder) => (
                <option key={folder.id} value={folder.id}>
                  {folder.name}
                </option>
              ))}
            </optgroup>
            {bagDoctors.length ? (
              <optgroup label="Doctor bags">
                {bagDoctors.map((doctor) => (
                  <option key={`bag-${doctor.id}`} value={`bag:${doctor.id}`}>
                    {String(doctor.full_name || "Doctor").trim()}'s bag
                  </option>
                ))}
              </optgroup>
            ) : null}
          </select>
        </label>
        <button type="button" className={primary}
          disabled={creating || !scopePreview?.scope_token || (!resume && !scopePreview?.item_count)}
          onClick={resume ? () => onNavigate({ sessionId: resume.id }) : canCount ? createSession : () => setOverrideOpen(true)}>
          {resume ? openLabel(resume) : canCount ? "Start stock count" : "Emergency operational override"}
        </button>
      </div>
      {scopeChosen && !loadError && <p role="status" className="mb-3 text-sm text-slate-600">
        {!scopePreview ? "Checking location…" : resume
          ? `Count #${resume.id} already covers stock here. Open it or choose another location.`
          : scopePreview.item_count ? `${scopePreview.item_count} items in ${selectedFolderName}.` : "There are no stock items at this location."}
      </p>}
      <button type="button" className="min-h-11 text-sm font-semibold text-[#23797f]" onClick={() => onNavigate({})}>All counts</button>
      </>}
      {showHome && sessions.some((entry) => isClosedSession(entry.status)) && (
        <details className="mt-5 border-t border-slate-200 pt-2">
          <summary className="cursor-pointer py-3 text-sm font-semibold text-slate-700">Past counts</summary>
          <div className="space-y-2">
          <div className="flex flex-col gap-2 sm:flex-row">
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs font-semibold uppercase tracking-wide text-slate-500">
              Count status
              <select
                value={historyStatus}
                onChange={(event) => setHistoryStatus(event.target.value)}
                className="min-h-11 rounded-xl border border-slate-200 px-3 py-2 text-sm font-normal normal-case text-slate-800"
              >
                <option value="">Filter by status</option>
                <option value="applied">Completed</option>
                <option value="rejected">Rejected</option>
                <option value="cancelled">Cancelled</option>
              </select>
            </label>
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs font-semibold uppercase tracking-wide text-slate-500">
              Find a count
              <input
                value={historyQuery}
                onChange={(event) => setHistoryQuery(event.target.value)}
                placeholder="Count number or folder"
                className="min-h-11 rounded-xl border border-slate-200 px-3 py-2 text-sm font-normal normal-case text-slate-800"
              />
            </label>
          </div>
          {historyMatches.length ? (
            <div className="space-y-2">
              {historyMatches.slice(0, 12).map((session) => (
                <button
                  key={session.id}
                  type="button"
                  onClick={() => onNavigate({ sessionId: session.id })}
                  className="flex min-h-11 w-full flex-col rounded-xl border border-slate-200 px-3 py-2 text-left text-xs text-slate-600 sm:flex-row sm:items-center sm:justify-between"
                >
                  <span className="font-semibold">
                    Count #{session.id} · {session.folder_name || "All OCS folders"} · {countStatusLabel(session.status)}
                  </span>
                  <span>
                    {session.assigned_counter_name || session.created_by_name || "Counter"} · {session.progress_percent || 0}% ·{" "}
                    {formatSavedAt(session.last_saved_at)}
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <p className="text-sm text-slate-500">No counts match this filter.</p>
          )}
          </div>
        </details>
      )}
      {showHome && countSummary && <details className="mt-4 border-t pt-2">
        <summary className="cursor-pointer py-3 text-sm font-semibold">Count activity</summary>{countSummary}
      </details>}
      {active && !canEditCounts && <div className="mb-4 space-y-3">
        <h3 className="text-lg font-semibold text-slate-900">Count #{active.id} · {countStatusLabel(active.status)}</h3>
        <p className="text-sm text-slate-600">{activeLocation} · {countedNow} of {total} counted</p>
        {recordMessage && <p className="text-sm text-slate-800">{recordMessage}</p>}
        {active.status === "rejected" && active.review_reason && <p className="text-sm text-slate-600">{active.review_reason}</p>}
        <div className="flex flex-wrap gap-2">
          {canReview && active.can_set_opening_balance && <button type="button" className={primary}
            disabled={applying || saving || detailsDirty} onClick={() => setBaselineOpen(true)}>Set warehouse opening balance</button>}
          {canCount && <button type="button" disabled={saving} className={primary} onClick={() => leaveRecord({ newCount: true })}><Plus className="size-4" />New stock count</button>}
          <button type="button" disabled={saving} className={secondary} onClick={() => leaveRecord({})}>All counts</button>
        </div>
        {collapsedRecord && <button type="button" aria-expanded={showRecord}
          className="min-h-11 text-sm font-semibold text-[#23797f]" onClick={() => setShowRecord(!showRecord)}>
          {showRecord ? "Hide count details" : "View count details"}
        </button>}
      </div>}
      {active?.status === "submitted" && !active.can_set_opening_balance && canReview && (!shortageReady || !surplusLotsReady) ? <p className="mb-3 text-sm font-semibold text-amber-800">Review the outstanding differences before recording stock.</p> : null}

      {recountRequired && !canEditCounts ? (
        <div className="mb-4 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950">
          <p className="font-semibold">Recount required</p>
          <p className="mt-1 text-xs">
            Stock moved during this count. An operator needs to count the flagged items again.
          </p>
        </div>
      ) : null}

      {canEditCounts ? (
        <StocktakeEntry key={active.id} session={active} setSession={setActive} isMobile={isMobile}
          location={activeLocation}
          onClose={(options) => { onNavigate(options); onApplied?.(); }}
          onCancel={() => setCancelOpen(true)} onSubmitted={onApplied} />
      ) : active && (!collapsedRecord || showRecord) ? (
        <div className="space-y-3">
          {lastSavedAt && <p className="text-xs text-slate-500">Saved {formatSavedAt(lastSavedAt)}</p>}
          {saving ? <p className="text-xs text-slate-500" aria-live="polite">Saving progress…</p> : null}
          <label className="flex flex-col gap-1 text-xs font-semibold uppercase tracking-wide text-slate-500">
            Find an item
            <input
              value={sheetQuery}
              onChange={(event) => setSheetQuery(event.target.value)}
              placeholder="Item name"
              className="min-h-11 rounded-xl border border-slate-200 px-3 text-sm font-normal normal-case text-slate-800"
            />
          </label>
          {sheetQueryText && !visibleRows.length ? (
            <p className="text-sm text-slate-500">No items match this search.</p>
          ) : null}
          {active.opening_balance_applied ? (
            <p className="text-sm text-slate-700">{active.discrepancy_count} differences were resolved when the opening balance was set. The original quantities are shown below.</p>
          ) : submitted ? (
            <div className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
              <p>
                A good count matches expected: last official count plus recorded stock in or out since then.
                A difference means this physical count does not match the system after those movements.
              </p>
              <p className="mt-1">Matches expected: <strong>{Math.max(0, (active.counted_count || 0) - (active.discrepancy_count || 0))}</strong></p>
              <p>Does not match: <strong className={Number(active.discrepancy_count || 0) > 0 ? "text-rose-700" : ""}>{active.discrepancy_count ?? 0}</strong></p>
              <p>Total quantity difference: <strong>{formatSignedCount(active.open_variance_qty)}</strong></p>
              {leftUnchangedCount > 0 ? (
                <p className="mt-2">
                  {leftUnchangedCount} item{leftUnchangedCount === 1 ? " was" : "s were"} not counted and {leftUnchangedCount === 1 ? "was" : "were"} left unchanged.
                </p>
              ) : null}
              {surplusRows.length ? (
                <p className="mt-2 text-sm text-amber-900">
                  {rows.some((line) => line.delivery_in_count)
                    ? "A waiting delivery on a higher line is added when this count is recorded."
                    : `${surplusRows.length} ${surplusRows.length === 1 ? "line has" : "lines have"} more than expected. Expiry, supplier, and delivery date are on that line.`}
                </p>
              ) : null}
            </div>
          ) : null}

          {isMobile && !canEditCounts ? (
            <div className="space-y-2 lg:hidden">
              {visibleRows.map((line) => (
                <div key={line.id} className="rounded-2xl border border-slate-200 px-3 py-3 text-sm">
                  <p className="font-semibold text-slate-900">{line.item_name}</p>
                  <p className="text-xs text-slate-500">
                    {line.left_unchanged
                      ? "Not counted. Left unchanged."
                      : `This count ${formatCountValue(line.physical_quantity)}${
                          submitted
                            ? ` · Last count ${formatCountValue(line.previous_count_quantity)}${
                                line.previous_count_at ? ` (${formatCountDate(line.previous_count_at)})` : ""
                              } · Since then ${formatSignedCount(line.movement_since_quantity)} · Expected ${formatCountValue(line.expected_quantity ?? line.system_quantity)} · Difference ${formatSignedCount(line.variance)}`
                            : ""
                        }`}
                  </p>
                  {submitted && lineMovements(line).length ? (
                    <ul className="mt-2 space-y-1 text-xs text-slate-600">
                      {lineMovements(line).map((entry) => (
                        <li key={entry.id}>
                          {formatCountDate(entry.created_at)} · {entry.summary}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {submitted && !line.left_unchanged && isCountMismatch(line) ? (
                    <p className="mt-2 text-xs font-semibold text-rose-700">This physical count does not match expected.</p>
                  ) : null}
                  {(line.delivery_in_count || line.needs_new_lot || line.needs_shortage) && !line.left_unchanged ? (
                    <div className="mt-3 space-y-3">
                      {line.delivery_in_count ? <ShipmentHold line={line} /> : null}
                      {line.needs_new_lot ? (
                        <>
                          <SurplusLotFields
                            line={line}
                            disabled={!canEditNewLots}
                            onChange={(patch) => updateSurplus(line.id, patch)}
                          />
                          {canEditNewLots ? (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => void saveNewLots().catch(() => {})}
                              className="inline-flex min-h-11 items-center justify-center rounded-xl border border-amber-300 bg-white px-3 text-sm font-semibold text-amber-950 disabled:opacity-60"
                            >
                              {saving ? "Saving…" : "Save line details"}
                            </button>
                          ) : null}
                        </>
                      ) : null}
                      {line.needs_shortage ? (
                        <>
                          <ShortageFields
                            line={line}
                            disabled={!canEditNewLots}
                            onChange={(patch) => updateSurplus(line.id, patch)}
                          />
                          {canEditNewLots ? (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => void saveNewLots().catch(() => {})}
                              className="inline-flex min-h-11 items-center justify-center rounded-xl border border-rose-200 bg-white px-3 text-sm font-semibold text-rose-900 disabled:opacity-60"
                            >
                              {saving ? "Saving…" : "Save line details"}
                            </button>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}

          {isMobile ? null : (
            <div className="hidden overflow-x-auto rounded-2xl border border-slate-200 lg:block">
              <table className="min-w-full text-sm">
                <thead className="bg-slate-50 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-3 py-2 text-left">Item</th>
                    {submitted ? <th className="px-3 py-2 text-right">Last count</th> : null}
                    {submitted ? <th className="px-3 py-2 text-right">Since then</th> : null}
                    {submitted ? <th className="px-3 py-2 text-left">What moved</th> : null}
                    {submitted ? <th className="px-3 py-2 text-right">Expected</th> : null}
                    <th className="px-3 py-2 text-right">This count</th>
                    {submitted ? <th className="px-3 py-2 text-right">Difference</th> : null}
                    {recountRequired ? <th className="px-3 py-2 text-left">Conflict</th> : null}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {visibleRows.map((line) => (
                    <Fragment key={line.id}>
                    <tr
                      className={!line.left_unchanged && (isCountMismatch(line) || hasUnexplainedMovement(line)) ? "bg-rose-50" : ""}
                    >
                      <td className="px-3 py-2 font-semibold text-slate-800">{line.item_name}</td>
                      {submitted ? (
                        <td className="px-3 py-2 text-right tabular-nums">
                          {formatCountValue(line.previous_count_quantity)}
                          {line.previous_count_at ? (
                            <span className="mt-0.5 block text-[10px] font-medium normal-case tracking-normal text-slate-400">
                              {formatCountDate(line.previous_count_at)}
                            </span>
                          ) : null}
                        </td>
                      ) : null}
                      {submitted ? (
                        <td className="px-3 py-2 text-right tabular-nums">{formatSignedCount(line.movement_since_quantity)}</td>
                      ) : null}
                      {submitted ? (
                        <td className="px-3 py-2 text-left text-xs font-medium text-slate-600">
                          {lineMovements(line).length ? (
                            <ul className="space-y-1">
                              {lineMovements(line).map((entry) => (
                                <li key={entry.id}>
                                  <span className="block text-slate-800">{entry.summary}</span>
                                  <span className="block text-[10px] font-medium text-slate-400">
                                    {formatCountDate(entry.created_at)}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            "No recorded stock in or out"
                          )}
                          {hasUnexplainedMovement(line) ? (
                            <p className="mt-1 font-semibold text-rose-700">
                              Unexplained {formatSignedCount(line.unexplained_movement_quantity)} vs last count
                            </p>
                          ) : null}
                        </td>
                      ) : null}
                      {submitted ? (
                        <td className="px-3 py-2 text-right tabular-nums">{formatCountValue(line.expected_quantity ?? line.system_quantity)}</td>
                      ) : null}
                      <td className="px-3 py-2 text-right">
                        {line.left_unchanged ? (
                          <span className="text-xs font-semibold text-slate-500">Left unchanged</span>
                        ) : (
                          <span>{formatCountValue(line.physical_quantity)}</span>
                        )}
                      </td>
                      {submitted ? (
                        <td className={`px-3 py-2 text-right tabular-nums font-semibold ${!line.left_unchanged && isCountMismatch(line) ? "text-rose-700" : "text-slate-800"}`}>
                          {line.left_unchanged ? "—" : formatSignedCount(line.variance)}
                        </td>
                      ) : null}
                      {recountRequired ? (
                        <td className="px-3 py-2 text-xs text-amber-800">
                          {line.conflict_status === "recount_required"
                            ? `${line.conflict_reason || "Recount this line."} Baseline ${line.expected_quantity ?? "—"} · live ${line.live_quantity ?? line.conflict_live_quantity ?? "—"}`
                            : "No conflict"}
                        </td>
                      ) : null}
                    </tr>
                    {(line.delivery_in_count || line.needs_new_lot || line.needs_shortage) && !line.left_unchanged ? (
                      <tr className={line.needs_shortage && !line.needs_new_lot ? "bg-rose-50" : "bg-amber-50"}>
                        <td colSpan={sheetColumnCount} className="px-3 py-3">
                          <div className="max-w-xl space-y-3">
                            {line.delivery_in_count ? <ShipmentHold line={line} /> : null}
                            {line.needs_new_lot ? (
                              <SurplusLotFields
                                line={line}
                                disabled={!canEditNewLots}
                                onChange={(patch) => updateSurplus(line.id, patch)}
                              />
                            ) : null}
                            {line.needs_shortage ? (
                              <ShortageFields
                                line={line}
                                disabled={!canEditNewLots}
                                onChange={(patch) => updateSurplus(line.id, patch)}
                              />
                            ) : null}
                            {canEditNewLots && (line.needs_new_lot || line.needs_shortage) ? (
                              <button
                                type="button"
                                disabled={saving}
                                onClick={() => void saveNewLots().catch(() => {})}
                                className="inline-flex min-h-11 items-center justify-center rounded-xl border border-amber-300 bg-white px-3 text-sm font-semibold text-amber-950 disabled:opacity-60"
                              >
                                {saving ? "Saving…" : "Save line details"}
                              </button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    ) : null}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            {canReview && active.status === "submitted" ? (
              <>
                {mismatchRows.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => setReviewMismatchesOnly((value) => !value)}
                    className="inline-flex min-h-11 items-center justify-center rounded-xl border border-rose-200 px-3 text-sm font-semibold text-rose-800"
                  >
                    {reviewMismatchesOnly ? "Show all lines" : `Show mismatches (${mismatchRows.length})`}
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={saving || !shortageReady}
                  onClick={() => review("approved")}
                  className="inline-flex min-h-11 items-center justify-center rounded-xl bg-emerald-600 px-3 text-sm font-bold text-white"
                >
                  {shortageReady && surplusLotsReady ? "Accept this count" : "Approve"}
                </button>
                {rejectOpen ? (
                  <>
                    <label className="flex min-w-[12rem] flex-1 flex-col gap-1 text-xs font-semibold text-rose-700">
                      Rejection reason
                      <input
                        value={rejectReason}
                        onChange={(event) => setRejectReason(event.target.value)}
                        className="min-h-11 rounded-xl border border-rose-200 px-3 text-sm font-normal text-slate-800"
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => review("rejected")}
                      className="inline-flex min-h-11 items-center justify-center rounded-xl border border-rose-200 px-3 text-sm font-semibold text-rose-700"
                    >
                      Reject this count
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => setRejectOpen(true)}
                    className="inline-flex min-h-11 items-center justify-center rounded-xl px-3 text-sm font-semibold text-rose-700"
                  >
                    Reject
                  </button>
                )}
              </>
            ) : null}
            {canReview && active.status === "approved" && !isClosedSession(active.status) ? (
              <button
                type="button"
                disabled={applying || !shortageReady || (surplusRows.length > 0 && !surplusLotsReady)}
                onClick={applySession}
                className="inline-flex min-h-11 items-center justify-center rounded-xl bg-[#2d8f98] px-3 text-sm font-bold text-white disabled:opacity-60"
              >
                {applying ? "Recording…" : Number(active.discrepancy_count || 0) > 0 ? "Apply count differences" : "Record this count"}
              </button>
            ) : null}
            {canCancelCount ? (
              <button
                type="button"
                disabled={saving}
                onClick={() => setCancelOpen(true)}
                className="inline-flex min-h-11 items-center justify-center rounded-xl px-3 text-sm font-semibold text-rose-700"
              >
                Cancel count
              </button>
            ) : null}
          </div>
          <button
            type="button"
            onClick={exportSession}
            className="text-sm font-semibold text-slate-500"
          >
            Export
          </button>
        </div>
      ) : null}
    </SectionCard>
    <ConfirmDialog
      open={baselineOpen && Boolean(active?.can_set_opening_balance)}
      onClose={() => setBaselineOpen(false)}
      onConfirm={setOpeningBalance}
      title="Set the warehouse opening balance?"
      description={`Use the ${countedNow} physical quantities in count #${active?.id} and close its ${active?.discrepancy_count ?? 0} differences. Extra units will be held for batch verification. The original count stays in history.`}
      confirmLabel="Set opening balance"
      cancelLabel="Back to count"
      tone="primary"
      busy={applying}
    />
    <ConfirmDialog
      open={cancelOpen}
      onClose={() => setCancelOpen(false)}
      onConfirm={() => void cancelSession()}
      title="Cancel this stock count?"
      description="Saved numbers stay on the record. Stock will not change, and you can start another count."
      confirmLabel="Cancel count"
      cancelLabel="Keep counting"
      tone="danger"
      busy={saving}
    />
    <ConfirmDialog
      open={confirmFullOpen}
      onClose={() => setConfirmFullOpen(false)}
      onConfirm={() => startStocktakeSession({ confirmAll: true })}
      title={isBagScope ? "Start a bag stock count?" : "Start a complete Stock Count?"}
      description={
        isBagScope
          ? `This will start a blind stock count for ${scopePreview?.item_count ?? 0} items in ${selectedFolderName}.`
          : `This will start a blind stock count for ${scopePreview?.item_count ?? scopedItems.length} items across all OCS folders.`
      }
      confirmLabel={isBagScope ? "Start bag count" : "Start full-catalogue count"}
      tone="primary"
      busy={creating}
    />
    <EmergencyOverrideDialog
      open={overrideOpen}
      summary="This will start a Stock Count as an administrator. Operators should perform routine counting. The count still requires blind entries, movement checks, and approval."
      onClose={() => setOverrideOpen(false)}
      onConfirm={async (reason) => {
        setCreating(true);
        try {
          const payload = await api.post("/inventory/stocktake/sessions", withOperationalOverride(
            user,
            {
              folder_id: isBagScope || fullCatalogue || !scope ? null : Number(scope),
              doctor_id: bagDoctorId,
              confirm_all: fullCatalogue || isBagScope,
              expected_item_count: scopePreview?.item_count ?? scopedItems.length,
              scope_token: scopePreview?.scope_token,
            },
            reason,
          ));
          onNavigate({ sessionId: payload.session.id });
          toast.success("Emergency Stock Count started.");
        } catch (error) {
          if (error.status === 409) {
            setOverrideOpen(false);
            setScopePreview(null);
            setRetry((value) => value + 1);
          }
          toast.error(error.message || "Could not start the stock count.");
        } finally {
          setCreating(false);
        }
      }}
    />
    </>
  );
}

export default InventoryStocktakePanel;
