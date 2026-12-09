import { test, expect } from "@playwright/test";
import { openE2eDb } from "./e2eDb.cjs";

const STAFF_BASE = `http://127.0.0.1:${process.env.E2E_STAFF_PORT || "4173"}`;
const API_BASE = `http://127.0.0.1:${process.env.E2E_API_PORT || "3001"}/api`;

async function login(request, username) {
  const response = await request.post(`${API_BASE}/auth/login`, {
    data: { username, password: "Welcome@123" },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

async function injectStaffSession(page, token) {
  await page.addInitScript((authToken) => {
    window.localStorage.setItem("ocs_medecins_auth_token", authToken);
  }, token);
}

async function apiJson(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function nextCollectionIso() {
  const start = new Date();
  for (let i = 1; i < 28; i += 1) {
    const date = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + i));
    const iso = date.toISOString().slice(0, 10);
    const day = date.getUTCDay();
    if ([1, 3, 5, 6].includes(day)) return iso;
  }
  throw new Error("Could not find a valid collection date.");
}

async function startStocktakeSession(request, operatorToken, { itemIds = [], folderId = null, confirmAll = false } = {}) {
  const qs = new URLSearchParams();
  if (folderId) qs.set("folder_id", String(folderId));
  if (itemIds.length) qs.set("item_ids", itemIds.join(","));
  const preview = await request.get(`${API_BASE}/inventory/stocktake/scope${qs.toString() ? `?${qs}` : ""}`, {
    headers: { Authorization: `Bearer ${operatorToken}` },
  });
  expect(preview.ok(), await preview.text()).toBeTruthy();
  const previewBody = await apiJson(preview);
  return request.post(`${API_BASE}/inventory/stocktake/sessions`, {
    headers: { Authorization: `Bearer ${operatorToken}` },
    data: {
      item_ids: itemIds,
      folder_id: folderId,
      confirm_all: confirmAll,
      scope_token: previewBody.scope_token,
    },
  });
}

async function createStockedItem(request, { adminToken, operatorToken, name, quantity = 8, expiryDate = "2029-06-01", isNonExpiring = false, costPrice = 5 }) {
  const foldersRes = await request.get(`${API_BASE}/inventory`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const foldersBody = await apiJson(foldersRes);
  const consumable =
    (foldersBody.folders || []).find((row) => row.name === "Consumable") || foldersBody.folders?.[0];
  expect(consumable?.id).toBeTruthy();
  const created = await request.post(`${API_BASE}/inventory/items`, {
    headers: { Authorization: `Bearer ${adminToken}` },
    data: {
      item_name: name,
      folder_id: consumable.id,
      quantity: 0,
      minimum_quantity: 0,
      unit: "unit",
      cost_price: costPrice,
      selling_price: 10,
    },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const afterCreate = await apiJson(created);
  const item = (afterCreate.ocs_stock || []).find((row) => row.item_name === name);
  expect(item?.id).toBeTruthy();
  if (quantity > 0) {
    const today = new Date().toISOString().slice(0, 10);
    const expiry = expiryDate ? String(expiryDate).slice(0, 10) : "";
    const pastExpiry = Boolean(expiry && expiry < today);
    if (!isNonExpiring && (!expiry || pastExpiry)) {
      const db = openE2eDb();
      db.prepare(
        `INSERT INTO inventory_batches (item_id, quantity_remaining, expiry_date, unit_cost, is_non_expiring)
         VALUES (?, ?, ?, 5, 0)`,
      ).run(item.id, quantity, expiry || null);
      db.prepare("UPDATE inventory SET quantity = ? WHERE id = ?").run(quantity, item.id);
      db.close();
    } else {
      const received = await request.post(`${API_BASE}/inventory/items/${item.id}/ocs-actions`, {
        headers: { Authorization: `Bearer ${operatorToken}` },
        data: {
          action_type: "stock_in",
          quantity,
          actual_batch_cost: costPrice,
          expiry_date: isNonExpiring ? null : expiryDate,
          is_non_expiring: isNonExpiring,
          supplier_name: "E2E Supplier",
          received_date: today,
        },
      });
      expect(received.ok(), await received.text()).toBeTruthy();
    }
  }
  return { ...item, folder_id: consumable.id, folder_name: consumable.name };
}

async function openStockTab(page) {
  if ((page.viewportSize()?.width || 0) < 640) {
    const section = page.getByRole("combobox", { name: "Inventory section" });
    await expect(section).toBeVisible({ timeout: 20_000 });
    await section.selectOption("stock");
    return;
  }
  const tab = page.getByRole("tab", { name: /^(Warehouse stock|Stock)$/ });
  await expect(tab).toBeVisible({ timeout: 20_000 });
  await tab.click();
}

async function pickRequest(request, operatorToken, requestId, { fulfilledQuantity, partialReason } = {}) {
  const fulfilment = await request.get(`${API_BASE}/restock-requests/${requestId}/fulfilment`, {
    headers: { Authorization: `Bearer ${operatorToken}` },
  });
  const fulfilmentBody = await apiJson(fulfilment);
  const lines = (fulfilmentBody.fulfilment?.items || []).map((line) => {
    const reserved = Number(line.reserved_quantity);
    const fulfilled = fulfilledQuantity == null ? reserved : fulfilledQuantity;
    return { id: line.id, picked_quantity: fulfilled, fulfilled_quantity: fulfilled };
  });
  const body = { lines };
  if (fulfilledQuantity != null) {
    body.partial_approved = true;
    body.partial_reason = partialReason || "Partial pack approved after a warehouse shortage";
  }
  const picked = await request.patch(`${API_BASE}/restock-requests/${requestId}/fulfilment`, {
    headers: { Authorization: `Bearer ${operatorToken}` },
    data: body,
  });
  expect(picked.ok(), await picked.text()).toBeTruthy();
  return apiJson(picked);
}

test.describe("Inventory workflow", () => {
  test("doctor to operator to collection lifecycle persists through the API and UI", async ({
    request,
    page,
  }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const doctor = await login(request, "arun.dharee");
    const itemName = `E2E Gauze ${Date.now()}`;
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: itemName,
      quantity: 8,
    });

    const beforeStock = await request.get(`${API_BASE}/inventory`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    const warehouseBefore = (await apiJson(beforeStock)).ocs_stock.find((row) => row.id === item.id);
    const warehouseQtyBefore = Number(warehouseBefore.quantity);

    const created = await request.post(`${API_BASE}/restock-requests`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
      data: {
        collection_date: nextCollectionIso(),
        note: "E2E request",
        items: [{ inventory_id: item.id, item_name: "Crafted name that must be ignored", quantity: 2 }],
      },
    });
    expect(created.ok(), await created.text()).toBeTruthy();
    const requestBody = await apiJson(created);
    const requestId = requestBody.request.id;
    expect(requestBody.request.items[0].item_name).toBe(itemName);

    const accepted = await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "accepted" },
    });
    expect(accepted.ok(), await accepted.text()).toBeTruthy();
    const acceptedBody = await apiJson(accepted);
    expect(acceptedBody.request.status).toBe("accepted");
    expect(acceptedBody.request.fulfilment.items[0].reserved_quantity).toBe(2);
    expect(acceptedBody.request.fulfilment.items[0].picked_batches.length).toBeGreaterThan(0);

    await pickRequest(request, operator.token, requestId);

    const ready = await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "ready" },
    });
    expect(ready.ok(), await ready.text()).toBeTruthy();

    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory?tab=queues&queue=awaiting_collection`);
    await expect(page.getByRole("heading", { name: "Supply requests" })).toBeVisible({
      timeout: 25_000,
    });
    await expect(page.getByRole("button", { name: "Confirm handover" }).first()).toBeVisible({ timeout: 25_000 });
    await page.getByRole("button", { name: "Confirm handover" }).first().click();
    await expect(page.getByRole("heading", { name: "Confirm supply handover" })).toBeVisible();
    await page.getByRole("button", { name: "Confirm handover" }).last().click();
    await expect(page.getByRole("heading", { name: "Confirm supply handover" })).toBeHidden();
    await page.getByRole("button", { name: "History" }).click();
    await expect(page.locator("span").filter({ hasText: /^Supply Dispatched$/ }).first()).toBeVisible();

    const detail = await request.get(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    const detailBody = await apiJson(detail);
    expect(detailBody.request.status).toBe("completed");
    expect(detailBody.request.archived_at).toBeTruthy();
    expect(detailBody.request.transfer_transaction_id).toBeTruthy();
    expect(detailBody.request.accepted_by_name).toBeTruthy();
    expect(detailBody.request.completed_by_name).toBeTruthy();

    const afterStock = await request.get(`${API_BASE}/inventory`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    const warehouseAfter = (await apiJson(afterStock)).ocs_stock.find((row) => row.id === item.id);
    expect(Number(warehouseAfter.quantity)).toBe(warehouseQtyBefore - 2);

    const doctorStock = await request.get(`${API_BASE}/inventory`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
    });
    const bagItem = (await apiJson(doctorStock)).my_stock?.find((row) => row.item_name === itemName);
    expect(Number(bagItem?.quantity || 0)).toBeGreaterThanOrEqual(2);

    const receipt = await request.get(
      `${API_BASE}/inventory/receipts/${detailBody.request.transfer_transaction_id}`,
      { headers: { Authorization: `Bearer ${operator.token}` } },
    );
    expect(receipt.ok(), await receipt.text()).toBeTruthy();
    const receiptBody = await apiJson(receipt);
    expect(receiptBody.items[0].batch_id || receiptBody.items[0].batch_number).toBeTruthy();

    await injectStaffSession(page, operator.token);
    await page.goto(`${STAFF_BASE}/supply-requests`);
    await expect(page.getByRole("heading", { level: 1, name: "Supply requests" })).toBeVisible();
    await page.getByRole("button", { name: /^History/ }).click();
    await expect(page.locator("span").filter({ hasText: /^Supply Dispatched$/ })).toBeVisible();
  });

  test("amendment accept and decline persist through the API", async ({ request }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const doctor = await login(request, "arun.dharee");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Amend ${Date.now()}`,
      quantity: 12,
    });
    const created = await request.post(`${API_BASE}/restock-requests`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
      data: {
        collection_date: nextCollectionIso(),
        note: "amend",
        items: [{ inventory_id: item.id, item_name: item.item_name, quantity: 2 }],
      },
    });
    const requestId = (await apiJson(created)).request.id;
    await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "accepted" },
    });

    const rejectedSubmit = await request.post(`${API_BASE}/restock-requests/${requestId}/amendments`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
      data: {
        collection_date: nextCollectionIso(),
        note: "try more",
        items: [{ inventory_id: item.id, item_name: item.item_name, quantity: 9 }],
      },
    });
    const rejectedBody = await apiJson(rejectedSubmit);
    const declined = await request.patch(
      `${API_BASE}/restock-requests/${requestId}/amendments/${rejectedBody.amendment.id}`,
      {
        headers: { Authorization: `Bearer ${operator.token}` },
        data: { decision: "rejected", reason: "Keep original pack" },
      },
    );
    expect(declined.ok(), await declined.text()).toBeTruthy();
    const declinedBody = await apiJson(declined);
    expect(declinedBody.request.items[0].quantity).toBe(2);

    const acceptedSubmit = await request.post(`${API_BASE}/restock-requests/${requestId}/amendments`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
      data: {
        collection_date: nextCollectionIso(),
        note: "need five",
        items: [{ inventory_id: item.id, item_name: item.item_name, quantity: 5 }],
      },
    });
    const acceptedBody = await apiJson(acceptedSubmit);
    const accepted = await request.patch(
      `${API_BASE}/restock-requests/${requestId}/amendments/${acceptedBody.amendment.id}`,
      {
        headers: { Authorization: `Bearer ${operator.token}` },
        data: { decision: "accepted" },
      },
    );
    expect(accepted.ok(), await accepted.text()).toBeTruthy();
    const afterAccept = await apiJson(accepted);
    expect(afterAccept.request.items[0].quantity).toBe(5);
    expect(afterAccept.request.fulfilment.items[0].reserved_quantity).toBe(5);
  });

  test("shortage and approved partial fulfilment cannot bypass picked quantity", async ({ request }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const doctor = await login(request, "arun.dharee");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Short ${Date.now()}`,
      quantity: 2,
    });
    const created = await request.post(`${API_BASE}/restock-requests`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
      data: {
        collection_date: nextCollectionIso(),
        note: "short",
        items: [{ inventory_id: item.id, item_name: item.item_name, quantity: 5 }],
      },
    });
    const requestId = (await apiJson(created)).request.id;
    const accepted = await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "accepted" },
    });
    const acceptedBody = await apiJson(accepted);
    expect(Number(acceptedBody.request.fulfilment.items[0].shortage_quantity)).toBeGreaterThan(0);

    const readyBlocked = await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "ready" },
    });
    expect(readyBlocked.status()).toBe(400);

    const overFulfil = await request.patch(`${API_BASE}/restock-requests/${requestId}/fulfilment`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: {
        lines: acceptedBody.request.fulfilment.items.map((line) => ({
          id: line.id,
          picked_quantity: 1,
          fulfilled_quantity: 2,
        })),
        partial_approved: true,
        partial_reason: "Partial pack approved after a warehouse shortage",
      },
    });
    expect(overFulfil.status()).toBe(400);

    await pickRequest(request, operator.token, requestId, {
      fulfilledQuantity: Number(acceptedBody.request.fulfilment.items[0].reserved_quantity),
    });
    const ready = await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "ready" },
    });
    expect(ready.ok(), await ready.text()).toBeTruthy();
  });

  test("legacy reconciliation returns fulfilment details for the operator UI", async ({ request }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const doctor = await login(request, "arun.dharee");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Recon ${Date.now()}`,
      quantity: 4,
    });
    const created = await request.post(`${API_BASE}/restock-requests`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
      data: {
        collection_date: nextCollectionIso(),
        note: "recon",
        items: [{ inventory_id: item.id, item_name: item.item_name, quantity: 1 }],
      },
    });
    const requestId = (await apiJson(created)).request.id;
    await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "accepted" },
    });
    await pickRequest(request, operator.token, requestId);
    await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "ready" },
    });
    const preview = await request.get(`${API_BASE}/restock-requests/${requestId}/reconcile/preview`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    expect(preview.ok(), await preview.text()).toBeTruthy();
    const previewBody = await apiJson(preview);
    const recon = await request.post(`${API_BASE}/restock-requests/${requestId}/reconcile`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: {
        reason: "Operator reconciled legacy fulfilment quantities and batches.",
        preview_token: previewBody.preview_token,
      },
    });
    expect(recon.ok(), await recon.text()).toBeTruthy();
    const reconBody = await apiJson(recon);
    expect(reconBody.request || reconBody.fulfilment).toBeTruthy();
    expect(reconBody.outcome === "already_linked" || reconBody.fulfilment).toBeTruthy();
  });

  test("stocktake apply rejects a line after an intervening receipt", async ({ request }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Count ${Date.now()}`,
      quantity: 4,
    });
    const created = await startStocktakeSession(request, operator.token, { itemIds: [item.id] });
    expect(created.ok(), await created.text()).toBeTruthy();
    const session = (await apiJson(created)).session;
    expect(session.items[0].system_quantity).toBeNull();
    await request.patch(`${API_BASE}/inventory/stocktake/sessions/${session.id}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { lines: [{ id: session.items[0].id, physical_quantity: 5 }] },
    });
    await request.post(`${API_BASE}/inventory/stocktake/sessions/${session.id}/submit`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    await request.post(`${API_BASE}/inventory/stocktake/sessions/${session.id}/review`, {
      headers: { Authorization: `Bearer ${admin.token}` },
      data: { decision: "approved" },
    });
    await request.post(`${API_BASE}/inventory/items/${item.id}/ocs-actions`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: {
        action_type: "stock_in",
        quantity: 2,
        expiry_date: "2029-06-01",
        supplier_name: "E2E Supplier",
        received_date: "2026-02-02",
      },
    });
    const applied = await request.post(`${API_BASE}/inventory/stocktake/sessions/${session.id}/apply`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(applied.status()).toBe(409);
  });

  test("selected shipment release rejects empty selection and is idempotent", async ({ request }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const name = `E2E Ship ${Date.now()}`;
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name,
      quantity: 0,
    });
    const csv = [
      "folder,item_name,quantity,minimum_quantity,unit,cost_price,selling_price,expiry_date",
      `${item.folder_name},${name},3,0,unit,1,2,2029-01-01`,
    ].join("\n");
    const imported = await request.post(`${API_BASE}/inventory/staging/import-csv`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: {
        csv_text: csv,
        supplier: "E2E Supplier",
        delivery_note: `E2E-DN-${Date.now()}`,
        operation_id: `e2e-shipment-${Date.now()}`,
      },
    });
    expect(imported.ok(), await imported.text()).toBeTruthy();
    const importedBody = await apiJson(imported);
    const shipmentId = importedBody.import_summary.shipment_id;
    const lineId = importedBody.shipment.lines[0].id;

    const empty = await request.post(`${API_BASE}/inventory/shipments/${shipmentId}/release`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { mode: "selected", row_ids: [] },
    });
    expect(empty.status()).toBe(400);

    const released = await request.post(`${API_BASE}/inventory/shipments/${shipmentId}/release`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { mode: "selected", row_ids: [lineId] },
    });
    expect([200, 201]).toContain(released.status());
    const again = await request.post(`${API_BASE}/inventory/shipments/${shipmentId}/release`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { mode: "selected", row_ids: [lineId] },
    });
    expect((await apiJson(again)).idempotent).toBe(true);
  });

  test("permission boundaries and compact layouts keep inventory actions reachable", async ({
    request,
    page,
  }) => {
    const doctor = await login(request, "arun.dharee");
    const operator = await login(request, "operator01");
    const catalogue = await request.post(`${API_BASE}/inventory/items`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
      data: { item_name: "Doctor should not create", folder_id: 1, quantity: 0, minimum_quantity: 0, unit: "unit" },
    });
    expect(catalogue.status()).toBe(403);

    const operatorCreate = await request.post(`${API_BASE}/inventory/items`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: {
        item_name: `Operator catalogue ${Date.now()}`,
        folder_id: 1,
        quantity: 0,
        minimum_quantity: 0,
        unit: "unit",
      },
    });
    expect(operatorCreate.status()).toBe(201);

    const deleteBlocked = await request.delete(`${API_BASE}/restock-requests/1`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    expect(deleteBlocked.status()).toBe(405);

    const operatorInventory = await request.get(`${API_BASE}/inventory`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    const operatorInventoryBody = await apiJson(operatorInventory);
    const scopedDoctor = operatorInventoryBody.doctors?.[0];
    expect(scopedDoctor?.id).toBeTruthy();

    await injectStaffSession(page, operator.token);
    for (const width of [1440, 768, 375, 320]) {
      await page.setViewportSize({ width, height: 720 });
      await page.goto(`${STAFF_BASE}/inventory`);
      await expect(page.getByRole("heading", { level: 1, name: "Tasks" })).toBeVisible({ timeout: 20_000 });
      if (width < 640) {
        await expect(page.getByRole("combobox", { name: "Inventory section" })).toHaveValue("queues");
      } else {
        await expect(page.getByRole("tab", { name: "Tasks", exact: true })).toBeVisible();
      }
      if (width === 1440) {
        await page.getByRole("tab", { name: "Stock", exact: true }).click();
        await expect(page.getByRole("button", { name: /^Low stock:/i })).toBeHidden();
        await page.getByRole("button", { name: "Filters", exact: true }).click();
        await expect(page.getByRole("button", { name: /^Low stock:/i })).toBeVisible();
        await expect(page.getByRole("button", { name: /^Expired:/i })).toBeVisible();
        await expect(page.getByRole("heading", { name: "Data issues requiring action" })).toHaveCount(0);
        await page.getByLabel("Stock location").selectOption(String(scopedDoctor.id));
        await expect(page.getByRole("heading", { level: 1, name: /bag/i })).toBeVisible();
      }
    }

    await injectStaffSession(page, doctor.token);
    for (const width of [768, 375, 320]) {
      await page.setViewportSize({ width, height: 720 });
      await page.goto(`${STAFF_BASE}/supply-requests`);
      await expect(page.getByRole("button", { name: "New supply request" })).toBeVisible({ timeout: 20_000 });
    }
  });

  test("inventory sections stay readable at phone and tablet widths", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    await injectStaffSession(page, operator.token);
    for (const size of [
      { width: 320, height: 720 },
      { width: 375, height: 812 },
      { width: 768, height: 900 },
      { width: 1280, height: 800 },
    ]) {
      await page.setViewportSize(size);
      await page.goto(`${STAFF_BASE}/inventory`);
      if (size.width < 640) {
        const section = page.getByRole("combobox", { name: "Inventory section" });
        await expect(section).toBeVisible({ timeout: 20_000 });
        await expect(section.locator('option[value="shipments"]')).toContainText("Bulk Delivery");
        await expect(section.locator('option[value="count"]')).toContainText("Stock Count");
        const box = await section.boundingBox();
        expect(box?.height || 0).toBeGreaterThanOrEqual(44);
      } else {
        await expect(page.getByRole("tab", { name: "Bulk Delivery" })).toBeVisible({ timeout: 20_000 });
        await expect(page.getByRole("tab", { name: "Stock Count" })).toBeVisible();
      }
    }
  });

  test("a completed batch expiry can be corrected from the stock list", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Edit Expiry ${Date.now()}`,
      quantity: 4,
      expiryDate: "2027-03-21",
    });
    await injectStaffSession(page, admin.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("tab", { name: "Stock", exact: true }).click();
    await page.getByLabel("Search stock items").fill(item.item_name);
    await page.getByRole("button", { name: `Show details for ${item.item_name}` }).click();
    await expect(page.getByText(/^Attributes:/)).toBeVisible();
    await expect(page.getByText(/^MOA Notes:/)).toHaveCount(0);
    await page.getByRole("button", { name: "Edit catalogue item" }).click();
    const catalogueDialog = page.getByRole("dialog", { name: "Edit catalogue item" });
    await expect(catalogueDialog.getByText("Attributes", { exact: true })).toBeVisible();
    await expect(catalogueDialog.getByText("MOA notes", { exact: true })).toHaveCount(0);
    await catalogueDialog.getByRole("button", { name: "Close dialog" }).click();
    await page.getByRole("button", { name: "Edit expiry / cost" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit expiry / cost" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Verified expiry date").fill("2028-01-15");
    await dialog.getByLabel("Evidence checked").fill("Package label shows 15 Jan 2028");
    await dialog.getByRole("button", { name: "Save batch details" }).click();
    await expect(page.getByText("Batch data saved.")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("2028-01-15")).toBeVisible();
  });

  test("a stock count can be finished or cancelled without counting every item", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const countedItem = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Partial Count ${Date.now()}`,
      quantity: 3,
    });
    const skippedItem = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Left Unchanged ${Date.now()}`,
      quantity: 5,
    });
    const created = await startStocktakeSession(request, operator.token, {
      itemIds: [countedItem.id, skippedItem.id],
    });
    expect(created.ok(), await created.text()).toBeTruthy();
    const session = (await apiJson(created)).session;

    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("tab", { name: "Stock Count" }).click();
    await page.getByRole("button", { name: new RegExp(`#${session.id}\\b`) }).click();
    await expect(page.getByRole("button", { name: "New stock count" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Review count" })).toBeDisabled();
    await page.getByText("Count options", { exact: true }).click();
    await page.getByRole("button", { name: "Show as list" }).click();
    const countedRow = page.locator("tr", { hasText: countedItem.item_name });
    await countedRow.getByRole("textbox").fill("3");
    await page.getByRole("button", { name: "Review count" }).click();
    await expect(page.getByText("1 counted · 1 skipped · 0 flagged")).toBeVisible();
    await page.getByRole("button", { name: "Send for review" }).click();
    await expect(page.getByText("Stock count sent for admin review.")).toBeVisible();
    await page.getByRole("button", { name: "View count details" }).click();
    await expect(page.getByText("Left unchanged", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Cancel count" }).click();
    const cancelDialog = page.getByRole("dialog", { name: "Cancel this stock count?" });
    await expect(cancelDialog).toBeVisible();
    await cancelDialog.getByRole("button", { name: "Cancel count" }).click();
    await expect(page.getByText("Stock count cancelled. Stock was not changed.")).toBeVisible({
      timeout: 15_000,
    });
    await page.getByText("Past counts", { exact: true }).click();
    await page.getByLabel("Find a count").fill(String(session.id));
    await page.getByRole("button", { name: new RegExp(`#${session.id}.*Cancelled`) }).click();
    await expect(page.getByRole("heading", { name: `Count #${session.id} · Cancelled` })).toBeVisible();
    await expect(page.getByText(countedItem.item_name, { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "View count details" }).click();
    await expect(page.getByText(countedItem.item_name, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "New stock count" }).click();
    await expect(page).not.toHaveURL(/session=/);
    await page.reload();
    await expect(page.getByRole("heading", { name: "Where are you counting?" })).toBeVisible();
  });

  test("stock counting is completed through the inventory Stock Count UI", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E UI Count ${Date.now()}`,
      quantity: 3,
    });
    const created = await startStocktakeSession(request, operator.token, { itemIds: [item.id] });
    expect(created.ok(), await created.text()).toBeTruthy();
    const session = (await apiJson(created)).session;

    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("tab", { name: "Stock Count" }).click();
    await expect(page.getByRole("button", { name: new RegExp(`#${session.id}\\b`) })).toBeVisible({
      timeout: 20_000,
    });
    await page.getByRole("button", { name: new RegExp(`#${session.id}\\b`) }).click();
    await expect(page.getByText(item.item_name)).toBeVisible();
    const countInput = page.getByRole("textbox", { name: `Shelf quantity for ${item.item_name}` });
    await countInput.fill("3");
    await countInput.press("Enter");
    await expect(page.getByText("All counted quantities match.")).toBeVisible();
    await page.getByRole("button", { name: "Send for review" }).click();
    await expect(page.getByText("Stock count sent for admin review.")).toBeVisible();

  });

  test("mobile shelf counts keep digits on the same item, preserve skips and refer unexplained differences", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const headers = { Authorization: `Bearer ${operator.token}` };
    const suffix = Date.now();
    const items = [];
    for (const label of ["A", "B", "C"]) {
      items.push(await createStockedItem(request, { adminToken: admin.token, operatorToken: operator.token,
        name: `E2E Mobile ${label} ${suffix}`, quantity: 13 }));
    }
    const created = await startStocktakeSession(request, operator.token, { itemIds: items.map((item) => item.id) });
    const { session } = await apiJson(created);
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("combobox", { name: "Inventory section" }).selectOption("count");
    await page.getByRole("button", { name: new RegExp(`#${session.id}\\b`) }).click();
    const qty = (index) => page.getByRole("textbox", { name: `Shelf quantity for ${items[index].item_name}` });
    await qty(0).pressSequentially("12");
    await expect(qty(0)).toHaveValue("12");
    await page.getByRole("button", { name: "Save & next" }).click();
    await expect(qty(1)).toBeVisible();
    await page.getByRole("button", { name: "Skip for now" }).click();
    await qty(2).fill("0");
    await page.getByRole("button", { name: "Save & next" }).click();
    await expect(qty(1)).toHaveValue("");
    await page.getByRole("button", { name: "Review count" }).click();
    await expect(page.getByText("2 counted · 1 skipped · 2 flagged")).toBeVisible();
    await expect(page.getByText("You counted 12. Recorded balance 13. 1 fewer.")).toBeVisible();
    await page.getByRole("button", { name: "Send for review" }).click();
    await expect(page.getByText("Stock count sent for admin review.")).toBeVisible();
    const result = await apiJson(await request.get(`${API_BASE}/inventory/stocktake/sessions/${session.id}`, { headers }));
    expect(result.session.status).toBe("submitted");
    expect(result.session.items.map((row) => row.physical_quantity)).toEqual([12, null, 0]);
    expect(result.session.items.every((row) => row.live_quantity === 13)).toBeTruthy();
    expect(result.session.items[1].left_unchanged).toBe(true);
  });

  test("desktop Enter advances and a resumed mobile recount targets only stock that moved", async ({ page, request }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const headers = { Authorization: `Bearer ${operator.token}` };
    const options = { adminToken: admin.token, operatorToken: operator.token, quantity: 3 };
    const a = await createStockedItem(request, { ...options, name: `E2E Recount A ${Date.now()}` });
    const b = await createStockedItem(request, { ...options, name: `E2E Recount B ${Date.now()}` });
    const created = await startStocktakeSession(request, operator.token, { itemIds: [a.id, b.id] });
    const { session } = await apiJson(created);
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("tab", { name: "Stock Count" }).click();
    await page.getByRole("button", { name: "New stock count" }).click();
    await page.getByRole("combobox", { name: "Location" }).selectOption({ label: a.folder_name });
    await page.getByRole("button", { name: "Continue count" }).click();
    const first = page.getByRole("textbox", { name: `Shelf quantity for ${a.item_name}` });
    const second = page.getByRole("textbox", { name: `Shelf quantity for ${b.item_name}` });
    await first.fill("3");
    await first.press("Enter");
    await expect(second).toBeFocused();
    await second.fill("10");
    const receipt = await request.post(`${API_BASE}/inventory/items/${b.id}/ocs-actions`, { headers, data: {
      action_type: "stock_in", quantity: 8, actual_batch_cost: 5, expiry_date: "2029-06-01",
      supplier_name: "Test Supplier", received_date: new Date().toISOString().slice(0, 10),
    } });
    expect(receipt.ok(), await receipt.text()).toBeTruthy();
    await second.press("Enter");
    await page.getByRole("button", { name: "Open recount" }).click();
    await expect(page.getByRole("heading", { name: "Recount 1 item" })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(first).toHaveCount(0);
    await expect(second).toHaveValue("");
    await expect(page.getByLabel("New lot expiry")).toBeHidden();
    await second.pressSequentially("10");
    await page.getByRole("button", { name: "Save & next" }).click();
    await expect(page.getByText("You counted 10. Recorded balance 11. 1 fewer.")).toBeVisible();
    await page.getByRole("button", { name: "Send for review" }).click();
    await expect(page.getByText("Stock count sent for admin review.")).toBeVisible();
    const result = await apiJson(await request.get(`${API_BASE}/inventory/stocktake/sessions/${session.id}`, { headers }));
    expect(result.session.items.find((line) => line.inventory_id === b.id).live_quantity).toBe(11);
  });

  test("warehouse tasks open the exact count, delivery and missing-expiry batch", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const headers = { Authorization: `Bearer ${operator.token}` };
    const item = await createStockedItem(request, {
      adminToken: admin.token, operatorToken: operator.token,
      name: `E2E Warehouse Task ${Date.now()}`, quantity: 4, expiryDate: null,
    });
    const created = await startStocktakeSession(request, operator.token, { itemIds: [item.id] });
    expect(created.ok(), await created.text()).toBeTruthy();
    const { session } = await created.json();
    const imported = await request.post(`${API_BASE}/inventory/staging/import-csv`, { headers, data: {
      csv_text: `folder,item_name,quantity,cost_price,expiry_date\n${item.folder_name},${item.item_name},3,5,2029-06-01`,
      supplier: "Task supplier", received_date: "2026-01-10",
      delivery_note: `TASK-${Date.now()}`, operation_id: `task-${Date.now()}`,
    } });
    expect(imported.ok(), await imported.text()).toBeTruthy();
    const { shipment } = await imported.json();
    const tasksResponse = await request.get(`${API_BASE}/inventory?view=queues`, { headers });
    expect(tasksResponse.ok(), await tasksResponse.text()).toBeTruthy();
    const { warehouse_tasks: tasks } = await tasksResponse.json();
    const expiry = tasks.expiry.find((task) => task.item.id === item.id);
    expect(expiry?.batch?.id).toBeTruthy();

    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 390, height: 844 });
    async function openTask(locator) {
      await page.goto(`${STAFF_BASE}/inventory?tab=queues`);
      await expect(page.getByRole("heading", { name: "Warehouse tasks" })).toBeVisible();
      const more = page.getByRole("button", { name: /Show more tasks/ });
      while (!(await locator.count()) && await more.isVisible()) await more.click();
      await locator.click();
    }
    await openTask(page.locator(`a[href="/inventory?tab=count&session=${session.id}"]`));
    await expect(page.getByRole("textbox", { name: `Shelf quantity for ${item.item_name}` })).toBeVisible();
    await openTask(page.locator(`a[href="/inventory?tab=shipments&shipment=${shipment.id}"]`));
    await expect(page.getByRole("heading", { name: `Receive delivery #${shipment.id}` })).toBeVisible();
    await expect(page.getByText(item.item_name, { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("link", { name: "All deliveries" })).toBeVisible();
    await openTask(page.getByRole("button", { name: `Add expiry · ${item.item_name}`, exact: false }));
    const dialog = page.getByRole("dialog", { name: "Add expiry / cost" });
    await expect(dialog).toContainText(`Batch #${expiry.batch.id}`);
    await expect(dialog.getByRole("button", { name: "Save batch details" })).toBeDisabled();
  });

  test("a count shows an incoming shipment instead of a second lot", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Incoming Count ${Date.now()}`,
      quantity: 30,
    });
    const imported = await request.post(`${API_BASE}/inventory/staging/import-csv`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: {
        csv_text: [
          "folder,item_name,quantity,cost_price,expiry_date",
          `${item.folder_name},${item.item_name},50,5,2028-01-01`,
        ].join("\n"),
        supplier: "MedSupply Ltd",
        received_date: "2026-01-10",
        delivery_note: `E2E-HOLD-${Date.now()}`,
        operation_id: `e2e-hold-${Date.now()}`,
      },
    });
    expect(imported.ok(), await imported.text()).toBeTruthy();
    const created = await startStocktakeSession(request, operator.token, { itemIds: [item.id] });
    expect(created.ok(), await created.text()).toBeTruthy();
    const session = (await apiJson(created)).session;
    const lineId = session.items[0].id;
    const saved = await request.patch(`${API_BASE}/inventory/stocktake/sessions/${session.id}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { lines: [{ id: lineId, physical_quantity: 80 }] },
    });
    expect(saved.ok(), await saved.text()).toBeTruthy();
    const submitted = await request.post(`${API_BASE}/inventory/stocktake/sessions/${session.id}/submit`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    expect(submitted.ok(), await submitted.text()).toBeTruthy();

    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("tab", { name: "Stock Count" }).click();
    await page.getByRole("button", { name: new RegExp(`#${session.id}\\b`) }).click();
    await page.getByRole("button", { name: "View count details" }).click();
    await expect(page.getByText(/This count adds that delivery/i)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "This was a delivery that was not received" })).toHaveCount(0);
  });

  test("extra counted stock asks for expiry, supplier, and delivery date on that line", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Extra Lot ${Date.now()}`,
      quantity: 4,
    });
    const created = await startStocktakeSession(request, operator.token, { itemIds: [item.id] });
    expect(created.ok(), await created.text()).toBeTruthy();
    const session = (await apiJson(created)).session;
    const saved = await request.patch(`${API_BASE}/inventory/stocktake/sessions/${session.id}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { lines: [{ id: session.items[0].id, physical_quantity: 9 }] },
    });
    expect(saved.ok(), await saved.text()).toBeTruthy();

    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("tab", { name: "Stock Count" }).click();
    await page.getByRole("button", { name: new RegExp(`#${session.id}\\b`) }).click();
    await expect(page.getByLabel("New lot expiry")).toBeHidden();
    await page.getByRole("button", { name: "Review count" }).click();
    await expect(page.getByText("You counted 9. Recorded balance 4. 5 more.")).toBeVisible();
    await page.getByText("Add known details (optional)").click();
    await expect(page.getByLabel("New lot expiry")).toBeVisible();

    const submitted = await request.post(`${API_BASE}/inventory/stocktake/sessions/${session.id}/submit`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    expect(submitted.ok(), await submitted.text()).toBeTruthy();

    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("tab", { name: "Stock Count" }).click();
    await page.getByRole("button", { name: new RegExp(`#${session.id}\\b`) }).click();
    await page.getByRole("button", { name: "View count details" }).click();
    const lot = page.locator("tr").filter({ hasText: "more than expected" });
    await expect(lot.getByLabel("New lot expiry")).toBeVisible({ timeout: 15_000 });
    await expect(lot.getByLabel("Supplier")).toBeVisible();
    await expect(lot.getByLabel("Date of delivery")).toBeVisible();
  });

  test("stale clients see an update banner and do not auto-reload dirty forms", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    const deployedSha = `deployed-${Date.now()}`;
    await page.addInitScript(() => {
      window.__OCS_UPDATE_POLL_MS = 400;
    });
    await page.route("**/api/health", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, git_sha: deployedSha, version: deployedSha }),
      });
    });
    await injectStaffSession(page, operator.token);
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("button", { name: "App update available", exact: true }).click();
    const update = page.getByRole("dialog", { name: "App update available", exact: true });
    await expect(update).toBeVisible({ timeout: 20_000 });
    const embedded = await page.evaluate(() => window.__OCS_CLIENT_BUILD_SHA__);
    expect(embedded).toBeTruthy();
    expect(embedded).not.toBe(deployedSha);
    await page.evaluate(() => window.__OCS_UNSAVED_WORK__?.set("stocktake", true));
    await expect(update.getByRole("button", { name: /Reload requires confirmation/ })).toBeVisible();
    await update.getByRole("button", { name: /Reload requires confirmation/ }).click();
    await expect(update.getByRole("button", { name: "Confirm reload" })).toBeVisible();
    await expect(page).toHaveURL(/\/inventory/);
  });

  test("matching client and server SHAs hide the update banner", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    await injectStaffSession(page, operator.token);
    await page.goto(`${STAFF_BASE}/inventory`);
    const health = await request.get(`${API_BASE}/health`);
    const healthBody = await apiJson(health);
    await expect.poll(async () => page.evaluate(() => window.__OCS_CLIENT_BUILD_SHA__)).toBeTruthy();
    const embedded = await page.evaluate(() => window.__OCS_CLIENT_BUILD_SHA__);
    expect(String(healthBody.git_sha || healthBody.version || "")).toBe(embedded);
    await expect(page.getByRole("button", { name: "App update available", exact: true })).toHaveCount(0);
  });

  test("a live deployment, offline health, and successful reload keep the banner loop-free", async ({
    request,
    page,
  }) => {
    const operator = await login(request, "operator01");
    let deployedSha = null;
    let failHealth = false;
    await page.addInitScript(() => {
      window.__OCS_UPDATE_POLL_MS = 400;
    });
    await page.route("**/api/health", async (route) => {
      if (failHealth) {
        await route.abort("failed");
        return;
      }
      if (deployedSha) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true, git_sha: deployedSha, version: deployedSha }),
        });
        return;
      }
      await route.continue();
    });
    await injectStaffSession(page, operator.token);
    await page.goto(`${STAFF_BASE}/inventory`);
    await expect.poll(async () => page.evaluate(() => window.__OCS_CLIENT_BUILD_SHA__)).toBeTruthy();
    const embedded = await page.evaluate(() => window.__OCS_CLIENT_BUILD_SHA__);
    await expect(page.getByRole("button", { name: "App update available", exact: true })).toHaveCount(0);
    deployedSha = `live-${Date.now()}`;
    await expect(page.getByRole("button", { name: "App update available", exact: true })).toBeVisible({ timeout: 10_000 });
    failHealth = true;
    await page.waitForTimeout(800);
    await expect(page.getByRole("button", { name: "App update available", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "App update available", exact: true }).click();
    const update = page.getByRole("dialog", { name: "App update available", exact: true });
    failHealth = false;
    const reload = page.waitForEvent("request", { predicate: next => next.isNavigationRequest() && next.frame() === page.mainFrame() }).then(() => { deployedSha = embedded; });
    await update.getByRole("button", { name: "Reload now", exact: true }).click();
    await reload;
    await page.waitForLoadState("domcontentloaded");
    await expect(page.getByRole("button", { name: "App update available", exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => window.__OCS_CLIENT_BUILD_SHA__)).toBe(embedded);
  });

  test("exceptional correction previews unreserved, reserved, picked and ready stock", async ({
    request,
    page,
  }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const doctor = await login(request, "arun.dharee");

    async function openCorrection(itemName) {
      await page.getByLabel("Search stock items").fill(itemName);
      const stockTable = page.locator("table").filter({ has: page.getByRole("columnheader", { name: "Item Name" }) });
      const row = stockTable.locator("tbody tr").filter({ hasText: itemName }).filter({
        has: page.getByRole("button", { name: "Exceptional actions" }),
      });
      await expect(row).toBeVisible({ timeout: 20_000 });
      await row.evaluate((node) => node.scrollIntoView({ block: "center", inline: "nearest" }));
      await row.getByRole("button", { name: "Exceptional actions" }).click();
      await page.getByRole("menuitem", { name: "Exceptional inventory correction" }).click({ force: true });
      await expect(page.getByRole("heading", { name: /Exceptional inventory correction/ })).toBeVisible();
    }

    const freeItem = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Corr Free ${Date.now()}`,
      quantity: 8,
    });
    await injectStaffSession(page, admin.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await expect(page.getByRole("heading", { name: "OCS warehouse", exact: true })).toBeVisible({
      timeout: 25_000,
    });
    await openCorrection(freeItem.item_name);
    await page.getByRole("spinbutton", { name: "Corrected quantity" }).fill("7");
    await page.getByRole("textbox", { name: /Reason/ }).fill("Warehouse recount found extra units");
    await page.getByRole("button", { name: "Review correction" }).click();
    await expect(page.getByRole("dialog").getByText("Available", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Apply correction" }).click();
    await expect(page.getByText("Exceptional correction applied.")).toBeVisible({ timeout: 15_000 });

    const reservedItem = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Corr Reserved ${Date.now()}`,
      quantity: 5,
    });
    const reservedReq = await request.post(`${API_BASE}/restock-requests`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
      data: {
        collection_date: nextCollectionIso(),
        note: "correction reserved",
        items: [{ inventory_id: reservedItem.id, item_name: reservedItem.item_name, quantity: 4 }],
      },
    });
    expect(reservedReq.ok(), await reservedReq.text()).toBeTruthy();
    const reservedId = (await apiJson(reservedReq)).request.id;
    const accepted = await request.patch(`${API_BASE}/restock-requests/${reservedId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "accepted" },
    });
    expect(accepted.ok(), await accepted.text()).toBeTruthy();

    await page.goto(`${STAFF_BASE}/inventory`);
    await openCorrection(reservedItem.item_name);
    await page.getByRole("spinbutton", { name: "Corrected quantity" }).fill("1");
    await page.getByRole("textbox", { name: /Reason/ }).fill("Warehouse recount found extra units");
    await page.getByRole("button", { name: "Review correction" }).click();
    await expect(page.getByText(/High risk: this will reduce reservations/)).toBeVisible();
    await page.getByRole("button", { name: "Back" }).click();
    await expect(page.getByRole("button", { name: "Review correction" })).toBeVisible();
    await page.getByRole("button", { name: "Review correction" }).click();
    const correctionDialog = page.getByRole("dialog").filter({
      has: page.getByRole("heading", { name: /Exceptional inventory correction/ }),
    });
    const applyReservationReduction = correctionDialog.getByRole("button", {
      name: "Reduce reservations and apply",
    });
    await expect(applyReservationReduction).toBeDisabled();
    await correctionDialog.getByRole("checkbox", {
      name: /High risk: this will reduce reservations/,
    }).check();
    await expect(applyReservationReduction).toBeEnabled();
    await applyReservationReduction.click();
    await expect(page.getByText("Exceptional correction applied.")).toBeVisible({ timeout: 15_000 });

    const pickedItem = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Corr Picked ${Date.now()}`,
      quantity: 6,
    });
    const pickedCreated = await request.post(`${API_BASE}/restock-requests`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
      data: {
        collection_date: nextCollectionIso(),
        note: "correction picked",
        items: [{ inventory_id: pickedItem.id, item_name: pickedItem.item_name, quantity: 3 }],
      },
    });
    const pickedId = (await apiJson(pickedCreated)).request.id;
    await request.patch(`${API_BASE}/restock-requests/${pickedId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "accepted" },
    });
    await pickRequest(request, operator.token, pickedId, { fulfilledQuantity: 2 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await openCorrection(pickedItem.item_name);
    await page.getByRole("spinbutton", { name: "Corrected quantity" }).fill("1");
    await page.getByRole("textbox", { name: /Reason/ }).fill("Warehouse recount found extra units");
    await page.getByRole("button", { name: "Review correction" }).click();
    await expect(page.getByText("This correction is blocked.")).toBeVisible();
    await expect(page.getByText(new RegExp(`Request #${pickedId}`))).toBeVisible();

    const readyItem = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Corr Ready ${Date.now()}`,
      quantity: 6,
    });
    const readyCreated = await request.post(`${API_BASE}/restock-requests`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
      data: {
        collection_date: nextCollectionIso(),
        note: "correction ready",
        items: [{ inventory_id: readyItem.id, item_name: readyItem.item_name, quantity: 2 }],
      },
    });
    const readyId = (await apiJson(readyCreated)).request.id;
    await request.patch(`${API_BASE}/restock-requests/${readyId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "accepted" },
    });
    await pickRequest(request, operator.token, readyId);
    await request.patch(`${API_BASE}/restock-requests/${readyId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "ready" },
    });
    await page.goto(`${STAFF_BASE}/inventory`);
    await openCorrection(readyItem.item_name);
    await page.getByRole("spinbutton", { name: "Corrected quantity" }).fill("1");
    await page.getByRole("textbox", { name: /Reason/ }).fill("Warehouse recount found extra units");
    await page.getByRole("button", { name: "Review correction" }).click();
    await expect(page.getByText("This correction is blocked.")).toBeVisible();
    await expect(page.getByText(new RegExp(`Request #${readyId}`))).toBeVisible();
  });

  test("doctor history shows scoped frequency totals and CSV export", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const doctor = await login(request, "arun.dharee");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Doc Hist ${Date.now()}`,
      quantity: 4,
    });
    const created = await request.post(`${API_BASE}/restock-requests`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
      data: {
        collection_date: nextCollectionIso(),
        note: "doctor history",
        items: [{ inventory_id: item.id, item_name: item.item_name, quantity: 2 }],
      },
    });
    const requestId = (await apiJson(created)).request.id;
    await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "accepted" },
    });
    await pickRequest(request, operator.token, requestId);
    await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "ready" },
    });
    const completed = await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "completed" },
    });
    expect(completed.ok(), await completed.text()).toBeTruthy();

    await injectStaffSession(page, doctor.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/supply-requests`);
    await page.getByRole("button", { name: /^History/ }).click();
    await expect(page.getByText(/requests · \d+ completed/)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Most requested items")).toBeVisible();
    await expect(page.getByRole("article", { name: `Supply request ${requestId}`, exact: true })).toContainText(item.item_name);
    await expect(page.getByRole("button", { name: "Export CSV" })).toBeVisible();
    const csvBox = await page.getByRole("button", { name: "Export CSV" }).boundingBox();
    expect(csvBox?.height || 0).toBeGreaterThanOrEqual(44);
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(page.getByText("Total", { exact: true })).toBeVisible();
    await expect(page.getByText("Completed", { exact: true })).toBeVisible();
  });

  test("operator history filters change displayed records, stats, and stay tappable", async ({
    request,
    page,
  }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const doctor = await login(request, "arun.dharee");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Op Filter ${Date.now()}`,
      quantity: 4,
    });
    const created = await request.post(`${API_BASE}/restock-requests`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
      data: {
        collection_date: nextCollectionIso(),
        note: "operator filters",
        items: [{ inventory_id: item.id, item_name: item.item_name, quantity: 1 }],
      },
    });
    const requestId = (await apiJson(created)).request.id;
    await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "accepted" },
    });
    await pickRequest(request, operator.token, requestId);
    await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "ready" },
    });
    const completed = await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "completed" },
    });
    expect(completed.ok(), await completed.text()).toBeTruthy();

    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/supply-requests`);
    await page.getByRole("button", { name: /^History/ }).click();
    await expect(page.getByLabel("Request #")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByLabel("Operator")).toBeVisible();
    await expect(page.getByLabel("Folder / category")).toBeVisible();
    const categoryLabels = await page.getByLabel("Folder / category").locator("option").allTextContents();
    const visibleCategoryLabels = categoryLabels.filter((label) => label && label !== "All folders");
    expect(new Set(visibleCategoryLabels).size).toBe(visibleCategoryLabels.length);
    await page.getByLabel("Request #").fill(String(requestId));
    await expect(page.getByText("1 filter active")).toBeVisible();
    await expect(page.getByRole("button", { name: "Clear filters" })).toBeVisible();
    await page.getByRole("button", { name: "Clear filters" }).click();
    await expect(page.getByText("No history filters applied")).toBeVisible();
    await page.getByLabel("Item").fill(item.item_name);
    await expect(page.getByText(item.item_name).first()).toBeVisible({ timeout: 15_000 });
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(page.getByRole("button", { name: /Filters/ })).toBeVisible();
    await expect(page.getByLabel("Request #")).toHaveCount(0);
    await page.getByRole("button", { name: /Filters/ }).click();
    await expect(page.getByLabel("Request #")).toBeVisible();
    const requestBox = await page.getByLabel("Request #").boundingBox();
    expect(requestBox?.height || 0).toBeGreaterThanOrEqual(44);
    await page.getByLabel("Request #").fill("preserved-id");
    await page.getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: /Filters/ }).click();
    await expect(page.getByLabel("Request #")).toHaveValue("preserved-id");
  });

  test("expired stock is badged and excluded from usable availability", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const name = `E2E Expired ${Date.now()}`;
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name,
      quantity: 5,
      expiryDate: "2020-01-01",
    });
    const stock = await request.get(`${API_BASE}/inventory`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    const row = (await apiJson(stock)).ocs_stock.find((entry) => entry.id === item.id);
    expect(Number(row.expired_quantity)).toBe(5);
    expect(Number(row.available_to_use)).toBe(0);
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await openStockTab(page);
    await page.getByLabel("Search stock items").fill(name);
    const itemRow = page.getByRole("row").filter({ hasText: name }).first();
    await expect(itemRow).toBeVisible({ timeout: 20_000 });
    await expect(itemRow.getByLabel("Stock status: Expired")).toBeVisible();
  });

  test("background stock refresh keeps the current rows visible", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const name = `E2E Refresh ${Date.now()}`;
    await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name,
      quantity: 0,
    });
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await openStockTab(page);
    await page.getByLabel("Search stock items").fill(name);
    const itemRow = page.getByRole("row").filter({ hasText: name }).first();
    await expect(itemRow).toBeVisible({ timeout: 20_000 });
    const rowTopBeforeRefresh = (await itemRow.boundingBox())?.y;

    let releaseRefresh;
    const heldRefresh = new Promise((resolve) => { releaseRefresh = resolve; });
    let refreshStarted;
    const startedRefresh = new Promise((resolve) => { refreshStarted = resolve; });
    await page.route((url) => url.pathname === "/api/inventory", async (route) => {
      refreshStarted();
      await heldRefresh;
      await route.continue();
    });
    try {
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await startedRefresh;
      await expect(page.getByText("Updating stock…")).toBeVisible();
      await expect(itemRow).toBeVisible();
      await expect(page.getByText("Updating items…")).toHaveCount(0);
      expect((await itemRow.boundingBox())?.y).toBe(rowTopBeforeRefresh);
    } finally {
      releaseRefresh();
    }
    await expect(page.getByText("Updating stock…")).toHaveCount(0);
    await expect(itemRow).toBeVisible();
    expect((await itemRow.boundingBox())?.y).toBe(rowTopBeforeRefresh);
  });

  test("empty supply history stays compact during background refresh", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    await injectStaffSession(page, admin.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.route((url) => url.pathname === "/api/restock-requests", async (route) => {
      const isHistory = new URL(route.request().url()).searchParams.get("view") === "history";
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ requests: [], total: 0, ...(isHistory ? { doctor_counts: [], item_counts: [] } : {}) }),
      });
    });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("tab", { name: "Supply requests", exact: true }).click();
    await page.getByRole("button", { name: "View history" }).click();
    const emptyHistory = page.getByText("No archived requests match the current history view.");
    await expect(emptyHistory).toBeVisible();

    let releaseRefresh;
    const heldRefresh = new Promise((resolve) => { releaseRefresh = resolve; });
    let refreshStarted;
    const startedRefresh = new Promise((resolve) => { refreshStarted = resolve; });
    await page.route((url) => url.pathname === "/api/restock-requests" && new URL(url).searchParams.get("view") === "history", async (route) => {
      refreshStarted();
      await heldRefresh;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ requests: [], total: 0 }) });
    });
    try {
      await page.evaluate(() => window.dispatchEvent(new Event("supply-requests-updated")));
      await startedRefresh;
      await expect(emptyHistory).toBeVisible();
      await expect(page.getByRole("button", { name: "Back to active" })).toBeVisible();
      await expect(page.getByText("Loading history…")).toHaveCount(0);
    } finally {
      releaseRefresh();
    }
    await expect(emptyHistory).toBeVisible();
  });

  test("missing expiry and non-expiring stock use different labels", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const missingName = `E2E Missing ${Date.now()}`;
    const nonName = `E2E NonExp ${Date.now()}`;
    await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: missingName,
      quantity: 2,
      expiryDate: null,
    });
    await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: nonName,
      quantity: 2,
      isNonExpiring: true,
    });
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await openStockTab(page);
    await page.getByLabel("Search stock items").fill(missingName);
    await expect(page.getByText(missingName).first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Expiry missing").first()).toBeVisible();
    await page.getByLabel("Search stock items").fill(nonName);
    await expect(page.getByText(nonName).first()).toBeVisible();
    await expect(page.getByText("Non-expiring").first()).toBeVisible();
    await expect(page.getByText("No expiry")).toHaveCount(0);
  });

  test("selected doctor bag summaries never use My Stock and stay consistent", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    const inventory = await request.get(`${API_BASE}/inventory`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    const doctors = (await apiJson(inventory)).doctors || [];
    const doctor = doctors.find((row) => /arun/i.test(row.full_name)) || doctors[0];
    expect(doctor?.id).toBeTruthy();
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await openStockTab(page);
    await page.getByLabel("Stock location").selectOption(String(doctor.id));
    await expect(page.getByRole("heading", { level: 1, name: new RegExp(`${doctor.full_name}'s bag`, "i") })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("My Stock")).toHaveCount(0);
    await page.getByRole("button", { name: "Reports", exact: true }).click();
    await expect(page.getByText(/Bag low stock|Bag value/i).first()).toBeVisible();
    const missingCard = page.getByRole("button", { name: /Bag missing expiry/i });
    const missingFilter = page.getByRole("button", { name: /Missing expiry \(/ });
    if (await missingCard.count()) {
      const cardText = await missingCard.innerText();
      const filterText = await missingFilter.innerText();
      const cardCount = cardText.match(/(\d+)/)?.[1];
      const filterCount = filterText.match(/(\d+)/)?.[1];
      expect(cardCount).toBe(filterCount);
    }
  });

  test("incomplete pricing is not shown as a complete Rs 0.00 valuation", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const legacyUnpriced = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Unpriced ${Date.now()}`,
      quantity: 0,
      costPrice: 0,
    });
    // Deliberately model an imported legacy balance that predates the verified
    // batch-cost gate. New receipts must never create this state through the API.
    const db = openE2eDb();
    db.prepare(`
      INSERT INTO inventory_batches (item_id, quantity_remaining, expiry_date, unit_cost, is_non_expiring)
      VALUES (?, 3, '2029-06-01', 0, 0)
    `).run(legacyUnpriced.id);
    db.prepare("UPDATE inventory SET quantity = 3 WHERE id = ?").run(legacyUnpriced.id);
    db.close();
    await injectStaffSession(page, admin.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("button", { name: "Reports", exact: true }).click();
    await expect(page.getByText("Incomplete").first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Warehouse value").filter({ visible: true })).toBeVisible();
  });

  test("unreconciled legacy ready request cannot be collected", async ({ request, page }) => {
    const doctor = await login(request, "arun.dharee");
    const operator = await login(request, "operator01");
    const db = openE2eDb();
    const user = db.prepare("SELECT id, doctor_id FROM users WHERE username = 'arun.dharee'").get();
    const requestId = Number(
      db
        .prepare(
          `INSERT INTO restock_requests (doctor_id, requested_by_user_id, collection_date, collection_day, status, note, ready_at)
           VALUES (?, ?, ?, 1, 'ready', 'e2e-legacy-ready', CURRENT_TIMESTAMP)`,
        )
        .run(user.doctor_id, user.id, nextCollectionIso()).lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO restock_request_items (request_id, inventory_id, item_name, quantity) VALUES (?, NULL, 'Legacy gauze', 2)`,
    ).run(requestId);
    db.close();
    await injectStaffSession(page, doctor.token);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${STAFF_BASE}/supply-requests`);
    await expect(page.getByText("Stock information needs review").first()).toBeVisible({ timeout: 20_000 });
    const legacyCard = page.locator("article").filter({ hasText: "Stock information needs review" }).first();
    await expect(legacyCard.getByRole("button", { name: /Confirm collection|Supply Collected/i })).toHaveCount(0);
    const blocked = await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "completed" },
    });
    expect(blocked.status()).toBe(409);
  });

  test("admin exceptional actions require a reason and confirmation", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E AdminAct ${Date.now()}`,
      quantity: 4,
    });
    await injectStaffSession(page, admin.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByLabel("Search stock items").fill(item.item_name);
    await expect(page.getByText(item.item_name).first()).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "Exceptional actions" }).first().click();
    await page.getByRole("menuitem", { name: "Admin override transfer" }).click({ force: true });
    await expect(page.getByText(/exceptional administrator transfer/i)).toBeVisible();
    await page.locator("div.max-h-44 button").first().click();
    await page.getByLabel(/operational override reason/i).fill("Need to move stock for a same-day visit");
    await page.getByRole("button", { name: "Review transfer" }).click();
    await expect(page.getByRole("button", { name: "Confirm admin override transfer" })).toBeVisible();
  });

  test("mobile shipment controls do not overlap", async ({ page, request }) => {
    const admin = await login(request, "shravan.joaheer");
    await injectStaffSession(page, admin.token);
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("combobox", { name: "Inventory section" }).selectOption("shipments");
    await expect(page.getByRole("button", { name: "Check delivery" })).toBeVisible({ timeout: 20_000 });
    const validate = await page.getByRole("button", { name: "Check delivery" }).boundingBox();
    expect(validate?.width || 0).toBeGreaterThan(200);
  });

  test("operator quick Receive saves a linked delivery in one flow", async ({ page, request }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const item = await createStockedItem(request, {
      adminToken: admin.token, operatorToken: operator.token,
      name: `E2E Quick Receive ${Date.now()}`, quantity: 0,
    });
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await openStockTab(page);
    await page.getByLabel("Search stock items").fill(item.item_name);
    await expect(page.getByText(item.item_name).filter({ visible: true }).first()).toBeVisible();
    await page.getByRole("button", { name: "Receive stock" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Supplier", { exact: true }).fill("E2E Quick Supplier");
    await dialog.getByLabel(/Delivery note or reference/i).fill(`E2E-QUICK-${Date.now()}`);
    await dialog.getByLabel("Quantity to receive").fill("2");
    await dialog.getByLabel("Batch expiry date").fill("2029-06-01");
    await dialog.getByRole("button", { name: "Review receive" }).click();
    await dialog.getByRole("button", { name: "Receive", exact: true }).click();
    await expect(dialog).toBeHidden();
    const db = openE2eDb();
    const receipt = db.prepare(`
      SELECT st.released_batch_id, s.id AS shipment_id
      FROM inventory_staging st JOIN inventory_shipments s ON s.id=st.shipment_id
      WHERE st.released_inventory_id=? AND st.status='released'
      ORDER BY st.id DESC LIMIT 1
    `).get(item.id);
    db.close();
    expect(Number(receipt?.shipment_id || 0)).toBeGreaterThan(0);
    expect(Number(receipt?.released_batch_id || 0)).toBeGreaterThan(0);
  });

  test("phone delivery list filters pending work by supplier", async ({ page, request }) => {
    const operator = await login(request, "operator01");
    const db = openE2eDb();
    const folderId = db.prepare("SELECT id FROM inventory_folders ORDER BY id LIMIT 1").get().id;
    for (const supplier of ["E2E Alpha Delivery", "E2E Beta Delivery"]) {
      const id = Number(db.prepare(`
        INSERT INTO inventory_shipments (supplier,delivery_note,status,total_rows,valid_rows)
        VALUES (?,?,'pending',1,1)
      `).run(supplier, `SEARCH-${supplier}-${Date.now()}`).lastInsertRowid);
      db.prepare(`
        INSERT INTO inventory_staging (folder_id,item_name,quantity,cost_price,expiry_date,status,shipment_id)
        VALUES (?,'Search test item',1,5,'2029-06-01','pending',?)
      `).run(folderId, id);
    }
    db.close();
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("combobox", { name: "Inventory section" }).selectOption("shipments");
    const search = page.getByRole("searchbox", { name: "Find a delivery" });
    await expect(search).toBeVisible();
    await search.fill("Alpha Delivery");
    await expect(page.getByRole("button", { name: /E2E Alpha Delivery/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /E2E Beta Delivery/ })).toHaveCount(0);
  });

  test("last inventory control scrolls above bottom navigation", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 390, height: 720 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await openStockTab(page);
    const next = page.getByTestId("inventory-pagination").getByRole("button", { name: "Next" });
    await next.scrollIntoViewIfNeeded();
    const box = await next.boundingBox();
    expect(box).toBeTruthy();
    expect((box?.y || 0) + (box?.height || 0)).toBeLessThan(720 - 56);
  });

  test("doctor-bag cards have visible accessible navigation", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const inventory = await request.get(`${API_BASE}/inventory`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    const body = await apiJson(inventory);
    const doctor = (body.doctors || []).find((row) => /arun/i.test(row.full_name)) || body.doctors?.[0];
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E BagCard ${Date.now()}`,
      quantity: 3,
    });
    const transferred = await request.post(`${API_BASE}/inventory/restock`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { ocs_item_id: item.id, doctor_id: doctor.id, quantity: 1, confirm: true },
    });
    expect(transferred.ok(), await transferred.text()).toBeTruthy();
    await injectStaffSession(page, admin.token);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("combobox", { name: "Inventory section" }).selectOption("bags");
    const bagCard = page.getByRole("button", { name: /View .* bag/i }).first();
    await expect(bagCard).toBeVisible({ timeout: 20_000 });
    const box = await bagCard.boundingBox();
    expect((box?.height || 0)).toBeGreaterThanOrEqual(44);
    await bagCard.click();
    await expect(page.getByText("My Stock")).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1, name: /bag/i })).toBeVisible();
  });

  test("closed mobile navigation is not exposed as active navigation", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${STAFF_BASE}/inventory`);
    const bottomNav = page.locator("#ocs-bottom-nav");
    await expect(bottomNav.getByRole("link")).toHaveCount(3);
    await expect(bottomNav.getByRole("link", { name: "Home", exact: true })).toBeVisible();
    await expect(bottomNav.getByRole("link", { name: "Add patient", exact: true })).toBeVisible();
    await expect(bottomNav.getByRole("link", { name: "Reviews", exact: true })).toBeVisible();
    await expect(bottomNav.getByRole("link", { name: "Inventory", exact: true })).toHaveCount(0);
    await expect(page.getByRole("dialog", { name: "Navigation menu" })).toHaveCount(0);
    await page.getByRole("button", { name: "Open menu" }).click();
    await expect(page.getByRole("dialog", { name: "Navigation menu" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Navigation menu" })).toHaveCount(0);
  });

  test("doctors can open stock history instead of being redirected", async ({ request, page }) => {
    const doctor = await login(request, "arun.dharee");
    await injectStaffSession(page, doctor.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/stock-history`);
    await expect(page).toHaveURL(/\/stock-history/);
    await expect(page.getByRole("heading", { name: "Stock history" })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Download CSV" })).toBeVisible();
  });

  test("doctor restock controls are request actions and dirty drafts confirm before close", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const doctor = await login(request, "arun.dharee");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E RequestPrefill ${Date.now()}`,
      quantity: 6,
    });
    await injectStaffSession(page, doctor.token);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await expect(page.getByRole("button", { name: "OCS depot" })).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "OCS depot" }).click();
    await page.getByPlaceholder("Search items").fill(item.item_name);
    await expect(page.getByText(item.item_name).first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Restock", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Add to request" }).first().click();
    await expect(page).toHaveURL(/compose=1/);
    const requestDialog = page.getByRole("dialog", { name: "Request Supply from OCS", exact: true });
    await expect(requestDialog.getByText(item.item_name, { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(requestDialog.getByText("6 available", { exact: true })).toBeVisible();
    await requestDialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByRole("heading", { name: /Discard this request draft/i })).toBeVisible();
    await page.getByRole("button", { name: "Continue editing" }).click();
    await expect(requestDialog.getByText(item.item_name, { exact: true })).toBeVisible();
  });

  test("doctor stock health follows the selected bag or depot without duplicate summary cards", async ({ request, page }) => {
    const doctor = await login(request, "arun.dharee");
    await injectStaffSession(page, doctor.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    const bagHealth = page.getByRole("region", { name: "My bag stock health", exact: true });
    await expect(bagHealth).toBeVisible({ timeout: 20_000 });
    await expect(bagHealth.getByRole("button", { name: /^Low stock:/ })).toBeVisible();
    await expect(page.getByText("My bag at or below par", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "OCS depot", exact: true }).click();
    await expect(page.getByRole("heading", { name: "OCS depot", exact: true }).first()).toBeVisible();
    await expect(page.getByRole("region", { name: "OCS depot stock health", exact: true }).getByRole("button", { name: /^Low stock:/ })).toBeEnabled();
    await expect(bagHealth).toHaveCount(0);
    await expect(page.getByText("Depot can fill", { exact: true })).toHaveCount(0);
  });

  test("reconciliation review opens a preview without mutating stock", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    const admin = await login(request, "shravan.joaheer");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E PreviewRecon ${Date.now()}`,
      quantity: 6,
    });
    const db = openE2eDb();
    const doctorRow = db.prepare("SELECT id, doctor_id FROM users WHERE username = 'arun.dharee'").get();
    const requestId = Number(
      db
        .prepare(
          `INSERT INTO restock_requests (doctor_id, requested_by_user_id, collection_date, collection_day, status, note)
           VALUES (?, ?, ?, 1, 'accepted', 'e2e-preview')`,
        )
        .run(doctorRow.doctor_id, doctorRow.id, nextCollectionIso()).lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO restock_request_items (request_id, inventory_id, item_name, quantity) VALUES (?, ?, ?, 2)`,
    ).run(requestId, item.id, item.item_name);
    const beforeEvents = db.prepare("SELECT COUNT(*) AS count FROM restock_request_events WHERE request_id = ?").get(requestId).count;
    db.close();
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/supply-requests`);
    await page.getByRole("button", { name: /Needs review/i }).click();
    const detailsButton = page.getByRole("button", { name: `Open request ${requestId} details` });
    await expect(detailsButton).toBeVisible({ timeout: 20_000 });
    await detailsButton.click();
    await expect(page.getByRole("heading", { name: `Request #${requestId}` })).toBeVisible();
    await page.getByLabel(`Request #${requestId}`).getByRole("button", { name: "Review request" }).click();
    await expect(page.getByRole("button", { name: "Review stock information" })).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "Review stock information" }).click();
    await expect(page.getByRole("heading", { name: /Review stock information/i })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Apply review" })).toBeVisible();
    const dbAfter = openE2eDb();
    const afterEvents = dbAfter.prepare("SELECT COUNT(*) AS count FROM restock_request_events WHERE request_id = ?").get(requestId).count;
    const fulfilments = dbAfter.prepare("SELECT COUNT(*) AS count FROM restock_request_fulfillments WHERE request_id = ?").get(requestId).count;
    dbAfter.close();
    expect(afterEvents).toBe(beforeEvents);
    expect(fulfilments).toBe(0);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("heading", { name: /Review stock information/i })).toHaveCount(0);
  });

  test("ready request with complete picked batches collects without a reconciliation step", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    const admin = await login(request, "shravan.joaheer");
    const doctor = await login(request, "arun.dharee");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E Ready Reconcile ${Date.now()}`,
      quantity: 6,
    });
    const created = await request.post(`${API_BASE}/restock-requests`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
      data: {
        collection_date: nextCollectionIso(),
        note: "ready reconciliation",
        items: [{ inventory_id: item.id, item_name: item.item_name, quantity: 2 }],
      },
    });
    expect(created.ok(), await created.text()).toBeTruthy();
    const requestId = (await apiJson(created)).request.id;
    const accepted = await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "accepted" },
    });
    expect(accepted.ok(), await accepted.text()).toBeTruthy();
    await pickRequest(request, operator.token, requestId);
    const ready = await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "ready" },
    });
    expect(ready.ok(), await ready.text()).toBeTruthy();

    const db = openE2eDb();
    db.prepare(`
      UPDATE restock_request_fulfillment_items
      SET fulfilled_quantity = 0
      WHERE fulfilment_id = (
        SELECT id FROM restock_request_fulfillments WHERE request_id = ? ORDER BY id DESC LIMIT 1
      )
    `).run(requestId);
    db.close();

    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory?tab=queues&queue=awaiting_collection`);
    await page.getByRole("button", { name: `Open request ${requestId} details` }).click();
    await expect(page.getByLabel(`Request #${requestId}`).getByText("Stock information needs review")).toHaveCount(0);
    await page.getByLabel(`Request #${requestId}`).getByRole("button", { name: "Confirm handover" }).click();
    await expect(page.getByRole("heading", { name: "Confirm supply handover" })).toBeVisible();
    await page.getByRole("button", { name: "Confirm handover" }).last().click();
    await expect(page.getByRole("heading", { name: "Confirm supply handover" })).toBeHidden();

    const detail = await request.get(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    expect(detail.ok(), await detail.text()).toBeTruthy();
    const detailBody = await apiJson(detail);
    expect(detailBody.request.fulfilment.items[0].fulfilled_quantity).toBe(2);
    expect(detailBody.request.status).toBe("completed");
    expect(detailBody.request.transfer_transaction_id).toBeTruthy();
  });

  test("ready requests hide Claim and editable fulfilment", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    const operator = await login(request, "operator01");
    const doctor = await login(request, "arun.dharee");
    const item = await createStockedItem(request, {
      adminToken: admin.token,
      operatorToken: operator.token,
      name: `E2E ReadyLock ${Date.now()}`,
      quantity: 4,
    });
    const created = await request.post(`${API_BASE}/restock-requests`, {
      headers: { Authorization: `Bearer ${doctor.token}` },
      data: {
        collection_date: nextCollectionIso(),
        note: "ready lock",
        items: [{ inventory_id: item.id, item_name: item.item_name, quantity: 1 }],
      },
    });
    const requestId = (await apiJson(created)).request.id;
    await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "accepted" },
    });
    await pickRequest(request, operator.token, requestId);
    await request.patch(`${API_BASE}/restock-requests/${requestId}`, {
      headers: { Authorization: `Bearer ${operator.token}` },
      data: { status: "ready" },
    });
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/supply-requests`);
    await page.getByRole("button", { name: /Awaiting pickup/i }).click();
    await expect(page.getByRole("button", { name: `Open request ${requestId} details` })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Claim" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Prepare pack" })).toHaveCount(0);
  });

  test("mobile stock history renders movement cards", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${STAFF_BASE}/stock-history`);
    await expect(page.getByRole("heading", { name: "Stock history" })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator("table")).toHaveCount(0);
    const card = page.locator("article").filter({ hasText: "Quantity change" }).first();
    await expect(card).toBeVisible();
    await expect(card.getByText(/Quantity change/i)).toBeVisible();
    await expect(card.locator("strong.tabular-nums").filter({ hasText: /^[+\u2212]\d+$/ })).toHaveCount(1);
    await expect(card.locator("span.sr-only")).toHaveText(/\((added|removed|unchanged)\)/);
    await expect(card.getByText(/Actor/i)).toBeVisible();
  });

  test("work queues count unique requests and select the first non-empty queue", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    const queues = await request.get(`${API_BASE}/restock-requests/queues`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    const body = await apiJson(queues);
    expect(body.counts.unique_requests).toBeDefined();
    const requestIds = [
      ...(body.new_requests || []),
      ...(body.changes || []),
      ...(body.shortages || []),
      ...(body.pick_today || []),
      ...(body.awaiting_collection || []),
      ...(body.reconciliation_required || []),
    ].map((row) => Number(row.id));
    expect(body.counts.unique_requests).toBe(new Set(requestIds).size);
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/supply-requests`);
    const priority = ["To prepare", "Awaiting pickup", "Needs review"];
    const toPrepareIds = new Set([
      ...(body.new_requests || []),
      ...(body.pick_today || []),
      ...(body.changes || []),
      ...(body.shortages || []),
      ...(body.reconciliation_required || []).filter((row) => row.status === "accepted"),
    ].map((row) => row.id));
    const counts = [toPrepareIds.size, body.counts.awaiting_collection, body.counts.reconciliation_required];
    const firstNonEmpty = counts.findIndex((count) => count > 0);
    if (firstNonEmpty < 0) {
      await expect(page.getByText("Nothing is waiting.")).toBeVisible();
    } else {
      await expect(page.getByRole("button", { name: new RegExp(priority[firstNonEmpty], "i") }).first()).toHaveAttribute("aria-pressed", "true");
    }
  });

  test("shipment import has an accessible label and disabled import control", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("combobox", { name: "Inventory section" }).selectOption("shipments");
    await expect(page.getByText(/usually 2–3 times per month, with no fixed dates/i).filter({ visible: true })).toBeVisible();
    await expect(page.getByText(/Received this month/i).filter({ visible: true })).toBeVisible();
    await expect(page.getByLabel("Delivery file")).toBeAttached({ timeout: 20_000 });
    await expect(page.getByText("Use this for a delivery with several products. Check the file, save the delivery, then add the goods to stock.")).toBeVisible();
    const importButton = page.getByRole("button", { name: "Save delivery" });
    await expect(importButton).toBeDisabled();
  });

  test("stock count requires a chosen scope and confirms full-catalogue sessions", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    const headers = { Authorization: `Bearer ${operator.token}` };
    const list = await apiJson(await request.get(`${API_BASE}/inventory/stocktake/sessions`, { headers }));
    for (const active of list.sessions.filter((entry) => !entry.owner_doctor_id && ["draft", "in_progress", "recount_required", "submitted", "approved"].includes(entry.status))) {
      const cancelled = await request.post(`${API_BASE}/inventory/stocktake/sessions/${active.id}/cancel`, { headers });
      expect(cancelled.ok(), await cancelled.text()).toBeTruthy();
    }
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await page.getByRole("tab", { name: "Stock Count" }).click();
    await expect(page.getByText("Estimated count variance", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "New stock count" }).click();
    const start = page.getByRole("button", { name: "Start stock count" });
    await expect(start).toBeDisabled();
    const location = page.getByRole("combobox", { name: "Location" });
    await expect(location.locator("option", { hasText: "Services" })).toHaveCount(0);
    await location.selectOption({ label: "All OCS folders" });
    await expect(start).toBeEnabled();
    await start.click();
    await expect(page.getByRole("dialog").getByText(/blind stock count/i)).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    await location.selectOption({ label: "Consumable" });
    await start.click();
    await expect(page).toHaveURL(/session=\d+/);
    const sessionUrl = page.url();
    const quantity = page.getByRole("textbox", { name: /^Shelf quantity for / });
    await expect(quantity).toHaveCount(1);
    const itemLabel = await quantity.getAttribute("aria-label");
    await quantity.fill("invalid");
    await page.getByRole("tab", { name: "Stock Count" }).click();
    await expect(quantity).toHaveValue("invalid");
    await page.getByRole("button", { name: "New stock count" }).click();
    await expect(page.getByRole("alert")).toContainText("Enter a whole number");
    await expect(page).toHaveURL(sessionUrl);
    await quantity.fill("0");
    await page.getByRole("button", { name: "New stock count" }).click();
    await location.selectOption({ label: "Consumable" });
    await page.getByRole("button", { name: "Continue count" }).click();
    await expect(page).toHaveURL(sessionUrl);
    await page.getByText("Count options", { exact: true }).click();
    await page.getByRole("button", { name: "Show as list" }).click();
    await expect(page.getByRole("textbox", { name: itemLabel, exact: true })).toHaveValue("0");
    await page.getByText("Count options", { exact: true }).click();
    await page.getByRole("button", { name: "Cancel count" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel count" }).click();
    await expect(page.getByRole("button", { name: "New stock count" })).toBeEnabled();
  });

  test("service items omit stock-only fields in the warehouse editor and details", async ({ request, page }) => {
    const admin = await login(request, "shravan.joaheer");
    await injectStaffSession(page, admin.token);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${STAFF_BASE}/inventory`);
    await openStockTab(page);

    const itemTypes = page.getByRole("navigation", { name: "Inventory item type" });
    await expect(itemTypes.getByRole("button", { name: /^Physical stock/ })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("textbox", { name: "Search stock items" }).fill("IV Lasilix 20mg");
    await expect(page.getByRole("button", { name: "Show details for IV Lasilix 20mg" })).toHaveCount(0);
    await itemTypes.getByRole("button", { name: /^Services/ }).click();
    await expect(itemTypes.getByRole("button", { name: /^Services/ })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("textbox", { name: "Search stock items" }).fill("IV Lasilix 20mg");
    await expect(page.getByRole("columnheader", { name: "Type" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Selling price" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Cost price" })).toHaveCount(0);
    await expect(page.getByRole("columnheader", { name: "Available" })).toHaveCount(0);
    await expect(page.getByRole("columnheader", { name: "Expiry" })).toHaveCount(0);
    await expect(page.getByText("Non-stock service", { exact: true })).toHaveCount(0);
    const serviceBatchRequests = [];
    page.on("request", (nextRequest) => {
      if (/\/api\/inventory\/items\/\d+\/batches(?:\?|$)/.test(nextRequest.url())) {
        serviceBatchRequests.push(nextRequest.url());
      }
    });
    const detailsButton = page.getByRole("button", { name: "Show details for IV Lasilix 20mg" });
    await expect(detailsButton).toBeVisible({ timeout: 20_000 });
    await detailsButton.click();
    await expect(page.getByText("Service pricing", { exact: true })).toBeVisible();
    await page.waitForTimeout(250);
    expect(serviceBatchRequests).toEqual([]);
    await expect(page.getByText("Stock item not found.")).toHaveCount(0);
    await expect(page.getByText(/^Attributes:/)).toHaveCount(0);
    await expect(page.getByText(/^MOA Notes:/)).toHaveCount(0);
    await expect(page.getByText("Batch List (FEFO)", { exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: "Edit service price" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit service" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("tab", { name: "Definition" })).toBeVisible();
    await expect(dialog.getByRole("tab", { name: "Pricing" })).toBeVisible();
    await expect(dialog.getByRole("tab", { name: "Stock policy" })).toHaveCount(0);
    await expect(dialog.getByText("Attributes", { exact: true })).toHaveCount(0);
    await expect(dialog.getByText("Unit", { exact: true })).toHaveCount(0);
    await expect(dialog.getByText("MOA notes", { exact: true })).toHaveCount(0);
    await dialog.getByRole("tab", { name: "Pricing" }).click();
    await expect(dialog.getByText("Cost price (Rs)", { exact: true })).toHaveCount(0);
    await expect(dialog.getByText("Selling price (Rs)", { exact: true })).toBeVisible();
  });

  test("mobile inventory picker keeps the page from scrolling sideways", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto(`${STAFF_BASE}/inventory`);
    const section = page.getByRole("combobox", { name: "Inventory section" });
    await expect(section).toBeVisible({ timeout: 20_000 });
    await section.selectOption("count");
    await expect(section).toHaveValue("count");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    expect(overflow).toBeFalsy();
  });

  test("mobile drawer traps focus and restores it to the menu button", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    await injectStaffSession(page, operator.token);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${STAFF_BASE}/inventory`);
    const menu = page.getByRole("button", { name: "Open menu" });
    await menu.click();
    const dialog = page.getByRole("dialog", { name: "Navigation menu" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Close menu" })).toBeFocused();
    await expect(page.locator("#ocs-app-main")).toHaveAttribute("inert", "");
    await expect(page.locator("#ocs-mobile-topbar")).toHaveAttribute("inert", "");
    await expect(page.locator("#ocs-app-main")).toHaveAttribute("aria-hidden", "true");
    await page.keyboard.press("Shift+Tab");
    await expect(dialog.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Tab");
    await expect(dialog.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(menu).toBeFocused();
    await expect(page.locator("#ocs-app-main")).not.toHaveAttribute("inert");
    await expect(page.locator("#ocs-mobile-topbar")).not.toHaveAttribute("inert");
    await menu.click();
    await expect(dialog).toBeVisible();
    await expect(page.locator("#ocs-app-main")).toHaveAttribute("inert", "");
    await page.keyboard.press("Escape");
    await expect(page.locator("#ocs-app-main")).not.toHaveAttribute("inert");
    await expect(page.locator("#ocs-app-main")).not.toHaveAttribute("aria-hidden");
    await menu.click();
    await page.keyboard.press("Escape");
    await expect(page.locator("#ocs-app-main")).not.toHaveAttribute("inert");
    expect(await page.evaluate(() => document.body.style.overflow)).toBe("");
    await expect(menu).toBeFocused();
  });

  test("fixed bottom navigation does not cover the last queue control", async ({ request, page }) => {
    const operator = await login(request, "operator01");
    await injectStaffSession(page, operator.token);
    for (const width of [320, 390, 500]) {
      await page.setViewportSize({ width, height: 720 });
      await page.goto(`${STAFF_BASE}/inventory`);
      await page.getByRole("combobox", { name: "Inventory section" }).selectOption("queues");
      await page.getByRole("link", { name: "Supply requests", exact: true }).click();
      const last = page.getByRole("button", { name: /History/i });
      await last.scrollIntoViewIfNeeded();
      const box = await last.boundingBox();
      const nav = page.getByRole("navigation").last();
      const navBox = await nav.boundingBox();
      expect(box).toBeTruthy();
      expect(navBox).toBeTruthy();
      expect((box.y || 0) + (box.height || 0)).toBeLessThanOrEqual((navBox.y || 0) + 1);
    }
  });
});
