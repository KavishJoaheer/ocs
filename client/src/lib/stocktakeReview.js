export function surplusLotReady(line) {
  const expiryOk = Boolean(line?.surplus_is_non_expiring) || Boolean(String(line?.surplus_expiry_date || "").trim());
  const supplierOk = String(line?.surplus_supplier_name || "").trim().length >= 2;
  const deliveredOk = Boolean(String(line?.surplus_received_date || "").trim());
  return expiryOk && supplierOk && deliveredOk;
}
