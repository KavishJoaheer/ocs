"use strict";

const { db } = require("../db");
const { HttpError, findRequestableOcsItem, recordTransferMovement, upsertDoctorBagItem } = require("./restockFulfilment");
const { DISPATCH_HOLD_REASON, holdUnverifiedQuantity } = require("./inventoryQuarantine");
const { recordMovementAllocations } = require("./inventoryMovementAllocations");

const transactionId = "SR-42-PRE-COUNT-32";
const reason = "All requested quantities were dispatched before warehouse count #32. The bag receipt was missing. Warehouse quantities were already counted after dispatch.";
const confirmedQuantities = new Map([
  ["Ceftriaxone 1g (IM/IV)", 50], ["IV N/S 500ml", 21], ["Dexamethasone 5mg (IM/IV)", 20],
  ["IV Levofloxacin 500mg/ Levobact/ Leflox", 6], ["Phenergan 50mg/2ml (IM/IV)", 5],
  ["Spasfon / Gynospan (IM/IV)", 12], ["Esomeprazole 40mg", 15], ["Cannula (Blue)", 8],
  ["Syringe (5ml)", 10], ["Gauze Non Sterile (5cmx5cm) pack", 1], ["Micropore (2.5cm)", 1],
  ["IV Pabrinex 5ml /Previta", 24], ["Acupan 20mg/2ml (IM/IV)", 5], ["Lignocaine Vial inj 2%", 1],
  ["Pregnancy Test", 1], ["Adult Face Mask", 3], ["Intrafix (Drip Set / Infusion set)", 25],
  ["Cannula (Yellow)", 3], ["Disposal face mask box", 1], ["Disposal gloves (L) box", 1],
  ["Alcohol Pads box", 1], ["IM Chlorohistol 10mg", 5], ["Sachet Nugene", 3],
  ["IV Perfalgan 1g (Paracetamol)", 10], ["IV Dextrose 50%", 3],
]);

function reconcilePreCountDispatch(requestId, actor, recordEvent) {
  if (actor.role !== "admin") throw HttpError(403, "Only an administrator can reconcile this historical dispatch.");
  if (requestId !== 42) throw HttpError(404, "This correction applies only to supply request #42.");
  return db.transaction(() => {
    const request = db.prepare(`
      SELECT r.*, d.full_name AS doctor_name FROM restock_requests r
      JOIN doctors d ON d.id = r.doctor_id WHERE r.id = ?
    `).get(requestId);
    if (!request || request.doctor_name !== "Davish Balgobin" ||
        request.created_at.slice(0, 10) !== "2026-12-09" || request.collection_date !== "2026-12-11") {
      throw HttpError(409, "The request does not match the confirmed dispatch.");
    }
    if (request.status === "completed" && request.transfer_transaction_id === transactionId) return false;
    const baseline = db.prepare(`
      SELECT id FROM inventory_stocktake_sessions WHERE id = 32 AND scope = 'ocs'
        AND owner_doctor_id IS NULL AND folder_id IS NULL AND status = 'applied'
        AND applied_transaction_id = 'ST-32-OPENING'
    `).get();
    if (!baseline) throw HttpError(409, "Warehouse opening count #32 must be applied first.");
    const activity = db.prepare(`
      SELECT 1 FROM restock_request_fulfillments WHERE request_id = @id
      UNION ALL SELECT 1 FROM inventory_reservations WHERE request_id = @id
      UNION ALL SELECT 1 FROM restock_request_amendments WHERE request_id = @id AND status = 'pending'
      UNION ALL SELECT 1 FROM inventory_movements WHERE (reference_type = 'restock_request' AND reference_id = @id)
        OR json_extract(meta_json, '$.request_id') = @id OR json_extract(meta_json, '$.transaction_id') = @tx
      LIMIT 1
    `).get({ id: requestId, tx: transactionId });
    if (request.status !== "pending" || request.archived_at || request.transfer_transaction_id || activity) {
      throw HttpError(409, "This request already has fulfilment activity. Review its history.");
    }
    const normalizedName = name => String(name).trim().replace(/\s+/g, " ");
    const lines = db.prepare("SELECT * FROM restock_request_items WHERE request_id = ? ORDER BY id").all(requestId);
    if (lines.length !== confirmedQuantities.size || new Set(lines.map(line => normalizedName(line.item_name))).size !== lines.length ||
        lines.some(line => confirmedQuantities.get(normalizedName(line.item_name)) !== line.quantity)) {
      throw HttpError(409, "The request lines have changed since the dispatch was confirmed.");
    }
    const fulfilmentId = db.prepare(`
      INSERT INTO restock_request_fulfillments (request_id, status, posted_at, transfer_transaction_id)
      VALUES (?, 'posted', CURRENT_TIMESTAMP, ?)
    `).run(requestId, transactionId).lastInsertRowid;
    const balances = [];
    for (const line of lines) {
      const source = findRequestableOcsItem(line.inventory_id);
      const counted = db.prepare("SELECT id FROM inventory_stocktake_session_items WHERE session_id = 32 AND inventory_id = ? AND physical_quantity IS NOT NULL AND COALESCE(left_unchanged,0) = 0").get(line.inventory_id);
      if (!source || normalizedName(source.item_name) !== normalizedName(line.item_name) || !counted) {
        throw HttpError(409, `Check the warehouse count and catalogue link for ${line.item_name}.`);
      }
      const qty = line.quantity;
      const bag = upsertDoctorBagItem({ ...source, expiry_date: null }, request.doctor_id, qty);
      const allocations = holdUnverifiedQuantity(bag.id, qty, actor, DISPATCH_HOLD_REASON, { request_id: requestId, stocktake_session_id: 32 });
      const fulfilmentItem = db.prepare(`
        INSERT INTO restock_request_fulfillment_items
          (fulfilment_id, request_item_id, inventory_id, item_name, requested_quantity, picked_quantity, fulfilled_quantity)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(fulfilmentId, line.id, source.id, source.item_name, qty, qty, qty);
      const movement = recordTransferMovement({
        itemId: bag.id, movementType: "in", quantity: qty, previousQuantity: bag.previous, nextQuantity: bag.next,
        actionType: "restock_in", note: reason, userId: actor.userId, doctorId: request.doctor_id, skipPublish: true,
        meta: {
          request_id: requestId, stocktake_session_id: 32, historical_dispatch_note: reason, transaction_id: transactionId,
          receipt_reference: `/inventory/receipts/${transactionId}`, fulfilment_item_id: Number(fulfilmentItem.lastInsertRowid),
          performed_by_name: actor.displayName, performed_by_user_id: actor.userId, performed_by_role: actor.role,
          confirmed_by_name: actor.displayName, received_by_name: request.doctor_name, doctor_name: request.doctor_name,
          source_location: "Warehouse before count #32", destination_location: `${request.doctor_name}'s Bag`,
          catalogue_item_id: source.id, source_inventory_id: source.id, destination_inventory_id: bag.id,
          requested_quantity: qty, picked_quantity: qty, fulfilled_quantity: qty, transferred_quantity: qty, unit: source.unit,
        },
      });
      recordMovementAllocations(movement, allocations);
      const warehouseAfter = db.prepare("SELECT quantity FROM inventory WHERE id = ?").get(source.id).quantity;
      const bagAfter = db.prepare("SELECT quantity FROM inventory WHERE id = ?").get(bag.id).quantity;
      if (warehouseAfter !== source.quantity || bagAfter !== bag.previous + qty) {
        throw HttpError(409, `Could not verify balances for ${line.item_name}.`);
      }
      balances.push({ item_name: line.item_name, quantity: qty, bag_before: bag.previous, bag_after: bagAfter,
        warehouse_before: source.quantity, warehouse_after: warehouseAfter });
    }
    db.prepare(`
      UPDATE restock_requests SET status = 'completed', completed_at = CURRENT_TIMESTAMP, completed_by_user_id = ?,
        archived_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP, transfer_transaction_id = ? WHERE id = ?
    `).run(actor.userId, transactionId, requestId);
    recordEvent({ requestId, eventType: "pre_count_dispatch", previousStatus: "pending", newStatus: "completed", actor, reason,
      metadata: { transaction_id: transactionId, stocktake_session_id: 32, balances } });
    return true;
  }).immediate();
}

module.exports = { reconcilePreCountDispatch, confirmedQuantities, transactionId };
