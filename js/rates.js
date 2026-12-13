// Bank of Israel representative rates (SDMX public API). If the call is blocked (network/CORS), the user types rates manually.
export async function fetchBoiRate(currency, isoDate) {
  const code = currency === "NIS" ? null : currency;
  if (!code) return { rate: 1, date: isoDate };
  const end = isoDate || new Date().toISOString().slice(0, 10);
  const d = new Date(end + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() - 10);
  const start = d.toISOString().slice(0, 10);
  const url = `https://edge.boi.gov.il/FusionEdgeServer/sdmx/v2/data/dataflow/BOI.STATISTICS/EXR/1.0/RER_${code}_ILS?format=csv&startperiod=${start}&endperiod=${end}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`בנק ישראל: ${r.status}`);
  const lines = (await r.text()).trim().split(/\r?\n/);
  const head = lines.shift().split(",");
  const iT = head.indexOf("TIME_PERIOD"), iV = head.indexOf("OBS_VALUE");
  const obs = lines.map(l => l.split(",")).filter(c => c[iV]).map(c => ({ date: c[iT], rate: parseFloat(c[iV]) })).sort((a, b) => a.date.localeCompare(b.date));
  const last = obs[obs.length - 1];
  if (!last) throw new Error(`אין שער ל-${code}`);
  return last;   // last published rate on or before the date
}
