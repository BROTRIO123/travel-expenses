// Report output: printable page (paper or "Save as PDF") and an .xlsx export.
// Layout follows the existing "Travel Expense Report" Excel so accounting sees a familiar form.
import { CATEGORIES, payById, sortedExpenses, totals, period, rateOf, reimbursableNIS, fmtMoney, fmtDate, catById } from "./model.js";
import { pdfjs, renderPdfPage, loadImage } from "./ocr.js";

const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export function reportHtml(trip) {
  const t = totals(trip), p = period(trip), rows = sortedExpenses(trip);
  const rates = Object.entries(trip.rates || {}).filter(([c, r]) => c !== "NIS" && r > 0);
  const ecbDates = [...new Set(Object.values(trip.rateInfo || {}).filter(i => i?.source === "ecb").map(i => i.date))];
  const rateNote = trip.ratesNote || (ecbDates.length ? `ECB reference rates, ${ecbDates.map(fmtDate).join(", ")}` : "");
  const catCells = e => CATEGORIES.map(c => `<td class="num">${c.id === e.category ? fmtMoney(e.amount) : ""}</td>`).join("");
  const body = rows.map(e => {
    const r = rateOf(trip, e.currency);
    return `<tr>
      <td>${fmtDate(e.date)}</td>
      <td class="desc"><bdi>${esc(e.description || e.merchant)}</bdi>${e.merchant && e.description ? ` <span class="muted">(<bdi>${esc(e.merchant)}</bdi>)</span>` : ""}</td>
      ${catCells(e)}
      <td>${payById(e.payment).en}</td>
      <td class="num">${r == null ? "<b class='warn'>?</b>" : fmtMoney(r, r < 1 ? 4 : 2)}</td>
      <td>${esc(e.currency)}</td>
      <td class="num">${fmtMoney(e.amount)}</td>
      <td class="num">${e.payment === "company" ? "" : fmtMoney(reimbursableNIS(trip, e))}</td>
      <td class="num">${e.file ? String(e.seq).padStart(2, "0") : "<span class='muted'>none</span>"}</td>
    </tr>`;
  }).join("");

  return `
  <section class="rep-sheet">
    <h1>Travel Expense Report</h1>
    <div class="rep-head">
      <table class="kv">
        <tr><th>Name</th><td>${esc(trip.employee)}</td></tr>
        <tr><th>Department</th><td>${esc(trip.department)}</td></tr>
        <tr><th>Period</th><td>From ${fmtDate(p.from)} to ${fmtDate(p.to)}</td></tr>
        <tr><th>Per Diem Received</th><td>${trip.perDiem?.amount ? `${fmtMoney(trip.perDiem.amount)} ${esc(trip.perDiem.currency)}` : "0"}</td></tr>
        <tr class="due"><th>Total Reimbursement Due in NIS</th><td>₪ ${fmtMoney(t.dueNIS)}</td></tr>
      </table>
      <table class="kv">
        <tr><th>Project Name / Purpose</th><td dir="auto">${esc(trip.purpose || trip.name)}</td></tr>
        <tr><th>Destination</th><td dir="auto">${esc(trip.destination)}</td></tr>
        <tr><th>Date Submitted</th><td>${trip.submittedAt ? fmtDate(trip.submittedAt.slice(0, 10)) : ""}</td></tr>
        <tr><th>Authorized by</th><td class="sign">${esc(trip.authorizedBy)}</td></tr>
      </table>
      <table class="kv rates">
        <tr><th colspan="2">Rates in NIS</th></tr>
        ${rates.map(([c, r]) => `<tr><td class="num">${+Number(r).toFixed(4)}</td><td>${c}</td></tr>`).join("")}
        <tr><td class="num">1</td><td>NIS</td></tr>
        ${rateNote ? `<tr><td colspan="2" class="muted small">${esc(rateNote)}</td></tr>` : ""}
      </table>
    </div>
    ${t.missingRates.length ? `<p class="warn">Missing exchange rate for: ${t.missingRates.join(", ")}</p>` : ""}
    <table class="rep-table">
      <thead><tr>
        <th>Date</th><th>Description of Expense</th>
        ${CATEGORIES.map(c => `<th>${c.en}</th>`).join("")}
        <th>Payment Method</th><th>Currency Exchange Rate</th><th>Expense Currency</th><th>Total in Currency</th><th>Total NIS (₪)</th><th>Receipt #</th>
      </tr></thead>
      <tbody>${body || `<tr><td colspan="14" class="muted">No expenses</td></tr>`}</tbody>
      <tfoot>
        <tr><td colspan="2">Total in NIS, all payment methods</td>${CATEGORIES.map(c => `<td class="num">${fmtMoney(t.byCat[c.id])}</td>`).join("")}<td colspan="4"></td><td></td><td></td></tr>
        <tr class="due"><td colspan="12" class="right">Total Reimbursement:</td><td class="num">₪ ${fmtMoney(t.reimbursableNIS)}</td><td></td></tr>
      </tfoot>
    </table>
    <p class="muted small">Total NIS is filled only for expenses paid in cash or by personal card, as in the original form. Paid by company card (for reference): ₪ ${fmtMoney(t.companyNIS)}.</p>
  </section>`;
}

// Appends one printed page per receipt (images, and PDF pages rendered to images).
// Appends one printed page per receipt. Every receipt (photo or PDF page) is drawn to a canvas and embedded
// as a data: URL, so the print engine (including Safari on iPhone) never has to fetch anything while printing.
export async function appendReceipts(container, trip, store, onProgress) {
  const list = sortedExpenses(trip).filter(e => e.file);
  let i = 0;
  for (const e of list) {
    onProgress?.(++i, list.length);
    const cap = `#${String(e.seq).padStart(2, "0")} · ${fmtDate(e.date)} · <bdi>${esc(e.merchant || e.description)}</bdi> · ${fmtMoney(e.amount)} ${esc(e.currency)} · ${catById(e.category).en} · ${payById(e.payment).en}`;
    const pages = [];           // { src } | { error } | { more }
    let blob = null;
    try { blob = await store.getFile(trip, e.file.ref); }
    catch (err) { pages.push({ error: `Download failed: ${err.message}` }); }
    if (blob) {
      try {
        const head = new Uint8Array(await blob.slice(0, 5).arrayBuffer());
        const isPdf = head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46;   // "%PDF"
        if (isPdf) {
          const pdf = await pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
          const n = Math.min(pdf.numPages, 4);
          for (let p = 1; p <= n; p++) pages.push({ src: (await renderPdfPage(pdf, p, 1.5)).toDataURL("image/jpeg", 0.8) });
          if (pdf.numPages > n) pages.push({ more: pdf.numPages - n });
        } else {
          const img = await loadImage(blob);
          const c = document.createElement("canvas");
          const k = Math.min(1, 1500 / Math.max(img.width, img.height));
          c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
          c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
          pages.push({ src: c.toDataURL("image/jpeg", 0.8) });
        }
      } catch (err) {
        const head = await blob.slice(0, 40).text().catch(() => "");
        pages.push({ error: `File could not be read (type "${blob.type}", ${blob.size} bytes, starts with "${head.replace(/[^\x20-\x7e]/g, ".").slice(0, 30)}")` });
      }
    }
    for (const [k, pg] of pages.entries()) {
      const sec = document.createElement("section");
      sec.className = "rep-receipt";
      sec.innerHTML = `<div class="cap" dir="ltr">${cap}${pages.length > 1 && pg.src ? ` · page ${k + 1}` : ""}</div>` +
        (pg.error ? `<p class="warn">${esc(pg.error)}<br>${esc(e.file.name)}</p>`
          : pg.more ? `<p class="muted">+${pg.more} more pages in ${esc(e.file.name)}</p>`
          : `<img src="${pg.src}" alt="">`);
      container.appendChild(sec);
    }
  }
  await Promise.all([...container.querySelectorAll(".rep-receipt img")].map(im => im.decode().catch(() => {})));
}

export async function buildXlsx(trip) {
  const t = totals(trip), p = period(trip), rows = sortedExpenses(trip);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Travel Expense Report", { views: [{ showGridLines: false }], pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 } });
  ws.columns = [10, 30, 6, 10, 10, 14, 11, 12, 12, 24, 11, 10, 12, 12, 10].map(w => ({ width: w }));
  const bold = { bold: true };
  ws.getCell("A1").value = "Travel Expense Report"; ws.getCell("A1").font = { bold: true, size: 16 };

  // rates block K3:L.. (value, code), NIS last
  const rates = [...Object.entries(trip.rates || {}).filter(([c, r]) => c !== "NIS" && r > 0), ["NIS", 1]];
  ws.getCell("K2").value = "Rates in NIS"; ws.getCell("K2").font = bold;
  rates.forEach(([c, r], i) => { ws.getCell(3 + i, 11).value = r; ws.getCell(3 + i, 12).value = c; });
  const rateEnd = 3 + rates.length - 1;
  const RR = `$L$3:$L$${rateEnd}`, RV = `$K$3:$K$${rateEnd}`;

  const H = Math.max(9, rateEnd + 2);      // header row of the table
  const first = H + 1, last = H + Math.max(rows.length, 1), tot = last + 1;

  const kv = [["A3", "Name", "C3", trip.employee], ["A4", "Department", "C4", trip.department], ["F4", "Project Name / Purpose", "G4", trip.purpose || trip.name],
    ["A5", "Period", "C5", `From ${fmtDate(p.from)} to ${fmtDate(p.to)}`], ["A6", "Per Diem Received", "C6", trip.perDiem?.amount || 0],
    ["F6", "Date Submitted", "G6", trip.submittedAt ? fmtDate(trip.submittedAt.slice(0, 10)) : ""], ["F7", "Authorized by", "G7", trip.authorizedBy || ""],
    ["F5", "Destination", "G5", trip.destination || ""]];
  for (const [a, l, b, v] of kv) { ws.getCell(a).value = l; ws.getCell(a).font = bold; ws.getCell(b).value = v; }
  ws.getCell("B6").value = trip.perDiem?.currency || "USD";
  ws.getCell("A7").value = "Total Reimbursement Due in NIS"; ws.getCell("A7").font = bold;
  ws.getCell("C7").value = { formula: `N${tot}-C6*SUMIF(${RR},B6,${RV})`, result: t.dueNIS };
  ws.getCell("C7").numFmt = "#,##0.00"; ws.getCell("C7").font = bold;

  const head = ["Date", "Description of Expense", "", ...CATEGORIES.map(c => c.en), "Payment Method", "Currency Exchange Rate", "Expense Currency", "Total in Currency", "Total NIS(₪)", "Receipt #"];
  ws.getRow(H).values = head;
  ws.mergeCells(H, 2, H, 3);
  ws.getRow(H).eachCell(c => { c.font = bold; c.alignment = { wrapText: true, vertical: "middle" }; c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDDE7F0" } }; c.border = { bottom: { style: "thin" } }; });
  ws.getRow(H).height = 45;

  rows.forEach((e, i) => {
    const r = first + i, row = ws.getRow(r);
    const rate = rateOf(trip, e.currency);
    row.getCell(1).value = e.date ? new Date(e.date + "T00:00:00Z") : null; row.getCell(1).numFmt = "dd/mm/yy";
    row.getCell(2).value = e.description || e.merchant; ws.mergeCells(r, 2, r, 3);
    const ci = CATEGORIES.findIndex(c => c.id === e.category);
    row.getCell(4 + ci).value = e.amount;
    row.getCell(10).value = payById(e.payment).en;
    row.getCell(11).value = { formula: `SUMIF(${RR},L${r},${RV})`, result: rate ?? 0 };
    row.getCell(12).value = e.currency;
    row.getCell(13).value = { formula: `SUM(D${r}:I${r})`, result: e.amount ?? 0 };
    row.getCell(14).value = { formula: `IF(J${r}="Company Credit Card","",M${r}*K${r})`, result: e.payment === "company" ? "" : reimbursableNIS(trip, e) };
    row.getCell(15).value = e.file ? e.seq : null;
    for (const c of [4, 5, 6, 7, 8, 9, 13, 14]) row.getCell(c).numFmt = "#,##0.00";
  });
  ws.getCell(tot, 9).value = "Total Reimbursement:"; ws.getCell(tot, 9).font = bold;
  ws.getCell(tot, 14).value = { formula: `SUM(N${first}:N${last})`, result: t.reimbursableNIS };
  ws.getCell(tot, 14).numFmt = "#,##0.00"; ws.getCell(tot, 14).font = bold;

  const buf = await wb.xlsx.writeBuffer();
  return new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}
