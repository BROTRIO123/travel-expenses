// Azure AI Document Intelligence, prebuilt receipt model (REST API 2024-11-30).
// Called directly from the browser. Authentication:
//  * Microsoft 365 mode: the signed-in user's Entra ID token (scope cognitiveservices.azure.com). No key in the app.
//    The user needs the "Cognitive Services User" role on the resource.
//  * Demo mode only: an API key the user pasted in Settings, kept in this browser's localStorage.
const API = "2024-11-30";

export class AzureQuotaError extends Error {}

export async function analyzeReceipt(endpoint, authHeaders, blob, onProgress) {
  const base = endpoint.replace(/\/+$/, "") + "/documentintelligence/documentModels/prebuilt-receipt";
  onProgress?.({ status: "azure" });
  const r = await fetch(`${base}:analyze?api-version=${API}`, {
    method: "POST",
    headers: { ...(await authHeaders()), "Content-Type": blob.type || "application/octet-stream" },
    body: blob
  });
  if (r.status === 403 || r.status === 429) throw new AzureQuotaError(`Azure ${r.status}: ${await errText(r)}`);
  if (r.status !== 202) throw new Error(`Azure ${r.status}: ${await errText(r)}`);
  const op = r.headers.get("operation-location");
  if (!op) throw new Error("Azure: operation-location header not readable (CORS)");
  for (let i = 0; i < 40; i++) {
    await new Promise(s => setTimeout(s, i < 5 ? 700 : 1500));
    const p = await fetch(op, { headers: await authHeaders() });
    if (!p.ok) throw new Error(`Azure ${p.status}: ${await errText(p)}`);
    const j = await p.json();
    if (j.status === "succeeded") return mapResult(j.analyzeResult);
    if (j.status === "failed") throw new Error("Azure: " + (j.error?.message || "analysis failed"));
  }
  throw new Error("Azure: timeout");
}

async function errText(r) {
  try { const j = await r.json(); return j.error?.message || j.error?.code || r.statusText; } catch { return r.statusText; }
}

const DOCTYPE_CAT = { hotel: "hotel", gas: "ground", parking: "ground", transportation: "ground", retailmeal: "meals", meal: "meals" };

function mapResult(res) {
  const doc = res?.documents?.[0];
  const f = doc?.fields || {};
  const total = f.Total?.valueCurrency;
  const sub = (doc?.docType || "").split(".")[1]?.toLowerCase();
  return {
    text: res?.content || "",
    merchant: f.MerchantName?.valueString || f.MerchantName?.content || "",
    date: f.TransactionDate?.valueDate || "",
    amount: total?.amount ?? f.Total?.valueNumber ?? null,
    currency: normCur(total?.currencyCode),
    categoryHint: DOCTYPE_CAT[sub] || null,
    confidence: f.Total?.confidence != null ? Math.round(f.Total.confidence * 100) : (doc?.confidence != null ? Math.round(doc.confidence * 100) : null)
  };
}
const normCur = c => !c ? null : c === "ILS" ? "NIS" : c;
