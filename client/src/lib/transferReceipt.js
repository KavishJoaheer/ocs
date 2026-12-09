export function escapePrintHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function buildTransferReceiptPrintHtml(receipt) {
  const rows = (receipt?.items || [])
    .map(
      (line) => `
          <tr>
            <td>${escapePrintHtml(line.item_name || "")}</td>
            <td>${escapePrintHtml(line.batch_number || "N/A")} / ${escapePrintHtml(line.expiry || "N/A")}</td>
            <td>${escapePrintHtml(line.quantity || 0)}</td>
            <td>${escapePrintHtml(line.unit || "unit")}</td>
          </tr>
        `,
    )
    .join("");
  return `
      <html>
        <head>
          <title>${escapePrintHtml(receipt?.title || "Stock Transfer Note")} - ${escapePrintHtml(receipt?.transaction_id || "")}</title>
          <style>
            body { font-family: Arial, sans-serif; color: #111; padding: 20px; }
            .header { display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:16px; }
            .logo { font-weight:700; font-size:18px; }
            .meta { font-size:12px; margin: 12px 0; }
            table { width:100%; border-collapse:collapse; margin-top:12px; font-size:12px; }
            th, td { border:1px solid #111; padding:8px; text-align:left; }
            .footer { margin-top:24px; font-size:12px; }
          </style>
        </head>
        <body>
          <div class="header">
            <div>
              <div class="logo">OCS Medecins</div>
              <div>${escapePrintHtml(receipt?.title || "Stock Transfer Note")}</div>
            </div>
            <div><strong>Transaction ID:</strong> ${escapePrintHtml(receipt?.transaction_id || "")}</div>
          </div>
          <div class="meta">
            ${receipt?.historical_dispatch_note ? `<p>${escapePrintHtml(receipt.historical_dispatch_note)}</p>` : ""}
            <div><strong>${receipt?.historical_dispatch_note ? "Recorded at:" : "Date & Time:"}</strong> ${escapePrintHtml(receipt?.date_time || "")}</div>
            <div><strong>Issued By:</strong> ${escapePrintHtml(receipt?.issued_by_name || "")}</div>
            <div><strong>Received By:</strong> ${escapePrintHtml(receipt?.received_by_name || "")}</div>
          </div>
          <table>
            <thead>
              <tr>
                <th>Item Name</th>
                <th>Batch Number / Expiry</th>
                <th>Quantity Transferred</th>
                <th>Unit</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
          <div class="footer">
            <div>Digital Signature: ____________________</div>
            <div>Generated at: ${new Date().toLocaleString()}</div>
          </div>
        </body>
      </html>
    `;
}

export function printTransferReceipt(receipt) {
  if (!receipt) return false;
  const printWindow = window.open("", "_blank", "noopener,noreferrer");
  if (!printWindow) return false;
  printWindow.document.write(buildTransferReceiptPrintHtml(receipt));
  printWindow.document.close();
  printWindow.focus();
  printWindow.print();
  return true;
}
