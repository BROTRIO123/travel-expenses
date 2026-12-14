// Data model and calculations. Mirrors the columns and formulas of the existing Excel report.

export const CATEGORIES = [
  { id: "airfare",    he: "טיסות",                          en: "Airfare" },
  { id: "hotel",      he: "מלון",                           en: "Hotel" },
  { id: "ground",     he: "תחבורה (דלק, רכב שכור, מונית, רכבת)", en: "Ground Transportation (Gas, Rental Car, Taxi)" },
  { id: "meals",      he: "ארוחות וטיפים",                   en: "Meals & Tips" },
  { id: "conference", he: "כנסים וסמינרים",                  en: "Conferences and Seminars" },
  { id: "misc",       he: "שונות",                          en: "Miscellaneous" }
];

export const PAYMENTS = [
  { id: "company",  he: "כרטיס אשראי של החברה",       en: "Company Credit Card" },
  { id: "personal", he: "מזומן / כרטיס אשראי פרטי",    en: "Cash / Personal Credit card" }
];

export const COMMON_CURRENCIES = ["EUR", "USD", "NIS", "GBP", "CHF", "NOK", "SEK", "DKK", "PLN", "CZK", "SGD", "JPY", "CNY", "HKD", "AED", "TRY", "CAD", "AUD", "INR", "KRW"];

export const catById = id => CATEGORIES.find(c => c.id === id) || CATEGORIES[5];
export const payById = id => PAYMENTS.find(p => p.id === id) || PAYMENTS[0];

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function newTrip(cfg, employee) {
  return {
    id: uid(),
    version: 1,
    name: "",
    purpose: "",
    destination: "",
    employee: employee || "",
    department: cfg.department || "",
    startDate: "",
    endDate: "",
    rates: { NIS: 1 },        // filled automatically for every currency on the receipts
    rateInfo: {},             // per currency: { date, source: "ecb" | "manual" }
    ratesNote: "",
    perDiem: { amount: 0, currency: "USD" },
    status: "open",          // open | submitted
    submittedAt: null,
    authorizedBy: "",
    nextSeq: 1,
    expenses: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

export function newExpense(trip) {
  return {
    id: uid(),
    seq: null,               // receipt number, assigned on first save, never reused
    date: "",
    description: "",
    merchant: "",
    category: "misc",
    amount: null,
    currency: guessTripCurrency(trip),
    payment: "company",
    invoiceNo: "",           // invoice / receipt number printed on the document
    bizId: "",               // company number of the business (ח.פ / ע.מ / VAT)
    file: null,              // { name, mime, ref }  ref = storage-specific id
    needsReview: false,
    ocr: null,               // { source, confidence } info only
    createdAt: new Date().toISOString()
  };
}

export function guessTripCurrency(trip) {
  // Most used non-NIS currency in the trip, else first non-NIS rate, else EUR
  const counts = {};
  for (const e of trip.expenses) if (e.currency && e.currency !== "NIS") counts[e.currency] = (counts[e.currency] || 0) + 1;
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  if (top) return top[0];
  const r = Object.keys(trip.rates || {}).find(c => c !== "NIS");
  return r || "EUR";
}

export function rateOf(trip, currency) {
  if (currency === "NIS" || currency === "ILS") return 1;
  const r = trip.rates?.[currency];
  return typeof r === "number" && r > 0 ? r : null;
}

// Same rule as the Excel: column N is blank for company card, amount*rate otherwise.
export function reimbursableNIS(trip, e) {
  if (e.payment === "company") return 0;
  const r = rateOf(trip, e.currency);
  return r == null || e.amount == null ? 0 : round2(e.amount * r);
}

export function totals(trip) {
  const byCat = Object.fromEntries(CATEGORIES.map(c => [c.id, 0]));   // in NIS, all payment methods
  let reimb = 0, companyNIS = 0, missingRates = new Set(), needsReview = 0;
  for (const e of trip.expenses) {
    const r = rateOf(trip, e.currency);
    if (r == null) missingRates.add(e.currency);
    if (e.needsReview) needsReview++;
    const nis = r == null || e.amount == null ? 0 : e.amount * r;
    byCat[e.category] = (byCat[e.category] || 0) + nis;
    if (e.payment === "company") companyNIS += nis; else reimb += nis;
  }
  const pdRate = rateOf(trip, trip.perDiem?.currency || "NIS") || 0;
  const perDiemNIS = (trip.perDiem?.amount || 0) * pdRate;
  return {
    byCat: Object.fromEntries(Object.entries(byCat).map(([k, v]) => [k, round2(v)])),
    reimbursableNIS: round2(reimb),
    companyNIS: round2(companyNIS),
    perDiemNIS: round2(perDiemNIS),
    dueNIS: round2(reimb - perDiemNIS),
    missingRates: [...missingRates],
    needsReview
  };
}

/* ---------------- trip period ----------------
   The dates the user typed win. Otherwise the period is estimated from the receipts:
   - flight tickets: the flight dates printed on them (not the purchase date, tickets are often bought weeks ahead);
   - otherwise the expenses made during a trip (hotel, meals, transport), ignoring stray dates far from the rest. */
const ON_TRIP = new Set(["hotel", "meals", "ground"]);
const addDays = (iso, n) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dayDiff = (a, b) => Math.round((new Date(b + "T00:00:00Z") - new Date(a + "T00:00:00Z")) / 864e5);

export function datesInText(text) {
  const out = new Set(); let m;
  const mk = (y, mo, d) => { y = +y; if (y < 100) y += 2000; mo = +mo; d = +d;
    if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return; out.add(`${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`); };
  const re1 = /\b(\d{4})-(\d{2})-(\d{2})\b/g; while ((m = re1.exec(text))) mk(m[1], m[2], m[3]);
  const re2 = /\b(\d{1,2})[./](\d{1,2})[./](\d{4}|\d{2})\b/g; while ((m = re2.exec(text))) mk(m[3], m[2], m[1]);
  return [...out].sort();
}
// Flight dates on an airfare receipt: dates after the purchase date, up to a year ahead
export function flightDates(e) {
  if (e.category !== "airfare" || !e.ocr?.text) return [];
  return datesInText(e.ocr.text).filter(d => !e.date || (d > e.date && d <= addDays(e.date, 365)));
}
// Largest group of dates with no gap over a week (latest group on a tie)
function mainCluster(ds) {
  if (!ds.length) return [];
  const groups = [[ds[0]]];
  for (const d of ds.slice(1)) { const g = groups[groups.length - 1]; if (dayDiff(g[g.length - 1], d) > 7) groups.push([d]); else g.push(d); }
  return groups.reduce((a, g) => g.length >= a.length ? g : a, []);
}
export function suggestedPeriod(trip, excludeId) {
  const ex = trip.expenses.filter(e => e.id !== excludeId);
  const flights = [...new Set(ex.flatMap(flightDates))].sort();
  const onTrip = ex.filter(e => e.date && ON_TRIP.has(e.category)).map(e => e.date).sort();
  if (flights.length) {
    let from = flights[0], to = flights[flights.length - 1];
    for (const d of onTrip) { if (d < from && d >= addDays(from, -3)) from = d; if (d > to && d <= addDays(to, 3)) to = d; }
    return { from, to, source: "flights" };
  }
  const c = mainCluster(onTrip.length ? onTrip : ex.map(e => e.date).filter(Boolean).sort());
  return c.length ? { from: c[0], to: c[c.length - 1], source: "receipts" } : { from: "", to: "", source: "" };
}
export function period(trip, excludeId) {
  if (trip.startDate && trip.endDate) return { from: trip.startDate, to: trip.endDate, estimated: false };
  const s = suggestedPeriod(trip, excludeId);
  let from = trip.startDate || s.from, to = trip.endDate || s.to;
  if (from && to && to < from) { if (trip.startDate) to = from; else from = to; }
  return { from, to, estimated: true, source: s.source };
}
// Soft checks for a receipt date (never blocking): another trip whose period holds the date, or a date far from this trip
export function dateHints(trips, trip, e, date) {
  const out = {};
  if (!date) return out;
  const own = period(trip, e.id);
  const inOwn = own.from && own.to && date >= addDays(own.from, -3) && date <= addDays(own.to, 3);
  if (!inOwn) out.otherTrip = trips.find(t => t.id !== trip.id && t.status !== "submitted" && (() => { const p = period(t); return p.from && p.to && date >= p.from && date <= p.to; })()) || null;
  if (own.from && own.to && ON_TRIP.has(e.category) && (date < addDays(own.from, -14) || date > addDays(own.to, 14))) out.far = own;
  return out;
}

export function currenciesWithoutRate(trip) {
  const need = new Set(trip.expenses.map(e => e.currency));
  if (trip.perDiem?.amount) need.add(trip.perDiem.currency);
  return [...need].filter(c => c && c !== "NIS" && !(trip.rates?.[c] > 0));
}

export function sortedExpenses(trip) {
  return [...trip.expenses].sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999") || (a.seq || 0) - (b.seq || 0));
}

export const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;

export function fmtMoney(n, digits = 2) {
  if (n == null || n === "" || isNaN(n)) return "";
  return Number(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

// dd/mm/yyyy, the format of every date field in the app whatever the device or browser language
export function fmtDateLong(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}
// "2/9/26", "02.09.2026", "020926", "02092026" -> "2026-09-02"; "" for empty; null if not a real date
export function parseDateInput(str) {
  const s = String(str || "").trim();
  if (!s) return "";
  let d, m, y, x;
  if ((x = s.match(/^(\d{1,2})[\/.\-\s](\d{1,2})[\/.\-\s](\d{2}|\d{4})$/))) [, d, m, y] = x;
  else if ((x = s.match(/^(\d{2})(\d{2})(\d{2}|\d{4})$/))) [, d, m, y] = x;
  else return null;
  d = +d; m = +m; y = +y; if (y < 100) y += 2000;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (y < 2000 || y > 2100 || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function fmtDate(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y.slice(2)}`;
}

// File name for a receipt: "03_2026-09-02_Kaufland_10.93 EUR.pdf"
export function receiptFileName(e, ext) {
  const clean = s => (s || "").replace(/[\\/:*?"<>|#%&{}~]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
  const who = clean(e.merchant) || clean(e.description) || catById(e.category).en.split(" ")[0];
  const amt = e.amount != null ? `${fmtMoney(e.amount).replace(/,/g, "")} ${e.currency}` : "";
  const num = String(e.seq).padStart(2, "0");
  return [num, e.date || "no-date", who, amt].filter(Boolean).join("_") + "." + ext;
}

export function tripFolderName(trip) {
  const clean = s => (s || "").replace(/[\\/:*?"<>|#%&{}~]+/g, " ").replace(/\s+/g, " ").trim();
  const base = clean(trip.name) || "Trip";
  return `${base} (${trip.id.slice(-5)})`;
}

/* ---------------- duplicates ----------------
   Two scans of the same paper never give identical files, so the check is on the data:
   - "file": the very same file was added twice (same SHA-256 fingerprint)
   - "data": same amount, same currency and same date
   Searched in this trip and in all other trips. A pair the user marked "not a duplicate" is skipped. */
export function findDuplicates(trips, trip, e) {
  const out = [];
  if (!e) return out;
  const ignored = new Set(e.notDuplicateOf || []);
  for (const t of trips) {
    for (const o of t.expenses || []) {
      if (o.id === e.id || ignored.has(o.id) || (o.notDuplicateOf || []).includes(e.id)) continue;
      const sameFile = e.file?.sha && o.file?.sha && e.file.sha === o.file.sha;
      // invoice number: the same number from the same business (or where the business number is unknown)
      const inv = x => String(x.invoiceNo || "").replace(/[\s-]/g, "").toUpperCase();
      const sameBiz = !e.bizId || !o.bizId || e.bizId === o.bizId;
      const bothInv = inv(e) && inv(o);
      const sameInvoice = bothInv && inv(e) === inv(o) && sameBiz;
      // same amount, currency and date, unless both receipts carry different invoice numbers
      const sameData = e.amount != null && o.amount != null && Math.abs(e.amount - o.amount) < 0.005 &&
        e.currency === o.currency && e.date && o.date && e.date === o.date && !(bothInv && sameBiz && inv(e) !== inv(o));
      if (sameFile || sameInvoice || sameData)
        out.push({ trip: t, exp: o, reason: sameFile ? "file" : sameInvoice ? "invoice" : "data", otherTrip: t.id !== trip.id });
    }
  }
  return out;
}

export async function fileFingerprint(blob) {
  try {
    const h = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, "0")).join("");
  } catch { return null; }    // crypto.subtle needs https; without it the data check still works
}

/* ---------------- sync between devices ----------------
   The same trip can be edited from the phone and the computer. Before writing trip.json the app reads the
   current copy and merges: expenses are matched by id and the most recently changed copy wins; deleted
   expenses are remembered in trip.deleted so they do not come back; trip details follow the newer edit. */
const META = ["name", "purpose", "destination", "employee", "department", "startDate", "endDate", "rates", "rateInfo", "ratesNote",
  "perDiem", "status", "submittedAt", "authorizedBy"];
const bare = e => { const { updatedAt, ...r } = e; return JSON.stringify(r); };
const metaOf = t => JSON.stringify(META.map(k => t[k]));

// Snapshot of a trip as it was last read or written, used to see what this device changed.
export function snapshot(trip) {
  return { meta: metaOf(trip), exp: new Map(trip.expenses.map(e => [e.id, bare(e)])) };
}

// Mark what changed since the snapshot: changed expenses get updatedAt, removed ones go to trip.deleted.
export function stampChanges(trip, base, now = new Date().toISOString()) {
  for (const e of trip.expenses) if (!base || base.exp.get(e.id) !== bare(e)) e.updatedAt = now;
  if (base) {
    const ids = new Set(trip.expenses.map(e => e.id));
    for (const id of base.exp.keys()) if (!ids.has(id)) (trip.deleted ||= []).includes(id) || trip.deleted.push(id);
    if (base.meta !== metaOf(trip)) trip.metaUpdatedAt = now;
  } else trip.metaUpdatedAt ||= now;
}

// Merge this device's copy (local) with the stored copy (remote). Returns the merged trip and the
// expenses whose receipt number had to change because the other device used the same number.
export function mergeTrips(local, remote) {
  const deleted = [...new Set([...(local.deleted || []), ...(remote.deleted || [])])];
  const gone = new Set(deleted);
  const byId = new Map();
  for (const e of remote.expenses || []) if (!gone.has(e.id)) byId.set(e.id, e);
  const localOnly = [];
  for (const e of local.expenses || []) {
    if (gone.has(e.id)) continue;
    const r = byId.get(e.id);
    if (!r) { byId.set(e.id, e); localOnly.push(e); }
    else if ((e.updatedAt || "") >= (r.updatedAt || "")) byId.set(e.id, e);
  }
  const metaSrc = (local.metaUpdatedAt || "") >= (remote.metaUpdatedAt || "") ? local : remote;
  const other = metaSrc === local ? remote : local;
  const merged = { ...other, ...local, ...Object.fromEntries(META.map(k => [k, metaSrc[k]])) };
  merged.rates = { ...(other.rates || {}), ...(metaSrc.rates || {}) };
  merged.metaUpdatedAt = metaSrc.metaUpdatedAt;
  merged.deleted = deleted;
  merged.expenses = [...byId.values()];
  // receipt numbers must stay unique: an expense added here that took a number the other device also used gets a new one
  const used = new Map();
  for (const e of merged.expenses) if (e.seq != null && !localOnly.includes(e)) used.set(e.seq, e.id);
  let next = Math.max(local.nextSeq || 1, remote.nextSeq || 1, ...merged.expenses.map(e => (e.seq || 0) + 1));
  const renumbered = [];
  for (const e of localOnly) {
    if (e.seq == null) continue;
    if (used.has(e.seq) && used.get(e.seq) !== e.id) { e.seq = next++; renumbered.push(e); }
    used.set(e.seq, e.id);
  }
  merged.nextSeq = next;
  return { merged, renumbered };
}
