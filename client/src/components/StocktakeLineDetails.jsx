function formatIsoDate(value) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "";
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function shipmentHoldCopy(line) {
  const shipments = Array.isArray(line?.pending_shipments) ? line.pending_shipments : [];
  const waiting = Number(line?.pending_shipment_quantity || 0);
  if (!waiting || !shipments.length) return "";
  const extra = Number(line?.variance || 0);
  const first = shipments[0];
  const detail = [first.supplier, formatIsoDate(first.received_date), first.delivery_note ? `note ${first.delivery_note}` : ""]
    .filter(Boolean)
    .join(", ");
  const lead = shipments.length === 1
    ? `Bulk Delivery #${first.shipment_id} has ${waiting} of this item waiting${detail ? ` (${detail})` : ""}.`
    : `${shipments.length} Bulk Delivery records have ${waiting} of this item waiting.`;
  const follow = extra > waiting
    ? " This count adds that delivery. What is still extra is a new lot on this line."
    : " This count adds that delivery. Stay on this count.";
  return lead + follow;
}

export function ShipmentHold({ line }) {
  return <p className="text-sm text-slate-700">{shipmentHoldCopy(line)}</p>;
}

export function SurplusLotFields({ line, disabled, onChange }) {
  if (disabled) {
    const recorded = [
      line.surplus_is_non_expiring ? "Does not expire" : line.surplus_expiry_date && `Expires ${formatIsoDate(line.surplus_expiry_date)}`,
      line.surplus_supplier_name,
      line.surplus_received_date && `Delivered ${formatIsoDate(line.surplus_received_date)}`,
      line.surplus_unit_cost != null && `Rs ${Number(line.surplus_unit_cost).toFixed(2)} per unit`,
    ].filter(Boolean);
    return recorded.length ? <p className="text-sm text-slate-600">{recorded.join(" · ")}</p> : null;
  }
  const extra = Number(line.variance || 0);
  const knownExtra = line.variance != null && extra > 0;
  const nonExpiring = Boolean(line.surplus_is_non_expiring);
  return (
    <div className="space-y-2 rounded-xl border border-amber-200 bg-white px-3 py-3">
      <p className="text-xs text-slate-600">
        {knownExtra
          ? `${extra} more than expected. Enter the expiry, supplier, and delivery date for this extra. The old lot stays as it is.`
          : "This count is higher than the shelf record. Enter the expiry, supplier, and delivery date for the extra while you still have the box. The old lot stays as it is."}
      </p>
      <label className="flex items-center gap-2 text-sm text-slate-700">
        <input
          type="checkbox"
          checked={nonExpiring}
          disabled={disabled}
          onChange={(event) =>
            onChange({
              surplus_is_non_expiring: event.target.checked,
              surplus_expiry_date: event.target.checked ? "" : line.surplus_expiry_date,
            })
          }
        />
        Does not expire
      </label>
      <label className="space-y-1 text-xs font-semibold text-slate-600">
        New lot expiry
        <input
          type="date"
          disabled={disabled || nonExpiring}
          value={String(line.surplus_expiry_date || "").slice(0, 10)}
          onChange={(event) => onChange({ surplus_expiry_date: event.target.value, surplus_is_non_expiring: false })}
          className="min-h-11 w-full rounded-lg border border-slate-200 px-2 text-sm font-normal text-slate-800"
        />
      </label>
      <label className="space-y-1 text-xs font-semibold text-slate-600">
        Supplier
        <input
          type="text"
          disabled={disabled}
          value={line.surplus_supplier_name || ""}
          onChange={(event) => onChange({ surplus_supplier_name: event.target.value })}
          placeholder="Who delivered this stock?"
          className="min-h-11 w-full rounded-lg border border-slate-200 px-2 text-sm font-normal text-slate-800"
        />
      </label>
      <label className="space-y-1 text-xs font-semibold text-slate-600">
        Date of delivery
        <input
          type="date"
          disabled={disabled}
          value={String(line.surplus_received_date || "").slice(0, 10)}
          onChange={(event) => onChange({ surplus_received_date: event.target.value })}
          className="min-h-11 w-full rounded-lg border border-slate-200 px-2 text-sm font-normal text-slate-800"
        />
      </label>
      <label className="space-y-1 text-xs font-semibold text-slate-600">
        Unit cost (optional — leave blank to copy last known)
        <input
          type="number"
          min="0"
          step="0.01"
          disabled={disabled}
          value={line.surplus_unit_cost ?? ""}
          onChange={(event) => onChange({ surplus_unit_cost: event.target.value })}
          className="min-h-11 w-full rounded-lg border border-slate-200 px-2 text-sm font-normal text-slate-800"
        />
      </label>
    </div>
  );
}

export function ShortageFields({ line, disabled, onChange }) {
  if (disabled) {
    return line.shortage_reason ? <p className="text-sm text-slate-600">
      Recorded as {line.shortage_reason}{line.shortage_unit_cost != null && ` · Rs ${Number(line.shortage_unit_cost).toFixed(2)} per unit`}
    </p> : null;
  }
  const choices = [["wasted", "Wasted"], ["expired", "Expired"]];
  return (
    <div className="space-y-2 rounded-xl border border-rose-200 bg-white px-3 py-3">
      <p className="text-xs text-slate-600">
        This count is lower than the shelf record. Supply given to a doctor is already on the transfer record. Mark what is still missing as wasted or expired.
      </p>
      <div className="flex flex-wrap gap-2">
        {choices.map(([value, label]) => (
          <button
            key={value}
            type="button"
            disabled={disabled}
            onClick={() => onChange({ shortage_reason: value, shortage_doctor_id: null })}
            className={`min-h-11 rounded-xl border px-3 text-sm font-semibold ${
              line.shortage_reason === value ? "border-rose-700 bg-rose-700 text-white" : "border-slate-200 text-slate-700"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      {line.needs_shortage_cost ? (
        <label className="flex flex-col gap-1 text-xs font-semibold text-slate-700">
          Cost per unit for the units with no lot
          <input
            type="number"
            min="0.01"
            step="0.01"
            inputMode="decimal"
            disabled={disabled}
            value={line.shortage_unit_cost ?? ""}
            onChange={(event) => onChange({ shortage_unit_cost: event.target.value })}
            className="min-h-11 rounded-xl border border-slate-200 px-3 text-sm font-normal text-slate-800"
          />
          <span className="font-normal text-slate-500">
            These units have no lot and no catalogue cost. Enter a cost so the wastage is recorded.
          </span>
        </label>
      ) : null}
    </div>
  );
}
