const { financialAction, stockFinancials, movementBusinessDateSql, movementRows } = require("../lib/inventoryFinancials");
const { operationFor } = require("../lib/operationReceipts");
const { randomUUID } = require("node:crypto");
const { getClinicalGuideForItem, getInventoryItemAttributes, clinicalGuideWriteError } = require("../lib/clinicalGuide");
const { recordMovementAllocations } = require("../lib/inventoryMovementAllocations");
const {
  applyKnownCostToUnpricedDoctorBags,
  renameDoctorBagCatalogue,
} = require("../lib/doctorBagCatalogueSync");
const express = require("express");
const { ensureOcsCatalogSync } = require("../lib/ensureOcsCatalog");
const { alignInventoryCategories } = require("../lib/inventoryCategoryAlignment");
const {
  ensureOcsCatalogExclusionsTable,
  recordOcsCatalogExclusion,
} = require("../lib/ocsCatalogExclusions");
const { prepareOcsMasterInventoryIntegrity, assertOcsMasterItemNameAvailable } = require("../lib/dedupeOcsMasterInventory");
const { maybeNotifyLowStock, sendPushToRole, sendPushToUser } = require("../lib/push");
const {
  InventoryVersionConflictError,
  assertInventoryQuantityAdjust,
  assertInventoryQuantityUpdate,
  ensureInventoryRowVersionColumn,
  getInventoryRow,
  updateInventoryQuantity,
} = require("../lib/inventoryQuantity");
const {
  handleInventoryStream,
  publishInventoryChange,
  publishInventoryResyncBroadcast,
  publishPatientDataChange,
} = require("../lib/inventoryRealtime");
const { db } = require("../db");
const { getTodayLocal, isValidCurrencyAmount, toNumber } = require("../lib/utils");
const { getBillingCutoverDate } = require("../lib/billingCutover");
const { attachSaleDeductToPatientBill } = require("../lib/saleBillingLinkage");
const {
  catalogueKeyForName,
  isUnchargedConsumable,
} = require("../lib/treatmentSupplies");
const {
  applyStocktakeSession,
  applyWarehouseOpeningBalance,
  cancelStocktakeSession,
  bulkReleaseShipment,
  closeShipmentIfIdle,
  consumeAllocatedBatches,
  createShipmentFromImport,
  createStocktakeSession,
  csvShipmentTemplate,
  previewStocktakeScope,
  doctorMayViewReceipt,
  excludeShipmentLines,
  getShipment,
  getStocktakeSession,
  isDoctorEmergencyRestockEnabled,
  listShipments,
  listStocktakeSessions,
  parseReceivedDate,
  parseShipmentUpload,
  parseSupplierName,
  parseNonExpiringFlag,
  previewAllocations,
  previewExceptionalCorrection,
  recountStocktakeLines,
  releaseStagingRows,
  reviewStocktakeSession,
  saveStocktakeCounts,
  saveStocktakeNewLots,
  shipmentQueueStatsFromDatabase,
  stocktakeQueueStatsFromDatabase,
  submitStocktakeSession,
  validateReceiptExpiry,
  applyExceptionalCorrection,
} = require("../lib/inventoryOperations");
const {
  assertAdminCatalogueAction,
  assertRoutineOperatorAction,
  assertWriteOffInputs,
  isAdminRole,
  isOperatorRole,
  isWarehouseViewer,
} = require("../lib/inventoryAccess");
const { availableToPromise, consumeAvailableFefo } = require("../lib/restockFulfilment");
const {
  computeDoctorInventoryMetrics,
  countReconciliationRequired,
  decorateBatches,
  decorateInventoryItems,
  isAtOrBelowPar,
  isOutOfStock,
  isMissingExpiryItem,
  locationDisplayMeta,
  summarizeLocationValuation,
} = require("../lib/inventoryStockState");
const {
  isAutomatedMovementMeta,
  LEGACY_STAFF_LABEL,
  SYSTEM_ACTOR_LABEL,
  resolveAuditActor,
} = require("../lib/auditActor");

const { quarantineBatch, releaseBatchQuarantine } = require("../lib/inventoryQuarantine");
const { signedMovementQuantity } = require("../lib/inventoryMovementAllocations");
const { reverseWriteOffMovement } = require("../lib/inventoryReversal");
const { REQUIRED_INVENTORY_FOLDERS, inventoryFolderOrderSql } = require("../config/inventoryFolders");

const router = express.Router();
const REQUIRED_FOLDERS = REQUIRED_INVENTORY_FOLDERS;

// Every JSON inventory mutation issued by the web app carries an Idempotency-Key.
// Capture successful responses centrally so retries cannot repeat a stock change.
router.use((req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  if (String(req.headers["content-type"] || "").includes("multipart/form-data")) return next();
  let operation;
  try {
    operation = operationFor(
      req,
      `inventory:${req.method.toLowerCase()}:${req.originalUrl || `${req.baseUrl}${req.path}`}`,
    );
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }

  const sendJson = res.json.bind(res);
  let capturedResponse = null;
  let replayed = false;
  res.json = (body) => {
    capturedResponse = { status: Number(res.statusCode || 200), body };
    return res;
  };

  try {
    db.transaction(() => {
      const replay = operation.read();
      if (replay) {
        replayed = true;
        capturedResponse = {
          status: Number(replay.status || 200),
          body: replay.body,
        };
        return;
      }

      // Inventory handlers are deliberately synchronous. Buffer their JSON
      // response so both the mutation and its receipt commit before anything
      // is acknowledged to the client.
      next();
      if (capturedResponse && capturedResponse.status >= 200 && capturedResponse.status < 300) {
        operation.save(capturedResponse);
      }
    }).immediate();
  } catch (error) {
    res.json = sendJson;
    if (res.headersSent) return next(error);
    return res.status(error.status || 400).json({ error: error.message || "Inventory operation failed." });
  }

  res.json = sendJson;
  if (!capturedResponse) return undefined;
  if (replayed) res.setHeader("X-Idempotent-Replay", "true");
  res.status(capturedResponse.status);
  return sendJson(capturedResponse.body);
});

function isWarehouseManager(role) {
  return role === "admin" || role === "operator";
}

router.get("/stream", (req, res) => {
  handleInventoryStream(req, res);
});

router.post("/resync-broadcast", (req, res) => {
  if (req.auth.role !== "admin") {
    return res.status(403).json({ error: "Only administrators can broadcast inventory resync." });
  }
  const result = publishInventoryResyncBroadcast();
  return res.json({ ok: true, delivered: result.delivered });
});

router.get("/data-quality.csv", (req, res) => {
  ensureInfrastructure();
  if (!isWarehouseManager(req.auth.role)) {
    return res.status(403).json({ error: "Only operators or administrators can export data-quality queues." });
  }
  const kind = String(req.query.kind || "all").trim().toLowerCase();
  const selectedDoctorId = Number(req.query.doctorId || 0) || null;
  const items = selectedDoctorId
    ? getItems({ stockScope: "doctor", doctorId: selectedDoctorId })
    : getItems({ stockScope: "ocs" });
  const rows = [];
  if (kind === "all" || kind === "low_stock") {
    for (const item of items.filter((row) => isAtOrBelowPar(row))) {
      rows.push(["low_stock", item.id, item.item_name, item.on_hand_quantity, item.minimum_quantity, item.available_to_use, item.expired_quantity, item.nearest_usable_expiry || ""]);
    }
  }
  if (kind === "all" || kind === "out_of_stock") {
    for (const item of items.filter((row) => isOutOfStock(row))) {
      rows.push(["out_of_stock", item.id, item.item_name, item.on_hand_quantity, item.minimum_quantity, item.available_to_use, item.expired_quantity, "Out of stock"]);
    }
  }
  if (kind === "all" || kind === "missing_expiry") {
    for (const item of items.filter((row) => row.missing_expiry)) {
      rows.push(["missing_expiry", item.id, item.item_name, item.on_hand_quantity, item.minimum_quantity, item.available_to_use, item.expired_quantity, "Expiry missing"]);
    }
  }
  if (kind === "all" || kind === "missing_cost") {
    for (const item of items) {
      const unpricedUnits = (item.lots || []).reduce(
        (sum, batch) => sum + (Number(batch.quantity_remaining || 0) > 0 && Number(batch.unit_cost || 0) <= 0
          ? Number(batch.quantity_remaining || 0)
          : 0),
        Number(item.unbatched_quantity || 0),
      );
      if (unpricedUnits > 0) {
        rows.push(["missing_cost", item.id, item.item_name, item.on_hand_quantity, item.minimum_quantity, item.available_to_use, item.expired_quantity, `${unpricedUnits} unit(s) need cost`]);
      }
    }
  }
  if (kind === "all" || kind === "near_expiry") {
    for (const item of items.filter((row) => row.is_near_expiry)) {
      rows.push(["near_expiry", item.id, item.item_name, item.on_hand_quantity, item.minimum_quantity, item.available_to_use, item.expired_quantity, item.nearest_usable_expiry || ""]);
    }
  }
  if (kind === "all" || kind === "expired") {
    for (const item of items.filter((row) => row.has_expired)) {
      rows.push(["expired", item.id, item.item_name, item.on_hand_quantity, item.minimum_quantity, item.available_to_use, item.expired_quantity, "Expired"]);
    }
  }
  const escapeCsv = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;
  const body = [
    ["queue", "item_id", "item_name", "on_hand", "minimum_quantity", "available_to_use", "expired_quantity", "nearest_usable_expiry"].join(","),
    ...rows.map((row) => row.map(escapeCsv).join(",")),
  ].join("\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="inventory-data-quality.csv"`);
  return res.send(body);
});

let infrastructureReady = false;

function roundCurrency(value) {
  return Number(toNumber(value, 0).toFixed(2));
}

function createTransferTransactionId() {
  return `TX-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
}

function safeParseJson(value, fallback = {}) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function ensureColumn(table, column, sql) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
  if (!columns.includes(column)) {
    db.exec(sql);
  }
}

function ensureInfrastructure() {
  if (infrastructureReady) return;

  ensureInventoryRowVersionColumn();
  ensureColumn("inventory", "stock_scope", "ALTER TABLE inventory ADD COLUMN stock_scope TEXT NOT NULL DEFAULT 'ocs'");
  ensureColumn("inventory", "owner_doctor_id", "ALTER TABLE inventory ADD COLUMN owner_doctor_id INTEGER");
  ensureColumn("inventory", "attributes", "ALTER TABLE inventory ADD COLUMN attributes TEXT NOT NULL DEFAULT ''");
  ensureColumn("inventory", "moa_notes", "ALTER TABLE inventory ADD COLUMN moa_notes TEXT NOT NULL DEFAULT ''");
  ensureColumn("inventory", "expiry_date", "ALTER TABLE inventory ADD COLUMN expiry_date TEXT");
  ensureColumn("inventory_movements", "action_type", "ALTER TABLE inventory_movements ADD COLUMN action_type TEXT NOT NULL DEFAULT 'correction'");
  ensureColumn("inventory_movements", "reference_type", "ALTER TABLE inventory_movements ADD COLUMN reference_type TEXT");
  ensureColumn("inventory_movements", "reference_id", "ALTER TABLE inventory_movements ADD COLUMN reference_id INTEGER");
  ensureColumn("inventory_movements", "meta_json", "ALTER TABLE inventory_movements ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}'");

  db.exec(`
    CREATE TABLE IF NOT EXISTS inventory_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL,
      quantity_remaining INTEGER NOT NULL DEFAULT 0 CHECK (quantity_remaining >= 0),
      expiry_date TEXT,
      unit_cost REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (item_id) REFERENCES inventory(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS inventory_staging (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      folder_id INTEGER NOT NULL,
      item_name TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 0,
      minimum_quantity INTEGER NOT NULL DEFAULT 0,
      unit TEXT NOT NULL DEFAULT 'unit',
      cost_price REAL NOT NULL DEFAULT 0,
      selling_price REAL NOT NULL DEFAULT 0,
      attributes TEXT NOT NULL DEFAULT '',
      moa_notes TEXT NOT NULL DEFAULT '',
      expiry_date TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'released', 'cancelled', 'excluded')),
      created_by_user_id INTEGER,
      released_by_user_id INTEGER,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      released_at TEXT,
      FOREIGN KEY (folder_id) REFERENCES inventory_folders(id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS inventory_stocktakes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL,
      physical_quantity INTEGER NOT NULL DEFAULT 0,
      digital_quantity INTEGER NOT NULL DEFAULT 0,
      discrepancy INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      created_by_user_id INTEGER,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (item_id) REFERENCES inventory(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS inventory_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action_type TEXT NOT NULL,
      item_id INTEGER,
      item_name TEXT NOT NULL DEFAULT '',
      quantity INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '',
      target_doctor_id INTEGER,
      target_doctor_name TEXT NOT NULL DEFAULT '',
      performed_by_user_id INTEGER,
      performed_by_role TEXT NOT NULL DEFAULT '',
      performed_by_name TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS inventory_exception_assignments (
      business_date TEXT PRIMARY KEY,
      assigned_to_user_id INTEGER NOT NULL,
      assigned_by_user_id INTEGER NOT NULL,
      assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (assigned_to_user_id) REFERENCES users(id) ON DELETE RESTRICT,
      FOREIGN KEY (assigned_by_user_id) REFERENCES users(id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS inventory_activity_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      movement_id INTEGER,
      timestamp TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      actor_user_id INTEGER,
      actor_name TEXT NOT NULL DEFAULT '',
      actor_role TEXT NOT NULL DEFAULT '',
      action_type TEXT NOT NULL DEFAULT '',
      item_name TEXT NOT NULL DEFAULT '',
      quantity INTEGER NOT NULL DEFAULT 0,
      direction TEXT NOT NULL DEFAULT '',
      source_text TEXT NOT NULL DEFAULT '',
      destination_text TEXT NOT NULL DEFAULT '',
      batch_id TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE INDEX IF NOT EXISTS idx_inventory_scope_owner ON inventory(stock_scope, owner_doctor_id);
    CREATE INDEX IF NOT EXISTS idx_inventory_batches_item ON inventory_batches(item_id);
    CREATE INDEX IF NOT EXISTS idx_inventory_staging_status ON inventory_staging(status);
    CREATE INDEX IF NOT EXISTS idx_inventory_audit_created_at ON inventory_audit_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_inventory_activity_timestamp ON inventory_activity_history(timestamp);
    CREATE INDEX IF NOT EXISTS idx_inventory_activity_action ON inventory_activity_history(action_type);
    CREATE INDEX IF NOT EXISTS idx_inventory_exception_owner ON inventory_exception_assignments(assigned_to_user_id, business_date);
  `);

  ensureOcsCatalogExclusionsTable();

  try {
    const integrity = prepareOcsMasterInventoryIntegrity();
    if (integrity.removedRows > 0) {
      console.log(
        `[inventory] Merged ${integrity.mergedGroups} duplicate OCS SKU group(s); removed ${integrity.removedRows} row(s).`,
      );
    }
  } catch (error) {
    console.warn("[inventory] OCS master dedupe/unique index failed:", error.message);
  }

  try {
    const catalogResult = ensureOcsCatalogSync();
    if (!catalogResult.skipped && catalogResult.ocs?.inserted > 0) {
      console.log(`[catalog] Added ${catalogResult.ocs.inserted} missing OCS catalog item(s).`);
    }
    if (!catalogResult.skipped && catalogResult.doctors?.inserted > 0) {
      console.log(
        `[catalog] Added ${catalogResult.doctors.inserted} missing doctor bag catalog row(s).`,
      );
    }
  } catch (error) {
    console.warn("[catalog] OCS catalog ensure failed:", error.message);
  }

  try {
    const aligned = alignInventoryCategories();
    if (aligned.updated > 0 || aligned.inserted > 0 || aligned.renamed > 0 || aligned.archived > 0) {
      console.log(
        `[inventory] Aligned ${aligned.updated} catalogue category row(s); renamed ${aligned.renamed} row(s); added ${aligned.inserted} required row(s); archived ${aligned.archived} retired catalogue row(s).`,
      );
    }
    if (aligned.written_off > 0) {
      console.log(
        `[inventory] Wrote off leftover stock on ${aligned.written_off} retired catalogue row(s) before archive.`,
      );
    }
    if (aligned.blocked > 0) {
      console.warn(
        `[inventory] ${aligned.blocked} catalogue row(s) remain visible pending stock or reservation reconciliation.`,
      );
    }
    if (aligned.conflicts > 0) {
      console.warn(`[inventory] ${aligned.conflicts} catalogue rename conflict(s) require review.`);
    }
  } catch (error) {
    console.warn("[inventory] Catalogue category alignment failed:", error.message);
  }

  infrastructureReady = true;
}

function recordAudit({
  actionType,
  itemId = null,
  itemName = "",
  quantity = 0,
  reason = "",
  targetDoctorId = null,
  targetDoctorName = "",
  performedByUserId = null,
  performedByRole = "",
  performedByName = "",
  metaJson = "{}",
}) {
  db.prepare(`
    INSERT INTO inventory_audit_logs (
      action_type, item_id, item_name, quantity, reason,
      target_doctor_id, target_doctor_name,
      performed_by_user_id, performed_by_role, performed_by_name, meta_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    actionType,
    itemId,
    String(itemName || ""),
    Number(quantity || 0),
    String(reason || ""),
    targetDoctorId,
    String(targetDoctorName || ""),
    performedByUserId,
    String(performedByRole || ""),
    String(performedByName || ""),
    metaJson,
  );
}

function buildReceiptByTransaction(transactionId) {
  const rows = db
    .prepare(
      `
      SELECT
        m.id,
        m.created_at,
        m.quantity,
        m.action_type,
        m.meta_json,
        m.item_id,
        i.item_name,
        i.unit,
        i.stock_scope,
        i.owner_doctor_id
      FROM inventory_movements m
      JOIN inventory i ON i.id = m.item_id
      WHERE json_extract(m.meta_json, '$.transaction_id') = ?
         OR json_extract(m.meta_json, '$.receipt_reference') LIKE ?
      ORDER BY m.created_at ASC, m.id ASC
    `,
    )
    .all(String(transactionId), `%/inventory/receipts/${transactionId}`);

  if (!rows.length) return null;
  const sourceRows = rows.filter((row) => row.action_type === "restock_out");
  const inboundRows = rows.filter((row) => row.action_type === "restock_in");
  const primaryMeta = safeParseJson((sourceRows[0] || inboundRows[0] || rows[0]).meta_json, {});
  const itemRows = sourceRows.length ? sourceRows : inboundRows;
  const items = itemRows.flatMap((row) => {
    const meta = safeParseJson(row.meta_json, {});
    const allocations = Array.isArray(meta.transfer_allocations) ? meta.transfer_allocations : [];
    const pairedInbound = inboundRows.find((inRow) => {
      const inMeta = safeParseJson(inRow.meta_json, {});
      if (meta.fulfilment_item_id && Number(inMeta.fulfilment_item_id) === Number(meta.fulfilment_item_id)) {
        return true;
      }
      if (meta.destination_inventory_id && Number(inRow.item_id) === Number(meta.destination_inventory_id)) {
        return true;
      }
      return Number(inMeta.catalogue_item_id || 0) === Number(meta.catalogue_item_id || row.item_id);
    });
    const destinationId =
      Number(meta.destination_inventory_id || 0) || pairedInbound?.item_id || null;
    const sourceId = Number(meta.source_inventory_id || 0) || row.item_id;
    if (!allocations.length) {
      return [
        {
          item_name: row.item_name,
          catalogue_item_id: Number(meta.catalogue_item_id || row.item_id),
          inventory_id: row.item_id,
          batch_id: null,
          batch_number: null,
          lot_unavailable: true,
          expiry: null,
          is_non_expiring: false,
          quantity: Number(row.quantity ?? 0),
          requested_quantity: Number(meta.requested_quantity ?? row.quantity ?? 0),
          reserved_quantity: Number(meta.reserved_quantity ?? 0),
          picked_quantity: Number(meta.picked_quantity ?? 0),
          fulfilled_quantity: Number(meta.fulfilled_quantity ?? row.quantity ?? 0),
          transferred_quantity: Number(meta.transferred_quantity ?? row.quantity ?? 0),
          unit: meta.unit || row.unit || "unit",
          source_inventory_id: sourceId,
          destination_inventory_id: destinationId,
          reservation_id: meta.reservation_id || null,
          fulfilment_item_id: meta.fulfilment_item_id || null,
          allocation_id: null,
        },
      ];
    }
    return allocations.map((allocation) => {
      const batch = allocation.batch_id
        ? db.prepare("SELECT id, expiry_date, is_non_expiring FROM inventory_batches WHERE id = ?").get(allocation.batch_id)
        : null;
      const lot = allocation.lot_number || allocation.batch_number || null;
      return {
        item_name: row.item_name,
        catalogue_item_id: Number(meta.catalogue_item_id || row.item_id),
        inventory_id: row.item_id,
        batch_id: allocation.batch_id || batch?.id || null,
        batch_number: lot,
        lot_unavailable: !lot,
        expiry: allocation.expiry_date || batch?.expiry_date || null,
        is_non_expiring: Boolean(allocation.is_non_expiring || batch?.is_non_expiring),
        quantity: Number(allocation.quantity ?? 0),
        requested_quantity: Number(meta.requested_quantity ?? 0),
        reserved_quantity: Number(meta.reserved_quantity ?? 0),
        picked_quantity: Number(meta.picked_quantity ?? 0),
        fulfilled_quantity: Number(meta.fulfilled_quantity ?? allocation.quantity ?? 0),
        transferred_quantity: Number(allocation.quantity ?? 0),
        unit: meta.unit || row.unit || "unit",
        source_inventory_id: sourceId,
        destination_inventory_id: destinationId,
        reservation_id: meta.reservation_id || null,
        fulfilment_item_id: meta.fulfilment_item_id || null,
        allocation_id: allocation.id || allocation.allocation_id || null,
      };
    });
  });

  return {
    transaction_id: transactionId,
    title: primaryMeta.historical_dispatch_note ? "Historical bag receipt" : "Stock Transfer Note",
    historical_dispatch_note: primaryMeta.historical_dispatch_note || null,
    date_time: rows[rows.length - 1]?.created_at || rows[0].created_at,
    issued_by_name: primaryMeta.issued_by_name || "",
    received_by_name: primaryMeta.received_by_name || "",
    confirmed_by_name: primaryMeta.confirmed_by_name || "",
    receipt_reference: `/inventory/receipts/${transactionId}`,
    items,
    printed_at: new Date().toISOString(),
  };
}

function normalizeInventoryFolders() {
  const updateInventoryFolder = db.prepare("UPDATE inventory SET folder_id = ? WHERE folder_id = ?");
  const updateStagingFolder = db.prepare("UPDATE inventory_staging SET folder_id = ? WHERE folder_id = ?");
  const deleteFolder = db.prepare("DELETE FROM inventory_folders WHERE id = ?");

  REQUIRED_FOLDERS.forEach((name) => {
    const matches = db
      .prepare(`
        SELECT id, parent_id
        FROM inventory_folders
        WHERE owner_doctor_id IS NULL
          AND name = ?
        ORDER BY CASE WHEN parent_id IS NULL THEN 0 ELSE 1 END, id ASC
      `)
      .all(name);

    if (!matches.length) return;

    const canonicalId = Number(matches[0].id);
    matches.slice(1).forEach((row) => {
      const duplicateId = Number(row.id);
      updateInventoryFolder.run(canonicalId, duplicateId);
      updateStagingFolder.run(canonicalId, duplicateId);
      deleteFolder.run(duplicateId);
    });

    db.prepare(`
      UPDATE inventory
      SET folder_id = ?
      WHERE folder_id IN (
        SELECT id
        FROM inventory_folders
        WHERE owner_doctor_id IS NULL
          AND name = ?
          AND id != ?
      )
    `).run(canonicalId, name, canonicalId);
  });
}

function ensureFolders() {
  normalizeInventoryFolders();

  const insertFolder = db.prepare(`
    INSERT INTO inventory_folders (name, parent_id, owner_doctor_id, updated_at)
    VALUES (?, NULL, NULL, CURRENT_TIMESTAMP)
  `);
  REQUIRED_FOLDERS.forEach((name) => {
    const existing = db.prepare("SELECT id FROM inventory_folders WHERE owner_doctor_id IS NULL AND name = ?").get(name);
    if (!existing) insertFolder.run(name);
  });

  normalizeInventoryFolders();
}

function getFolders() {
  ensureFolders();
  return db
    .prepare(`
      SELECT id, name
      FROM inventory_folders
      WHERE owner_doctor_id IS NULL
        AND name IN (${REQUIRED_FOLDERS.map(() => "?").join(", ")})
      ORDER BY ${inventoryFolderOrderSql("name")}, name ASC
    `)
    .all(...REQUIRED_FOLDERS);
}

function getItems({ stockScope, doctorId = null }) {
  const rows = db
    .prepare(`
      SELECT i.*, f.name AS folder_name
      ,
        (
          SELECT MIN(b.expiry_date)
          FROM inventory_batches b
          WHERE b.item_id = i.id
            AND b.quantity_remaining > 0
            AND b.expiry_date IS NOT NULL
        ) AS nearest_expiry_date,
        (
          SELECT COUNT(*)
          FROM inventory_batches b
          WHERE b.item_id = i.id
            AND b.quantity_remaining > 0
            AND COALESCE(b.is_non_expiring, 0) = 0
            AND (b.expiry_date IS NULL OR TRIM(b.expiry_date) = '')
        ) AS missing_expiry_batches
      FROM inventory i
      LEFT JOIN inventory_folders f ON f.id = i.folder_id
      WHERE i.stock_scope = @stockScope
        AND i.archived_at IS NULL
        AND (
          (@stockScope = 'doctor' AND i.owner_doctor_id = @doctorId)
          OR (@stockScope = 'ocs' AND i.owner_doctor_id IS NULL)
        )
      ORDER BY f.name ASC, i.item_name ASC
    `)
    .all({ stockScope, doctorId });
  return decorateInventoryItems(
    rows.map((row) => ({
      ...row,
      attributes: getInventoryItemAttributes(row),
      quantity: Number(row.quantity || 0),
      minimum_quantity: Number(row.minimum_quantity || 0),
      cost_price: toNumber(row.cost_price, 0),
      selling_price: toNumber(row.selling_price, 0),
      catalogue_expiry_date: row.expiry_date || null,
      clinical_guide: getClinicalGuideForItem(row),
      current_cost_value: roundCurrency(Number(row.quantity || 0) * toNumber(row.cost_price, 0)),
    })),
  );
}

function getBatchesForItem(itemId) {
  const rows = db
    .prepare(`
      SELECT id, quantity_remaining, expiry_date, unit_cost, is_non_expiring, created_at,
        COALESCE(status, 'usable') AS status, COALESCE(row_version, 1) AS row_version,
        quarantined_reason, quarantined_at, quarantined_by_user_id
      FROM inventory_batches
      WHERE item_id = ?
      ORDER BY
        CASE
          WHEN expiry_date IS NOT NULL AND COALESCE(is_non_expiring, 0) = 0 THEN 0
          WHEN COALESCE(is_non_expiring, 0) = 1 THEN 1
          ELSE 2
        END,
        expiry_date ASC,
        id ASC
    `)
    .all(itemId);
  const reservedByBatch = new Map();
  for (const row of rows) {
    reservedByBatch.set(
      Number(row.id),
      Number(
        db
          .prepare(
            `
            SELECT COALESCE(SUM(rb.quantity), 0) AS total
            FROM inventory_reservation_batches rb
            JOIN inventory_reservations r ON r.id = rb.reservation_id
            WHERE rb.batch_id = ? AND r.status = 'active'
          `,
          )
          .get(row.id)?.total || 0,
      ),
    );
  }
  return decorateBatches(
    rows.map((row) => ({
      ...row,
      quantity_remaining: Number(row.quantity_remaining || 0),
      unit_cost: roundCurrency(row.unit_cost),
    })),
    { reservedByBatch },
  );
}

function getDoctors() {
  return db
    .prepare(`
      SELECT id, full_name, specialization
      FROM doctors
      WHERE deleted_at IS NULL
      ORDER BY full_name ASC
    `)
    .all();
}

function findItem(itemId, stockScope, doctorId = null, { includeServices = false } = {}) {
  return db
    .prepare(`
      SELECT *
      FROM inventory
      WHERE id = ?
        AND stock_scope = ?
        AND (? = 1 OR COALESCE(item_kind, 'stock') = 'stock')
        AND (
          (? = 'doctor' AND inventory.owner_doctor_id = ?)
          OR (? = 'ocs' AND inventory.owner_doctor_id IS NULL)
        )
        AND inventory.archived_at IS NULL
    `)
    .get(itemId, stockScope, includeServices ? 1 : 0, stockScope, doctorId, stockScope);
}

function getInventoryQueryContext(req) {
  const selectedDoctorId = Number(req.query.doctorId || 0) || null;
  const doctorContext = String(req.query.context || "my").trim().toLowerCase() === "ocs" ? "ocs" : "my";
  return { selectedDoctorId, doctorContext };
}

function findItemForRequest(req, itemId, { includeServices = false } = {}) {
  const role = req.auth.role;
  const isDoctor = role === "doctor";

  if (isDoctor) {
    const doctorId = Number(req.auth.doctor_id || 0);
    if (!doctorId) return null;
    const { doctorContext } = getInventoryQueryContext(req);
    const stockScope = doctorContext === "ocs" ? "ocs" : "doctor";
    return findItem(itemId, stockScope, stockScope === "doctor" ? doctorId : null, { includeServices });
  }

  if (["admin", "operator"].includes(role)) {
    const { selectedDoctorId } = getInventoryQueryContext(req);
    if (selectedDoctorId) {
      const doctorItem = findItem(itemId, "doctor", selectedDoctorId, { includeServices });
      if (doctorItem) return doctorItem;
    }
    const warehouseItem = findItem(itemId, "ocs", null, { includeServices });
    if (warehouseItem) return warehouseItem;
    return db.prepare(`
      SELECT *
      FROM inventory
      WHERE id = ?
        AND stock_scope = 'doctor'
        AND (? = 1 OR COALESCE(item_kind, 'stock') = 'stock')
        AND archived_at IS NULL
    `).get(itemId, includeServices ? 1 : 0);
  }

  return null;
}

function findEditableCatalogueItemForRequest(req, itemId) {
  const item = db.prepare(`
    SELECT *
    FROM inventory
    WHERE id = ?
      AND archived_at IS NULL
  `).get(itemId);
  if (!item) return null;

  const role = req.auth.role;
  const { selectedDoctorId, doctorContext } = getInventoryQueryContext(req);
  if (role === "doctor") {
    const doctorId = Number(req.auth.doctor_id || 0);
    if (!doctorId) return null;
    if (doctorContext === "ocs") {
      return item.stock_scope === "ocs" && item.owner_doctor_id == null ? item : null;
    }
    return item.stock_scope === "doctor" && Number(item.owner_doctor_id) === doctorId ? item : null;
  }

  if (["admin", "operator"].includes(role)) {
    if (selectedDoctorId) {
      return item.stock_scope === "doctor" && Number(item.owner_doctor_id) === Number(selectedDoctorId)
        ? item
        : null;
    }
    return item.stock_scope === "ocs" && item.owner_doctor_id == null ? item : null;
  }

  return null;
}

function getPayloadFromRequest(req) {
  const { selectedDoctorId, doctorContext } = getInventoryQueryContext(req);
  return getPayload(req, selectedDoctorId, doctorContext);
}

function createBatch(itemId, quantity, expiryDate, unitCost, {
  isNonExpiring = false,
  allowBlank = false,
  supplierName = "",
  receivedDate = null,
  sourceBatchId = null,
} = {}) {
  const expiry = validateReceiptExpiry({
    expiryDate,
    isNonExpiring,
    allowBlank: allowBlank || isNonExpiring,
  });
  const created = db.prepare(`
    INSERT INTO inventory_batches (
      item_id, quantity_remaining, expiry_date, unit_cost, is_non_expiring, supplier_name, received_date,
      source_batch_id
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    itemId,
    quantity,
    expiry.isNonExpiring ? null : expiry.expiryDate,
    roundCurrency(unitCost),
    expiry.isNonExpiring ? 1 : 0,
    String(supplierName || ""),
    receivedDate || null,
    sourceBatchId ? Number(sourceBatchId) : null,
  );
  return Number(created.lastInsertRowid || 0);
}

function allocateRestockBatchesToPositive(itemId, allocations, previousQuantity) {
  // When stock is negative, inbound quantities first close the deficit without creating usable batches.
  let deficit = Math.max(0, 0 - Number(previousQuantity || 0));
  allocations.forEach((allocation) => {
    const inbound = Number(allocation.quantity || 0);
    if (inbound <= 0) return;
    const usedToHealDeficit = Math.min(deficit, inbound);
    deficit -= usedToHealDeficit;
    const batchQty = inbound - usedToHealDeficit;
    if (batchQty > 0) {
      createBatch(itemId, batchQty, allocation.expiry_date, allocation.unit_cost, {
        isNonExpiring: Boolean(allocation.is_non_expiring),
        sourceBatchId: allocation.batch_id,
      });
    }
  });
}

function consumeBatches(itemId, quantity, { includeExpired = false, exceptRequestId = null } = {}) {
  try {
    if (includeExpired) {
      const preview = previewAllocations(itemId, quantity, { includeExpired: true });
      if (!preview.can_fulfil) {
        return { ok: false, allocations: preview.allocations || [], error: "Insufficient unreserved stock." };
      }
      consumeAllocatedBatches(preview.allocations);
      return { ok: true, allocations: preview.allocations };
    }
    const consumed = consumeAvailableFefo(itemId, quantity, { exceptRequestId });
    return { ok: true, allocations: consumed.allocations };
  } catch (error) {
    if (error.status === 409) {
      return { ok: false, allocations: [], error: error.message };
    }
    throw error;
  }
}

function getBatchQuantityTotal(itemId) {
  const row = db
    .prepare(`
      SELECT COALESCE(SUM(quantity_remaining), 0) AS total
      FROM inventory_batches
      WHERE item_id = ?
        AND quantity_remaining > 0
    `)
    .get(itemId);
  return Number(row?.total || 0);
}

/** Deduct stock using FEFO batches; optionally heals missing batch rows when ledger quantity allows. */
function consumeStock(itemId, quantity, options = {}) {
  const amount = Number(quantity || 0);
  if (!Number.isInteger(amount) || amount <= 0) {
    return { ok: false, allocations: [] };
  }

  const healMissingBatches = options.healMissingBatches !== false;
  let batchTotal = getBatchQuantityTotal(itemId);
  if (healMissingBatches && batchTotal < amount) {
    const item = db
      .prepare("SELECT quantity, cost_price, expiry_date FROM inventory WHERE id = ?")
      .get(itemId);
    if (Number(item?.quantity || 0) >= amount) {
      const shortfall = amount - batchTotal;
      createBatch(
        itemId,
        shortfall,
        item?.expiry_date || null,
        toNumber(item?.cost_price, 0),
        { isNonExpiring: !item?.expiry_date, allowBlank: true },
      );
    }
  }

  return consumeBatches(itemId, amount, options);
}

function assertDirectSaleConsultationBillable({ consultationId, patientId, doctorId, dispensedOn }) {
  const consultation = db.prepare(`
    SELECT c.id, c.patient_id, c.doctor_id, date(c.consultation_date) AS consultation_date
    FROM consultations c
    WHERE c.id = ?
      AND c.patient_id = ?
      AND c.doctor_id = ?
      AND c.voided_at IS NULL
  `).get(Number(consultationId || 0), Number(patientId || 0), Number(doctorId || 0));
  if (!consultation) {
    throw Object.assign(new Error("The selected consultation does not belong to this patient and doctor."), {
      status: 400,
      code: "CONSULTATION_SCOPE_MISMATCH",
    });
  }

  const businessDate = String(dispensedOn || "").trim();
  if (businessDate !== String(consultation.consultation_date || "")) {
    throw Object.assign(new Error("The dispensing date must match the selected consultation date."), {
      status: 409,
      code: "DIRECT_SALE_DATE_MISMATCH",
      consultation_date: consultation.consultation_date,
    });
  }
  const cutoverDate = getBillingCutoverDate(db);
  if (cutoverDate && businessDate < cutoverDate) {
    throw Object.assign(new Error(`Direct sales are closed for consultations before ${cutoverDate}.`), {
      status: 409,
      code: "BILLING_CUTOVER_NOT_REACHED",
      cutover_date: cutoverDate,
    });
  }
  if (businessDate > getTodayLocal()) {
    throw Object.assign(new Error("A direct sale cannot be posted for a future consultation date."), {
      status: 400,
      code: "FUTURE_INVENTORY_BUSINESS_DATE",
    });
  }
  const closedDay = db.prepare(
    "SELECT id FROM financial_day_closings WHERE business_date = ?",
  ).get(businessDate);
  if (closedDay) {
    throw Object.assign(new Error(`The finance day for ${businessDate} is closed.`), {
      status: 409,
      code: "FINANCIAL_DAY_CLOSED",
      closing_id: Number(closedDay.id),
    });
  }

  const activeBills = db.prepare(`
    SELECT id, status
    FROM billing
    WHERE consultation_id = ? AND voided_at IS NULL
    ORDER BY id DESC
  `).all(consultation.id);
  const unpaidBill = activeBills.find((bill) => bill.status === "unpaid") || null;
  if (activeBills.length > 0 && !unpaidBill) {
    throw Object.assign(new Error("This consultation is already paid and cannot receive another direct-sale deduction."), {
      status: 409,
      code: "CONSULTATION_NOT_BILLABLE",
    });
  }

  const latestSubmission = db.prepare(`
    SELECT workflow_status
    FROM billing_lite_submissions
    WHERE consultation_id = ? AND reversed_at IS NULL
    ORDER BY id DESC
    LIMIT 1
  `).get(consultation.id);
  if (latestSubmission && latestSubmission.workflow_status !== "needs_doctor") {
    throw Object.assign(new Error("Billing for this consultation is already in progress or issued. Reopen it through the controlled billing correction workflow."), {
      status: 409,
      code: "CONSULTATION_NOT_BILLABLE",
    });
  }

  return { consultation, unpaidBill };
}

function consumeSpecificBatch(itemId, batchId, quantity, { allowExpired = false, requireExpired = false } = {}) {
  const amount = Number(quantity || 0);
  const batch = db.prepare("SELECT * FROM inventory_batches WHERE id = ? AND item_id = ?").get(batchId, itemId);
  if (!batch) {
    return { ok: false, allocations: [], error: "The selected bag lot was not found." };
  }
  const remaining = Number(batch.quantity_remaining || 0);
  if (amount > remaining) {
    return { ok: false, allocations: [], error: `Quantity exceeds the selected lot balance of ${remaining}.` };
  }
  const expired = Boolean(decorateBatches([batch])[0]?.expired);
  if (expired && !allowExpired) {
    return { ok: false, allocations: [], error: "Expired stock cannot be used for sale or ordinary consumption." };
  }
  if (requireExpired && !expired) {
    return { ok: false, allocations: [], error: "Select an expired lot to record expiry." };
  }
  try {
    consumeAllocatedBatches([{ batch_id: Number(batch.id), quantity: amount }]);
    return {
      ok: true,
      allocations: [{
        batch_id: Number(batch.id),
        quantity: amount,
        unit_cost: Number(batch.unit_cost || 0),
        expiry_date: batch.expiry_date || null,
        is_non_expiring: Number(batch.is_non_expiring || 0) === 1,
      }],
    };
  } catch (error) {
    return { ok: false, allocations: [], error: error.message || "Unable to consume the selected lot." };
  }
}

function doctorBagLabel(name) {
  const label = String(name || "").trim();
  return label ? `${label}'s Bag` : "Doctor's Bag";
}

function buildMovementLocationMeta(actionType, meta = {}, context = {}) {
  const existingSource = String(meta.source_location || "").trim();
  const existingDest = String(meta.destination_location || "").trim();
  if (existingSource && existingDest) {
    return { source_location: existingSource, destination_location: existingDest };
  }

  const at = String(actionType || "").toLowerCase();
  const master = "Master Stock";
  const doctorName =
    meta.received_by_name ||
    meta.doctor_name ||
    context.targetDoctorName ||
    context.ownerDoctorName ||
    "";

  if (at === "restock_in" || at === "restock_out") {
    return { source_location: master, destination_location: doctorBagLabel(doctorName) };
  }
  if (at === "sell") {
    return {
      source_location: doctorBagLabel(meta.doctor_name || context.ownerDoctorName),
      destination_location: "Patient Account",
    };
  }
  if (at === "stock_out") {
    const reason = String(meta.stock_out_reason || "").trim();
    const reasonLower = reason.toLowerCase();
    return {
      source_location: doctorBagLabel(meta.doctor_name || context.ownerDoctorName),
      destination_location:
        reasonLower === "sale"
          ? "Patient Account"
          : reason
            ? `Stock Out (${reason})`
            : "Stock Out",
    };
  }
  if (at === "stock_in" || at === "add") {
    return { source_location: "Supplier / Intake", destination_location: master };
  }
  if (at === "remove") {
    return { source_location: master, destination_location: String(meta.reason || "Write-off") };
  }
  return {
    source_location: existingSource || "—",
    destination_location: existingDest || "—",
  };
}

const pendingMovementNotifications = new Map();
let movementNotificationFlushScheduled = false;

function scheduleMovementNotification(itemId, userId) {
  pendingMovementNotifications.set(Number(itemId), userId || null);
  if (movementNotificationFlushScheduled) return;
  movementNotificationFlushScheduled = true;
  queueMicrotask(() => {
    const pending = [...pendingMovementNotifications.entries()];
    pendingMovementNotifications.clear();
    movementNotificationFlushScheduled = false;
    for (const [pendingItemId, pendingUserId] of pending) {
      void maybeNotifyLowStock(pendingItemId, pendingUserId).catch((error) => {
        console.warn("[push] low stock notification failed:", error?.message || error);
      });
      try {
        publishInventoryChange({ itemId: pendingItemId, changedByUserId: pendingUserId });
      } catch (error) {
        console.warn("[inventory] movement publish failed:", error?.message || error);
      }
    }
  });
}

function recordMovement({
  itemId,
  movementType,
  quantity,
  previousQuantity,
  nextQuantity,
  actionType,
  note,
  userId,
  referenceType = "",
  referenceId = null,
  metaJson = "{}",
}) {
  const referenceTypeValue = referenceType == null ? "" : String(referenceType);
  const meta = safeParseJson(metaJson, {});
  const movementItem = db
    .prepare("SELECT item_name, owner_doctor_id FROM inventory WHERE id = ?")
    .get(itemId);
  const locationContext = {};
  if (referenceTypeValue === "doctor" && referenceId) {
    const doctor = db.prepare("SELECT full_name FROM doctors WHERE id = ?").get(referenceId);
    locationContext.targetDoctorName = doctor?.full_name || "";
  }
  if (movementItem?.owner_doctor_id) {
    const ownerDoctor = db
      .prepare("SELECT full_name FROM doctors WHERE id = ?")
      .get(movementItem.owner_doctor_id);
    locationContext.ownerDoctorName = ownerDoctor?.full_name || "";
  }
  const locations = buildMovementLocationMeta(actionType, meta, locationContext);
  const enrichedMeta = { ...meta, ...locations };
  const finalMetaJson = JSON.stringify(enrichedMeta);

  db.prepare(`
    INSERT INTO inventory_movements (
      item_id, movement_type, quantity, previous_quantity, next_quantity, doctor_id,
      recorded_by_user_id, note, action_type, reference_type, reference_id, meta_json
    )
    VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
  `).run(
    itemId,
    movementType,
    quantity,
    previousQuantity,
    nextQuantity,
    userId || null,
    String(note || "").trim(),
    actionType,
    referenceTypeValue,
    referenceId,
    finalMetaJson,
  );

  const inserted = db.prepare("SELECT last_insert_rowid() AS id").get();
  const movementId = Number(inserted?.id || 0);
  const actorName = resolveAuditActor({
    displayName: enrichedMeta.performed_by_name,
    userId: userId || enrichedMeta.performed_by_user_id,
    automated: isAutomatedMovementMeta(enrichedMeta),
    required: true,
  });
  const actorRole = String(enrichedMeta.performed_by_role || "");
  const sourceText = enrichedMeta.source_location || "";
  const destinationText = enrichedMeta.destination_location || "";
  const transferAllocations = Array.isArray(enrichedMeta.transfer_allocations)
    ? enrichedMeta.transfer_allocations
    : [];
  const batchId = String(enrichedMeta.batch_id || (enrichedMeta.allocations || []).map(row => row.batch_id).filter(Boolean).join(",") || "") || (
    transferAllocations.length > 0
      ? transferAllocations.map((allocation, index) => `B${movementId}-${index + 1}`).join(", ")
      : "");

  db.prepare(`
    INSERT INTO inventory_activity_history (
      movement_id, timestamp, actor_user_id, actor_name, actor_role, action_type, item_name,
      quantity, direction, source_text, destination_text, batch_id, meta_json
    )
    VALUES (?, CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    movementId || null,
    userId || null,
    actorName,
    actorRole,
    String(actionType || ""),
    String(movementItem?.item_name || ""),
    Number(quantity || 0),
    String(movementType || ""),
    sourceText,
    destinationText,
    batchId,
    finalMetaJson,
  );

  scheduleMovementNotification(itemId, userId);
  return movementId;
}

function summarize(items, doctorId = null) {
  const valuation = summarizeLocationValuation(items);
  const totalAmount = valuation.known_value;
  const lowStock = items.filter((item) => isAtOrBelowPar(item));
  const outOfStock = items.filter((item) => isOutOfStock(item));
  const nearExpiry = items.filter((item) => item.is_near_expiry);
  const missingExpiry = items.filter((item) => isMissingExpiryItem(item));
  const expired = items.filter((item) => item.has_expired);

  const monthStart = db.prepare("SELECT date('now','+4 hours','start of month') AS d").get().d;
  const monthRows = movementRows(db,{from:monthStart,doctorId});
  const monthlySales = {amount:stockFinancials(monthRows).net_sales_rs};
  const monthlyConsumed = {amount:stockFinancials(doctorId ? monthRows : monthRows.filter(r=>r.stock_scope==='ocs')).total_value_cost_rs};

  const monthlyReplenishments = db
    .prepare(`
      SELECT COALESCE(SUM(m.quantity * m.unit_cost_snapshot), 0) AS amount
      FROM inventory_movements m
      JOIN inventory i ON i.id = m.item_id
      WHERE m.action_type IN ('restock_in', 'add')
        AND strftime('%Y-%m', m.created_at, '+4 hours') = strftime('%Y-%m', 'now', '+4 hours')
        AND (
          (@doctorId IS NULL AND i.stock_scope = 'ocs' AND i.owner_doctor_id IS NULL)
          OR (@doctorId IS NOT NULL AND i.stock_scope = 'doctor' AND i.owner_doctor_id = @doctorId)
        )
    `)
    .get({ doctorId });

  return {
    total_amount_rs: roundCurrency(totalAmount),
    known_value_rs: valuation.known_value,
    valuation_complete: valuation.valuation_complete,
    unpriced_count: valuation.unpriced_count,
    total_amount_consumed_rs: roundCurrency(monthlyConsumed?.amount),
    low_stock_count: lowStock.length,
    out_of_stock_count: outOfStock.length,
    near_expiry_count: nearExpiry.length,
    missing_expiry_count: missingExpiry.length,
    expired_count: expired.length,
    total_monthly_sales_rs: roundCurrency(monthlySales?.amount),
    total_monthly_replenishments_rs: roundCurrency(monthlyReplenishments?.amount),
  };
}

function stripFinancialSummaryFields(summary, role) {
  if (!summary || isWarehouseManager(role) || role === "accountant") {
    return summary;
  }

  const {
    total_monthly_sales_rs: _sales,
    total_monthly_replenishments_rs: _replenishments,
    total_amount_consumed_rs: _consumed,
    ...operational
  } = summary;

  return operational;
}

function getActivityStaffList() {
  return db
    .prepare(`
      SELECT id, full_name, role
      FROM users
      WHERE is_active = 1
        AND role IN ('doctor', 'operator')
      ORDER BY
        CASE role WHEN 'doctor' THEN 1 WHEN 'operator' THEN 2 ELSE 3 END,
        full_name ASC
    `)
    .all();
}

function getInventoryExceptionOwner(businessDate = getTodayLocal()) {
  return db
    .prepare(`
      SELECT
        assignment.business_date,
        assignment.assigned_to_user_id,
        owner.full_name AS assigned_to_name,
        owner.role AS assigned_to_role,
        assignment.assigned_by_user_id,
        assigner.full_name AS assigned_by_name,
        assignment.assigned_at,
        assignment.updated_at
      FROM inventory_exception_assignments assignment
      JOIN users owner ON owner.id = assignment.assigned_to_user_id
      JOIN users assigner ON assigner.id = assignment.assigned_by_user_id
      WHERE assignment.business_date = ?
    `)
    .get(businessDate) || null;
}

function getMovements(role, doctorId = null, activityFilters = {}) {
  const filterUserId = Number(activityFilters.userId || 0);
  const filterActorRole = String(activityFilters.actorRole || "").trim().toLowerCase();
  const dateFrom = String(activityFilters.dateFrom || "").trim();
  const dateTo = String(activityFilters.dateTo || "").trim();
  const rowLimit = isWarehouseManager(role) && (dateFrom || dateTo) ? 2000 : 200;
  const businessDate = movementBusinessDateSql('m');

  const rows = db
    .prepare(`
      SELECT
        m.*, i.item_name, i.stock_scope, i.owner_doctor_id, f.name AS folder_name,
        owner.full_name AS owner_doctor_name, target.full_name AS target_doctor_name,
        recorder.full_name AS recorded_by_name, recorder.username AS recorded_by_username
      FROM inventory_movements m
      JOIN inventory i ON i.id = m.item_id
      LEFT JOIN inventory_folders f ON f.id = i.folder_id
      LEFT JOIN doctors owner ON owner.id = i.owner_doctor_id
      LEFT JOIN doctors target
        ON m.reference_type = 'doctor'
       AND target.id = m.reference_id
      LEFT JOIN users recorder ON recorder.id = m.recorded_by_user_id
      WHERE
        (
          (@role = 'doctor' AND i.stock_scope = 'doctor' AND i.owner_doctor_id = @doctorId)
          OR (@role != 'doctor')
        )
        AND (@dateFrom = '' OR ${businessDate} >= date(@dateFrom))
        AND (@dateTo = '' OR ${businessDate} <= date(@dateTo))
        AND (
          @filterUserId = 0
          OR m.recorded_by_user_id = @filterUserId
        )
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT @rowLimit
    `)
    .all({
      role,
      doctorId,
      dateFrom,
      dateTo,
      filterUserId,
      rowLimit,
    });

  const filtered =
    isWarehouseManager(role) && filterActorRole
      ? rows.filter((row) => {
          let meta = {};
          try {
            meta = JSON.parse(row.meta_json || "{}");
          } catch {
            meta = {};
          }
          if (filterActorRole && String(meta.performed_by_role || "").toLowerCase() !== filterActorRole) {
            return false;
          }
          return true;
        })
      : rows;

  return filtered.map((row) => {
    let meta = {};
    try {
      meta = JSON.parse(row.meta_json || "{}");
    } catch {
      meta = {};
    }
    const locations = buildMovementLocationMeta(row.action_type, meta, {
      targetDoctorName: row.target_doctor_name,
      ownerDoctorName: row.owner_doctor_name,
    });
    const enrichedMeta = { ...meta, ...locations };
    const actorUserId = meta.performed_by_user_id || row.recorded_by_user_id || null;
    const actorName = resolveAuditActor({
      displayName: meta.performed_by_name || row.recorded_by_name || row.recorded_by_username,
      userId: actorUserId,
      automated: isAutomatedMovementMeta(meta) && !actorUserId,
      required: true,
    });
    return {
      ...row,
      meta_json: JSON.stringify({
        ...enrichedMeta,
        performed_by_name: actorName,
      }),
      actor_name: actorName,
      actor_display_name: actorName,
      visible_target_doctor_name: row.target_doctor_name,
    };
  });
}

function movementPeriodSql(movementAlias = "m") {
  const businessDate = movementBusinessDateSql(movementAlias);
  return `(
    (@useRange = 0 AND strftime('%Y-%m', ${businessDate}) = strftime('%Y-%m', 'now', '+4 hours'))
    OR (@useRange = 1 AND ${businessDate} >= date(@dateFrom) AND ${businessDate} <= date(@dateTo))
  )`;
}

function getCompareMetricByDoctor(params, periodSql, whereExtra) {
  return db
    .prepare(
      `
        SELECT
          i.owner_doctor_id AS doctor_id,
          COALESCE(SUM((CASE WHEN m.action_type = 'reversal' THEN -1 ELSE 1 END) * m.quantity * m.unit_cost_snapshot), 0) AS amount,
          COALESCE(SUM((CASE WHEN m.action_type = 'reversal' THEN -1 ELSE 1 END) * m.quantity), 0) AS qty,
          COALESCE(SUM(CASE WHEN COALESCE(m.unit_cost_snapshot, 0) = 0 THEN (CASE WHEN m.action_type = 'reversal' THEN -1 ELSE 1 END) * m.quantity ELSE 0 END), 0) AS unpriced_qty
        FROM inventory_movements m
        JOIN inventory i ON i.id = m.item_id
        WHERE i.stock_scope = 'doctor'
          AND i.owner_doctor_id IS NOT NULL
          AND ${periodSql}
          AND (${whereExtra})
        GROUP BY i.owner_doctor_id
      `,
    )
    .all(params);
}

function indexCompareMetric(rows) {
  const map = new Map();
  for (const row of rows || []) {
    map.set(Number(row.doctor_id), {
      amount: roundCurrency(row.amount),
      qty: Number(row.qty || 0),
      unpriced_qty: Number(row.unpriced_qty || 0),
    });
  }
  return map;
}

function getCompareRows(dateFrom = "", dateTo = "") {
  const from = String(dateFrom || "").trim();
  const to = String(dateTo || "").trim();
  const useRange = Boolean(from && to);
  const periodSql = movementPeriodSql("m");
  const params = {
    useRange: useRange ? 1 : 0,
    dateFrom: from || null,
    dateTo: to || null,
  };

  const restocked = indexCompareMetric(
    getCompareMetricByDoctor(params, periodSql, `m.action_type = 'restock_in' OR (m.action_type = 'reversal' AND json_extract(m.meta_json, '$.original_action_type') = 'restock_in')`),
  );
  const consumedSales = indexCompareMetric(
    getCompareMetricByDoctor(
      params,
      periodSql,
      `
        (
          m.action_type = 'sell'
          AND EXISTS (
            SELECT 1
            FROM consultations c
            JOIN billing b ON b.consultation_id = c.id
            WHERE c.doctor_id = i.owner_doctor_id
              AND b.status IN ('paid', 'unpaid')
              AND (
                c.id = CAST(json_extract(m.meta_json, '$.consultation_id') AS INTEGER)
                OR (
                  m.reference_type = 'appointment'
                  AND c.appointment_id = m.reference_id
                )
              )
          )
        )
        OR (
          m.action_type = 'stock_out'
          AND lower(trim(coalesce(json_extract(m.meta_json, '$.stock_out_reason'), ''))) = 'sale'
        )
        OR (
          m.action_type = 'reversal'
          AND (
            lower(trim(coalesce(json_extract(m.meta_json, '$.original_action_type'), ''))) = 'sell'
            OR (
              lower(trim(coalesce(json_extract(m.meta_json, '$.original_action_type'), ''))) = 'stock_out'
              AND lower(trim(coalesce(json_extract(m.meta_json, '$.stock_out_reason'), ''))) = 'sale'
            )
          )
        )
      `,
    ),
  );
  const consumedWasted = indexCompareMetric(
    getCompareMetricByDoctor(
      params,
      periodSql,
      `
        m.action_type = 'wastage'
        OR (
          m.action_type = 'stock_out'
          AND lower(trim(coalesce(json_extract(m.meta_json, '$.stock_out_reason'), ''))) = 'wasted'
        )
        OR (
          m.action_type = 'reversal'
          AND (
            lower(trim(coalesce(json_extract(m.meta_json, '$.original_action_type'), ''))) = 'wastage'
            OR (
              lower(trim(coalesce(json_extract(m.meta_json, '$.original_action_type'), ''))) = 'stock_out'
              AND lower(trim(coalesce(json_extract(m.meta_json, '$.stock_out_reason'), ''))) = 'wasted'
            )
          )
        )
      `,
    ),
  );
  const consumedExpired = indexCompareMetric(
    getCompareMetricByDoctor(
      params,
      periodSql,
      `
        m.action_type = 'expired'
        OR (
          m.action_type = 'stock_out'
          AND lower(trim(coalesce(json_extract(m.meta_json, '$.stock_out_reason'), ''))) = 'expired'
        )
        OR (
          m.action_type = 'reversal'
          AND (
            lower(trim(coalesce(json_extract(m.meta_json, '$.original_action_type'), ''))) = 'expired'
            OR (
              lower(trim(coalesce(json_extract(m.meta_json, '$.original_action_type'), ''))) = 'stock_out'
              AND lower(trim(coalesce(json_extract(m.meta_json, '$.stock_out_reason'), ''))) = 'expired'
            )
          )
        )
      `,
    ),
  );
  const exceptionalCorrections = indexCompareMetric(
    getCompareMetricByDoctor(
      params,
      periodSql,
      `m.action_type IN ('exceptional_correction', 'correction', 'override') OR (m.action_type = 'reversal' AND json_extract(m.meta_json, '$.original_action_type') IN ('exceptional_correction', 'correction', 'override'))`,
    ),
  );

  const bagOnHandRows = db
    .prepare(
      `
        WITH item_values AS (
          SELECT
            i.id,
            i.owner_doctor_id,
            i.quantity,
            COALESCE(SUM(CASE
              WHEN b.quantity_remaining > 0 AND COALESCE(b.unit_cost, 0) > 0
                THEN b.quantity_remaining * b.unit_cost ELSE 0 END), 0) AS amount,
            COALESCE(SUM(CASE
              WHEN b.quantity_remaining > 0 AND COALESCE(b.unit_cost, 0) <= 0
                THEN b.quantity_remaining ELSE 0 END), 0) AS unpriced_batch_qty,
            COALESCE(SUM(CASE WHEN b.quantity_remaining > 0 THEN b.quantity_remaining ELSE 0 END), 0) AS batch_qty
          FROM inventory i
          LEFT JOIN inventory_batches b ON b.item_id = i.id AND b.quantity_remaining > 0
          WHERE i.stock_scope = 'doctor'
            AND i.owner_doctor_id IS NOT NULL
            AND i.archived_at IS NULL
          GROUP BY i.id
        )
        SELECT
          owner_doctor_id AS doctor_id,
          COALESCE(SUM(quantity), 0) AS qty,
          COALESCE(SUM(amount), 0) AS amount,
          COALESCE(SUM(unpriced_batch_qty + MAX(0, quantity - batch_qty)), 0) AS unpriced_qty
        FROM item_values
        GROUP BY owner_doctor_id
      `,
    )
    .all();
  const bagOnHand = indexCompareMetric(bagOnHandRows);

  const emptyMetric = { amount: 0, qty: 0, unpriced_qty: 0 };

  return db
    .prepare(
      `
        SELECT id AS doctor_id, full_name AS doctor_name
        FROM doctors
        WHERE deleted_at IS NULL
        ORDER BY full_name ASC
      `,
    )
    .all()
    .map((row) => {
      const doctorId = Number(row.doctor_id);
      const restock = restocked.get(doctorId) || emptyMetric;
      const sales = consumedSales.get(doctorId) || emptyMetric;
      const wasted = consumedWasted.get(doctorId) || emptyMetric;
      const expired = consumedExpired.get(doctorId) || emptyMetric;
      const exceptional = exceptionalCorrections.get(doctorId) || emptyMetric;
      const onHand = bagOnHand.get(doctorId) || emptyMetric;
      const remainingInBag = roundCurrency(restock.amount - sales.amount - wasted.amount - expired.amount);
      const periodWorkflowQty =
        restock.qty + sales.qty + wasted.qty + expired.qty + exceptional.qty;
      return {
        doctor_id: doctorId,
        doctor_name: row.doctor_name,
        total_restocked: restock.amount,
        total_restocked_qty: restock.qty,
        consumed_sales: sales.amount,
        consumed_sales_qty: sales.qty,
        consumed_wasted: wasted.amount,
        consumed_wasted_qty: wasted.qty,
        consumed_expired: expired.amount,
        consumed_expired_qty: expired.qty,
        exceptional_correction_qty: exceptional.qty,
        exceptional_correction_value: exceptional.amount,
        remaining_in_bag: remainingInBag,
        bag_on_hand: onHand.amount,
        bag_on_hand_qty: onHand.qty,
        unpriced_qty: restock.unpriced_qty + sales.unpriced_qty + wasted.unpriced_qty + expired.unpriced_qty + onHand.unpriced_qty,
        variance_rs: roundCurrency(onHand.amount - remainingInBag),
        has_period_workflow: periodWorkflowQty > 0,
        period_note:
          periodWorkflowQty > 0
            ? ""
            : onHand.qty > 0
              ? "No restock, use, waste, or correction recorded in this period."
              : "No bag workflow movements in this period.",
      };
    });
}

function getDoctorConsumptionRecord(doctorId) {
  const periods = [
    { id: "week", label: "This Week", startSql: "date('now', '+4 hours', 'weekday 1', '-7 days')" },
    { id: "month", label: "This Month", startSql: "date('now', '+4 hours', 'start of month')" },
    { id: "ytd", label: "Year to Date", startSql: "date('now', '+4 hours', 'start of year')" },
  ];

  return periods.map((period) => {
    const patientVolumeRow = db
      .prepare(`
        SELECT COUNT(DISTINCT c.patient_id) AS patient_volume
        FROM consultations c
        WHERE c.doctor_id = ?
          AND c.consultation_date BETWEEN ${period.startSql} AND date('now')
      `)
      .get(doctorId);

    const stockConsumptionRow = db
      .prepare(`
        SELECT COALESCE(SUM(
          (CASE WHEN m.action_type = 'reversal' THEN -1 ELSE 1 END)
          * m.quantity * m.unit_cost_snapshot
        ), 0) AS stock_consumption
        FROM inventory_movements m
        JOIN inventory i ON i.id = m.item_id
        WHERE i.stock_scope = 'doctor'
          AND i.owner_doctor_id = ?
          AND (
            m.movement_type = 'out'
            OR (m.action_type = 'reversal' AND json_extract(m.meta_json, '$.original_action_type') IN ('sell', 'stock_out', 'wastage', 'expired'))
          )
          AND ${movementBusinessDateSql("m")} BETWEEN ${period.startSql} AND date('now', '+4 hours')
      `)
      .get(doctorId);

    return {
      period: period.label,
      period_key: period.id,
      patient_volume: Number(patientVolumeRow?.patient_volume || 0),
      stock_consumption_rs: roundCurrency(stockConsumptionRow?.stock_consumption || 0),
    };
  });
}

function getBagPricingSummary() {
  const rows = db
    .prepare(
      `
        WITH lot_values AS (
          SELECT
            i.id,
            i.owner_doctor_id,
            LOWER(TRIM(i.item_name)) AS product_key,
            i.quantity,
            COALESCE(SUM(CASE
              WHEN b.quantity_remaining > 0 AND COALESCE(b.unit_cost, 0) <= 0
                THEN b.quantity_remaining ELSE 0 END), 0) AS unpriced_batch_qty,
            COALESCE(SUM(CASE WHEN b.quantity_remaining > 0 THEN b.quantity_remaining ELSE 0 END), 0) AS batch_qty
          FROM inventory i
          LEFT JOIN inventory_batches b ON b.item_id = i.id AND b.quantity_remaining > 0
          WHERE i.stock_scope = 'doctor'
            AND i.owner_doctor_id IS NOT NULL
            AND i.archived_at IS NULL
          GROUP BY i.id
        )
        SELECT
          owner_doctor_id,
          id,
          quantity,
          product_key,
          unpriced_batch_qty + MAX(0, quantity - batch_qty) AS unpriced_qty
        FROM lot_values
      `,
    )
    .all();
  const unpricedRows = rows.filter((row) => Number(row.unpriced_qty || 0) > 0);
  const uniqueProducts = new Set(unpricedRows.map((row) => row.product_key).filter(Boolean));
  const affectedBags = new Set(unpricedRows.map((row) => Number(row.owner_doctor_id)));
  const valuationComplete = uniqueProducts.size === 0;
  return {
    unpriced_catalogue_items: uniqueProducts.size,
    unpriced_bag_item_instances: unpricedRows.length,
    affected_doctor_bags: affectedBags.size,
    unpriced_product_keys: [...uniqueProducts],
    valuation_complete: valuationComplete,
  };
}

function omitItemLots(items) {
  return (items || []).map((item) => {
    if (!item || item.lots === undefined) return item;
    const { lots, ...rest } = item;
    return rest;
  });
}

function warehouseTasks(activeItems) {
  const deliveries = db.prepare(`
    SELECT s.id, s.supplier, s.delivery_note
    FROM inventory_shipments s
    WHERE EXISTS (SELECT 1 FROM inventory_staging line WHERE line.shipment_id = s.id AND line.status = 'pending')
    ORDER BY s.imported_at, s.id
  `).all();
  const counts = listStocktakeSessions({ includeHistory: false })
    .filter((session) => ["draft", "in_progress", "recount_required"].includes(session.status))
    .map(({ id, folder_name, status, conflict_count }) => ({ id, folder_name, status, conflict_count }));
  const expiry = activeItems.filter(isMissingExpiryItem).flatMap((stock) => {
    const { id, item_name, unbatched_quantity, row_version } = stock;
    const item = { id, item_name, unbatched_quantity, row_version };
    const tasks = stock.lots.filter((lot) => lot.quantity_remaining > 0 && lot.missing_expiry)
      .map(({ id, quantity_remaining, unit_cost, row_version }) => ({
        item, batch: { id, quantity_remaining, unit_cost, row_version, missing_expiry: true },
      }));
    if (unbatched_quantity > 0) tasks.push({ item, batch: null });
    return tasks;
  });
  return { deliveries, counts, expiry };
}

function getPayload(req, selectedDoctorId = null, doctorContext = "my") {
  ensureInfrastructure();
  const role = req.auth.role;
  const requestedView = String(req.query.view || "full").trim().toLowerCase();
  const workspaceView = ["stock", "shipments", "count", "bags", "queues"].includes(requestedView)
    ? requestedView
    : "full";
  const includeStockRows = !isWarehouseManager(role) || ["full", "stock", "count"].includes(workspaceView);
  const doctorId = role === "doctor" ? Number(req.auth.doctor_id || 0) : null;
  const folders = getFolders();
  const ocsStock = getItems({ stockScope: "ocs" });
  const myStock = doctorId ? getItems({ stockScope: "doctor", doctorId }) : [];
  const selectedDoctorStock =
    (role === "admin" || role === "operator") && selectedDoctorId
      ? getItems({ stockScope: "doctor", doctorId: selectedDoctorId })
      : [];
  const contextDoctorId = selectedDoctorId && (role === "admin" || role === "operator") ? Number(selectedDoctorId) : null;
  const doctorViewIsOcs = role === "doctor" && doctorContext === "ocs";
  const activeItems = doctorId
    ? doctorViewIsOcs
      ? ocsStock
      : myStock
    : contextDoctorId
      ? selectedDoctorStock
      : ocsStock;
  const summaryDoctorId = doctorId && !doctorViewIsOcs ? doctorId : contextDoctorId || null;

  const activityDateFrom = String(req.query.dateFrom || "").trim();
  const activityDateTo = String(req.query.dateTo || "").trim();
  const rawSummary = summarize(activeItems, summaryDoctorId);
  const selectedDoctorName = contextDoctorId
    ? db.prepare("SELECT full_name FROM doctors WHERE id = ?").get(contextDoctorId)?.full_name || ""
    : "";
  const locationMeta = locationDisplayMeta({
    isBag: Boolean(contextDoctorId || (doctorId && !doctorViewIsOcs)),
    doctorName: selectedDoctorName || (doctorId ? req.auth?.full_name : ""),
  });
  if (doctorId && !doctorViewIsOcs) {
    locationMeta.location_heading = "My bag";
  }
  const warehouseManager = isWarehouseManager(role);
  const includeShipments = workspaceView === "full" || workspaceView === "shipments";
  const includeStocktakes = workspaceView === "full" || workspaceView === "count";
  const includeBagReporting = workspaceView === "full" || workspaceView === "bags";
  const includeActivity = workspaceView === "full" || workspaceView === "stock" || workspaceView === "bags";
  const doctors = warehouseManager ? getDoctors() : [];
  const shipments = warehouseManager && includeShipments
    ? workspaceView === "shipments"
      ? listShipments({ historyLimit: 6, lightweightHistory: true })
      : listShipments()
    : [];
  const stocktakeSessions = warehouseManager && includeStocktakes ? listStocktakeSessions() : [];
  const compareRows = warehouseManager && includeBagReporting ? getCompareRows(activityDateFrom, activityDateTo) : [];
  const shipmentStats = warehouseManager ? shipmentQueueStatsFromDatabase() : null;
  const stocktakeStats = warehouseManager ? stocktakeQueueStatsFromDatabase() : null;
  const bagValue = compareRows.reduce((sum, row) => sum + Number(row.bag_on_hand || 0), 0);
  const bagPricing = warehouseManager && includeBagReporting ? getBagPricingSummary() : null;
  const periodExceptions = compareRows.reduce(
    (sum, row) => sum + Number(row.exceptional_correction_qty || 0),
    0,
  );
  const periodMovements = compareRows.filter((row) => row.has_period_workflow).length;

  return {
    folders,
    ocs_stock: includeStockRows ? omitItemLots(ocsStock) : [],
    my_stock: omitItemLots(myStock),
    selected_doctor_stock: includeStockRows ? omitItemLots(selectedDoctorStock) : [],
    doctors,
    summary: stripFinancialSummaryFields(rawSummary, role),
    tab_summaries: warehouseManager
      ? {
          stock: {
            ...locationMeta,
            warehouse_value: rawSummary.known_value_rs,
            stock_value: rawSummary.known_value_rs,
            valuation_complete: Boolean(rawSummary.valuation_complete),
            unpriced_count: Number(rawSummary.unpriced_count || 0),
            low_stock: Number(rawSummary.low_stock_count || 0),
            out_of_stock: Number(rawSummary.out_of_stock_count || 0),
            near_expiry: Number(rawSummary.near_expiry_count || 0),
            missing_expiry: Number(rawSummary.missing_expiry_count || 0),
            expired: Number(rawSummary.expired_count || 0),
            reconciliation_required: countReconciliationRequired(contextDoctorId),
          },
          shipments: shipmentStats,
          count: stocktakeStats,
          bags: {
            doctor_bags: compareRows.filter((row) => Number(row.bag_on_hand_qty || 0) > 0).length,
            total_bag_value: roundCurrency(bagValue),
            valuation_complete: Boolean(bagPricing?.valuation_complete),
            unpriced_catalogue_items: Number(bagPricing?.unpriced_catalogue_items || 0),
            unpriced_bag_item_instances: Number(bagPricing?.unpriced_bag_item_instances || 0),
            affected_doctor_bags: Number(bagPricing?.affected_doctor_bags || 0),
            unpriced_product_keys: Array.isArray(bagPricing?.unpriced_product_keys)
              ? bagPricing.unpriced_product_keys
              : [],
            unpriced_items: Number(bagPricing?.unpriced_catalogue_items || 0),
            period_movements: periodMovements,
            period_exceptions: periodExceptions,
          },
        }
      : null,
    doctor_metrics: doctorId ? computeDoctorInventoryMetrics(myStock, ocsStock) : null,
    low_stock_items: omitItemLots(activeItems.filter((item) => isAtOrBelowPar(item))),
    near_expiry_items: omitItemLots(activeItems.filter((item) => item.is_near_expiry)),
    missing_expiry_items: omitItemLots(activeItems.filter((item) => isMissingExpiryItem(item))),
    expired_items: omitItemLots(activeItems.filter((item) => item.has_expired)),
    movements: includeActivity || !warehouseManager
      ? getMovements(role, doctorId, {
          userId: req.query.activityUserId,
          actorRole: req.query.activityRole,
          dateFrom: activityDateFrom,
          dateTo: activityDateTo,
        })
      : [],
    activity_staff: warehouseManager && includeActivity ? getActivityStaffList() : [],
    staging: warehouseManager && includeShipments
      ? db
          .prepare(
            `
      SELECT s.*, f.name AS folder_name
      FROM inventory_staging s
      LEFT JOIN inventory_folders f ON f.id = s.folder_id
      ORDER BY s.created_at DESC, s.id DESC
      LIMIT 200
    `,
          )
          .all()
      : [],
    shipments,
    incoming_shipments: shipments.filter((row) => row.in_incoming_queue),
    stocktake_sessions: stocktakeSessions,
    ...(warehouseManager && workspaceView === "queues" ? { warehouse_tasks: warehouseTasks(activeItems) } : {}),
    emergency_restock_enabled: role === "doctor" ? isDoctorEmergencyRestockEnabled() : false,
    compare_rows: compareRows,
    my_consumption_rows: doctorId ? getDoctorConsumptionRecord(doctorId) : [],
  };
}

function buildActivityHistoryFilter(query = {}) {
  const userId = Number(query.userId || 0);
  const actionValues = String(query.actions || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const search = String(query.search || "").trim();
  const dateFrom = String(query.dateFrom || "").trim();
  const dateTo = String(query.dateTo || "").trim();
  const movementMeta = "CASE WHEN json_valid(m.meta_json) THEN m.meta_json ELSE '{}' END";
  const businessDate = `CASE
    WHEN lower(m.action_type) = 'stock_out'
      AND lower(COALESCE(json_extract(${movementMeta}, '$.stock_out_reason'), '')) = 'sale'
    THEN COALESCE(${movementBusinessDateSql("m")}, date(h.timestamp, '+4 hours'))
    WHEN lower(m.action_type) = 'reversal'
    THEN COALESCE(${movementBusinessDateSql("m")}, date(h.timestamp, '+4 hours'))
    ELSE date(h.timestamp, '+4 hours')
  END`;

  const where = ["1 = 1"];
  const params = {
    userId,
    search: `%${search}%`,
    dateFrom: dateFrom || null,
    dateTo: dateTo || null,
  };

  if (userId) {
    where.push("h.actor_user_id = @userId");
  }
  if (search) {
    where.push("(h.item_name LIKE @search OR h.actor_name LIKE @search OR h.source_text LIKE @search OR h.destination_text LIKE @search)");
  }
  if (dateFrom) {
    where.push(`${businessDate} >= date(@dateFrom)`);
  }
  if (dateTo) {
    where.push(`${businessDate} <= date(@dateTo)`);
  }
  if (actionValues.length) {
    const expandedActions = [...new Set(actionValues.flatMap((action) => {
      if (action === "restock") return ["restock_in", "restock_out", "restock"];
      if (action === "adjustment") return ["adjustment", "override"];
      if (action === "correction") {
        return ["exceptional_correction", "correction", "adjustment", "override"];
      }
      return [action];
    }))];
    const includeLoss = actionValues.includes("wastage");
    const includeSale = actionValues.includes("sell");
    where.push(`(h.action_type IN (${expandedActions.map((_, index) => `@action${index}`).join(", ")})
      ${includeLoss ? "OR (h.action_type = 'stock_out' AND lower(json_extract(h.meta_json, '$.stock_out_reason')) IN ('wasted', 'expired'))" : ""}
      ${includeLoss ? "OR (m.action_type = 'reversal' AND json_extract(m.meta_json, '$.original_action_type') IN ('wastage', 'expired'))" : ""}
      ${includeSale ? "OR (m.action_type = 'reversal' AND json_extract(m.meta_json, '$.original_action_type') = 'sell')" : ""}
      ${includeSale ? "OR (h.action_type = 'stock_out' AND lower(json_extract(h.meta_json, '$.stock_out_reason')) = 'sale')" : ""})`);
    expandedActions.forEach((action, index) => {
      params[`action${index}`] = action;
    });
  }

  return {
    whereSql: where.join(" AND "),
    params,
  };
}

function escapeCsvValue(value) {
  const normalized = String(value ?? "");
  return `"${normalized.replace(/"/g, '""')}"`;
}

function calculateEventValue(row) {
  const quantity = Math.abs(Number(row.quantity || 0));
  const actionType = financialAction(row);
  const cost = Number(row.cost_price || 0);
  const sell = Number(row.selling_price || 0);
  const sign = (row.movement_action_type || row.action_type) === "reversal" ? -1 : 1;
  if (actionType === "sell") return roundCurrency(sign * quantity * sell);
  return roundCurrency(sign * quantity * cost);
}

function buildConsolidatedActivity(rows) {
  const grouped = new Map();
  const passthrough = [];

  rows.forEach((row) => {
    const meta = safeParseJson(row.meta_json, {});
    const transactionId = String(meta.transaction_id || "").trim();
    const actionType = String(row.action_type || "").toLowerCase();
    if (!transactionId || (actionType !== "restock_in" && actionType !== "restock_out")) {
      passthrough.push({
        ...row,
        action_type: actionType,
        quantity: Math.abs(Number(row.quantity || 0)),
        value_rs: calculateEventValue(row),
        transaction_id: transactionId || null,
      });
      return;
    }

    const existing = grouped.get(transactionId) || {
      id: `tx-${transactionId}`,
      timestamp: row.timestamp,
      actor_user_id: row.actor_user_id,
      actor_name: row.actor_name,
      actor_role: row.actor_role,
      action_type: "restock",
      item_name: "",
      quantity: 0,
      direction: "transfer",
      source_text: "OCS Master",
      destination_text: String(meta.received_by_name || row.destination_text || ""),
      batch_id: "",
      meta_json: JSON.stringify({ transaction_id: transactionId }),
      transaction_id: transactionId,
      value_rs: 0,
      _itemNames: new Set(),
      _batchParts: new Set(),
    };

    existing.timestamp = existing.timestamp > row.timestamp ? existing.timestamp : row.timestamp;
    existing.actor_user_id = existing.actor_user_id || row.actor_user_id;
    existing.actor_name = existing.actor_name || row.actor_name;
    existing.actor_role = existing.actor_role || row.actor_role;
    existing.destination_text = existing.destination_text || String(meta.received_by_name || row.destination_text || "");
    if (actionType === "restock_out") {
      existing.quantity += Math.abs(Number(row.quantity || 0));
      existing.value_rs += calculateEventValue(row);
      existing._hasWarehouseOut = true;
    }
    if (actionType === "restock_in") {
      existing._inboundQty = (existing._inboundQty || 0) + Math.abs(Number(row.quantity || 0));
    }
    if (row.item_name) existing._itemNames.add(row.item_name);
    String(row.batch_id || "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
      .forEach((part) => existing._batchParts.add(part));

    grouped.set(transactionId, existing);
  });

  const consolidated = [
    ...passthrough,
    ...Array.from(grouped.values()).map((entry) => {
      const itemNames = Array.from(entry._itemNames);
      const quantity = entry._hasWarehouseOut
        ? Number(entry.quantity || 0)
        : Number(entry._inboundQty || entry.quantity || 0);
      const {
        _itemNames,
        _batchParts,
        _inboundQty,
        _hasWarehouseOut,
        ...rest
      } = entry;
      void _itemNames;
      void _batchParts;
      void _inboundQty;
      void _hasWarehouseOut;
      return {
        ...rest,
        quantity,
        item_name: itemNames.length <= 1 ? (itemNames[0] || "-") : `${itemNames.length} items`,
        batch_id: Array.from(entry._batchParts).join(", "),
        value_rs: roundCurrency(entry.value_rs || 0),
      };
    }),
  ]
    .sort((a, b) => {
      const at = new Date(a.timestamp).getTime();
      const bt = new Date(b.timestamp).getTime();
      if (at !== bt) return bt - at;
      return String(b.id).localeCompare(String(a.id));
    });

  return consolidated;
}

function enrichActivityRow(row) {
  const meta = typeof row.meta_json === "string" ? safeParseJson(row.meta_json, {}) : (row.meta_json || {});
  const requestId = meta.request_id || meta.restock_request_id || null;
  const transactionId = row.transaction_id || meta.transaction_id || null;
  const resultingBalance =
    row.next_quantity == null || row.next_quantity === ""
      ? (meta.next_quantity == null ? null : Number(meta.next_quantity))
      : Number(row.next_quantity);
  const allocationExpiries = [...new Set((meta.allocations || []).map(a => a.expiry_date).filter(Boolean))];
  const expiry = meta.expiry_date || meta.batch_expiry || (allocationExpiries.length === 1 ? allocationExpiries[0] : null);
  const reason = String(meta.stock_out_note || meta.note || row.movement_note || "").trim();
  const legacy =
    Boolean(meta.legacy_unknown_lot || meta.source_identity_unavailable || meta.legacy_data_unavailable) ||
    (!String(row.batch_id || "").trim() && String(row.action_type || "").includes("stock_out"));
  const movementId = Number(row.movement_id || 0);
  const writeOff = ["remove", "wastage"].includes(String(row.movement_action_type || row.action_type || "").toLowerCase());
  const allocationEvidence = writeOff && movementId
    ? db.prepare(`
        SELECT COUNT(*) AS rows, COALESCE(SUM(quantity), 0) AS quantity
        FROM inventory_movement_allocations
        WHERE movement_id = ?
      `).get(movementId)
    : null;
  const hasCompleteAllocationEvidence = Boolean(
    allocationEvidence &&
    Number(allocationEvidence.rows || 0) > 0 &&
    Number(allocationEvidence.quantity || 0) === Math.abs(Number(row.quantity || 0)),
  );
  const reversedWriteOff = writeOff && movementId
    ? Boolean(db.prepare(`
        SELECT 1 FROM inventory_movements
        WHERE action_type = 'reversal'
          AND CAST(json_extract(meta_json, '$.reversed_movement_id') AS INTEGER) = ?
        LIMIT 1
      `).get(movementId))
    : false;
  return {
    ...row,
    billing_id: Number(safeParseJson(row.current_meta_json || row.meta_json, {}).billing_id || 0) || null,
    billing_status: safeParseJson(row.current_meta_json || row.meta_json, {}).billing_status || null,
    request_id: requestId ? Number(requestId) || requestId : null,
    receipt_number: transactionId || null,
    resulting_balance: Number.isFinite(resultingBalance) ? resultingBalance : null,
    signed_quantity: signedMovementQuantity({
      ...row,
      previous_quantity: row.previous_quantity,
      next_quantity: Number.isFinite(resultingBalance) ? resultingBalance : row.next_quantity,
    }),
    expiry_date: expiry || null,
    reason_note: reason,
    legacy_data_unavailable: Boolean(legacy && !String(row.batch_id || "").trim()),
    write_off_reversible: Boolean(writeOff && movementId && hasCompleteAllocationEvidence && !reversedWriteOff),
    write_off_reversed: reversedWriteOff,
  };
}

function paginateConsolidated(consolidated, { page = 1, limit = 50 } = {}) {
  const total = consolidated.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const offset = (safePage - 1) * limit;
  return {
    page: safePage,
    limit,
    total,
    totalPages,
    rows: consolidated.slice(offset, offset + limit),
  };
}

function computeActivityAnalytics(consolidated, rawRows) {
  const totalTransactions = consolidated.length;
  let totalUnitsMoved = 0;
  let totalCostValue = 0;
  let wastageUnits = 0;
  let wastageValue = 0;
  const actorCounts = new Map();

  consolidated.forEach((row) => {
    const action = financialAction(row);
    const units = Math.abs(Number(row.quantity || 0));
    totalUnitsMoved += units;
    if (action === "wastage") {
      wastageUnits += units;
      wastageValue += Number(row.value_rs || 0);
    } else if (action === "sell") {
      // Sell value is selling price; cost contribution computed below
    }

    const actorName = String(row.actor_name || "").trim();
    const meta = safeParseJson(row.meta_json, {});
    const isSystem =
      !row.actor_user_id
      || actorName === SYSTEM_ACTOR_LABEL
      || actorName.toLowerCase() === "system"
      || isAutomatedMovementMeta(meta)
      || actorName === LEGACY_STAFF_LABEL
      || !actorName;
    if (isSystem) return;
    const actorKey = `${row.actor_user_id}|${actorName}|${row.actor_role || "staff"}`;
    const previous = actorCounts.get(actorKey) || {
      actor_user_id: row.actor_user_id || null,
      name: actorName,
      role: row.actor_role || "staff",
      count: 0,
    };
    previous.count += 1;
    actorCounts.set(actorKey, previous);
  });

  const finances = stockFinancials(rawRows);
  wastageUnits = finances.wastage_units;
  wastageValue = finances.wastage_value_rs;
  totalCostValue = finances.total_value_cost_rs;
  const grossMarginPct = finances.gross_margin_pct;
  const wastagePct = totalUnitsMoved > 0 ? (wastageUnits / totalUnitsMoved) * 100 : 0;
  const ranked = Array.from(actorCounts.values()).sort((a, b) => b.count - a.count);
  const topPerformer = ranked[0] || null;

  return {
    ...finances,
    total_transactions: totalTransactions,
    total_units_moved: totalUnitsMoved,
    total_value_cost_rs: roundCurrency(totalCostValue),
    gross_margin_pct: grossMarginPct === null ? null : Number(grossMarginPct.toFixed(2)),
    wastage_value_rs: roundCurrency(wastageValue),
    wastage_pct: Number(wastagePct.toFixed(2)),
    top_performer: topPerformer,
    no_human_activity: !topPerformer,
  };
}

router.get("/", (req, res) => {
  const selectedDoctorId = Number(req.query.doctorId || 0) || null;
  const doctorContext = String(req.query.context || "my").trim().toLowerCase() === "ocs" ? "ocs" : "my";
  const payload = getPayload(req, selectedDoctorId, doctorContext);

  res.json(payload);
});

router.patch("/exception-owner", (req, res) => {
  ensureInfrastructure();
  if (!isWarehouseManager(req.auth.role)) {
    return res.status(403).json({ error: "Only operators or administrators can assign the daily inventory exception owner." });
  }
  const assignedToUserId = Number(req.body?.assigned_to_user_id || 0);
  if (!Number.isInteger(assignedToUserId) || assignedToUserId <= 0) {
    return res.status(400).json({ error: "Select an active operator or administrator." });
  }
  const owner = db
    .prepare(`
      SELECT id, full_name, role
      FROM users
      WHERE id = ?
        AND is_active = 1
        AND deleted_at IS NULL
        AND role IN ('admin', 'operator')
    `)
    .get(assignedToUserId);
  if (!owner) {
    return res.status(400).json({ error: "The selected inventory exception owner is not active or authorised." });
  }
  const businessDate = getTodayLocal();
  db.prepare(`
    INSERT INTO inventory_exception_assignments (
      business_date, assigned_to_user_id, assigned_by_user_id, assigned_at, updated_at
    ) VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT(business_date) DO UPDATE SET
      assigned_to_user_id = excluded.assigned_to_user_id,
      assigned_by_user_id = excluded.assigned_by_user_id,
      updated_at = CURRENT_TIMESTAMP
  `).run(businessDate, owner.id, req.auth.id);
  recordAudit({
    actionType: "exception_owner_assigned",
    reason: `Daily inventory exception owner assigned for ${businessDate}`,
    performedByUserId: req.auth.id,
    performedByRole: req.auth.role,
    performedByName: req.auth.full_name || req.auth.username || "Staff",
    metaJson: JSON.stringify({
      business_date: businessDate,
      assigned_to_user_id: owner.id,
      assigned_to_name: owner.full_name,
      assigned_to_role: owner.role,
    }),
  });
  publishInventoryResyncBroadcast({ reason: "exception_owner_assigned" });
  return res.json({
    data_quality_owner: getInventoryExceptionOwner(businessDate),
  });
});

router.get("/receipts/:transactionId", (req, res) => {
  const transactionId = String(req.params.transactionId || "").trim();
  if (!transactionId) {
    return res.status(400).json({ error: "Transaction ID is required." });
  }
  const receipt = buildReceiptByTransaction(transactionId);
  if (!receipt) {
    return res.status(404).json({ error: "Receipt not found for this transaction." });
  }
  if (req.auth.role === "doctor") {
    const doctorId = Number(req.auth.doctor_id || 0);
    if (!doctorId || !doctorMayViewReceipt(transactionId, doctorId)) {
      return res.status(403).json({ error: "You can only view receipts for your own stock transfers." });
    }
  } else if (!isWarehouseManager(req.auth.role)) {
    return res.status(403).json({ error: "Not authorised to view inventory receipts." });
  }
  res.json(receipt);
});

router.get("/activity-history", (req, res) => {
  ensureInfrastructure();
  const role = String(req.auth?.role || "").toLowerCase();
  const isDoctorViewer = role === "doctor";
  if (isDoctorViewer && !req.auth.doctor_id) {
    return res.status(403).json({ error: "Doctor bag is not linked to this account." });
  }
  const page = Math.max(1, Number(req.query.page || 1));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
  const query = isDoctorViewer ? { ...req.query, userId: undefined } : req.query;
  const { whereSql, params } = buildActivityHistoryFilter(query);
  const doctorScopeSql =
    isDoctorViewer
      ? " AND EXISTS (SELECT 1 FROM inventory inv WHERE inv.id = m.item_id AND inv.stock_scope = 'doctor' AND inv.owner_doctor_id = @doctorBagId)"
      : "";
  const scopedParams = {
    ...params,
    doctorBagId: isDoctorViewer ? Number(req.auth.doctor_id) : null,
  };
  const rawRows = db
    .prepare(`
      SELECT h.*, m.item_id AS movement_item_id, m.previous_quantity, m.next_quantity, m.note AS movement_note,
        m.unit_cost_snapshot AS cost_price, m.unit_price_snapshot AS selling_price, m.valuation_basis,
        m.action_type AS movement_action_type, m.meta_json AS current_meta_json
      FROM inventory_activity_history h
      LEFT JOIN inventory_movements m ON m.id = h.movement_id
      LEFT JOIN inventory i ON i.id = m.item_id
      WHERE ${whereSql}${doctorScopeSql}
      ORDER BY h.timestamp DESC, h.id DESC
    `)
    .all(scopedParams);
  const consolidated = buildConsolidatedActivity(rawRows).map(enrichActivityRow);
  const paginated = paginateConsolidated(consolidated, { page, limit });
  const analytics = computeActivityAnalytics(consolidated, rawRows);
  const netValueRs = roundCurrency(consolidated.reduce((sum, row) => sum + Number(row.value_rs || 0), 0));

  const actors = isDoctorViewer
    ? []
    : db
        .prepare(`
      SELECT actor_user_id,
        MAX(NULLIF(TRIM(actor_name), '')) AS actor_name,
        MAX(NULLIF(TRIM(actor_role), '')) AS actor_role
      FROM inventory_activity_history
      WHERE actor_user_id IS NOT NULL
      GROUP BY actor_user_id
      ORDER BY actor_name ASC
    `)
        .all()
        .map((row) => {
          const name = resolveAuditActor({
            displayName: row.actor_name,
            userId: row.actor_user_id,
            required: true,
          });
          if (!name || name === SYSTEM_ACTOR_LABEL) return null;
          return {
            actor_user_id: row.actor_user_id,
            actor_name: name,
            actor_role: String(row.actor_role || "staff").trim() || "staff",
          };
        })
        .filter(Boolean);
  const actions = ["stock_in", "restock", "sell", "wastage", "adjustment", "correction", "stock_out"];
  const rows = isDoctorViewer
    ? paginated.rows.map((row) => {
        const { cost_price, selling_price, value_rs, ...rest } = row;
        void cost_price;
        void selling_price;
        return { ...rest, value_rs: null };
      })
    : paginated.rows;

  res.json({
    page: paginated.page,
    limit: paginated.limit,
    total: paginated.total,
    totalPages: paginated.totalPages,
    rows,
    net_value_rs: isDoctorViewer ? null : netValueRs,
    valuation_note: "Movement prices are fixed when recorded. Older movements without recorded prices use frozen legacy estimates.",
    analytics: isDoctorViewer ? null : analytics,
    actors,
    actions,
  });
});

router.get("/activity-history/export.csv", (req, res) => {
  ensureInfrastructure();
  const role = String(req.auth?.role || "").toLowerCase();
  const isDoctorViewer = role === "doctor";
  if (!isDoctorViewer && !isWarehouseManager(role)) {
    return res.status(403).json({ error: "Not authorised to export stock activity." });
  }
  if (isDoctorViewer && !req.auth.doctor_id) {
    return res.status(403).json({ error: "Doctor bag is not linked to this account." });
  }

  const query = isDoctorViewer ? { ...req.query, userId: undefined } : req.query;
  const { whereSql, params } = buildActivityHistoryFilter(query);
  const doctorScopeSql = isDoctorViewer
    ? " AND EXISTS (SELECT 1 FROM inventory inv WHERE inv.id = m.item_id AND inv.stock_scope = 'doctor' AND inv.owner_doctor_id = @doctorBagId)"
    : "";
  const scopedParams = {
    ...params,
    doctorBagId: isDoctorViewer ? Number(req.auth.doctor_id || 0) : null,
  };
  const rows = db
    .prepare(`
      SELECT h.*, m.item_id AS movement_item_id, m.previous_quantity, m.next_quantity, m.note AS movement_note,
        m.unit_cost_snapshot AS cost_price, m.unit_price_snapshot AS selling_price, m.valuation_basis,
        m.action_type AS movement_action_type, m.meta_json AS current_meta_json
      FROM inventory_activity_history h
      LEFT JOIN inventory_movements m ON m.id = h.movement_id
      LEFT JOIN inventory i ON i.id = m.item_id
      WHERE ${whereSql}${doctorScopeSql}
      ORDER BY h.timestamp DESC, h.id DESC
    `)
    .all(scopedParams);
  const consolidated = buildConsolidatedActivity(rows).map(enrichActivityRow);

  const csvLines = isDoctorViewer
    ? [
        [
          "Date and time (UTC)",
          "Item",
          "Movement type",
          "Quantity change",
          "Resulting balance",
          "Acting user",
          "Source",
          "Destination",
          "Request number",
          "Transfer receipt",
          "Batch or lot",
          "Expiry",
          "Reason or note",
          "Legacy warning", "Invoice number", "Billing linkage",
        ].join(","),
        ...consolidated.map((row) =>
          [
            escapeCsvValue(row.timestamp),
            escapeCsvValue(row.item_name),
            escapeCsvValue(row.action_type),
            signedMovementQuantity(row),
            row.resulting_balance == null ? "" : Number(row.resulting_balance),
            escapeCsvValue(row.actor_name),
            escapeCsvValue(row.source_text),
            escapeCsvValue(row.destination_text),
            row.request_id == null ? "" : String(row.request_id),
            escapeCsvValue(row.receipt_number || ""),
            escapeCsvValue(row.batch_id),
            escapeCsvValue(row.expiry_date || ""),
            escapeCsvValue(row.reason_note || ""),
            row.legacy_data_unavailable ? "Legacy/unavailable data" : "",
            row.billing_id || "", escapeCsvValue(row.billing_status || ""),
          ].join(","),
        ),
      ]
    : [
        ["Timestamp (UTC)", "Actor", "Role", "Action Type", "Item Name", "Quantity", "Source", "Destination", "Batch ID", "Value (Rs)", "Valuation basis", "Invoice number", "Billing linkage"].join(","),
        ...consolidated.map((row) =>
          [
            escapeCsvValue(row.timestamp),
            escapeCsvValue(row.actor_name),
            escapeCsvValue(row.actor_role),
            escapeCsvValue(row.action_type),
            escapeCsvValue(row.item_name),
            signedMovementQuantity(row),
            escapeCsvValue(row.source_text),
            escapeCsvValue(row.destination_text),
            escapeCsvValue(row.batch_id),
            Number(row.value_rs || 0).toFixed(2),
            escapeCsvValue(row.valuation_basis || "unavailable"),
            row.billing_id || "", escapeCsvValue(row.billing_status || ""),
          ].join(","),
        ),
      ];

  const fileName = `stock-activity-${new Date().toISOString().slice(0, 10)}.csv`;
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
  res.setHeader("x-file-name", fileName);
  return res.status(200).send(csvLines.join("\n"));
});

router.post("/items", (req, res) => {
  ensureInfrastructure();
  const role = req.auth.role;
  const isDoctor = role === "doctor";
  if (isDoctor) {
    return res.status(403).json({
      error: "Doctors cannot create inventory items. Request stock through a supply request.",
    });
  }
  if (role !== "admin" && role !== "operator") {
    return res.status(403).json({ error: "You do not have permission to add stock items." });
  }

  const itemName = String(req.body.item_name || "").trim();
  const folderId = Number(req.body.folder_id || 0);
  const quantity = Number(req.body.quantity ?? 0);
  const minimumQuantity = Number(req.body.minimum_quantity || 0);
  const unit = String(req.body.unit || "unit").trim();
  const costPrice = roundCurrency(req.body.cost_price);
  const sellingPrice = roundCurrency(req.body.selling_price);
  const attributes = String(req.body.attributes || "").trim();
  const guideError = clinicalGuideWriteError(req.body);
  if (guideError) return res.status(403).json({ error: guideError });
  const moaNotes = "";
  const catalogueKey = catalogueKeyForName(itemName);
  const isCostOnly = isUnchargedConsumable({
    item_name: itemName,
    catalogue_key: catalogueKey,
  }) ? 1 : 0;
  // Catalogue expiry_date is deprecated. It is not an operational default for receipts or FEFO.
  const expiryDate = null;

  if (!itemName) return res.status(400).json({ error: "Item name is required." });
  if (!folderId) return res.status(400).json({ error: "Folder is required." });
  if (
    (Object.prototype.hasOwnProperty.call(req.body || {}, "cost_price") && !isValidCurrencyAmount(req.body.cost_price)) ||
    (Object.prototype.hasOwnProperty.call(req.body || {}, "selling_price") && !isValidCurrencyAmount(req.body.selling_price))
  ) {
    return res.status(400).json({ error: "Cost and selling prices must be zero or more and use no more than two decimal places." });
  }
  if (quantity !== 0) {
    return res.status(400).json({
      error: "Catalogue items start at zero on-hand. Receive stock after the item is created.",
    });
  }
  if (!Number.isInteger(minimumQuantity) || minimumQuantity < 0) return res.status(400).json({ error: "Minimum quantity must be zero or more." });
  if (sellingPrice < costPrice) return res.status(400).json({ error: "Selling price cannot be lower than cost price." });

  const folder = db.prepare("SELECT id FROM inventory_folders WHERE id = ?").get(folderId);
  if (!folder) return res.status(404).json({ error: "Folder not found." });

  try {
    assertOcsMasterItemNameAvailable(itemName);
  } catch (error) {
    return res.status(409).json({ error: error.message });
  }

  const result = db
    .prepare(`
      INSERT INTO inventory (
        item_name, folder_id, stock_scope, owner_doctor_id, quantity, minimum_quantity, unit,
        cost_price, selling_price, notes, attributes, moa_notes, expiry_date,
        catalogue_key, is_cost_only, updated_at
      )
      VALUES (?, ?, 'ocs', NULL, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    `)
    .run(
      itemName,
      folderId,
      quantity,
      minimumQuantity,
      unit,
      costPrice,
      sellingPrice,
      attributes,
      moaNotes,
      expiryDate,
      catalogueKey,
      isCostOnly,
    );

  const createdItemId = Number(result.lastInsertRowid);

  res.status(201).json(getPayload(req));
});

router.put("/items/:id", (req, res) => {
  ensureInfrastructure();
  const role = req.auth.role;
  const isDoctor = role === "doctor";
  const isOperator = role === "operator";
  const isAdmin = role === "admin";
  if (!isDoctor && !isOperator && !isAdmin) {
    return res.status(403).json({ error: "You do not have permission to edit stock items." });
  }
  const doctorId = isDoctor ? Number(req.auth.doctor_id || 0) : null;
  const itemId = Number(req.params.id);
  const existing = findEditableCatalogueItemForRequest(req, itemId);
  if (!existing) return res.status(404).json({ error: "Stock item not found." });
  const isService = String(existing.item_kind || "stock") === "service";
  const expectedVersion = Number(req.body?.expected_version ?? req.body?.row_version ?? 0);

  const isOcsMasterRow =
    String(existing.stock_scope || "") === "ocs" &&
    (existing.owner_doctor_id == null || existing.owner_doctor_id === "");

  function fieldChanged(key, current, next) {
    return Object.prototype.hasOwnProperty.call(req.body || {}, key) && String(current ?? "") !== String(next ?? "");
  }

  const guideError = clinicalGuideWriteError(req.body, existing);
  if (guideError) return res.status(403).json({ error: guideError });

  if (isDoctor) {
    const protectedAttempts = [];
    if (fieldChanged("quantity", existing.quantity, req.body.quantity)) protectedAttempts.push("quantity");
    if (fieldChanged("minimum_quantity", existing.minimum_quantity, req.body.minimum_quantity)) {
      protectedAttempts.push("minimum_quantity");
    }
    if (fieldChanged("cost_price", existing.cost_price, req.body.cost_price)) protectedAttempts.push("cost_price");
    if (fieldChanged("selling_price", existing.selling_price, req.body.selling_price)) protectedAttempts.push("selling_price");
    if (fieldChanged("item_name", existing.item_name, req.body.item_name)) protectedAttempts.push("item_name");
    if (fieldChanged("folder_id", existing.folder_id, req.body.folder_id)) protectedAttempts.push("folder_id");
    if (fieldChanged("unit", existing.unit, req.body.unit)) protectedAttempts.push("unit");
    if (req.body.batches || req.body.batch_quantity) protectedAttempts.push("batches");
    if (protectedAttempts.length) {
      return res.status(400).json({
        error: `Doctors cannot change ${protectedAttempts.join(", ")}. Request supplies, or record used, sold, wasted, or expired stock.`,
      });
    }
  } else if (isOperator) {
    const protectedAttempts = [];
    if (fieldChanged("quantity", existing.quantity, req.body.quantity)) protectedAttempts.push("quantity");
    if (req.body.batches || req.body.batch_quantity) protectedAttempts.push("batches");
    if (protectedAttempts.length) {
      return res.status(403).json({
        error: `Operators cannot change ${protectedAttempts.join(", ")} on inventory items.`,
      });
    }
  }

  const masterFieldsLocked = isDoctor;
  const quantityLocked = true;

  if (!isDoctor && Object.prototype.hasOwnProperty.call(req.body || {}, "quantity") && fieldChanged("quantity", existing.quantity, req.body.quantity)) {
    return res.status(400).json({
      error: "Catalogue editing cannot change on-hand quantity. Use Exceptional inventory correction.",
    });
  }

  const itemName = masterFieldsLocked
    ? String(existing.item_name || "").trim()
    : String(req.body.item_name ?? existing.item_name).trim();
  const folderId = masterFieldsLocked
    ? Number(existing.folder_id || 0)
    : Number(req.body.folder_id || existing.folder_id || 0);
  const quantity = isService
    ? 0
    : quantityLocked
      ? Number(existing.quantity)
    : Number(req.body.quantity ?? existing.quantity);
  const minimumQuantity = isService ? 0 : Number(req.body.minimum_quantity ?? existing.minimum_quantity);
  const unit = isService
    ? "service"
    : masterFieldsLocked
    ? String(existing.unit ?? "unit").trim()
    : String(req.body.unit ?? existing.unit ?? "unit").trim();
  const costPrice = isService
    ? 0
    : masterFieldsLocked
    ? roundCurrency(existing.cost_price)
    : roundCurrency(req.body.cost_price ?? existing.cost_price);
  const sellingPrice = masterFieldsLocked
    ? roundCurrency(existing.selling_price)
    : roundCurrency(req.body.selling_price ?? existing.selling_price);
  const attributes = isService ? "" : String(req.body.attributes ?? existing.attributes ?? "").trim();
  const moaNotes = isService ? "" : existing.moa_notes || "";
  // Deprecated catalogue expiry_date: preserve the historical column, never treat it as operational.
  // Incoming expiry_date is ignored so catalogue editing cannot change batch expiry or nearest-expiry.
  const expiryDate = isService ? null : String(existing.expiry_date || "").trim() || null;
  const adjustmentNote = String(req.body.adjustment_note || "").trim();
  const costPriceChanged = !isService && roundCurrency(existing.cost_price) !== costPrice;
  const sellingPriceChanged = roundCurrency(existing.selling_price) !== sellingPrice;
  const priceChanged = costPriceChanged || sellingPriceChanged;

  if (!itemName) return res.status(400).json({ error: "Item name is required." });
  if (!folderId) return res.status(400).json({ error: "Folder is required." });
  if (
    (!isService && Object.prototype.hasOwnProperty.call(req.body || {}, "cost_price") && !isValidCurrencyAmount(req.body.cost_price)) ||
    (Object.prototype.hasOwnProperty.call(req.body || {}, "selling_price") && !isValidCurrencyAmount(req.body.selling_price))
  ) {
    return res.status(400).json({ error: "Cost and selling prices must be zero or more and use no more than two decimal places." });
  }
  if (!Number.isInteger(quantity) || quantity < 0) return res.status(400).json({ error: "Quantity must be zero or more." });
  if (!Number.isInteger(minimumQuantity) || minimumQuantity < 0) return res.status(400).json({ error: "Minimum quantity must be zero or more." });
  if (sellingPrice < costPrice) return res.status(400).json({ error: "Selling price cannot be lower than cost price." });
  if (priceChanged && (adjustmentNote.length < 10 || adjustmentNote.length > 500)) {
    return res.status(400).json({
      error: "A reason between 10 and 500 characters is required for every cost or selling-price change.",
    });
  }

  if (!isDoctor && isOcsMasterRow) {
    try {
      assertOcsMasterItemNameAvailable(itemName, itemId);
    } catch (error) {
      return res.status(409).json({ error: error.message });
    }
  }

  if (!Number.isInteger(expectedVersion) || expectedVersion <= 0) {
    return res.status(409).json({
      error: "This catalogue item must be refreshed before it can be saved.",
      code: "INVENTORY_VERSION_REQUIRED",
    });
  }
  if (expectedVersion !== Number(existing.row_version || 1)) {
    return res.status(409).json({
      error: "This catalogue item changed on another device. Refresh it before saving.",
      code: "INVENTORY_VERSION_CONFLICT",
    });
  }

  const previousQuantity = Number(existing.quantity || 0);
  const updatedBagItemIds = [];

  try {
    db.transaction(() => {
      const updated = db.prepare(`
        UPDATE inventory
        SET
          item_name = ?, folder_id = ?, quantity = ?, minimum_quantity = ?, unit = ?,
          cost_price = ?, selling_price = ?, attributes = ?, moa_notes = ?, expiry_date = ?,
          row_version = row_version + 1,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND row_version = ?
      `).run(
        itemName,
        folderId,
        quantity,
        minimumQuantity,
        unit,
        costPrice,
        sellingPrice,
        attributes,
        moaNotes,
        expiryDate,
        itemId,
        expectedVersion,
      );
      if (updated.changes !== 1) {
        throw Object.assign(
          new Error("This catalogue item changed on another device. Refresh it before saving."),
          { status: 409, code: "INVENTORY_VERSION_CONFLICT" },
        );
      }
      if (isOcsMasterRow) {
        const renamedBagIds = renameDoctorBagCatalogue(existing.item_name, itemName);
        updatedBagItemIds.push(...renamedBagIds);
        const itemKind = isService ? "service" : "stock";
        const bagRows = db.prepare(`
          UPDATE inventory
          SET
            folder_id = ?,
            unit = ?,
            cost_price = ?,
            selling_price = ?,
            item_kind = ?,
            quantity = CASE WHEN ? = 'service' THEN 0 ELSE quantity END,
            minimum_quantity = CASE WHEN ? = 'service' THEN 0 ELSE minimum_quantity END,
            expiry_date = CASE WHEN ? = 'service' THEN NULL ELSE expiry_date END,
            attributes = CASE WHEN ? = 'service' THEN '' ELSE attributes END,
            moa_notes = CASE WHEN ? = 'service' THEN '' ELSE moa_notes END,
            row_version = row_version + 1,
            updated_at = CURRENT_TIMESTAMP
          WHERE stock_scope = 'doctor'
            AND owner_doctor_id IS NOT NULL
            AND LOWER(TRIM(item_name)) = LOWER(TRIM(?))
          RETURNING id
        `).all(
          folderId,
          unit,
          costPrice,
          sellingPrice,
          itemKind,
          itemKind,
          itemKind,
          itemKind,
          itemKind,
          itemKind,
          itemName,
        );
        updatedBagItemIds.push(...bagRows.map((row) => Number(row.id)));
      }
      if (isService) {
        db.prepare(`
          UPDATE inventory_batches
          SET quantity_remaining = 0
          WHERE quantity_remaining != 0
            AND item_id IN (?, ${updatedBagItemIds.length ? updatedBagItemIds.map(() => "?").join(", ") : "NULL"})
        `).run(itemId, ...updatedBagItemIds);
      }
      if (priceChanged) {
        recordAudit({
          actionType: "update_catalogue_pricing",
          itemId,
          itemName,
          quantity: 0,
          reason: adjustmentNote,
          performedByUserId: req.auth.id,
          performedByRole: req.auth.role,
          performedByName: req.auth.full_name || req.auth.username || "",
          metaJson: JSON.stringify({
            previous_cost_price: roundCurrency(existing.cost_price),
            new_cost_price: costPrice,
            previous_selling_price: roundCurrency(existing.selling_price),
            new_selling_price: sellingPrice,
            cost_price_changed: costPriceChanged,
            selling_price_changed: sellingPriceChanged,
            doctor_bag_rows_updated: updatedBagItemIds.length,
          }),
        });
      }
    })();
  } catch (error) {
    return res.status(error?.status || 400).json({
      error: error?.message || "Unable to update stock item.",
      ...(error?.code ? { code: error.code } : {}),
    });
  }

  if (isDoctor && doctorId) {
    void maybeNotifyLowStock(itemId, req.auth.id).catch((error) => {
      console.warn("[push] low stock notification failed:", error?.message || error);
    });
  }

  publishInventoryChange({ itemId, changedByUserId: req.auth.id });
  for (const bagItemId of updatedBagItemIds) {
    publishInventoryChange({ itemId: bagItemId, changedByUserId: req.auth.id });
  }

  res.json(getPayloadFromRequest(req));
});

router.post("/items/:id/ocs-actions", (req, res) => {
  ensureInfrastructure();
  let override;
  try {
    override = assertRoutineOperatorAction(
      req.auth,
      req.body,
      req.body?.action_type === "remove" ? "Warehouse write-off" : "Receiving warehouse stock",
    );
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message });
  }

  const itemId = Number(req.params.id);
  const item = findItem(itemId, "ocs", null);
  if (!item) return res.status(404).json({ error: "OCS stock item not found." });

  const actionType = String(req.body.action_type || "").trim().toLowerCase();
  const quantity = Number(req.body.quantity || 0);
  if (!["stock_in", "remove"].includes(actionType)) {
    return res.status(400).json({ error: "Action must be stock_in or remove." });
  }
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return res.status(400).json({ error: "Quantity must be a whole number greater than zero." });
  }

  if (actionType === "stock_in") {
    if (!item.folder_id) return res.status(409).json({ error: "Assign this item to a warehouse folder before receiving stock." });
    const standardCost = roundCurrency(item.cost_price);
    const costPrice = roundCurrency(req.body.cost_price ?? item.cost_price);
    const costVarianceReason = String(req.body.cost_variance_reason || "").trim();
    const costChanged = Math.abs(costPrice - standardCost) >= 0.005;
    if (!Number.isFinite(costPrice) || costPrice <= 0) {
      return res.status(400).json({ error: "Actual batch cost must be greater than zero." });
    }
    if (costChanged && costVarianceReason.length < 8) {
      return res.status(400).json({ error: "Explain the actual batch cost difference using at least 8 characters." });
    }
    let expiry;
    try {
      expiry = validateReceiptExpiry({
        expiryDate: req.body.expiry_date,
        isNonExpiring: parseNonExpiringFlag(req.body.is_non_expiring || req.body.non_expiring),
      });
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    const supplierName = parseSupplierName(req.body.supplier_name);
    if (supplierName.length < 2) {
      return res.status(400).json({ error: "Enter the supplier name." });
    }
    let receivedDate;
    try {
      receivedDate = parseReceivedDate(req.body.received_date, { required: true });
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    const operationId = String(req.body.operation_id || req.get("Idempotency-Key") || randomUUID()).trim();
    const deliveryNote = String(req.body.delivery_note || "").trim() || `QUICK-${operationId}`;
    if (deliveryNote.length < 2) return res.status(400).json({ error: "Enter a delivery-note reference." });
    const existingDelivery = db.prepare(`
      SELECT id FROM inventory_shipments
      WHERE lower(trim(supplier)) = lower(trim(?)) AND lower(trim(delivery_note)) = lower(trim(?))
      LIMIT 1
    `).get(supplierName, deliveryNote);
    if (existingDelivery) {
      return res.status(409).json({ error: `This supplier delivery note is already recorded as Bulk Delivery #${existingDelivery.id}.` });
    }
    try {
      const receipt = db.transaction(() => {
        const shipmentId = createShipmentFromImport({
          supplier: supplierName,
          deliveryNote,
          receivedDate,
          operationId,
          userId: req.auth.id,
          rows: [{}],
          skipped: 0,
        });
        db.prepare(`
          INSERT INTO inventory_staging (
            folder_id, item_name, quantity, minimum_quantity, unit, cost_price, selling_price,
            attributes, moa_notes, expiry_date, status, created_by_user_id, shipment_id, is_non_expiring
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
        `).run(
          item.folder_id, item.item_name, quantity, item.minimum_quantity || 0, item.unit || "unit",
          costPrice, item.selling_price || 0, item.attributes || "", item.moa_notes || "",
          expiry.expiryDate, req.auth.id, shipmentId, expiry.isNonExpiring ? 1 : 0,
        );
        const released = bulkReleaseShipment({
          shipmentId,
          userId: req.auth.id,
          actor: { displayName: req.auth.full_name || req.auth.username || "", role: req.auth.role },
        });
        recordAudit({
          actionType: override.override ? "operational_override_stock_in" : "stock_in",
          itemId,
          itemName: item.item_name,
          quantity,
          reason: override.reason || costVarianceReason,
          performedByUserId: req.auth.id,
          performedByRole: req.auth.role,
          performedByName: req.auth.full_name || req.auth.username || "",
          metaJson: JSON.stringify({ shipment_id: shipmentId, delivery_note: deliveryNote, cost_variance_reason: costVarianceReason }),
        });
        return { shipmentId, receipt: released.receipt };
      })();
      return res.status(201).json({ ...getPayload(req), shipment_id: receipt.shipmentId, receipt: receipt.receipt });
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message || "Unable to receive stock." });
    }
  }

  let writeOff;
  try {
    writeOff = assertWriteOffInputs({
      reason: req.body.reason,
      note: req.body.note,
      confirm: req.body.confirm,
    });
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }
  const preview = previewAllocations(itemId, quantity, { includeExpired: true });
  if (!preview.can_fulfil || quantity > preview.available_to_transfer) {
    return res.status(400).json({
      error: "Cannot write off more than traceable unreserved batch stock. Active reservations are excluded.",
      preview,
    });
  }

  try {
    db.transaction(() => {
      consumeAllocatedBatches(preview.allocations);
      const adjusted = assertInventoryQuantityAdjust(itemId, -quantity);
      const movementId = recordMovement({
        itemId,
        movementType: "out",
        quantity,
        previousQuantity: adjusted.previousQuantity,
        nextQuantity: adjusted.nextQuantity,
        actionType: "remove",
        note: `Write-off (${writeOff.reason})${writeOff.note ? `: ${writeOff.note}` : ""}${
          override.override ? ` · override: ${override.reason}` : ""
        }`,
        userId: req.auth.id,
        metaJson: JSON.stringify({
          reason: writeOff.reason,
          note: writeOff.note,
          allocations: preview.allocations,
          estimated_value: preview.estimated_value,
          performed_by_user_id: req.auth.id,
          performed_by_role: req.auth.role,
          performed_by_name: req.auth.full_name || req.auth.username || "",
          operational_override: Boolean(override.override),
          override_reason: override.reason || "",
        }),
      });
      recordMovementAllocations(movementId, preview.allocations);
      recordAudit({
        actionType: override.override ? "operational_override_remove" : "remove",
        itemId,
        itemName: item.item_name,
        quantity,
        reason: writeOff.reason,
        performedByUserId: req.auth.id,
        performedByRole: req.auth.role,
        performedByName: req.auth.full_name || req.auth.username || "",
        metaJson: JSON.stringify({ note: writeOff.note, allocations: preview.allocations }),
      });
    })();
  } catch (error) {
    return res.status(error.status || 400).json({ error: error?.message || "Unable to write off stock." });
  }

  return res.status(201).json({ ...getPayload(req), write_off: preview });
});

router.post("/items/:id/bag-actions", (req, res) => {
  ensureInfrastructure();
  if (!["admin", "operator"].includes(req.auth.role)) {
    return res.status(403).json({ error: "Only admin/operator can adjust doctor bag stock." });
  }

  const itemId = Number(req.params.id);
  const item = db
    .prepare(`
      SELECT *
      FROM inventory
      WHERE id = ?
        AND stock_scope = 'doctor'
        AND owner_doctor_id IS NOT NULL
    `)
    .get(itemId);
  if (!item) return res.status(404).json({ error: "Doctor bag item not found." });

  const actionType = String(req.body.action_type || "").trim().toLowerCase();
  const quantity = Number(req.body.quantity || 0);
  if (actionType !== "remove") {
    return res.status(400).json({ error: "Action must be remove." });
  }
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return res.status(400).json({ error: "Quantity must be greater than zero." });
  }

  let writeOff;
  try {
    writeOff = assertWriteOffInputs({
      reason: req.body.reason,
      note: req.body.note,
      confirm: req.body.confirm,
    });
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }
  const reason = writeOff.reason;
  if (!["Expired", "Discontinued", "Damaged", "Wasted"].includes(reason)) {
    return res.status(400).json({ error: "Reason must be Expired, Discontinued, Damaged, or Wasted." });
  }
  if (String(writeOff.note || "").trim().length < 8) {
    return res.status(400).json({ error: "Record what happened and the supporting evidence (at least 8 characters)." });
  }
  const batchId = Number(req.body.batch_id || req.body.lot_id || 0);
  if (!batchId) {
    return res.status(400).json({ error: "Select the exact affected batch before writing off doctor bag stock." });
  }

  const previousQuantity = Number(item.quantity || 0);
  if (previousQuantity < quantity) {
    return res.status(400).json({ error: "Cannot remove more stock than available." });
  }

  try {
    db.transaction(() => {
      const consumed = consumeSpecificBatch(itemId, batchId, quantity, {
        allowExpired: true,
        requireExpired: reason === "Expired",
      });
      if (!consumed.ok) {
        const error = new Error(consumed.error || "Insufficient batch stock.");
        error.status = 409;
        throw error;
      }
      const adjusted = assertInventoryQuantityAdjust(itemId, -quantity);
      const movementId = recordMovement({
        itemId,
        movementType: "out",
        quantity,
        previousQuantity: adjusted.previousQuantity,
        nextQuantity: adjusted.nextQuantity,
        actionType: reason === "Wasted" ? "wastage" : "remove",
        note: `Doctor bag write-off (${reason}): ${writeOff.note}`,
        userId: req.auth.id,
        metaJson: JSON.stringify({
          reason,
          note: writeOff.note,
          stock_out_reason: reason === "Wasted" ? "Wasted" : undefined,
          batch_id: batchId,
          allocations: consumed.allocations,
          evidence_confirmed: true,
          performed_by_user_id: req.auth.id,
          performed_by_role: req.auth.role,
          performed_by_name: req.auth.full_name || req.auth.username || "",
          owner_doctor_id: item.owner_doctor_id,
        }),
      });
      recordMovementAllocations(movementId, consumed.allocations);
      recordAudit({
        actionType: "doctor_bag_write_off",
        itemId,
        itemName: item.item_name,
        quantity,
        reason,
        targetDoctorId: item.owner_doctor_id,
        performedByUserId: req.auth.id,
        performedByRole: req.auth.role,
        performedByName: req.auth.full_name || req.auth.username || "",
        metaJson: JSON.stringify({
          movement_id: movementId,
          batch_id: batchId,
          note: writeOff.note,
          allocations: consumed.allocations,
          reversible: true,
        }),
      });
    })();
  } catch (error) {
    return res.status(error?.status || 400).json({ error: error?.message || "Unable to adjust doctor bag stock." });
  }

  return res.status(201).json(getPayload(req));
});

router.post("/movements/:id/reverse-write-off", (req, res) => {
  ensureInfrastructure();
  if (req.auth.role !== "admin") {
    return res.status(403).json({ error: "Only administrators can reverse a confirmed write-off." });
  }
  try {
    const result = reverseWriteOffMovement(Number(req.params.id), req.auth, {
      reason: req.body?.reason,
      confirm: req.body?.confirm === true,
    });
    if (!result.idempotent) {
      recordAudit({
        actionType: "reverse_write_off",
        itemId: result.movement?.item_id || null,
        itemName: result.movement?.item_name || "",
        quantity: result.movement?.quantity || 0,
        reason: String(req.body?.reason || "").trim(),
        performedByUserId: req.auth.id,
        performedByRole: req.auth.role,
        performedByName: req.auth.full_name || req.auth.username || "",
        metaJson: JSON.stringify({
          reversed_movement_id: Number(req.params.id),
          reversal_movement_id: result.reversal_id,
          idempotent: false,
        }),
      });
    }
    return res.status(result.idempotent ? 200 : 201).json({
      ...getPayloadFromRequest(req),
      reversal: result,
    });
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message, ...(error.extra || {}) });
  }
});

router.get("/items/:id/batches", (req, res) => {
  ensureInfrastructure();
  const itemId = Number(req.params.id);
  const item = findItemForRequest(req, itemId);
  if (!item) return res.status(404).json({ error: "Stock item not found." });

  res.json({
    item_id: itemId,
    batches: getBatchesForItem(itemId),
  });
});

router.patch("/batches/:id/opening-data", (req, res) => {
  ensureInfrastructure();
  if (!["admin", "operator"].includes(req.auth.role)) {
    return res.status(403).json({ error: "Only operators or administrators can add expiry and cost." });
  }

  const batchId = Number(req.params.id || 0);
  const unitCost = roundCurrency(req.body?.unit_cost);
  const nonExpiring = req.body?.is_non_expiring === true || Number(req.body?.is_non_expiring || 0) === 1;
  const expiryDate = nonExpiring ? null : String(req.body?.expiry_date || "").trim().slice(0, 10);
  const reason = String(req.body?.reason || "").trim();
  const expectedVersion = Number(req.body?.expected_row_version || req.body?.row_version || 0);

  if (!batchId) return res.status(400).json({ error: "Select a valid batch." });
  if (!(unitCost > 0)) return res.status(400).json({ error: "Enter the verified actual unit cost above zero." });
  if (!nonExpiring && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) {
    return res.status(400).json({ error: "Enter the verified expiry date, or mark the batch as non-expiring." });
  }
  const parsedExpiry = !nonExpiring ? new Date(`${expiryDate}T00:00:00Z`) : null;
  if (!nonExpiring && (!Number.isFinite(parsedExpiry.getTime()) || parsedExpiry.toISOString().slice(0, 10) !== expiryDate)) {
    return res.status(400).json({ error: "Enter a valid verified expiry date." });
  }
  if (reason.length < 10) {
    return res.status(400).json({ error: "Record the source of the opening data (at least 10 characters)." });
  }
  if (req.body?.confirm !== true) {
    return res.status(400).json({ error: "Confirm that the cost and expiry were checked against source evidence." });
  }

  const batch = db.prepare(`
    SELECT b.*, i.item_name, i.stock_scope, i.owner_doctor_id
    FROM inventory_batches b JOIN inventory i ON i.id = b.item_id
    WHERE b.id = ? AND i.archived_at IS NULL
  `).get(batchId);
  if (!batch) return res.status(404).json({ error: "Batch not found." });
  if (expectedVersion && Number(batch.row_version || 1) !== expectedVersion) {
    return res.status(409).json({
      error: "This batch changed while you were reviewing it. Reload and verify the latest data.",
      code: "BATCH_VERSION_CONFLICT",
      batch: decorateBatches([batch])[0],
    });
  }

  try {
    db.transaction(() => {
      const result = db.prepare(`
        UPDATE inventory_batches
        SET expiry_date = ?, is_non_expiring = ?, unit_cost = ?,
          row_version = COALESCE(row_version, 1) + 1
        WHERE id = ? AND COALESCE(row_version, 1) = ?
      `).run(expiryDate, nonExpiring ? 1 : 0, unitCost, batchId, Number(batch.row_version || 1));
      if (!result.changes) {
        const error = new Error("This batch changed while you were reviewing it. Reload and retry.");
        error.status = 409;
        throw error;
      }
      db.prepare(`
        UPDATE inventory
        SET cost_price = CASE WHEN COALESCE(cost_price, 0) <= 0 THEN ? ELSE cost_price END,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(unitCost, batch.item_id);
      if (String(batch.stock_scope || "") === "ocs") {
        applyKnownCostToUnpricedDoctorBags(batch.item_name, unitCost);
      }
      recordAudit({
        actionType: "verify_opening_batch_data",
        itemId: batch.item_id,
        itemName: batch.item_name,
        quantity: batch.quantity_remaining,
        reason,
        performedByUserId: req.auth.id,
        performedByRole: req.auth.role,
        performedByName: req.auth.full_name || req.auth.username || "",
        metaJson: JSON.stringify({
          batch_id: batchId,
          previous_unit_cost: Number(batch.unit_cost || 0),
          verified_unit_cost: unitCost,
          previous_expiry_date: batch.expiry_date || null,
          verified_expiry_date: expiryDate,
          previous_is_non_expiring: Boolean(batch.is_non_expiring),
          verified_is_non_expiring: nonExpiring,
          evidence_note: reason,
          verified_on: getTodayLocal(),
        }),
      });
    }).immediate();
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }

  publishInventoryChange({ itemId: Number(batch.item_id), changedByUserId: req.auth.id });
  return res.json({
    ...getPayloadFromRequest(req),
    verified_batch: getBatchesForItem(batch.item_id).find((row) => Number(row.id) === batchId) || null,
  });
});

router.post("/items/:id/opening-batch-data", (req, res) => {
  ensureInfrastructure();
  if (!["admin", "operator"].includes(req.auth.role)) {
    return res.status(403).json({ error: "Only operators or administrators can add expiry and cost." });
  }

  const itemId = Number(req.params.id || 0);
  const unitCost = roundCurrency(req.body?.unit_cost);
  const nonExpiring = req.body?.is_non_expiring === true || Number(req.body?.is_non_expiring || 0) === 1;
  const expiryDate = nonExpiring ? null : String(req.body?.expiry_date || "").trim().slice(0, 10);
  const reason = String(req.body?.reason || "").trim();
  const expectedVersion = Number(req.body?.expected_row_version || req.body?.row_version || 0);

  if (!itemId) return res.status(400).json({ error: "Select a valid inventory item." });
  if (!(unitCost > 0)) return res.status(400).json({ error: "Enter the verified actual unit cost above zero." });
  if (!nonExpiring && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) {
    return res.status(400).json({ error: "Enter the verified expiry date, or mark the batch as non-expiring." });
  }
  const parsedExpiry = !nonExpiring ? new Date(`${expiryDate}T00:00:00Z`) : null;
  if (!nonExpiring && (!Number.isFinite(parsedExpiry.getTime()) || parsedExpiry.toISOString().slice(0, 10) !== expiryDate)) {
    return res.status(400).json({ error: "Enter a valid verified expiry date." });
  }
  if (reason.length < 10) {
    return res.status(400).json({ error: "Record the source of the opening data (at least 10 characters)." });
  }
  if (req.body?.confirm !== true) {
    return res.status(400).json({ error: "Confirm that the cost and expiry were checked against source evidence." });
  }

  let createdBatchId = null;
  try {
    db.transaction(() => {
      const item = db.prepare(`
        SELECT * FROM inventory
        WHERE id = ? AND archived_at IS NULL
      `).get(itemId);
      if (!item) {
        const error = new Error("Inventory item not found.");
        error.status = 404;
        throw error;
      }
      if (expectedVersion && Number(item.row_version || 1) !== expectedVersion) {
        const error = new Error("This item changed while you were reviewing it. Reload and verify the latest balance.");
        error.status = 409;
        throw error;
      }
      const batchedQuantity = Number(db.prepare(`
        SELECT COALESCE(SUM(quantity_remaining), 0) AS quantity
        FROM inventory_batches WHERE item_id = ? AND quantity_remaining > 0
      `).get(itemId)?.quantity || 0);
      const openingQuantity = Number(item.quantity || 0) - batchedQuantity;
      if (!Number.isInteger(openingQuantity) || openingQuantity <= 0) {
        const error = new Error("No unbatched opening quantity remains for this item.");
        error.status = 409;
        throw error;
      }
      const updated = db.prepare(`
        UPDATE inventory
        SET cost_price = CASE WHEN COALESCE(cost_price, 0) <= 0 THEN ? ELSE cost_price END,
            row_version = COALESCE(row_version, 1) + 1,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND COALESCE(row_version, 1) = ?
      `).run(unitCost, itemId, Number(item.row_version || 1));
      if (String(item.stock_scope || "") === "ocs") {
        applyKnownCostToUnpricedDoctorBags(item.item_name, unitCost);
      }
      if (!updated.changes) {
        const error = new Error("This item changed while you were reviewing it. Reload and retry.");
        error.status = 409;
        throw error;
      }
      const inserted = db.prepare(`
        INSERT INTO inventory_batches (
          item_id, quantity_remaining, expiry_date, unit_cost, is_non_expiring
        ) VALUES (?, ?, ?, ?, ?)
      `).run(itemId, openingQuantity, expiryDate, unitCost, nonExpiring ? 1 : 0);
      createdBatchId = Number(inserted.lastInsertRowid);
      recordAudit({
        actionType: "create_opening_batch_data",
        itemId,
        itemName: item.item_name,
        quantity: openingQuantity,
        reason,
        performedByUserId: req.auth.id,
        performedByRole: req.auth.role,
        performedByName: req.auth.full_name || req.auth.username || "",
        metaJson: JSON.stringify({
          batch_id: createdBatchId,
          verified_unit_cost: unitCost,
          verified_expiry_date: expiryDate,
          verified_is_non_expiring: nonExpiring,
          evidence_note: reason,
          verified_on: getTodayLocal(),
        }),
      });
    }).immediate();
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }

  publishInventoryChange({ itemId, changedByUserId: req.auth.id });
  return res.status(201).json({
    ...getPayloadFromRequest(req),
    verified_batch: getBatchesForItem(itemId).find((row) => Number(row.id) === createdBatchId) || null,
  });
});

router.get("/items/:id/allocation-preview", (req, res) => {
  ensureInfrastructure();
  if (!isWarehouseViewer(req.auth.role)) {
    return res.status(403).json({ error: "Not authorised to preview stock allocations." });
  }
  const itemId = Number(req.params.id);
  const quantity = Number(req.query.quantity || 0);
  const mode = String(req.query.mode || "transfer").trim().toLowerCase();
  try {
    const preview = previewAllocations(itemId, quantity, { includeExpired: mode === "write_off" });
    const item = findItem(itemId, "ocs", null) || findItemForRequest(req, itemId);
    let destinationOnHand = null;
    const doctorId = Number(req.query.doctor_id || 0);
    if (doctorId && item) {
      const bag = db
        .prepare(
          `
          SELECT quantity FROM inventory
          WHERE stock_scope = 'doctor' AND owner_doctor_id = ? AND folder_id = ? AND item_name = ?
            AND archived_at IS NULL
          LIMIT 1
        `,
        )
        .get(doctorId, item.folder_id, item.item_name);
      destinationOnHand = bag ? Number(bag.quantity || 0) : 0;
    }
    return res.json({
      preview: {
        ...preview,
        destination_on_hand: destinationOnHand,
        destination_resulting:
          destinationOnHand == null ? null : destinationOnHand + Number(preview.requested_quantity || 0),
      },
    });
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }
});

router.post("/batches/:id/quarantine", (req, res) => {
  ensureInfrastructure();
  try {
    assertAdminCatalogueAction(req.auth, "quarantine a stock batch");
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message });
  }
  try {
    const result = db.transaction(() =>
      quarantineBatch({
        batchId: Number(req.params.id),
        reason: req.body?.reason,
        confirm: req.body?.confirm,
        expectedRowVersion: req.body?.expected_row_version ?? req.body?.row_version,
        userId: req.auth.id,
        actor: {
          userId: req.auth.id,
          role: req.auth.role,
          displayName: req.auth.full_name || req.auth.username || "",
        },
      }),
    )();
    return res.status(result.idempotent ? 200 : 201).json({ batch: result.batch, idempotent: result.idempotent });
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message, ...(error.extra || {}) });
  }
});

router.post("/batches/:id/release-quarantine", (req, res) => {
  ensureInfrastructure();
  try {
    assertAdminCatalogueAction(req.auth, "release a stock batch from quarantine");
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message });
  }
  try {
    const result = db.transaction(() =>
      releaseBatchQuarantine({
        batchId: Number(req.params.id),
        reason: req.body?.reason,
        confirm: req.body?.confirm,
        expectedRowVersion: req.body?.expected_row_version ?? req.body?.row_version,
        userId: req.auth.id,
        actor: {
          userId: req.auth.id,
          role: req.auth.role,
          displayName: req.auth.full_name || req.auth.username || "",
        },
      }),
    )();
    return res.status(result.idempotent ? 200 : 201).json({ batch: result.batch, idempotent: result.idempotent });
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message, ...(error.extra || {}) });
  }
});

router.post("/items/:id/exceptional-correction/preview", (req, res) => {
  ensureInfrastructure();
  try {
    assertAdminCatalogueAction(req.auth, "preview an exceptional inventory correction");
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message });
  }
  try {
    const preview = previewExceptionalCorrection({
      itemId: Number(req.params.id),
      nextQuantity: req.body?.next_quantity ?? req.body?.quantity,
      delta: req.body?.delta,
    });
    return res.json({ preview });
  } catch (error) {
    return res.status(error.status || 400).json({
      error: error.message,
      impacted_requests: error.impacted_requests || undefined,
    });
  }
});

router.post("/items/:id/exceptional-correction", (req, res) => {
  ensureInfrastructure();
  try {
    assertAdminCatalogueAction(req.auth, "apply an exceptional inventory correction");
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message });
  }
  try {
    const result = applyExceptionalCorrection({
      itemId: Number(req.params.id),
      nextQuantity: req.body?.next_quantity ?? req.body?.quantity,
      delta: req.body?.delta,
      reason: req.body?.reason,
      note: req.body?.note,
      confirm: req.body?.confirm,
      affectReservations: req.body?.affect_reservations === true || req.body?.impact_reservations === true,
      expectedRowVersion: req.body?.expected_row_version ?? req.body?.row_version,
      expectedQuantity: req.body?.expected_quantity,
      batchCost: req.body?.batch_cost,
      batchExpiryDate: req.body?.batch_expiry_date,
      batchIsNonExpiring: req.body?.batch_is_non_expiring,
      batchReference: req.body?.batch_reference,
      confirmBatchEvidence: req.body?.confirm_batch_evidence,
      userId: req.auth.id,
      actor: {
        userId: req.auth.id,
        role: req.auth.role,
        displayName: req.auth.full_name || req.auth.username || "",
      },
    });
    recordAudit({
      actionType: "exceptional_correction",
      itemId: Number(req.params.id),
      itemName: result.item?.item_name || "",
      quantity: Math.abs(result.change),
      reason: String(req.body?.reason || "").trim(),
      performedByUserId: req.auth.id,
      performedByRole: req.auth.role,
      performedByName: req.auth.full_name || req.auth.username || "",
      metaJson: JSON.stringify({
        previous: result.previous,
        next: result.next,
        change: result.change,
        note: String(req.body?.note || "").trim(),
        movement_id: result.movementId,
        allocations: result.allocations,
        impacted_requests: result.impacted_requests,
        reservation_adjustments: result.reservation_adjustments,
      }),
    });
    for (const requestId of result.notify_request_ids || []) {
      try {
        const request = db.prepare("SELECT doctor_id FROM restock_requests WHERE id = ?").get(requestId);
        const doctorUser = request?.doctor_id
          ? db
              .prepare(
                `SELECT id FROM users WHERE doctor_id = ? AND role = 'doctor' AND is_active = 1 AND deleted_at IS NULL LIMIT 1`,
              )
              .get(request.doctor_id)
          : null;
        if (doctorUser?.id) {
          void sendPushToUser(doctorUser.id, {
            title: "Supply request stock changed",
            body: `Reserved stock for request #${requestId} was reduced after an inventory correction.`,
            url: "/supply-requests",
          });
        }
      } catch {
        /* notification must not roll back a valid correction */
      }
    }
    if ((result.notify_request_ids || []).length) {
      try {
        void sendPushToRole("operator", {
          title: "Inventory correction affected reservations",
          body: `Request(s) ${(result.notify_request_ids || []).join(", ")} need picking or shortage review.`,
          url: "/inventory",
        });
      } catch {
        /* ignore */
      }
    }
    return res.status(result.idempotent ? 200 : 201).json({
      ...getPayload(req),
      correction: result,
      idempotent: result.idempotent,
    });
  } catch (error) {
    return res.status(error.status || 400).json({
      error: error.message,
      impacted_requests: error.impacted_requests || undefined,
    });
  }
});

router.post("/bulk/remove", (req, res) => {
  ensureInfrastructure();
  if (req.auth.role !== "admin") {
    return res.status(403).json({
      error: "Bulk write-off on master inventory is restricted to administrators.",
    });
  }

  const entries = Array.isArray(req.body.items) ? req.body.items : [];
  if (!entries.length) {
    return res.status(400).json({
      error: "Provide items with an explicit item_id, quantity, and expected_version for every write-off line.",
    });
  }
  const normalizedEntries = entries.map((entry) => ({
    itemId: Number(entry?.item_id || 0),
    quantity: Number(entry?.quantity || 0),
    expectedVersion: Number(entry?.expected_version),
  }));
  if (normalizedEntries.some((entry) => !entry.itemId || !Number.isInteger(entry.quantity) || entry.quantity <= 0 || !Number.isInteger(entry.expectedVersion) || entry.expectedVersion < 1)) {
    return res.status(400).json({
      error: "Every bulk write-off line requires a valid item_id, positive whole-number quantity, and expected_version.",
    });
  }
  if (new Set(normalizedEntries.map((entry) => entry.itemId)).size !== normalizedEntries.length) {
    return res.status(400).json({ error: "Each inventory item may appear only once in a bulk write-off." });
  }
  let writeOff;
  try {
    writeOff = assertWriteOffInputs({
      reason: req.body.reason,
      note: req.body.note,
      confirm: req.body.confirm,
    });
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }
  if (String(writeOff.note || "").trim().length < 8) {
    return res.status(400).json({ error: "Bulk write-off evidence must contain at least 8 characters." });
  }
  const overrideReason = String(req.body.override_reason || "").trim();
  if (overrideReason.length < 10) {
    return res.status(400).json({ error: "Enter an administrator override reason of at least 10 characters." });
  }

  try {
    db.transaction(() => {
      normalizedEntries.forEach(({ itemId, quantity, expectedVersion }) => {
        const item = findItem(itemId, "ocs", null);
        if (!item) throw Object.assign(new Error(`OCS stock item not found: ${itemId}`), { status: 404 });
        const previousQuantity = Number(item.quantity || 0);
        if (quantity > previousQuantity) {
          throw Object.assign(new Error(`Cannot write off ${quantity} ${item.unit || "unit"}(s) of ${item.item_name}; only ${previousQuantity} are on hand.`), { status: 409 });
        }
        const preview = previewAllocations(itemId, quantity, { includeExpired: true });
        if (!preview.can_fulfil) {
          throw Object.assign(
            new Error(`Cannot write off ${item.item_name}: traceable unreserved batch stock is insufficient.`),
            { status: 409 },
          );
        }
        consumeAllocatedBatches(preview.allocations);
        const nextQuantity = previousQuantity - quantity;
        assertInventoryQuantityUpdate(itemId, nextQuantity, expectedVersion);
        const movementId = recordMovement({
          itemId,
          movementType: "out",
          quantity,
          previousQuantity,
          nextQuantity,
          actionType: "remove",
          note: `Bulk write-off (${writeOff.reason}): ${writeOff.note} · override: ${overrideReason}`,
          userId: req.auth.id,
          metaJson: JSON.stringify({
            reason: writeOff.reason,
            note: writeOff.note,
            bulk: true,
            allocations: preview.allocations,
            estimated_value: preview.estimated_value,
            operational_override: true,
            override_reason: overrideReason,
            performed_by_user_id: req.auth.id,
            performed_by_role: req.auth.role,
            performed_by_name: req.auth.full_name || req.auth.username || "",
          }),
        });
        recordMovementAllocations(movementId, preview.allocations);
        recordAudit({
          actionType: "bulk_remove",
          itemId,
          itemName: item.item_name,
          quantity,
          reason: writeOff.reason,
          performedByUserId: req.auth.id,
          performedByRole: req.auth.role,
          performedByName: req.auth.full_name || req.auth.username || "",
          metaJson: JSON.stringify({
            bulk: true,
            movement_id: movementId,
            note: writeOff.note,
            override_reason: overrideReason,
            allocations: preview.allocations,
            reversible: true,
          }),
        });
      });
    })();
  } catch (error) {
    if (error instanceof InventoryVersionConflictError) {
      return res.status(409).json({
        error: error.message,
        code: "INVENTORY_VERSION_CONFLICT",
        inventory: getPayload(req),
      });
    }
    return res.status(error.status || 400).json({ error: error?.message || "Bulk remove failed." });
  }

  return res.status(201).json(getPayload(req));
});

router.post("/bulk/edit", (req, res) => {
  ensureInfrastructure();
  if (req.auth.role !== "admin") {
    return res.status(403).json({
      error: "Bulk schema edits on master inventory are restricted to administrators.",
    });
  }

  const itemIds = Array.isArray(req.body.item_ids) ? req.body.item_ids.map((id) => Number(id)).filter(Boolean) : [];
  const nextMinQty = req.body.minimum_quantity;
  const nextFolderId = req.body.folder_id;
  if (!itemIds.length) return res.status(400).json({ error: "item_ids are required." });

  const hasMinQty = nextMinQty !== undefined && nextMinQty !== null && String(nextMinQty) !== "";
  const hasFolderId = nextFolderId !== undefined && nextFolderId !== null && String(nextFolderId) !== "";
  if (!hasMinQty && !hasFolderId) {
    return res.status(400).json({ error: "Provide minimum_quantity and/or folder_id." });
  }

  if (hasMinQty) {
    const qty = Number(nextMinQty);
    if (!Number.isInteger(qty) || qty < 0) {
      return res.status(400).json({ error: "minimum_quantity must be zero or more." });
    }
  }

  if (hasFolderId) {
    const folderId = Number(nextFolderId);
    const folder = db
      .prepare("SELECT id FROM inventory_folders WHERE id = ? AND owner_doctor_id IS NULL")
      .get(folderId);
    if (!folder) return res.status(404).json({ error: "Folder not found." });
  }

  try {
    db.transaction(() => {
      itemIds.forEach((itemId) => {
        const item = findItem(itemId, "ocs", null);
        if (!item) throw new Error(`OCS stock item not found: ${itemId}`);

        db.prepare(`
          UPDATE inventory
          SET
            minimum_quantity = COALESCE(?, minimum_quantity),
            folder_id = COALESCE(?, folder_id),
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(
          hasMinQty ? Number(nextMinQty) : null,
          hasFolderId ? Number(nextFolderId) : null,
          itemId,
        );
      });
    })();
  } catch (error) {
    return res.status(400).json({ error: error?.message || "Bulk edit failed." });
  }

  return res.status(201).json(getPayload(req));
});

router.post("/items/:id/actions", (req, res) => {
  ensureInfrastructure();
  if (req.auth.role !== "doctor" || !req.auth.doctor_id) {
    return res.status(403).json({ error: "Only doctor accounts can perform My Stock actions." });
  }

  const doctorId = Number(req.auth.doctor_id);
  const itemId = Number(req.params.id);
  const item = findItem(itemId, "doctor", doctorId);
  if (!item) return res.status(404).json({ error: "My Stock item not found." });

  let operation;
  try {
    operation = operationFor(req, `inventory:deduct:${itemId}`);
    const replay = operation.read();
    if (replay) return res.status(201).json({ ...getPayload(req), sale_billing: replay.saleBilling });
  } catch (error) { return res.status(error.status || 400).json({ error: error.message }); }

  const actionType = String(req.body.action_type || "").trim().toLowerCase();
  const quantity = Number(req.body.quantity || 0);
  const note = String(req.body.note || "").trim();
  if (actionType !== "stock_out") {
    return res.status(400).json({
      error: "Doctors can record sale, wastage, or expiry only. Request replenishment through a supply request.",
    });
  }
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return res.status(400).json({ error: "Quantity must be greater than zero." });
  }

  const STOCK_OUT_REASONS = new Set(["Wasted", "Expired", "Sale"]);
  let stockOutReason = null;
  if (actionType === "stock_out") {
    stockOutReason = String(req.body.reason || "").trim();
    if (!STOCK_OUT_REASONS.has(stockOutReason)) {
      return res.status(400).json({
        error: "Stock out reason must be Wasted, Expired, or Sale.",
      });
    }
  }

  const decoratedItem = decorateInventoryItems([item])[0] || item;
  const availableToUse = Number(decoratedItem.available_to_use ?? item.quantity ?? 0);
  const unbatchedQuantity = Number(decoratedItem.unbatched_quantity || 0);
  const selectedBatchId = Number(req.body.batch_id || req.body.lot_id || 0) || null;
  const legacyUnknownLot = Boolean(req.body.legacy_unknown_lot || req.body.legacy_lot);
  const legacyExplanation = String(req.body.legacy_explanation || req.body.source_explanation || "").trim();

  if (actionType === "stock_out" && (stockOutReason === "Wasted" || stockOutReason === "Expired")) {
    if (note.length < 8) {
      return res.status(400).json({
        error: "Record a meaningful reason (at least 8 characters) before confirming wastage or expiry.",
      });
    }
    if (!selectedBatchId && !legacyUnknownLot) {
      return res.status(400).json({
        error: "Select the affected bag lot, or confirm this is legacy/unknown lot stock.",
      });
    }
    if (legacyUnknownLot && legacyExplanation.length < 8) {
      return res.status(400).json({
        error: "Explain why the lot, batch or transfer receipt identity is unavailable.",
      });
    }
    if (legacyUnknownLot && quantity > unbatchedQuantity) {
      return res.status(409).json({
        error: `Legacy/unknown lot only covers ${unbatchedQuantity} unit(s) without a batch identity.`,
      });
    }
  }

  if (actionType === "stock_out" && stockOutReason === "Sale" && quantity > availableToUse) {
    return res.status(409).json({
      error: "Sale quantity cannot include expired or reserved stock. Reduce the quantity or write off expired units first.",
    });
  }

  if (actionType === "stock_out" && stockOutReason === "Sale" &&
      (Number(item.selling_price || 0) <= 0 || Number(item.cost_price || 0) <= 0)) {
    return res.status(409).json({
      error: "This item needs both a selling price and a cost price before it can be sold. Ask inventory to complete its pricing record.",
      code: "INVENTORY_PRICING_REQUIRED",
    });
  }

  if (actionType === "stock_out" && stockOutReason === "Sale" && isUnchargedConsumable(item)) {
    return res.status(409).json({
      error: `${item.item_name} is a cost-only consumable and cannot be charged directly to a patient. Deduct it through the related service or treatment.`,
      code: "UNCHARGED_CONSUMABLE_NOT_SALEABLE",
    });
  }

  let salePatient = null;
  if (actionType === "stock_out" && stockOutReason === "Sale") {
    const requestedPatientId = Number(req.body.patient_id || 0);
    if (!Number.isInteger(requestedPatientId) || requestedPatientId <= 0) {
      return res.status(400).json({
        error: "Select a patient before logging a Sale deduction.",
      });
    }

    const patientRow = db
      .prepare(`
        SELECT *
        FROM patients
        WHERE id = ?
          AND deleted_at IS NULL
          AND COALESCE(status, 'active') = 'active'
      `)
      .get(requestedPatientId);

    if (!patientRow?.id) {
      return res.status(404).json({
        error: "Selected patient was not found.",
      });
    }

    salePatient = {
      id: Number(patientRow.id),
      full_name: String(patientRow.full_name || "").trim(),
      patient_identifier: String(patientRow.patient_identifier || "").trim(),
    };
  }

  const dispensedOn = String(req.body.dispensed_on || new Date(Date.now()+4*3600000).toISOString().slice(0,10));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dispensedOn) || !Number.isFinite(Date.parse(dispensedOn)) || new Date(dispensedOn).toISOString().slice(0,10) !== dispensedOn) return res.status(400).json({error:'Enter a valid dispensing date.'});
  const saleConsultationId = Number(req.body.consultation_id || 0) || null;
  if (actionType === "stock_out" && stockOutReason === "Sale" && !saleConsultationId) {
    return res.status(400).json({
      error: "Select the doctor-owned consultation visit before recording a direct sale.",
      code: "CONSULTATION_REQUIRED",
    });
  }
  if (saleConsultationId) {
    try {
      assertDirectSaleConsultationBillable({
        consultationId: saleConsultationId,
        patientId: salePatient?.id || 0,
        doctorId,
        dispensedOn,
      });
    } catch (error) {
      return res.status(error.status || 400).json({
        error: error.message,
        code: error.code || "CONSULTATION_NOT_BILLABLE",
      });
    }
  }

  const movementType = actionType === "add" ? "in" : "out";
  const previousQuantity = Number(item.quantity || 0);
  const nextQuantity = movementType === "in" ? previousQuantity + quantity : previousQuantity - quantity;
  if (nextQuantity < 0) return res.status(400).json({ error: "Cannot remove more stock than available." });

  let saleBilling = null;
  try {
    db.transaction(() => {
      const replay = operation.read();
      if (replay) { saleBilling = replay.saleBilling; return; }
      if (movementType === "in") {
        const previousDeficit = Math.max(0, 0 - previousQuantity);
        const batchQty = Math.max(0, quantity - previousDeficit);
        if (batchQty > 0) {
          createBatch(itemId, batchQty, item.expiry_date || null, item.cost_price, {
            isNonExpiring: !item.expiry_date,
            allowBlank: true,
          });
        }
      } else {
        let consumed;
        if (actionType === "stock_out" && (stockOutReason === "Wasted" || stockOutReason === "Expired") && legacyUnknownLot) {
          consumed = { ok: true, allocations: [], legacy_unknown_lot: true };
        } else if (actionType === "stock_out" && selectedBatchId) {
          consumed = consumeSpecificBatch(itemId, selectedBatchId, quantity, {
            allowExpired: stockOutReason === "Expired" || stockOutReason === "Wasted",
            requireExpired: stockOutReason === "Expired",
          });
        } else {
          consumed = consumeStock(itemId, quantity, {
            healMissingBatches: false,
            includeExpired: stockOutReason === "Expired",
          });
        }
        if (!consumed.ok) {
          const err = new Error(consumed.error || "Insufficient stock.");
          err.status = 409;
          throw err;
        }
        req._stockOutConsumed = consumed;
      }

      const movementActionType = actionType === "stock_out" ? "stock_out" : actionType;
      const movementNote =
        actionType === "stock_out"
          ? [
              `Stock out (${stockOutReason})`,
              note ? note : null,
            ]
              .filter(Boolean)
              .join(" — ")
          : note || (actionType === "remove" ? "Removed from stock." : "Added to stock.");

      assertInventoryQuantityUpdate(
        itemId,
        nextQuantity,
        Number(req.body.expected_version ?? item.row_version ?? 0),
      );
      const movementId = recordMovement({
        itemId,
        movementType,
        quantity,
        previousQuantity,
        nextQuantity,
        actionType: movementActionType,
        note: movementNote,
        userId: req.auth.id,
        referenceType: null,
        referenceId: null,
        metaJson: JSON.stringify({
          performed_by_user_id: req.auth.id,
          performed_by_role: req.auth.role,
          performed_by_name: req.auth.full_name || req.auth.username || "",
          ...(actionType === "stock_out"
            ? {
                allocations: req._stockOutConsumed?.allocations || [],
                stock_out_reason: stockOutReason,
                stock_out_note: note || "",
                item_name: item.item_name,
                doctor_id: doctorId,
                batch_id: selectedBatchId || (req._stockOutConsumed?.allocations || []).map((row) => row.batch_id).filter(Boolean)[0] || null,
                legacy_unknown_lot: Boolean(legacyUnknownLot),
                source_identity_unavailable: Boolean(legacyUnknownLot),
                legacy_explanation: legacyUnknownLot ? legacyExplanation : "",
                resulting_balance: nextQuantity,
                admin_audit_action:
                  stockOutReason === "Sale"
                    ? "Sale"
                    : stockOutReason === "Expired"
                      ? "Expired"
                      : note === "Damage"
                        ? "Damage"
                        : stockOutReason,
                ...(stockOutReason === "Sale"
                  ? {
                      billing_status: "Pending Manual Entry",
                      dispensed_on: dispensedOn,
                      consultation_id: saleConsultationId,
                      patient_id: salePatient?.id ?? null,
                      patient_name: salePatient?.full_name || "",
                      patient_identifier: salePatient?.patient_identifier || "",
                    }
                  : {}),
              }
            : {}),
        }),
      });

      recordMovementAllocations(movementId, req._stockOutConsumed?.allocations || []);
      if (actionType === "stock_out" && stockOutReason === "Sale" && salePatient) {
        saleBilling = attachSaleDeductToPatientBill({
          patientId: salePatient.id,
          doctorId,
          item,
          quantity,
          movementId,
        });
      }
      operation.save({ saleBilling });
    }).immediate();
  } catch (error) {
    if (error instanceof InventoryVersionConflictError) {
      return res.status(409).json({
        error: error.message,
        code: "INVENTORY_VERSION_CONFLICT",
        inventory: getPayload(req),
      });
    }
    return res.status(error.status || 400).json({ error: error?.message || "Unable to process My Stock action." });
  }

  if (saleBilling?.attached && salePatient?.id) {
    try {
      publishPatientDataChange(salePatient.id, { reason: "billing" });
    } catch (publishError) {
      console.warn("[inventory] publishPatientDataChange failed:", publishError?.message || publishError);
    }
  }

  res.status(201).json({
    ...getPayload(req),
    sale_billing: saleBilling,
  });
});

router.post("/restock", (req, res) => {
  ensureInfrastructure();
  let override;
  try {
    override = assertRoutineOperatorAction(req.auth, req.body, "Transfer to doctor bag");
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message });
  }

  const ocsItemId = Number(req.body.ocs_item_id || 0);
  const doctorId = Number(req.body.doctor_id || 0);
  const quantity = Number(req.body.quantity || 0);
  const note = String(req.body.note || "").trim();
  if (!ocsItemId || !doctorId || !Number.isInteger(quantity) || quantity <= 0) {
    return res.status(400).json({ error: "ocs_item_id, doctor_id, and a positive whole-number quantity are required." });
  }

  const doctor = db.prepare("SELECT id, full_name FROM doctors WHERE id = ? AND deleted_at IS NULL").get(doctorId);
  if (!doctor) return res.status(404).json({ error: "Doctor not found." });
  const source = findItem(ocsItemId, "ocs", null);
  if (!source) return res.status(404).json({ error: "OCS stock item not found." });
  const preview = previewAllocations(ocsItemId, quantity, { includeExpired: false });
  if (!preview.can_fulfil || quantity > preview.available_to_transfer) {
    return res.status(400).json({
      error: "Cannot transfer more than available-to-transfer stock. Active reservations and expired batches are excluded.",
      preview,
    });
  }

  const targetExisting = db
    .prepare(`
      SELECT *
      FROM inventory
      WHERE stock_scope = 'doctor'
        AND inventory.owner_doctor_id = ?
        AND folder_id = ?
        AND item_name = ?
        AND archived_at IS NULL
      LIMIT 1
    `)
    .get(doctorId, source.folder_id, source.item_name);
  const transactionId = createTransferTransactionId();
  const receiptReference = `/inventory/receipts/${transactionId}`;

  try {
    db.transaction(() => {
      consumeAllocatedBatches(preview.allocations);

      const sourceAdjusted = assertInventoryQuantityAdjust(source.id, -quantity);
      const sourceMovementId = recordMovement({
        itemId: source.id,
        movementType: "out",
        quantity,
        previousQuantity: sourceAdjusted.previousQuantity,
        nextQuantity: sourceAdjusted.nextQuantity,
        actionType: "restock_out",
        note: override.override
          ? `${note || "Restocked to doctor stock"} · override: ${override.reason}`
          : note || "Restocked to doctor stock",
        userId: req.auth.id,
        referenceType: "doctor",
        referenceId: doctorId,
      metaJson: JSON.stringify({
        doctor_name: doctor.full_name,
        performed_by_user_id: req.auth.id,
        performed_by_role: req.auth.role,
        performed_by_name: req.auth.full_name || req.auth.username || "",
        transaction_id: transactionId,
        receipt_reference: receiptReference,
        issued_by_name: req.auth.full_name || req.auth.username || "",
        received_by_name: doctor.full_name,
        transfer_allocations: preview.allocations,
        operational_override: Boolean(override.override),
        override_reason: override.reason || "",
      }),
      });
      recordMovementAllocations(sourceMovementId, preview.allocations);

      let targetItemId;
      let targetPrev = 0;
      let targetNext = quantity;
      if (targetExisting) {
        targetItemId = targetExisting.id;
        const targetAdjusted = assertInventoryQuantityAdjust(targetItemId, quantity);
        targetPrev = targetAdjusted.previousQuantity;
        targetNext = targetAdjusted.nextQuantity;
      } else {
        const created = db
          .prepare(`
            INSERT INTO inventory (
              item_name, folder_id, stock_scope, owner_doctor_id, quantity, minimum_quantity, unit,
              cost_price, selling_price, notes, attributes, moa_notes, expiry_date,
              catalogue_key, is_cost_only, updated_at
            )
            VALUES (?, ?, 'doctor', ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
          `)
          .run(
            source.item_name,
            source.folder_id,
            doctorId,
            quantity,
            source.minimum_quantity,
            source.unit,
            source.cost_price,
            source.selling_price,
            source.attributes || "",
            source.moa_notes || "",
            source.expiry_date || null,
            String(source.catalogue_key || "").trim(),
            Number(source.is_cost_only || 0) === 1 ? 1 : 0,
          );
        targetItemId = Number(created.lastInsertRowid);
      }

      allocateRestockBatchesToPositive(targetItemId, preview.allocations, targetPrev);
      const targetMovementId = recordMovement({
        itemId: targetItemId,
        movementType: "in",
        quantity,
        previousQuantity: targetPrev,
        nextQuantity: targetNext,
        actionType: "restock_in",
        note: note || "Received from OCS stock",
        userId: req.auth.id,
        referenceType: "doctor",
        referenceId: doctorId,
      metaJson: JSON.stringify({
        performed_by_user_id: req.auth.id,
        performed_by_role: req.auth.role,
        performed_by_name: req.auth.full_name || req.auth.username || "",
        transaction_id: transactionId,
        receipt_reference: receiptReference,
        issued_by_name: req.auth.full_name || req.auth.username || "",
        received_by_name: doctor.full_name,
      }),
      });
      recordMovementAllocations(targetMovementId, preview.allocations);
    recordAudit({
      actionType: "restock_doctor",
      itemId: source.id,
      itemName: source.item_name,
      quantity,
      targetDoctorId: doctorId,
      targetDoctorName: doctor.full_name,
      performedByUserId: req.auth.id,
      performedByRole: req.auth.role,
      performedByName: req.auth.full_name || req.auth.username || "",
      metaJson: JSON.stringify({
        source_item_id: source.id,
        target_item_id: targetItemId,
        transaction_id: transactionId,
        receipt_reference: receiptReference,
      }),
    });
    })();
  } catch (err) {
    return res.status(400).json({ error: err?.message || "Restock failed." });
  }

  res.status(201).json({
    ...getPayload(req),
    restock_receipt: buildReceiptByTransaction(transactionId),
  });
});

router.get("/emergency-restock-capability", (req, res) => {
  if (req.auth.role !== "doctor") {
    return res.json({ enabled: false });
  }
  return res.json({ enabled: isDoctorEmergencyRestockEnabled() });
});

router.post("/restock/my-inventory", (req, res) => {
  ensureInfrastructure();
  if (req.auth.role !== "doctor" || !req.auth.doctor_id) {
    return res.status(403).json({ error: "Only doctor accounts can restock personal inventory." });
  }
  if (!isDoctorEmergencyRestockEnabled()) {
    return res.status(403).json({
      error: "Direct doctor restocking is disabled. Create a supply request so an operator can prepare the stock.",
    });
  }
  const reason = String(req.body?.reason || "").trim();
  if (reason.length < 10 || reason.length > 500) {
    return res.status(400).json({
      error: "Emergency stock transfer requires a reason between 10 and 500 characters.",
    });
  }
  if (req.body?.confirm !== true && req.body?.confirmed !== true) {
    return res.status(400).json({ error: "Confirm the emergency stock transfer before continuing." });
  }

  const doctorId = Number(req.auth.doctor_id || 0);
  const requests = Array.isArray(req.body.items) ? req.body.items : [];
  if (!requests.length) {
    return res.status(400).json({ error: "At least one restock item is required." });
  }

  const sanitized = requests
    .map((entry) => ({
      ocs_item_id: Number(entry?.ocs_item_id || 0),
      quantity: Number(entry?.quantity || 0),
      expected_version: Number(entry?.expected_version || 0),
    }))
    .filter((entry) => entry.ocs_item_id && Number.isInteger(entry.quantity) && entry.quantity > 0 && Number.isInteger(entry.expected_version) && entry.expected_version > 0);

  if (!sanitized.length) {
    return res.status(400).json({ error: "Each restock item must include ocs_item_id, positive quantity, and expected_version." });
  }

  const doctor = db.prepare("SELECT id, full_name FROM doctors WHERE id = ? AND deleted_at IS NULL").get(doctorId);
  if (!doctor) {
    return res.status(404).json({ error: "Doctor profile not found." });
  }
  const transactionId = createTransferTransactionId();
  const receiptReference = `/inventory/receipts/${transactionId}`;

  try {
    db.transaction(() => {
      for (const request of sanitized) {
        const source = findItem(request.ocs_item_id, "ocs", null);
        if (!source) {
          throw new Error("One or more OCS stock items were not found.");
        }
        if (Number(source.row_version || 0) !== request.expected_version) {
          throw Object.assign(
            new Error(`${source.item_name} changed since this transfer was prepared. Refresh and try again.`),
            { status: 409, code: "STALE_INVENTORY_VERSION" },
          );
        }

        const sourceQty = Number(source.quantity || 0);
        const atp = availableToPromise(source.id);
        if (atp < request.quantity) {
          throw Object.assign(
            new Error(`Insufficient unreserved OCS stock for ${source.item_name}. ${atp} available.`),
            { status: 409 },
          );
        }

        const consumed = consumeBatches(source.id, request.quantity, { includeExpired: false });
        if (!consumed.ok) {
          throw Object.assign(
            new Error(consumed.error || `Insufficient unexpired unreserved FEFO stock for ${source.item_name}.`),
            { status: 409 },
          );
        }

        const sourceNext = sourceQty - request.quantity;
        const sourceUpdated = updateInventoryQuantity(source.id, sourceNext, {
          expectedVersion: request.expected_version,
        });
        if (!sourceUpdated?.ok) {
          throw Object.assign(
            new Error(`${source.item_name} changed while the transfer was being posted. Refresh and try again.`),
            { status: 409, code: "STALE_INVENTORY_VERSION" },
          );
        }
        const sourceMovementId = recordMovement({
          itemId: source.id,
          movementType: "out",
          quantity: request.quantity,
          previousQuantity: sourceQty,
          nextQuantity: sourceNext,
          actionType: "restock_out",
          note: `Emergency stock transfer: ${reason}`,
          userId: req.auth.id,
          referenceType: "doctor",
          referenceId: doctorId,
          metaJson: JSON.stringify({
            emergency_override: true,
            emergency_reason: reason,
            doctor_id: doctorId,
            doctor_name: doctor.full_name,
            performed_by_user_id: req.auth.id,
            performed_by_role: req.auth.role,
            performed_by_name: req.auth.full_name || req.auth.username || "",
            transaction_id: transactionId,
            receipt_reference: receiptReference,
            issued_by_name: req.auth.full_name || req.auth.username || "",
            received_by_name: doctor.full_name,
            transfer_allocations: consumed.allocations,
          }),
        });
        recordMovementAllocations(sourceMovementId, consumed.allocations);

        const targetExisting = db
          .prepare(`
            SELECT *
            FROM inventory
            WHERE stock_scope = 'doctor'
              AND owner_doctor_id = ?
              AND folder_id = ?
              AND item_name = ?
              AND archived_at IS NULL
            LIMIT 1
          `)
          .get(doctorId, source.folder_id, source.item_name);

        let targetItemId;
        let targetPrev = 0;
        let targetNext = request.quantity;
        if (targetExisting) {
          targetItemId = Number(targetExisting.id);
          targetPrev = Number(targetExisting.quantity || 0);
          targetNext = targetPrev + request.quantity;
          updateInventoryQuantity(targetItemId, targetNext);
        } else {
          const created = db
            .prepare(`
              INSERT INTO inventory (
                item_name, folder_id, stock_scope, owner_doctor_id, quantity, minimum_quantity, unit,
                cost_price, selling_price, notes, attributes, moa_notes, expiry_date,
                catalogue_key, is_cost_only, updated_at
              )
              VALUES (?, ?, 'doctor', ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            `)
            .run(
              source.item_name,
              source.folder_id,
              doctorId,
              request.quantity,
              source.minimum_quantity,
              source.unit,
              source.cost_price,
              source.selling_price,
              source.attributes || "",
              source.moa_notes || "",
              source.expiry_date || null,
              String(source.catalogue_key || "").trim(),
              Number(source.is_cost_only || 0) === 1 ? 1 : 0,
            );
          targetItemId = Number(created.lastInsertRowid);
        }

        allocateRestockBatchesToPositive(targetItemId, consumed.allocations, targetPrev);
        const soonestExpiry = consumed.allocations.find((row) => row.expiry_date)?.expiry_date || null;
        if (soonestExpiry) {
          db.prepare("UPDATE inventory SET expiry_date = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(
            soonestExpiry,
            targetItemId,
          );
        }
        const targetMovementId = recordMovement({
          itemId: targetItemId,
          movementType: "in",
          quantity: request.quantity,
          previousQuantity: targetPrev,
          nextQuantity: targetNext,
          actionType: "restock_in",
          note: `Emergency stock transfer: ${reason}`,
          userId: req.auth.id,
          referenceType: "doctor",
          referenceId: doctorId,
          metaJson: JSON.stringify({
            emergency_override: true,
            emergency_reason: reason,
            doctor_id: doctorId,
            performed_by_user_id: req.auth.id,
            performed_by_role: req.auth.role,
            performed_by_name: req.auth.full_name || req.auth.username || "",
            transaction_id: transactionId,
            receipt_reference: receiptReference,
            issued_by_name: req.auth.full_name || req.auth.username || "",
            received_by_name: doctor.full_name,
            transfer_allocations: consumed.allocations,
          }),
        });
        recordMovementAllocations(targetMovementId, consumed.allocations);
        recordAudit({
          actionType: "emergency_stock_transfer",
          itemId: source.id,
          itemName: source.item_name,
          quantity: request.quantity,
          reason,
          targetDoctorId: doctorId,
          targetDoctorName: doctor.full_name,
          performedByUserId: req.auth.id,
          performedByRole: req.auth.role,
          performedByName: req.auth.full_name || req.auth.username || "",
          metaJson: JSON.stringify({
            emergency_override: true,
            emergency_reason: reason,
            source_item_id: source.id,
            target_item_id: targetItemId,
            transaction_id: transactionId,
            receipt_reference: receiptReference,
            restocked_at: new Date().toISOString(),
          }),
        });
      }
    })();
  } catch (error) {
    return res.status(error.status || 400).json({ error: error?.message || "Doctor restock failed." });
  }

  void sendPushToRole("operator", {
    title: "Emergency stock transfer",
    body: `Dr. ${doctor.full_name} used an emergency transfer (${reason}).`,
    url: "/inventory",
    icon: "/icon-192.png",
    tag: `emergency-restock-${transactionId}`,
  }).catch((error) => {
    console.warn("[push] emergency restock operator notify failed:", error?.message || error);
  });
  void sendPushToRole("admin", {
    title: "Emergency stock transfer",
    body: `Dr. ${doctor.full_name} used an emergency transfer (${reason}).`,
    url: "/inventory",
    icon: "/icon-192.png",
    tag: `emergency-restock-${transactionId}`,
  }).catch((error) => {
    console.warn("[push] emergency restock admin notify failed:", error?.message || error);
  });

  res.status(201).json({
    ...getPayload(req, null, "my"),
    restock_receipt: buildReceiptByTransaction(transactionId),
    emergency_override: true,
  });
});

router.get("/staging/csv-template", (req, res) => {
  ensureInfrastructure();
  if (!isWarehouseViewer(req.auth.role)) {
    return res.status(403).json({ error: "Only admin/operator can download the Bulk Delivery template." });
  }
  const csv = csvShipmentTemplate();
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="ocs-shipment-template.csv"');
  return res.status(200).send(csv);
});

router.post("/staging/preview-csv", (req, res) => {
  ensureInfrastructure();
  try {
    assertRoutineOperatorAction(req.auth, req.body, "Preview Bulk Delivery");
  } catch (error) {
    if (req.auth.role !== "admin" && req.auth.role !== "operator") {
      return res.status(error.status || 403).json({ error: error.message });
    }
  }
  try {
    const preview = parseShipmentUpload(req.body);
    return res.json({
      preview: preview.summary,
      rows: preview.rows,
      supplier: String(req.body.supplier || "").trim(),
      delivery_note: String(req.body.delivery_note || req.body.invoice_reference || "").trim(),
    });
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }
});

router.post("/staging/import-csv", (req, res) => {
  ensureInfrastructure();
  try {
    assertRoutineOperatorAction(req.auth, req.body, "Save a Bulk Delivery");
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message });
  }
  const supplier = String(req.body.supplier || "").trim();
  const deliveryNote = String(req.body.delivery_note || req.body.invoice_reference || "").trim();
  const importOperationId = String(req.body.operation_id || req.get("Idempotency-Key") || "").trim();
  if (supplier.length < 2 || deliveryNote.length < 2) {
    return res.status(400).json({
      error: "Supplier and delivery-note reference are required for Bulk Delivery.",
      code: "SHIPMENT_REFERENCE_REQUIRED",
    });
  }
  let receivedDate;
  try {
    receivedDate = parseReceivedDate(String(req.body.received_date || "").trim() || getTodayLocal(), { required: true });
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }
  if (!importOperationId) {
    return res.status(400).json({
      error: "A stable Bulk Delivery reference is required.",
      code: "SHIPMENT_OPERATION_ID_REQUIRED",
    });
  }
  const existingShipment = db.prepare(`
    SELECT id, status
    FROM inventory_shipments
    WHERE lower(trim(supplier)) = lower(trim(?))
      AND lower(trim(delivery_note)) = lower(trim(?))
    ORDER BY id ASC
    LIMIT 1
  `).get(supplier, deliveryNote);
  if (existingShipment) {
    return res.status(409).json({
      error: "This supplier delivery note has already been imported.",
      code: "DUPLICATE_SHIPMENT_DELIVERY_NOTE",
      shipment_id: Number(existingShipment.id),
      shipment_status: existingShipment.status,
    });
  }
  let parsed;
  try {
    parsed = parseShipmentUpload(req.body);
  } catch (error) {
    return res.status(error.status || 400).json({
      error: error.message,
      import_summary: { imported: 0, skipped: 0, skipped_rows: [] },
    });
  }
  const validRows = parsed.valid_rows;
  const skippedRows = parsed.invalid_rows.map((row) => ({
    line: row.line,
    reason: row.errors.join("; "),
  }));
  if (!validRows.length) {
    return res.status(400).json({
      error: "No valid rows found in this delivery.",
      import_summary: {
        imported: 0,
        skipped: skippedRows.length,
        skipped_rows: skippedRows.slice(0, 25),
        preview: parsed.summary,
      },
    });
  }

  const shipmentId = createShipmentFromImport({
    supplier,
    deliveryNote,
    receivedDate,
    operationId: importOperationId,
    userId: req.auth.id,
    rows: validRows,
    skipped: skippedRows.length,
  });
  const insert = db.prepare(`
    INSERT INTO inventory_staging (
      folder_id, item_name, quantity, minimum_quantity, unit, cost_price, selling_price,
      attributes, moa_notes, expiry_date, status, created_by_user_id, shipment_id, is_non_expiring,
      exclude_reason, excluded_by_user_id, excluded_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of validRows) {
    insert.run(
      row.folder_id,
      row.item_name,
      row.quantity,
      row.minimum_quantity,
      row.unit,
      row.cost_price,
      row.selling_price,
      row.attributes,
      row.moa_notes,
      row.expiry_date,
      "pending",
      req.auth.id,
      shipmentId,
      row.is_non_expiring,
      "",
      null,
      null,
    );
  }
  const excludeInsert = db.prepare(`
    INSERT INTO inventory_staging (
      folder_id, item_name, quantity, minimum_quantity, unit, cost_price, selling_price,
      attributes, moa_notes, expiry_date, status, created_by_user_id, shipment_id, is_non_expiring,
      exclude_reason, excluded_by_user_id, excluded_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'excluded', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `);
  for (const row of parsed.invalid_rows) {
    if (!row.folder_id) continue;
    excludeInsert.run(
      row.folder_id,
      row.item_name || `Line ${row.line}`,
      row.quantity || 0,
      row.minimum_quantity || 0,
      row.unit || "unit",
      row.cost_price || 0,
      row.selling_price || 0,
      row.attributes || "",
      row.moa_notes || "",
      row.expiry_date,
      req.auth.id,
      shipmentId,
      row.is_non_expiring || 0,
      row.errors.join("; ").slice(0, 500),
      req.auth.id,
    );
  }
  const importSummary = {
    imported: validRows.length,
    skipped: skippedRows.length,
    skipped_rows: skippedRows.slice(0, 25),
    shipment_id: shipmentId,
    preview: parsed.summary,
  };
  res.status(201).json({
    ...getPayload(req),
    import_summary: importSummary,
    shipment: getShipment(shipmentId),
  });
});

router.post("/staging/:id/release", (req, res) => {
  ensureInfrastructure();
  try {
    assertRoutineOperatorAction(req.auth, req.body, "Add Bulk Delivery to stock");
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message });
  }
  const stagingId = Number(req.params.id);
  const row = db.prepare("SELECT * FROM inventory_staging WHERE id = ?").get(stagingId);
  if (!row) return res.status(404).json({ error: "Staging row not found." });
  if (row.status === "released") {
    return res.status(200).json({ ...getPayload(req), idempotent: true });
  }
  if (row.status !== "pending") {
    return res.status(400).json({ error: "Only pending staging rows can be released." });
  }
  try {
    db.transaction(() => {
      releaseStagingRows({
        rows: [row],
        userId: req.auth.id,
        shipmentId: row.shipment_id || null,
        actor: {
          displayName: req.auth.full_name || req.auth.username || "",
          role: req.auth.role,
        },
      });
    })();
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    return res.status(400).json({ error: error.message || "Unable to release staging row." });
  }
  publishInventoryResyncBroadcast({ reason: "staging_released" });
  res.status(201).json(getPayload(req));
});

router.get("/shipments", (req, res) => {
  ensureInfrastructure();
  if (!["admin", "operator"].includes(req.auth.role)) {
    return res.status(403).json({ error: "Only admin/operator can view Bulk Delivery." });
  }
  return res.json({ shipments: listShipments() });
});

router.get("/shipments/:id", (req, res) => {
  ensureInfrastructure();
  if (!["admin", "operator"].includes(req.auth.role)) {
    return res.status(403).json({ error: "Only admin/operator can view Bulk Delivery." });
  }
  const shipment = getShipment(req.params.id);
  if (!shipment) return res.status(404).json({ error: "Bulk Delivery record not found." });
  return res.json({ shipment });
});

router.post("/shipments/:id/exclude", (req, res) => {
  ensureInfrastructure();
  try {
    assertRoutineOperatorAction(req.auth, req.body, "Leave Bulk Delivery lines out");
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message });
  }
  try {
    const shipment = excludeShipmentLines({
      shipmentId: Number(req.params.id),
      lines: req.body?.lines || req.body?.exclude || [],
      userId: req.auth.id,
      actor: {
        displayName: req.auth.full_name || req.auth.username || "",
        role: req.auth.role,
      },
    });
    return res.json({ shipment, ...getPayload(req) });
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }
});

router.post("/shipments/:id/release", (req, res) => {
  ensureInfrastructure();
  try {
    assertRoutineOperatorAction(req.auth, req.body, "Add Bulk Delivery to stock");
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message });
  }
  const exclude = Array.isArray(req.body?.exclude) ? req.body.exclude : [];
  const mode = String(req.body?.mode || "all_valid");
  if (mode === "selected") {
    if (!Array.isArray(req.body?.row_ids) || !req.body.row_ids.length) {
      return res.status(400).json({ error: "row_ids is required and must contain at least one Bulk Delivery line." });
    }
  }
  const rowIds = mode === "selected" ? req.body.row_ids.map(Number) : [];
  try {
    const result = db.transaction(() => {
      if (exclude.length) {
        excludeShipmentLines({
          shipmentId: Number(req.params.id),
          lines: exclude,
          userId: req.auth.id,
          actor: {
            displayName: req.auth.full_name || req.auth.username || "",
            role: req.auth.role,
          },
        });
      }
      return bulkReleaseShipment({
        shipmentId: Number(req.params.id),
        rowIds: mode === "selected" ? rowIds : undefined,
        requireSelection: mode === "selected",
        userId: req.auth.id,
        actor: {
          displayName: req.auth.full_name || req.auth.username || "",
          role: req.auth.role,
        },
      });
    })();
    return res.status(result.idempotent ? 200 : 201).json({
      ...getPayload(req),
      shipment: result.shipment,
      receipt: result.receipt,
      summary: result.summary,
      transaction_id: result.transactionId || result.receipt?.transaction_id || null,
      idempotent: result.idempotent,
    });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    return res.status(400).json({ error: error.message || "Unable to add this Bulk Delivery to stock." });
  }
});

router.get("/stocktake/scope", (req, res) => {
  ensureInfrastructure();
  if (!["admin", "operator"].includes(req.auth.role)) {
    return res.status(403).json({ error: "Only admin/operator can preview a stock count scope." });
  }
  try {
    const preview = previewStocktakeScope({
      folderId: req.query?.folder_id ? Number(req.query.folder_id) : null,
      ownerDoctorId: req.query?.doctor_id ? Number(req.query.doctor_id) : null,
      itemIds: Array.isArray(req.query?.item_ids)
        ? req.query.item_ids
        : String(req.query?.item_ids || "")
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
    });
    return res.json(preview);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message, ...(error.extra || {}) });
    throw error;
  }
});

router.post("/stocktake/sessions", (req, res) => {
  ensureInfrastructure();
  try {
    assertRoutineOperatorAction(req.auth, req.body, "Start a stock count session");
    const session = db.transaction(() =>
      createStocktakeSession({
        folderId: req.body?.folder_id ? Number(req.body.folder_id) : null,
        ownerDoctorId: req.body?.doctor_id || req.body?.owner_doctor_id
          ? Number(req.body.doctor_id || req.body.owner_doctor_id)
          : null,
        itemIds: Array.isArray(req.body?.item_ids) ? req.body.item_ids : [],
        userId: req.auth.id,
        notes: String(req.body?.notes || "").trim(),
        confirmAll: Boolean(req.body?.confirm_all || req.body?.confirm_full_catalogue),
        expectedItemCount: req.body?.expected_item_count ?? req.body?.expectedItemCount,
        scopeToken: req.body?.scope_token || req.body?.scopeToken || "",
      }),
    ).immediate();
    return res.status(201).json({ session });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message, ...(error.extra || {}) });
    throw error;
  }
});

router.get("/stocktake/sessions", (req, res) => {
  ensureInfrastructure();
  if (!["admin", "operator"].includes(req.auth.role)) {
    return res.status(403).json({ error: "Only admin/operator can view stock count sessions." });
  }
  return res.json({ sessions: listStocktakeSessions() });
});

router.get("/stocktake/sessions/:id", (req, res) => {
  ensureInfrastructure();
  if (!["admin", "operator"].includes(req.auth.role)) {
    return res.status(403).json({ error: "Only admin/operator can view stock count sessions." });
  }
  const session = getStocktakeSession(req.params.id, { role: req.auth.role, reviewCounted: req.query.review_counted === "1" });
  if (!session) return res.status(404).json({ error: "Stock count session not found." });
  return res.json({ session });
});

router.patch("/stocktake/sessions/:id", (req, res) => {
  ensureInfrastructure();
  try {
    assertRoutineOperatorAction(req.auth, req.body, "Record stock count quantities");
    const session = saveStocktakeCounts(Number(req.params.id), req.body?.lines || [], req.auth.id);
    return res.json({ session });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message, conflicts: error.conflicts });
    throw error;
  }
});

router.post("/stocktake/sessions/:id/recount", (req, res) => {
  ensureInfrastructure();
  try {
    assertRoutineOperatorAction(req.auth, req.body, "Recount conflicted stock count lines");
    const session = recountStocktakeLines(Number(req.params.id), req.body?.lines || [], req.auth.id);
    return res.json({ session });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({
        error: error.message,
        conflicts: error.conflicts || undefined,
        session: error.session || undefined,
      });
    }
    throw error;
  }
});

router.post("/stocktake/sessions/:id/submit", (req, res) => {
  ensureInfrastructure();
  try {
    assertRoutineOperatorAction(req.auth, req.body, "Submit a stock count session");
    const session = submitStocktakeSession(Number(req.params.id), req.auth.id, {
      finishCounted: Boolean(req.body?.finish_counted),
      reviewToken: req.body?.review_token ?? null,
      reviewLines: Array.isArray(req.body?.review_lines) ? req.body.review_lines : [],
    });
    return res.json({ session });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({
        error: error.message,
        conflicts: error.conflicts || undefined,
        session: error.session || undefined,
      });
    }
    throw error;
  }
});

router.post("/stocktake/sessions/:id/cancel", (req, res) => {
  ensureInfrastructure();
  if (!["admin", "operator"].includes(req.auth.role)) {
    return res.status(403).json({ error: "Only an operator or administrator can cancel a stock count." });
  }
  try {
    const session = cancelStocktakeSession(Number(req.params.id), req.auth.id);
    return res.json({ session });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    throw error;
  }
});

router.patch("/stocktake/sessions/:id/new-lots", (req, res) => {
  ensureInfrastructure();
  if (!["admin", "operator"].includes(req.auth.role)) {
    return res.status(403).json({ error: "Only operators or administrators can register a new counted lot." });
  }
  try {
    const session = saveStocktakeNewLots(Number(req.params.id), req.body?.lines || [], {
      role: req.auth.role,
    });
    return res.json({ session });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    throw error;
  }
});

router.post("/stocktake/sessions/:id/review", (req, res) => {
  ensureInfrastructure();
  try {
    const session = reviewStocktakeSession(Number(req.params.id), {
      decision: String(req.body?.decision || "").toLowerCase(),
      reason: req.body?.reason || "",
      userId: req.auth.id,
      role: req.auth.role,
    });
    return res.json({ session });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    throw error;
  }
});

router.post("/stocktake/sessions/:id/opening-balance", (req, res) => {
  ensureInfrastructure();
  if (req.auth.role !== "admin") return res.status(403).json({ error: "Administrator approval is required." });
  if (req.body?.confirm !== true) return res.status(400).json({ error: "Confirm setting the warehouse opening balance." });
  try {
    return res.json(applyWarehouseOpeningBalance(Number(req.params.id), {
      userId: req.auth.id, role: req.auth.role, displayName: req.auth.full_name || req.auth.username,
    }));
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    throw error;
  }
});

router.post("/stocktake/sessions/:id/apply", (req, res) => {
  ensureInfrastructure();
  if (req.auth.role !== "admin") {
    return res.status(403).json({ error: "Only an admin can apply stock count adjustments." });
  }
  try {
    if (Array.isArray(req.body?.lines) && req.body.lines.length) {
      saveStocktakeNewLots(Number(req.params.id), req.body.lines, { role: req.auth.role });
    }
    const result = applyStocktakeSession(Number(req.params.id), req.auth.id, {
        displayName: req.auth.full_name || req.auth.username || "",
        role: req.auth.role,
      });
    return res.json({
      session: result.session,
      idempotent: result.idempotent,
      transaction_id: result.transactionId || result.session?.applied_transaction_id || null,
    });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({
        error: error.message,
        conflicts: error.conflicts || undefined,
        session: error.session || undefined,
      });
    }
    throw error;
  }
});

router.get("/stocktake/sessions/:id/export.csv", (req, res) => {
  ensureInfrastructure();
  if (!["admin", "operator"].includes(req.auth.role)) {
    return res.status(403).json({ error: "Only admin/operator can export stock count sessions." });
  }
  const session = getStocktakeSession(req.params.id, { role: req.auth.role });
  if (!session) return res.status(404).json({ error: "Stock count session not found." });
  const showSystem = session.items?.some((row) => row.system_quantity != null);
  const lines = showSystem
    ? [
        ["Item", "Last count", "Last count date", "Since then", "What moved", "Expected", "This count", "Difference", "Reason"].join(","),
        ...(session.items || []).map((row) =>
          [
            row.item_name,
            row.previous_count_quantity ?? "",
            row.previous_count_at || "",
            row.movement_since_quantity ?? "",
            JSON.stringify((row.movements_since || []).map((entry) => entry.summary).join("; ")),
            row.expected_quantity ?? row.system_quantity,
            row.left_unchanged ? "" : row.physical_quantity,
            row.left_unchanged ? "" : row.variance,
            JSON.stringify(row.left_unchanged ? "Left unchanged" : row.reason || ""),
          ].join(","),
        ),
      ]
    : [
        ["Item", "Physical qty", "Reason"].join(","),
        ...(session.items || []).map((row) =>
          [
            row.item_name,
            row.left_unchanged ? "" : row.physical_quantity,
            JSON.stringify(row.left_unchanged ? "Left unchanged" : row.reason || ""),
          ].join(","),
        ),
      ];
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="stock-count-${session.id}.csv"`);
  return res.status(200).send(lines.join("\n"));
});

router.post("/stocktake", (req, res) => {
  ensureInfrastructure();
  return res.status(410).json({
    error: "One-row stock count is no longer available. Use a stock count session so counts stay blind, concurrent, and approved.",
    use: "POST /api/inventory/stocktake/sessions",
  });
});

router.delete("/items/:id", (req, res) => {
  ensureInfrastructure();
  const role = req.auth.role;
  if (role === "doctor") {
    return res.status(403).json({ error: "Doctors cannot delete inventory records." });
  }
  if (role !== "admin") {
    return res.status(403).json({
      error: "Only an administrator can archive master catalogue items.",
    });
  }

  const itemId = Number(req.params.id);
  const item = db.prepare("SELECT * FROM inventory WHERE id = ?").get(itemId);
  if (!item) return res.status(404).json({ error: "Stock item not found." });
  if (item.stock_scope !== "ocs" || item.owner_doctor_id != null) {
    return res.status(409).json({
      error: "Only an empty OCS master catalogue item can be archived. Doctor-bag records remain part of the stock ledger.",
    });
  }

  if (item.archived_at) {
    return res.status(409).json({ error: "This catalogue item is already archived." });
  }
  const liveBatchQuantity = Number(db.prepare(`
    SELECT COALESCE(SUM(quantity_remaining), 0) AS quantity
    FROM inventory_batches
    WHERE item_id = ? AND quantity_remaining > 0
  `).get(itemId)?.quantity || 0);
  const reservedQuantity = Number(db.prepare(`
    SELECT COALESCE(SUM(quantity), 0) AS quantity
    FROM inventory_reservations
    WHERE inventory_id = ? AND status = 'active'
  `).get(itemId)?.quantity || 0);
  if (Number(item.quantity || 0) !== 0 || liveBatchQuantity !== 0 || reservedQuantity !== 0) {
    return res.status(409).json({
      error: "Archive blocked: reduce on-hand stock, live batch balances, and active reservations to zero first.",
      code: "INVENTORY_ARCHIVE_NOT_EMPTY",
      on_hand_quantity: Number(item.quantity || 0),
      live_batch_quantity: liveBatchQuantity,
      reserved_quantity: reservedQuantity,
    });
  }
  db.prepare(`
    UPDATE inventory
    SET archived_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(itemId);
  recordAudit({
    actionType: "archive_item",
    itemId,
    itemName: item.item_name,
    quantity: Number(item.quantity || 0),
    reason: String(req.body?.reason || "").trim() || "Inventory item archived",
    targetDoctorId: item.owner_doctor_id || null,
    performedByUserId: req.auth?.id || null,
    performedByRole: req.auth?.role || "",
    performedByName: req.auth?.full_name || req.auth?.username || "",
    metaJson: JSON.stringify({ stock_scope: item.stock_scope || null }),
  });
  publishInventoryResyncBroadcast({ reason: "item_archived" });
  return res.status(200).json({ archived: true, id: itemId });
});

module.exports = router;
