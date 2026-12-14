// Exchange rates to NIS, for an indication of costs in shekels (accounting applies its own official rates).
// Source: European Central Bank reference rates via the free frankfurter API: fast, no key, callable from the browser.
// Returns the last published rate on or before the date (there are no rates on weekends and holidays).
async function getJson(url, ms = 8000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { cache: "no-store", signal: ac.signal });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } catch (e) {
    throw new Error(e.name === "AbortError" ? "אין תשובה" : "אין חיבור");
  } finally { clearTimeout(timer); }
}

// -> { rate, date, source: "ecb" }
export async function fetchRate(currency, date) {
  if (currency === "NIS") return { rate: 1, date, source: "ecb" };
  const d = date && date <= new Date().toISOString().slice(0, 10) ? date : "latest";
  let j;
  try { j = await getJson(`https://api.frankfurter.dev/v1/${d}?base=${currency}&symbols=ILS`); }
  catch { j = await getJson(`https://api.frankfurter.app/${d}?from=${currency}&to=ILS`); }
  const rate = j?.rates?.ILS;
  if (!(rate > 0)) throw new Error(`אין שער ל-${currency}`);
  return { rate, date: j.date, source: "ecb" };
}
