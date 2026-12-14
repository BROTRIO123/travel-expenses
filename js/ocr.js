// Receipt reading. Runs fully inside the browser: nothing is sent to any external service.
//  1. PDF with a text layer (invoices received by e-mail): text is read directly with pdf.js.
//  2. Photo / scanned PDF: OCR with Tesseract (English, German, Hebrew).
// Then simple rules pick out date, total, currency, merchant and a suggested category.
// The result is only a suggestion: the user confirms it on the review screen.

import * as pdfjs from "../vendor/pdfjs/pdf.min.mjs";
import { analyzeReceipt } from "./azure-ocr.js";
pdfjs.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
export { pdfjs };

const V = new URL("../vendor/", import.meta.url).href;
let workerP = null;
function ocrWorker(onProgress) {
  if (!workerP) {
    workerP = Tesseract.createWorker(["eng", "deu", "heb"], 1, {
      workerPath: V + "tesseract/worker.min.js",
      corePath: V + "tesseract/core",
      langPath: V + "tesseract/lang",
      gzip: true,
      logger: m => onProgress?.(m)
    });
  }
  return workerP;
}

/* ---------- image helpers ---------- */
export async function loadImage(blob) {
  try { return await createImageBitmap(blob, { imageOrientation: "from-image" }); }
  catch {
    const url = URL.createObjectURL(blob);
    const img = new Image(); img.src = url; await img.decode(); URL.revokeObjectURL(url);
    return img;
  }
}

function toCanvas(src, maxSide) {
  const w = src.width, h = src.height, k = Math.min(1, maxSide / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
  return c;
}

// Phone photos are 3-8 MB. Keep a readable copy of about 0.2-0.5 MB: at most ~2 megapixels
// (e.g. 1630x1225 for a 12 MP photo), so long narrow receipts keep enough height for small print.
const MAX_PIXELS = 2.0e6, MAX_SIDE = 2400;
export async function compressImage(blob) {
  const img = await loadImage(blob);
  const k = Math.min(1, Math.sqrt(MAX_PIXELS / (img.width * img.height)), MAX_SIDE / Math.max(img.width, img.height));
  const c = toCanvas(img, Math.round(Math.max(img.width, img.height) * k));
  return await new Promise(r => c.toBlob(r, "image/jpeg", 0.72));
}

function grayscale(c) {
  const ctx = c.getContext("2d"), d = ctx.getImageData(0, 0, c.width, c.height), p = d.data;
  for (let i = 0; i < p.length; i += 4) { const g = 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2]; p[i] = p[i + 1] = p[i + 2] = g; }
  ctx.putImageData(d, 0, 0);
  return c;
}

export async function renderPdfPage(pdf, n, scale = 2) {
  const page = await pdf.getPage(n);
  const vp = page.getViewport({ scale });
  const c = document.createElement("canvas");
  c.width = vp.width; c.height = vp.height;
  await page.render({ canvas: c, canvasContext: c.getContext("2d"), viewport: vp }).promise;
  return c;
}

async function pdfText(pdf) {
  const out = [];
  for (let i = 1; i <= Math.min(pdf.numPages, 3); i++) {
    const tc = await (await pdf.getPage(i)).getTextContent();
    // rebuild lines by y position
    const rows = new Map();
    for (const it of tc.items) {
      if (!it.str?.trim()) continue;
      const y = Math.round(it.transform[5] / 3);
      if (!rows.has(y)) rows.set(y, []);
      rows.get(y).push(it);
    }
    [...rows.entries()].sort((a, b) => b[0] - a[0]).forEach(([, its]) =>
      out.push(its.sort((a, b) => a.transform[4] - b.transform[4]).map(i => i.str).join(" ")));
  }
  return out.join("\n");
}

/* ---------- main entry ---------- */
// Optional cloud OCR, set by the app: { endpoint, authHeaders: async () => ({...}) }
let azure = null;
export function setAzure(a) { azure = a && a.endpoint ? a : null; }

const AZURE_MAX = 4 * 1024 * 1024;   // free tier (F0) file size limit

export async function readReceipt(file, onProgress, opts = {}) {
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name || "");
  let pdf = null;
  if (isPdf) {
    pdf = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const text = await pdfText(pdf);
    // E-mailed invoices carry a text layer: read it locally, no OCR and no cloud quota used
    if (text.replace(/\s/g, "").length >= 25) {
      const parsed = parseReceipt(text);
      if (parsed.amount != null || !azure) return { text, source: "pdf-text", confidence: null, ...parsed };
    }
  }
  if (azure) {
    try {
      let blob = isPdf ? file : (opts.compressed || await compressImage(file));
      if (isPdf && blob.size > AZURE_MAX) {          // large scanned PDF: send page 1 as an image
        const c = await renderPdfPage(pdf, 1, 2);
        blob = await new Promise(r => c.toBlob(r, "image/jpeg", 0.8));
      }
      const a = await analyzeReceipt(azure.endpoint, azure.authHeaders, blob, onProgress);
      const local = parseReceipt(a.text);        // fills anything the model did not return
      // Category from the words on the receipt. Azure labels most shop receipts "Meal", so its hint is only used for hotels and transport.
      let c = classify(a.text + "\n" + a.merchant);
      if (!c.matched && (a.categoryHint === "hotel" || a.categoryHint === "ground")) c = { category: a.categoryHint, description: DESC_HE[a.categoryHint] };
      // Business name: the legal name next to the company number if printed, otherwise Azure's reading
      const merchant = findLegalName(a.text) || a.merchant || local.merchant;
      return {
        text: a.text, source: "azure", confidence: a.confidence,
        date: a.date || local.date, amount: a.amount ?? local.amount, currency: a.currency || local.currency,
        merchant: merchant.replace(/\s+/g, " ").slice(0, 60), category: c.category, description: c.description,
        bizId: local.bizId, invoiceNo: local.invoiceNo
      };
    } catch (e) {
      console.warn("Azure OCR failed, using on-device OCR", e);
      opts.onAzureError?.(e);
    }
  }
  let text, confidence;
  if (isPdf) {
    onProgress?.({ status: "ממיר PDF לתמונה" });
    ({ text, confidence } = await runOcr(grayscale(await renderPdfPage(pdf, 1, 2.2)), onProgress));
  } else {
    ({ text, confidence } = await runOcr(grayscale(toCanvas(await loadImage(file), 2200)), onProgress));
  }
  return { text, source: "ocr", confidence, ...parseReceipt(text) };
}

async function runOcr(canvas, onProgress) {
  const w = await ocrWorker(onProgress);
  const { data } = await w.recognize(canvas);
  return { text: data.text, confidence: Math.round(data.confidence) };
}

/* ---------- parsing ---------- */
const MONTHS = {
  jan: 1, january: 1, januar: 1, jän: 1, feb: 2, february: 2, februar: 2, mar: 3, march: 3, märz: 3, maerz: 3, mrz: 3,
  apr: 4, april: 4, may: 5, mai: 5, jun: 6, june: 6, juni: 6, jul: 7, july: 7, juli: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, okt: 10, oktober: 10, nov: 11, november: 11, dec: 12, december: 12, dez: 12, dezember: 12
};

const pad = n => String(n).padStart(2, "0");
function mkDate(y, m, d) {
  y = +y; m = +m; d = +d;
  if (y < 100) y += 2000;
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

export function findDate(text) {
  const cands = [];
  let m;
  const re1 = /\b(\d{4})[-./](\d{1,2})[-./](\d{1,2})\b/g;                       // 2026-09-02
  while ((m = re1.exec(text))) cands.push({ i: m.index, d: mkDate(m[1], m[2], m[3]) });
  const re2 = /\b(\d{1,2})[./-](\d{1,2})[./-](\d{4}|\d{2})\b/g;                  // 02.09.2026, 02/09/26
  while ((m = re2.exec(text))) {
    let d = mkDate(m[3], m[2], m[1]);
    if (!d) d = mkDate(m[3], m[1], m[2]);                                         // US style 09/22/2026
    cands.push({ i: m.index, d });
  }
  const re3 = /\b(\d{1,2})\.?\s+([A-Za-zäÄ]{3,9})\.?,?\s+(\d{4})\b/g;           // 2 Sep 2026, 02. September 2026
  while ((m = re3.exec(text))) { const mo = MONTHS[m[2].toLowerCase()]; if (mo) cands.push({ i: m.index, d: mkDate(m[3], mo, m[1]) }); }
  const re4 = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\b/g;                 // Sep 2, 2026
  while ((m = re4.exec(text))) { const mo = MONTHS[m[1].toLowerCase()]; if (mo) cands.push({ i: m.index, d: mkDate(m[3], mo, m[2]) }); }
  const ok = cands.filter(c => c.d).sort((a, b) => a.i - b.i);
  // Prefer a date on a line labelled as the document date (not entry/exit/check-in times)
  const lineOf = i => text.slice(text.lastIndexOf("\n", i) + 1, (text.indexOf("\n", i) + 1 || text.length + 1) - 1);
  const labelled = ok.find(c => /datum|date|תאריך|rechnungsdatum|buchungsdatum/i.test(lineOf(c.i)) && !/kommt|geht|entry|exit|כניסה|יציאה|check.?in|check.?out|arrival|departure/i.test(lineOf(c.i)));
  return (labelled || ok[0])?.d || "";
}

// "1.234,56" "1,234.56" "27.52" "27,52" -> number
function toNum(s) {
  s = s.replace(/\s/g, "");
  const lastSep = Math.max(s.lastIndexOf(","), s.lastIndexOf("."));
  const intPart = s.slice(0, lastSep).replace(/[.,']/g, "");
  return parseFloat(intPart + "." + s.slice(lastSep + 1));
}
const AMT = /(?<![\d.,])(\d{1,3}(?:[.,' ]\d{3})+|\d+)[.,](\d{2})(?![\d])/g;
function amountsIn(line) {
  const out = []; let m;
  AMT.lastIndex = 0;
  while ((m = AMT.exec(line))) out.push(toNum(m[0]));
  return out.filter(n => n > 0 && n < 1e6);
}

const TOTAL_KW = [
  /zu\s*zahlen/i, /gesamt(betrag|summe)?/i, /\bsumme\b/i, /\bbetrag\b/i, /grand\s*total/i, /amount\s*(due|paid)/i,
  /\btotal\b/i, /\bbar\b/i, /\bec[- ]?karte\b|\bkarte\b|\bvisa\b|\bmastercard\b/i,
  /סה["״']?כ\s*לתשלום/, /לתשלום/, /סה["״']?כ/, /סכום/
];
const NOT_TOTAL = /sub\s*-?total|zwischensumme|netto|mwst|ust\b|vat\b|\btax\b|steuer|מע["״']?מ|לפני|rabatt|discount|trinkgeld|tip\b|change|rückgeld|wechselgeld|עודף/i;

// On a line that says "total", also accept amounts with one decimal or none ("796.8", "245"), but not
// percentages, dates, times or long reference numbers.
const LOOSE = /(?<![\d.,\/:%-])(\d{1,3}(?:[,' ]\d{3})+(?:[.,]\d{1,2})?|\d{1,7}(?:[.,]\d{1,2})?)(?![\d.,\/:%])/g;
function looseAmountsIn(line) {
  const out = []; let m;
  LOOSE.lastIndex = 0;
  while ((m = LOOSE.exec(line))) {
    let t = m[1];
    if (/^\d{1,3}([,' ]\d{3})+$/.test(t)) t = t.replace(/[,' ]/g, "");       // 1,234 without decimals
    out.push(/[.,]\d{1,2}$/.test(t) ? toNum(t) : parseFloat(t));
  }
  return out.filter(n => n > 0 && n < 1e6);
}

export function findTotal(text) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (const kw of TOTAL_KW) {
    for (let i = lines.length - 1; i >= 0; i--) {             // totals are usually near the bottom
      const l = lines[i];
      if (!kw.test(l) || NOT_TOTAL.test(l)) continue;
      let a = amountsIn(l);
      if (!a.length) a = looseAmountsIn(l.replace(/^.*?(total|summe|סה["״']?כ|סכום|לתשלום|betrag)/i, ""));
      if (!a.length && lines[i + 1]) a = amountsIn(lines[i + 1]);
      if (!a.length && lines[i + 1] && lines[i + 1].length < 25) a = looseAmountsIn(lines[i + 1]);
      if (a.length) return a[a.length - 1];
    }
  }
  const all = lines.flatMap(amountsIn);
  return all.length ? Math.max(...all) : null;
}

const CUR = [
  ["EUR", /€|\bEUR\b|\bEuro\b/gi], ["USD", /\$|\bUSD\b|\bUS\$/gi], ["NIS", /₪|\bNIS\b|\bILS\b|ש["״']?ח|שקל/gi],
  ["GBP", /£|\bGBP\b/gi], ["CHF", /\bCHF\b/gi], ["NOK", /\bNOK\b/gi], ["SEK", /\bSEK\b/gi], ["DKK", /\bDKK\b/gi],
  ["SGD", /\bSGD\b|S\$/gi], ["PLN", /\bPLN\b|zł/gi], ["CZK", /\bCZK\b|Kč/gi], ["JPY", /¥|\bJPY\b/gi]
];
export function findCurrency(text) {
  let best = null, n = 0;
  for (const [code, re] of CUR) { const c = (text.match(re) || []).length; if (c > n) { n = c; best = code; } }
  return best;
}

const CAT_KW = [
  // office supplies first: generic shop receipts are otherwise easily taken for meals
  ["misc", /צרכי\s*משרד|ציוד\s*משרד|ציוד\s*משרדי|כלי\s*כתיבה|מכשירי\s*כתיבה|office\s*(supplies|depot)|stationery|bürobedarf|schreibwaren|papeterie/i, "ציוד משרדי"],
  ["hotel", /hotel|hostel|motel|übernachtung|accommodation|booking\.com|airbnb|marriott|hilton|ibis|novotel|radisson|מלון|לינה/i],
  ["airfare", /airline|airways|lufthansa|el\s?al|arkia|israir|ryanair|easyjet|wizz|eurowings|boarding|flight|flug|טיסה|כרטיס טיסה|baggage|gepäck/i],
  ["conference", /conference|konferenz|messe|registration|exhibition|summit|congress|seminar|ticket.*(event|messe)|smm|כנס/i],
  ["ground", /taxi|uber|bolt|free\s?now|lyft|cab\b|deutsche\s?bahn|\bdb\b|bahn|hvv|mvg|bvg|s-bahn|u-bahn|train|zug|tageskarte|fahrkarte|fahrschein|ticket|metro|bus\b|tankstelle|fuel|benzin|diesel|shell|aral|parking|parken|rental|hertz|avis|sixt|europcar|מונית|רכבת|דלק|חניה|אוטובוס|סונול|דור\s*אלון|תחנת\s*דלק/i],
  ["meals", /restaurant|café|cafe|kaffee|coffee|bäckerei|backerei|bakery|bistro|bar\b|pizza|burger|sushi|imbiss|edeka|rewe|kaufland|lidl|aldi|netto|penny|spar|starbucks|mcdonald|lounge|speisen|getränke|food|meal|tip|trinkgeld|מסעדה|קפה|ארוחה|אוכל|מאפה|בורגר|פיצה|שתיה|שתייה/i]
];
// -> { category, description, matched } ; matched=false means nothing in the text pointed to a category
export function classify(text) {
  for (const [id, re, desc] of CAT_KW) if (re.test(text)) return { category: id, description: desc || DESC_HE[id], matched: true };
  return { category: "misc", description: "", matched: false };
}
export function guessCategory(text) { return classify(text).category; }

// Company / VAT number of the business: Israeli ח.פ / ע.מ / עוסק מורשה (9 digits) or a European VAT / tax id.
export function findBizId(text) {
  const t = text.replace(/[״"]/g, '"');
  let m = t.match(/(?:ח\.?\s?פ\.?|ח"פ|ע\.?\s?מ\.?|ע"מ|עוסק\s*מורשה|מס['׳]?\s*עוסק|ע\.?\s?ר\.?|ע"ר)\s*(?:מס['׳]?|מספר)?\s*[:.#]?\s*(\d{8,9}|\d{2,3}[-\s]\d{6,7}(?:-\d)?)(?!\d)/);
  if (m) { const d = m[1].replace(/\D/g, ""); if (d.length >= 8 && d.length <= 9) return d.padStart(9, "0"); }
  m = t.match(/\b(?:VAT\s*reg(?:istration)?\.?\s*(?:No|Number|ID)?|VAT\s*(?:No|Number|ID)|VAT|USt[-\s]?Id(?:[-\s]?Nr)?|UID|TVA|IVA|BTW|P\.?\s?IVA|NIF|CIF|MwSt[-\s]?Nr|Tax\s*(?:ID|No|Number))\b\.?\s*[:.#]?\s*([A-Z]{2}[ -]?\d[\d -]{5,13}\d(?:B\d{2})?|\d[\d \/-]{6,14}\d)(?![\dA-Za-z])/i);
  if (m) return m[1].replace(/[\s\/-]/g, "").toUpperCase();
  return "";
}

// Invoice / receipt number printed on the document.
export function findInvoiceNo(text) {
  const t = text.replace(/[״"]/g, '"');
  const pats = [
    /(?:חשבונית(?:\s*מס)?(?:\s*[\/-]?\s*קבלה)?|קבלה(?=\s*(?:מס['׳]?|מספר|#|:))|חשבון\s*עסקה)\s*(?:מס['׳]?|מספר|#)?\s*[:#]?[^\d\n]{0,15}\n?[^\d\n]{0,15}(\d{4,12})\b/,
    /\b(?:invoice|receipt|bill)(?:\s*(?:receipt|invoice))?\s*(?:no\.?|number|nr\.?|#)?\s*[:#]?\s*([A-Z]{0,6}\d[\dA-Z\/-]{3,20})/i,
    /\b(?:rechnung(?:s)?[-\s]?(?:nr|nummer)\.?|beleg[-\s]?(?:nr|nummer)\.?|bon[-\s]?nr\.?|quittung[-\s]?nr\.?)\s*[:#]?\s*([A-Z]{0,4}\d[\dA-Z\/-]{2,20})/i,
    /\b(?:rechnung|beleg|quittung)\b[^\n]{0,10}\n?\s*nr\.?\s*[:#]?\s*(\d[\d\/-]{3,20})/i
  ];
  for (const re of pats) {
    const m = t.match(re);
    if (m && !/^\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}$/.test(m[1])) return m[1].toUpperCase();
  }
  return "";
}

// The legal name of the business usually sits on the same line as "בע"מ / Ltd / GmbH ...".
const LEGAL = /(בע["״']?מ|\bltd\b\.?|\blimited\b|\bgmbh\b|\bag\b|\binc\b\.?|\bllc\b|\bplc\b|\bs\.a\.?\b|\bb\.v\.?\b|\bsarl\b|\bs\.?r\.?l\.?\b|\bkg\b|\bn\.v\.?\b|\bsp\.\s?z\s?o\.?o\.?)/i;
const CUSTOMER = /^(to\b|bill\s*to|sold\s*to|customer|kunde|לכבוד|שם\s*הלקוח|לקוח)|לכבוד|\bto:/i;
export function findLegalName(text) {
  const lines = text.split(/\r?\n/).map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 25);
  for (const l of lines) {
    if (!LEGAL.test(l) || CUSTOMER.test(l)) continue;
    const name = l.replace(/^(from|von|מאת)\s*:?\s*/i, "").replace(/\s*(tel|phone|fax|טל['׳]?|טלפון)\b.*$/i, "").trim();
    if ((name.match(/[A-Za-zÀ-ÿא-ת]/g) || []).length >= 4 && name.length <= 60) return name;
  }
  return "";
}

const SKIP_MERCHANT = /^(duplicate|original|copy|kopie|rechnung|quittung|beleg|kassenbon|receipt|invoice|tax invoice|bon|kasse|filiale|tel|fax|www\.|http|ust|steuer|datum|date|חשבונית|קבלה|מס|עוסק|ח\.?פ)/i;
export function findMerchant(text) {
  const lines = text.split(/\r?\n/).map(l => l.replace(/[|_*=~<>]+/g, " ").replace(/\s+/g, " ").trim());
  for (const l of lines.slice(0, 8)) {
    const letters = (l.match(/[A-Za-zÀ-ÿא-ת]/g) || []).length;
    if (letters < 3 || letters / l.length < 0.5 || SKIP_MERCHANT.test(l)) continue;
    return l.slice(0, 40);
  }
  return "";
}

const DESC_HE = { airfare: "טיסה", hotel: "מלון", ground: "תחבורה", meals: "אוכל", conference: "כנס", misc: "" };

export function parseReceipt(text) {
  const c = classify(text);
  return {
    date: findDate(text),
    amount: findTotal(text),
    currency: findCurrency(text),
    merchant: findLegalName(text) || findMerchant(text),
    category: c.category,
    description: c.description,
    bizId: findBizId(text),
    invoiceNo: findInvoiceNo(text)
  };
}
