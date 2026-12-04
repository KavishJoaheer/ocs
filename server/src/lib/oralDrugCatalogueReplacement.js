const { db } = require("../db");
const { oralDrugCatalogueReplacements } = require("../config/ocsOralDrugsExtension");
const { consumeAllocatedBatches } = require("./inventoryOperations");
const { recordMovementAllocations } = require("./inventoryMovementAllocations");
const { clearOcsCatalogExclusionsForNames, isOcsCatalogExcluded, recordOcsCatalogExclusion } = require("./ocsCatalogExclusions");

function transferReplacementBatches(source, target, batches) {
  const copyBatch = db.prepare(`
    INSERT INTO inventory_batches (
      item_id, quantity_remaining, expiry_date, unit_cost, is_non_expiring, source_batch_id,
      supplier_name, received_date, status, quarantined_reason, quarantined_at,
      quarantined_by_user_id, released_reason, released_at, released_by_user_id
    )
    SELECT ?, quantity_remaining, expiry_date, unit_cost, is_non_expiring, id,
      supplier_name, received_date, status, quarantined_reason, quarantined_at,
      quarantined_by_user_id, released_reason, released_at, released_by_user_id
    FROM inventory_batches WHERE id = ?
  `);
  const received = batches.map((batch) => ({
    ...batch,
    batch_id: Number(copyBatch.run(target.id, batch.batch_id).lastInsertRowid),
  }));
  consumeAllocatedBatches(batches);

  db.prepare(`
    UPDATE inventory
    SET quantity = quantity + ?,
        unit = CASE WHEN quantity = 0 AND unit = 'unit' AND cost_price = 0 AND selling_price = 0 THEN ? ELSE unit END,
        cost_price = CASE WHEN cost_price = 0 AND selling_price = 0 THEN ? ELSE cost_price END,
        selling_price = CASE WHEN cost_price = 0 AND selling_price = 0 THEN ? ELSE selling_price END,
        row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(source.quantity, source.unit, source.cost_price, source.selling_price, target.id);

  const insertMovement = db.prepare(`
    INSERT INTO inventory_movements (
      item_id, movement_type, quantity, previous_quantity, next_quantity, doctor_id,
      note, action_type, reference_type, reference_id, meta_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'catalogue_replacement', 'inventory', ?, ?)
  `);
  const note = `Catalogue replacement: ${source.item_name} to ${target.item_name}`;
  for (const [item, direction, next, counterpart, allocations] of [
    [source, "out", 0, target, batches],
    [target, "in", target.quantity + source.quantity, source, received],
  ]) {
    const meta = JSON.stringify({
      automated: true, performed_by_role: "system", performed_by_name: "System",
      source_location: source.item_name, destination_location: target.item_name, allocations,
    });
    const movement = insertMovement.run(
      item.id, direction, source.quantity, item.quantity, next, item.owner_doctor_id, note, counterpart.id, meta,
    );
    recordMovementAllocations(movement.lastInsertRowid, allocations);
  }
}

function replaceOralDrugCatalogue(folderId, locations, leaveSourceOutOfStocktakes) {
  const findItem = db.prepare(`
    SELECT * FROM inventory
    WHERE stock_scope = ? AND owner_doctor_id IS ? AND LOWER(TRIM(item_name)) = LOWER(?)
    ORDER BY archived_at IS NOT NULL, id DESC LIMIT 1
  `);
  const findSource = db.prepare(`
    SELECT * FROM inventory
    WHERE stock_scope = ? AND owner_doctor_id IS ? AND folder_id = ?
      AND LOWER(TRIM(item_name)) = LOWER(?) AND item_kind = 'stock' AND archived_at IS NULL
    ORDER BY id LIMIT 1
  `);
  const restoreTarget = db.prepare(`
    UPDATE inventory SET archived_at = NULL, row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);
  const renameSource = db.prepare(`
    UPDATE inventory SET item_name = ?, row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);
  const archiveSource = db.prepare(`
    UPDATE inventory SET quantity = 0, archived_at = CURRENT_TIMESTAMP,
      row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);
  const activeUse = db.prepare(`
    SELECT 1 FROM inventory_reservations WHERE inventory_id = ? AND status = 'active'
    UNION ALL
    SELECT 1 FROM restock_request_items i JOIN restock_requests r ON r.id = i.request_id
    WHERE i.inventory_id = ? AND r.status IN ('pending', 'accepted', 'ready') AND r.archived_at IS NULL
    LIMIT 1
  `);
  const currentBatches = db.prepare(`
    SELECT id AS batch_id, quantity_remaining AS quantity, expiry_date, unit_cost
    FROM inventory_batches WHERE item_id = ? AND quantity_remaining > 0 ORDER BY id
  `);

  const result = { updated: 0, renamed: 0, archived: 0, blocked: 0 };
  for (const { name, aliases, restorePreviousWithdrawal } of oralDrugCatalogueReplacements) {
    const restore = restorePreviousWithdrawal && isOcsCatalogExcluded(name);
    if (restore) clearOcsCatalogExclusionsForNames([name]);
    for (const alias of aliases) recordOcsCatalogExclusion(alias);

    for (const { scope, ownerDoctorId } of locations) {
      let target = findItem.get(scope, ownerDoctorId, name);
      if (restore && target?.archived_at && target.item_kind === "stock" && target.folder_id === folderId) {
        restoreTarget.run(target.id);
        target = findItem.get(scope, ownerDoctorId, name);
        result.updated += 1;
      }

      for (const alias of aliases) {
        const source = findSource.get(scope, ownerDoctorId, folderId, alias);
        if (!source) continue;
        if (!target) {
          renameSource.run(name, source.id);
          target = findItem.get(scope, ownerDoctorId, name);
          result.renamed += 1;
          continue;
        }

        const batches = currentBatches.all(source.id);
        const batchQuantity = batches.reduce((sum, batch) => sum + batch.quantity, 0);
        const unconfiguredUnit = target.unit === "unit" && target.quantity === 0 && target.cost_price === 0 && target.selling_price === 0;
        const compatibleUnits = source.unit.trim().toLowerCase() === target.unit.trim().toLowerCase() || unconfiguredUnit;
        if (target.archived_at || target.item_kind !== "stock" || target.folder_id !== folderId
          || source.quantity !== batchQuantity || (batchQuantity > 0 && !compatibleUnits)
          || activeUse.get(source.id, source.id)) {
          result.blocked += 1;
          continue;
        }

        leaveSourceOutOfStocktakes(source);
        if (batchQuantity > 0) transferReplacementBatches(source, target, batches);
        archiveSource.run(source.id);
        if (batchQuantity > 0) target = findItem.get(scope, ownerDoctorId, name);
        result.archived += 1;
      }
    }
  }
  return result;
}

module.exports = { replaceOralDrugCatalogue };
