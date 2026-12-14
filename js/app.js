import { CATEGORIES, PAYMENTS, COMMON_CURRENCIES, fmtDateLong, parseDateInput, newTrip, newExpense, findDuplicates, fileFingerprint, snapshot, stampChanges, totals, period, sortedExpenses, rateOf, reimbursableNIS,
  fmtMoney, fmtDate, receiptFileName, currenciesWithoutRate, dateHints, catById, payById, guessTripCurrency } from "./model.js";
import { LocalStore, GraphStore } from "./store.js";
import { readReceipt, compressImage, setAzure, pdfjs, renderPdfPage } from "./ocr.js";
import { scanDocument } from "./scanner.js";
import { reportHtml, appendReceipts, buildXlsx } from "./report.js";
import { fetchRate } from "./rates.js";

const cfg = window.APP_CONFIG;
const APP_VERSION = "2026-12-14.6";
const scannerOn = () => localStorage.getItem("te.scan") !== "off";
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const view = $("#view");

const state = { store: null, user: null, trips: new Map(), base: new WeakMap(), loaded: false };
let queue = Promise.resolve();                 // serialises writes
const enqueue = fn => (queue = queue.then(fn, fn));

/* ---------------- UI helpers ---------------- */
function toast(msg, kind = "") {
  const t = document.createElement("div");
  t.className = "toast " + kind; t.textContent = msg;
  $("#toasts").appendChild(t);
  setTimeout(() => t.remove(), kind === "err" ? 7000 : 3500);
}
function busy(msg) {
  const b = $("#busy");
  if (msg === false) { b.hidden = true; return; }
  b.hidden = false; $("#busy-msg").textContent = msg;
}
const go = h => { location.hash = h; };
const fail = e => { console.error(e); busy(false); toast(e.message || String(e), "err"); };

async function loadTrips(force) {
  if (state.loaded && !force) return;
  const list = await state.store.listTrips();
  state.trips = new Map(list.map(t => [t.id, t]));
  for (const t of list) state.base.set(t, snapshot(t));   // keyed by object: a screen still holding an older copy keeps its own snapshot
  state.loaded = true;
}
const allTrips = () => [...state.trips.values()];
async function getTrip(id) {
  await loadTrips();
  const t = state.trips.get(id);
  if (!t) throw new Error("הנסיעה לא נמצאה");
  return t;
}
async function saveTrip(trip) {
  stampChanges(trip, state.base.get(trip));      // what this device changed since it last read the trip
  await state.store.saveTrip(trip);                  // OneDrive: merged with changes made on other devices
  state.trips.set(trip.id, trip);
  state.base.set(trip, snapshot(trip));
}

/* ---------------- date fields ----------------
   Always dd/mm/yyyy, whatever the language of the phone, computer or browser. The native date input is only
   used, invisibly, as the calendar picker behind the 📅 button. The ISO value goes in a hidden input (the form field). */
function dateField(name, label, iso, { required = false } = {}) {
  return `<div class="datef-l"><label for="dt-${name}">${label}</label><div class="datef">
    <input type="text" id="dt-${name}" class="datef-t" inputmode="numeric" autocomplete="off" placeholder="dd/mm/yyyy" maxlength="10" dir="ltr" value="${fmtDateLong(iso)}" ${required ? "required" : ""}>
    <span class="datef-b" title="בחר בלוח השנה">📅<input type="date" class="datef-n" tabindex="-1" aria-label="${label}: לוח שנה" value="${iso || ""}"></span>
    <input type="hidden" name="${name}" value="${iso || ""}"></div>
    <small class="datef-err" hidden></small></div>`;
}
// onChange(name) runs after every valid change. Returns { set(name, iso), error(name, msg) }.
function wireDates(root, onChange = () => {}) {
  const f = {};
  for (const box of root.querySelectorAll(".datef-l")) {
    const t = box.querySelector(".datef-t"), n = box.querySelector(".datef-n"), h = box.querySelector("input[type=hidden]"), err = box.querySelector(".datef-err");
    const name = h.name;
    const showErr = msg => { t.setCustomValidity(msg || ""); err.textContent = msg || ""; err.hidden = !msg; box.classList.toggle("bad", !!msg); };
    const apply = (iso, fromText) => {
      if (iso === null) { h.value = ""; showErr(fromText && t.value.replace(/\D/g, "").length >= 6 ? "תאריך לא תקין. הקלד בפורמט dd/mm/yyyy" : ""); return; }
      h.value = iso; n.value = iso; showErr("");
      if (!fromText) t.value = fmtDateLong(iso);
      onChange(name);
      t.dispatchEvent(new Event("datechange", { bubbles: true }));
    };
    t.addEventListener("input", ev => {
      // typing digits only: add the slashes automatically (02092026 -> 02/09/2026)
      if (ev.inputType !== "deleteContentBackward" && /^\d+$/.test(t.value.replace(/\//g, "")) && !/\/\d?\//.test(t.value)) {
        const d = t.value.replace(/\D/g, "").slice(0, 8);
        t.value = d.slice(0, 2) + (d.length > 2 ? "/" + d.slice(2, 4) : "") + (d.length > 4 ? "/" + d.slice(4) : "");
      }
      const v = t.value.replace(/\D/g, "");
      apply(v.length === 6 && !/[\/.-]/.test(t.value) ? parseDateInput(v) : (v.length >= 6 ? parseDateInput(t.value) : null), true);
    });
    t.addEventListener("blur", () => {
      const iso = parseDateInput(t.value);
      if (iso) { t.value = fmtDateLong(iso); apply(iso); }
      else if (t.value.trim()) showErr("תאריך לא תקין. הקלד בפורמט dd/mm/yyyy");
      else { h.value = ""; showErr(""); onChange(name); }
    });
    n.addEventListener("click", () => { try { n.showPicker(); } catch {} });
    n.addEventListener("change", () => { if (n.value) apply(n.value); });
    f[name] = { set: iso => apply(iso || null), error: showErr, input: t, native: n, hidden: h };
  }
  return f;
}

/* ---------------- router ---------------- */
async function route() {
  const h = location.hash.replace(/^#/, "") || "/";
  const m = h.split("/").filter(Boolean);
  window.scrollTo(0, 0);
  document.body.ondragover = document.body.ondragenter = e => e.preventDefault(); document.body.ondragleave = null;
  document.body.ondrop = e => e.preventDefault();
  try {
    if (!state.store) return;
    if (state.needsLogin) return renderLogin();
    if (m[0] === "trip" && m[1] === "new") return await renderTripForm(null);
    if (m[0] === "trip" && m[2] === "edit") return await renderTripForm(m[1]);
    if (m[0] === "trip" && m[2] === "expense") return await renderExpense(m[1], m[3]);
    if (m[0] === "trip" && m[2] === "report") return await renderReport(m[1]);
    if (m[0] === "trip") return await renderTrip(m[1]);
    if (m[0] === "settings") return renderSettings();
    return await renderHome();
  } catch (e) { fail(e); view.innerHTML = `<div class="card"><p>${esc(e.message)}</p><a class="btn" href="#/">חזרה</a></div>`; }
}

/* ---------------- screens ---------------- */
function renderLogin() {
  view.innerHTML = `<div class="card center">
    <h2>כניסה</h2>
    <p>התחבר עם חשבון Microsoft 365 של החברה. הקבלות והדו"חות נשמרים ב-${cfg.storage === "sharepoint" ? "ספריית SharePoint של החברה" : "OneDrive שלך"}.</p>
    <button class="btn primary big" id="login">כניסה עם Microsoft</button></div>`;
  $("#login").onclick = () => state.store.login().catch(fail);
}

async function renderHome() {
  busy("טוען נסיעות…");
  await loadTrips(true);
  busy(false);
  const trips = [...state.trips.values()].sort((a, b) => (b.startDate || b.createdAt).localeCompare(a.startDate || a.createdAt));
  view.innerHTML = `
    <div class="bar"><h2>הנסיעות שלי</h2><a class="btn primary" href="#/trip/new">+ נסיעה חדשה</a></div>
    ${trips.length ? "" : `<div class="card empty"><p>עדיין אין נסיעות.</p><p>פתח נסיעה, ואז סרוק כל קבלה ברגע שקיבלת אותה.</p></div>`}
    <div class="trip-list">${trips.map(t => {
      const tt = totals(t), p = period(t);
      return `<a class="card trip" href="#/trip/${t.id}">
        <div class="row"><b dir="auto">${esc(t.name || "ללא שם")}</b>${t.status === "submitted" ? `<span class="tag ok">הוגש</span>` : `<span class="tag">פתוח</span>`}</div>
        <div class="muted">${esc(t.destination)} ${p.from ? `· ${fmtDate(p.from)} עד ${fmtDate(p.to)}` : ""}</div>
        <div class="row small"><span>${t.expenses.length} הוצאות${tt.needsReview ? ` · <b class="warn">${tt.needsReview} לבדיקה</b>` : ""}</span><span>להחזר: <b>₪ ${fmtMoney(tt.dueNIS)}</b></span></div>
      </a>`;
    }).join("")}</div>`;
}

async function renderTripForm(id) {
  const isNew = !id;
  const trip = isNew ? newTrip(cfg, state.user?.name) : structuredClone(await getTrip(id));
  view.innerHTML = `
    <div class="bar"><a class="back" href="${isNew ? "#/" : `#/trip/${id}`}">→ חזרה</a><h2>${isNew ? "נסיעה חדשה" : "פרטי נסיעה"}</h2></div>
    <form class="card form" id="tf">
      <label>שם הנסיעה<input name="name" required value="${esc(trip.name)}" placeholder="לדוגמה: SMM Hamburg 09/26" dir="auto"></label>
      <label>פרויקט / מטרה<input name="purpose" value="${esc(trip.purpose)}" dir="auto"></label>
      <label>יעד<input name="destination" value="${esc(trip.destination)}" dir="auto"></label>
      <div class="grid2">
        ${dateField("startDate", "מתאריך (לא חובה)", trip.startDate)}
        ${dateField("endDate", "עד תאריך (לא חובה)", trip.endDate)}
      </div>
      <p class="muted small hint">אפשר להשאיר ריק: התקופה תחושב לבד מתאריכי הטיסות או מהקבלות שבזמן הנסיעה.</p>
      <div class="grid2">
        <label>שם העובד<input name="employee" value="${esc(trip.employee)}" dir="auto"></label>
        <label>מחלקה<input name="department" value="${esc(trip.department)}" dir="auto"></label>
      </div>
      <div class="grid2">
        <label>אש"ל שהתקבל<input type="number" step="0.01" min="0" inputmode="decimal" name="pdAmount" value="${trip.perDiem.amount || 0}"></label>
        <label>מטבע אש"ל<select name="pdCurrency">${["USD", "EUR", "NIS", ...Object.keys(trip.rates), ...COMMON_CURRENCIES].filter((v, i, a) => a.indexOf(v) === i).map(c => `<option ${c === trip.perDiem.currency ? "selected" : ""}>${c}</option>`).join("")}</select></label>
      </div>
      <div class="actions">
        <button class="btn primary big" type="submit">${isNew ? "צור נסיעה" : "שמור"}</button>
        ${isNew ? "" : `<button type="button" class="btn danger" id="del">מחק נסיעה</button>`}
      </div>
    </form>`;
  const form = $("#tf");
  // the end date is checked the moment either date is chosen, not only when saving
  let dates;
  const checkRange = () => {
    const a = form.startDate.value, b = form.endDate.value;
    dates.endDate.native.min = a || "";
    if (dates.endDate.input.validationMessage && !/סיום/.test(dates.endDate.input.validationMessage)) return;   // a format error is shown
    dates.endDate.error(a && b && b < a ? "תאריך הסיום לא יכול להיות לפני תאריך ההתחלה" : "");
  };
  dates = wireDates(form, checkRange); checkRange();
  if (!isNew) $("#del").onclick = async () => {
    if (!confirm("למחוק את הנסיעה וכל הקבלות שלה? פעולה זו אינה הפיכה.")) return;
    busy("מוחק…");
    try { await state.store.deleteTrip(trip); state.trips.delete(trip.id); busy(false); go("#/"); } catch (e) { fail(e); }
  };
  form.onsubmit = async e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    if (f.startDate && f.endDate && f.endDate < f.startDate) return toast("תאריך הסיום לא יכול להיות לפני תאריך ההתחלה", "err");
    Object.assign(trip, { name: f.name.trim(), purpose: f.purpose.trim(), destination: f.destination.trim(), startDate: f.startDate, endDate: f.endDate,
      employee: f.employee.trim(), department: f.department.trim(),
      perDiem: { amount: parseFloat(f.pdAmount) || 0, currency: f.pdCurrency } });
    busy("שומר…");
    try { await enqueue(() => saveTrip(trip)); busy(false); go(`#/trip/${trip.id}`); } catch (e) { fail(e); }
  };
}

async function renderTrip(id) {
  const trip = await getTrip(id);
  const t = totals(trip), p = period(trip), locked = trip.status === "submitted";
  const rows = sortedExpenses(trip);
  view.innerHTML = `
    <div class="bar"><a class="back" href="#/">→ נסיעות</a><h2 dir="auto">${esc(trip.name)}</h2><a class="btn ghost small" href="#/trip/${id}/edit">עריכה</a></div>
    <div class="card summary">
      <div class="muted">${esc(trip.destination)} ${p.from ? `· ${fmtDate(p.from)} עד ${fmtDate(p.to)}` : ""} ${locked ? `· <span class="tag ok">הוגש ${fmtDate(trip.submittedAt.slice(0, 10))}</span>` : ""}</div>
      ${p.estimated && p.from && !locked ? `<div class="estimate small">תקופה משוערת ${p.source === "flights" ? "לפי תאריכי הטיסות" : "לפי הקבלות"}.
        <button type="button" class="linkbtn" id="okdates">אשר</button> · <a href="#/trip/${id}/edit">שנה</a></div>` : ""}
      <div class="kpis">
        <div><span>להחזר לעובד</span><b>₪ ${fmtMoney(t.dueNIS)}</b></div>
        <div><span>בכרטיס החברה</span><b>₪ ${fmtMoney(t.companyNIS)}</b></div>
        <div><span>הוצאות</span><b>${trip.expenses.length}</b></div>
      </div>
      ${ratesCard(trip, locked)}
      ${t.needsReview ? `<p class="warn">${t.needsReview} הוצאות ממתינות לבדיקה שלך (מסומנות בכתום).</p>` : ""}
    </div>
    ${locked ? `<div class="card"><p>הדו"ח הוגש. כדי להוסיף או לשנות הוצאות צריך לפתוח אותו מחדש.</p><button class="btn" id="reopen">פתח מחדש</button></div>` : `
    <div class="add-actions">
      <label class="btn primary big">📷 צלם קבלה<input type="file" accept="image/*" capture="environment" hidden id="cam"></label>
      <label class="btn big">📎 הוסף קבצים<input type="file" accept="image/*,application/pdf" multiple hidden id="files"></label>
      <a class="btn big ghost" href="#/trip/${id}/expense/new">✍ ללא קבלה</a>
    </div>
    <div class="dropzone" id="drop">או גרור לכאן קבצי PDF ותמונות</div>`}
    <div class="exp-list">${rows.map(e => `
      <a class="card exp ${e.needsReview ? "review" : ""}" href="#/trip/${id}/expense/${e.id}">
        <div class="row"><b dir="auto">${esc(e.description || e.merchant || "ללא תיאור")}</b><b class="amt">${fmtMoney(e.amount)} ${esc(e.currency)}</b></div>
        <div class="row small muted"><span>${fmtDate(e.date)} · ${catById(e.category).he}${e.merchant && e.description ? ` · <span dir="auto">${esc(e.merchant)}</span>` : ""}</span>
        <span>${e.payment === "personal" ? `להחזר ₪ ${fmtMoney(reimbursableNIS(trip, e))}` : "כרטיס חברה"}</span></div>
        <div class="row small muted"><span>${e.file ? `קבלה #${String(e.seq).padStart(2, "0")}` : "<span class='warn'>ללא קבלה</span>"}</span><span>${findDuplicates(allTrips(), trip, e).length ? `<span class="tag dup">כפילות?</span> ` : ""}${e.needsReview ? `<span class="tag warnbg">לבדיקה</span>` : ""}</span></div>
      </a>`).join("")}</div>
    <div class="actions sticky">
      <a class="btn" href="#/trip/${id}/report">📄 דו"ח והדפסה</a>
      ${locked ? "" : `<button class="btn primary" id="submit">הגש להנהלת חשבונות</button>`}
      ${state.store.folderUrl(trip) ? `<a class="btn ghost" target="_blank" rel="noopener" href="${esc(state.store.folderUrl(trip))}">פתח תיקייה</a>` : ""}
    </div>`;

  if (!locked) findOrphans(trip).then(orph => {
    if (!orph.length || location.hash !== `#/trip/${id}`) return;
    const box = document.createElement("div");
    box.className = "card dupwarn";
    box.innerHTML = `<b>נמצאו בתיקייה ${orph.length} קבצים שלא מופיעים בדו"ח</b>
      <p class="small">${orph.map(f => `<bdi>${esc(f.name)}</bdi>`).join("<br>")}</p>
      <button class="btn small primary" id="adopt">הוסף אותם לדו"ח</button>`;
    $(".summary").after(box);
    $("#adopt").onclick = () => adoptFiles(trip, orph).catch(fail);
  }).catch(err => console.warn("orphan check", err));

  wireRatesCard(trip);
  const okd = $("#okdates");
  if (okd) okd.onclick = async () => { trip.startDate = p.from; trip.endDate = p.to; await enqueue(() => saveTrip(trip)).catch(fail); route(); };
  if (!locked) autoRates(trip);

  if (locked) {
    $("#reopen").onclick = async () => { trip.status = "open"; await enqueue(() => saveTrip(trip)); route(); };
  } else {
    const onFiles = files => { if (files.length) addFiles(trip, [...files]).catch(fail); };
    $("#cam").onchange = e => onFiles(e.target.files);
    $("#files").onchange = e => onFiles(e.target.files);
    const dz = $("#drop");
    document.body.ondragover = document.body.ondragenter = e => { e.preventDefault(); dz.classList.add("on"); };
    document.body.ondragleave = e => { if (!e.relatedTarget) dz.classList.remove("on"); };
    document.body.ondrop = e => { e.preventDefault(); dz.classList.remove("on"); onFiles(e.dataTransfer.files); };
    $("#submit").onclick = () => submitTrip(trip).catch(fail);
  }
}

/* ---------------- exchange rates ----------------
   Fetched by themselves for every currency on the receipts (ECB reference rate at the start of the trip).
   They are an indication of costs in shekels; accounting settles with the employee by its own official rates. */
const rateFailed = new Set();
async function autoRates(trip) {
  const need = currenciesWithoutRate(trip).filter(c => !rateFailed.has(trip.id + c));
  if (!need.length) return;
  const p = period(trip);
  let changed = false;
  for (const c of need) {
    const d = p.from || trip.expenses.find(e => e.currency === c && e.date)?.date || "";
    try {
      const r = await fetchRate(c, d);
      trip.rates[c] = +r.rate.toFixed(4);
      trip.rateInfo = { ...(trip.rateInfo || {}), [c]: { date: r.date, source: r.source } };
      changed = true;
    } catch (e) { rateFailed.add(trip.id + c); console.warn("rate", c, e); }
  }
  if (!changed) return;
  await enqueue(() => saveTrip(trip)).catch(fail);
  if (new RegExp(`^#/trip/${trip.id}(/report)?$`).test(location.hash)) route();
}
function ratesCard(trip, locked) {
  const missing = currenciesWithoutRate(trip);
  const curs = [...new Set([...Object.keys(trip.rates || {}), ...missing])].filter(c => c !== "NIS");
  if (!curs.length) return "";
  const failed = missing.some(c => rateFailed.has(trip.id + c));
  const info = c => { const i = trip.rateInfo?.[c]; return !i ? "" : i.source === "manual" ? "הוקלד ידנית" : `ECB ${fmtDate(i.date)}`; };
  return `<details class="rates-card" ${failed ? "open" : ""}>
    <summary class="small">שערי המרה: ${curs.map(c => `${c} ${trip.rates?.[c] > 0 ? trip.rates[c] : failed ? "<span class='warn'>חסר, הקלד ידנית</span>" : "<span class='muted'>נמשך…</span>"}`).join(" · ")}</summary>
    <p class="muted small">לאינדיקציה של העלות בשקלים. נמשכים אוטומטית (שער הבנק המרכזי האירופי). הנהלת החשבונות מחשבת לפי השערים שלה.</p>
    ${curs.map(c => `<div class="rate-row"><span class="cur">${c}</span>
      <input type="number" step="0.0001" min="0" inputmode="decimal" value="${trip.rates?.[c] ?? ""}" data-rate="${c}" ${locked ? "disabled" : ""} aria-label="שער ${c}">
      <span class="muted small">${info(c)}</span></div>`).join("")}
  </details>`;
}
function wireRatesCard(trip) {
  for (const i of $$("[data-rate]")) i.onchange = async () => {
    const c = i.dataset.rate, v = parseFloat(i.value);
    const info = { ...(trip.rateInfo || {}) };
    if (v > 0) { trip.rates[c] = v; info[c] = { source: "manual" }; }
    else { trip.rates = Object.fromEntries(Object.entries(trip.rates).filter(([k]) => k !== c)); info[c] = undefined; rateFailed.delete(trip.id + c); }
    trip.rateInfo = JSON.parse(JSON.stringify(info));
    await enqueue(() => saveTrip(trip)).catch(fail);
    route();
  };
}

/* ---------------- adding receipts ---------------- */
async function ocrInto(e, ocrFile, label, compressed) {
  const r = await readReceipt(ocrFile, m => {
    if (m.status === "azure") busy(label + "מזהה את הקבלה ב-Azure…");
    else if (m.status === "recognizing text") busy(`${label}מזהה טקסט ${Math.round((m.progress || 0) * 100)}%`);
    else if (m.status) busy(label + ({ "loading language traineddata": "טוען מילון שפות (פעם ראשונה בלבד)…", "initializing api": "מאתחל זיהוי טקסט…" }[m.status] || m.status));
  }, { compressed, onAzureError: azureFallbackNotice });
  e.date = r.date || ""; e.amount = r.amount; e.merchant = r.merchant; e.category = r.category; e.description = r.description;
  if (r.currency) e.currency = r.currency;
  e.invoiceNo = r.invoiceNo || ""; e.bizId = r.bizId || "";
  e.ocr = { source: r.source, confidence: r.confidence, text: r.text.slice(0, 4000) };
  // Same business as a receipt the user already checked: reuse the name and category they confirmed
  const known = rememberedBusiness(e.bizId, e.id);
  if (known) {
    if (known.merchant) e.merchant = known.merchant;
    e.category = known.category; e.description = known.description || e.description;
    e.ocr.memory = true;
  }
}
function rememberedBusiness(bizId, skipId) {
  if (!bizId) return null;
  let best = null;
  for (const t of allTrips()) for (const o of t.expenses || [])
    if (o.id !== skipId && o.bizId === bizId && !o.needsReview && (!best || (o.updatedAt || "") > (best.updatedAt || ""))) best = o;
  return best;
}

// Receipt files that are in the trip folder but not in the report (for example after two devices
// overwrote each other's changes in an older version). They are added back as expenses to review.
const SKIP_FILE = n => n === "trip.json" || /\.xlsx$/i.test(n);
async function findOrphans(trip) {
  if (!state.store.listFiles) return [];
  const refs = new Set(trip.expenses.map(e => e.file?.ref).filter(Boolean));
  return (await state.store.listFiles(trip)).filter(f => !SKIP_FILE(f.name) && !refs.has(f.id));
}
async function adoptFiles(trip, files) {
  for (const [i, f] of files.entries()) {
    const label = files.length > 1 ? `קובץ ${i + 1} מתוך ${files.length}: ` : "";
    busy(label + "מוריד…");
    const blob = await state.store.getFile(trip, f.id);
    const isPdf = blob.type === "application/pdf" || /\.pdf$/i.test(f.name);
    const e = newExpense(trip);
    e.seq = trip.nextSeq++;
    e.needsReview = true;
    try { await ocrInto(e, new File([blob], f.name, { type: blob.type }), label, null); }
    catch (err) { console.warn(err); }
    if (!e.description) e.description = f.name.replace(/\.[^.]+$/, "");
    const ext = isPdf ? "pdf" : (f.name.split(".").pop() || "jpg").toLowerCase();
    const name = receiptFileName(e, ext);
    e.file = { name, mime: isPdf ? "application/pdf" : blob.type, ref: await state.store.renameFile(trip, f.id, name), original: f.name, sha: await fileFingerprint(blob) };
    trip.expenses.push(e);
    await enqueue(() => saveTrip(trip));
  }
  busy(false);
  toast(`${files.length} קבצים נוספו לדו"ח. עבור עליהם ואשר.`);
  route();
}
async function addFiles(trip, files) {
  const created = [];
  for (const [i, file] of files.entries()) {
    const label = files.length > 1 ? `קבלה ${i + 1} מתוך ${files.length}: ` : "";
    busy(label + "קורא את הקבלה…");
    const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
    // A single photo goes through the scanner (crop, straighten, document filter, PDF)
    let scan = null;
    if (!isPdf && files.length === 1 && scannerOn()) {
      busy(false);
      scan = await scanDocument(file).catch(err => { console.warn(err); toast("הסורק נכשל, הקבלה תישמר כתמונה", "err"); return undefined; });
      if (scan === null) return;                       // cancelled
      busy("קורא את הקבלה…");
    }
    const e = newExpense(trip);
    e.seq = trip.nextSeq++;
    e.needsReview = true;
    let blob = file, ocrFile = file;
    try {
      if (scan) { blob = scan.pdf; ocrFile = new File([scan.jpeg], "scan.jpg", { type: "image/jpeg" }); }
      else if (!isPdf) blob = ocrFile = await compressImage(file);
      await ocrInto(e, ocrFile, label, isPdf ? null : (scan ? ocrFile : blob));
    } catch (err) { console.warn(err); toast("לא הצלחתי לקרוא את הקבלה, מלא ידנית", "err"); }
    busy(label + "שומר את הקובץ…");
    const asPdf = isPdf || !!scan;
    const name = receiptFileName(e, asPdf ? "pdf" : "jpg");
    e.file = { name, mime: asPdf ? "application/pdf" : "image/jpeg", ref: await state.store.putFile(trip, name, blob), original: file.name, sha: await fileFingerprint(file) };
    trip.expenses.push(e);
    await enqueue(() => saveTrip(trip));
    created.push(e);
  }
  busy(false);
  if (created.length === 1) go(`#/trip/${trip.id}/expense/${created[0].id}`);
  else {
    const dups = created.filter(e => findDuplicates(allTrips(), trip, e).length).length;
    toast(`נוספו ${created.length} קבלות. עבור עליהן ואשר.${dups ? ` ${dups} מהן נראות ככפילות.` : ""}`, dups ? "err" : "");
    route();
  }
}

/* ---------------- moving a receipt to another trip ---------------- */
async function moveExpense(from, e, form, to) {
  if (!to) return;
  if (!confirm(`להעביר את הקבלה לנסיעה "${to.name}"? הקובץ יעבור לתיקייה שלה.`)) return;
  busy("מעביר…");
  const f = Object.fromEntries(new FormData(form));
  const moved = structuredClone(from.expenses.find(x => x.id === e.id) || e);
  Object.assign(moved, { amount: parseFloat(f.amount), currency: f.currency, date: f.date, category: f.category, payment: f.payment,
    description: f.description.trim(), merchant: f.merchant.trim(), invoiceNo: f.invoiceNo.trim(), bizId: f.bizId.trim().toUpperCase() });
  moved.seq = to.nextSeq++;
  if (moved.file) {
    const name = receiptFileName(moved, moved.file.name.split(".").pop());
    moved.file.ref = await state.store.moveFile(from, to, moved.file.ref, name);
    moved.file.name = name;
  }
  to.expenses.push(moved);
  await enqueue(() => saveTrip(to));                               // first the new trip, so nothing is lost if the second save fails
  from.expenses = from.expenses.filter(x => x.id !== e.id);
  await enqueue(() => saveTrip(from));
  busy(false);
  toast(`הקבלה הועברה ל"${to.name}" כקבלה #${String(moved.seq).padStart(2, "0")}`);
  go(`#/trip/${to.id}/expense/${moved.id}`);
}

/* ---------------- expense review / edit ---------------- */
async function renderExpense(tripId, eid) {
  const trip = await getTrip(tripId);
  const isNew = eid === "new";
  const orig = isNew ? null : trip.expenses.find(x => x.id === eid);
  if (!isNew && !orig) throw new Error("ההוצאה לא נמצאה");
  const e = isNew ? newExpense(trip) : structuredClone(orig);
  const currencies = [...new Set([e.currency, ...Object.keys(trip.rates), ...COMMON_CURRENCIES])].filter(Boolean);
  const pending = sortedExpenses(trip).filter(x => x.needsReview && x.id !== e.id);
  const locked = trip.status === "submitted";

  view.innerHTML = `
    <div class="bar"><a class="back" href="#/trip/${tripId}">→ ${esc(trip.name)}</a><h2>${isNew ? "הוצאה ללא קבלה" : e.needsReview ? "בדיקת קבלה" : "עריכת הוצאה"}</h2></div>
    <div class="exp-edit">
      <div class="card preview" id="pv">${e.file ? `<div class="muted">טוען תצוגה…</div>` : `<p class="muted">אין קבלה מצורפת.</p>`}
        ${locked ? "" : `<label class="btn small">${e.file ? "החלף קובץ" : "צרף קבלה"}<input type="file" accept="image/*,application/pdf" hidden id="att"></label>`}
      </div>
      <form class="card form" id="ef">
        <div id="dupbox"></div>
        <div id="hintbox"></div>
        ${e.ocr?.memory ? `<p class="muted small">בית העסק והקטגוריה נלקחו מקבלה קודמת שאישרת מאותו עוסק (${esc(e.bizId)}).</p>` : ""}
        ${e.ocr ? `<p class="muted small">${e.ocr.source === "pdf-text" ? "הנתונים נקראו מטקסט ה-PDF." : `הנתונים זוהו ${e.ocr.source === "azure" ? "ב-Azure" : "בסריקה במכשיר"} (ודאות ${e.ocr.confidence ?? "?"}%).`} בדוק ותקן לפני שמירה.</p>` : ""}
        <div class="grid2">
          <label>סכום<input name="amount" type="number" step="0.01" min="0" inputmode="decimal" required value="${e.amount ?? ""}"></label>
          <label>מטבע<select name="currency">${currencies.map(c => `<option ${c === e.currency ? "selected" : ""}>${c}</option>`).join("")}</select></label>
        </div>
        ${dateField("date", "תאריך", e.date, { required: true })}
        <fieldset><legend>קטגוריה</legend><div class="seg">${CATEGORIES.map(c => `
          <label><input type="radio" name="category" value="${c.id}" ${c.id === e.category ? "checked" : ""}><span>${c.he}</span></label>`).join("")}</div></fieldset>
        <fieldset><legend>אמצעי תשלום</legend><div class="seg two">${PAYMENTS.map(p => `
          <label><input type="radio" name="payment" value="${p.id}" ${p.id === e.payment ? "checked" : ""}><span>${p.he}</span></label>`).join("")}</div></fieldset>
        <label>תיאור ההוצאה<input name="description" value="${esc(e.description)}" placeholder="לדוגמה: ארוחת צהריים עם לקוח" dir="auto"></label>
        <label>בית העסק<input name="merchant" value="${esc(e.merchant)}" dir="auto"></label>
        <div class="grid2">
          <label>מס' חשבונית / קבלה<input name="invoiceNo" value="${esc(e.invoiceNo)}" dir="ltr" autocomplete="off"></label>
          <label>ח.פ / ע.מ / VAT של העסק<input name="bizId" value="${esc(e.bizId)}" dir="ltr" autocomplete="off"></label>
        </div>
        <p class="calc muted" id="calc"></p>
        ${e.ocr?.text ? `<details><summary>הטקסט שזוהה</summary><pre dir="auto">${esc(e.ocr.text)}</pre></details>` : ""}
        ${locked ? `<p class="warn">הדו"ח הוגש. פתח אותו מחדש כדי לערוך.</p>` : `
        <div class="actions">
          <button class="btn primary big" type="submit">${e.needsReview ? "אשר ושמור" : "שמור"}</button>
          ${pending.length && !isNew ? `<button class="btn" type="submit" data-next="1">שמור ועבור לבאה (${pending.length})</button>` : ""}
          ${isNew ? "" : `<button class="btn danger" type="button" id="del">מחק</button>`}
        </div>`}
      </form>
    </div>`;

  const form = $("#ef");
  let newFile = null;
  const calc = () => {
    const amt = parseFloat(form.amount.value), cur = form.currency.value, pay = form.payment.value;
    const r = rateOf(trip, cur);
    $("#calc").innerHTML = isNaN(amt) ? "" : r == null ? `<span class="muted">השער ל-${cur} יימשך אוטומטית אחרי השמירה.</span>`
      : `= ₪ ${fmtMoney(amt * r)} ${pay === "personal" ? "· יוחזר לך" : "· שולם בכרטיס החברה, לא להחזר"}`;
  };
  const showDups = () => {
    const probe = { ...e, amount: parseFloat(form.amount.value), currency: form.currency.value, date: form.date.value, invoiceNo: form.invoiceNo.value.trim(), bizId: form.bizId.value.trim() };
    const d = findDuplicates(allTrips(), trip, probe);
    $("#dupbox").innerHTML = !d.length ? "" : `<div class="dupwarn">
      <b>ייתכן שזו כפילות</b>
      ${d.map(x => `<div class="small">${x.reason === "file" ? "אותו קובץ בדיוק כמו" : x.reason === "invoice" ? `אותו מספר חשבונית (${esc(x.exp.invoiceNo)}) כמו` : "אותו סכום, מטבע ותאריך כמו"}
        <a href="#/trip/${x.trip.id}/expense/${x.exp.id}">${x.exp.seq ? `קבלה #${String(x.exp.seq).padStart(2, "0")}` : "הוצאה"}: <bdi>${esc(x.exp.description || x.exp.merchant)}</bdi>, ${fmtDate(x.exp.date)}, ${fmtMoney(x.exp.amount)} ${esc(x.exp.currency)}</a>
        ${x.otherTrip ? ` (בנסיעה <bdi>${esc(x.trip.name)}</bdi>)` : ""}</div>`).join("")}
      ${locked ? "" : `<div class="actions">${isNew ? "" : `<button type="button" class="btn danger small" id="dupdel">מחק את ההוצאה הזו</button>`}
        <button type="button" class="btn small" id="dupok">זו לא כפילות</button></div>`}
    </div>`;
    const ok = $("#dupok");
    if (ok) ok.onclick = () => { e.notDuplicateOf = [...new Set([...(e.notDuplicateOf || []), ...d.map(x => x.exp.id)])]; showDups(); toast("סומן. לחץ שמור כדי לשמור את הסימון"); };
    const dd = $("#dupdel");
    if (dd) dd.onclick = () => $("#del").click();
  };
  // Soft hints about the date, never blocking: receipts bought well before the trip (flights, hotels, registration) are normal
  const showHints = () => {
    const probe = { ...e, category: form.category.value };
    const h = dateHints(allTrips(), trip, probe, form.date.value);
    $("#hintbox").innerHTML = [
      h.otherTrip ? `<div class="hint-box">ייתכן שהקבלה שייכת לנסיעה <b dir="auto">${esc(h.otherTrip.name)}</b> (${fmtDate(period(h.otherTrip).from)} עד ${fmtDate(period(h.otherTrip).to)}).
        ${locked || isNew ? "" : `<button type="button" class="btn small" id="moveto" data-to="${h.otherTrip.id}">העבר לנסיעה הזו</button>`}</div>` : "",
      h.far && !h.otherTrip ? `<div class="hint-box muted">התאריך רחוק מתקופת הנסיעה (${fmtDate(h.far.from)} עד ${fmtDate(h.far.to)}). כדאי לוודא שהתאריך נכון.</div>` : ""
    ].join("");
    const mv = $("#moveto");
    if (mv) mv.onclick = () => moveExpense(trip, e, form, state.trips.get(mv.dataset.to)).catch(fail);
  };
  const dates = wireDates(form);
  form.oninput = () => { calc(); showDups(); showHints(); };
  form.addEventListener("datechange", () => { showDups(); showHints(); });
  calc(); showDups(); showHints();
  if (e.file) showPreview($("#pv"), trip, e.file).catch(() => { $("#pv .muted").textContent = "לא ניתן להציג את הקובץ"; });

  const att = $("#att");
  if (att) att.onchange = async ev => {
    const f = ev.target.files[0]; if (!f) return;
    busy("קורא את הקבלה…");
    try {
      let isPdf = f.type === "application/pdf" || /\.pdf$/i.test(f.name);
      let scan = null;
      if (!isPdf && scannerOn()) {
        busy(false);
        scan = await scanDocument(f).catch(() => undefined);
        if (scan === null) { ev.target.value = ""; return; }
        busy("קורא את הקבלה…");
      }
      const ocrIn = scan ? new File([scan.jpeg], "scan.jpg", { type: "image/jpeg" }) : f;
      const r = await readReceipt(ocrIn, m => m.status === "azure" ? busy("מזהה את הקבלה ב-Azure…") : m.status === "recognizing text" && busy(`מזהה טקסט ${Math.round(m.progress * 100)}%`), { onAzureError: azureFallbackNotice });
      newFile = scan ? { blob: scan.pdf, isPdf: true, original: f.name } : { blob: isPdf ? f : await compressImage(f), isPdf, original: f.name };
      isPdf = newFile.isPdf;
      if (!form.amount.value && r.amount) form.amount.value = r.amount;
      if (!form.date.value && r.date) dates.date.set(r.date);
      if (!form.invoiceNo.value && r.invoiceNo) form.invoiceNo.value = r.invoiceNo;
      if (!form.bizId.value && r.bizId) form.bizId.value = r.bizId;
      if (!form.merchant.value && r.merchant) form.merchant.value = r.merchant;
      e.ocr = { source: r.source, confidence: r.confidence, text: r.text.slice(0, 4000) };
      $("#pv").firstChild.replaceWith(Object.assign(document.createElement("div"), { className: "muted", textContent: f.name }));
      const url = URL.createObjectURL(newFile.blob);
      $("#pv").insertAdjacentHTML("afterbegin", scan ? `<img src="${URL.createObjectURL(scan.jpeg)}" alt="קבלה">` : isPdf ? `<iframe src="${url}" title="קבלה"></iframe>` : `<img src="${url}" alt="קבלה">`);
      calc();
    } catch (err) { fail(err); }
    busy(false);
  };

  const del = $("#del");
  if (del) del.onclick = async () => {
    if (!confirm("למחוק את ההוצאה" + (e.file ? " ואת קובץ הקבלה" : "") + "?")) return;
    busy("מוחק…");
    try {
      if (e.file) await state.store.deleteFile(trip, e.file.ref);
      trip.expenses = trip.expenses.filter(x => x.id !== e.id);
      await enqueue(() => saveTrip(trip));
      busy(false); go(`#/trip/${tripId}`);
    } catch (err) { fail(err); }
  };

  form.onsubmit = async ev => {
    ev.preventDefault();
    const next = ev.submitter?.dataset.next;
    const f = Object.fromEntries(new FormData(form));
    Object.assign(e, { amount: parseFloat(f.amount), currency: f.currency, date: f.date, category: f.category, payment: f.payment,
      description: f.description.trim(), merchant: f.merchant.trim(), invoiceNo: f.invoiceNo.trim(), bizId: f.bizId.trim().toUpperCase(), needsReview: false });
    if (e.seq == null) e.seq = trip.nextSeq++;
    busy("שומר…");
    try {
      if (newFile) {
        if (e.file) await state.store.deleteFile(trip, e.file.ref).catch(() => {});
        const name = receiptFileName(e, newFile.isPdf ? "pdf" : "jpg");
        e.file = { name, mime: newFile.isPdf ? "application/pdf" : "image/jpeg", ref: await state.store.putFile(trip, name, newFile.blob), original: newFile.original };
      } else if (e.file) {
        const name = receiptFileName(e, e.file.name.split(".").pop());
        if (name !== e.file.name) { e.file.ref = await state.store.renameFile(trip, e.file.ref, name); e.file.name = name; }
      }
      const i = trip.expenses.findIndex(x => x.id === e.id);
      if (i >= 0) trip.expenses[i] = e; else trip.expenses.push(e);
      await enqueue(() => saveTrip(trip));
      busy(false);
      if (next && pending[0]) go(`#/trip/${tripId}/expense/${pending[0].id}`);
      else go(`#/trip/${tripId}`);
    } catch (err) { fail(err); }
  };
}

async function showPreview(el, trip, file) {
  const blob = await state.store.getFile(trip, file.ref);
  const url = URL.createObjectURL(blob);
  const isPdf = blob.type === "application/pdf" || /\.pdf$/i.test(file.name);
  let src = url;
  if (isPdf) {
    const pdf = await pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
    src = (await renderPdfPage(pdf, 1, 1.5)).toDataURL("image/jpeg", 0.85);
  }
  el.querySelector(".muted")?.remove();
  el.insertAdjacentHTML("afterbegin", `<img src="${src}" alt="קבלה">` +
    `<a class="small" dir="ltr" href="${url}" download="${esc(file.name)}" target="_blank">${esc(file.name)} · ${Math.round(blob.size / 1024)} KB</a>`);
}

/* ---------------- report ---------------- */
async function renderReport(id) {
  const trip = await getTrip(id);
  view.innerHTML = `
    <div class="bar noprint"><a class="back" href="#/trip/${id}">→ ${esc(trip.name)}</a><h2>דו"ח</h2></div>
    <div class="card noprint actions wrap">
      <button class="btn primary" id="print">🖨 הדפס / שמור כ-PDF</button>
      <label class="chk"><input type="checkbox" id="withR" checked> כולל צילומי הקבלות</label>
      <button class="btn" id="xlsx">⬇ הורד Excel</button>
    </div>
    <p class="muted small noprint">בחלון ההדפסה בחר "שמור כ-PDF" כדי לקבל קובץ, או מדפסת כדי לקבל עותק מודפס. הדו"ח באנגלית ובמבנה של טופס האקסל הקיים.</p>
    <div class="report" id="rep">${reportHtml(trip)}</div>`;
  const rep = $("#rep");
  const loadReceipts = async () => {
    $$(".rep-receipt", rep).forEach(n => n.remove());
    if (!$("#withR").checked) return;
    busy("טוען את צילומי הקבלות…");
    try { await appendReceipts(rep, trip, state.store, (i, n) => busy(`טוען קבלה ${i} מתוך ${n}…`)); } catch (e) { fail(e); }
    busy(false);
  };
  $("#withR").onchange = loadReceipts;
  await loadReceipts();
  $("#print").onclick = () => {
    const old = document.title;
    document.title = `Travel Expenses - ${trip.name}`;
    window.print();
    document.title = old;
  };
  $("#xlsx").onclick = async () => {
    try { download(await buildXlsx(trip), `Travel Expenses ${trip.name}.xlsx`); } catch (e) { fail(e); }
  };
}

function download(blob, name) {
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: name.replace(/[\\/:*?"<>|]/g, " ") });
  document.body.appendChild(a); a.click(); a.remove();
}

/* ---------------- submit ---------------- */
async function submitTrip(trip) {
  const t = totals(trip);
  const problems = [];
  if (!trip.expenses.length) problems.push("אין הוצאות בנסיעה.");
  if (t.needsReview) problems.push(`${t.needsReview} הוצאות עדיין לא נבדקו.`);
  if (t.missingRates.length) problems.push(`חסר שער המרה ל: ${t.missingRates.join(", ")}. הקלד אותו בכרטיס "שערי המרה" במסך הנסיעה.`);
  const noFile = trip.expenses.filter(e => !e.file).length;
  if (problems.length) return toast(problems.join(" "), "err");
  const dupCount = trip.expenses.filter(e => findDuplicates(allTrips(), trip, e).length).length;
  const who = cfg.accountingEmails?.length && state.store.kind === "graph" ? `\nהתיקייה תשותף לקריאה עם: ${cfg.accountingEmails.join(", ")}` : "";
  if (!confirm(`להגיש את הדו"ח? סכום להחזר: ₪ ${fmtMoney(t.dueNIS)}${noFile ? `\nשים לב: ${noFile} הוצאות ללא קבלה.` : ""}${dupCount ? `\nשים לב: ${dupCount} הוצאות נראות ככפילות (מסומנות "כפילות?" ברשימה).` : ""}${who}`)) return;
  busy("מגיש…");
  trip.status = "submitted";
  trip.submittedAt = new Date().toISOString();
  await enqueue(() => saveTrip(trip));
  busy("שומר עותק Excel בתיקייה…");
  await state.store.putFile(trip, `Travel Expenses ${trip.name.replace(/[\\/:*?"<>|]/g, " ")} ${trip.submittedAt.slice(0, 10)}.xlsx`, await buildXlsx(trip));
  if (who) { busy("משתף עם הנהלת חשבונות…"); await state.store.share(trip, cfg.accountingEmails); }
  busy(false);
  toast("הדו\"ח הוגש");
  route();
}

/* ---------------- settings / about ---------------- */
function renderSettings() {
  const local = state.store.kind === "local";
  view.innerHTML = `
    <div class="bar"><a class="back" href="#/">→ חזרה</a><h2>הגדרות</h2></div>
    <div class="card">
      <p><b>מצב עבודה:</b> ${local ? "הדגמה מקומית. הנתונים נשמרים רק בדפדפן הזה, ולא מגיעים להנהלת חשבונות." : `מחובר כ-${esc(state.user?.name)} (${esc(state.user?.email)})`}</p>
      <p><b>אחסון:</b> ${local ? "IndexedDB בדפדפן" : cfg.storage === "sharepoint" ? `ספריית SharePoint, תיקייה "${esc(cfg.rootFolder)}"` : `OneDrive, תיקייה "${esc(cfg.rootFolder)}"`}</p>
      <p><b>זיהוי קבלות:</b> ${azureStatus()}</p>
      <label class="chk"><input type="checkbox" id="scanOn" ${scannerOn() ? "checked" : ""}> סורק מסמכים בצילום: חיתוך הנייר, יישור, פילטר מסמך ושמירה כ-PDF</label>
      <p class="muted small">גרסה: ${APP_VERSION}</p>
      <p class="muted small">חשבוניות PDF עם טקסט (למשל מהמייל) נקראות תמיד במכשיר, בלי שימוש במכסת Azure.</p>
      ${local ? `<p class="muted small">לחיבור ל-Microsoft 365 יש למלא clientId ו-tenantId בקובץ js/config.js (ראה README).</p>` : `<button class="btn" id="logout">התנתק</button>`}
    </div>
    ${local ? `<form class="card form" id="az">
      <h3>בדיקת Azure במצב הדגמה</h3>
      <p class="muted small">לבדיקה בלבד, על המכשיר הזה. המפתח נשמר בדפדפן הזה בלבד. במצב Microsoft 365 לא משתמשים במפתח: ההתחברות היא עם חשבון העובד.</p>
      <label>Endpoint<input name="ep" dir="ltr" placeholder="https://<name>.cognitiveservices.azure.com" value="${esc(localStorage.getItem("te.azEndpoint") || cfg.azureOcrEndpoint || "")}"></label>
      <label>Key<input name="key" dir="ltr" type="password" autocomplete="off" value="${esc(localStorage.getItem("te.azKey") || "")}"></label>
      <div class="actions"><button class="btn primary">שמור</button><button class="btn" type="button" id="azclear">נקה</button></div>
    </form>` : ""}`;
  const az = $("#az");
  if (az) {
    az.onsubmit = e => { e.preventDefault(); localStorage.setItem("te.azEndpoint", az.ep.value.trim()); localStorage.setItem("te.azKey", az.key.value.trim()); configureAzure(); toast("נשמר"); renderSettings(); };
    $("#azclear").onclick = () => { localStorage.removeItem("te.azEndpoint"); localStorage.removeItem("te.azKey"); configureAzure(); renderSettings(); };
  }
  if (!local) $("#logout").onclick = () => state.store.logout();
  $("#scanOn").onchange = e => { localStorage.setItem("te.scan", e.target.checked ? "on" : "off"); toast("נשמר"); };
}

/* ---------------- Azure OCR ---------------- */
const COG_SCOPE = ["https://cognitiveservices.azure.com/.default"];
let azureMode = null;
function configureAzure() {
  azureMode = null;
  if (state.store.kind === "graph" && cfg.azureOcrEndpoint && state.user) {
    azureMode = "entra";
    setAzure({ endpoint: cfg.azureOcrEndpoint, authHeaders: async () => ({ Authorization: `Bearer ${await state.store.token(COG_SCOPE)}` }) });
  } else if (state.store.kind === "local" && localStorage.getItem("te.azEndpoint") && localStorage.getItem("te.azKey")) {
    azureMode = "key";
    setAzure({ endpoint: localStorage.getItem("te.azEndpoint"), authHeaders: async () => ({ "Ocp-Apim-Subscription-Key": localStorage.getItem("te.azKey") }) });
  } else setAzure(null);
}
function azureStatus() {
  if (azureMode === "entra") return "Azure AI Document Intelligence, עם חשבון Microsoft 365 שלך. אם Azure לא זמין או שהמכסה החודשית נגמרה, הזיהוי עובר אוטומטית למכשיר.";
  if (azureMode === "key") return "Azure AI Document Intelligence (מפתח בדיקה). גיבוי: זיהוי במכשיר.";
  return "במכשיר עצמו בלבד. שום קבלה לא נשלחת לשירות חיצוני.";
}
let azureWarned = false;
function azureFallbackNotice(e) {
  if (azureWarned) return;
  azureWarned = true;
  toast((/Azure (403|429)/.test(e.message) ? "מכסת Azure החודשית נגמרה או שאין הרשאה." : "Azure לא זמין.") + " עברתי לזיהוי במכשיר.", "err");
}

/* ---------------- boot ---------------- */
async function boot() {
  window.addEventListener("hashchange", route);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || state.store?.kind !== "graph" || !state.loaded) return;
    state.loaded = false;
    // do not throw away a form the user is in the middle of
    if (/\/(expense|edit|new)\b/.test(location.hash) || document.querySelector(".scanner") || !$("#busy").hidden) return;
    route();
  });
  const graph = !!cfg.clientId;
  state.store = graph ? new GraphStore(cfg) : new LocalStore();
  try {
    const r = await state.store.init();
    state.user = r.user; state.needsLogin = !!r.needsLogin;
  } catch (e) { fail(e); }
  configureAzure();
  $("#mode").textContent = graph ? (state.user ? state.user.name : "") : "מצב הדגמה";
  $("#mode").classList.toggle("demo", !graph);
  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
  route();
}
boot();
