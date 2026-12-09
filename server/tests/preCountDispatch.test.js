"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ocs-precount-dispatch-"));
process.env.DB_PATH = path.join(directory, "test.db");
process.env.NODE_ENV = "test";

const { db, initializeDatabase } = require("../src/db");
const { reconcilePreCountDispatch, transactionId } = require("../src/lib/preCountDispatch");
const { decorateInventoryItems } = require("../src/lib/inventoryStockState");
const { getRequestById } = require("../src/routes/restockRequests");
after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });

test("historical dispatch posts a single held bag receipt with independently verified balances", () => {
  initializeDatabase();
  const admin = db.prepare("SELECT id AS userId, role, full_name AS displayName FROM users WHERE role='admin' LIMIT 1").get();
  const doctor = db.prepare("INSERT INTO doctors(full_name,specialization) VALUES ('Davish Balgobin','GP')").run().lastInsertRowid;
  db.prepare(`INSERT INTO restock_requests(id,doctor_id,requested_by_user_id,collection_day,collection_date,created_at)
    VALUES (42,?,?,5,'2026-12-11','2026-12-09 10:02:00')`).run(doctor, admin.userId);
  const events = [];
  const post = () => reconcilePreCountDispatch(42, admin, event => events.push(event));
  assert.throws(() => reconcilePreCountDispatch(42, { role: "operator" }), /administrator/);
  assert.throws(() => reconcilePreCountDispatch(41, admin), /#42/);
  assert.throws(post, /opening count/);
  db.prepare("INSERT INTO inventory_stocktake_sessions(id,status,applied_transaction_id) VALUES(32,'applied','ST-32-OPENING')").run();
  const confirmedQuantities = new Map(Array.from({length:25}, (_, i) => [`Historical receipt test item ${i}`, i === 0 ? 19 : 9]));
  const warehouse = [];
  for (const [name, qty] of confirmedQuantities) {
    let source = db.prepare("SELECT id FROM inventory WHERE stock_scope='ocs' AND item_name=? AND archived_at IS NULL").get(name);
    if (!source) source = { id: Number(db.prepare("INSERT INTO inventory(item_name,stock_scope,quantity,unit) VALUES(?,'ocs',3,'unit')").run(name).lastInsertRowid) };
    warehouse.push(source.id);
    db.prepare("INSERT INTO restock_request_items(request_id,inventory_id,item_name,quantity) VALUES (42,?,?,?)").run(source.id,name,qty);
    db.prepare("INSERT INTO inventory_stocktake_session_items(session_id,inventory_id,physical_quantity) VALUES (32,?,3)").run(source.id);
  }
  const items = db.prepare("SELECT inventory_id,item_name,quantity FROM restock_request_items WHERE request_id=42").all();
  db.prepare("INSERT INTO restock_request_events (request_id,event_type,metadata_json) VALUES (42,'request_created',?)").run(JSON.stringify({ items }));
  const firstName = [...confirmedQuantities.keys()][0];
  db.prepare("INSERT INTO inventory(item_name,stock_scope,quantity,unit,owner_doctor_id) VALUES (?,'doctor',4,'unit',?)").run(firstName,doctor);
  const count = sql => db.prepare(sql).pluck().get();
  db.prepare("UPDATE restock_request_items SET quantity=99 WHERE inventory_id=?").run(warehouse[0]);
  assert.throws(post, /lines have changed/);
  db.prepare("UPDATE restock_request_items SET quantity=19 WHERE inventory_id=?").run(warehouse[0]);
  db.prepare("UPDATE inventory_stocktake_session_items SET physical_quantity=NULL WHERE inventory_id=?").run(warehouse.at(-1));
  assert.throws(post, /catalogue link/);
  assert.equal(count("SELECT count(*) FROM inventory_movements WHERE reference_type='restock_request' AND reference_id=42"),0);
  assert.equal(count("SELECT count(*) FROM restock_request_fulfillments WHERE request_id=42"),0);
  db.prepare("UPDATE inventory_stocktake_session_items SET physical_quantity=3 WHERE inventory_id=?").run(warehouse.at(-1));
  const snapshotWarehouse = () => warehouse.map(id => db.prepare("SELECT quantity,row_version FROM inventory WHERE id=?").get(id));
  const before = snapshotWarehouse();
  assert.equal(post(), true);
  assert.equal(post(), false);
  assert.deepEqual(snapshotWarehouse(), before);
  const detail = getRequestById(42);
  assert.equal(detail.status, "completed");
  assert.equal(detail.transfer_transaction_id, transactionId);
  assert.equal(detail.movements.length, 25);
  assert.ok(detail.movements.every(m => m.action_type === "restock_in"));
  assert.equal(events.length, 1);
  assert.equal(detail.fulfilment.items.reduce((sum, line) => sum + line.fulfilled_quantity,0),235);
  const bag = decorateInventoryItems(db.prepare("SELECT * FROM inventory WHERE owner_doctor_id=? AND stock_scope='doctor'").all(doctor));
  for (const item of bag) {
    const previous = item.item_name === firstName ? 4 : 0;
    assert.equal(item.available_to_use, previous);
    assert.equal(item.quantity, previous + confirmedQuantities.get(item.item_name));
    assert.equal(item.quarantined_quantity, confirmedQuantities.get(item.item_name));
  }
  assert.equal(events[0].metadata.balances.length, 25);
  assert.ok(events[0].metadata.balances.every(row => row.warehouse_before === row.warehouse_after && row.bag_after-row.bag_before === row.quantity));
});
