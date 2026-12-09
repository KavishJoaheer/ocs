"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ocs-opening-balance-"));
process.env.DB_PATH = path.join(directory, "test.db");
process.env.NODE_ENV = "test";
const { db, initializeDatabase } = require("../src/db");
const { applyWarehouseOpeningBalance, createStocktakeSession, getStocktakeSession, previewStocktakeScope, stocktakeQueueStatsFromDatabase } = require("../src/lib/inventoryOperations");
const { releaseBatchQuarantine } = require("../src/lib/inventoryQuarantine");
const { decorateInventoryItems } = require("../src/lib/inventoryStockState");

after(() => {
  db.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("only the submitted warehouse count becomes an audited, atomic, one-time opening balance", () => {
  initializeDatabase();
  const admin = db.prepare("SELECT id AS userId, role FROM users WHERE role='admin' LIMIT 1").get();
  const operator = db.prepare("SELECT id AS userId, role FROM users WHERE role='operator' LIMIT 1").get();
  const folder = db.prepare("SELECT id FROM inventory_folders LIMIT 1").get().id;
  db.prepare(`INSERT INTO inventory_stocktake_sessions(id,status,created_at,submitted_by_user_id)
    VALUES (32,'submitted','2026-12-09 18:00:00',?)`).run(operator.userId);
  const add = db.prepare("INSERT INTO inventory(item_name,folder_id,quantity,stock_scope,unit) VALUES (?, ?, 5, 'ocs','unit')");
  const line = db.prepare(`INSERT INTO inventory_stocktake_session_items
    (session_id,inventory_id,system_quantity,expected_quantity,expected_row_version,physical_quantity,variance)
    VALUES (32,?,5,5,1,?,?)`);
  const batch = db.prepare("INSERT INTO inventory_batches(item_id,quantity_remaining,expiry_date,unit_cost) VALUES (?,?,?,5)");
  const ids = [];
  for (let n = 0; n < 140; n++) {
    const id = Number(add.run(`Opening balance test ${n}`, folder).lastInsertRowid);
    ids.push(id);
    const qty = n < 20 ? 7 : n < 90 ? 1 : 5;
    line.run(id, qty, qty - 5);
    if (n === 20) {
      batch.run(id, 1, "2000-01-01");
      batch.run(id, 2, "2099-01-01");
    } else batch.run(id, 5, "2099-01-01");
  }
  assert.equal(getStocktakeSession(32, { role: "operator" }).can_set_opening_balance, false);
  assert.equal(getStocktakeSession(32, admin).can_set_opening_balance, true);
  assert.throws(() => applyWarehouseOpeningBalance(32, operator), /administrator/i);
  assert.throws(() => applyWarehouseOpeningBalance(33, admin), /only available/i);
  db.prepare("UPDATE inventory SET row_version=2 WHERE id=?").run(ids[70]);
  assert.throws(() => applyWarehouseOpeningBalance(32, admin), /stock changed/i);
  db.prepare("UPDATE inventory SET row_version=1 WHERE id=?").run(ids[70]);
  db.prepare("UPDATE inventory SET archived_at=CURRENT_TIMESTAMP WHERE id=?").run(ids[139]);
  assert.throws(() => applyWarehouseOpeningBalance(32, admin), /outside the active warehouse/i);
  const movementCount = () => db.prepare("SELECT COUNT(*) AS n FROM inventory_movements WHERE valuation_basis='opening_balance'").get().n;
  assert.equal(movementCount(), 0);
  assert.equal(db.prepare("SELECT quantity FROM inventory WHERE id=?").get(ids[0]).quantity, 5);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inventory_batches WHERE item_id=?").get(ids[0]).n, 1);
  db.prepare("UPDATE inventory SET archived_at=NULL WHERE id=?").run(ids[139]);

  const doctor = db.prepare("SELECT id FROM doctors LIMIT 1").get().id;
  const request = db.prepare(`INSERT INTO restock_requests(doctor_id,requested_by_user_id,collection_date,collection_day)
    VALUES (?,?,'2026-12-09',3)`).run(doctor, operator.userId).lastInsertRowid;
  const reservation = db.prepare("INSERT INTO inventory_reservations(request_id,inventory_id,quantity) VALUES (?,?,2)")
    .run(request, ids[89]).lastInsertRowid;
  assert.throws(() => applyWarehouseOpeningBalance(32, admin), /active reservation/i);
  assert.equal(movementCount(), 0);
  db.prepare("UPDATE inventory_reservations SET status='released' WHERE id=?").run(reservation);

  const { session } = applyWarehouseOpeningBalance(32, admin);
  assert.equal(session.status, "applied");
  assert.equal(session.applied_by_user_id, admin.userId);
  assert.equal(session.opening_balance_applied, true);
  assert.equal(session.can_set_opening_balance, false);
  assert.equal(session.discrepancy_count, 90);
  assert.equal(session.open_variance_qty, 0);
  assert.equal(session.open_variance_value, 0);
  assert.equal(stocktakeQueueStatsFromDatabase().awaiting_approval, 0);
  assert.ok(session.items.every(row => row.live_quantity === row.physical_quantity && !row.needs_shortage && !row.needs_new_lot));
  assert.equal(movementCount(), 90);
  assert.equal(applyWarehouseOpeningBalance(32, admin).idempotent, true);
  assert.equal(movementCount(), 90);

  const scope = { itemIds: [ids[0]] };
  const next = createStocktakeSession({ ...scope, userId: operator.userId, scopeToken: previewStocktakeScope(scope).scope_token });
  assert.equal(next.can_set_opening_balance, false);
  const nextLine = db.prepare("SELECT expected_quantity, previous_count_quantity, previous_count_session_id FROM inventory_stocktake_session_items WHERE session_id=?").get(next.id);
  assert.deepEqual(nextLine, { expected_quantity: 7, previous_count_quantity: 7, previous_count_session_id: 32 });

  const state = id => decorateInventoryItems([db.prepare("SELECT * FROM inventory WHERE id=?").get(id)])[0];
  assert.equal(state(ids[20]).expired_quantity, 1);
  assert.equal(state(ids[20]).available_to_use, 0);
  const surplus = state(ids[0]);
  assert.equal(surplus.quantity, 7);
  assert.equal(surplus.available_to_use, 5);
  assert.equal(surplus.quarantined_quantity, 2);
  const held = surplus.lots.find(lot => lot.quarantined);
  const release = () => releaseBatchQuarantine({ batchId: held.id, actor: admin, userId: admin.userId,
    confirm: true, reason: "Physical batch identity checked" });
  assert.throws(release, /verify the opening lot/i);
  db.prepare("UPDATE inventory_batches SET unit_cost=6, expiry_date='2099-06-01' WHERE id=?").run(held.id);
  release();
  assert.equal(state(ids[0]).available_to_use, 7);
});
