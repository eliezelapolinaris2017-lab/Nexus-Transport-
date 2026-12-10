import { createWorkspaces } from "./workspaces.js?v=20";
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.102.0/+esm";
const supabase = createClient("https://puxzsxhrlghbzatzsiyg.supabase.co", "sb_publishable_u0gjKD7XY4z5v5B1-vKFww_0EYGuX22", {auth:{storageKey:"nexus-transport-auth-v17",persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}});
const TABLE = "transport_workspace_state";
const $ = id => document.getElementById(id);
const money = n => Number(n || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });
const num = v => Number.isFinite(Number(v)) ? Number(v) : 0;
const cents = v => Math.round((num(v)+Number.EPSILON)*100)/100;
const today = () => { const p=Object.fromEntries(new Intl.DateTimeFormat("en-US",{timeZone:"America/Puerto_Rico",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date()).map(x=>[x.type,x.value])); return p.year+"-"+p.month+"-"+p.day; };
const stamp = () => new Date().toISOString();
const uid = p => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

let state = freshState();
let filters = { q: "", from: "", to: "", status: "" };
let currentUser = null;
let cloudReady = false;
let revision = null;
let dirty = false;
let conflict = false;
let generation = 0;
let writeQueue = Promise.resolve();
let recoveryMode = false;

function freshState() {
  return {
    cfg: { name: "Nexus Transport PRO", address: "", phone: "", email: "", web: "", taxId: "", repName: "", logoDataUrl: "", mileRate: 2.25, taxRate: 0 },
    clients: [], drivers: [], providers: [], vehicles: [], services: [], invoices: [], payments: [], cashflow: [], driverPayouts: [], retentionPayments: [], evidence: [], weeklyClosings: []
  };
}
function mergeState(raw) {
  const base = freshState();
  const merged = { ...base, ...(raw || {}), cfg: { ...base.cfg, ...(raw?.cfg || {}) } };
  return normalizeOperationalState(merged);
}
function normalizeOperationalState(data) {
  const base = freshState();
  const keys = Object.keys(base).filter(k => Array.isArray(base[k]));
  keys.forEach(key => {
    data[key] = Array.isArray(data[key]) ? data[key] : [];
    const seen = new Set();
    data[key] = data[key].map((row, index) => {
      const item = { ...(row || {}) };
      const prefix = key === "services" ? "srv" : key.slice(0, 3);
      if (!item.id || !/^[A-Za-z0-9_-]{1,100}$/.test(item.id) || seen.has(item.id)) {
        item.legacyId = item.id || "";
        item.id = `${prefix}_${Date.now().toString(36)}_${index}_${Math.random().toString(36).slice(2, 7)}`;
        item.migratedAt = new Date().toISOString();
      }
      seen.add(item.id);
      return item;
    });
  });

  // Garantía operacional: cada servicio tiene ID único y número visible.
  data.services.forEach((s, index) => {
    if (!s.id) s.id = `srv_${Date.now().toString(36)}_${index}`;
    if (!s.no) s.no = `SRV-${String(index + 1).padStart(4, "0")}`;
    s.commissionKey = s.id;
  });

  // Facturas amarradas únicamente a serviceId. Si una factura quedó sin serviceId, no se usa cliente/fecha para calcular comisión.
  data.invoices.forEach((inv, index) => {
    if (!inv.id) inv.id = `inv_${Date.now().toString(36)}_${index}`;
    if (!inv.no) inv.no = `INV-${String(index + 1).padStart(4, "0")}`;
    const service = data.services.find(s => s.id === inv.serviceId);
    if (service) {
      inv.clientId = service.clientId;
      if (!Number.isFinite(Number(inv.total))) inv.total = cents(num(service.base) + num(service.miles)*num(service.mileRate ?? data.cfg?.mileRate) + num(service.tolls) + num(service.expenses));
    }
  });
  return data;
}
function localKey() { return "nexusTransportSupabaseV17_" + (currentUser?.id || "guest"); }
function localLoad() {
  try {
    const cached = JSON.parse(localStorage.getItem(localKey()) || "null");
    if (cached && cached.state) {
      state = mergeState(cached.state);
      revision = cached.revision ?? null;
      dirty = Boolean(cached.dirty);
    } else { state = freshState(); revision = null; dirty = false; }
  } catch { state = freshState(); revision = null; dirty = false; }
}
function localSave() {
  if (!currentUser) return;
  try { localStorage.setItem(localKey(), JSON.stringify({state,revision,dirty})); }
  catch (error) { console.error(error); setBadge("Copia local no disponible; exporta un respaldo", "bad"); }
}
function setBadge(text, cls = "warn") {
  const b = $("syncBadge"); if (b) { b.className = "badge " + cls; b.textContent = text; }
  if ($("systemState")) $("systemState").textContent = text;
}
function showApp(isAuthed) {
  $("authScreen")?.classList.toggle("hidden", !!isAuthed);
  $("appShell")?.classList.toggle("hidden", !isAuthed);
}
function setAuthMsg(text, cls = "") {
  const el = $("authMsg"); if (el) { el.textContent = text || ""; el.className = "auth-msg " + cls; }
}
function setUserUI(user) {
  const email = user?.email || "Usuario";
  if ($("userEmail")) $("userEmail").textContent = email;
  if ($("sideUserEmail")) $("sideUserEmail").textContent = email;
}
const authRedirect = () => location.origin + location.pathname;
async function handleAuth(mode) {
  const email = ($("authEmail")?.value || "").trim(), password = $("authPassword")?.value || "", name = ($("authName")?.value || "").trim();
  if (password.length < (mode === "register" || recoveryMode ? 8 : 6)) return setAuthMsg("Verifica la longitud de la contraseña.", "bad");
  try {
    if (recoveryMode) {
      if (mode !== "login") return setAuthMsg("Escribe tu contraseña nueva y pulsa Entrar.", "bad");
      const {error} = await supabase.auth.updateUser({password});
      if (error) throw error;
      recoveryMode = false;
      await supabase.auth.signOut();
      return setAuthMsg("Contraseña actualizada. Inicia sesión nuevamente.", "ok");
    }
    if (!email) return setAuthMsg("Escribe tu correo electrónico.", "bad");
    setAuthMsg("Conectando con Supabase...");
    const {data,error} = mode === "register" ?
      await supabase.auth.signUp({email,password,options:{data:{full_name:name},emailRedirectTo:authRedirect()}}) :
      await supabase.auth.signInWithPassword({email,password});
    if (error) throw error;
    if (mode === "register" && !data.session) setAuthMsg("Revisa tu correo y confirma la cuenta para entrar.", "ok");
  } catch(error) { console.error(error); setAuthMsg("No se pudo completar el acceso. " + (error.message || ""), "bad"); }
}
async function logout() {
  if (dirty && !confirm("Hay cambios pendientes de sincronizar. Se conservarán en este dispositivo. ¿Cerrar sesión?")) return;
  await writeQueue;
  const {error} = await supabase.auth.signOut(); if(error) alert("No se pudo cerrar la sesión.");
}
async function resetPassword() {
  const email = ($("authEmail")?.value || "").trim();
  if (!email) return setAuthMsg("Escribe tu email para enviar recuperación.", "bad");
  const {error} = await supabase.auth.resetPasswordForEmail(email,{redirectTo:authRedirect()});
  setAuthMsg(error ? "No se pudo enviar la recuperación." : "Si existe una cuenta, recibirás instrucciones por correo.",error?"bad":"ok");
}
async function initSupabase() {
  showApp(false);
  supabase.auth.onAuthStateChange((event,session) => {
    if (event === "PASSWORD_RECOVERY") {
      recoveryMode = true; ++generation; cloudReady = false; showApp(false); setAuthMsg("Escribe tu contraseña nueva y pulsa Entrar.", "ok"); return;
    }
    if (recoveryMode && session) return;
    const next = session?.user || null;
    if (next?.id === currentUser?.id && next && cloudReady) return;
    const ticket = ++generation;
    cloudReady = false;
    setTimeout(async () => {
      if(ticket !== generation) return;
      currentUser = next; conflict = false; revision = null; dirty = false; state = freshState();
      if(!next) { recoveryMode = false; showApp(false); setAuthMsg("Inicia sesión o crea una cuenta para cargar tus datos."); return; }
      setUserUI(next); localLoad(); setBadge("Conectando", "warn");
      showApp(false); setAuthMsg("Cargando espacio de trabajo...");
      const loaded = await pullCloud(ticket);
      if(ticket !== generation) return;
      showApp(true); render();
      if(!loaded) { setBadge("Sin conexión: cambios quedan en este dispositivo", "bad"); return; }
      if(dirty && !conflict) await pushCloud();
    },0);
  });
}
async function pullCloud(ticket = generation) {
  const user = currentUser?.id; if(!user) return false;
  try {
    const {data,error} = await supabase.from(TABLE).select("state,revision").eq("owner_id",user).maybeSingle();
    if (error) throw error;
    if(ticket !== generation || currentUser?.id !== user) return false;
    cloudReady = true;
    const remote = data?.revision ?? null;
    if (dirty && remote !== revision) {
      conflict = true; setBadge("Conflicto: exporta tu respaldo antes de recargar", "bad"); return true;
    }
    if (!dirty) { state = data ? mergeState(data.state) : freshState(); revision = remote; conflict = false; localSave(); render(); }
    setBadge(dirty ? "Cambios pendientes" : "Supabase conectado",dirty?"warn":"ok"); return true;
  } catch (error) {
    console.error(error); cloudReady = false; setBadge("Supabase no disponible", "bad"); return false;
  }
}
function pushCloud() {
  if (!currentUser) return Promise.resolve(false);
  dirty = true; localSave();
  const user = currentUser.id, ticket = generation;
  writeQueue = writeQueue.catch(()=>false).then(async () => {
    if(ticket !== generation || currentUser?.id !== user || conflict) return false;
    if(!cloudReady) { setBadge("Cambios guardados localmente; sincronización pendiente","warn"); return false; }
    const snapshot = JSON.parse(JSON.stringify(state));
    try {
      const request = revision === null ?
        supabase.from(TABLE).insert({owner_id:user,state:snapshot}).select("revision").single() :
        supabase.from(TABLE).update({state:snapshot}).eq("owner_id",user).eq("revision",revision).select("revision").maybeSingle();
      const {data,error} = await request;
      if(ticket !== generation || currentUser?.id !== user) return false;
      if(error?.code === "23505" || (!error && !data)) {
        conflict = true; setBadge("Conflicto: exporta tu respaldo antes de recargar","bad"); return false;
      }
      if(error) throw error;
      revision = data.revision;
      dirty = JSON.stringify(state) !== JSON.stringify(snapshot);
      localSave(); setBadge(dirty?"Cambios pendientes":"Sincronizado con Supabase",dirty?"warn":"ok");
      return true;
    } catch(error) { console.error(error); cloudReady = false; localSave(); setBadge("Cambios locales; sincronización pendiente","bad"); return false; }
  });
  return writeQueue;
}
async function syncNow() {
  if (!currentUser) return alert("Inicia sesión primero.");
  await writeQueue;
  const ok = await pullCloud();
  if (!ok) return alert("No se pudo conectar con Supabase.");
  if (conflict) return alert("Hay cambios en otro dispositivo. Exporta tu respaldo local antes de resolver el conflicto. No se sobrescribió la nube.");
  if(dirty) { if(await pushCloud()) alert("Sincronizado."); else alert("Cambios pendientes de sincronizar."); }
  else alert("Datos actualizados desde Supabase.");
}
async function save() { state = normalizeOperationalState(state); recomputeInvoicePaid(); await pushCloud(); render(); }
function countAll(s) { return ["clients","drivers","providers","vehicles","services","invoices","payments"].reduce((a,k)=>a+(s[k]?.length||0),0); }

function find(arr, id) { return (arr || []).find(x => x.id === id); }
function serviceTotal(s) { return cents(num(s.base) + num(s.miles)*num(s.mileRate ?? state.cfg.mileRate) + num(s.tolls) + num(s.expenses)); }
function milesLabel(s) { return `${num(s.miles).toFixed(2)} mi${s.milesVerified ? " · reales" : (s.routeAuto ? " · estimadas" : "")}`; }
function invBalance(i) { return Math.max(0, num(i.total) - num(i.paid)); }
function recomputeInvoicePaid() {
  state.invoices.forEach(inv => {
    inv.paid = state.payments.filter(p => p.invoiceId === inv.id).reduce((a,p)=>a+num(p.amount),0);
    inv.status = invBalance(inv) <= .01 ? "Pagada" : (num(inv.paid) > 0 ? "Parcial" : "Pendiente");
    const s = find(state.services, inv.serviceId);
    if (s && s.status !== "Cancelado") { s.status = inv.status === "Pagada" ? "Cobrado" : (inv.status === "Parcial" ? "Parcial" : "Facturado"); }
  });
}
function serviceIsCommissionable(s) { return s && s.status !== "Cancelado" && s.dispatchStatus !== "Cancelado"; }
function clientName(id) { return find(state.clients, id)?.name || "—"; }
function driverName(id) { return find(state.drivers, id)?.name || "—"; }
function providerName(id) { return find(state.providers, id)?.name || "—"; }
function vehicleName(id) { const v = find(state.vehicles, id); return v ? `${v.unit || ""} ${v.plate || ""}`.trim() : "—"; }
function filteredServices() {
  const q = filters.q.toLowerCase();
  return state.services.filter(s => {
    const text = [s.no, clientName(s.clientId), driverName(s.driverId), providerName(s.providerId), s.origin, s.dest, s.type, s.status].join(" ").toLowerCase();
    return (!q || text.includes(q)) && (!filters.from || s.date >= filters.from) && (!filters.to || s.date <= filters.to) && (!filters.status || s.status === filters.status);
  }).sort((a,b)=>String(b.date).localeCompare(String(a.date)));
}
function nextNo(prefix, arr) { const key = prefix==="SRV"?"serviceSequence":"invoiceSequence"; const max=Math.max(num(state.cfg[key]),0,...(arr||[]).map(x=>num(String(x.no||"").split("-").pop()))); state.cfg[key]=max+1; return prefix+"-"+String(max+1).padStart(4,"0"); }
function options(id, arr, label, blank = "Seleccionar") {
  const el = $(id); if (!el) return;
  const value = el.value;
  el.innerHTML = `<option value="">${blank}</option>` + arr.map(x => `<option value="${x.id}">${escapeHtml(label(x))}</option>`).join("");
  el.value = value;
}
function escapeHtml(v) { return String(v ?? "").replace(/[&<>'"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;","'":"&#39;",'"':"&quot;"}[c])); }

const PR_PLACES = {
  "adjuntas":[18.1635,-66.7236],"aguada":[18.3794,-67.1882],"aguadilla":[18.4275,-67.1541],"aguas buenas":[18.2569,-66.1029],"aibonito":[18.1399,-66.2660],"anasco":[18.2854,-67.1403],"ańasco":[18.2854,-67.1403],"arecibo":[18.4724,-66.7157],"arroyo":[17.9658,-66.0613],"barceloneta":[18.4505,-66.5385],"barranquitas":[18.1866,-66.3063],"bayamon":[18.3986,-66.1557],"bayamón":[18.3986,-66.1557],"cabo rojo":[18.0866,-67.1457],"caguas":[18.2341,-66.0485],"camuy":[18.4838,-66.8449],"canovanas":[18.3749,-65.8993],"canóvanas":[18.3749,-65.8993],"carolina":[18.3808,-65.9574],"catano":[18.4413,-66.1182],"cataño":[18.4413,-66.1182],"cayey":[18.1119,-66.1660],"ceiba":[18.2641,-65.6485],"ciales":[18.3361,-66.4688],"cidra":[18.1758,-66.1613],"coamo":[18.0797,-66.3579],"comerio":[18.2180,-66.2260],"comerío":[18.2180,-66.2260],"corozal":[18.3411,-66.3168],"culebra":[18.3030,-65.3007],"dorado":[18.4588,-66.2677],"fajardo":[18.3258,-65.6524],"florida":[18.3630,-66.5621],"guanica":[17.9716,-66.9080],"guánica":[17.9716,-66.9080],"guayama":[17.9841,-66.1138],"guayanilla":[18.0191,-66.7918],"guaynabo":[18.3575,-66.1110],"gurabo":[18.2544,-65.9729],"hatillo":[18.4863,-66.8254],"hormigueros":[18.1397,-67.1274],"humacao":[18.1497,-65.8274],"isabela":[18.5008,-67.0244],"jayuya":[18.2186,-66.5916],"juana diaz":[18.0530,-66.5066],"juana díaz":[18.0530,-66.5066],"juncos":[18.2275,-65.9204],"lajas":[18.0494,-67.0593],"lares":[18.2947,-66.8782],"las marias":[18.2528,-66.9921],"las marías":[18.2528,-66.9921],"las piedras":[18.1830,-65.8663],"loiza":[18.4313,-65.8802],"loíza":[18.4313,-65.8802],"luquillo":[18.3725,-65.7166],"manati":[18.4285,-66.4921],"manatí":[18.4285,-66.4921],"maricao":[18.1808,-66.9791],"maunabo":[18.0072,-65.8993],"mayaguez":[18.2011,-67.1396],"mayagüez":[18.2011,-67.1396],"moca":[18.3947,-67.1132],"morovis":[18.3258,-66.4060],"naguabo":[18.2116,-65.7349],"naranjito":[18.3008,-66.2449],"orocovis":[18.2269,-66.3910],"patillas":[18.0064,-66.0157],"penuelas":[18.0633,-66.7216],"peñuelas":[18.0633,-66.7216],"ponce":[18.0111,-66.6141],"quebradillas":[18.4738,-66.9385],"rincon":[18.3402,-67.2499],"rincón":[18.3402,-67.2499],"rio grande":[18.3794,-65.8313],"río grande":[18.3794,-65.8313],"sabana grande":[18.0777,-66.9605],"salinas":[17.9775,-66.2988],"san german":[18.0816,-67.0449],"san germán":[18.0816,-67.0449],"san juan":[18.4655,-66.1057],"san lorenzo":[18.1894,-65.9610],"san sebastian":[18.3366,-66.9902],"san sebastián":[18.3366,-66.9902],"santa isabel":[17.9661,-66.4049],"toa alta":[18.3883,-66.2482],"toa baja":[18.4438,-66.2596],"trujillo alto":[18.3547,-66.0074],"utuado":[18.2655,-66.7005],"vega alta":[18.4122,-66.3313],"vega baja":[18.4444,-66.3877],"vieques":[18.1263,-65.4401],"villalba":[18.1272,-66.4921],"yabucoa":[18.0505,-65.8793],"yauco":[18.0349,-66.8499]
};
function normalizePlace(v){ return String(v || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zñ\s]/g," ").replace(/\s+/g," ").trim(); }
function matchPRPlace(input){
  const q = normalizePlace(input);
  if (!q) return null;
  const keys = Object.keys(PR_PLACES);
  let key = keys.find(k => normalizePlace(k) === q) || keys.find(k => q.includes(normalizePlace(k))) || keys.find(k => normalizePlace(k).includes(q));
  return key ? { name: key.replace(/\b\w/g, c => c.toUpperCase()), coord: PR_PLACES[key] } : null;
}
function haversineMiles(a,b){
  const R = 3958.8, toRad = d => d * Math.PI / 180;
  const dLat = toRad(b[0]-a[0]), dLon = toRad(b[1]-a[1]);
  const lat1 = toRad(a[0]), lat2 = toRad(b[0]);
  const h = Math.sin(dLat/2)**2 + Math.cos(lat1)*Math.cos(lat2)*Math.sin(dLon/2)**2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function estimateRouteMiles(origin, dest){
  const o = matchPRPlace(origin), d = matchPRPlace(dest);
  if (!o || !d) return { ok:false, message:"No pude identificar municipio de origen/destino. Escribe municipio claro: San Juan, Ponce, Caguas, etc." };
  const direct = haversineMiles(o.coord, d.coord);
  const roadFactor = direct < 8 ? 1.35 : 1.23;
  const miles = Math.max(1, Math.round(direct * roadFactor * 10) / 10);
  return { ok:true, miles, origin:o.name, dest:d.name, message:`Millas estimadas: ${miles} mi (${o.name} → ${d.name}). Ajustable manualmente si la ruta real cambia.` };
}
function updateRouteEstimate(force=false){
  const origin = $("sOrigin")?.value || "", dest = $("sDest")?.value || "";
  const box = $("routeHelper");
  if (!origin || !dest) { if(box) box.textContent = "Escribe origen y destino para calcular millas estimadas automáticamente."; return; }
  const est = estimateRouteMiles(origin, dest);
  if (box) box.textContent = est.message;
  if (est.ok && ($("sMiles") && ($("sMiles").dataset.auto !== "0" && (force || num($("sMiles").value) === 0 || $("sMiles").dataset.auto === "1")))) {
    $("sMiles").value = est.miles;
    $("sMiles").dataset.auto = "1";
  }
}
function fillPRPlaces(){
  const dl = $("prPlaces"); if(!dl) return;
  const unique = [...new Set(Object.keys(PR_PLACES).map(k => k.replace(/\b\w/g, c => c.toUpperCase())))].sort();
  dl.innerHTML = unique.map(x => `<option value="${escapeHtml(x)}"></option>`).join("");
}
function table(id, headers, rows) {
  const el = $(id); if (!el) return;
  el.innerHTML = `<thead><tr>${headers.map(h=>`<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.length ? rows.map(r=>`<tr>${r.join("")}</tr>`).join("") : `<tr><td colspan="${headers.length}">Sin registros.</td></tr>`}</tbody>`;
}
function actionBtns(key, id) { return `<div class="actions"><button class="miniBtn" data-edit="${escapeHtml(key)}:${escapeHtml(id)}">Editar</button><button class="miniBtn danger" data-del="${escapeHtml(key)}:${escapeHtml(id)}">Borrar</button></div>`; }

function render() {
  recomputeInvoicePaid();
  renderOptions(); renderDashboard(); renderTables(); renderFinance(); renderConfig(); renderDispatch(); renderWeekly(); renderEvidence(); updateServiceQuote(); renderPortalOptions(); workspaceTools.render();
}
function renderOptions() {
  options("sClient", state.clients, x => x.name); options("evService", state.services, x=>x.no+" · "+clientName(x.clientId));
  options("sDriver", state.drivers.filter(x=>x.status!=="Inactivo"), x => x.name);
  options("sProvider", state.providers.filter(x=>x.status!=="Inactivo"), x => x.name, "Ninguno");
  options("sVehicle", state.vehicles.filter(x=>x.status!=="Inactivo"), x => `${x.unit || "Unidad"} ${x.plate || ""}`.trim(), "Ninguno");
  const pending = state.services.filter(s => !state.invoices.some(i => i.serviceId === s.id) && serviceIsCommissionable(s));
  options("invoiceService", pending, x => `${x.no || "Servicio"} · ${clientName(x.clientId)} · ${money(serviceTotal(x))}`);
  const openInv = state.invoices.filter(i => invBalance(i) > 0);
  options("payInvoice", openInv, x => `${x.no} · ${clientName(x.clientId)} · Balance ${money(invBalance(x))}`);
  options("retDriver", state.drivers, x => `${x.name} · retenido ${money(driverBalance(x.id).heldRetention)}`);
}
function renderDashboard() {
  const billed = state.invoices.reduce((a,i)=>a+num(i.total),0);
  const paid = state.payments.reduce((a,p)=>a+num(p.amount),0);
  const pending = state.invoices.reduce((a,i)=>a+invBalance(i),0);
  const driverDue = driverBalances().reduce((a,d)=>a+d.payable,0);
  const cashIn = state.cashflow.filter(x=>x.type==="Ingreso").reduce((a,x)=>a+num(x.amount),0);
  const cashOut = state.cashflow.filter(x=>x.type==="Gasto").reduce((a,x)=>a+num(x.amount),0);
  $("heroBalance").textContent = money(pending); $("heroOpen").textContent = `${state.invoices.filter(i=>invBalance(i)>0).length} facturas abiertas`;
  const cards = [["Facturado", billed], ["Cobrado", paid], ["Por cobrar", pending], ["A pagar choferes", driverDue], ["Servicios", state.services.length], ["Facturas", state.invoices.length], ["Caja neta", cashIn-cashOut], ["Retención retenida", driverBalances().reduce((a,d)=>a+d.heldRetention,0)]];
  $("kpis").innerHTML = cards.map(([l,v],i) => `<div class="kpi"><div class="metric-icon" aria-hidden="true">${["▤","↙","◷","↗","▣","#","◇","⊙"][i]}</div><span>${l}</span><strong>${typeof v==="number" && l!=="Servicios" && l!=="Facturas" ? money(v) : v}</strong></div>`).join("");
  table("tblRecent", ["Fecha","Servicio","Cliente","Ruta","Estado","Total"], filteredServices().slice(0,8).map(s=>[`<td>${escapeHtml(s.date||"")}</td>`,`<td>${escapeHtml(s.no||"")}</td>`,`<td>${escapeHtml(clientName(s.clientId))}</td>`,`<td>${escapeHtml(s.origin)} → ${escapeHtml(s.dest)}</td>`,`<td>${escapeHtml(s.status)}</td>`,`<td><strong>${money(serviceTotal(s))}</strong></td>`]));
  $("driverSummary").innerHTML = driverBalances().length ? driverBalances().map(d=>`<div class="listItem"><div><strong>${escapeHtml(d.name)}</strong><span>${d.services} servicios · Bruto ${money(d.gross)} · Retenido ${money(d.heldRetention)}</span></div><strong>${money(d.payable)}</strong></div>`).join("") : `<p class="muted">Sin choferes.</p>`;
}
function renderTables() {
  table("tblClients", ["Nombre","Teléfono","Municipio","Facturado","Balance","Acción"], state.clients.map(c=>{const inv=state.invoices.filter(i=>i.clientId===c.id);return [`<td>${escapeHtml(c.name)}</td>`,`<td>${escapeHtml(c.phone)}</td>`,`<td>${escapeHtml(c.city)}</td>`,`<td>${money(inv.reduce((a,i)=>a+num(i.total),0))}</td>`,`<td>${money(inv.reduce((a,i)=>a+invBalance(i),0))}</td>`,`<td>${actionBtns("clients",c.id)}</td>`]}));
  table("tblDrivers", ["Nombre","%","Ret.","Servicios","Bruto","Balance Neto","Retenido","Acción"], driverBalances().map(d=>[`<td>${escapeHtml(d.name)}</td>`,`<td>${d.pct}%</td>`,`<td>${d.retention}%</td>`,`<td><strong>${d.services}</strong></td>`,`<td>${money(d.gross)}</td>`,`<td><strong>${money(d.payable)}</strong></td>`,`<td>${money(d.heldRetention)}</td>`,`<td>${actionBtns("drivers",d.id)}</td>`]));
  table("tblProviders", ["Nombre","% Ded.","Balance deducción","Teléfono","Acción"], state.providers.map(p=>[`<td>${escapeHtml(p.name)}</td>`,`<td>${num(p.pct)}%</td>`,`<td>${money(providerDeduction(p.id))}</td>`,`<td>${escapeHtml(p.phone)}</td>`,`<td>${actionBtns("providers",p.id)}</td>`]));
  table("tblVehicles", ["Unidad","Tablilla","VIN","Marbete","Estado","Acción"], state.vehicles.map(v=>[`<td>${escapeHtml(v.unit)}</td>`,`<td>${escapeHtml(v.plate)}</td>`,`<td>${escapeHtml(v.vin)}</td>`,`<td>${escapeHtml(v.exp||"")}</td>`,`<td>${escapeHtml(v.status)}</td>`,`<td>${actionBtns("vehicles",v.id)}</td>`]));
  table("tblServices", ["Fecha","No.","ID","Cliente","Chofer","Ruta","Millas","Total","Estado","Acción"], filteredServices().map(s=>[`<td>${escapeHtml(s.date||"")}</td>`,`<td>${escapeHtml(s.no)}</td>`,`<td><code>${escapeHtml(String(s.id).slice(-8))}</code></td>`,`<td>${escapeHtml(clientName(s.clientId))}</td>`,`<td>${escapeHtml(driverName(s.driverId))}</td>`,`<td><a class="routeLinkBtn" target="_blank" rel="noopener noreferrer" href="${mapUrl(s.origin,s.dest)}">${escapeHtml(s.origin)} → ${escapeHtml(s.dest)}</a></td>`,`<td><span class="badgeMiles">${milesLabel(s)}</span></td>`,`<td><strong>${money(serviceTotal(s))}</strong></td>`,`<td>${escapeHtml(s.status)}</td>`,`<td><div class="actions"><button class="miniBtn" data-map="${s.id}">Ver ruta</button><button class="miniBtn" data-miles="${s.id}">Editar millas</button><button class="miniBtn" data-invoice="${s.id}">Facturar</button><button class="miniBtn" data-edit="services:${s.id}">Editar</button><button class="miniBtn danger" data-del="services:${s.id}">Borrar</button></div></td>`]));
  table("tblInvoices", ["Factura","Fecha","Cliente","Servicio","Total","Pagado","Balance","Estado","Acción"], state.invoices.map(i=>[`<td>${escapeHtml(i.no)}</td>`,`<td>${escapeHtml(i.date)}</td>`,`<td>${escapeHtml(clientName(i.clientId))}</td>`,`<td>${escapeHtml(find(state.services,i.serviceId)?.no||"")}</td>`,`<td>${money(i.total)}</td>`,`<td>${money(i.paid)}</td>`,`<td><strong>${money(invBalance(i))}</strong></td>`,`<td>${escapeHtml(i.status)}</td>`,`<td><div class="actions"><button class="miniBtn" data-pdfinv="${i.id}">PDF</button>${state.cfg.paymentLink&&invBalance(i)>0?`<button class="miniBtn" data-paylink="${i.id}">Compartir cobro</button>`:""}<button class="miniBtn danger" data-del="invoices:${i.id}">Borrar</button></div></td>`]));
  table("tblPayments", ["Fecha","Factura","Cliente","Método","Monto"], state.payments.map(p=>{const i=find(state.invoices,p.invoiceId)||{};return [`<td>${escapeHtml(p.date)}</td>`,`<td>${escapeHtml(i.no||"")}</td>`,`<td>${escapeHtml(clientName(p.clientId))}</td>`,`<td>${escapeHtml(p.method)}</td>`,`<td><strong>${money(p.amount)}</strong></td>`]}));
  table("tblCashflow", ["Fecha","Tipo","Categoría","Detalle","Método","Monto","Acción"], state.cashflow.slice().sort((a,b)=>String(b.date).localeCompare(String(a.date))).map(x=>[`<td>${escapeHtml(x.date)}</td>`,`<td>${escapeHtml(x.type)}</td>`,`<td>${escapeHtml(x.category)}</td>`,`<td>${escapeHtml(x.detail)}</td>`,`<td>${escapeHtml(x.method || "")}</td>`,`<td><strong>${money(x.amount)}</strong></td>`,`<td>${actionBtns("cashflow",x.id)}</td>`]));
}
function renderFinance() {
  $("driverPayments").innerHTML = driverBalances().length ? driverBalances().map(d=>`<div class="listItem"><div><strong>${escapeHtml(d.name)}</strong><span>${d.services} servicios por ID · Bruto ${money(d.gross)} · Retención ${money(d.heldRetention)} · Pagado ${money(d.paidOut)}</span></div><button class="miniBtn" data-paydriver="${d.id}">Pagar ${money(d.payable)}</button></div>`).join("") : `<p class="muted">Sin balances.</p>`;
}
function renderConfig() {
  $("cfgName") && ($("cfgName").value = state.cfg.name || "");
  $("cfgAddress") && ($("cfgAddress").value = state.cfg.address || "");
  $("cfgPhone") && ($("cfgPhone").value = state.cfg.phone || "");
  $("cfgEmail") && ($("cfgEmail").value = state.cfg.email || "");
  $("cfgWeb") && ($("cfgWeb").value = state.cfg.web || "");
  $("cfgTaxId") && ($("cfgTaxId").value = state.cfg.taxId || "");
  $("cfgRep") && ($("cfgRep").value = state.cfg.repName || "");
  $("cfgTaxRate") && ($("cfgTaxRate").value = state.cfg.taxRate || 0);
  $("cfgMile") && ($("cfgMile").value = state.cfg.mileRate || 0);
  if($("cfgPaymentLink"))$("cfgPaymentLink").value=state.cfg.paymentLink||"";
  const prev = $("logoPreview");
  if (prev) prev.innerHTML = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(state.cfg.logoDataUrl||"") ? `<img src="${state.cfg.logoDataUrl}" alt="Logo empresa">` : "Sin logo cargado";
}
function mapUrl(origin, dest) { return `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin||"")}&destination=${encodeURIComponent(dest||"")}`; }
function openMapForRoute(origin, dest) {
  if (!origin || !dest) return alert("Escribe origen y destino para abrir la ruta.");
  window.open(mapUrl(origin, dest), "_blank", "noopener,noreferrer");
}
function confirmRealMiles(serviceId) {
  const s = find(state.services, serviceId);
  if (!s) return alert("No encontré ese servicio.");
  if(state.invoices.some(i=>i.serviceId===s.id))return alert("Anula primero la factura sin cobros para cambiar las millas.");
  openMapForRoute(s.origin, s.dest);
  const value = prompt(`Verifica la ruta en Google Maps y escribe las millas reales para ${s.no}:`, num(s.miles).toFixed(2));
  if (value === null) return;
  const miles = num(value);
  if (miles <= 0) return alert("Las millas deben ser mayor de 0.");
  s.miles = miles;
  s.milesVerified = true;
  s.routeAuto = false;
  s.routeNote = "Millas reales confirmadas manualmente desde Google Maps";
  s.updatedAt = stamp();
  upsert("services", s);
  const inv = state.invoices.find(i => i.serviceId === s.id);
  if (inv) { inv.total = serviceTotal(s); upsert("invoices", inv); recomputeInvoicePaid(); }
  save();
  render();
}
function confirmCurrentFormMiles() {
  const origin = $("sOrigin")?.value || "";
  const dest = $("sDest")?.value || "";
  openMapForRoute(origin, dest);
  const current = num($("sMiles")?.value || 0).toFixed(2);
  const value = prompt("Verifica la ruta en Google Maps y escribe las millas reales:", current);
  if (value === null) return;
  const miles = num(value);
  if (miles <= 0) return alert("Las millas deben ser mayor de 0.");
  if ($("sMiles")) { $("sMiles").value = miles.toFixed(2); $("sMiles").dataset.auto = "0"; }
  const box = $("routeHelper");
  if (box) box.textContent = `Millas reales confirmadas: ${miles.toFixed(2)} mi. Al guardar, se recalcula factura/comisión.`;
}

function driverBalance(driverId) {
  const d = find(state.drivers, driverId) || {};
  const related = state.services
    .filter(s => serviceIsCommissionable(s) && s.driverId === driverId)
    .map(s => ({ ...s, commissionKey: s.id }));

  // Comisión operacional por serviceId: NO agrupa por cliente, fecha, ruta ni factura.
  // Mismo cliente + mismo día + servicios diferentes = comisiones separadas.
  const gross = cents(related.reduce((a,s)=>a+serviceTotal(s)*num(s.driverPct??d.pct)/100,0));
  const retentionGross = cents(related.reduce((a,s)=>a+serviceTotal(s)*num(s.driverPct??d.pct)/100*num(s.driverRetention??d.retention)/100,0));
  const paidOut = state.driverPayouts.filter(x => x.driverId === driverId).reduce((a,x)=>a+num(x.amount),0);
  const retPaid = state.retentionPayments.filter(x => x.driverId === driverId).reduce((a,x)=>a+num(x.amount),0);
  const payable = Math.max(0, gross - retentionGross - paidOut);
  const heldRetention = Math.max(0, retentionGross - retPaid);
  return {
    id: driverId,
    name: d.name || "—",
    pct: num(d.pct),
    retention: num(d.retention),
    services: related.length,
    serviceIds: related.map(s => s.id),
    gross,
    payable,
    paidOut,
    heldRetention
  };
}
function driverBalances(){ return state.drivers.map(d => driverBalance(d.id)); }
function providerDeduction(providerId) { const p=find(state.providers,providerId)||{}; return state.services.filter(s=>s.providerId===providerId && serviceIsCommissionable(s)).reduce((a,s)=>a+serviceTotal(s)*(num(s.providerPct??p.pct)/100),0); }

function upsert(key, obj) { const arr = state[key]; const ix = arr.findIndex(x=>x.id===obj.id); ix >= 0 ? arr[ix] = obj : arr.push(obj); }
function remove(key, id) {
  if (key==="invoices" && state.payments.some(p=>p.invoiceId===id))return alert("No se puede borrar una factura con cobros.");
  if(key==="services" && (state.invoices.some(i=>i.serviceId===id)||state.evidence.some(e=>e.serviceId===id)))return alert("Este servicio tiene documentos vinculados.");
  const relation={clients:"clientId",drivers:"driverId",providers:"providerId",vehicles:"vehicleId"}[key]; if(relation&&state.services.some(s=>s[relation]===id))return alert("Registro vinculado a un servicio. No se permite borrar.");
  if (!confirm("¿Borrar registro?")) return;
  if (key === "payments") {
    const p = find(state.payments, id);
    state.cashflow = state.cashflow.filter(x => x.sourceType !== "payment" || x.sourceId !== id);
    state.payments = state.payments.filter(x=>x.id!==id);
    if (p) recomputeInvoicePaid();
    return save();
  }
  if (key === "invoices") {
    const inv = find(state.invoices, id);
    const paymentIds = state.payments.filter(p=>p.invoiceId===id).map(p=>p.id);
    state.payments = state.payments.filter(p=>p.invoiceId!==id);
    state.cashflow = state.cashflow.filter(x => !(x.sourceType === "payment" && paymentIds.includes(x.sourceId)));
    state.invoices = state.invoices.filter(x=>x.id!==id);
    if (inv) { const srv = find(state.services, inv.serviceId); if (srv && srv.status !== "Cancelado") { srv.status = "Pendiente"; upsert("services", srv); } }
    return save();
  }
  if (key === "cashflow") {
    const cf = find(state.cashflow, id);
    if (cf?.locked) {
      return alert("Movimiento vinculado. Modifica el documento de origen para mantener la caja conciliada.");
    }
  }
  state[key] = state[key].filter(x=>x.id!==id);
  save();
}
function createInvoice(serviceId) {
  const s = find(state.services, serviceId); if (!s) return alert("Selecciona un servicio."); if(s.status==="Cancelado"||s.dispatchStatus==="Cancelado")return alert("No se puede facturar un servicio cancelado.");
  const exists = state.invoices.find(i => i.serviceId === serviceId); if (exists) return alert("Ese servicio ya tiene factura.");
  const total = serviceTotal(s);
  const inv = { id: uid("inv"), no: nextNo("INV", state.invoices), date: today(), serviceId: s.id, clientId: s.clientId, total, paid: 0, status: "Pendiente", createdAt: stamp() };
  state.invoices.push(inv); s.status = "Facturado"; upsert("services", s); save(); openView("facturacion");
}
function registerPayment(e) {
  e.preventDefault(); const inv = find(state.invoices, $("payInvoice").value); if (!inv) return alert("Selecciona una factura.");
  const amount = num($("payAmount").value); if (amount <= 0) return alert("Monto inválido.");
  const balance = invBalance(inv);
  if (cents(amount)>cents(balance)) return alert("El cobro excede el balance de la factura."); const finalAmount = cents(amount);
  const pay = { id: uid("pay"), invoiceId: inv.id, clientId: inv.clientId, date: $("payDate").value || today(), method: $("payMethod").value, reference: $("payRef").value.trim(), amount: finalAmount, createdAt: stamp() };
  const cfId = uid("cf");
  pay.cashflowId = cfId;
  state.payments.push(pay); recomputeInvoicePaid(); upsert("invoices", inv);
  const s = find(state.services, inv.serviceId); if (s) { s.status = inv.status === "Pagada" ? "Cobrado" : "Parcial"; upsert("services", s); }
  state.cashflow.push({ id: cfId, date: pay.date, type: "Ingreso", category: "Cobro factura", detail: `${inv.no} · ${clientName(inv.clientId)}`, method: pay.method, amount: finalAmount, sourceType: "payment", sourceId: pay.id, locked: true });
  e.target.reset(); $("payDate").value = today(); save();
}
function payDriver(driverId) {
  const b = driverBalance(driverId);
  if (b.payable <= 0) return alert("No hay balance neto a pagar.");
  const raw = prompt(`Balance neto de ${b.name}: ${money(b.payable)}
Monto a pagar:`, b.payable.toFixed(2));
  if (raw === null) return;
  const amount = Math.min(num(raw), b.payable);
  if (amount <= 0) return;
  const payoutId = uid("dp");
  const cfId = uid("cf");
  state.driverPayouts.push({ id: payoutId, driverId, date: today(), amount, cashflowId: cfId, createdAt: stamp() });
  state.cashflow.push({ id: cfId, date: today(), type: "Gasto", category: "Pago chofer", detail: b.name, method: "Operacional", amount, sourceType: "driverPayout", sourceId: payoutId, locked: true });
  save();
}
function payRetention(e) {
  e.preventDefault();
  const id = $("retDriver").value;
  const b = driverBalance(id);
  const amount = cents($("retAmount").value); const reference=$("retRef").value.trim(), method=$("retMethod").value; if(!reference)return alert("Indica la referencia del desembolso."); if(state.retentionPayments.some(x=>x.driverId===id&&x.reference===reference&&x.method===method))return alert("Ya existe un desembolso con esa referencia para este chofer.");
  if (!id || amount <= 0 || amount > b.heldRetention) return alert("Monto inválido o mayor a retención disponible.");
  const retId = uid("ret");
  const cfId = uid("cf");
  state.retentionPayments.push({ id: retId, driverId: id, date: $("retDate").value || today(), amount, method, reference, cashflowId: cfId, createdAt: stamp() });
  state.cashflow.push({ id: cfId, date: $("retDate").value || today(), type: "Gasto", category: "Pago retención", detail: b.name+" · "+reference, method, amount, sourceType: "retentionPayment", sourceId: retId, locked: true });
  e.target.reset(); $("retDate").value = today(); save();
}
function saveCashflow(e) {
  e.preventDefault();
  const id = $("cfId").value || uid("cf");
  const old = find(state.cashflow, id) || {}; if(old.locked)return alert("Movimiento vinculado: no se permite editar directamente.");
  const cf = { ...old, id, date: $("cfDate").value || today(), type: $("cfType").value, category: $("cfCategory").value || "Ajuste manual", detail: $("cfDetail").value || "", method: $("cfMethod").value || "Operacional", amount: num($("cfAmount").value), updatedAt: stamp() };
  if (cf.amount <= 0) return alert("El monto debe ser mayor de cero.");
  upsert("cashflow", cf);
  e.target.reset(); $("cfDate").value = today(); save();
}
function clearCashflowForm() { ["cfId","cfCategory","cfDetail"].forEach(id => $(id).value = ""); $("cfAmount").value = 0; $("cfDate").value = today(); $("cfType").value = "Ingreso"; $("cfMethod").value = "ATH Móvil"; }
async function resetSystem() {
  if (!confirm("Esto borrará TODO el sistema: clientes, servicios, facturas, cobros, pagos, caja y datos en Supabase. Haz backup antes. ¿Continuar?")) return;
  if (!confirm("Confirmación final: esta acción no se puede deshacer.")) return;
  state = freshState();
  localSave();
  const ok=await pushCloud();
  render();
  alert(ok?"Sistema reiniciado en Supabase.":"Cambios locales pendientes. No se confirmó el reinicio en Supabase.");
}

function bind() {
  document.querySelectorAll("#tabs button").forEach(btn => btn.addEventListener("click", () => openView(btn.dataset.view)));
  $("menuToggle")?.addEventListener("click", () => { $("sidebar")?.classList.add("open"); $("sidebarOverlay")?.classList.add("open"); });
  $("sidebarOverlay")?.addEventListener("click", () => { $("sidebar")?.classList.remove("open"); $("sidebarOverlay")?.classList.remove("open"); });
  $("btnLogin")?.addEventListener("click", () => handleAuth("login"));
  $("btnRegister")?.addEventListener("click", () => handleAuth("register"));
  $("btnResetPass")?.addEventListener("click", resetPassword);
  $("btnLogout")?.addEventListener("click", logout);
  $("authPassword")?.addEventListener("keydown", e => { if (e.key === "Enter") handleAuth("login"); });
  $("btnFilter").onclick = () => { filters = { q: $("q").value.trim(), from: $("from").value, to: $("to").value, status: $("statusFilter").value }; render(); };
  $("btnClear").onclick = () => { ["q","from","to","statusFilter"].forEach(id=>$(id).value=""); filters = { q:"", from:"", to:"", status:"" }; render(); };
  $("btnSync").onclick = syncNow;
  fillPRPlaces();
  ["sOrigin","sDest"].forEach(id => $(id)?.addEventListener("input", () => updateRouteEstimate(false)));
  $("btnOpenCurrentRoute")?.addEventListener("click", () => openMapForRoute($("sOrigin")?.value || "", $("sDest")?.value || ""));
  $("btnConfirmCurrentMiles")?.addEventListener("click", () => confirmCurrentFormMiles());
  $("sMiles")?.addEventListener("input", () => { $("sMiles").dataset.auto = "0"; });
  $("formClient").onsubmit = e => { e.preventDefault(); upsert("clients", { id: $("cId").value || uid("cli"), name: $("cName").value.trim(), mileRate: $("cMileRate").value===""?null:cents($("cMileRate").value), phone: $("cPhone").value, email: $("cEmail").value, city: $("cCity").value, address: $("cAddress").value, type: $("cType").value, status: $("cStatus").value, notes: $("cNotes").value.trim() }); e.target.reset(); save(); };
  $("formDriver").onsubmit = e => { e.preventDefault(); upsert("drivers", { id: $("dId").value || uid("drv"), name: $("dName").value, phone: $("dPhone").value, pct: num($("dPct").value), retention: num($("dRet").value), lic: $("dLic").value, licExpiry: $("dLicExpiry").value, email: $("dEmail").value, status: $("dStatus").value }); e.target.reset(); $("dPct").value=70; $("dRet").value=10; save(); };
  $("formProvider").onsubmit = e => { e.preventDefault(); upsert("providers", { id: $("pId").value || uid("prov"), name: $("pName").value, pct: num($("pPct").value), phone: $("pPhone").value, status: $("pStatus").value }); e.target.reset(); $("pPct").value=10; save(); };
  $("formVehicle").onsubmit = e => { e.preventDefault(); upsert("vehicles", { id: $("vId").value || uid("veh"), unit: $("vUnit").value, plate: $("vPlate").value, vin: $("vVin").value, exp: $("vExp").value, insuranceExpiry: $("vInsurance").value, nextMaintenance: $("vMaintenance").value, odometer: $("vOdometer").value===""?null:num($("vOdometer").value), status: $("vStatus").value }); e.target.reset(); save(); };
  $("formService").onsubmit = e => { e.preventDefault(); updateRouteEstimate(true); const id = $("sId").value || uid("srv"); const old = find(state.services,id) || {}; if(state.invoices.some(i=>i.serviceId===id)) return alert("Anula primero la factura sin cobros para modificar esta orden."); const est = estimateRouteMiles($("sOrigin").value, $("sDest").value); const s = { ...old, id, no: old.no || nextNo("SRV", state.services), date: $("sDate").value || today(), clientId: $("sClient").value, driverId: $("sDriver").value, providerId: $("sProvider").value, vehicleId: $("sVehicle").value, origin: $("sOrigin").value, dest: $("sDest").value, type: $("sType").value, mileRate: effectiveFormRate(), driverPct: old.driverId===$("sDriver").value && old.driverPct!=null?old.driverPct:num(find(state.drivers,$("sDriver").value)?.pct), driverRetention: old.driverId===$("sDriver").value&&old.driverRetention!=null?old.driverRetention:num(find(state.drivers,$("sDriver").value)?.retention), providerPct:old.providerId===$("sProvider").value&&old.providerPct!=null?old.providerPct:num(find(state.providers,$("sProvider").value)?.pct), dispatchStatus: $("sStatus").value==="Cancelado"?"Cancelado":$("sDispatch").value, base: num($("sBase").value), miles: num($("sMiles").value), routeAuto: !!est.ok && $("sMiles")?.dataset.auto !== "0", milesVerified: $("sMiles")?.dataset.auto === "0" || !!old.milesVerified, routeNote: ($("sMiles")?.dataset.auto === "0") ? "Millas reales confirmadas manualmente desde Google Maps" : (est.ok ? est.message : "Millas manuales"), tolls: num($("sTolls").value), expenses: num($("sExpenses").value), status: $("sStatus").value, notes: $("sNotes").value, createdAt: old.createdAt || stamp(), updatedAt: stamp() }; upsert("services", s); const inv = state.invoices.find(i => i.serviceId === s.id); if (inv) { inv.total = serviceTotal(s); upsert("invoices", inv); recomputeInvoicePaid(); } e.target.reset(); $("sDate").value=today(); if($("sMiles")) { $("sMiles").dataset.auto="1"; } updateRouteEstimate(); save(); };
  $("btnCreateInvoice").onclick = () => createInvoice($("invoiceService").value);
  $("formPayment").onsubmit = registerPayment;
  $("formRetention").onsubmit = payRetention;
  $("formCashflow").onsubmit = saveCashflow;
  $("btnClearCashflow").onclick = clearCashflowForm;
  $("formConfig").onsubmit = e => {
    e.preventDefault();
    if($("cfgPaymentLink")?.value&&!safePaymentLink($("cfgPaymentLink").value))return alert("Usa un enlace HTTPS de buy.stripe.com.");
    state.cfg = {
      ...state.cfg,
      name: $("cfgName")?.value || "",
      address: $("cfgAddress")?.value || "",
      phone: $("cfgPhone")?.value || "",
      email: $("cfgEmail")?.value || "",
      web: $("cfgWeb")?.value || "",
      taxId: $("cfgTaxId")?.value || "",
      repName: $("cfgRep")?.value || "",
      taxRate: num($("cfgTaxRate")?.value),
      mileRate: num($("cfgMile")?.value), paymentLink: safePaymentLink($("cfgPaymentLink")?.value||"")
    };
    save();
  };
  $("cfgLogo") && ($("cfgLogo").onchange = e => {
    const file = e.target.files?.[0]; if (!file) return; if(!["image/png","image/jpeg"].includes(file.type)||file.size>500000)return alert("Selecciona un logo PNG/JPG de hasta 500 KB.");
    const reader = new FileReader();
    reader.onload = () => { state.cfg.logoDataUrl = String(reader.result || ""); save(); };
    reader.readAsDataURL(file);
  });
  $("btnRemoveLogo") && ($("btnRemoveLogo").onclick = () => { state.cfg.logoDataUrl = ""; save(); });
  document.body.addEventListener("click", e => { const t = e.target.closest("button"); if (!t) return; if (t.dataset.del) { const [key,id] = t.dataset.del.split(":"); remove(key,id); } if (t.dataset.edit) { const [key,id] = t.dataset.edit.split(":"); edit(key,id); } if (t.dataset.invoice) createInvoice(t.dataset.invoice); if (t.dataset.paydriver) payDriver(t.dataset.paydriver); if (t.dataset.pdfinv) pdfInvoice(t.dataset.pdfinv); if (t.dataset.map) { const s = find(state.services, t.dataset.map); if (s) openMapForRoute(s.origin, s.dest); } if (t.dataset.miles) confirmRealMiles(t.dataset.miles); if (t.dataset.go) openView(t.dataset.go); });
  $("btnPdfExec").onclick = pdfExecutive; $("btnBackup").onclick = backup; $("fileImport").onchange = importBackup; $("btnDemo").onclick = seedDemo; $("pdfInvoices").onclick = pdfInvoices; $("pdfDrivers").onclick = pdfDrivers; $("exportCsv").onclick = exportCsv;
  $("btnResetSystem") && ($("btnResetSystem").onclick = resetSystem);
  $("sDate").value = today(); $("payDate").value = today(); $("retDate").value = today(); $("cfDate").value = today();
}
function openView(id) { document.querySelectorAll("#tabs button").forEach(b=>b.classList.toggle("active", b.dataset.view===id)); document.querySelectorAll(".view").forEach(v=>v.classList.toggle("hidden", v.id!==id)); const active=document.querySelector(`#tabs button[data-view="${id}"] span`); const filterBar=document.querySelector(".filters"); if(filterBar)filterBar.hidden=!["dashboard","servicios"].includes(id); document.querySelectorAll("#tabs button").forEach(b=>b.setAttribute("aria-current",b.dataset.view===id?"page":"false")); window.scrollTo(0,0); if($("pageTitle") && active) $("pageTitle").textContent=active.textContent; $("sidebar")?.classList.remove("open"); $("sidebarOverlay")?.classList.remove("open"); render(); }
function edit(key,id) { const x = find(state[key], id); if (!x) return; const fill = pairs => pairs.forEach(([a,b]) => $(a).value = b ?? ""); if(key==="clients"){fill([["cId",id],["cName",x.name],["cPhone",x.phone],["cEmail",x.email],["cCity",x.city],["cAddress",x.address],["cMileRate",x.mileRate],["cType",x.type||"Individual"],["cStatus",x.status||"Activo"],["cNotes",x.notes]]);openView("clientes");} if(key==="drivers"){fill([["dId",id],["dName",x.name],["dPhone",x.phone],["dPct",x.pct],["dRet",x.retention],["dLic",x.lic],["dLicExpiry",x.licExpiry],["dEmail",x.email],["dStatus",x.status]]);openView("choferes");} if(key==="providers"){fill([["pId",id],["pName",x.name],["pPct",x.pct],["pPhone",x.phone],["pStatus",x.status]]);openView("proveedores");} if(key==="vehicles"){fill([["vId",id],["vUnit",x.unit],["vPlate",x.plate],["vVin",x.vin],["vExp",x.exp],["vInsurance",x.insuranceExpiry],["vMaintenance",x.nextMaintenance],["vOdometer",x.odometer],["vStatus",x.status]]);openView("flota");} if(key==="services"){fill([["sId",id],["sDate",x.date],["sClient",x.clientId],["sDriver",x.driverId],["sProvider",x.providerId],["sVehicle",x.vehicleId],["sOrigin",x.origin],["sDest",x.dest],["sType",x.type],["sRate",x.mileRate??state.cfg.mileRate],["sDispatch",x.dispatchStatus||"Asignado"],["sBase",x.base],["sMiles",x.miles],["sTolls",x.tolls],["sExpenses",x.expenses],["sStatus",x.status],["sNotes",x.notes]]); if($("sMiles")) $("sMiles").dataset.auto="0"; openView("servicios"); updateRouteEstimate(false);} if(key==="cashflow"){fill([["cfId",id],["cfDate",x.date],["cfType",x.type],["cfCategory",x.category],["cfMethod",x.method],["cfAmount",x.amount],["cfDetail",x.detail]]);openView("caja");}  workspaceTools.showForm(key); }
function backup() { const blob = new Blob([JSON.stringify({format:"nexus-transport-supabase-v18",ownerId:currentUser?.id,state},null,2)], {type:"application/json"}); const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `nexus-transport-backup-${today()}.json`; a.click(); URL.revokeObjectURL(a.href); }
async function importBackup(e) {
  const f=e.target.files[0]; e.target.value=""; if(!f||!currentUser)return;
  if(f.size>8*1024*1024)return alert("Respaldo demasiado grande.");
  try{
    const raw=JSON.parse(await f.text());
    if(raw.format!=="nexus-transport-supabase-v18"||raw.ownerId!==currentUser.id||!raw.state||Array.isArray(raw.state))throw Error("Solo se aceptan respaldos V18 de esta cuenta. No se importan datos históricos.");
    if(!confirm("Esto reemplaza el espacio de trabajo actual. ¿Restaurar respaldo V18?"))return;
    backup(); state=mergeState(raw.state); await save();
    alert(dirty?"Restauración local pendiente de sincronizar.":"Respaldo restaurado.");
  }catch(error){alert(error.message||"Archivo inválido.");}
}
function seedDemo() { const c={id:uid("cli"),name:"Cliente Demo",phone:"787-000-0000",city:"San Juan"}; const d={id:uid("drv"),name:"Chofer Demo",phone:"787-000-0001",pct:70,retention:10,status:"Activo"}; const p={id:uid("prov"),name:"Proveedor Demo",pct:10,status:"Activo"}; const v={id:uid("veh"),unit:"Unidad 01",plate:"ABC-123",status:"Activo"}; state.clients.push(c); state.drivers.push(d); state.providers.push(p); state.vehicles.push(v); state.services.push({id:uid("srv"),no:nextNo("SRV",state.services),date:today(),clientId:c.id,driverId:d.id,providerId:p.id,vehicleId:v.id,origin:"San Juan",dest:"Ponce",type:"Grúa",base:250,miles:74.8,routeAuto:true,tolls:12,expenses:35,status:"Pendiente",notes:"Servicio demo"}); save(); }
function exportCsv() { const rows = [["fecha","servicio","cliente","chofer","origen","destino","total","estado"], ...state.services.map(s=>[s.date,s.no,clientName(s.clientId),driverName(s.driverId),s.origin,s.dest,serviceTotal(s),s.status])]; const csv = rows.map(r=>r.map(v=>`"${String(v??"").replaceAll('"','""')}"`).join(",")).join("\n"); const blob=new Blob([csv],{type:"text/csv"}); const a=document.createElement("a"); a.href=URL.createObjectURL(blob); a.download=`servicios-${today()}.csv`; a.click(); URL.revokeObjectURL(a.href); }
function pdfSafeName(text) { return String(text || "documento").replace(/[^a-z0-9_-]+/gi, "_").slice(0, 80); }
function pdfMoneyValue(n) { return Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function addPdfHeader(docp, title, subtitle = "") {
  const cfg = state.cfg || {};
  const W = docp.internal.pageSize.getWidth();
  let y = 16;
  if (cfg.logoDataUrl) {
    try {
      const type = String(cfg.logoDataUrl).includes("image/png") ? "PNG" : "JPEG";
      docp.addImage(cfg.logoDataUrl, type, (W - 34) / 2, y, 34, 34);
      y += 40;
    } catch (err) { console.warn("Logo PDF omitido", err); }
  }
  docp.setFont("helvetica", "bold");
  docp.setFontSize(15);
  docp.text((cfg.name || "Nexus Transport PR").toUpperCase(), W / 2, y, { align: "center" });
  y += 6;
  docp.setFont("helvetica", "normal");
  docp.setFontSize(8.5);
  [cfg.address, cfg.phone ? `Tel: ${cfg.phone}` : "", cfg.email, cfg.web, cfg.taxId ? `Reg./ID: ${cfg.taxId}` : ""].filter(Boolean).forEach(line => {
    docp.text(String(line), W / 2, y, { align: "center" }); y += 4.5;
  });
  y += 3;
  docp.setDrawColor(25, 55, 95); docp.setLineWidth(.5); docp.line(16, y, W - 16, y); y += 9;
  docp.setFont("helvetica", "bold"); docp.setFontSize(13); docp.text(title.toUpperCase(), W / 2, y, { align: "center" }); y += 6;
  if (subtitle) { docp.setFont("helvetica", "normal"); docp.setFontSize(9); docp.text(subtitle, W / 2, y, { align: "center" }); y += 6; }
  return y + 2;
}
function addFooter(docp) {
  const pages = docp.internal.getNumberOfPages();
  const W = docp.internal.pageSize.getWidth();
  const H = docp.internal.pageSize.getHeight();
  for (let i = 1; i <= pages; i++) {
    docp.setPage(i); docp.setFont("helvetica", "normal"); docp.setFontSize(8); docp.setTextColor(90);
    docp.line(16, H - 18, W - 16, H - 18);
    docp.text("Documento generado automáticamente por Nexus Transport PR", 16, H - 10);
    docp.text(`Página ${i} de ${pages}`, W - 16, H - 10, { align: "right" });
    docp.setTextColor(0);
  }
}
function ensureSpace(docp, y, needed = 20) { if (y + needed > 275) { docp.addPage(); return 20; } return y; }
function pdfTable(docp, headers, rows, x, y, widths) {
  docp.setFontSize(8); docp.setFont("helvetica", "bold"); docp.setFillColor(235, 240, 247); docp.rect(x, y - 5, widths.reduce((a,b)=>a+b,0), 8, "F");
  let cx = x; headers.forEach((h,i)=>{ docp.text(String(h), cx + 1.5, y); cx += widths[i]; }); y += 6;
  docp.setFont("helvetica", "normal");
  rows.forEach(row => { y = ensureSpace(docp, y, 12); cx = x; row.forEach((cell,i)=>{ const txt = docp.splitTextToSize(String(cell ?? ""), widths[i] - 3).slice(0,2); docp.text(txt, cx + 1.5, y); cx += widths[i]; }); docp.setDrawColor(230); docp.line(x, y + 2, x + widths.reduce((a,b)=>a+b,0), y + 2); y += 8; });
  return y;
}
function pdfExecutive() {
  const { jsPDF } = window.jspdf; const docp = new jsPDF({ unit:"mm", format:"letter" });
  let y = addPdfHeader(docp, "Reporte Ejecutivo", `Fecha: ${today()}`);
  const billed=state.invoices.reduce((a,i)=>a+num(i.total),0), paid=state.payments.reduce((a,p)=>a+num(p.amount),0), pending=state.invoices.reduce((a,i)=>a+invBalance(i),0);
  const driverDue = driverBalances().reduce((a,d)=>a+num(d.payable),0), held = driverBalances().reduce((a,d)=>a+num(d.heldRetention),0);
  y = pdfTable(docp, ["Concepto", "Total"], [["Servicios", state.services.length],["Facturas", state.invoices.length],["Facturado", `$${pdfMoneyValue(billed)}`],["Cobrado", `$${pdfMoneyValue(paid)}`],["Por cobrar", `$${pdfMoneyValue(pending)}`],["A pagar choferes", `$${pdfMoneyValue(driverDue)}`],["Retenciones retenidas", `$${pdfMoneyValue(held)}`]], 28, y, [90, 55]);
  y += 8; docp.setFont("helvetica","bold"); docp.setFontSize(10); docp.text("Servicios recientes", 16, y); y += 7;
  const rows = filteredServices().slice(0, 20).map(s=>[s.no, clientName(s.clientId), driverName(s.driverId), `${s.origin} → ${s.dest}`, `${num(s.miles).toFixed(2)} mi`, money(serviceTotal(s)), s.status]);
  pdfTable(docp, ["Servicio","Cliente","Chofer","Ruta","Millas","Total","Estado"], rows, 10, y, [21,28,28,45,18,24,22]);
  addFooter(docp); docp.save(`Reporte_Ejecutivo_${today()}.pdf`);
}
function pdfInvoices() {
  const { jsPDF } = window.jspdf; const docp = new jsPDF({ unit:"mm", format:"letter" });
  let y = addPdfHeader(docp, "Reporte de Facturas", `Fecha: ${today()}`);
  const rows = state.invoices.map(i=>[i.no, i.date, clientName(i.clientId), find(state.services,i.serviceId)?.no || "", money(i.total), money(i.paid), money(invBalance(i)), i.status]);
  pdfTable(docp, ["Factura","Fecha","Cliente","Servicio","Total","Pagado","Balance","Estado"], rows, 8, y, [22,22,35,24,24,24,24,22]);
  addFooter(docp); docp.save(`Reporte_Facturas_${today()}.pdf`);
}
function pdfDrivers() {
  const { jsPDF } = window.jspdf; const docp = new jsPDF({ unit:"mm", format:"letter" });
  let y = addPdfHeader(docp, "Reporte de Choferes", `Fecha: ${today()}`);
  const rows = driverBalances().map(d=>[d.name, d.services, money(d.gross), money(d.commission), money(d.paid), money(d.payable), money(d.heldRetention)]);
  pdfTable(docp, ["Chofer","Servicios","Bruto","Comisión","Pagado","A pagar","Retenido"], rows, 10, y, [40,20,27,27,27,27,27]);
  addFooter(docp); docp.save(`Reporte_Choferes_${today()}.pdf`);
}
function pdfInvoice(id) {
  const { jsPDF } = window.jspdf; const i=find(state.invoices,id); if(!i)return;
  const s = find(state.services, i.serviceId) || {}; const c = find(state.clients, i.clientId) || {};
  const docp = new jsPDF({ unit:"mm", format:"letter" });
  let y = addPdfHeader(docp, `Factura ${i.no}`, `Fecha: ${i.date}`);
  const W = docp.internal.pageSize.getWidth();
  docp.setFont("helvetica","bold"); docp.setFontSize(10); docp.text("CLIENTE", 16, y); docp.text("DETALLE DEL DOCUMENTO", W - 16, y, {align:"right"}); y += 6;
  docp.setFont("helvetica","normal"); docp.setFontSize(9);
  docp.text(c.name || clientName(i.clientId), 16, y); docp.text(`Factura: ${i.no}`, W - 16, y, {align:"right"}); y += 5;
  if (c.phone) docp.text(`Tel: ${c.phone}`, 16, y);
  docp.text(`Estado: ${i.status}`, W - 16, y, {align:"right"}); y += 5;
  if (c.email) { docp.text(`Email: ${c.email}`, 16, y); y += 5; }
  if (c.address) { docp.text(docp.splitTextToSize(`Dirección: ${c.address}`, 90), 16, y); y += 8; }
  y += 5;
  const desc = `${s.type || "Servicio de transporte"} · ${s.origin || ""} → ${s.dest || ""} · ${num(s.miles).toFixed(2)} millas`;
  pdfTable(docp, ["Descripción", "Cantidad", "Precio"], [[desc, "1", money(i.total)]], 16, y, [125, 25, 38]);
  y += 32;
  const paid = num(i.paid), balance = invBalance(i), taxRate = num(state.cfg.taxRate);
  const subtotal = taxRate ? num(i.total) / (1 + taxRate / 100) : num(i.total);
  const tax = num(i.total) - subtotal;
  const tx = W - 76;
  docp.setFont("helvetica","bold"); docp.setFontSize(10);
  [["Subtotal", subtotal], [`IVU (${taxRate}%)`, tax], ["TOTAL", i.total], ["Pagado", paid], ["Balance", balance]].forEach(([label,val], idx)=>{ docp.text(label, tx, y); docp.text(`$${pdfMoneyValue(val)}`, W - 16, y, {align:"right"}); y += idx===2 ? 7 : 6; });
  y += 18; docp.setFont("helvetica","normal"); docp.text("______________________________", 22, y); docp.text("______________________________", W - 86, y); y += 5;
  docp.text("Cliente", 52, y, {align:"center"}); docp.text(state.cfg.repName || "Representante autorizado", W - 52, y, {align:"center"});
  addFooter(docp); docp.save(`${pdfSafeName(i.no)}_${today()}.pdf`);
}

state = normalizeOperationalState(state);

/* V18 Operations */
const dispatchStates=["Asignado","En ruta","En sitio","En traslado","Completado","Cancelado"];
function effectiveFormRate(){const client=find(state.clients,$("sClient")?.value); const explicit=$("sRate")?.value; return cents(explicit!==""&&explicit!=null?explicit:client?.mileRate??state.cfg.mileRate);}
function updateServiceQuote(){if(!$("serviceQuote"))return; const rate=effectiveFormRate(); const total=cents(num($("sBase").value)+rate*num($("sMiles").value)+num($("sTolls").value)+num($("sExpenses").value)); $("serviceQuote").textContent="Tarifa "+money(rate)+"/mi · Total estimado "+money(total);}
function dispatchStatus(s){return s.status==="Cancelado"?"Cancelado":dispatchStates.includes(s.dispatchStatus)?s.dispatchStatus:"Asignado";}
function renderDispatch(){
 if(!$("dispatchBoard"))return;
 const rows=state.services.slice().sort((a,b)=>String(b.date).localeCompare(String(a.date)));
 const metric=(l,v)=>'<div class="kpi"><span>'+escapeHtml(l)+'</span><strong>'+escapeHtml(v)+'</strong></div>';
 $("dispatchSummary").innerHTML=metric("Órdenes activas",rows.filter(s=>!["Completado","Cancelado"].includes(dispatchStatus(s))).length)+metric("Completadas",rows.filter(s=>dispatchStatus(s)==="Completado").length)+metric("Millas confirmadas",rows.filter(s=>s.milesVerified&&dispatchStatus(s)!=="Cancelado").reduce((a,s)=>a+num(s.miles),0).toFixed(1));
 $("dispatchBoard").innerHTML=dispatchStates.map(st=>'<article class="dispatch-column"><h3>'+escapeHtml(st)+' · '+rows.filter(s=>dispatchStatus(s)===st).length+'</h3>'+rows.filter(s=>dispatchStatus(s)===st).map(s=>{
 const next=dispatchStates[dispatchStates.indexOf(st)+1];
 return '<div class="dispatch-card"><strong>'+escapeHtml(s.no)+' · '+escapeHtml(clientName(s.clientId))+'</strong><p>'+escapeHtml(s.origin)+' → '+escapeHtml(s.dest)+'</p><p>'+escapeHtml(driverName(s.driverId))+' · '+escapeHtml(s.date)+' · '+money(serviceTotal(s))+'</p><div class="actions"><button class="miniBtn" data-map="'+escapeHtml(s.id)+'">Ruta</button><button class="miniBtn" data-edit="services:'+escapeHtml(s.id)+'">Ver orden</button>'+(!["Completado","Cancelado"].includes(st)?'<button class="miniBtn" data-dispatch="'+escapeHtml(s.id)+'">→ '+escapeHtml(next)+'</button>':'')+'</div></div>';
 }).join("")+'</article>').join("");
}
function shiftDay(date,days){const d=new Date(date+"T12:00:00Z");d.setUTCDate(d.getUTCDate()+days);return d.toISOString().slice(0,10);}
function currentThursday(){const now=today();const day=new Date(now+"T12:00:00Z").getUTCDay();return shiftDay(now,-((day+3)%7));}
function weeklyData(){
 const start=$("weekStart")?.value||currentThursday();const valid=/^\d{4}-\d{2}-\d{2}$/.test(start)&&new Date(start+"T12:00:00Z").getUTCDay()===4;
 if(!valid)return null;
 const end=shiftDay(start,7);const within=x=>x.date>=start&&x.date<end;
 const services=state.services.filter(s=>within(s)&&serviceIsCommissionable(s));
 const billed=state.invoices.filter(within).reduce((a,x)=>a+num(x.total),0);
 const collected=state.payments.filter(within).reduce((a,x)=>a+num(x.amount),0);
 const inflow=state.cashflow.filter(x=>within(x)&&x.type==="Ingreso").reduce((a,x)=>a+num(x.amount),0);
 const outflow=state.cashflow.filter(x=>within(x)&&x.type==="Gasto").reduce((a,x)=>a+num(x.amount),0);
 const drivers=state.drivers.map(d=>{const own=services.filter(s=>s.driverId===d.id);const gross=cents(own.reduce((a,s)=>a+serviceTotal(s)*num(s.driverPct??d.pct)/100,0));const retention=cents(own.reduce((a,s)=>a+serviceTotal(s)*num(s.driverPct??d.pct)/100*num(s.driverRetention??d.retention)/100,0));const paid=cents(state.driverPayouts.filter(x=>x.driverId===d.id&&within(x)).reduce((a,x)=>a+num(x.amount),0));return {name:d.name,services:own.length,gross,retention,net:cents(gross-retention),paid};});
 return {start,end,billed:cents(billed),collected:cents(collected),inflow:cents(inflow),outflow:cents(outflow),net:cents(inflow-outflow),serviceCount:services.length,drivers};
}
function renderWeekly(){
 if(!$("weekStart"))return; if(!$("weekStart").value)$("weekStart").value=currentThursday();
 const w=weeklyData();
 if(!w){$("weekEnd").value="";$("weekKpis").textContent="Selecciona una fecha que sea jueves.";$("tblWeekDrivers").innerHTML="";return;}
 $("weekEnd").value=w.end;
 $("weekKpis").innerHTML=[["Facturado",money(w.billed)],["Cobrado",money(w.collected)],["Salidas de caja",money(w.outflow)],["Caja neta",money(w.net)],["Servicios",w.serviceCount]].map(([l,v])=>'<div class="kpi"><span>'+l+'</span><strong>'+v+'</strong></div>').join("");
 table("tblWeekDrivers",["Chofer","Servicios","Bruto","Retención","Neto devengado","Pagos del período"],w.drivers.map(d=>[d.name,d.services,money(d.gross),money(d.retention),money(d.net),money(d.paid)].map(v=>'<td>'+escapeHtml(v)+'</td>')));
 table("tblClosings",["Inicio","Fin","Cobrado","Caja neta","Guardado"],state.weeklyClosings.slice().reverse().map(x=>[x.start,x.end,money(x.collected),money(x.net),x.createdAt?.slice(0,10)].map(v=>'<td>'+escapeHtml(v)+'</td>')));
}
function renderEvidence(){if(!$("tblEvidence"))return;const imageCell=(data,prefix,alt)=>typeof data==="string"&&data.startsWith(prefix)&&/^[A-Za-z0-9+/=]+$/.test(data.slice(prefix.length))?'<img class="evidence-photo" alt="'+alt+'" src="'+data+'">':"—";table("tblEvidence",["Servicio","Fecha","Recibido por","Constancia","Foto","Firma"],state.evidence.map(e=>[escapeHtml(find(state.services,e.serviceId)?.no||"—"),escapeHtml(e.date),escapeHtml(e.signer),escapeHtml(e.note),imageCell(e.photo,"data:image/jpeg;base64,","Foto"),imageCell(e.signature,"data:image/png;base64,","Firma electrónica")].map(x=>'<td>'+x+'</td>')));}
async function compressPhoto(file){
 if(!file)return ""; if(!["image/jpeg","image/png","image/webp"].includes(file.type)||file.size>12*1024*1024)throw Error("Imagen inválida o mayor de 12 MB.");
 const image=await createImageBitmap(file);const scale=Math.min(1,900/Math.max(image.width,image.height));const canvas=document.createElement("canvas");canvas.width=Math.max(1,Math.round(image.width*scale));canvas.height=Math.max(1,Math.round(image.height*scale));const ctx=canvas.getContext("2d");ctx.fillStyle="#fff";ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(image,0,0,canvas.width,canvas.height);image.close();const data=canvas.toDataURL("image/jpeg",.65);if(data.length>250000)throw Error("Imagen demasiado grande después de comprimir.");return data;
}
function bindModern(){
 ["sBase","sRate","sMiles","sTolls","sExpenses","sOrigin","sDest"].forEach(id=>$(id)?.addEventListener("input",updateServiceQuote));
 $("sClient")?.addEventListener("change",()=>{$("sRate").value="";updateServiceQuote();});
 ["dPct","dRet","pPct"].forEach(id=>{if($(id)){ $(id).min="0";$(id).max="100"; }});
 ["sBase","sMiles","sTolls","sExpenses","payAmount","retAmount","cfAmount","cfgMile","cfgTaxRate"].forEach(id=>{if($(id))$(id).min="0";});
 $("weekStart").value=currentThursday();$("weekStart").onchange=renderWeekly;
 $("btnWeekCurrent").onclick=()=>{$("weekStart").value=currentThursday();renderWeekly();};
 $("btnSaveClose").onclick=async()=>{const w=weeklyData();if(!w)return alert("Selecciona un jueves.");if(state.weeklyClosings.some(x=>x.start===w.start))return alert("Ya existe un cierre guardado para esa semana.");if(!confirm("Guardar instantánea del período "+w.start+" al "+w.end+"?"))return;state.weeklyClosings.push({...w,id:uid("close"),createdAt:stamp()});await save();};
 $("btnPrintClose").onclick=()=>{const w=weeklyData();if(!w)return alert("Selecciona un jueves.");const docp=new window.jspdf.jsPDF();addPdfHeader(docp,"Cierre semanal",w.start+" al "+w.end);docp.setFontSize(11);docp.text("Facturado: "+money(w.billed)+"   Cobrado: "+money(w.collected),14,55);docp.text("Entradas: "+money(w.inflow)+"   Salidas: "+money(w.outflow)+"   Neto: "+money(w.net),14,63);pdfTable(docp,["Chofer","Servicios","Bruto","Retenido","Neto","Pagado"],w.drivers.map(d=>[d.name,String(d.services),money(d.gross),money(d.retention),money(d.net),money(d.paid)]),14,75,[50,20,28,28,28,28]);addFooter(docp);docp.save("cierre-"+w.start+".pdf");};
 $("formEvidence").onsubmit=async e=>{e.preventDefault();const owner=currentUser?.id,serviceId=$("evService").value,signer=$("evSigner").value.trim(),note=$("evNote").value.trim(),button=e.currentTarget.querySelector("button[type=submit]");if(!owner||!find(state.services,serviceId)||!signer||!note)return;button.disabled=true;try{const signature=readSignature();const photo=await compressPhoto($("evPhoto").files[0]);if(currentUser?.id!==owner)return;state.evidence.push({id:uid("ev"),serviceId,signer,note,photo,signature,consent:!!signature,date:today(),createdAt:stamp()});$("formEvidence").reset();clearSignature();await save();}catch(err){alert(err.message||"No se pudo guardar la evidencia.");}finally{button.disabled=false;}};
 document.body.addEventListener("click",async e=>{const btn=e.target.closest("button[data-dispatch]");if(!btn)return;const s=find(state.services,btn.dataset.dispatch);if(!s)return;const next=dispatchStates[dispatchStates.indexOf(dispatchStatus(s))+1];if(!next||next==="Cancelado")return;s.dispatchStatus=next;s.updatedAt=stamp();await save();});
}


function safePaymentLink(raw){try{const u=new URL(raw);return u.protocol==="https:"&&u.hostname==="buy.stripe.com"&&!u.username&&!u.password?u.href:"";}catch{return "";}}
let signatureInk=false,signing=false,signatureOwner=null,installPrompt=null,portalLoading=false,portalGeneration=0;
function clearSignature(){const canvas=$("signaturePad");if(canvas)canvas.getContext("2d").clearRect(0,0,canvas.width,canvas.height);signatureInk=false;signing=false;signatureOwner=null;}
function readSignature(){if(!signatureInk)return "";if(signatureOwner!==currentUser?.id)throw Error("Vuelve a capturar la firma.");if(!$("signatureConsent").checked)throw Error("Confirma el consentimiento de la persona que firma.");return $("signaturePad").toDataURL("image/png");}
function bindSignature(){const canvas=$("signaturePad");const ctx=canvas.getContext("2d");ctx.strokeStyle="#173b3d";ctx.lineWidth=3;ctx.lineCap="round";ctx.lineJoin="round";const xy=e=>{const rect=canvas.getBoundingClientRect();return [(e.clientX-rect.left)*canvas.width/rect.width,(e.clientY-rect.top)*canvas.height/rect.height];};canvas.addEventListener("pointerdown",e=>{if(!currentUser||e.button>0)return;e.preventDefault();signing=true;signatureOwner=currentUser.id;canvas.setPointerCapture(e.pointerId);ctx.beginPath();ctx.moveTo(...xy(e));});canvas.addEventListener("pointermove",e=>{if(!signing)return;e.preventDefault();ctx.lineTo(...xy(e));ctx.stroke();signatureInk=true;});for(const ev of ["pointerup","pointercancel","lostpointercapture"])canvas.addEventListener(ev,()=>{signing=false;});$("btnClearSignature").onclick=clearSignature;}
function renderPortalOptions(){if(!$("portalService"))return;options("portalService",state.services.filter(s=>!["Completado","Cancelado"].includes(dispatchStatus(s))),s=>s.no+" · "+clientName(s.clientId));}
function portalMessage(t){$("portalAdminMsg").textContent=t;}
async function refreshPortal(){
 if(!currentUser||portalLoading||$("despacho").classList.contains("hidden"))return;
 const owner=currentUser.id,token=++portalGeneration;portalLoading=true;
 try{
 const [a,e]=await Promise.all([supabase.from("transport_driver_assignments").select("service_id,service_number,driver_user_id,active,updated_at").eq("owner_id",owner).order("updated_at",{ascending:false}),supabase.from("transport_driver_events").select("service_id,driver_user_id,status,latitude,longitude,accuracy_m,created_at").eq("owner_id",owner).order("created_at",{ascending:false}).limit(100)]);
 if(currentUser?.id!==owner||token!==portalGeneration)return;if(a.error||e.error)throw a.error||e.error;
 table("tblPortalAssignments",["Orden","Cuenta del chofer","Estado","Acción"],(a.data||[]).map(x=>['<td>'+escapeHtml(x.service_number)+'</td>','<td><code>'+escapeHtml(x.driver_user_id)+'</code></td>','<td>'+(x.active?"Activa":"Revocada")+'</td>','<td>'+(x.active?'<button class="miniBtn danger" data-unassign="'+escapeHtml(x.service_id)+'">Revocar</button>':"—")+'</td>']));
 $("portalEvents").replaceChildren();
 const active=new Map((a.data||[]).filter(x=>x.active).map(x=>[x.service_id,x.driver_user_id]));
 const relevant=(e.data||[]).filter(x=>active.get(x.service_id)===x.driver_user_id);
 for(const x of relevant.slice(0,30)){const el=document.createElement("div");el.className="listItem";const desc=document.createElement("div");desc.textContent=(find(state.services,x.service_id)?.no||x.service_id)+" · "+x.status+" · "+new Date(x.created_at).toLocaleString("es-PR",{timeZone:"America/Puerto_Rico"});el.append(desc);if(x.latitude!=null&&x.longitude!=null){const l=document.createElement("a");l.textContent="Ver ubicación";l.href="https://www.google.com/maps/search/?api=1&query="+encodeURIComponent(x.latitude+","+x.longitude);l.target="_blank";l.rel="noopener noreferrer";el.append(l);}if(x.status!=="Ubicación"&&find(state.services,x.service_id)){const b=document.createElement("button");b.className="miniBtn";b.textContent="Aplicar estado";b.onclick=async()=>{const s=find(state.services,x.service_id);if(currentUser?.id!==owner||!s||dispatchStatus(s)==="Cancelado")return;const latest=relevant.find(y=>y.service_id===x.service_id&&y.status!=="Ubicación");if(latest!==x)return portalMessage("Solo se permite aplicar el estado más reciente.");if(dispatchStates.indexOf(x.status)<dispatchStates.indexOf(dispatchStatus(s)))return portalMessage("No se retrocede una orden completada.");s.dispatchStatus=x.status;s.updatedAt=stamp();await save();portalMessage("Estado aplicado al registro de operación.");};el.append(b);}$("portalEvents").append(el);}
 }catch(err){portalMessage("No se pudo actualizar el portal: "+err.message);}finally{portalLoading=false;}
}
function bindPro(){
 bindSignature();
 window.addEventListener("beforeinstallprompt",e=>{e.preventDefault();installPrompt=e;});
 $("btnInstallTransport").onclick=async()=>{if(installPrompt){await installPrompt.prompt();installPrompt=null;}else alert("En iPhone: Safari → Compartir → Agregar a pantalla de inicio. En Android/Chrome o computadora: menú del navegador → Instalar aplicación, si está disponible.");};
 $("formDriverAccess").onsubmit=async e=>{e.preventDefault();const owner=currentUser?.id,s=find(state.services,$("portalService").value),driver=$("portalDriverId").value.trim();if(!owner||!s||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(driver)||driver===owner)return portalMessage("Selecciona una orden y un ID de cuenta válido.");if(!confirm("¿Compartir los datos de ruta de esta orden con la cuenta indicada?"))return;const {error}=await supabase.from("transport_driver_assignments").upsert({owner_id:owner,service_id:s.id,driver_user_id:driver,service_number:s.no,origin:s.origin,destination:s.dest,service_date:s.date,active:true,updated_at:stamp()},{onConflict:"owner_id,service_id"});portalMessage(error?"No se pudo asignar: "+error.message:"Orden asignada.");if(!error)await refreshPortal();};
 document.body.addEventListener("click",async e=>{const btn=e.target.closest("button[data-unassign],button[data-paylink]");if(!btn)return;if(btn.dataset.unassign){if(!currentUser||!confirm("¿Revocar el acceso del chofer a esta orden?"))return;const {error}=await supabase.from("transport_driver_assignments").update({active:false,updated_at:stamp()}).eq("owner_id",currentUser.id).eq("service_id",btn.dataset.unassign);portalMessage(error?error.message:"Acceso revocado.");await refreshPortal();}else if(btn.dataset.paylink){const i=find(state.invoices,btn.dataset.paylink),link=safePaymentLink(state.cfg.paymentLink);if(!i||!link)return;const msg="Factura "+i.no+" · Balance "+money(invBalance(i))+" · Enlace de pago: "+link+" · Verifica el importe antes de pagar.";try{if(navigator.share)await navigator.share({text:msg});else{await navigator.clipboard.writeText(msg);alert("Enlace copiado. El cobro debe conciliarse manualmente.");}}catch(err){if(err.name!=="AbortError")alert(msg);}}});
 document.querySelector('#tabs button[data-view="despacho"]').addEventListener("click",()=>setTimeout(refreshPortal,0));setInterval(()=>{if(!document.hidden)refreshPortal();},15000);
 supabase.auth.onAuthStateChange((event)=>{if(event==="SIGNED_OUT"){clearSignature();portalGeneration++;$("tblPortalAssignments").replaceChildren();$("portalEvents").replaceChildren();}});
}

const workspaceTools=createWorkspaces({state:()=>state,num,money,cents,today,escapeHtml,serviceTotal,invBalance,serviceIsCommissionable,filteredServices,driverBalance,driverBalances,addPdfHeader,currentThursday,edit,openView});
bind(); bindModern(); bindPro(); workspaceTools.bind(); render(); initSupabase();
supabase.auth.onAuthStateChange((event)=>{if(event==="SIGNED_OUT")workspaceTools.reset();});
if("serviceWorker" in navigator && location.protocol==="https:") navigator.serviceWorker.register("./transport-sw.js").catch(console.error);
