import { useEffect, useRef, useState } from "react";
import { formatRupees } from "../../lib/format.js";
import { cx } from "../../lib/utils.js";

function Card({ title, value, tone = "teal", hint, onClick, active = false }) {
  const valueToneClass = tone === "amber" ? "text-amber-700" : tone === "rose" ? "text-rose-700" : "text-slate-950";
  const className = cx(
    "min-h-11 rounded-2xl border bg-white p-3 text-left md:rounded-3xl md:p-4",
    active ? "border-ocs-teal/50 ring-2 ring-ocs-teal/20" : "border-slate-200/80",
    onClick && "cursor-pointer text-left transition hover:border-ocs-teal/40 hover:bg-slate-50",
  );
  const body = (
    <>
      <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-400">{title}</p>
      <p className={`mt-1.5 break-words text-lg font-semibold leading-tight [overflow-wrap:anywhere] tabular-nums md:text-xl ${valueToneClass}`}>
        {value}
      </p>
      {hint ? <p className="mt-1 text-[11px] text-slate-400">{hint}</p> : null}
    </>
  );
  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={className}>
        {body}
      </button>
    );
  }
  return <div className={className}>{body}</div>;
}

function formatActivityDate(value) {
  if (!value) return "No completed activity yet";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "No completed activity yet";
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function CadenceSummary({ message, firstLabel, firstValue, secondLabel, secondValue }) {
  return (
    <div className="flex flex-col gap-2 rounded-2xl border border-slate-200/80 bg-white px-3 py-2.5 text-xs text-slate-600 sm:flex-row sm:items-center sm:justify-between">
      <p className="min-w-0">{message}</p>
      <div className="flex shrink-0 flex-wrap gap-x-4 gap-y-1 tabular-nums">
        <span>{firstLabel}: <strong className="text-slate-900">{firstValue}</strong></span>
        <span>{secondLabel}: <strong className="text-slate-900">{secondValue}</strong></span>
      </div>
    </div>
  );
}

function stockValueDisplay(stock, warehouseValue) {
  const known = Number(stock.stock_value ?? stock.warehouse_value ?? warehouseValue ?? 0);
  const unpriced = Number(stock.unpriced_count || 0);
  const complete = stock.valuation_complete !== false && unpriced === 0;
  if (!complete) {
    return {
      value: "Incomplete",
      hint: `${unpriced.toLocaleString()} unpriced product${unpriced === 1 ? "" : "s"}${known > 0 ? ` · known ${formatRupees(known)}` : ""}`,
    };
  }
  return { value: formatRupees(known), hint: undefined };
}

export function StockReports({ stock = {}, warehouseValue, services, onExportIssues, onDownloadInventory }) {
  const valuation = stockValueDisplay(stock, warehouseValue);
  return <section aria-label="Stock reports" className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-xl bg-slate-50 px-4 py-2 text-sm">
    {!services && <div>
      <p className="text-xs text-slate-600">{stock.value_title || (stock.location_kind === "bag" ? "Bag value" : "Warehouse value")}</p>
      <strong>{valuation.value}</strong>
      {valuation.hint && <p className="text-xs text-slate-600">{valuation.hint}</p>}
    </div>}
    {!services && <button type="button" className="min-h-11 font-semibold text-[#23797f]" onClick={onExportIssues}>Export issues</button>}
    {onDownloadInventory && <button type="button" className="min-h-11 font-semibold text-[#23797f]" onClick={onDownloadInventory}>Download inventory</button>}
  </section>;
}

function useHorizontalOverflow(watch) {
  const ref = useRef(null);
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    const measure = () => setOverflowing(node.scrollWidth - node.clientWidth > 8);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(node);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [watch]);
  return [ref, overflowing];
}

function StockAttentionButton({ label, compactLabel, accessibleLabel, value, tone = "slate", active = false, onClick }) {
  const toneClass =
    tone === "rose"
      ? active
        ? "border-rose-600 bg-rose-600 text-white"
        : "border-rose-200 bg-rose-50 text-rose-800"
      : tone === "amber"
        ? active
          ? "border-amber-600 bg-amber-600 text-white"
          : "border-amber-200 bg-amber-50 text-amber-900"
        : active
          ? "border-ocs-teal bg-ocs-teal text-white"
          : "border-slate-200 bg-slate-50 text-slate-700";

  return (
    <button
      type="button"
      aria-label={`${accessibleLabel || label}: ${value}`}
      aria-pressed={active}
      onClick={onClick}
      className={`flex min-h-11 min-w-0 shrink-0 items-center justify-between gap-2 rounded-xl border px-2.5 py-1.5 text-left text-xs font-semibold leading-tight transition hover:border-ocs-teal/50 sm:px-3 lg:shrink lg:min-w-0 ${toneClass}`}
    >
      <span className="min-w-0 sm:hidden">{compactLabel || label}</span>
      <span className="hidden min-w-0 sm:inline">{label}</span>
      <strong className="shrink-0 text-sm leading-none tabular-nums">{value}</strong>
    </button>
  );
}

export default function InventoryTabSummaries({
  tab,
  summaries,
  chaseCounts,
  filters,
  onFilter,
  onOpenIncoming,
  onOpenApproval,
  onOpenUnpriced,
  onOpenReconciliation,
}) {
  const [chaseRef, chaseOverflows] = useHorizontalOverflow(tab);
  if (tab === "shipments") {
    const data = summaries?.shipments || {};
    return (
      <div className="space-y-2">
        <CadenceSummary
          message="Receive stock whenever a supplier delivery arrives—usually 2–3 times per month, with no fixed dates."
          firstLabel="Received this month"
          firstValue={data.received_this_month || 0}
          secondLabel="Last received"
          secondValue={formatActivityDate(data.last_received_at)}
        />
        <div className="grid grid-cols-2 gap-3 md:gap-4">
          <Card title="Waiting to add" value={data.incoming_shipments || 0} onClick={onOpenIncoming} />
          <Card title="Value waiting" value={formatRupees(data.pending_shipment_value || 0)} />
        </div>
      </div>
    );
  }
  if (tab === "count") {
    const data = summaries?.count || {};
    return (
      <div className="space-y-2">
        <CadenceSummary
          message="Start a stock count whenever needed—usually 2–3 times per week, with no fixed days."
          firstLabel="Completed in 7 days"
          firstValue={data.completed_last_7_days || 0}
          secondLabel="Last completed"
          secondValue={formatActivityDate(data.last_completed_at)}
        />
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4 md:gap-4">
          <Card title="Active counts" value={data.active_sessions || 0} />
          <Card
            title="Awaiting approval"
            value={data.awaiting_approval || 0}
            tone={Number(data.awaiting_approval || 0) > 0 ? "amber" : "teal"}
            onClick={() => onOpenApproval?.("submitted")}
          />
          <Card
            title="Approved to apply"
            value={data.awaiting_application || 0}
            onClick={() => onOpenApproval?.("approved")}
          />
          <Card
            title="Estimated count variance"
            value={formatRupees(data.total_open_variance || 0)}
            hint="Catalogue-cost estimate for approval. The final record uses the actual lot cost."
          />
        </div>
      </div>
    );
  }
  if (tab === "bags") {
    const data = summaries?.bags || {};
    return (
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 md:gap-4">
        <Card title="Doctor bags" value={data.doctor_bags || 0} />
        <Card
          title="Total bag value"
          value={data.valuation_complete === false ? "Incomplete" : formatRupees(data.total_bag_value || 0)}
          hint={
            data.valuation_complete === false
              ? `${Number(data.unpriced_catalogue_items || 0).toLocaleString()} product${Number(data.unpriced_catalogue_items || 0) === 1 ? "" : "s"} lack pricing`
              : undefined
          }
        />
        <Card
          title="Unpriced products"
          value={data.unpriced_catalogue_items ?? data.unpriced_items ?? 0}
          tone={Number(data.unpriced_catalogue_items ?? data.unpriced_items ?? 0) > 0 ? "amber" : "teal"}
          hint={
            Number(data.unpriced_bag_item_instances || 0) > 0
              ? `${Number(data.unpriced_bag_item_instances).toLocaleString()} bag-item record${Number(data.unpriced_bag_item_instances) === 1 ? "" : "s"} across ${Number(data.affected_doctor_bags || 0)} bag${Number(data.affected_doctor_bags || 0) === 1 ? "" : "s"}`
              : "Open catalogue pricing"
          }
          onClick={onOpenUnpriced}
        />
        <Card title="Period movements / exceptions" value={`${data.period_movements || 0} / ${data.period_exceptions || 0}`} />
      </div>
    );
  }

  const stock = summaries?.stock || {};
  const low = stock.low_stock ?? chaseCounts?.low ?? 0;
  const out = stock.out_of_stock ?? chaseCounts?.out ?? 0;
  const near = stock.near_expiry ?? chaseCounts?.near ?? 0;
  const missing = stock.missing_expiry ?? chaseCounts?.missing ?? 0;
  const expired = stock.expired ?? chaseCounts?.expired ?? 0;
  const reconciliation = Number(stock.reconciliation_required ?? chaseCounts?.reconciliation ?? 0);
  const chaseColumns = reconciliation > 0 ? "grid-cols-2 sm:grid-cols-3 lg:grid-cols-6" : "grid-cols-2 sm:grid-cols-3 lg:grid-cols-5";

  return (
    <div className="rounded-2xl border border-slate-200/80 bg-white p-2 sm:p-3 md:p-4">
      <div className="flex flex-col gap-3">
        <div className="relative min-w-0">
          <div ref={chaseRef} className={`flex w-full min-w-0 gap-1.5 overflow-x-auto pb-0.5 lg:grid lg:overflow-visible lg:pb-0 ${chaseColumns}`}>
            <StockAttentionButton label="Low stock" compactLabel="Low" value={low} tone={Number(low) > 0 ? "rose" : "slate"} active={filters?.low} onClick={() => onFilter?.("low")} />
            <StockAttentionButton label="Out of stock" compactLabel="Out" value={out} tone={Number(out) > 0 ? "rose" : "slate"} active={filters?.out} onClick={() => onFilter?.("out")} />
            <StockAttentionButton label="Needs expiry" compactLabel="Expiry" accessibleLabel="Needs expiry" value={missing} tone={Number(missing) > 0 ? "amber" : "slate"} active={filters?.missing} onClick={() => onFilter?.("missing")} />
            <StockAttentionButton label="Near expiry" compactLabel="Near" value={near} tone={Number(near) > 0 ? "amber" : "slate"} active={filters?.near} onClick={() => onFilter?.("near")} />
            <StockAttentionButton label="Expired" compactLabel="Expired" value={expired} tone={Number(expired) > 0 ? "rose" : "slate"} active={filters?.expired} onClick={() => onFilter?.("expired")} />
            {reconciliation > 0 ? (
              <StockAttentionButton
                label="Reconciliation"
                compactLabel="Reconcile"
                accessibleLabel="Reconciliation required"
                value={reconciliation}
                tone="amber"
                onClick={onOpenReconciliation}
              />
            ) : null}
          </div>
          {chaseOverflows ? (
            <div className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-white to-transparent lg:hidden" aria-hidden="true" />
          ) : null}
        </div>
      </div>
    </div>
  );
}
