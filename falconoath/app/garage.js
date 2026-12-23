/* FalconOath - cars and FORScan scans (step 2). Loaded after app.js and
   uses its helpers (esc, dAU, route, render, DB, LS...).

   The car is the central record: scans attach to a car, including other
   people's cars and cars from ads. Cars and scans made on this device go
   in the OUTBOX (IndexedDB) and are shown straight away, marked "not yet on
   the laptop". sync() sends them to the laptop's inbox; the laptop checks
   and applies them, and the next data copy says what became of each
   (snap.applied), which clears it from the outbox. */
"use strict";
const KINDS = [["mine", "Mine"], ["other", "Someone else's"], ["ad", "From an ad"]];
const CAR_MODELS = [["AU", "AU"], ["BA", "BA"], ["BF", "BF"], ["FG", "FG"], ["FGX", "FG X"], ["", "Not sure"]];
const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;
const MAX_SCAN = 256 * 1024;
const BIG = ["manual", "log"];      // outbox kinds whose file goes up in pieces first (manuals.js, pumpUploads)

/* ------------------------------------------------------------ outbox */
let OUTBOX = [];
async function outboxLoad() {
  try { const o = await FO_IDB.get("outbox"); OUTBOX = Array.isArray(o) ? o : []; } catch (e) { OUTBOX = []; }
  GARAGE.cache = null;
}
async function outboxSave() { GARAGE.cache = null; await FO_IDB.put("outbox", OUTBOX); }
function uuid() {
  if (self.crypto && crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
  const h = Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
async function outboxAdd(items) {
  const now = new Date().toISOString();
  items.forEach(i => OUTBOX.push(Object.assign({ created: now, sent: null, result: null, detail: "" }, i)));
  await outboxSave();
}
/* the laptop's verdicts, from a data copy: settled items leave the outbox;
   rejected ones stay (with the reason) until dismissed. Returns messages. */
async function outboxSettle(snap) {
  const res = new Map((snap.applied || []).map(a => [a[0], a]));
  const notes = [];
  let changed = false;
  OUTBOX = OUTBOX.filter(o => {
    const a = res.get(o.id);
    if (!a) return true;
    if (a[1] === "rejected") {
      if (o.result !== "rejected") { o.result = "rejected"; o.detail = a[2]; changed = true;
        notes.push(`The laptop refused a ${o.kind}: ${a[2]}`); }
      return true;
    }
    changed = true;
    if (a[1] === "duplicate" && o.kind === "scan") notes.push("That scan was already on the laptop");
    if (o.kind === "manual") notes.push(a[1] === "duplicate" ? `${o.data.file_name} was already in the library` : `${o.data.file_name} is on the laptop; searchable once it's read`);
    if (o.kind === "log" && a[1] === "duplicate") notes.push("That log was already on the laptop");
    if (BIG.includes(o.kind)) FO_IDB.del("upl:" + o.data.upload_id).catch(() => {});   // the laptop has it: free this device's copy
    return false;
  });
  if (changed) await outboxSave();
  return notes;
}
/* send what hasn't been settled (resending is safe: the laptop applies an
   item once). Returns how many went. Throws on no connection. */
async function outboxSend(headers) {
  // not yet sent, or sent a while ago with no answer (the laptop may have been off)
  // (a manual or log goes only once its file is all on the laptop: manuals.js, pumpUploads)
  const todo = OUTBOX.filter(o => !o.result && !(BIG.includes(o.kind) && !o.uploaded)
    && (!o.sent || Date.now() - Date.parse(o.sent) > 120000));
  let n = 0;
  for (let i = 0; i < todo.length; i += 20) {
    const chunk = todo.slice(i, i + 20);
    const r = await fetch("/api/inbox", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, headers),
      body: JSON.stringify({ items: chunk.map(o => ({ id: o.id, kind: o.kind, data: o.data, created: o.created })) }),
      cache: "no-store", signal: withTimeout(30000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) { SYNC.sendError = j.error || "the laptop answered " + r.status; break; }
    SYNC.sendError = null;
    const now = new Date().toISOString();
    chunk.forEach(o => { o.sent = now; });
    n += chunk.length;
  }
  if (n) await outboxSave();
  return n;
}

/* ------------------------------------------------------------ the garage */
const GARAGE = { cache: null };
function garage() {
  if (GARAGE.cache) return GARAGE.cache;
  const snap = DB ? DB.snap : {}, cars = new Map(), scans = new Map(), logs = new Map();
  (snap.cars || []).forEach(c => cars.set(c.id, Object.assign({}, c, { pending: false })));
  (snap.scans || []).forEach(s => scans.set(s.id, Object.assign({}, s, { pending: false })));
  (snap.logs || []).forEach(l => logs.set(l.id, Object.assign({}, l, { pending: false })));
  OUTBOX.forEach(o => {
    const extra = { pending: true, rejected: o.result === "rejected", detail: o.detail, sent: o.sent };
    if (o.kind === "car" && o.data.id) { const c = cars.get(o.data.id); if (c) cars.set(c.id, Object.assign({}, c, o.data, extra)); }   // a change to a car
    else if (o.kind === "car" && !cars.has(o.id)) cars.set(o.id, Object.assign({ id: o.id, created_at: o.created }, o.data, extra));
    if (o.kind === "scan" && !scans.has(o.id)) scans.set(o.id, Object.assign({ id: o.id, imported_at: o.created }, o.data, extra));
    if (o.kind === "log" && !logs.has(o.id)) logs.set(o.id, Object.assign({ id: o.id, imported_at: o.created }, o.data, extra));
  });
  // a car chosen on this device for a log or scan, before the laptop has it
  OUTBOX.forEach(o => {
    if (o.kind !== "attach" || o.result) return;
    const m = o.data.what === "log" ? logs : scans, x = m.get(o.data.id);
    if (x) m.set(x.id, Object.assign({}, x, { car_id: o.data.car_id, moving: true }));
  });
  const applied = new Map((snap.applied || []).map(a => [a[0], a]));
  GARAGE.cache = { cars, scans, logs, applied, parsed: new Map(), codes: null };
  return GARAGE.cache;
}
function parsedScan(s) {
  const g = garage();
  if (!g.parsed.has(s.id)) g.parsed.set(s.id, FO_FORSCAN.parse(s.text || ""));
  return g.parsed.get(s.id);
}
const scanWhen = s => s.scanned_on || String(s.imported_at || "").slice(0, 10);
function scansOf(carId) {
  return Array.from(garage().scans.values()).filter(s => (s.car_id || null) === carId)
    .sort((a, b) => scanWhen(b).localeCompare(scanWhen(a)));
}
function carName(c) {
  if (!c) return "No car";
  return c.nickname || [c.year, c.model ? modelName(c.model) : ""].filter(Boolean).join(" ") || "Unnamed car";
}
const kindName = k => (KINDS.find(x => x[0] === k) || ["", ""])[1];
/* every scan a code turns up in: code -> [{scan, fault}] */
function codeSightings(code) {
  const g = garage();
  if (!g.codes) {
    g.codes = new Map();
    g.scans.forEach(s => parsedScan(s).faults.forEach(f => {
      if (!g.codes.has(f.code)) g.codes.set(f.code, []);
      g.codes.get(f.code).push({ scan: s, fault: f });
    }));
  }
  return (g.codes.get(code) || []).slice().sort((a, b) => scanWhen(b.scan).localeCompare(scanWhen(a.scan)));
}
const stateChip = d => d.state === "active" ? '<span class="chip bad">Active at the scan</span>'
  : d.state === "pending" ? '<span class="chip warn">Pending</span>' : '<span class="chip">Stored, not active</span>';
function countChips(p) {
  if (!p.counts.modules) return '<span class="chip warn">Not a DTC report</span>';
  if (!p.counts.faults) return '<span class="chip good">No faults</span>';
  return (p.counts.active ? `<span class="chip bad">${p.counts.active} active</span> ` : "")
    + (p.counts.stored ? `<span class="chip">${p.counts.stored} stored</span>` : "");
}
function pendingBadge(x) {
  return x.rejected ? ' <span class="badge alt">Refused by the laptop</span>'
    : x.pending ? ` <span class="badge alt">${x.sent ? "Sent, not applied yet" : "Not on the laptop yet"}</span>` : "";
}

/* ------------------------------------------------------------ car form */
const blankCar = () => ({ nickname: "", model: LS.get("model") && LS.get("model") !== "ALL" ? LS.get("model") : "", year: "", vin: "", kind: "mine", notes: "" });
function carFieldsHtml(v) {
  return `<label class="field"><span>Name</span><input id="nc-nick" maxlength="60" value="${esc(v.nickname)}" placeholder="e.g. My FG, a mate's BA"></label>
    <div class="field"><span>Model</span><div class="seg">${CAR_MODELS.map(([k, l]) =>
      `<button type="button" data-ncmodel="${k}" class="${v.model === k ? "on" : ""}">${l}</button>`).join("")}</div></div>
    <div class="row2"><label class="field"><span>Year</span><input id="nc-year" inputmode="numeric" maxlength="4" value="${esc(v.year)}" placeholder="2010"></label>
    <label class="field"><span>VIN <i class="faint">(optional)</i></span><input id="nc-vin" maxlength="17" autocapitalize="characters" value="${esc(v.vin)}" placeholder="6FPAAAJGxxxxxxxxx"></label></div>
    <div class="field"><span>Whose</span><div class="seg">${KINDS.map(([k, l]) =>
      `<button type="button" data-nckind="${k}" class="${v.kind === k ? "on" : ""}">${l}</button>`).join("")}</div></div>
    <div id="nc-msg" class="note bad"></div>`;
}
function wireCarFields(v) {
  const seg = (attr, key) => document.querySelectorAll(`[data-${attr}]`).forEach(b => b.onclick = () => {
    v[key] = b.dataset[attr === "ncmodel" ? "ncmodel" : "nckind"];
    document.querySelectorAll(`[data-${attr}]`).forEach(x => x.classList.toggle("on", x === b));
  });
  seg("ncmodel", "model"); seg("nckind", "kind");
  [["nc-nick", "nickname"], ["nc-year", "year"], ["nc-vin", "vin"]].forEach(([id, k]) => {
    if ($(id)) $(id).oninput = () => { v[k] = $(id).value; if ($("nc-msg")) $("nc-msg").textContent = ""; };
  });
}
/* the same checks the laptop makes, so a problem shows now, not later */
function carProblem(v) {
  const vin = String(v.vin || "").toUpperCase().replace(/\s/g, "");
  if (vin && !VIN_RE.test(vin)) return "The VIN is 17 letters and numbers, with no I, O or Q.";
  if (vin) for (const c of garage().cars.values()) if ((c.vin || "") === vin) return `That VIN is already on ${carName(c)}.`;
  if (v.year !== "" && v.year != null && !(+v.year >= 1990 && +v.year <= 2030)) return "The year looks wrong.";
  return null;
}
function carData(v) {
  return { nickname: String(v.nickname || "").trim(), model: v.model || null, year: v.year === "" ? null : +v.year,
           vin: String(v.vin || "").toUpperCase().replace(/\s/g, "") || null, kind: v.kind || "mine", notes: String(v.notes || "").trim() };
}
const NEWCAR = { v: blankCar() };
route("/newcar", { tab: "cars", back: true, title: () => "Add a car" }, () =>
  `<div class="card"><h2>Add a car</h2><p class="sub">Yours, a mate's, or one from an ad. Scans and (later) prices attach to it.</p>
    ${carFieldsHtml(NEWCAR.v)}<button class="btn primary block" id="nc-save" style="margin-top:12px">Save car</button></div>`);
ROUTES["/newcar"].after = () => {
  wireCarFields(NEWCAR.v);
  $("nc-save").onclick = async () => {
    const p = carProblem(NEWCAR.v);
    if (p) { $("nc-msg").textContent = p; return; }
    const id = uuid();
    await outboxAdd([{ id, kind: "car", data: carData(NEWCAR.v) }]);
    NEWCAR.v = blankCar(); LS.set("lastCar", id);
    location.hash = "#/car/" + id; sync(false);
  };
};

/* ------------------------------------------------------------ cars */
route("/cars", { tab: "cars", title: () => "Cars" }, () => {
  const g = garage(), cars = Array.from(g.cars.values()).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const loose = scansOf(null), looseLogs = logsOf(null);
  let h = `<div class="card"><div class="spread"><h2>Cars</h2><span class="faint">${cars.length}</span></div>
    <div class="row" style="gap:8px;margin-top:8px"><a class="btn primary" style="flex:1" href="#/upload">Add a FORScan file</a><a class="btn" href="#/newcar">Add a car</a></div></div>`;
  if (!cars.length && !loose.length && !looseLogs.length) return h + `<div class="card"><p class="sub">No cars yet. Add a FORScan scan or log and make its car as you go, or add a car first.</p></div>`;
  h += `<div class="card"><ul class="list">${cars.map(c => {
    const ss = scansOf(c.id), ls = logsOf(c.id), last = [ss[0] && scanWhen(ss[0]), ls[0] && logWhen(ls[0])].filter(Boolean).sort().pop();
    return `<li><a href="#/car/${enc(c.id)}"><span class="d"><b>${esc(carName(c))}</b>${pendingBadge(c)}
      <small>${[c.model ? modelName(c.model) : "", c.year, kindName(c.kind), c.vin ? "VIN …" + esc(c.vin.slice(-6)) : ""].filter(Boolean).join(" · ")}</small></span>
      <span class="faint" style="font-size:13px;text-align:right">${plural(ss.length, "scan")}${ls.length ? " · " + plural(ls.length, "log") : ""}${last ? `<br>${dAU(last)}` : ""}</span>${CHEV}</a></li>`;
  }).join("")}${loose.length || looseLogs.length ? `<li><a href="#/car/none"><span class="d"><b>Without a car yet</b><small>${
    [loose.length ? plural(loose.length, "scan") : "", looseLogs.length ? plural(looseLogs.length, "log") + " (from FORScan's folder)" : ""].filter(Boolean).join(" · ")
  }</small></span>${looseLogs.length ? '<span class="chip warn">Choose a car</span>' : ""}${CHEV}</a></li>` : ""}</ul></div>`;
  return h;
});
route("/car", { tab: "cars", back: true, title: r => r.arg === "none" ? "Without a car yet" : carName(garage().cars.get(r.arg)) }, r => {
  const none = r.arg === "none", c = none ? null : garage().cars.get(r.arg);
  if (!none && !c) return `<div class="card"><h2>Car not found</h2><p class="sub">It may not have reached this device yet.</p><a class="btn" href="#/cars">All cars</a></div>`;
  const ss = scansOf(none ? null : c.id);
  let h = `<div class="card">`;
  if (none) h += `<h2>Without a car yet</h2><p class="sub">Imported on the laptop, or picked up from FORScan's folder, without a car. Choose one for each below.</p>`;
  else h += `<div class="spread"><h2 style="font-size:19px">${esc(carName(c))}</h2><span class="badge">${esc(kindName(c.kind))}</span></div>${pendingBadge(c)}
    ${c.rejected ? `<p class="note bad">${esc(c.detail)}</p>` : ""}
    <table class="tbl" style="margin-top:8px"><tr><td>Model</td><td>${c.model ? esc(modelName(c.model)) : "Not sure"}</td></tr>
    <tr><td>Year</td><td>${c.year ? esc(c.year) : "–"}</td></tr><tr><td>VIN</td><td style="font-family:ui-monospace,Consolas,monospace">${c.vin ? esc(c.vin) : "–"}</td></tr>
    ${c.notes ? `<tr><td>Notes</td><td>${esc(c.notes)}</td></tr>` : ""}</table>${priceLineHtml(c.model)}`;
  h += `${none ? "" : `<a class="btn primary block" style="margin-top:12px" href="#/upload?car=${enc(c.id)}">Add a FORScan scan or log</a>`}</div>`;
  if (!none) h += factoryCardHtml(c);           // step 7: factory.js
  if (!none) h += serviceSheetHtml(c);          // the built-in specs that fit it (factory.js)
  h += `<div class="card"><h2>Fault scans</h2>${ss.length ? `<ul class="list">${ss.map(s => {
    const p = parsedScan(s);
    return `<li><a href="#/scan/${enc(s.id)}"><span class="d"><b>${dAU(scanWhen(s))}</b>${pendingBadge(s)}
      <small>${esc(s.file_name || "")}${p.counts.modules ? ` · ${p.counts.modules} modules read` : ""}</small></span>
      <span style="text-align:right">${countChips(p)}</span>${CHEV}</a></li>`;
  }).join("")}</ul>` : `<p class="sub">No scans yet.</p>`}</div>`;
  h += logsCardHtml(logsOf(none ? null : c.id), none);
  return h;
});
ROUTES["/car"].after = r => { wireAssign(); wireFactory(r.arg); const d = $("svc"); if (d) d.ontoggle = () => LS.set("svc.open", d.open ? "1" : "0"); };
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

/* ------------------------------------------------------------ upload */
const UP = { kind: "scan", name: "", text: "", parsed: null, log: null, error: "", date: "", note: "", car: null, newCar: blankCar(), dupOf: null };
function upReset() { Object.assign(UP, { kind: "scan", name: "", text: "", parsed: null, log: null, error: "", date: "", note: "", dupOf: null, newCar: blankCar() }); }
const MAX_LOG = 100 * 1024 * 1024;
const isoDay = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
async function upTake(file) {
  upReset();
  UP.name = file.name;
  const head = await file.slice(0, 64).text().catch(() => "");
  if (/^\ufeff?time\(ms\);/i.test(head)) return upTakeLog(file);
  if (file.size > MAX_SCAN) { UP.error = "That file is over 256 KB. FORScan's DTC report is usually 5-15 KB: is it the right file?"; return; }
  let text = "";
  try { text = await file.text(); } catch (e) { UP.error = "Couldn't read that file."; return; }
  const p = FO_FORSCAN.parse(text);
  if (!p.modules.length) {
    UP.error = "This isn't a FORScan DTC report (no ===MODULE DTC ...=== blocks) or live-data log (time(ms);... columns). In FORScan, Save from the DTC tab, or save a log from the Live data tab.";
    return;
  }
  UP.text = text; UP.parsed = p; UP.date = isoDay(new Date(file.lastModified || Date.now()));
  for (const s of garage().scans.values()) if (s.text && FO_FORSCAN.sameReport(s.text, text)) { UP.dupOf = s.id; break; }
}
/* a live-data log: read it, show what's in it, spot one that's already in */
async function upTakeLog(file) {
  UP.kind = "log";
  if (file.size > MAX_LOG) { UP.error = "That log is over 100 MB."; return; }
  let text = "";
  try { text = FO_LOG.norm(await file.text()); } catch (e) { UP.error = "Couldn't read that file."; return; }
  const L = FO_LOG.parse(text);
  if (!L || !L.rows) { UP.error = "That log has no rows."; return; }
  UP.text = text; UP.log = L; UP.date = isoDay(new Date(file.lastModified || Date.now()));
  try {
    const sha = await sha256hex(text);
    for (const l of garage().logs.values()) if (l.sha256 === sha) { UP.dupOf = l.id; break; }
  } catch (e) {}
}
async function sha256hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, "0")).join("");
}
route("/upload", { tab: "home", back: true, title: () => "Add a FORScan file" }, r => {
  const g = garage();
  if (r.q.car && g.cars.has(r.q.car)) UP.car = r.q.car;
  if (UP.car == null) UP.car = g.cars.has(LS.get("lastCar")) ? LS.get("lastCar") : (g.cars.size ? Array.from(g.cars.keys()).pop() : "new");
  if (UP.car !== "new" && !g.cars.has(UP.car)) UP.car = "new";
  const p = UP.parsed, L = UP.log;
  let h = `<div class="card"><h2>FORScan fault scan or live-data log</h2>
    <p class="sub"><b>Fault scan:</b> FORScan's DTC tab → read the codes → Save → a .txt file.<br>
      <b>Live data:</b> FORScan's Live data tab → record → Save the log → a .csv file.</p>
    <label class="drop" id="drop"><input type="file" id="file" accept=".txt,.csv,text/plain,text/csv">
      <b>${UP.name ? esc(UP.name) : "Choose the .txt or .csv file"}</b><span class="faint">${UP.name ? "tap to choose another" : "or drop it here"}</span></label>
    ${UP.error ? `<p class="note bad">${esc(UP.error)}</p>` : ""}</div>`;
  if (L) {
    const cs = FO_LOG.checks(L);
    h += `<div class="card"><div class="spread"><h2>In this log</h2><span class="faint">${fmtDur(L.duration)} · ${n0(L.rows)} rows</span></div>
      <div class="codes">${L.cols.map(c => `<span class="chip" title="${esc(c.name)}">${esc(c.label)}</span>`).join(" ")}</div>
      ${cs.length ? `<p class="sub" style="margin-top:8px">Health checks: ${verdictCounts(cs)}</p>` : ""}
      ${UP.dupOf ? `<p class="note warn">This log is already in FalconOath. <a href="#/log/${enc(UP.dupOf)}">Open it</a></p>` : ""}</div>`;
  }
  if (p || L) {
    if (p) h += `<div class="card"><div class="spread"><h2>In this report</h2><span>${countChips(p)}</span></div>
      <p class="sub">${p.counts.modules} modules read, ${p.counts.clean} with no faults.</p>
      <div class="codes">${p.faults.map(f => `<span class="chip ${f.decoded.state === "active" ? "bad" : ""}">${esc(f.code)}</span>`).join(" ")}</div>
      ${p.counts.unparsed ? `<p class="note warn">${p.counts.unparsed} block(s) in a form FalconOath doesn't know yet; they're kept and shown as written.</p>` : ""}
      ${UP.dupOf ? `<p class="note warn">This report is already in FalconOath. <a href="#/scan/${enc(UP.dupOf)}">Open it</a></p>` : ""}</div>`;
    const cars = Array.from(g.cars.values());
    h += `<div class="card"><h2>Which car?</h2>
      <select id="up-car" class="text">${cars.map(c => `<option value="${esc(c.id)}"${UP.car === c.id ? " selected" : ""}>${esc(carName(c))}${c.model ? " · " + esc(modelName(c.model)) : ""}</option>`).join("")}
        <option value="new"${UP.car === "new" ? " selected" : ""}>+ A new car</option></select>
      ${UP.car === "new" ? `<div style="margin-top:10px">${carFieldsHtml(UP.newCar)}</div>` : ""}</div>
      <div class="card"><h2>When</h2><label class="field"><span>${L ? "Recorded on" : "Scan date"}</span><input type="date" id="up-date" class="text" value="${esc(UP.date)}"></label>
      <label class="field"><span>Note <i class="faint">(optional)</i></span><textarea id="up-note" class="text" rows="2" maxlength="2000" placeholder="e.g. after the new battery">${esc(UP.note)}</textarea></label>
      <button class="btn primary block" id="up-save" style="margin-top:12px">${L ? "Save log" : "Save scan"}</button>
      <div class="note">${LS.get("token") ? "Saved on this device now, and sent to the laptop on the next sync." : "Saved on this device. It goes to the laptop once this device is paired (Settings)."}</div></div>`;
  }
  return h;
});
ROUTES["/upload"].after = () => {
  const take = async file => { if (!file) return; await upTake(file); render(true); };
  $("file").onchange = e => take(e.target.files[0]);
  const drop = $("drop");
  drop.ondragover = e => { e.preventDefault(); drop.classList.add("over"); };
  drop.ondragleave = () => drop.classList.remove("over");
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove("over"); take(e.dataTransfer.files[0]); };
  if (!UP.parsed && !UP.log) return;
  $("up-car").onchange = e => { UP.car = e.target.value; render(true); };
  if (UP.car === "new") wireCarFields(UP.newCar);
  $("up-date").oninput = e => { UP.date = e.target.value; };
  $("up-note").oninput = e => { UP.note = e.target.value; };
  $("up-save").onclick = async () => {
    const items = [];
    let carId = UP.car;
    if (carId === "new") {
      const prob = carProblem(UP.newCar);
      if (prob) { $("nc-msg").textContent = prob; $("nc-msg").scrollIntoView({ block: "center" }); return; }
      carId = uuid();
      items.push({ id: carId, kind: "car", data: carData(UP.newCar) });
    }
    const sid = uuid();
    if (UP.kind === "log") {
      // gzipped on this device (a fifth of the size), kept here until the laptop has all of it
      const upload_id = uuid();
      let gz;
      try {
        gz = await new Response(new Blob([UP.text]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
        await FO_IDB.put("upl:" + upload_id, gz);
      } catch (e) { UP.error = "This device couldn't store the log (out of space, or too old a browser)."; render(true); return; }
      items.push({ id: sid, kind: "log", uploaded: null, data: { upload_id, size: gz.size, file_name: UP.name, car_id: carId,
        recorded_on: UP.date || null, note: UP.note.trim(), rows: UP.log.rows, duration_ms: Math.round(UP.log.duration * 1000),
        pids: UP.log.cols.map(c => c.name), sha256: await sha256hex(UP.text).catch(() => null) } });
    } else items.push({ id: sid, kind: "scan", data: { text: UP.text, file_name: UP.name, car_id: carId, scanned_on: UP.date || null, note: UP.note.trim() } });
    await outboxAdd(items);
    const kind = UP.kind;
    LS.set("lastCar", carId); upReset(); UP.car = null;
    location.hash = (kind === "log" ? "#/log/" : "#/scan/") + sid;
    toast(kind === "log" ? "Log saved" : "Scan saved");
    if (kind === "log") pumpUploads();
    sync(false);
  };
};

/* ------------------------------------------------------------ one scan */
function notesText(f) {
  // FORScan repeats the title under "Diagnostic Trouble Code details"; drop that
  return String(f.notes || "").split("\n").map(s => s.trim()).filter(s => s && s !== "Diagnostic Trouble Code details" && s !== f.title).join("\n");
}
function explainHtml(f, carModel) {
  if (!DB) return `<p class="note">The fault code list arrives with the first sync from the laptop.</p>`;
  const L = FO_DTC.lookup(DB, f.code, carModel || "ALL"), rows = L.rows.length ? L.rows : L.others;
  if (!rows.length) return `<p class="note">Not in the fault code list.</p>`;
  const from = L.rows.length ? (L.fallback ? `from ${L.viaModel} data` : carModel ? modelName(carModel) + " list" : rows.map(x => x.model).filter((x, i, a) => a.indexOf(x) === i).join(", "))
    : `not in the ${modelName(carModel)} list; ${rows[0].model}'s`;
  return `<div class="explain"><div class="faint" style="font-size:12px">Fault code list · ${esc(from)}</div>${rows.slice(0, 2).map(r =>
    `<div style="margin-top:4px"><b>${esc(r.description)}</b>${SECTS.filter(([k]) => r[k]).map(([k, l]) => `<div class="sect"><h3>${l}</h3><p>${esc(r[k])}</p></div>`).join("")}</div>`).join("")}
    ${rows.length > 2 ? `<a href="#/code/${enc(f.code)}" class="note">${rows.length - 2} more entr${rows.length - 2 === 1 ? "y" : "ies"}</a>` : ""}</div>`;
}
/* ---- the status, in plain words */
const STATE_TEXT = {
  active: ["Active at the scan", "Happening when the scan was taken."],
  pending: ["Pending", "Seen once, not confirmed yet."],
  stored: ["Stored, not active", "Happened before, not at the scan."],
};
const STATE_CLS = { active: "bad", pending: "warn", stored: "" };
const hx = n => n.toString(16).toUpperCase().padStart(2, "0");
const cap = t => t.charAt(0).toUpperCase() + t.slice(1);
const bin8 = n => n.toString(2).padStart(8, "0").replace(/(\d{4})(\d{4})/, "$1 $2");
const LAMP = '<svg class="lamp" viewBox="0 0 24 24" aria-label="Warning lamp"><path d="M12 3l9.5 17h-19zM12 10v4.5M12 17v.5"/></svg>';
/* what the flags add, as short tags: [text, class] */
function statusTags(f) {
  const d = f.decoded, b = d.byte, out = [];
  if (f.format === "uds") {
    if (b & 0x08) out.push(["Confirmed", ""]);
    if (b & 0x02) out.push(["Failed this drive", "warn"]);
    if ((b & 0x20) && d.state !== "active") out.push(["Failed since last clear", ""]);
    if (b & 0x40) out.push(["Self-test not finished this drive", ""]);
    else if (b & 0x10) out.push(["Self-test not finished since clear", ""]);
  } else if (b & 0x10) out.push(["Unknown flag 10", "warn"]);
  out.push(d.lampOn ? ["Lamp on", "bad"] : ["No lamp", ""]);
  return out;
}
function nextStep(f) {
  const d = f.decoded;
  if (d.state === "active") return "Happening now: check this first.";
  if (d.state === "pending") return "Not confirmed yet: drive it, then scan again.";
  if (d.testIncomplete) return "Clear the codes, drive normally, scan again. If it's back, it's real.";
  return "Often history (flat battery, unplugged part, recent work). Clear, drive, scan again.";
}
function flagsTable(bits, byte) {
  return `<table class="flags">${bits.map(([bit, , says]) => `<tr class="${byte & bit ? "on" : ""}"><td><code>${hx(bit)}</code></td><td>${esc(cap(says))}</td><td>${byte & bit ? "Yes" : "No"}</td></tr>`).join("")}</table>`;
}
function byteHtml(f) {
  const d = f.decoded, said = f.statusLines.length ? f.statusLines.map(esc).join("; ") : "nothing";
  let h = `<details class="more"><summary>How this was worked out (status byte ${d.hex})</summary><div class="byte">`;
  if (f.format === "uds") {
    h += `<p>Every fault comes with a <b>status byte</b>: eight yes/no flags the module keeps about it, written as two hex digits. FORScan shows it as <b>Status (-${d.hex})</b>. Here it's <b>${d.hex}</b>, which is <code>${bin8(d.byte)}</code> in binary. Each 1 is a flag that's on:</p>
      ${flagsTable(FO_FORSCAN.UDS_BITS, d.byte)}
      <p class="faint">This module uses the standard layout (ISO 14229).${f.ftb ? ` The <b>${esc(f.ftb)}</b> after the colon in ${esc(f.raw)} is the symptom code, not part of the status.` : ""}</p>`;
  } else {
    const sy = d.byte & 15;
    h += `<p>Every fault comes with a <b>status byte</b>: yes/no flags the module keeps about it, written as two hex digits. This is an older module, which packs <b>two things into one byte</b>. In <b>${d.hex}</b>, the first digit (<b>${d.hex[0]}</b>) is the status and the second (<b>${d.hex[1]}</b>) is the symptom code${sy === 15 ? " (F means none given)" : sy === 0 ? " (0 means none)" : ""}. That's why FORScan shows the status as <b>Status (-${hx(d.status)})</b>.</p>
      ${flagsTable(FO_FORSCAN.PACKED_BITS.map(([bit, says]) => [bit, "", says]), d.byte)}
      <p class="faint">Only 20 and 40 have turned up in real reports so far.</p>`;
  }
  return h + `<p class="faint">FORScan's own words: ${said}. ${d.agrees ? '<span class="good">The byte says the same.</span>'
    : '<span class="warn">The byte reads differently, so FalconOath goes by FORScan\'s words.</span>'}</p></div></details>`;
}
/* one fault: a short row you can read at a glance; tap it for the rest.
   FORScan's notes and the status byte live on the code's page, opened
   with this scan (#/code/P0325?scan=<id>&f=<n>); here, the manual pages. */
function faultHtml(f, carModel, scanId, idx) {
  if (f.unparsed) return `<details class="frow unknown"><summary><span class="fc">${esc(f.raw)}</span><span class="badge">${esc(f.module || "?")}</span>
    <span class="ft">In a form FalconOath doesn't know yet</span></summary><div class="fbody"><pre class="raw">${esc(f.body)}</pre></div></details>`;
  const d = f.decoded;
  return `<details class="frow ${d.state}"><summary>
      <span class="fc">${esc(f.code)}</span><span class="badge">${esc(f.module)}</span>${d.lampOn ? LAMP : ""}
      <span class="ft">${esc(f.title || "")}</span></summary>
    <div class="fbody">
      <div class="tags"><span class="chip ${STATE_CLS[d.state]}">${STATE_TEXT[d.state][0]}</span>${statusTags(f).map(([t, c]) => `<span class="chip ${c}">${esc(t)}</span>`).join("")}</div>
      ${f.symptom ? `<div class="sym"><b>Symptom ${esc(f.symptom.code)}</b> ${esc(f.symptom.text)}</div>` : ""}
      <p class="next">${esc(nextStep(f))}</p>
      ${explainHtml(f, carModel)}
      ${manualLinksHtml(f.code, carModel, 4)}
      ${logHintHtml(f.code, scanId ? (garage().scans.get(scanId) || {}).car_id : null)}
      <div class="flinks"><a href="#/code/${enc(f.code)}${scanId ? `?scan=${enc(scanId)}&f=${idx}` : ""}">All about ${esc(f.code)}</a><span class="faint">${
        f.moduleName ? esc(f.moduleName) + " · " : ""}FORScan's notes and the status byte</span></div></div></details>`;
}
/* the fault a code page was opened from (a scan's fault row), or null */
function scanFault(q) {
  const s = q.scan && garage().scans.get(q.scan);
  if (!s) return null;
  const f = parsedScan(s).faults[+q.f];
  if (!f) return null;
  const c = s.car_id ? garage().cars.get(s.car_id) : null;
  return { s, f, c, carModel: c ? c.model : null };
}
/* "This fault in your scan", for the code page: its status, FORScan's notes
   and how the status byte was read */
function scanFaultCard(x) {
  const f = x.f, d = f.decoded, notes = notesText(f);
  return `<div class="card status ${d.state}"><div class="spread"><h2>This fault in your scan</h2>
      <a class="note" style="margin:0" href="#/scan/${enc(x.s.id)}">${esc(carName(x.c))} · ${dAU(scanWhen(x.s))}</a></div>
    <div class="tags"><span class="chip ${STATE_CLS[d.state]}">${STATE_TEXT[d.state][0]}</span>${statusTags(f).map(([t, c]) => `<span class="chip ${c}">${esc(t)}</span>`).join("")}
      <span class="badge">${esc(f.module)}</span></div>
    <p class="next">${esc(nextStep(f))}</p>
    ${f.symptom ? `<div class="sym"><b>Symptom ${esc(f.symptom.code)}</b> ${esc(f.symptom.text)}</div>` : ""}
    ${notes ? `<div class="sect"><h3>FORScan's notes</h3><p>${esc(notes)}</p></div>` : ""}
    ${logHintHtml(f.code, x.s.car_id)}
    ${byteHtml(f)}</div>`;
}
const ORDERS = [["status", "By status"], ["module", "By module"]];
route("/scan", { tab: "cars", back: true, wide: true, title: () => "Scan" }, r => {
  const g = garage();
  let s = g.scans.get(r.arg);
  if (!s) {                                     // sent as a duplicate: the laptop's own copy
    const a = g.applied.get(r.arg);
    if (a && a[3] && g.scans.has(a[3])) s = g.scans.get(a[3]);
  }
  if (!s) return `<div class="card"><h2>Scan not found</h2><p class="sub">It may not have reached this device yet.</p><a class="btn" href="#/cars">Cars</a></div>`;
  const c = s.car_id ? g.cars.get(s.car_id) : null, p = parsedScan(s), carModel = c ? c.model : null;
  const order = LS.get("scanOrder") === "module" ? "module" : "status";
  const n = k => p.faults.filter(f => f.decoded.state === k).length;
  let h = `<div class="card"><div class="spread"><h2 style="font-size:19px">${dAU(scanWhen(s))}</h2>
      <a class="faint" href="#/car/${enc(c ? c.id : "none")}">${esc(carName(c))}${c && c.model ? " · " + esc(modelName(c.model)) : ""}</a></div>${pendingBadge(s)}
    ${!c && !s.pending ? assignHtml("scan", s.id) : ""}
    ${s.rejected ? `<p class="note bad">${esc(s.detail)}</p>` : ""}${s.note ? `<p class="sub">${esc(s.note)}</p>` : ""}`;
  if (!p.counts.modules) h += `<p class="note warn">Not a DTC report.</p>`;
  else h += `<div class="tally">${[["active", "Active"], ["pending", "Pending"], ["stored", "Stored"]].map(([k, l]) =>
      `<a class="t ${k}${n(k) ? "" : " zero"}" href="#/scan/${enc(r.arg)}" data-jump="${k}"><b>${n(k)}</b><span>${l}</span></a>`).join("")}
      <div class="t ok"><b>${p.counts.clean}</b><span>Clean modules</span></div></div>
    ${!p.counts.faults && !p.unparsed.length ? `<p class="note good">No faults in any of the ${p.counts.modules} modules read.</p>` : ""}`;
  h += `${!carModel ? `<p class="note">No model set for this car, so explanations come from every model's list.</p>` : ""}
    ${p.faults.length + p.unparsed.length > 1 ? `<div class="seg" style="margin-top:10px">${ORDERS.map(([k, l]) =>
      `<button data-order="${k}" class="${order === k ? "on" : ""}" aria-pressed="${order === k}">${l}</button>`).join("")}</div>` : ""}</div>`;
  const group = (id, head, sub, cls, fs) => `<section class="fgroup ${cls}"${id ? ` id="g-${id}"` : ""}><div class="ghead"><h2>${head}</h2>${sub ? `<span class="faint">${sub}</span>` : ""}<span class="chip ${STATE_CLS[cls] || ""}">${fs.length}</span></div>
    <div class="flist">${fs.map(f => faultHtml(f, carModel, s.id, p.faults.indexOf(f))).join("")}</div></section>`;
  if (order === "status") {
    ["active", "pending", "stored"].forEach(k => {
      const fs = p.faults.filter(f => f.decoded.state === k);
      if (fs.length) h += group(k, STATE_TEXT[k][0], STATE_TEXT[k][1], k, fs);
    });
    if (p.unparsed.length) h += group("unknown", "Not understood", "Shown as FORScan wrote them.", "unknown", p.unparsed);
  } else {
    p.modules.filter(m => m.faults.length).forEach(m => { h += group("", esc(m.name || m.module), esc(m.module), "", m.faults); });
  }
  h += `<div class="card"><details class="more"><summary>The report as FORScan saved it</summary><p class="note">${esc(s.file_name || "")} · ${p.counts.modules} modules read${p.counts.clean ? `, no faults in ${p.modules.filter(m => m.clean).map(m => esc(m.module)).join(", ")}` : ""}.</p><pre class="raw">${esc(FO_FORSCAN.norm(s.text || ""))}</pre></details></div>`;
  return h;
});
ROUTES["/scan"].after = () => {
  wireAssign();
  document.querySelectorAll("[data-order]").forEach(b => b.onclick = () => { LS.set("scanOrder", b.dataset.order); render(true); });
  document.querySelectorAll("[data-jump]").forEach(a => a.onclick = e => {
    e.preventDefault();
    const k = a.dataset.jump;
    if (!$("g-" + k)) { LS.set("scanOrder", "status"); render(true); }
    const g = $("g-" + k);
    if (g) g.scrollIntoView({ behavior: "smooth", block: "start" });
  });
};

/* "in your scans", for the code page */
function sightingsHtml(code) {
  const hits = codeSightings(code);
  if (!hits.length) return "";
  const g = garage();
  return `<div class="card"><h2>In your scans</h2><ul class="list">${hits.slice(0, 20).map(x => {
    const c = x.scan.car_id ? g.cars.get(x.scan.car_id) : null;
    return `<li><a href="#/scan/${enc(x.scan.id)}"><span class="d"><b>${esc(carName(c))}</b><small>${dAU(scanWhen(x.scan))} · ${esc(x.fault.module)}</small></span>
      <span>${stateChip(x.fault.decoded)}</span>${CHEV}</a></li>`;
  }).join("")}</ul></div>`;
}
