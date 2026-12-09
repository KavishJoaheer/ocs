import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ClipboardList, Package, TimerReset, Truck } from "lucide-react";
import dayjs from "dayjs";
import toast from "react-hot-toast";
import { useSearchParams } from "react-router-dom";
import SectionCard from "./SectionCard.jsx";
import OperatorFulfilmentPanel from "./OperatorFulfilmentPanel.jsx";
import OperatorAmendmentReviewPanel from "./OperatorAmendmentReviewPanel.jsx";
import { useAuth } from "../hooks/useAuth.jsx";
import { api } from "../lib/api.js";
import { SUPPLY_REQUESTS_EVENT, notifySupplyRequestsUpdated } from "../lib/inventorySync.js";
import {
  formatSupplyRequestCollectionDay,
  getSupplyRequestActions,
  supplyRequestStatusLabel,
} from "../lib/supplyRequests.js";
import { cx } from "../lib/utils.js";
import Modal from "./Modal.jsx";
import SupplyRequestDetailDrawer from "./SupplyRequestDetailDrawer.jsx";
import SupplyRequestHistoryFilters, { EMPTY_HISTORY_FILTERS } from "./SupplyRequestHistoryFilters.jsx";
import { useIsMobile } from "../hooks/useIsMobile.js";
import { displayOperatorQueue, SUPPLY_QUEUE_IDS, supplyRequestsToPrepare, WAREHOUSE_QUEUE_IDS } from "../lib/operatorQueues.js";
import "./supply-requests/supplyWorkspace.css";

const QUEUE_DEFS = [
  { id: "to_prepare", label: "To prepare", key: "to_prepare" },
  { id: "reconciliation_required", label: "Needs review", key: "reconciliation_required" },
  { id: "awaiting_collection", label: "Awaiting pickup", key: "awaiting_collection" },
  { id: "incoming_shipments", label: "Bulk deliveries", key: "incoming_shipments", kind: "shipments" },
  { id: "count_variances", label: "Stock count variances", key: "count_variances", kind: "variances" },
  { id: "needs_expiry", label: "Needs expiry", key: "needs_expiry", kind: "needs_expiry" },
  { id: "history", label: "History", key: "history", kind: "history" },
];

const QUEUE_PRIORITY = [
  "to_prepare",
  "awaiting_collection",
  "reconciliation_required",
  "incoming_shipments",
  "count_variances",
  "needs_expiry",
];
const SUPPLY_CORE_QUEUES = ["to_prepare", "awaiting_collection", "history"];

function queuesForWorkspace(workspace) {
  if (workspace === "inventory") return QUEUE_DEFS.filter(queue => WAREHOUSE_QUEUE_IDS.includes(queue.id));
  if (workspace === "supply") return QUEUE_DEFS.filter(queue => SUPPLY_QUEUE_IDS.includes(queue.id));
  return QUEUE_DEFS;
}

function highestPriorityNonEmpty(counts, workspace) {
  const allowed = workspace === "inventory" ? WAREHOUSE_QUEUE_IDS : workspace === "supply" ? SUPPLY_QUEUE_IDS : QUEUE_PRIORITY;
  return QUEUE_PRIORITY.find(id => allowed.includes(id) && Number(counts[id] || 0) > 0) || (workspace === "inventory" ? "incoming_shipments" : "to_prepare");
}

function waitingLabel(value) {
  if (!value) return "—";
  const hours = Math.max(0, dayjs().diff(dayjs(value), "hour"));
  if (hours < 24) return `${hours}h waiting`;
  return `${Math.floor(hours / 24)}d waiting`;
}

export default function OperatorWorkQueuesPanel({
  workspace = "all",
  onOpenShipments,
  onOpenCount,
  onOpenNeedsExpiry,
  needsExpiryCount = 0,
  needsExpiryItems = [],
}) {
  const { user } = useAuth();
  const desktopWorkspace = !useIsMobile(1024);
  const [queueSearch, setQueueSearch] = useState("");
  const [searchParams, setSearchParams] = useSearchParams();
  const queueDefs = queuesForWorkspace(workspace);
  const requestedQueue = displayOperatorQueue(searchParams.get("queue"));
  const urlQueue = queueDefs.some(queue => queue.id === requestedQueue) ? requestedQueue : null;
  const [queues, setQueues] = useState(null);
  const [active, setActive] = useState(urlQueue || (workspace === "inventory" ? "incoming_shipments" : "to_prepare"));
  const queueTouchedRef = useRef(Boolean(urlQueue));
  const [loading, setLoading] = useState(false);
  const [fulfilmentRequest, setFulfilmentRequest] = useState(null);
  const [amendmentRequest, setAmendmentRequest] = useState(null);
  const [detailTarget, setDetailTarget] = useState(null);
  const [acceptingId, setAcceptingId] = useState(null);
  const [collectTarget, setCollectTarget] = useState(null);
  const [collecting, setCollecting] = useState(false);
  const [history, setHistory] = useState({ requests: [], total: 0, doctor_counts: [], item_counts: [] });
  const [historyOffset, setHistoryOffset] = useState(0);
  const [historyFilters, setHistoryFilters] = useState({ ...EMPTY_HISTORY_FILTERS });
  const [doctors, setDoctors] = useState([]);
  const [operators, setOperators] = useState([]);
  const [folders, setFolders] = useState([]);
  const HISTORY_PAGE_SIZE = 50;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const payload = await api.get("/restock-requests/queues");
      setQueues(payload);
      if (!queueTouchedRef.current) {
        setActive(highestPriorityNonEmpty({
          ...payload?.counts,
          to_prepare: supplyRequestsToPrepare(payload).length,
          needs_expiry: needsExpiryCount,
        }, workspace));
        queueTouchedRef.current = true;
      }
      if (active === "history") {
        const params = new URLSearchParams({
          view: "history",
          include_events: "1",
          limit: String(HISTORY_PAGE_SIZE),
          offset: String(historyOffset),
        });
        if (historyFilters.status) params.set("status", historyFilters.status);
        if (historyFilters.item.trim()) params.set("item", historyFilters.item.trim());
        if (historyFilters.from) params.set("from", historyFilters.from);
        if (historyFilters.to) params.set("to", historyFilters.to);
        if (historyFilters.doctor_id) params.set("doctor_id", historyFilters.doctor_id);
        if (historyFilters.operator_id) params.set("operator_id", historyFilters.operator_id);
        if (historyFilters.folder_id) params.set("folder_id", historyFilters.folder_id);
        if (historyFilters.request_id.trim()) params.set("request_id", historyFilters.request_id.trim());
        const archived = await api.get(`/restock-requests?${params.toString()}`);
        setHistory({
          requests: Array.isArray(archived?.requests) ? archived.requests : [],
          total: Number(archived?.total || 0),
          doctor_counts: Array.isArray(archived?.doctor_counts) ? archived.doctor_counts : [],
          item_counts: Array.isArray(archived?.item_counts) ? archived.item_counts : [],
          completed_count: Number(archived?.completed_count || 0),
          cancelled_count: Number(archived?.cancelled_count || 0),
        });
        if (Array.isArray(archived?.operators)) setOperators(archived.operators);
        if (Array.isArray(archived?.folders)) setFolders(archived.folders);
      }
    } catch (error) {
      toast.error(error.message || "Could not load work queues.");
    } finally {
      setLoading(false);
    }
  }, [active, historyOffset, historyFilters, workspace, needsExpiryCount]);

  useEffect(() => {
    if (urlQueue) {
      queueTouchedRef.current = true;
      setActive(urlQueue);
    }
  }, [urlQueue]);

  useEffect(() => {
    void load();
    const onChange = () => void load();
    window.addEventListener(SUPPLY_REQUESTS_EVENT, onChange);
    const timer = window.setInterval(() => void load(), 30000);
    return () => {
      window.removeEventListener(SUPPLY_REQUESTS_EVENT, onChange);
      window.clearInterval(timer);
    };
  }, [load]);

  useEffect(() => {
    let ignore = false;
    async function loadLookups() {
      try {
        const [doctorPayload, lookupPayload] = await Promise.all([
          api.get("/doctors"),
          api.get("/restock-requests/history-lookups"),
        ]);
        if (ignore) return;
        setDoctors(Array.isArray(doctorPayload) ? doctorPayload : doctorPayload?.doctors || []);
        setOperators(Array.isArray(lookupPayload?.operators) ? lookupPayload.operators : []);
        setFolders(Array.isArray(lookupPayload?.folders) ? lookupPayload.folders : []);
      } catch {
        /* history filters remain usable without lookups */
      }
    }
    void loadLookups();
    return () => {
      ignore = true;
    };
  }, []);

  const toPrepare = useMemo(() => supplyRequestsToPrepare(queues), [queues]);
  const counts = {
    ...(queues?.counts || {}),
    to_prepare: toPrepare.length,
    needs_expiry: Number(needsExpiryCount || 0),
  };
  const waitingTotal = workspace === "inventory"
    ? WAREHOUSE_QUEUE_IDS.reduce((total, id) => total + Number(counts[id] || 0), 0)
    : Number(counts.unique_requests ?? 0);
  const rows = useMemo(() => {
    if (active === "history") return history.requests;
    if (active === "to_prepare") return toPrepare;
    if (active === "needs_expiry") return Array.isArray(needsExpiryItems) ? needsExpiryItems : [];
    if (!queues) return [];
    return queues[active] || [];
  }, [queues, active, history.requests, needsExpiryItems, toPrepare]);
  const searchQueue = desktopWorkspace && queueDefs.find(queue => queue.id === active)?.kind == null;
  const visibleRows = searchQueue && queueSearch.trim() ? rows.filter(row => {
    const needle = queueSearch.trim().replace(/^#/, "").toLowerCase();
    if (/^#?\d+$/.test(queueSearch.trim())) return Number(row.id) === Number(needle);
    return String(row.id).includes(needle) || String(row.doctor_name || "").toLowerCase().includes(needle) || String(row.item_search_text || "").toLowerCase().includes(needle);
  }) : rows;
  const coreQueues = workspace === "inventory" ? WAREHOUSE_QUEUE_IDS : SUPPLY_CORE_QUEUES;
  const displayedQueues = [
    ...coreQueues.map(id => queueDefs.find(queue => queue.id === id)),
    ...queueDefs.filter(queue => !coreQueues.includes(queue.id) && (Number(counts[queue.key] || 0) > 0 || active === queue.id)),
  ];

  async function markCollected(request) {
    if (collecting) return;
    setCollecting(true);
    try {
      await api.patch(`/restock-requests/${request.id}`, { status: "completed" });
      toast.success("Supply collected. The request is now in History.");
      setCollectTarget(null);
      notifySupplyRequestsUpdated();
    } catch (error) {
      toast.error(error.message || "Could not confirm handover.");
    } finally {
      setCollecting(false);
    }
  }

  async function accept(request) {
    if (acceptingId !== null) return;
    setAcceptingId(request.id);
    try {
      const { request: accepted } = await api.patch(`/restock-requests/${request.id}`, { status: "accepted" });
      setDetailTarget(null);
      if (accepted.pending_amendment) setAmendmentRequest(accepted);
      else setFulfilmentRequest(accepted);
      notifySupplyRequestsUpdated();
    } catch (error) {
      toast.error(error.message || "Could not accept this request.");
    } finally {
      setAcceptingId(null);
    }
  }

  async function claim(request) {
    try {
      await api.post(`/restock-requests/${request.id}/assign`, { user_id: user.id });
      toast.success("You claimed this request.");
      notifySupplyRequestsUpdated();
    } catch (error) {
      toast.error(error.message || "Could not assign this request.");
    }
  }

  function selectQueue(id) {
    queueTouchedRef.current = true;
    setActive(id);
    const next = new URLSearchParams(searchParams);
    next.set("queue", id);
    setSearchParams(next, { replace: true });
  }

  async function openQueueAction(row) {
    if (row.pending_amendment) {
      try {
        const payload = await api.get(`/restock-requests/${row.id}`);
        const request = payload.request || payload;
        if (!request?.pending_amendment) {
          toast.error("This change has already been reviewed.");
          await load();
          return;
        }
        setAmendmentRequest(request);
      } catch (error) {
        toast.error(error.message || "Could not load the change request.");
      }
      return;
    }
    setFulfilmentRequest(row);
  }

  return (
    <>
      <SectionCard
        title={workspace === "inventory" ? "Warehouse tasks" : "Work queues"}
        subtitle={workspace === "inventory" ? "Receive deliveries, review stock counts and add missing expiry dates." : workspace === "all" ? "Accept, pick and dispatch supply requests without browsing the full catalogue." : undefined}
        actions={
          <span className="inline-flex min-h-11 items-center gap-1.5 rounded-2xl bg-[#2d8f98]/10 px-3 py-1.5 text-xs font-bold text-[#2d8f98]">
            {waitingTotal} waiting
          </span>
        }
      >
        <div className="mb-4 flex flex-wrap gap-2 pb-1">
          {displayedQueues.map((queue) => {
            const count = queue.kind === "history" ? Number(history.total || 0) : Number(counts[queue.key] || 0);
            return (
              <button
                key={queue.id}
                type="button"
                onClick={() => selectQueue(queue.id)}
                aria-pressed={active === queue.id}
                className={cx(
                  "inline-flex min-h-11 items-center gap-2 rounded-full px-3 text-xs font-semibold transition",
                  active === queue.id
                    ? "bg-[#2d8f98] text-white"
                    : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50",
                )}
              >
                {queue.label}
                {!desktopWorkspace || queue.kind !== "history" || active === "history" ? <span
                  className={cx(
                    "inline-flex items-center justify-center rounded-full py-0.5 text-[11px] font-bold",
                    desktopWorkspace ? "w-9 shrink-0 px-1 tabular-nums" : "min-w-5 px-1.5",
                    active === queue.id ? "bg-white/90 text-[#2d8f98]" : "bg-slate-100 text-slate-600",
                  )}
                >
                  {count}
                </span> : null}
              </button>
            );
          })}
        </div>

        {searchQueue ? <div className="mb-4 flex items-center justify-between gap-3"><label className="flex-1"><span className="sr-only">Search current supply queue</span><input aria-label="Search current supply queue" placeholder="Find doctor, request number or item" value={queueSearch} onChange={event => setQueueSearch(event.target.value)} className="min-h-11 w-full max-w-md rounded-full border border-[#d5e4e1] bg-white px-4 text-sm text-[#173f4a]" /></label><span className="text-xs text-[#5b7379]">{visibleRows.length} of {rows.length} requests</span>{queueSearch ? <button type="button" onClick={() => setQueueSearch("")} className="min-h-11 rounded-full border border-[#d5e4e1] px-4 text-sm text-[#376168]">Clear search</button> : null}</div> : null}

        {workspace !== "inventory" && Number(counts.reconciliation_required || counts.fulfilment_linkage_required || 0) > 0 ? (
          <div className="mb-4 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            {counts.reconciliation_required || counts.fulfilment_linkage_required} request
            {(counts.reconciliation_required || counts.fulfilment_linkage_required) === 1 ? "" : "s"} need
            operator review because some stock information is missing.
          </div>
        ) : null}

        {loading && !queues ? (
          <p className="text-sm text-slate-500">Loading queues…</p>
        ) : active === "history" && loading && !history.requests.length ? (
          <p className="text-sm text-slate-500">Loading history…</p>
        ) : !visibleRows.length ? (
          <p className="text-sm text-slate-500">
            {searchQueue && queueSearch.trim() ? "No requests match your search." : active === "history"
              ? "No archived supply requests yet."
              : Number(counts[active] || 0) > 0
                ? "Nothing waiting in this queue."
                : "Nothing is waiting."}
          </p>
        ) : active === "incoming_shipments" ? (
          <button
            type="button"
            onClick={() => onOpenShipments?.()}
            className="w-full rounded-2xl border border-slate-200 px-4 py-3 text-left text-sm font-semibold text-slate-700 hover:bg-slate-50"
          >
            <Package className="mr-2 inline size-4 text-[#2d8f98]" />
            Open {rows.length} in Bulk Delivery
          </button>
        ) : active === "count_variances" ? (
          <div className="space-y-2">
            {rows.map((session) => (
              <button
                key={session.id}
                type="button"
                onClick={() => onOpenCount?.(session.id)}
                className="flex w-full items-center justify-between gap-3 rounded-2xl border border-slate-200 px-4 py-3 text-left text-sm text-slate-700 hover:bg-slate-50"
              >
                <span className="font-semibold">
                  <ClipboardList className="mr-2 inline size-4 text-amber-700" />
                  Open count #{session.id}
                </span>
                <span className="shrink-0 text-slate-500">
                  {session.status === "recount_required" ? (session.conflict_count ? `Recount ${session.conflict_count} ${session.conflict_count === 1 ? "item" : "items"}` : "Review recount") : "Awaiting approval"}
                </span>
              </button>
            ))}
          </div>
        ) : active === "needs_expiry" ? (
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => onOpenNeedsExpiry?.()}
              className="w-full rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-left text-sm font-semibold text-amber-950 hover:bg-amber-100"
            >
              <TimerReset className="mr-2 inline size-4 text-amber-700" />
              Open stock and add expiry for {rows.length} product{rows.length === 1 ? "" : "s"}
            </button>
            {rows.slice(0, 8).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => onOpenNeedsExpiry?.()}
                className="flex w-full items-center justify-between gap-3 rounded-2xl border border-slate-200 px-4 py-3 text-left text-sm text-slate-700 hover:bg-slate-50"
              >
                <span className="min-w-0 truncate font-semibold">{item.item_name}</span>
                <span className="shrink-0 tabular-nums text-slate-500">{Number(item.on_hand_quantity ?? item.quantity ?? 0)} on hand</span>
              </button>
            ))}
          </div>
        ) : active === "history" ? (
          <div className="space-y-3">
            <SupplyRequestHistoryFilters
              filters={historyFilters}
              doctors={doctors}
              operators={operators}
              folders={folders}
              role={user?.role === "admin" ? "admin" : "operator"}
              resultCount={history.total}
              exportControl={
                <button
                  type="button"
                  className="inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-200 px-3 text-sm font-semibold text-slate-700"
                  onClick={() => {
                    const token = window.localStorage.getItem("ocs_medecins_auth_token");
                    const params = new URLSearchParams({ view: "history" });
                    Object.entries(historyFilters).forEach(([key, value]) => {
                      if (String(value || "").trim()) params.set(key, String(value).trim());
                    });
                    void fetch(`/api/restock-requests/export?${params.toString()}`, {
                      credentials: "include",
                      headers: token ? { Authorization: `Bearer ${token}` } : {},
                    }).then(async (response) => {
                      const blob = await response.blob();
                      const url = URL.createObjectURL(blob);
                      const link = document.createElement("a");
                      link.href = url;
                      link.download = "supply-request-history.csv";
                      link.click();
                      URL.revokeObjectURL(url);
                    });
                  }}
                >
                  Export CSV
                </button>
              }
              onChange={(next) => {
                setHistoryOffset(0);
                setHistoryFilters(next);
              }}
            />
            {history.doctor_counts?.length || history.item_counts?.length ? (
              <div className="grid gap-3 md:grid-cols-2">
                <div className="rounded-2xl border border-slate-100 bg-slate-50 px-4 py-3 text-sm">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Requests by doctor</p>
                  <ul className="mt-2 space-y-1">
                    {(history.doctor_counts || []).slice(0, 8).map((row) => (
                      <li key={row.doctor_id} className="flex justify-between gap-3">
                        <span>Dr. {row.doctor_name}</span>
                        <span className="font-bold">{row.request_count}</span>
                      </li>
                    ))}
                  </ul>
                </div>
                <div className="rounded-2xl border border-slate-100 bg-slate-50 px-4 py-3 text-sm">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Item frequency</p>
                  <ul className="mt-2 space-y-1">
                    {(history.item_counts || []).slice(0, 8).map((row) => (
                      <li key={row.item_name} className="flex justify-between gap-3">
                        <span className="truncate">{row.item_name}</span>
                        <span className="font-bold">{row.request_count}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : null}
            {rows.map((row) => (
              <div
                key={row.id}
                className="flex flex-col gap-3 rounded-2xl border border-slate-100 bg-white px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-slate-900">{desktopWorkspace ? `Request #${row.id} · ` : ""}Dr. {row.doctor_name}</p>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Collect {formatSupplyRequestCollectionDay(row.collection_date)}
                    {row.transfer_transaction_id ? ` · Transfer ${row.transfer_transaction_id}` : ""}
                  </p>
                  {desktopWorkspace ? <p className="supply-items-preview mt-1 text-sm text-[#376168]">{(row.items || []).slice(0,3).map(item => `${item.item_name} × ${item.quantity}`).join(" · ")}{row.items?.length > 3 ? ` · +${row.items.length - 3} more` : ""}</p> : null}
                  <span className="mt-2 inline-flex rounded-full bg-teal-50 px-2 py-0.5 text-[10px] font-bold uppercase text-teal-800">
                    {supplyRequestStatusLabel(row.status, user?.role === "admin" ? "admin" : "operator")}
                  </span>
                </div>
                <button
                  type="button"
                  aria-label={`Open request ${row.id} details`}
                  onClick={() => setDetailTarget(row)}
                  className="inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-200 px-3 text-xs font-semibold text-slate-700"
                >
                  View details
                </button>
              </div>
            ))}
            <div className="flex items-center justify-between gap-2 pt-2">
              <button
                type="button"
                disabled={historyOffset <= 0}
                onClick={() => setHistoryOffset((value) => Math.max(0, value - HISTORY_PAGE_SIZE))}
                className="inline-flex min-h-11 items-center rounded-xl border border-slate-200 px-3 text-sm font-semibold disabled:opacity-40"
              >
                Previous
              </button>
              <span className="text-xs text-slate-500">
                {history.total} records · page {Math.floor(historyOffset / HISTORY_PAGE_SIZE) + 1}
              </span>
              <button
                type="button"
                disabled={historyOffset + HISTORY_PAGE_SIZE >= Number(history.total || 0)}
                onClick={() => setHistoryOffset((value) => value + HISTORY_PAGE_SIZE)}
                className="inline-flex min-h-11 items-center rounded-xl border border-slate-200 px-3 text-sm font-semibold disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {visibleRows.map((row) => (
              <article
                key={row.id}
                aria-label={`Supply request ${row.id}`}
                className="flex flex-col gap-3 rounded-2xl border border-slate-100 bg-white px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-slate-900">{desktopWorkspace ? `Request #${row.id} · ` : ""}Dr. {row.doctor_name}</p>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Collect {formatSupplyRequestCollectionDay(row.collection_date)}
                    {` · ${waitingLabel(row.created_at)}`}
                    {` · ${row.item_count} item${row.item_count === 1 ? "" : "s"}`}
                    {row.assigned_to_name ? ` · ${row.assigned_to_name}` : ""}
                  </p>
                  {desktopWorkspace && row.item_preview?.length ? <p className="supply-items-preview mt-1 text-sm text-[#376168]" title={row.item_search_text}>{row.item_preview.map(item => `${item.item_name} × ${item.quantity}`).join(" · ")}{row.item_count > row.item_preview.length ? ` · +${row.item_count - row.item_preview.length} more` : ""}</p> : null}
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {row.overdue ? (
                      <span className="rounded-full bg-rose-50 px-2 py-0.5 text-[10px] font-bold uppercase text-rose-700">
                        Overdue
                      </span>
                    ) : null}
                    {row.has_shortage ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-bold uppercase text-amber-700">
                        <AlertTriangle className="size-3" />
                        Shortage
                      </span>
                    ) : null}
                    {row.pending_amendment ? (
                      <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-bold uppercase text-amber-800">
                        Change requested
                      </span>
                    ) : null}
                    {row.reconciliation_required || row.linkage_required ? (
                      <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-bold uppercase text-amber-800">
                        Needs review
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                  {(() => {
                    const actions = getSupplyRequestActions({ request: row, role: user?.role });
                    const assignedToMe = Number(row.assigned_to_user_id || 0) === Number(user?.id || 0);
                    const claimable =
                      user?.role === "operator"
                      && !assignedToMe
                      && (row.status === "accepted" || (row.status === "ready" && (row.reconciliation_required || row.linkage_required)));
                    const fulfilAction = actions.find((action) => action.id === "fulfil" || action.id === "review_amendment");
                    const collectAction = actions.find((action) => action.id === "collect");
                    return (
                      <>
                        <button
                          type="button"
                          aria-label={`Open request ${row.id} details`}
                          onClick={() => setDetailTarget(row)}
                          className="inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-200 px-3 text-xs font-semibold text-slate-700"
                        >
                          View details
                        </button>
                        {claimable ? (
                          <button
                            type="button"
                            onClick={() => claim(row)}
                            className="inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-200 px-3 text-xs font-semibold text-slate-600"
                          >
                            Claim
                          </button>
                        ) : null}
                        {row.status === "pending" && user?.role === "operator" ? (
                          <button
                            type="button"
                            disabled={acceptingId !== null}
                            onClick={() => accept(row)}
                            className="inline-flex min-h-11 items-center justify-center rounded-xl bg-[#2d8f98] px-3 text-xs font-bold text-white disabled:opacity-50"
                          >
                            {acceptingId === row.id ? "Accepting…" : "Accept & prepare"}
                          </button>
                        ) : row.status === "pending" && user?.role === "admin" ? (
                          <p className="max-w-[12rem] text-right text-[11px] text-slate-500">
                            An operator must accept and reserve this request.
                          </p>
                        ) : collectAction ? (
                          <>
                            <button
                              type="button"
                              onClick={() => setDetailTarget({ ...row, showPickupPlan: true })}
                              className="inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-200 px-3 text-xs font-semibold text-slate-700"
                            >
                              Reschedule pickup
                            </button>
                            <button
                              type="button"
                              onClick={() => setCollectTarget(row)}
                              className="inline-flex min-h-11 items-center justify-center gap-1 rounded-xl bg-[#2d8f98] px-3 text-xs font-bold text-white"
                            >
                              <Truck className="size-3.5" />
                              Confirm handover
                            </button>
                          </>
                        ) : fulfilAction ? (
                          <button
                            type="button"
                            onClick={() => openQueueAction(row)}
                            className="inline-flex min-h-11 items-center justify-center gap-1 rounded-xl bg-[#2d8f98] px-3 text-xs font-bold text-white"
                          >
                            {row.status === "ready" ? <Truck className="size-3.5" /> : <TimerReset className="size-3.5" />}
                            {fulfilAction.label}
                          </button>
                        ) : null}
                      </>
                    );
                  })()}
                </div>
              </article>
            ))}
          </div>
        )}
      </SectionCard>
      <OperatorFulfilmentPanel
        open={Boolean(fulfilmentRequest)}
        request={fulfilmentRequest}
        onClose={() => setFulfilmentRequest(null)}
        onUpdated={notifySupplyRequestsUpdated}
      />
      <OperatorAmendmentReviewPanel
        open={Boolean(amendmentRequest)}
        request={amendmentRequest}
        onClose={() => setAmendmentRequest(null)}
        onReviewed={notifySupplyRequestsUpdated}
      />
      <Modal
        open={Boolean(collectTarget)}
        onClose={() => { if (!collecting) setCollectTarget(null); }}
        title="Confirm supply handover"
        description="Confirm once you have handed over the supplies. This moves the packed quantities into the doctor's bag and creates a receipt."
        size="sm"
      >
        <p className="mb-4 text-sm font-semibold text-slate-800">Request #{collectTarget?.id} · Dr. {collectTarget?.doctor_name}</p>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            disabled={collecting}
            onClick={() => setCollectTarget(null)}
            className="rounded-2xl border border-slate-200 px-4 py-2.5 text-sm font-semibold text-slate-600"
          >
            Keep open
          </button>
          <button
            type="button"
            disabled={collecting}
            onClick={() => collectTarget && markCollected(collectTarget)}
            className="rounded-2xl bg-[#2d8f98] px-4 py-2.5 text-sm font-semibold text-white"
          >
            {collecting ? "Confirming…" : "Confirm handover"}
          </button>
        </div>
      </Modal>
      <SupplyRequestDetailDrawer
        open={Boolean(detailTarget)}
        requestId={detailTarget?.id}
        role={user?.role === "admin" ? "admin" : "operator"}
        busy={acceptingId !== null}
        showPickupPlan={Boolean(detailTarget?.showPickupPlan)}
        onClose={() => setDetailTarget(null)}
        onAccept={accept}
        onReviewAmendment={(request) => {
          setDetailTarget(null);
          setAmendmentRequest(request);
        }}
        onFulfil={(request) => {
          setDetailTarget(null);
          setFulfilmentRequest(request);
        }}
        onCollect={(request) => {
          setDetailTarget(null);
          setCollectTarget(request);
        }}
      />
    </>
  );
}
