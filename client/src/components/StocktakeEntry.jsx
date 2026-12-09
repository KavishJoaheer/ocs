import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { api } from "../lib/api.js";
import { setUnsavedWork } from "../lib/unsavedWork.js";
import { ShipmentHold, ShortageFields, SurplusLotFields } from "./StocktakeLineDetails.jsx";
import { surplusLotReady } from "../lib/stocktakeReview.js";

const primary = "min-h-11 rounded-xl bg-[#23797f] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50";
const secondary = "min-h-11 rounded-xl border border-slate-200 px-3 py-2 text-sm font-semibold text-slate-700 disabled:opacity-50";
const field = "min-h-11 rounded-xl border border-slate-300 px-3 text-base tabular-nums text-slate-900";
const isConflict = (line) => line.conflict_status === "recount_required";
const needsAttention = (line) => line.count_review?.moved || Boolean(line.count_review?.difference);

function awaitingDetails(line) {
  return (line.needs_new_lot && !surplusLotReady(line)) ||
    (line.needs_shortage && (!line.shortage_reason || (line.needs_shortage_cost && !(Number(line.shortage_unit_cost) > 0))));
}

export default function StocktakeEntry({ session, setSession, isMobile, location, onClose, onCancel, onSubmitted }) {
  const path = `/inventory/stocktake/sessions/${session.id}`;
  const [listView, setListView] = useState(false);
  const singleItem = isMobile || !listView;
  const [drafts, setDrafts] = useState({});
  const [details, setDetails] = useState({});
  const [review, setReview] = useState(null);
  const [selectedId, select] = useState(null);
  const [skipped, setSkipped] = useState([]);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const root = useRef(null);
  const nextFocus = useRef(null);
  const dirty = Object.keys(drafts).length > 0 || Object.keys(details).length > 0;
  useEffect(() => {
    setUnsavedWork("stocktake", dirty);
    return () => setUnsavedWork("stocktake", false);
  }, [dirty]);
  useEffect(() => {
    if (busy || nextFocus.current == null) return;
    const input = root.current?.querySelector(`[data-count-line="${nextFocus.current}"]`);
    nextFocus.current = null;
    input?.focus();
    input?.select();
  }, [busy]);

  const rows = session.items.filter((line) => !line.left_unchanged);
  const conflicts = rows.filter(isConflict);
  const scope = conflicts.length ? conflicts : rows;
  const visible = scope.filter((line) => line.item_name.toLowerCase().includes(search.trim().toLowerCase()));
  const toCount = (line) => isConflict(line) || line.physical_quantity == null;
  const current = visible.find((line) => line.id === selectedId) ||
    visible.find((line) => toCount(line) && !skipped.includes(line.id)) || visible.find(toCount) || visible[0];
  const savedCount = rows.filter((line) => line.counted).length;
  const reviewRows = (review?.items || []).filter((line) => !line.left_unchanged && line.counted);
  const issues = reviewRows.filter(needsAttention);
  const uncounted = session.item_count - (review ? reviewRows.length : savedCount);
  const reviewBlocked = issues.some((line) => line.count_review.moved);
  const referrals = issues.filter((line) => awaitingDetails({ ...line, ...details[line.id] })).length;

  function draftValue(line) {
    return drafts[line.id] ?? (isConflict(line) ? "" : line.physical_quantity ?? "");
  }

  async function perform(action) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err.message || "Could not save. Try again.");
      if (err.status === 409) {
        let latest = err.data?.session;
        if (!latest) {
          try { latest = (await api.get(path)).session; }
          catch { return; }
        }
        setSession(latest);
        setReview(null);
        setDetails({});
        // Preserve edits to untouched lines. Concurrent saves and stock movements need a fresh entry.
        setDrafts((previous) => Object.fromEntries(Object.entries(previous).filter(([id]) =>
          latest.items.some((line) => String(line.id) === id && !isConflict(line) && line.physical_quantity === rows.find((old) => old.id === line.id)?.physical_quantity))));
        select(null);
        setSkipped([]);
        setSearch("");
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function saveDrafts(ids = Object.keys(drafts).map(Number)) {
    const entries = ids.map((id) => {
      const line = rows.find((row) => row.id === id);
      const raw = String(drafts[id] ?? "").trim();
      if (!line || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
        throw new Error("Enter a whole number, including 0 for an empty shelf.");
      }
      return { line, value: Number(raw) };
    });
    let latest = session;
    for (const recount of [false, true]) {
      const group = entries.filter(({ line }) => isConflict(line) === recount);
      if (!group.length) continue;
      const lines = group.map(({ line, value }) => ({
        id: line.id, physical_quantity: value, previous_physical_quantity: line.physical_quantity, reason: line.reason || "",
        ...(recount ? { expected_row_version: line.live_row_version, conflict_detected_at: line.conflict_detected_at } : {}),
      }));
      const result = recount ? await api.post(path + "/recount", { lines }) : await api.patch(path, { lines });
      latest = result.session;
      setSession(latest);
      setDrafts((previous) => {
        const next = { ...previous };
        group.forEach(({ line }) => delete next[line.id]);
        return next;
      });
    }
    return latest;
  }

  async function openReview(ids) {
    await saveDrafts(ids);
    const { session: latest } = await api.get(path + "?review_counted=1");
    setSession(latest);
    if (latest.conflict_count || !latest.counted_count) {
      throw new Error(latest.conflict_count ? "Enter a fresh count for each item marked for recount." : "Count at least one item first.");
    }
    setReview(latest);
    setDetails({});
    setSearch("");
  }

  async function saveAndNext(line) {
    if (Object.hasOwn(drafts, line.id)) await saveDrafts([line.id]);
    else if (toCount(line)) throw new Error("Enter the shelf quantity first.");
    const index = visible.findIndex((row) => row.id === line.id);
    const ordered = [...visible.slice(index + 1), ...visible.slice(0, index)];
    const next = singleItem || conflicts.length
      ? ordered.find((row) => toCount(row) && !skipped.includes(row.id)) || ordered.find(toCount)
      : visible[index + 1];
    if (next) {
      select(next.id);
      nextFocus.current = next.id;
    } else if (search && scope.some((row) => row.id !== line.id && toCount(row))) {
      setSearch("");
      select(null);
    } else {
      await openReview(Object.keys(drafts).map(Number).filter((id) => id !== line.id));
    }
  }

  function skip(line) {
    setDrafts((previous) => {
      const next = { ...previous };
      delete next[line.id];
      return next;
    });
    const other = visible.filter((row) => row.id !== line.id && toCount(row));
    const next = other.find((row) => !skipped.includes(row.id)) || other[0];
    setSkipped((ids) => [...ids.filter((id) => id !== line.id), line.id]);
    select(next?.id ?? null);
    if (!next) setSearch("");
  }

  function editedDetails() {
    return reviewRows.filter((line) => details[line.id]).map((line) => {
      const item = { ...line, ...details[line.id] };
      return {
        id: item.id, shortage_reason: item.shortage_reason, shortage_unit_cost: item.shortage_unit_cost,
        surplus_expiry_date: item.surplus_expiry_date, surplus_is_non_expiring: item.surplus_is_non_expiring,
        surplus_supplier_name: item.surplus_supplier_name, surplus_received_date: item.surplus_received_date,
        surplus_unit_cost: item.surplus_unit_cost,
      };
    });
  }

  async function saveReviewDetails() {
    if (!Object.keys(details).length) return;
    const result = await api.patch(path + "/new-lots", { lines: editedDetails() });
    setSession(result.session);
    setDetails({});
  }

  function leave(options) {
    return perform(async () => {
      await saveDrafts();
      await saveReviewDetails();
      onClose(options);
    });
  }

  async function send() {
    const { session: submitted } = await api.post(path + "/submit", {
      finish_counted: uncounted > 0, review_token: review.review_token, review_lines: editedDetails(),
    });
    setSession(submitted);
    toast.success("Stock count sent for admin review.");
    await onSubmitted?.();
  }

  function quantityInput(line) {
    return <input type="text" inputMode="numeric" pattern="[0-9]*" autoComplete="off"
      aria-label={`Shelf quantity for ${line.item_name}`} data-count-line={line.id}
      value={draftValue(line)} placeholder="Quantity"
      onChange={(event) => setDrafts({ ...drafts, [line.id]: event.target.value })}
      onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void perform(() => saveAndNext(line)); } }}
      className={`${field} ${singleItem ? "w-full" : "w-28 text-right"}`} />;
  }

  const searchField = <label className="block text-sm font-medium text-slate-700">Find an item
        <input className={`${field} mt-1 w-full`} type="search" value={search} onChange={(e) => { setSearch(e.target.value); select(null); }} /></label>;

  return <fieldset ref={root} disabled={busy} aria-busy={busy} className="min-w-0 space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div><p className="text-xs font-semibold text-slate-500">{location} · Count #{session.id}</p>
        <h3 className="text-lg font-semibold text-slate-900">{review ? "Review count" : conflicts.length ? `Recount ${conflicts.length} ${conflicts.length === 1 ? "item" : "items"}` : "Count the shelf"}</h3></div>
      <div className="flex flex-wrap items-center gap-1">
        <button type="button" className={secondary} onClick={() => leave({ newCount: true })}>New stock count</button>
        <details className="relative">
          <summary className="cursor-pointer rounded-xl px-3 py-3 text-sm font-semibold text-slate-600">Count options</summary>
          <div className="absolute right-0 z-10 grid w-48 gap-1 rounded-xl border border-slate-200 bg-white p-2 shadow-lg">
            {!isMobile && !review && <button type="button" className={secondary}
              onClick={(event) => {
                const menu = event.currentTarget.closest("details");
                menu.open = false;
                menu.querySelector("summary")?.focus();
                setListView((value) => !value);
              }}>{listView ? "One item at a time" : "Show as list"}</button>}
            <button type="button" className={secondary} onClick={() => leave({})}>Save &amp; close</button>
            <button type="button" className="min-h-11 text-sm text-rose-700" onClick={onCancel}>Cancel count</button>
          </div>
        </details>
      </div>
    </div>
    {error && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-sm text-rose-900">{error}</p>}
    {review ? <>
      <p className="text-sm text-slate-700">{reviewRows.length} counted · {uncounted} skipped · {issues.length} flagged</p>
      {uncounted > 0 && <p className="text-sm text-slate-600">Skipped items keep their recorded balances.</p>}
      {issues.length === 0 && <p className="text-sm text-slate-700">All counted quantities match.</p>}
      {issues.map((line) => {
        const item = { ...line, ...details[line.id] };
        const update = (patch) => setDetails((old) => ({ ...old, [line.id]: { ...old[line.id], ...patch } }));
        const { moved, expected, difference } = line.count_review;
        return <div key={line.id} className="space-y-2 border-b border-slate-200 pb-3">
          <p className="font-semibold text-slate-900">{line.item_name}</p>
          {moved ? <p className="text-sm text-amber-800">Stock moved. This item needs a fresh count.</p> : <>
            <p className="text-sm text-slate-700">You counted {line.physical_quantity}. Recorded balance {expected}. {Math.abs(difference)} {difference > 0 ? "more" : "fewer"}.</p>
            {line.delivery_in_count && <ShipmentHold line={line} />}
            {(line.needs_new_lot || line.needs_shortage) && <details>
              <summary className="cursor-pointer py-2 text-sm font-semibold text-[#23797f]">{awaitingDetails(item) ? "Add known details (optional)" : "View or edit details"}</summary>
              {line.needs_new_lot ? <SurplusLotFields line={item} onChange={update} /> : <ShortageFields line={item} onChange={update} />}
            </details>}
          </>}
        </div>;
      })}
      {referrals > 0 && <p className="text-sm text-slate-700">Admin will review {referrals} {referrals === 1 ? "unexplained difference" : "unexplained differences"} before recording stock.</p>}
      <div className="flex flex-wrap gap-2"><button type="button" className={primary} onClick={() => perform(send)}>{reviewBlocked ? "Open recount" : "Send for review"}</button>
        <button type="button" className={secondary} onClick={() => perform(async () => {
          await saveReviewDetails();
          setReview(null); select(null);
        })}>Back to counting</button></div>
    </> : <>
      <p className="text-sm text-slate-600">{conflicts.length ? "Stock moved. Count these items again." : `${savedCount} of ${rows.length} counted`}</p>
      {!singleItem && searchField}
      {!visible.length ? <p>No matching items.</p> : singleItem ? <div className="max-w-xl space-y-3 rounded-2xl border border-slate-200 bg-slate-50 p-4">
        <p className="text-2xl font-semibold text-slate-900">{current.item_name}</p>
        <label className="block space-y-1 text-sm text-slate-700"><span>Shelf quantity{current.unit && ` (${current.unit})`}</span>{quantityInput(current)}</label>
        <div className="flex flex-wrap gap-2"><button type="button" className={primary} disabled={draftValue(current) === ""} onClick={() => perform(() => saveAndNext(current))}>Save &amp; next</button>
          {visible.length > 1 && <button type="button" className={secondary} onClick={() => skip(current)}>Skip for now</button>}</div>
      </div> : <div className="overflow-x-auto"><table className="w-full text-sm">
        <thead className="bg-slate-50 text-left"><tr><th className="p-2">Item</th><th className="p-2">Unit</th><th className="p-2 text-right">Shelf quantity</th></tr></thead>
        <tbody>{visible.map((line) => <tr key={line.id} className="border-b border-slate-100"><td className="p-2 font-medium">{line.item_name}</td><td className="p-2">{line.unit}</td><td className="p-2 text-right">{quantityInput(line)}</td></tr>)}</tbody>
      </table><p className="mt-2 text-xs text-slate-600">Press Enter to save and move to the next item.</p></div>}
      {singleItem && searchField}
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={singleItem ? secondary : primary} disabled={!savedCount && !Object.keys(drafts).length} onClick={() => perform(openReview)}>Review count</button>
      </div>
    </>}
    {busy && <p role="status" className="text-sm text-slate-600">Saving…</p>}
  </fieldset>;
}
