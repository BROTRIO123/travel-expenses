// Exchange rates to NIS for a date. Sources, in order:
//  1. Bank of Israel representative rate (שער יציג), SDMX API: the official rate.
//  2. Bank of Israel public API: today's representative rates only, used when the date is today or yesterday.
//  3. European Central Bank reference rates (via frankfurter): used only if the Bank of Israel cannot be reached
//     from the browser; the result is labelled so the user knows it is not the Bank of Israel rate.
// Every source returns the last published rate on or before the date (weekends and holidays have no rate).
const iso = d => d.toISOString().slice(0, 10);
const daysBefore = (s, n) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() - n); return iso(d); };

async function get(url, as = "text") {
  let r;
  try { r = await fetch(url, { cache: "no-store" }); }
  catch (e) { throw new Error("החיבור נחסם (" + (e.message || "network") + ")"); }   // CORS, firewall or offline
  if (!r.ok) throw new Error("HTTP " + r.status);
  return as === "json" ? r.json() : r.text();
}

async function boiSdmx(code, date) {
  const url = `https://edge.boi.gov.il/FusionEdgeServer/sdmx/v2/data/dataflow/BOI.STATISTICS/EXR/1.0/RER_${code}_ILS?format=csv&startperiod=${daysBefore(date, 12)}&endperiod=${date}`;
  const lines = (await get(url)).trim().split(/\r?\n/).map(l => l.split(",").map(c => c.replace(/^"|"$/g, "").trim()));
  const head = lines.shift() || [];
  const iT = head.findIndex(h => /TIME_PERIOD/i.test(h)), iV = head.findIndex(h => /OBS_VALUE/i.test(h));
  if (iT < 0 || iV < 0) throw new Error("תשובה לא צפויה");
  const obs = lines.filter(c => c[iV] && c[iT] <= date).map(c => ({ date: c[iT].slice(0, 10), rate: parseFloat(c[iV]) }))
    .filter(o => o.rate > 0).sort((a, b) => a.date.localeCompare(b.date));
  const last = obs[obs.length - 1];
  if (!last) throw new Error("אין שער בתאריך הזה");
  return { ...last, source: "boi" };
}

async function boiToday(code, date) {
  if (date < daysBefore(iso(new Date()), 1)) throw new Error("רק שער היום");
  const j = await get("https://boi.org.il/PublicApi/GetExchangeRates", "json");
  const it = (j.exchangeRates || j.ExchangeRates || []).find(x => (x.key || x.Key) === code);
  if (!it) throw new Error("המטבע לא נמצא");
  const rate = (it.currentExchangeRate ?? it.CurrentExchangeRate) / (it.unit || it.Unit || 1);
  return { rate, date: String(it.lastUpdate || it.LastUpdate || date).slice(0, 10), source: "boi" };
}

async function ecb(code, date) {
  const j = await get(`https://api.frankfurter.dev/v1/${date}?base=${code}&symbols=ILS`, "json")
    .catch(() => get(`https://api.frankfurter.app/${date}?from=${code}&to=ILS`, "json"));
  const rate = j?.rates?.ILS;
  if (!rate) throw new Error("אין שער");
  return { rate, date: j.date, source: "ecb" };
}

// -> { rate, date, source: "boi" | "ecb" } ; throws Error with the reason of every source that failed
export async function fetchRate(currency, date) {
  if (currency === "NIS") return { rate: 1, date, source: "boi" };
  const d = date || iso(new Date());
  const errors = [];
  for (const [name, fn] of [["בנק ישראל", boiSdmx], ["בנק ישראל (היום)", boiToday], ["ECB", ecb]]) {
    try { return await fn(currency, d); } catch (e) { errors.push(`${name}: ${e.message}`); }
  }
  throw new Error(errors.join(" · "));
}
