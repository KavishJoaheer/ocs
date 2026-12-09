export const SUPPLY_QUEUE_IDS = [
  "supply",
  "to_prepare", "new_requests", "pick_today", "awaiting_collection", "changes",
  "shortages", "reconciliation_required", "history",
];

export const WAREHOUSE_QUEUE_IDS = ["incoming_shipments", "count_variances", "needs_expiry"];

const PREPARATION_QUEUES = ["new_requests", "pick_today", "shortages", "changes"];

export function displayOperatorQueue(queue) {
  return PREPARATION_QUEUES.includes(queue) ? "to_prepare" : queue;
}

export function supplyRequestsToPrepare(queues) {
  const requests = new Map();
  for (const queue of PREPARATION_QUEUES) {
    for (const row of queues?.[queue] || []) {
      requests.set(row.id, {
        ...requests.get(row.id),
        ...row,
        pending_amendment: queue === "changes",
      });
    }
  }
  for (const row of queues?.reconciliation_required || []) {
    if (row.status === "accepted") {
      requests.set(row.id, { ...requests.get(row.id), ...row });
    }
  }
  return [...requests.values()].sort((a, b) =>
    (a.collection_date || "9999").localeCompare(b.collection_date || "9999")
    || a.created_at.localeCompare(b.created_at)
    || a.id - b.id,
  );
}
