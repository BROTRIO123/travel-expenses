// Storage backends. Both expose the same interface:
//   init() -> { user: {name, email} | null }
//   listTrips(), getTrip(id), saveTrip(trip), deleteTrip(trip)
//   putFile(trip, name, blob) -> ref, getFile(trip, ref) -> Blob, renameFile(trip, ref, name) -> ref, deleteFile(trip, ref)
//   share(trip, emails), folderUrl(trip)
import { tripFolderName, mergeTrips, receiptFileName } from "./model.js";

/* ---------------- Local (IndexedDB) : demo mode, nothing leaves the browser ---------------- */
export class LocalStore {
  constructor() { this.kind = "local"; }
  async init() {
    this.db = await new Promise((res, rej) => {
      const r = indexedDB.open("travel-expenses", 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore("trips", { keyPath: "id" });
        r.result.createObjectStore("files");
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return { user: null };
  }
  _tx(store, mode, fn) {
    return new Promise((res, rej) => {
      const tx = this.db.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      tx.oncomplete = () => res(req?.result);
      tx.onerror = () => rej(tx.error);
    });
  }
  listTrips() { return this._tx("trips", "readonly", s => s.getAll()); }
  getTrip(id) { return this._tx("trips", "readonly", s => s.get(id)); }
  async saveTrip(trip) { trip.updatedAt = new Date().toISOString(); await this._tx("trips", "readwrite", s => s.put(structuredClone(trip))); }
  async deleteTrip(trip) {
    for (const e of trip.expenses) if (e.file) await this.deleteFile(trip, e.file.ref);
    await this._tx("trips", "readwrite", s => s.delete(trip.id));
  }
  async putFile(trip, name, blob) {
    const ref = `${trip.id}/${name}`;
    await this._tx("files", "readwrite", s => s.put(blob, ref));
    return ref;
  }
  getFile(trip, ref) { return this._tx("files", "readonly", s => s.get(ref)); }
  async renameFile(trip, ref, name) {
    const blob = await this.getFile(trip, ref);
    await this._tx("files", "readwrite", s => s.delete(ref));
    return this.putFile(trip, name, blob);
  }
  deleteFile(trip, ref) { return this._tx("files", "readwrite", s => s.delete(ref)); }
  async moveFile(fromTrip, toTrip, ref, name) {
    const blob = await this.getFile(fromTrip, ref);
    const newRef = await this.putFile(toTrip, name, blob);
    await this.deleteFile(fromTrip, ref);
    return newRef;
  }
  async listFiles(trip) {
    const keys = await this._tx("files", "readonly", s => s.getAllKeys());
    return keys.filter(k => String(k).startsWith(trip.id + "/")).map(k => ({ id: k, name: String(k).slice(trip.id.length + 1) }));
  }
  async share() { throw new Error("שיתוף זמין רק במצב מחובר ל-Microsoft 365"); }
  folderUrl() { return null; }
}

/* ---------------- Microsoft Graph : OneDrive or SharePoint library ---------------- */
const GRAPH = "https://graph.microsoft.com/v1.0";

export class GraphStore {
  constructor(cfg) {
    this.kind = "graph";
    this.cfg = cfg;
    this.scopes = cfg.storage === "sharepoint" ? ["User.Read", "Files.ReadWrite.All"] : ["User.Read", "Files.ReadWrite"];
  }

  async init() {
    const base = location.origin + location.pathname.replace(/[^/]*$/, "");
    this.msal = new msal.PublicClientApplication({
      auth: {
        clientId: this.cfg.clientId,
        authority: `https://login.microsoftonline.com/${this.cfg.tenantId || "organizations"}`,
        redirectUri: base + "auth.html",
        postLogoutRedirectUri: base
      },
      cache: { cacheLocation: "localStorage" }
    });
    await this.msal.initialize();
    const resp = await this.msal.handleRedirectPromise();
    if (resp?.account) this.msal.setActiveAccount(resp.account);
    let acc = this.msal.getActiveAccount() || this.msal.getAllAccounts()[0];
    if (!acc) return { user: null, needsLogin: true };
    this.msal.setActiveAccount(acc);
    this.account = acc;
    this.drive = this.cfg.storage === "sharepoint" ? `/drives/${this.cfg.driveId}` : "/me/drive";
    this.root = this.cfg.rootFolder || "Travel Expenses";
    return { user: { name: acc.name, email: acc.username } };
  }

  login() { return this.msal.loginRedirect({ scopes: this.scopes, prompt: "select_account" }); }
  logout() { return this.msal.logoutRedirect({ account: this.account }); }

  async token(scopes = this.scopes) {
    try {
      return (await this.msal.acquireTokenSilent({ scopes, account: this.account })).accessToken;
    } catch (e) {
      if (e instanceof msal.InteractionRequiredAuthError) { await this.msal.acquireTokenRedirect({ scopes }); }
      throw e;
    }
  }

  async api(path, opts = {}) {
    const t = await this.token();
    const headers = { Authorization: `Bearer ${t}`, ...(opts.headers || {}) };
    if (opts.json !== undefined) { headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(opts.json); }
    for (let attempt = 0; attempt < 4; attempt++) {
      // no-store: never let the browser answer from its own cache, the other device may have changed the file
      const r = await fetch(path.startsWith("http") ? path : GRAPH + path, { method: opts.method || "GET", headers, body: opts.body, cache: "no-store" });
      if (r.status === 412 && opts.allow412) return null;
      if (r.status === 429 || r.status === 503) { await new Promise(s => setTimeout(s, (+r.headers.get("Retry-After") || 2) * 1000)); continue; }
      if (r.status === 404 && opts.allow404) return null;
      if (!r.ok) {
        let msg = `${r.status}`;
        try { const j = await r.json(); msg += ` ${j.error?.code}: ${j.error?.message}`; } catch {}
        throw new Error("Microsoft Graph: " + msg);
      }
      if (opts.raw) return r;
      return r.status === 204 ? null : r.json();
    }
    throw new Error("Microsoft Graph: too many retries");
  }

  enc(p) { return p.split("/").map(encodeURIComponent).join("/"); }

  async rootFolder() {
    if (this._rootId) return this._rootId;
    let it = await this.api(`${this.drive}/root:/${this.enc(this.root)}`, { allow404: true });
    if (!it) it = await this.api(`${this.drive}/root/children`, { method: "POST", json: { name: this.root, folder: {}, "@microsoft.graph.conflictBehavior": "fail" } });
    return (this._rootId = it.id);
  }

  async tripFolder(trip) {
    if (trip.storage?.folderId) return trip.storage.folderId;
    const rootId = await this.rootFolder();
    const it = await this.api(`${this.drive}/items/${rootId}/children`, { method: "POST", json: { name: tripFolderName(trip), folder: {}, "@microsoft.graph.conflictBehavior": "rename" } });
    trip.storage = { folderId: it.id, webUrl: it.webUrl };
    return it.id;
  }

  async listTrips() {
    const rootId = await this.rootFolder();
    const kids = [];
    let next = `${this.drive}/items/${rootId}/children?$select=id,name,folder,webUrl&$top=200`;
    while (next) { const p = await this.api(next); kids.push(...p.value); next = p["@odata.nextLink"]; }
    const folders = kids.filter(k => k.folder);
    const trips = await Promise.all(folders.map(async f => {
      const r = await this.api(`${this.drive}/items/${f.id}:/trip.json:/content`, { raw: true, allow404: true });
      if (!r) return null;
      const t = await r.json();
      t.storage = { folderId: f.id, webUrl: f.webUrl };
      return t;
    }));
    return trips.filter(Boolean);
  }

  async getTrip(id) {
    return (await this.listTrips()).find(t => t.id === id) || null;
  }

  // Reads the stored trip.json with its version tag, or null if it does not exist yet.
  async readTrip(fid) {
    const it = await this.api(`${this.drive}/items/${fid}:/trip.json`, { allow404: true });
    if (!it) return null;
    const r = await this.api(`${this.drive}/items/${it.id}/content`, { raw: true });
    return { data: await r.json(), eTag: it.eTag };
  }

  // Read, merge, write. If the other device writes in between, If-Match fails (412) and we merge again.
  async saveTrip(trip) {
    const fid = await this.tripFolder(trip);
    const fileNames = new Map();      // receipts whose number changed: id -> name of the file in OneDrive now
    for (let attempt = 0; attempt < 5; attempt++) {
      const remote = await this.readTrip(fid);
      if (remote) {
        const { merged, renumbered } = mergeTrips(trip, remote.data);
        const keepStorage = trip.storage;
        for (const k of Object.keys(trip)) delete trip[k];
        Object.assign(trip, merged, { storage: keepStorage });
        for (const e of renumbered) if (e.file) {
          if (!fileNames.has(e.id)) fileNames.set(e.id, e.file.name);
          e.file.name = receiptFileName(e, e.file.name.split(".").pop());
        }
      }
      trip.updatedAt = new Date().toISOString();
      const { storage, ...data } = trip;
      const headers = { "Content-Type": "application/json", ...(remote ? { "If-Match": remote.eTag } : {}) };
      const ok = await this.api(`${this.drive}/items/${fid}:/trip.json:/content`, { method: "PUT", headers, body: JSON.stringify(data, null, 2), allow412: true });
      if (ok) {
        // rename the files only once the new numbers are stored (OneDrive keeps the item id on rename)
        for (const e of trip.expenses) if (e.file && fileNames.has(e.id) && fileNames.get(e.id) !== e.file.name)
          await this.renameFile(trip, e.file.ref, e.file.name).catch(err => console.warn("rename", err));
        return;
      }
    }
    throw new Error("השמירה נכשלה: הנסיעה משתנה במקביל ממכשיר אחר. רענן ונסה שוב.");
  }

  // Move a receipt into another trip's folder (OneDrive keeps the item id)
  async moveFile(fromTrip, toTrip, ref, name) {
    const fid = await this.tripFolder(toTrip);
    const it = await this.api(`${this.drive}/items/${ref}`, { method: "PATCH", json: { parentReference: { id: fid }, name, "@microsoft.graph.conflictBehavior": "rename" } });
    return it.id;
  }

  // Files in the trip folder (used to find receipts that are in the folder but not in the report)
  async listFiles(trip) {
    if (!trip.storage?.folderId) return [];
    const out = [];
    let next = `${this.drive}/items/${trip.storage.folderId}/children?$select=id,name,size,file&$top=200`;
    while (next) { const p = await this.api(next); out.push(...p.value.filter(x => x.file)); next = p["@odata.nextLink"]; }
    return out;
  }

  async deleteTrip(trip) {
    if (trip.storage?.folderId) await this.api(`${this.drive}/items/${trip.storage.folderId}`, { method: "DELETE" });
  }

  async putFile(trip, name, blob, replaceRef) {
    const fid = await this.tripFolder(trip);
    const conflict = "rename";
    if (blob.size < 4 * 1024 * 1024) {
      const it = await this.api(`${this.drive}/items/${fid}:/${encodeURIComponent(name)}:/content?@microsoft.graph.conflictBehavior=${conflict}`,
        { method: "PUT", headers: { "Content-Type": blob.type || "application/octet-stream" }, body: blob });
      return it.id;
    }
    // large file: upload session in 5 MiB chunks (multiple of 320 KiB)
    const s = await this.api(`${this.drive}/items/${fid}:/${encodeURIComponent(name)}:/createUploadSession`, { method: "POST", json: { item: { "@microsoft.graph.conflictBehavior": conflict } } });
    const chunk = 320 * 1024 * 16;
    let res;
    for (let start = 0; start < blob.size; start += chunk) {
      const end = Math.min(start + chunk, blob.size);
      res = await fetch(s.uploadUrl, { method: "PUT", headers: { "Content-Range": `bytes ${start}-${end - 1}/${blob.size}` }, body: blob.slice(start, end) });
      if (!res.ok && res.status !== 202) throw new Error("העלאת קובץ נכשלה: " + res.status);
    }
    return (await res.json()).id;
  }

  async getFile(trip, ref) {
    // The pre-authenticated download link is not always returned when $select is used, so ask for the full item.
    const it = await this.api(`${this.drive}/items/${ref}`);
    const url = it["@microsoft.graph.downloadUrl"];
    const r = url ? await fetch(url) : await this.api(`${this.drive}/items/${ref}/content`, { raw: true });
    if (!r.ok) throw new Error(`הורדת הקובץ נכשלה (${r.status})`);
    const blob = await r.blob();
    // OneDrive may answer with a generic content type; set the real one from the file so images and PDFs render
    const mime = it.file?.mimeType || (/\.pdf$/i.test(it.name) ? "application/pdf" : /\.jpe?g$/i.test(it.name) ? "image/jpeg" : blob.type);
    return blob.type === mime ? blob : new Blob([blob], { type: mime });
  }

  async renameFile(trip, ref, name) {
    const it = await this.api(`${this.drive}/items/${ref}`, { method: "PATCH", json: { name, "@microsoft.graph.conflictBehavior": "rename" } });
    return it.id;
  }

  deleteFile(trip, ref) { return this.api(`${this.drive}/items/${ref}`, { method: "DELETE", allow404: true }); }

  async share(trip, emails) {
    const fid = await this.tripFolder(trip);
    await this.api(`${this.drive}/items/${fid}/invite`, {
      method: "POST",
      json: {
        recipients: emails.map(email => ({ email })),
        roles: ["read"], requireSignIn: true, sendInvitation: true,
        message: `דו"ח הוצאות נסיעה הוגש: ${trip.name} (${trip.employee})`
      }
    });
  }

  folderUrl(trip) { return trip.storage?.webUrl || null; }
}
