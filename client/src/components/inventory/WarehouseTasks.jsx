import { useState } from "react";
import { Link } from "react-router-dom";
import SectionCard from "../SectionCard.jsx";

const limit = 8;

export default function WarehouseTasks({ tasks, location, queue, onOpenExpiry, compact }) {
  const [visibleCount, setVisibleCount] = useState(limit);
  const rows = [];
  if (!queue || queue === "count_variances") {
    for (const count of tasks.counts) {
      const recount = count.status === "recount_required";
      rows.push({
        key: `count-${count.id}`, label: `${recount ? "Recount" : "Continue count"} · ${count.folder_name}`,
        detail: `Count #${count.id}` + (recount && count.conflict_count ? ` · ${count.conflict_count} to recount` : ""),
        href: `/inventory?tab=count&session=${count.id}`,
      });
    }
  }
  if (!queue || queue === "incoming_shipments") {
    for (const delivery of tasks.deliveries) {
      rows.push({
        key: `delivery-${delivery.id}`, label: `Receive delivery · ${delivery.supplier || "Supplier delivery"}`,
        detail: [`Delivery #${delivery.id}`, delivery.delivery_note].filter(Boolean).join(" · "),
        href: `/inventory?tab=shipments&shipment=${delivery.id}`,
      });
    }
  }
  if (!queue || queue === "needs_expiry") {
    for (const task of tasks.expiry) {
      const { item, batch } = task;
      rows.push({
        key: `expiry-${item.id}-${batch?.id || "opening"}`, label: `Add expiry · ${item.item_name}`,
        detail: `${location} · ${batch ? `Batch #${batch.id}` : "Opening stock"} · ${batch?.quantity_remaining ?? item.unbatched_quantity} on hand`,
        task,
      });
    }
  }

  return (
    <SectionCard title="Warehouse tasks">
      {rows.length === 0 && <p className="text-sm text-slate-600">No warehouse tasks waiting{queue ? " in this queue" : ""}.</p>}
      <ul className="divide-y divide-slate-200">
        {rows.slice(0, visibleCount).map((row) => {
          const content = <><span className="font-semibold text-slate-900">{row.label}</span><span className="text-xs text-slate-600">{row.detail}</span></>;
          const style = "flex min-h-12 w-full flex-col justify-center gap-0.5 rounded-lg px-2 py-2 text-left text-sm hover:bg-slate-50";
          return <li key={row.key}>{row.href
            ? <Link to={row.href} className={style}>{content}</Link>
            : <button type="button" className={style} onClick={() => onOpenExpiry(row.task)}>{content}</button>}
          </li>;
        })}
      </ul>
      {rows.length > visibleCount && <button type="button" className="min-h-11 px-2 text-sm font-semibold text-[#23797f]"
        onClick={() => setVisibleCount((n) => n + limit)}>Show more tasks ({rows.length - visibleCount})</button>}
      {queue && <Link to="/inventory?tab=queues" className="mr-3 inline-flex min-h-11 items-center text-sm font-semibold text-[#23797f]">All warehouse tasks</Link>}
      {compact && <Link className="mt-3 inline-flex min-h-11 items-center text-sm font-semibold text-[#23797f]"
        to="/supply-requests">Supply requests</Link>}
    </SectionCard>
  );
}
