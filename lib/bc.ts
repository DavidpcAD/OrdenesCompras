// Cliente de Business Central (SaaS) por OAuth client-credentials (S2S),
// usando las APIs PERSONALIZADAS de Adelante (publisher 'adelante', v1.0):
//   - Items:  grupo 'inventory'  -> entitySet 'items'   (page 50125 ItemAPI)
//   - Obras:  grupo 'project'     -> entitySet 'jobs'    (page 50170 JobAPI)
// La compañía sale de BC_COMPANY_ID (GUID). El tenant/environment se deducen
// de BC_BASE_URL (o de BC_TENANT_ID/BC_ENVIRONMENT).

import type { OrdenLinea } from "./types.ts";
import type { LineaBcDestino, DestinoLineaBc } from "./destino-lineas.ts";
import { claveVariante } from "./variantes.ts";
import { codigoDeItem } from "./unidad.ts";
import { almacenDeLinea, almacenVigente } from "./helpers.ts";
import { cotejarLineas, type Cotejo, type LineaApp, type LineaBc } from "./bc-conciliacion.ts";
import type { FacturaBcPeriodo } from "./barrido-bc.ts";
import { importeDelCargo, tipoDeFacturaBc, type FacturaMismoNumero } from "./cargo-recibido.ts";
import { duenoDeLaFactura, facturaNoSirve, pruebaQueYaEntro } from "./factura-ajena.ts";
import { CAMPOS_FICHA, fichaDeOdata, type ProveedorFicha } from "./proveedores.ts";

type TokenCache = { token: string; exp: number };
let tokenCache: TokenCache | null = null;

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Falta la variable de entorno ${name}`);
  return v;
}

function soloGuid(v?: string): string | null {
  const m = (v ?? "").match(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/);
  return m ? m[0] : null;
}

// Tenant y entorno de BC. Salen de BC_BASE_URL (que los trae en la ruta) o, si esa
// no los tiene, de BC_TENANT_ID + BC_ENVIRONMENT.
//
// NO se asume ningún entorno: si no viene por ningún lado, FALLA. Antes caía a
// "Sandbox", y eso significaba que borrar o escribir mal una variable mandaba toda la
// app al entorno de PRUEBAS sin un solo error: los pedidos que Aprobación lanzaba en
// Production simplemente no aparecían, y nada explicaba por qué.
export function resolverEntornoBc(cfg: { baseUrl?: string; tenantId?: string; environment?: string }): { tenant: string; environment: string } {
  // Acepta ".../v2.0/{tenant}/{entorno}/api/..." y ".../v2.0/{tenant}/{entorno}".
  const m = (cfg.baseUrl ?? "").trim().match(/\/v2\.0\/([^/\s]+)\/([^/?#\s]+)/);
  if (m) return { tenant: m[1], environment: m[2] };
  const tenant = (cfg.tenantId ?? "").trim();
  const environment = (cfg.environment ?? "").trim();
  if (!tenant) throw new Error("Falta la variable de entorno BC_TENANT_ID");
  if (!environment) {
    throw new Error(
      "Falta el entorno de Business Central: definí BC_ENVIRONMENT (p.ej. Production) o " +
      "incluílo en BC_BASE_URL (.../v2.0/<tenant>/<entorno>). No se asume ninguno a propósito: " +
      "asumir 'Sandbox' hacía que la app trabajara contra el entorno de pruebas sin avisar."
    );
  }
  return { tenant, environment };
}

function tenantYEntorno(): { tenant: string; environment: string } {
  return resolverEntornoBc({
    baseUrl: process.env.BC_BASE_URL,
    tenantId: process.env.BC_TENANT_ID,
    environment: process.env.BC_ENVIRONMENT,
  });
}

// Raíz de una API personalizada de Adelante para un grupo dado.
function customRoot(group: string): string {
  const { tenant, environment } = tenantYEntorno();
  return `https://api.businesscentral.dynamics.com/v2.0/${tenant}/${environment}/api/adelante/${group}/v1.0`;
}

// Raíz de la API ESTÁNDAR v2.0 (la usa digitación; tiene itemVariants).
function stdRoot(): string {
  const { tenant, environment } = tenantYEntorno();
  return `https://api.businesscentral.dynamics.com/v2.0/${tenant}/${environment}/api/v2.0`;
}

let companyIdCache: string | null = null;

// Resuelve el id de la compañía. Preferimos resolver por NOMBRE listando
// /companies del API custom (así no dependemos de un GUID mal configurado y
// caemos en la compañía a la que la app SÍ tiene permiso). Fallback al GUID.
async function getCompanyId(): Promise<string> {
  if (companyIdCache) return companyIdCache;
  const nombre = process.env.BC_COMPANY || "ADELANTE_DESARROLLOS_NUEVA";
  try {
    const res = await bcFetch(`${customRoot("inventory")}/companies`, { cache: "no-store" });
    if (res.ok) {
      const data = await res.json();
      const lista: any[] = data.value ?? [];
      const comp = lista.find((c) => c.name === nombre || c.displayName === nombre) ?? lista[0];
      if (comp?.id) { companyIdCache = comp.id; return comp.id; }
    }
  } catch { /* cae al GUID configurado */ }
  const id = soloGuid(process.env.BC_COMPANY_ID);
  if (!id) throw new Error("No se pudo resolver la compañía de BC");
  companyIdCache = id;
  return id;
}

// El systemId de compañía para la API ESTÁNDAR (v2.0) puede diferir del que
// devuelve la API custom de Adelante. Resolvemos por nombre contra /companies estándar.
let stdCompanyIdCache: string | null = null;
async function getStdCompanyId(): Promise<string> {
  if (stdCompanyIdCache) return stdCompanyIdCache;
  const nombre = process.env.BC_COMPANY || "ADELANTE_DESARROLLOS_NUEVA";
  try {
    const res = await bcFetch(`${stdRoot()}/companies`, { cache: "no-store" });
    if (res.ok) {
      const data = await res.json();
      const lista: any[] = data.value ?? [];
      const comp = lista.find((c) => c.name === nombre || c.displayName === nombre) ?? lista[0];
      if (comp?.id) { stdCompanyIdCache = comp.id; return comp.id; }
    }
  } catch { /* cae al id de la API custom */ }
  return getCompanyId();
}

// El NOMBRE de la compañía (no el GUID). Lo pide el OData de páginas, que se
// direcciona `Company('NOMBRE')/Servicio`: medido contra Production, ese endpoint
// NO acepta `?company=<guid>` (contesta 404 Internal_CompanyNotFound) aunque sí lo
// acepten los web services de codeunit que usa el resto del archivo. Se resuelve
// contra /companies para que un renombre en BC no rompa la lectura.
let companyNameCache: string | null = null;
async function getCompanyName(): Promise<string> {
  if (companyNameCache) return companyNameCache;
  const nombre = process.env.BC_COMPANY || "ADELANTE_DESARROLLOS_NUEVA";
  try {
    const res = await bcFetch(`${customRoot("inventory")}/companies`, { cache: "no-store" });
    if (res.ok) {
      const lista: any[] = (await res.json()).value ?? [];
      const comp = lista.find((c) => (c.name ?? c.displayName) === nombre) ?? lista[0];
      const n = (comp?.name ?? comp?.displayName ?? "").toString().trim();
      if (n) { companyNameCache = n; return n; }
    }
  } catch { /* cae al nombre configurado */ }
  companyNameCache = nombre;
  return nombre;
}

// Lista de compañías visibles para la app (diagnóstico).
export async function bcCompanies(): Promise<{ id: string; name: string }[]> {
  const res = await bcFetch(`${customRoot("inventory")}/companies`, { cache: "no-store" });
  if (!res.ok) throw new Error(`BC ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return (data.value ?? []).map((c: any) => ({ id: c.id, name: c.name ?? c.displayName }));
}

async function getToken(force = false): Promise<string> {
  if (!force && tokenCache && tokenCache.exp > Date.now() + 60_000) return tokenCache.token;
  const tenant = env("BC_TENANT_ID");
  const body = new URLSearchParams({
    client_id: env("BC_CLIENT_ID"),
    client_secret: env("BC_CLIENT_SECRET"),
    scope: "https://api.businesscentral.dynamics.com/.default",
    grant_type: "client_credentials",
  });
  const res = await conTiempoLimite(fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body,
  }), bcFetchTimeoutMs(), "token de BC (login.microsoftonline.com)");
  if (!res.ok) throw new Error(`OAuth BC falló (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  tokenCache = { token: json.access_token, exp: Date.now() + (json.expires_in ?? 3600) * 1000 };
  return tokenCache.token;
}

// Tope de espera por CADA llamada a BC. Sale de BC_FETCH_TIMEOUT_MS por si hay que
// aflojarlo desde Azure sin esperar un despliegue; default 60 s, que al lado de los
// ~250 ms que tarda BC cuando está sano deja muchísimo aire y aun así corta años-luz
// antes del timeout de undici (~300 s por llamada, que apiladas daban la "media hora"
// que se congelaba "Enviar a aprobación" sin avisarle a nadie).
export function bcFetchTimeoutMs(): number {
  const v = Number(process.env.BC_FETCH_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 60_000;
}

// fetch contra BC con reintento ante 401: el Sandbox a veces resetea el binding
// S2S y el token cacheado deja de ser aceptado. En ese caso pedimos un token
// FRESCO y reintentamos una vez. Logueamos ms-diagnostics para ver el motivo real.
//
// CADA llamada lleva tope (conTiempoLimite): una sola que se cuelgue del lado de BC
// —un lock, un pico de concurrencia— dejaba la petición entera esperando el timeout de
// undici, y como "Enviar a aprobación" encadena ~12-18 de estas en serie, el botón se
// quedaba en "Enviando…" por minutos SIN un aviso, aunque el pedido ya estuviera creado
// en BC. Con el tope, una llamada trabada falla en <1 min y el llamador puede dejar la
// orden Abierta para reintentar. OJO: conTiempoLimite corre con Promise.race, así que no
// toca las opciones del fetch y no pisa el caché de Next de las lecturas de catálogo.
async function bcFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const baseHeaders = { ...(init.headers as Record<string, string> | undefined), Accept: "application/json" };
  const ms = bcFetchTimeoutMs();
  const run = (token: string) => conTiempoLimite(
    fetch(url, { ...init, headers: { ...baseHeaders, Authorization: `Bearer ${token}` } }),
    ms, `BC ${init.method ?? "GET"} ${url}`);
  let res = await run(await getToken());
  if (res.status === 401) {
    console.warn(`BC 401 en ${url} — reintento con token fresco. ms-diagnostics=${res.headers.get("ms-diagnostics") ?? "n/a"}`);
    res = await run(await getToken(true)); // fuerza token nuevo (binding pudo resetearse)
    if (res.status === 401) console.error(`BC 401 persiste tras token fresco en ${url}. ms-diagnostics=${res.headers.get("ms-diagnostics") ?? "n/a"}`);
  }
  return res;
}

async function listAll(group: string, entity: string): Promise<any[]> {
  const cid = await getCompanyId();
  let url: string | null = `${customRoot(group)}/companies(${cid})/${entity}`;
  const out: any[] = [];
  let guard = 0;
  while (url && guard++ < 50) {
    // Datos maestros (items, obras): se cachean 5 min para acelerar la carga.
    const res = await bcFetch(url, { next: { revalidate: 300 } } as RequestInit);
    if (!res.ok) throw new Error(`BC ${res.status} en ${url}: ${(await res.text()).slice(0, 250)}`);
    const data: any = await res.json();
    out.push(...(data.value ?? []));
    url = data["@odata.nextLink"] ?? null;
  }
  return out;
}

export type BcItem = { id: string; code: string; descripcion: string; unidad: string; unidadCompra?: string;
  lastDirectCost?: number; categoria?: string; reorderPoint?: number; safetyStock?: number; reorderQty?: number };
export type BcObra = { id: string; codigo: string; nombre: string };
export type BcAlmacen = { codigo: string; nombre: string };

// Una fila de `items` de la API custom -> BcItem. Compartido por el catálogo
// completo (bcItems) y por la carga por páginas (bcItemsPagina).
function mapearItem(i: any): BcItem {
  const code = i.No ?? i.no ?? i.number ?? "";
  const costCustom = Number(i.LastDirectCost ?? i.lastDirectCost ?? i.UnitCost ?? i.unitCost ?? 0) || undefined;
  const catCustom = (i.ItemCategoryCode ?? i.itemCategoryCode ?? "").toString().trim() || undefined;
  return {
    id: i.id ?? i.systemId ?? code,
    code,
    descripcion: i.Description ?? i.description ?? i.displayName ?? code,
    unidad: i.BaseUnitOfMeasure ?? i.baseUnitOfMeasure ?? i.baseUnitOfMeasureCode ?? "UND",
    // La unidad con la que se COMPRA, que no siempre es la base. El adhesivo
    // M06-0009 se consume en gramos (base GR) pero al proveedor se le pide por
    // ESTAÑON, y BC arma la línea del pedido con ESA unidad. Si la extensión AL
    // todavía no expone el campo, queda undefined y el llamador usa la base.
    unidadCompra: (i.PurchUnitOfMeasure ?? i.purchUnitOfMeasure ?? "").toString().trim() || undefined,
    lastDirectCost: costCustom,
    categoria: catCustom,
    reorderPoint: Number(i.reorderPoint ?? i.ReorderPoint ?? 0) || undefined,
    safetyStock: Number(i.safetyStockQuantity ?? i.SafetyStockQuantity ?? 0) || undefined,
    reorderQty: Number(i.reorderQuantity ?? i.ReorderQuantity ?? 0) || undefined,
  };
}

// UNA página del catálogo, para que Inventarios pinte las primeras filas sin
// esperar los 5000+ artículos. Va directo a la API custom con $top/$skip y SIN el
// enriquecido de la API estándar (costo/categoría), que es la parte cara: para la
// primera pintada alcanza código, descripción y unidad. `hayMas` dice si seguir.
export async function bcItemsPagina(top: number, skip: number): Promise<{ items: BcItem[]; hayMas: boolean }> {
  const cid = await getCompanyId();
  const url = `${customRoot("inventory")}/companies(${cid})/items?$orderby=no&$top=${top}&$skip=${skip}`;
  const res = await bcFetch(url, { next: { revalidate: 300 } } as RequestInit);
  if (!res.ok) throw new Error(`BC ${res.status} en items?$top=${top}&$skip=${skip}: ${(await res.text()).slice(0, 200)}`);
  const data: any = await res.json();
  const rows: any[] = data.value ?? [];
  return {
    items: rows.filter((i) => !(i.Blocked ?? i.blocked)).map(mapearItem),
    // Los bloqueados se filtran DESPUÉS, así que para saber si quedan más hay que
    // mirar cuántas filas trajo BC, no cuántas quedaron.
    hayMas: !!data["@odata.nextLink"] || rows.length >= top,
  };
}

let lastGoodItems: BcItem[] | null = null;
export async function bcItems(): Promise<BcItem[]> {
  try {
    const rows = await listAll("inventory", "items");
    let items: BcItem[] = rows.filter((i) => !(i.Blocked ?? i.blocked)).map(mapearItem);
    // Enriquecer con ÚLTIMO COSTO DIRECTO (precio de la última compra) y CATEGORÍA
    // del ítem (= partida en Planificación) desde la API estándar v2.0.
    const extra = await bcItemExtra();
    if (extra.size) items = items.map((i) => { const e = extra.get(i.code); return { ...i, lastDirectCost: e?.cost ?? i.lastDirectCost, categoria: e?.categoria ?? i.categoria }; });
    if (items.length) lastGoodItems = items; // guardamos el último catálogo bueno
    return items;
  } catch (e) {
    if (lastGoodItems) { console.warn("BC items falló; sirviendo último catálogo bueno cacheado."); return lastGoodItems; }
    throw e;
  }
}

// Mapa itemNo -> { último costo directo, categoría } desde la API estándar v2.0.
// Cacheado 5 min. Si falla, la UI cae al historial local / sin categoría.
async function bcItemExtra(): Promise<Map<string, { cost?: number; categoria?: string }>> {
  const map = new Map<string, { cost?: number; categoria?: string }>();
  try {
    const cid = await getStdCompanyId();
    let url: string | null = `${stdRoot()}/companies(${cid})/items?$select=number,lastDirectCost,unitCost,itemCategoryCode&$top=5000`;
    let guard = 0;
    while (url && guard++ < 20) {
      const res = await bcFetch(url, { next: { revalidate: 300 } } as RequestInit);
      if (!res.ok) break;
      const data: any = await res.json();
      for (const it of (data.value ?? [])) {
        const no = it.number ?? it.no ?? "";
        if (!no) continue;
        const cost = (typeof it.lastDirectCost === "number" && it.lastDirectCost > 0) ? it.lastDirectCost
          : (typeof it.unitCost === "number" && it.unitCost > 0) ? it.unitCost : undefined;
        const categoria = (it.itemCategoryCode ?? "").toString().trim() || undefined;
        map.set(no, { cost, categoria });
      }
      url = data["@odata.nextLink"] ?? null;
    }
  } catch { /* sin datos extra */ }
  return map;
}

// Precio de la ÚLTIMA COMPRA por artículo, en una sola pasada. La API estándar no
// sirve para esto: `unitCost`/`lastDirectCost` vienen en 0 para todo el catálogo (y
// ni se pueden filtrar), así que la columna "Precio ref." de Inventarios salía
// ₡0,00 en las 5000 filas. El endpoint custom `lastPurchasePrices` sí trae el costo
// real de cada recepción: ordenado por fecha desc, la PRIMERA aparición de cada
// item es su última compra. Cache 5 min como el resto de maestros.
export async function bcUltimosCostos(): Promise<Record<string, number>> {
  const rows = await listCustom("purchasing", "lastPurchasePrices?$orderby=postingDate desc,entryNo desc&$top=5000",
    { next: { revalidate: 300 } } as RequestInit);
  const out: Record<string, number> = {};
  for (const r of rows) {
    const item = r.itemNo ?? r.ItemNo ?? "";
    const costo = Number(r.unitCost ?? r.UnitCost ?? 0) || 0;
    if (!item || costo <= 0 || out[item] !== undefined) continue;   // ya está la más reciente
    out[item] = costo;
  }
  return out;
}

// Último costo directo de UN item (precio de su última compra), API estándar v2.0.
// Fallback cuando no hay precio facturado a un proveedor específico.
export async function bcItemLastCost(itemNo: string): Promise<number | null> {
  if (!itemNo) return null;
  try {
    const cid = await getStdCompanyId();
    const url = `${stdRoot()}/companies(${cid})/items?$filter=${encodeURIComponent(`number eq '${itemNo}'`)}&$select=number,lastDirectCost,unitCost&$top=1`;
    const res = await bcFetch(url, { next: { revalidate: 300 } } as RequestInit);
    if (!res.ok) return null;
    const it = ((await res.json())?.value ?? [])[0];
    if (!it) return null;
    return (typeof it.lastDirectCost === "number" && it.lastDirectCost > 0) ? it.lastDirectCost
      : (typeof it.unitCost === "number" && it.unitCost > 0) ? it.unitCost : null;
  } catch { return null; }
}

// Último COSTO DE COMPRA real del material, vía la API custom Adelante
// (page 50235 lastPurchasePrices sobre Item Ledger Entry, solo recepciones de
// compra). Trae el movimiento más reciente (postingDate desc, entryNo desc) y
// devuelve su unitCost. Es lo más fiel al "último precio pagado" por ese ítem.
export async function bcItemUltimaCompra(itemNo: string): Promise<number | null> {
  if (!itemNo) return null;
  try {
    const cid = await getCompanyId();
    const filtro = `$filter=${encodeURIComponent(`itemNo eq '${itemNo}'`)}`;
    const url = `${customRoot("purchasing")}/companies(${cid})/lastPurchasePrices?${filtro}&$orderby=postingDate desc,entryNo desc&$top=1`;
    const res = await bcFetch(url, { next: { revalidate: 300 } } as RequestInit);
    if (!res.ok) return null;
    const row = ((await res.json())?.value ?? [])[0];
    const uc = row?.unitCost;
    return (typeof uc === "number" && uc > 0) ? uc : null;
  } catch { return null; }
}

// Unidad BASE y unidad de COMPRA de cada material, en un mapa cacheado 5 min.
// Es lo que permite que la orden y el documento del proveedor salgan en la misma
// unidad que BC (ESTAÑON) en vez de en la unidad de inventario (GR).
//
// Dos fuentes, en este orden:
//   1) el catálogo (page 50125, campo PurchUnitOfMeasure): es la que BC usa de
//      verdad al armar la línea del pedido de compra.
//   2) si la extensión AL todavía no expone ese campo, la unidad de la ÚLTIMA
//      COMPRA registrada — `lastPurchasePrices` ya trae `unitOfMeasureCode`. Si el
//      material se viene comprando en estañones, se pide en estañones.
// El FACTOR (255.000 GR por estañón) se pide solo para los materiales donde las
// dos unidades difieren: hoy son 7 en todo el catálogo, no vale traer 5.500.
let cacheUnidades: { at: number; mapa: Record<string, UnidadCompraItem> } | null = null;
// Media hora, no cinco minutos. Medido en producción: armar este mapa cuesta entre
// 1 y 11 segundos contra BC (mediana ~5 s), y con el TTL de 5 minutos se rearmaba 12
// veces por hora — trabajo pesado, en el mismo proceso que atiende las pantallas, por
// un dato que cambia cada muerte de obispo: de 5.613 materiales, los que se compran en
// una unidad distinta a la de inventario son un puñado. Ya no hace esperar a nadie
// (se sirve el vencido y se refresca por detrás), pero seguía compitiendo por la CPU
// con la carga de todos.
const TTL_UNIDADES = 30 * 60 * 1000;
// Carga en curso, para que TODOS los que llegan mientras tanto esperen la misma.
// Sin esto el bootstrap armaba este mapa DOS VECES por carga y en paralelo (lo
// piden listPedidos y listOrdenes, y con el cache frío ninguna de las dos lo
// encontraba), o sea el doble de trabajo contra BC para llegar al mismo mapa.
let unidadesEnVuelo: Promise<Record<string, UnidadCompraItem>> | null = null;

export type UnidadCompraItem = { base: string; compra: string; factor?: number };

// POR QUÉ ESTO IMPORTA TANTO. Armar este mapa significa bajar de BC el catálogo
// entero (paginado), 5.000 precios de última compra y un puñado de consultas de
// unidades. Es lo más caro de toda la carga inicial, y la pantalla no muestra NADA
// hasta que termina (David, con el dashboard en skeleton: "y qué está pasando, por
// qué dura tanto??").
//
// Por eso el mapa vencido NO se tira: se sirve tal cual y se refresca por detrás.
// Una unidad de compra no cambia de un minuto a otro —cuando cambia, la siguiente
// carga ya la trae—, así que hacer esperar a alguien por eso no se justifica nunca.
// Solo el primer pedido después de arrancar el servidor espera de verdad.
export async function bcUnidadesDeCompra(): Promise<Record<string, UnidadCompraItem>> {
  const frescura = cacheUnidades ? Date.now() - cacheUnidades.at : Infinity;
  if (frescura < TTL_UNIDADES) return cacheUnidades!.mapa;
  if (cacheUnidades) {
    void cargarUnidades().catch(() => {});   // vencido: se refresca solo, sin hacer esperar
    return cacheUnidades.mapa;
  }
  return cargarUnidades();
}

function cargarUnidades(): Promise<Record<string, UnidadCompraItem>> {
  if (!unidadesEnVuelo) {
    unidadesEnVuelo = construirUnidades().finally(() => { unidadesEnVuelo = null; });
  }
  return unidadesEnVuelo;
}

async function construirUnidades(): Promise<Record<string, UnidadCompraItem>> {
  const t0 = Date.now();
  const mapa: Record<string, UnidadCompraItem> = {};
  try {
    // Las dos consultas no dependen una de otra: iban en fila por costumbre.
    const [items, ultimas] = await Promise.all([bcItems(), unidadUltimaCompraPorItem()]);
    for (const it of items) {
      const base = (it.unidad ?? "").trim().toUpperCase();
      const compra = (it.unidadCompra ?? "").trim().toUpperCase() || ultimas[it.code] || base;
      if (base || compra) mapa[it.code] = { base, compra: compra || base };
    }
    const distintos = Object.keys(mapa).filter((c) => mapa[c].compra && mapa[c].compra !== mapa[c].base);
    // Los lotes iban uno tras otro: con cada consulta a BC pesando unas décimas,
    // eran segundos que alguien miraba en blanco. De a seis a la vez, que es el
    // mismo trabajo sin hacer fila (más no, para no ganarse un 429 de BC).
    const lotes = trozos(distintos, 20);
    await enTandas(lotes, 6, async (lote) => {
      const filtro = lote.map((c) => `itemNo eq '${c.replace(/'/g, "''")}'`).join(" or ");
      let rows: any[] = [];
      try {
        rows = await listCustom("inventory", `itemUnitsOfMeasure?$filter=${encodeURIComponent(filtro)}`,
          { next: { revalidate: 300 } } as RequestInit);
      } catch { rows = []; }   // página sin publicar: se queda sin factor
      for (const r of rows) {
        const item = (r.itemNo ?? "").toString();
        const code = (r.code ?? "").toString().trim().toUpperCase();
        const f = Number(r.qtyPerUnitOfMeasure ?? 0) || 0;
        if (mapa[item] && code === mapa[item].compra && f > 0) mapa[item].factor = f;
      }
    });
    cacheUnidades = { at: Date.now(), mapa };
    // Queda en el log del server (Azure) para poder responder con un número, y no
    // con una sospecha, cuándo la carga inicial se fue en BC y cuándo no.
    console.info(`[bc] unidades de compra: ${Object.keys(mapa).length} materiales, ${lotes.length} lote(s) de factores, ${Date.now() - t0} ms`);
    return mapa;
  } catch {
    // Sin BC se devuelve lo último bueno, o vacío: el llamador respeta la unidad
    // que ya tenía guardada la línea.
    return cacheUnidades?.mapa ?? {};
  }
}

// Corre `fn` sobre todos los elementos con un tope de cuántos a la vez. Es el punto
// medio entre el `for await` (una a la vez, lento) y el Promise.all pelado (todas de
// golpe, que contra BC termina en 429).
async function enTandas<T>(xs: T[], a_la_vez: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  const obreros = Array.from({ length: Math.min(a_la_vez, xs.length) }, async () => {
    while (i < xs.length) await fn(xs[i++]);
  });
  await Promise.all(obreros);
}

function trozos<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

// Unidad con la que se compró cada material la última vez. Misma URL que
// `bcUltimosCostos`, así que comparten el cache de fetch de Next.
async function unidadUltimaCompraPorItem(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  try {
    const rows = await listCustom("purchasing", "lastPurchasePrices?$orderby=postingDate desc,entryNo desc&$top=5000",
      { next: { revalidate: 300 } } as RequestInit);
    for (const r of rows) {
      const item = (r.itemNo ?? r.ItemNo ?? "").toString();
      const u = (r.unitOfMeasureCode ?? r.UnitOfMeasureCode ?? "").toString().trim().toUpperCase();
      if (item && u && out[item] === undefined) out[item] = u;   // la más reciente
    }
  } catch { /* sin historial */ }
  return out;
}

export type BcUnidadItem = { code: string; factor: number };

// Unidades de medida de UN material con su FACTOR a la unidad base: para M06-0009,
// GR con factor 1 y EST con factor 255.000 (un estañón trae 255.000 gramos). Es el
// dato que permite pasar un costo por gramo a precio por estañón.
// Page 50244 (grupo inventory). Defensiva: si la extensión AL todavía no está
// publicada devuelve [] — sin factor no se convierte nada, nunca se inventa uno.
export async function bcUnidadesDeItem(itemNo: string): Promise<BcUnidadItem[]> {
  if (!itemNo) return [];
  try {
    const filtro = `$filter=${encodeURIComponent(`itemNo eq '${itemNo}'`)}`;
    const rows = await listCustom("inventory", `itemUnitsOfMeasure?${filtro}`,
      { next: { revalidate: 300 } } as RequestInit);
    return rows
      .map((r) => ({
        code: (r.code ?? r.Code ?? "").toString().trim(),
        factor: Number(r.qtyPerUnitOfMeasure ?? r.QtyPerUnitOfMeasure ?? 0) || 0,
      }))
      .filter((u) => u.code && u.factor > 0);
  } catch { return []; }
}

export type BcUltimaCompra = {
  precio: number;      // por `unidad`, en `moneda` (NO por unidad base)
  unidad: string;      // la unidad con que se compró: EST
  factor: number;      // unidades base que trae esa unidad: 255000
  moneda: string;      // "" = colones (moneda local)
  documento: string;
  fecha: string;
};

// Última compra del material TAL COMO QUEDÓ EN EL DOCUMENTO: precio por la unidad
// con la que se compró y en la moneda del documento.
//
// Es distinto de `bcItemUltimaCompra`, que devuelve el costo por unidad BASE en
// colones (sirve para valorar inventario). Para cotizarle a un proveedor hay que
// usar esto: pegarle a una línea en estañones un costo por gramo la deja 255.000
// veces más barata.
//
// Defensiva: si la página 50239 no expone todavía la unidad (extensión AL sin
// publicar) devuelve null y el llamador se queda con el camino viejo.
export async function bcUltimaCompraDocumento(itemNo: string): Promise<BcUltimaCompra | null> {
  if (!itemNo) return null;
  try {
    const filtro = `$filter=${encodeURIComponent(`no eq '${itemNo}'`)}`;
    const rows = await listCustom("purchasing",
      `postedReceiptLines?${filtro}&$orderby=postingDate desc,documentNo desc&$top=1`,
      { next: { revalidate: 300 } } as RequestInit);
    const r = rows[0];
    if (!r) return null;
    const unidad = (r.unitOfMeasureCode ?? "").toString().trim();
    const precio = Number(r.directUnitCost ?? 0) || 0;
    if (!unidad || precio <= 0) return null;   // sin unidad no se sabe a qué corresponde el precio
    return {
      precio,
      unidad,
      factor: Number(r.qtyPerUnitOfMeasure ?? 0) || 1,
      moneda: (r.currencyCode ?? "").toString().trim(),
      documento: (r.documentNo ?? "").toString(),
      fecha: (r.postingDate ?? "").toString(),
    };
  } catch { return null; }
}

// Descripción de cada unidad de medida de BC: EST -> "ESTAÑON", GR -> "Gramos".
// El documento que ve el proveedor lleva la descripción, no el código, igual que
// el reporte de BC. API estándar v2.0, cache 5 min como el resto de maestros.
export async function bcDescripcionUnidades(): Promise<Record<string, string>> {
  try {
    const cid = await getStdCompanyId();
    const url = `${stdRoot()}/companies(${cid})/unitsOfMeasure?$select=code,displayName&$top=500`;
    const res = await bcFetch(url, { next: { revalidate: 300 } } as RequestInit);
    if (!res.ok) return {};
    const out: Record<string, string> = {};
    for (const u of ((await res.json())?.value ?? [])) {
      const code = (u.code ?? "").toString().trim();
      const desc = (u.displayName ?? "").toString().trim();
      if (code && desc) out[code] = desc;
    }
    return out;
  } catch { return {}; }
}

export async function bcObras(): Promise<BcObra[]> {
  const rows = await listAll("project", "jobs");
  return rows.map((j) => ({
    id: j.id ?? j.no ?? "",
    codigo: j.no ?? j.No ?? "",
    nombre: j.description ?? j.Description ?? j.no ?? "",
  }));
}

// Corre `p`, pero se rinde a los `ms`. Es el tope que usa `bcFetch` para toda llamada
// a BC (y el token), y el que `codigosDeObra` le pone al catálogo de obras aparte: si
// el tenant de BC deja de contestar (sin error, colgado), sin esto la espera se iría
// hasta el timeout de undici (~300 s por llamada) y, encadenadas, congelaban el envío a
// aprobación por minutos. Rendirse = "BC no contestó", un estado que los llamadores ya
// saben manejar (dejar la orden Abierta, avisar y reintentar).
async function conTiempoLimite<T>(p: Promise<T>, ms: number, que: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, rechazar) => { t = setTimeout(() => rechazar(new Error(`${que}: BC no contestó en ${ms} ms`)), ms); }),
    ]);
  } finally { if (t) clearTimeout(t); }
}

// Códigos de obra que EXISTEN en BC (tabla Project/Job), en mayúscula. `null` = el
// catálogo NO se pudo leer, que no es lo mismo que "no hay obras": se avisa en el log
// y el llamador lo distingue, porque con `null` el saneo no opina y deja pasar lo que
// venga (incluido el ALM-GRAL que hace que BC rechace el pedido entero).
//
// OJO con la lista vacía: se trata como "no pude leer". Un 200 con `value: []` puede
// ser un permission set mal puesto, y creerle sería sacarle la obra a TODAS las líneas
// de TODAS las órdenes — mucho peor que el bug que esto arregla.
async function codigosDeObra(): Promise<Set<string> | null> {
  try {
    const codigos = new Set((await conTiempoLimite(bcObras(), 8000, "catálogo de obras"))
      .map((o) => (o.codigo ?? "").trim().toUpperCase()).filter(Boolean));
    if (!codigos.size) {
      console.warn("BC: el catálogo de obras vino VACÍO; no se verifica el Project No. de las líneas.");
      return null;
    }
    return codigos;
  } catch (e) {
    console.warn("BC: no se pudo leer el catálogo de obras; no se verifica el Project No. de las líneas —", e);
    return null;
  }
}

// Deja SIN OBRA a las líneas cuyo jobNo no es una obra real de BC.
//
// La obra de una línea es un Project No. de BC, pero en la app se venía llenando con
// el almacén/centro de costo de la solicitud, y ahí caben códigos que no son obras
// (ALM-GRAL y cualquier centro de costo sin proyecto). Al reescribir las líneas de un
// pedido, BC rechaza TODO el documento por una sola de esas:
//   "The field Project No. of table Purchase Line contains a value (ALM-GRAL) that
//    cannot be found in the related table (Project)"
// El pedido en BC se quedaba con las líneas VIEJAS y el edit no había forma de
// completarlo — reintentar daba siempre el mismo error, porque el código malo ya
// estaba guardado en el SQL.
//
// Es la parte pura (testeable sin BC): decide contra el catálogo que se le pase.
// Con `obras === null` no toca nada — un bache de red no debe borrarle la obra a una
// línea que sí la tiene, que es lo que hace que el material se cargue como consumo.
//
// `catalogo` es parte del contrato a propósito: "no se descartó nada" significa cosas
// MUY distintas según se haya podido leer el catálogo o no, y el llamador tiene que
// poder decírselo a quien está guardando.
export type SaneoObras<T> = { lineas: T[]; descartadas: string[]; catalogo: "ok" | "sin-leer" };

export function sinObrasInexistentes<T extends { jobNo?: string | null; taskNo?: string | null }>(
  lineas: T[], obras: Set<string> | null,
): SaneoObras<T> {
  const ls = lineas ?? [];
  if (!obras) return { lineas: ls, descartadas: [], catalogo: "sin-leer" };
  const fuera = new Set(ls.map((l) => (l.jobNo ?? "").trim().toUpperCase()).filter((c) => c && !obras.has(c)));
  if (!fuera.size) return { lineas: ls, descartadas: [], catalogo: "ok" };
  return {
    // La tarea se va con la obra: una Job Task sin Job No. tampoco existe en BC.
    lineas: ls.map((l) => (fuera.has((l.jobNo ?? "").trim().toUpperCase()) ? { ...l, jobNo: undefined, taskNo: undefined } : l)),
    descartadas: [...fuera].sort(),
    catalogo: "ok",
  };
}

// Íd., pero leyendo el catálogo de obras de BC (cache de 5 min). Se usa al guardar
// una orden, ANTES de tocar el SQL, para que el código malo no llegue a quedar
// guardado y el pedido de BC se pueda reescribir siempre.
export async function sanearObrasDeLineas<T extends { jobNo?: string | null; taskNo?: string | null }>(
  lineas: T[],
): Promise<SaneoObras<T>> {
  const ls = lineas ?? [];
  // Sin ninguna obra que verificar no se molesta a BC: no hay nada que pueda fallar,
  // así que el catálogo cuenta como "ok" (no queda nada sin verificar).
  if (!ls.some((l) => (l.jobNo ?? "").trim())) return { lineas: ls, descartadas: [], catalogo: "ok" };
  return sinObrasInexistentes(ls, await codigosDeObra());
}

// Texto para la persona que está guardando. "" = no hay nada que contarle.
// El saneo cambia a qué se costea el material, así que NO puede ser mudo.
export function avisoDeSaneo(saneo: { descartadas: string[]; catalogo: "ok" | "sin-leer" }): string {
  if (saneo.catalogo === "sin-leer") {
    return "No se pudo leer el catálogo de obras de BC, así que la obra de las líneas no se verificó. Si BC rechaza el pedido por el Project No., es por esto.";
  }
  if (!saneo.descartadas.length) return "";
  return `Se quitó la obra ${saneo.descartadas.join(", ")} de las líneas que la tenían: en BC no existe como obra (es un almacén o centro de costo). El material entra a inventario, no se costea a una obra.`;
}

// Lista paginada de una API custom con path+query ya armados (incluye $filter).
// A diferencia de listAll (datos maestros, cache 5 min), aquí el caller decide
// el cache vía `opts` (p.ej. no-store para stock, que cambia con cada recepción).
async function listCustom(group: string, path: string, opts: RequestInit = { cache: "no-store" }): Promise<any[]> {
  const cid = await getCompanyId();
  let url: string | null = `${customRoot(group)}/companies(${cid})/${path}`;
  const out: any[] = [];
  let guard = 0;
  while (url && guard++ < 50) {
    const res = await bcFetch(url, opts);
    if (!res.ok) throw new Error(`BC ${res.status} en ${url}: ${(await res.text()).slice(0, 250)}`);
    const data: any = await res.json();
    out.push(...(data.value ?? []));
    url = data["@odata.nextLink"] ?? null;
  }
  return out;
}

// Escapa una comilla simple para un literal OData ('' = comilla dentro del string).
function odataStr(v: string): string {
  return v.replace(/'/g, "''");
}

export type BcExistencia = { itemNo: string; variantCode: string; locationCode: string; descripcion: string; cantidad: number; unidad: string };

// Existencias (stock neto físico) por ubicación, vía la API custom Adelante
// `inventoryByLocation` (page 50236, grupo inventory). cantidad = quantityOnHand
// = SUM(Quantity) de TODOS los movimientos (inventario actual real). Fila por
// variante (PK = itemNo+variantCode+locationCode). Requiere al menos itemNo o
// locationCode (la API lo exige por performance). Convención: locationCode = N.º
// de obra, así que "existencias de una obra" = filtrar por su locationCode.
export async function bcExistencias(opts: { itemNo?: string; locationCode?: string }): Promise<BcExistencia[]> {
  const itemNo = (opts.itemNo ?? "").trim();
  const locationCode = (opts.locationCode ?? "").trim();
  if (!itemNo && !locationCode) throw new Error("Se requiere itemNo o locationCode para consultar existencias.");
  const conds: string[] = [];
  if (itemNo) conds.push(`itemNo eq '${odataStr(itemNo)}'`);
  if (locationCode) conds.push(`locationCode eq '${odataStr(locationCode)}'`);
  const rows = await listCustom("inventory", `inventoryByLocation?$filter=${encodeURIComponent(conds.join(" and "))}`);
  return rows.map((r) => ({
    itemNo: r.itemNo ?? r.ItemNo ?? "",
    variantCode: r.variantCode ?? r.VariantCode ?? "",
    locationCode: r.locationCode ?? r.LocationCode ?? "",
    descripcion: r.description ?? r.Description ?? "",
    cantidad: Number(r.quantityOnHand ?? r.QuantityOnHand ?? 0) || 0,
    unidad: r.unitOfMeasure ?? r.UnitOfMeasure ?? r.baseUnitOfMeasure ?? "",
  }));
}

export type BcJobTask = { jobNo: string; jobTaskNo: string; descripcion: string; tipo: string };

// Catálogo de tareas de obra (Job Task) vía la API custom Adelante `jobTasks`
// (page 50154, grupo project). Filtrable por jobNo. Datos relativamente estables:
// cache 5 min como el resto de maestros.
export async function bcJobTasks(jobNo?: string): Promise<BcJobTask[]> {
  const j = (jobNo ?? "").trim();
  const query = j ? `?$filter=${encodeURIComponent(`jobNo eq '${odataStr(j)}'`)}` : "";
  const rows = await listCustom("project", `jobTasks${query}`, { next: { revalidate: 300 } } as RequestInit);
  return rows.map((t) => ({
    jobNo: t.jobNo ?? t.JobNo ?? "",
    jobTaskNo: t.jobTaskNo ?? t.JobTaskNo ?? "",
    descripcion: t.description ?? t.Description ?? "",
    tipo: t.jobTaskType ?? t.JobTaskType ?? "",
  }));
}

export type BcItemCharge = { no: string; descripcion: string };

// Catálogo de Cargos de producto (Item Charge, tabla BC 5800): Transporte,
// Servicio de corte, Impuestos exterior, etc. Se usan al armar la orden para
// agregar líneas tipo "Cargo (Prod.)". Custom API Adelante (grupo purchasing).
// Defensiva: si aún no está publicada, devuelve [] (la UI cae a texto libre).
export async function bcItemCharges(): Promise<BcItemCharge[]> {
  try {
    const rows = await listCustom("purchasing", "itemCharges", { next: { revalidate: 300 } } as RequestInit);
    return rows
      .map((r) => ({ no: r.no ?? r.No ?? r.number ?? "", descripcion: r.description ?? r.Description ?? "" }))
      .filter((c) => c.no);
  } catch {
    return [];
  }
}

export type BcRecurso = { no: string; nombre: string; unidad: string; costo: number };

// Catálogo de RECURSOS (tabla Resource 156) para la línea de tipo "Recurso" de una
// compra directa: mano de obra o servicio del catálogo, no material de inventario.
// Custom API Adelante `resources` — grupo **inventory**, no purchasing: la página
// (50245) ya existía en la extensión desde antes, así que este catálogo funciona sin
// esperar un despliegue de BC.
//
// Nunca tira: si la página no responde en este entorno, devuelve lista vacía y la
// pantalla no ofrece el tipo — mismo trato que `bcItemCharges`, y por la misma razón
// (la extensión de BC se publica aparte de esta app).
export async function bcRecursos(): Promise<BcRecurso[]> {
  try {
    const rows = await listCustom("inventory", "resources", { next: { revalidate: 300 } } as RequestInit);
    return rows
      // Los bloqueados no se ofrecen: BC rechaza la línea al validar el N.º, y es
      // exactamente el error que se paga tarde (ver `itemsBloqueadosDeLineas`).
      .filter((r) => !(r.blocked ?? r.Blocked ?? false))
      .map((r) => ({
        no: r.no ?? r.No ?? "",
        nombre: r.name ?? r.Name ?? "",
        unidad: r.baseUnitOfMeasure ?? r.BaseUnitOfMeasure ?? "",
        costo: Number(r.directUnitCost ?? r.DirectUnitCost ?? 0) || 0,
      }))
      .filter((x) => x.no);
  } catch {
    return [];
  }
}

export type BcMaquina = { no: string; nombre: string; placa?: string };

// ── PARQUE DE MAQUINARIA: DE DÓNDE SALE EL "N.º MÁQUINA" DE LA LÍNEA ──────────
//
// El equipo que se come el repuesto viaja en CADA LÍNEA del pedido de compra
// (`Purchase Line."GomEqp Machine No."`), y el catálogo es la tabla GomEqp Machine
// 71950576 de la extensión "Goom Parque Maquinaria". O sea: NO es un catálogo
// nuestro. Se prueban tres caminos, en este orden:
//
//   a) `machines` de la API custom de Adelante (grupo inventory). Todavía no está
//      publicada; el día que lo esté, este camino gana y los otros no corren. Es el
//      único que responde como los demás catálogos (~300 ms).
//   b) el web service ODataV4 de la PÁGINA 71950576, que ya está publicado en
//      Production (se llama "Tarjetas_Maquinaria", y hay otro sobre la misma tabla
//      llamado "Maquinaria"). El nombre no se clava: se busca en el service
//      document, porque un nombre de servicio lo elige quien publica y puede cambiar.
//   c) `BC_MAQUINAS_SERVICIO`, para clavarlo a mano desde Azure si el
//      descubrimiento no acierta, sin esperar un despliegue.
//
// Los servicios de MOVIMIENTOS y GASTOS de maquinaria (Mov_maq, Gastos_Maquinaria,
// MAQ_LINEAS, Partes…) se descartan a propósito aunque digan "maquinaria": traen
// solo las máquinas que tuvieron movimiento, y un catálogo incompleto que se ve
// completo es peor que uno vacío — la máquina que falta es justo la que nadie va a
// poder elegir.
//
// POR QUÉ HAY CACHÉ Y NO SOLO `revalidate`: leer esa página por OData tarda unos
// 75 s las 141 filas (medido, y no es el tenant: por el MISMO endpoint los activos
// fijos salen en 300 ms; la página calcula campos de costo por registro). Así que
// la lectura se hace UNA vez, se guarda en el proceso por horas, y mientras está
// en curso la pantalla recibe lo que haya con `cargando: true` en vez de quedarse
// esperando un minuto o comerse un timeout.

// Seis horas: el parque cambia cuando entra o sale una máquina, no durante una
// jornada de compras. Un reinicio de la app lo vuelve a leer.
const MAQUINAS_TTL_MS = 6 * 60 * 60 * 1000;
// Techo de la lectura lenta. Generoso a propósito (ver arriba): con menos, el
// catálogo nunca llegaría a cachearse y cada intento moriría a mitad de camino.
const MAQUINAS_TIMEOUT_MS = 180_000;
// Suena a máquinas…
const MAQUINAS_SUENA = /maquin|machine|gomeqp|equip/i;
// …pero esto NO es el catálogo: son movimientos, partes, gastos y costos.
const MAQUINAS_NO_CATALOGO = /gasto|expen|mov|line|parte|part|entr|ledger|hist|consum|cost/i;

let maquinasCache: { lista: BcMaquina[]; origen: string; ts: number } | null = null;
let maquinasEnVuelo: Promise<BcMaquina[]> | null = null;

// Las llaves de una fila, sin puntuación y en minúscula. El mismo campo llega con
// mil caras según el canal: `No.` (página), `No` (OData de página), `no` (API
// custom), `License_Plate` vs `licensePlate`. Normalizar una vez sale más barato
// que escribir seis alias por campo.
function llavesNormalizadas(row: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row ?? {})) {
    if (k.startsWith("@")) continue;                       // @odata.etag y compañía
    const llave = k.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
    const yaHay = out[llave];
    if (yaHay === undefined || yaHay === null || yaHay === "") out[llave] = v;
  }
  return out;
}

function textoDeFila(row: Record<string, unknown>, ...alias: string[]): string {
  for (const a of alias) {
    const v = row[a];
    if (v !== undefined && v !== null && String(v).trim()) return String(v).trim();
  }
  return "";
}

// Máquina que no se debe ofrecer. Se exige que la llave EXISTA y sea `true`: hay un
// servicio publicado que no expone Blocked, y tratar el campo ausente como
// "bloqueada" dejaría la lista vacía sin motivo.
function maquinaFueraDeUso(row: Record<string, unknown>): boolean {
  for (const a of ["blocked", "bloqueado", "inactive", "inactivo"]) {
    if (a in row && row[a] === true) return true;
  }
  return false;
}

function mapearMaquinas(rows: any[]): BcMaquina[] {
  return (rows ?? [])
    .map(llavesNormalizadas)
    .filter((r) => !maquinaFueraDeUso(r))
    .map((r) => ({
      no: textoDeFila(r, "no", "number", "code", "machineno"),
      nombre: textoDeFila(r, "name", "nombre", "description", "descripcion", "displayname"),
      placa: textoDeFila(r, "licenseplate", "placa") || undefined,
    }))
    .filter((m) => m.no);                                  // sin N.º no sirve para la línea
}

// Servicios publicados que pueden ser el catálogo, mejor primero. La lista de
// TARJETAS va antes que la otra porque es la única que expone Blocked.
function candidatosDeMaquinas(nombres: string[]): string[] {
  const puntaje = (n: string) => {
    if (/^tarjetas?[_ ]?maquinar[ií]a$/i.test(n)) return 100;
    if (/^(maquinar[ií]a|machines?|gomeqpmachines?)$/i.test(n)) return 90;
    return 50;
  };
  return nombres
    .filter((n) => MAQUINAS_SUENA.test(n) && !MAQUINAS_NO_CATALOGO.test(n))
    .sort((a, b) => puntaje(b) - puntaje(a))
    .slice(0, 5);
}

// El service document de ODataV4 lista los web services publicados. Nadie más en
// este archivo lo lee: es la única forma de encontrar una página publicada sin
// clavarle el nombre a mano.
async function serviciosOdataPublicados(): Promise<string[]> {
  const res = await bcFetch(`${odataRoot()}/`, { cache: "no-store" });
  if (!res.ok) throw new Error(`BC ${res.status} en el service document de ODataV4`);
  const data: any = await res.json();
  return (data.value ?? []).map((s: any) => String(s.name ?? s.url ?? "")).filter(Boolean);
}

// Un servicio OData de página, con paginación. El `$select` se intenta del más
// completo al más pobre: `Maquinaria` no expone Blocked y BC responde 400 si se le
// piden campos que la página no tiene.
async function leerServicioDeMaquinas(servicio: string): Promise<any[]> {
  const empresa = await getCompanyName();
  const base = `${odataRoot()}/Company('${encodeURIComponent(empresa)}')/${encodeURIComponent(servicio)}`;
  const selects = ["$select=No,Name,License_Plate,Blocked", "$select=No,Name,License_Plate", ""];
  let ultimoError = "";
  for (const sel of selects) {
    const out: any[] = [];
    let url: string | null = sel ? `${base}?${sel}` : base;
    let guard = 0;
    let ok = true;
    while (url && guard++ < 50) {
      const res = await bcFetch(url, { cache: "no-store" });
      if (!res.ok) {
        ultimoError = `BC ${res.status} en ${servicio}${sel ? ` (${sel})` : ""}: ${(await res.text()).slice(0, 200)}`;
        ok = false;
        break;
      }
      const data: any = await res.json();
      out.push(...(data.value ?? []));
      url = data["@odata.nextLink"] ?? null;
    }
    if (ok) return out;
  }
  throw new Error(ultimoError || `no se pudo leer ${servicio}`);
}

// Los tres caminos, en orden. Devuelve de dónde salió para poder decirlo.
async function leerMaquinasDeBc(): Promise<{ lista: BcMaquina[]; origen: string }> {
  try {
    const lista = mapearMaquinas(await listCustom("inventory", "machines", { next: { revalidate: 3600 } } as RequestInit));
    if (lista.length) return { lista, origen: "api-custom" };
  } catch { /* la página API todavía no existe: se sigue con OData */ }

  const fijado = (process.env.BC_MAQUINAS_SERVICIO ?? "").trim();
  let candidatos: string[] = [];
  if (fijado) {
    candidatos = [fijado];
  } else {
    try {
      candidatos = candidatosDeMaquinas(await serviciosOdataPublicados());
    } catch (e) {
      console.warn(`BC: no se pudo leer el service document de ODataV4 (${String((e as any)?.message ?? e)}).`);
    }
  }
  for (const servicio of candidatos) {
    try {
      const lista = mapearMaquinas(await leerServicioDeMaquinas(servicio));
      if (lista.length) return { lista, origen: `odata:${servicio}` };
      console.warn(`BC: el servicio OData ${servicio} contestó sin máquinas; se prueba el siguiente.`);
    } catch (e) {
      console.warn(`BC: falló la lectura del servicio OData ${servicio}: ${String((e as any)?.message ?? e)}`);
    }
  }
  return { lista: [], origen: "" };
}

// El catálogo para la pantalla. NUNCA tira, igual que `bcRecursos` y por la misma
// razón (el catálogo vive en una extensión que se publica aparte de esta app), y
// nunca deja esperando: `cargando: true` dice "estoy leyéndolo de BC, volvé a
// preguntar en un rato" y la pantalla se acomoda.
export async function bcMaquinas(): Promise<{ maquinas: BcMaquina[]; origen: string; cargando: boolean }> {
  const fresco = maquinasCache && Date.now() - maquinasCache.ts < MAQUINAS_TTL_MS;
  if (maquinasCache && fresco) {
    return { maquinas: maquinasCache.lista, origen: maquinasCache.origen, cargando: false };
  }
  if (!maquinasEnVuelo) {
    const arranque = Date.now();
    maquinasEnVuelo = conTiempoLimite(leerMaquinasDeBc(), MAQUINAS_TIMEOUT_MS, "parque de maquinaria")
      .then((r) => {
        if (r.lista.length) {
          maquinasCache = { lista: r.lista, origen: r.origen, ts: Date.now() };
          console.log(`BC: parque de maquinaria leído de ${r.origen} — ${r.lista.length} máquinas en ${Date.now() - arranque} ms.`);
        } else {
          console.warn("BC: no se pudo leer el parque de maquinaria por ningún camino.");
        }
        return r.lista;
      })
      .catch((e) => {
        console.warn(`BC: la lectura del parque de maquinaria falló (${String((e as any)?.message ?? e)}).`);
        return maquinasCache?.lista ?? [];
      })
      .finally(() => { maquinasEnVuelo = null; });
  }
  // Con algo viejo en la mano se contesta YA y la lectura sigue en el fondo: un
  // catálogo de ayer sirve para elegir una máquina; esperar 75 s, no.
  if (maquinasCache) return { maquinas: maquinasCache.lista, origen: maquinasCache.origen, cargando: true };
  // Primera lectura del proceso: no hay nada que dar. Se contesta vacío con
  // `cargando` y la pantalla vuelve a preguntar sola.
  return { maquinas: [], origen: "", cargando: true };
}

export type BcActivoFijo = { no: string; descripcion: string; clase: string };

// Catálogo de ACTIVOS FIJOS (tabla Fixed Asset 5600) para la línea de tipo "Activo
// fijo": la compra se capitaliza contra el activo y NO entra a inventario. Custom API
// Adelante `fixedAssets` (page 50246, grupo **inventory**, ya publicada). Nunca tira,
// igual que arriba.
//
// OJO con el campo `blocked` de esa página: está enlazado al campo **Inactive** de
// BC, no a Blocked (`field(blocked; Rec.Inactive)`). O sea que filtrar por `blocked`
// deja fuera los INACTIVOS, que es lo que hace falta acá; el Blocked de verdad no lo
// expone. Se lee así a propósito, en vez de "corregir" la página: la consume también
// la app de Producción y renombrarle el campo le rompería el contrato.
export async function bcActivosFijos(): Promise<BcActivoFijo[]> {
  try {
    const rows = await listCustom("inventory", "fixedAssets", { next: { revalidate: 300 } } as RequestInit);
    return rows
      // No comprable (inactivo o bloqueado): BC rechaza la línea al validar el N.º.
      .filter((r) => !(r.blocked ?? r.Blocked ?? false) && !(r.inactive ?? r.Inactive ?? false))
      .map((r) => ({
        no: r.no ?? r.No ?? "",
        descripcion: r.description ?? r.Description ?? "",
        // La página no expone la clase; si algún día lo hace, se muestra sola.
        clase: r.faClassCode ?? r.FAClassCode ?? "",
      }))
      .filter((x) => x.no);
  } catch {
    return [];
  }
}

export type BcPostedReceiptLine = {
  documentNo: string;    // N.º de recepción registrada (albarán), p.ej. CR-000003
  lineNo: number;        // N.º de línea dentro de la recepción
  vendorNo: string;      // proveedor del material (Buy-from Vendor No.)
  itemNo: string;        // artículo recibido
  descripcion: string;
  locationCode: string;
  cantidad: number;      // cantidad recibida en la recepción
  precioUnitario: number;
  importe: number;       // importe de la línea (base del reparto "Por importe")
  currencyCode: string;  // moneda de la línea tal cual BC ("" = CRC); NO es la del cargo
  pesoBruto: number;     // Gross Weight (base del reparto "Por peso")
  volumen: number;       // Unit Volume (base del reparto "Por volumen")
  fecha: string;         // fecha de registro (posting date)
};

// Líneas de recepciones de compra YA REGISTRADAS (albaranes, tabla Purch. Rcpt.
// Line 121), para asignarles un Cargo de producto que factura un TERCERO (caso
// típico: el material lo facturó el proveedor, pero el transporte lo trajo y
// factura otra empresa). Custom API Adelante `postedReceiptLines` (grupo
// purchasing). Filtrable por proveedor del material, artículo y/o N.º de
// recepción; exige al menos un filtro (performance). Propaga el error para que
// el endpoint distinga "API no publicada" de "sin resultados".
export async function bcPostedReceiptLines(opts: { vendorNo?: string; itemNo?: string; documentNo?: string }): Promise<BcPostedReceiptLine[]> {
  const vendorNo = (opts.vendorNo ?? "").trim();
  const itemNo = (opts.itemNo ?? "").trim();
  const documentNo = (opts.documentNo ?? "").trim();
  if (!vendorNo && !itemNo && !documentNo) throw new Error("Se requiere proveedor, artículo o N.º de recepción para buscar líneas de recepción.");
  const conds: string[] = [];
  if (vendorNo) conds.push(`buyFromVendorNo eq '${odataStr(vendorNo)}'`);
  if (itemNo) conds.push(`no eq '${odataStr(itemNo)}'`);
  if (documentNo) conds.push(`documentNo eq '${odataStr(documentNo)}'`);
  const rows = await listCustom("purchasing", `postedReceiptLines?$filter=${encodeURIComponent(conds.join(" and "))}&$orderby=documentNo desc,lineNo`);
  return rows
    .map((r) => ({
      documentNo: r.documentNo ?? r.DocumentNo ?? "",
      lineNo: Number(r.lineNo ?? r.LineNo ?? 0) || 0,
      vendorNo: r.buyFromVendorNo ?? r.BuyFromVendorNo ?? r.vendorNo ?? "",
      itemNo: r.no ?? r.No ?? r.itemNo ?? "",
      descripcion: r.description ?? r.Description ?? "",
      locationCode: r.locationCode ?? r.LocationCode ?? "",
      cantidad: Number(r.quantity ?? r.Quantity ?? 0) || 0,
      precioUnitario: Number(r.directUnitCost ?? r.DirectUnitCost ?? 0) || 0,
      importe: Number(r.lineAmount ?? r.LineAmount ?? r.amount ?? r.Amount ?? 0) || 0,
      currencyCode: String(r.currencyCode ?? r.CurrencyCode ?? "").trim(),
      pesoBruto: Number(r.grossWeight ?? r.GrossWeight ?? 0) || 0,
      volumen: Number(r.unitVolume ?? r.UnitVolume ?? 0) || 0,
      fecha: r.postingDate ?? r.PostingDate ?? "",
    }))
    .filter((l) => l.documentNo && l.lineNo > 0);
}

// Almacenes/ubicaciones (tabla Location) por la API custom de Adelante
// (api/adelante/inventory/v1.0/locations, page 50234). Se usan para elegir el
// almacén de recepción al armar la orden. Cache de último bueno + fallback.
let lastGoodAlmacenes: BcAlmacen[] | null = null;
export async function bcAlmacenes(): Promise<BcAlmacen[]> {
  try {
    const rows = await listAll("inventory", "locations");
    const alm = rows
      .map((l) => ({ codigo: l.code ?? l.Code ?? "", nombre: l.name ?? l.Name ?? l.code ?? l.Code ?? "" }))
      .filter((a) => a.codigo);
    if (alm.length) lastGoodAlmacenes = alm;
    return alm;
  } catch {
    return lastGoodAlmacenes ?? [];
  }
}

export type BcVendor = { id: string; code: string; nombre: string; currencyCode: string };

// Proveedores (vendors) de BC por la API ESTÁNDAR v2.0 (la app tiene FULL ACCESS).
// Se cachean 5 min como dato maestro. code = number del proveedor (lo que va como vendorNo).
let lastGoodVendors: BcVendor[] | null = null;
export async function bcVendors(): Promise<BcVendor[]> {
 try {
  const cid = await getStdCompanyId();
  let url: string | null = `${stdRoot()}/companies(${cid})/vendors?$select=id,number,displayName,currencyCode&$top=5000`;
  const out: any[] = [];
  let guard = 0;
  while (url && guard++ < 50) {
    const res = await bcFetch(url, { next: { revalidate: 300 } } as RequestInit);
    if (!res.ok) throw new Error(`BC ${res.status} en vendors: ${(await res.text()).slice(0, 200)}`);
    const data: any = await res.json();
    out.push(...(data.value ?? []));
    url = data["@odata.nextLink"] ?? null;
  }
  const vendors = out
    .filter((v) => !(v.blocked && v.blocked !== "_x0020_" && v.blocked !== " "))
    .map((v) => ({
      id: v.id ?? v.number ?? "",
      code: v.number ?? "",
      nombre: v.displayName ?? v.number ?? "",
      currencyCode: v.currencyCode ?? "",
    }))
    .filter((v) => v.code);
  if (vendors.length) lastGoodVendors = vendors;
  return vendors;
 } catch (e) {
  if (lastGoodVendors) { console.warn("BC vendors falló; sirviendo último listado bueno cacheado."); return lastGoodVendors; }
  throw e;
 }
}

// Último precio con que se FACTURÓ un item a un proveedor, leído de las facturas
// de compra registradas en BC (API estándar v2.0). Revisa las facturas más
// recientes del proveedor y devuelve el precio de la línea de ese item.
// Devuelve null si no hay historial o si BC no responde (la UI cae al historial local).
export async function bcUltimoPrecioFacturado(itemNo: string, vendorNo: string): Promise<PrecioFacturado | null> {
  if (!itemNo || !vendorNo) return null;
  try {
    const cid = await getStdCompanyId();
    const filtro = `$filter=${encodeURIComponent(`vendorNumber eq '${vendorNo}'`)}`;
    const url =
      `${stdRoot()}/companies(${cid})/purchaseInvoices?${filtro}` +
      `&$orderby=invoiceDate desc&$top=20&$select=id,currencyCode,invoiceDate` +
      `&$expand=purchaseInvoiceLines($select=lineType,lineObjectNumber,unitOfMeasureCode,directUnitCost,unitCost)`;
    const res = await bcFetch(url, { cache: "no-store" });
    if (!res.ok) return null;
    const data: any = await res.json();
    for (const inv of (data.value ?? [])) {
      for (const l of (inv.purchaseInvoiceLines ?? [])) {
        if ((l.lineObjectNumber ?? "") === itemNo) {
          const precio = (typeof l.directUnitCost === "number" && l.directUnitCost > 0) ? l.directUnitCost
            : (typeof l.unitCost === "number" && l.unitCost > 0) ? l.unitCost : null;
          // La unidad y la moneda VIAJAN CON EL PRECIO: ese precio es por la unidad
          // de la línea facturada (estañón) y en la moneda de la factura. Devolver
          // el número pelado fue justo el error que puso ₡1,74 en una línea de
          // estañones.
          if (precio != null) return {
            precio,
            unidad: (l.unitOfMeasureCode ?? "").toString().trim().toUpperCase(),
            moneda: (inv.currencyCode ?? "").toString().trim(),
          };
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

export type PrecioFacturado = { precio: number; unidad: string; moneda: string };

export type BcOrdenTotales = { subtotal: number; iva: number; total: number; currencyCode: string };

// Totales del Pedido de compra CALCULADOS POR BC (fuente de verdad): subtotal
// (excl. IVA, incluye cargos), IVA total y total con IVA. La app los MUESTRA tal
// cual para que la orden se vea igual que en BC (en vez de recalcular y desalinearse).
// Defensiva: null si BC no responde o el pedido no existe todavía.
// IVA REAL por línea, tal como lo va a contabilizar BC: código de artículo (o de
// cargo) → % de IVA.
//
// Hace falta porque el IVA% que se escribe en la app NO viaja a BC: allá se calcula
// cruzando el grupo de IVA del proveedor con el del artículo. Cuando los dos no
// coinciden, el estimado de la app —y con él el total del PDF que ve el proveedor y
// el que aprueba— queda corto o largo (CP-005254: la app decía IVA 0 y BC cobra 13%
// del artículo, ₡1.270,16 de diferencia). Con esto la app puede adoptar el de BC.
export async function bcIvaDeLineasOrden(orderNo: string): Promise<Record<string, number> | null> {
  if (!orderNo) return null;
  try {
    const cid = await getStdCompanyId();
    // Las líneas de la API estándar cuelgan del pedido por su GUID, no por el N.º.
    const filtro = `$filter=${encodeURIComponent(`number eq '${odataStr(orderNo)}'`)}&$select=id&$top=1`;
    const res = await bcFetch(`${stdRoot()}/companies(${cid})/purchaseOrders?${filtro}`, { cache: "no-store" });
    if (!res.ok) return null;
    const id = ((await res.json())?.value ?? [])[0]?.id;
    if (!id) return null;
    const resL = await bcFetch(
      `${stdRoot()}/companies(${cid})/purchaseOrders(${id})/purchaseOrderLines?$select=lineType,lineObjectNumber,description,taxPercent`,
      { cache: "no-store" });
    if (!resL.ok) return null;
    const out: Record<string, number> = {};
    for (const l of ((await resL.json())?.value ?? [])) {
      // `lineObjectNumber` es el N.º de artículo en las líneas Item y el N.º de
      // cargo en las Charge — los dos códigos con los que la app arma sus líneas.
      const code = String(l?.lineObjectNumber ?? "").trim().toUpperCase();
      const pct = Number(l?.taxPercent);
      if (!code || !Number.isFinite(pct)) continue;
      out[code] = pct;
    }
    return out;
  } catch { return null; }
}

// Los totales del pedido sumados DE SUS LÍNEAS, que es el IVA que de verdad quedó
// escrito allá — y por lo tanto el que la orden le puso.
//
// OJO: EL ENCABEZADO DE LA API ESTÁNDAR MIENTE, igual que su `status`. CP-005410
// (2 oct 2026): sus tres líneas quedaron en EXENTO (0%) y, EN LA MISMA RESPUESTA, el
// encabezado seguía devolviendo `totalTaxAmount` 35,75 y `totalAmountIncludingTax`
// 495,75 — el 13% viejo del cargo de transporte — mientras la pantalla de BC ya
// mostraba 460,00 / 460,00. La app repetía ese 35,75 y el aviso amarillo acusaba en
// falso a una orden que en BC estaba perfecta. Las líneas sí se recalculan cuando se
// les cambia el grupo de IVA; el encabezado se queda pegado.
//
// null si no hay líneas: ahí no hay nada que sumar y el que llama se cae al
// encabezado, que es lo que había antes.
export function totalesDeLineasBc(lineas: unknown): { subtotal: number; iva: number; total: number } | null {
  if (!Array.isArray(lineas) || !lineas.length) return null;
  let subtotal = 0, iva = 0, total = 0;
  for (const l of lineas) {
    const neto = Number((l as Record<string, unknown>)?.netAmount) || 0;
    const impuesto = Number((l as Record<string, unknown>)?.netTaxAmount) || 0;
    const conIva = Number((l as Record<string, unknown>)?.amountIncludingTax);
    subtotal += neto;
    iva += impuesto;
    total += Number.isFinite(conIva) ? conIva : neto + impuesto;
  }
  const c = (n: number) => Math.round(n * 100) / 100;
  return { subtotal: c(subtotal), iva: c(iva), total: c(total) };
}

export async function bcOrdenTotales(orderNo: string): Promise<BcOrdenTotales | null> {
  if (!orderNo) return null;
  try {
    const cid = await getStdCompanyId();
    const campos = "$select=totalAmountExcludingTax,totalTaxAmount,totalAmountIncludingTax,currencyCode"
      + "&$expand=purchaseOrderLines($select=netAmount,netTaxAmount,amountIncludingTax)";
    const filtro = `$filter=${encodeURIComponent(`number eq '${odataStr(orderNo)}'`)}&${campos}&$top=1`;
    const res = await bcFetch(`${stdRoot()}/companies(${cid})/purchaseOrders?${filtro}`, { cache: "no-store" });
    if (!res.ok) return null;
    const po = ((await res.json())?.value ?? [])[0];
    if (!po) return null;
    const deLineas = totalesDeLineasBc(po.purchaseOrderLines);
    return {
      subtotal: deLineas ? deLineas.subtotal : Number(po.totalAmountExcludingTax) || 0,
      iva: deLineas ? deLineas.iva : Number(po.totalTaxAmount) || 0,
      total: deLineas ? deLineas.total : Number(po.totalAmountIncludingTax) || 0,
      currencyCode: po.currencyCode || "",
    };
    // OJO: NO agregar acá el estado de lanzamiento leyendo `po.status`. Se probó
    // (17 ago 2026) contra el Sandbox y ese campo devuelve "Open" también para
    // pedidos LANZADOS — no es el Status del Purchase Header. Mostrarlo hacía que
    // la orden dijera "en BC: Abierto" con el pedido lanzado en BC. Si se quiere el
    // estado real, va por un procedure del codeunit AdelantePO, no por esta API.
  } catch { return null; }
}

// ── LAS LÍNEAS DEL PEDIDO EN BC, PARA COTEJARLAS CONTRA LA ORDEN ─────────────
// La app escribía a BC y nunca volvía a mirar. Así se perdió una línea entera de
// CP-005172 (₡22.820 de tornillos que el proveedor facturó y BC nunca registró):
// el pedido se creó con 6 de 7 líneas y nadie lo supo hasta ver el papel.
//
// Se lee por la API CUSTOM `purchaseLines` (page 50174, ya publicada, filtrada a
// Document Type = Order), que es la única que devuelve el CÓDIGO de variante —la
// estándar `purchaseOrderLines` solo trae el GUID del itemVariant, y sin el código
// no se puede cotejar una línea con variante contra la orden.
//
// `fuente` dice con qué se comparó, porque cambia lo que se puede afirmar:
//   "custom"   → completo (incluye variante).
//   "estandar" → sin variante: sirve para ver si FALTA una línea, no para
//                distinguir dos variantes del mismo material.
//   null en `lineas` → no se pudo leer (BC caído, API no publicada, pedido que ya
//                no existe). NUNCA se devuelve [] en ese caso: una lista vacía
//                significaría "BC no tiene nada" y eso sí sería una acusación.
// `status` y `vendorNo` solo vienen por el codeunit (AdelantePO_GetOrderLines): son
// el ESTADO REAL del pedido y su Buy-from Vendor No., que ninguna otra lectura da.
// Van acá porque llegan GRATIS en la misma respuesta con la que se cotejan las
// líneas — hasta el 3 sep 2026 se descartaban al parsear, y por eso la app nunca
// supo que un pedido seguía Abierto en BC (CP-005143) ni que había cambiado de
// proveedor (CP-005183). Quedan opcionales: los otros dos caminos no los traen.
export type BcLineasPedido = { lineas: LineaBc[]; fuente: "custom" | "estandar"; status?: string; vendorNo?: string; };

// El Status del pedido, normalizado. `Format(PurchHeader.Status)` viaja en el
// IDIOMA DE LA SESIÓN del web service (igual que el tipo de línea, ver abajo), así
// que llega "Open" o "Abierto" según quién pregunte: comparar contra un solo texto
// sería un freno que funciona hoy y se rompe el día que cambie el idioma.
export type EstadoBcPedido = "abierto" | "lanzado" | "pendiente-aprobacion" | "desconocido";
export function estadoLanzamientoBc(status?: string): EstadoBcPedido {
  const s = (status ?? "").trim().toLowerCase();
  if (!s) return "desconocido";
  if (s.startsWith("open") || s.startsWith("abierto")) return "abierto";
  if (s.startsWith("released") || s.startsWith("lanzado")) return "lanzado";
  if (s.includes("approval") || s.includes("aprobaci")) return "pendiente-aprobacion";
  return "desconocido";
}

// El tipo de línea llega de tres fuentes distintas y ninguna promete el mismo texto:
// la API estándar manda "Item"/"Charge", la custom manda el enum formateado y el
// codeunit manda el CAPTION EN EL IDIOMA DE LA SESIÓN ("Producto", "Cargo (prod.)").
// Por eso se acepta también el número del enum de BC (2 = Item, 5 = Charge (Item)),
// que es lo único estable — y por eso GetOrderLines manda `typeNo`.
export function tipoLineaBc(t: unknown, typeNo?: unknown): "articulo" | "recurso" | "activo_fijo" | "cargo" | "otro" {
  // Ordinales verificados contra los símbolos de la Base Application (enum 39
  // "Purchase Line Type"): 1 G/L Account · 2 Item · 3 Resource · 4 Fixed Asset ·
  // 5 Charge (Item) · 10 Allocation Account. "otro" = un tipo que esta app no arma.
  const n = Number(typeNo);
  if (Number.isFinite(n) && n > 0) {
    if (n === 2) return "articulo";
    if (n === 3) return "recurso";
    if (n === 4) return "activo_fijo";
    if (n === 5) return "cargo";
    return "otro";
  }
  // OJO con el texto: en OData, BC ESCAPA todo lo que no es alfanumérico dentro del
  // valor de un enum. "Fixed Asset" no llega "Fixed Asset", llega
  // "Fixed_x0020_Asset" (verificado contra Production el 10 sep 2026 leyendo
  // purchaseLines de CP-005476), y "Charge (Item)" llega con los paréntesis
  // escapados igual. Sin desescapar, el único tipo que sobrevivía era el que se
  // escribe en UNA palabra —"Item"—, y el ACTIVO FIJO caía en "otro": la línea
  // desaparecía del cotejo y la orden acusaba "Business Central NO tiene 1 línea de
  // esta orden" con la línea sentada en BC (CP-005454 y CP-005476, las dos primeras
  // órdenes de activo fijo). Y no era solo el aviso: con la línea invisible,
  // verificarLineasPosteables tampoco la encontraba y Bodega no la podía recibir.
  const s = String(t ?? "")
    .replace(/_x([0-9a-fA-F]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .trim().toLowerCase().replace(/[\s_.\-()]/g, "");
  if (s === "item" || s === "articulo" || s === "artículo" || s === "producto" || s === "2") return "articulo";
  if (s === "resource" || s === "recurso" || s === "3") return "recurso";
  if (s === "fixedasset" || s === "activofijo" || s === "activosfijos" || s === "4") return "activo_fijo";
  if (s.startsWith("charge") || s.startsWith("cargo") || s === "5") return "cargo";
  return "otro";
}

// El IVA% de una línea de BC, cuando el camino de lectura lo trae. Devuelve
// `undefined` —no 0— si el campo no vino: 0 es "exento" y eso es una afirmación.
// La diferencia importa porque con este número se FRENA un registro (ver
// lib/freno-precio.ts), y frenar por un dato que nadie leyó sería lo peor de todo.
function ivaBcDeLinea(...candidatos: unknown[]): number | undefined {
  for (const c of candidatos) {
    if (c === undefined || c === null || c === "") continue;
    const n = Number(c);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

export async function bcLineasPedido(orderNo: string): Promise<BcLineasPedido | null> {
  const no = (orderNo ?? "").trim();
  if (!no) return null;

  // 1) API custom de Adelante (la buena: trae variantCode y las cantidades ya
  //    recibidas/facturadas, que es lo que hace falta para frenar una recepción).
  try {
    const rows = await listCustom(
      "purchasing",
      `purchaseLines?$filter=${encodeURIComponent(`documentNo eq '${odataStr(no)}'`)}&$orderby=lineNo`,
    );
    // CERO líneas NO significa "el pedido está vacío": un $filter contra un pedido
    // que ya no existe devuelve exactamente lo mismo, y BC BORRA el pedido cuando se
    // recibe y factura todo. Tratar las dos cosas igual sería catastrófico: toda
    // orden completada diría "a BC le faltan las 7 líneas" y, peor, el freno de
    // Bodega bloquearía el diálogo de conciliación (el que sirve justo cuando BC ya
    // registró la factura). Se confirma con una consulta barata antes de afirmar nada.
    if (!rows.length) {
      // Un pedido que existe NO puede tener cero líneas: o BC lo borró (y entonces no
      // hay nada que cotejar), o esta lectura no está mirando lo mismo que la escritura
      // — la API custom resuelve la compañía por otro camino que la estándar, con la que
      // la app CREA el pedido. Ante la duda no se acusa: se baja al siguiente camino,
      // que usa la misma resolución de compañía que la escritura.
      if ((await bcEstadoDelPedido(no)) !== "existe") return null;
      throw new Error("purchaseLines devolvió 0 líneas para un pedido que sí existe");
    }
    return {
      fuente: "custom",
      lineas: rows.map((r: any) => ({
        documentNo: String(r.documentNo ?? no),
        lineNo: Number(r.lineNo ?? 0) || 0,
        tipo: tipoLineaBc(r.type),
        itemNo: String(r.no ?? "").trim(),
        variantCode: String(r.variantCode ?? "").trim(),
        descripcion: String(r.description ?? "").trim(),
        unidad: String(r.unitOfMeasureCode ?? "").trim(),
        almacen: String(r.locationCode ?? "").trim(),
        cantidad: Number(r.quantity ?? 0) || 0,
        recibida: Number(r.quantityReceived ?? 0) || 0,
        facturada: Number(r.quantityInvoiced ?? 0) || 0,
        pendiente: Number(r.outstandingQuantity ?? 0) || 0,
        precioUnitario: Number(r.directUnitCost ?? 0) || 0,
        ivaPct: ivaBcDeLinea(r.vatPercent),
      })),
    };
  } catch { /* la custom puede no estar publicada en este entorno: se sigue probando */ }

  // 1-bis) El codeunit (AdelantePO_GetOrderLines, desde 1.2.6.0). Es el MISMO canal
  // por el que la app escribe las líneas, así que si escribir funciona, leer también:
  // no depende de que la página API esté publicada ni permisada.
  try {
    const cid = await getStdCompanyId();
    const res = await bcFetch(`${odataRoot()}/AdelantePO_GetOrderLines?company=${encodeURIComponent(cid)}`, {
      method: "POST", cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderNo: no }),
    });
    if (res.ok) {
      const d: any = await res.json().catch(() => ({}));
      const payload = JSON.parse(String(d?.value ?? "{}"));
      // Mismo cuidado que arriba: sin líneas, primero confirmar que el pedido existe.
      // (Acá el codeunit ya falla si no existe —GetOrder hace Error—, pero el día que
      // eso cambie no puede convertirse en una acusación silenciosa.)
      if (!(payload?.lines ?? []).length) {
        if ((await bcEstadoDelPedido(no)) !== "existe") return null;
        throw new Error("GetOrderLines devolvió 0 líneas para un pedido que sí existe");
      }
      return {
        fuente: "custom",
        // Los dos datos del ENCABEZADO que solo este canal entrega. Antes se perdían
        // acá mismo: el JSON los traía y el parseo se quedaba con `lines`.
        status: String(payload?.status ?? "").trim() || undefined,
        vendorNo: String(payload?.vendorNo ?? "").trim() || undefined,
        lineas: (payload?.lines ?? []).map((r: any) => {
          const cantidad = Number(r.quantity ?? 0) || 0;
          const recibida = Number(r.quantityReceived ?? 0) || 0;
          return {
            documentNo: String(payload?.orderNo ?? no),
            lineNo: Number(r.lineNo ?? 0) || 0,
            tipo: tipoLineaBc(r.type, r.typeNo),
            itemNo: String(r.no ?? "").trim(),
            variantCode: String(r.variantCode ?? "").trim(),
            descripcion: String(r.description ?? "").trim(),
            unidad: String(r.unitOfMeasureCode ?? "").trim(),
            almacen: String(r.locationCode ?? "").trim(),
            cantidad,
            recibida,
            facturada: Number(r.quantityInvoiced ?? 0) || 0,
            pendiente: Number(r.outstandingQuantity ?? Math.max(0, cantidad - recibida)) || 0,
            precioUnitario: Number(r.directUnitCost ?? 0) || 0,
            // El codeunit no lo manda hoy; se lee igual por si algún día lo agrega.
            ivaPct: ivaBcDeLinea(r.vatPercent, r.taxPercent),
          };
        }),
      };
    }
  } catch { /* último recurso: la API estándar */ }

  // 2) Red de seguridad: API estándar v2.0. No trae el código de variante, así que
  //    el cotejo que salga de acá tiene que ignorar la variante (lo dice `fuente`).
  try {
    const cid = await getStdCompanyId();
    const filtro = `$filter=${encodeURIComponent(`number eq '${odataStr(no)}'`)}&$select=id&$top=1`;
    const res = await bcFetch(`${stdRoot()}/companies(${cid})/purchaseOrders?${filtro}`, { cache: "no-store" });
    if (!res.ok) return null;
    const id = ((await res.json())?.value ?? [])[0]?.id;
    if (!id) return null;   // el pedido no está en BC: eso lo reporta bcEstadoDelPedido
    // SIN $select a propósito: si uno solo de los campos no existe en la versión de la
    // API, BC contesta 400 y se pierde la lectura entera — o sea, la verificación se
    // apaga justo cuando es el último recurso. Se pide todo y se lee lo que venga.
    const resL = await bcFetch(
      `${stdRoot()}/companies(${cid})/purchaseOrders(${id})/purchaseOrderLines`,
      { cache: "no-store" });
    if (!resL.ok) return null;
    const filas = ((await resL.json())?.value ?? []);
    // Último camino: si acá tampoco hay líneas, el pedido existe pero no se pudo ver su
    // contenido. Se devuelve null ("no se pudo leer") en vez de una lista vacía, que
    // sería acusar a BC de no tener nada.
    if (!filas.length) return null;
    return {
      fuente: "estandar",
      lineas: filas.map((l: any) => {
        const cantidad = Number(l.quantity ?? 0) || 0;
        const recibida = Number(l.receivedQuantity ?? 0) || 0;
        return {
          documentNo: no,
          lineNo: Number(l.sequence ?? 0) || 0,
          tipo: tipoLineaBc(l.lineType),
          itemNo: String(l.lineObjectNumber ?? "").trim(),
          variantCode: "",
          descripcion: String(l.description ?? "").trim(),
          unidad: String(l.unitOfMeasureCode ?? "").trim(),
          almacen: "",
          cantidad,
          recibida,
          facturada: Number(l.invoicedQuantity ?? 0) || 0,
          pendiente: Math.max(0, cantidad - recibida),
          // El costo unitario se llama distinto según la versión de la API.
          precioUnitario: Number(l.unitCost ?? l.directUnitCost ?? 0) || 0,
          ivaPct: ivaBcDeLinea(l.taxPercent, l.vatPercent),
        };
      }),
    };
  } catch { return null; }
}

export type BcVariante = { code: string; descripcion: string; id?: string };

// Resultado de cargar variantes. `disponible=false` significa que NO se pudo
// consultar el catálogo de variantes (p.ej. la app no tiene permiso sobre la
// tabla Item Variant 5401, o la API no está publicada): en ese caso el form
// NO debe asumir "no tiene variantes", porque el item podría tener variante
// obligatoria y el pedido fallaría en BC.
export type BcVariantsResult = { variantes: BcVariante[]; disponible: boolean };

function mapVariantes(rows: any[]): BcVariante[] {
  return (rows ?? []).map((v: any) => ({
    code: v.code ?? v.Code ?? "",
    descripcion: v.description ?? v.Description ?? v.code ?? "",
    id: v.id ?? v.systemId ?? undefined,   // systemId (GUID), para itemVariantId al crear el pedido
  }));
}

// Variantes de un item. Intenta primero la API CUSTOM de Adelante
// (api/adelante/inventory/v1.0/.../itemVariants, page 50128) y, si esa falla,
// cae a la API ESTÁNDAR v2.0 (.../itemVariants). Solo se considera "no tiene
// variantes" cuando alguna de las dos responde OK con lista vacía. Si ambas
// fallan (401/permiso/no publicada), devuelve disponible=false.
const lastGoodVariants = new Map<string, BcVariantsResult>();
export async function bcVariantsEx(itemNo: string): Promise<BcVariantsResult> {
  if (!itemNo) return { variantes: [], disponible: true };
  const filtro = `$filter=itemNumber eq '${encodeURIComponent(itemNo)}'`;

  // 1) API custom de Adelante.
  try {
    const cid = await getCompanyId();
    const res = await bcFetch(`${customRoot("inventory")}/companies(${cid})/itemVariants?${filtro}`, { cache: "no-store" });
    if (res.ok) { const r = { variantes: mapVariantes((await res.json()).value), disponible: true }; lastGoodVariants.set(itemNo, r); return r; }
  } catch { /* intenta la estándar */ }

  // 2) Fallback: API estándar v2.0.
  try {
    const stdCid = await getStdCompanyId();
    const res = await bcFetch(`${stdRoot()}/companies(${stdCid})/itemVariants?${filtro}`, { cache: "no-store" });
    if (res.ok) { const r = { variantes: mapVariantes((await res.json()).value), disponible: true }; lastGoodVariants.set(itemNo, r); return r; }
  } catch { /* ambas fallaron */ }

  // Ambas fallaron (binding parpadeó): si tenemos un resultado bueno previo de este
  // item, lo servimos en vez de alarmar con disponible:false.
  const cached = lastGoodVariants.get(itemNo);
  if (cached) { console.warn(`BC variantes de ${itemNo} falló; sirviendo último resultado bueno cacheado.`); return cached; }
  return { variantes: [], disponible: false };
}

// ---- Variantes de VARIOS ítems en una sola consulta ------------------------
//
// Las pantallas que muestran la variante (materiales solicitados, detalle de la
// solicitud, líneas de la orden) tienen decenas de líneas: preguntar ítem por ítem
// eran decenas de llamadas a BC por cada vez que se abría la pantalla. Se piden en
// lotes de 20 con un solo `$filter`.
const LOTE_VARIANTES = 20;

// Agrupa las filas de itemVariants por ítem. Devuelve null cuando la respuesta no
// dice a qué ítem pertenece cada fila: agrupar a ciegas sería repartir variantes
// entre materiales que no son (mejor "no se pudo" que un dato inventado).
//
// Con un lote de UN solo ítem sí se pueden atribuir todas las filas: la consulta
// preguntó por ese y nada más.
export function agruparVariantes(rows: any[], lote: string[]): Record<string, BcVariante[]> | null {
  const norm = (s: string) => s.trim().toUpperCase();
  const porItem: Record<string, BcVariante[]> = {};
  const indice = new Map<string, string>();
  for (const i of lote) { const k = i.trim(); if (k) { porItem[k] = []; indice.set(norm(k), k); } }
  const unico = Object.keys(porItem).length === 1 ? Object.keys(porItem)[0] : "";
  for (const v of rows ?? []) {
    const item = String(v?.itemNumber ?? v?.ItemNumber ?? v?.itemNo ?? v?.ItemNo ?? "").trim();
    const clave = item ? indice.get(norm(item)) : unico;
    if (!clave) {
      if (!item) return null;   // la respuesta no identifica el ítem y el lote es de varios
      continue;                 // vino un ítem que no se preguntó: se ignora
    }
    porItem[clave].push(...mapVariantes([v]));
  }
  return porItem;
}

async function variantesDeLote(lote: string[]): Promise<Record<string, BcVariante[]> | null> {
  const filtro = `$filter=${encodeURIComponent(lote.map((n) => `itemNumber eq '${n.replace(/'/g, "''")}'`).join(" or "))}`;

  // 1) API custom de Adelante, igual que bcVariantsEx.
  try {
    const cid = await getCompanyId();
    const res = await bcFetch(`${customRoot("inventory")}/companies(${cid})/itemVariants?${filtro}`, { cache: "no-store" });
    if (res.ok) { const g = agruparVariantes((await res.json()).value, lote); if (g) return g; }
  } catch { /* intenta la estándar */ }

  // 2) Fallback: API estándar v2.0.
  try {
    const cid = await getStdCompanyId();
    const res = await bcFetch(`${stdRoot()}/companies(${cid})/itemVariants?${filtro}`, { cache: "no-store" });
    if (res.ok) { const g = agruparVariantes((await res.json()).value, lote); if (g) return g; }
  } catch { /* ambas fallaron */ }

  console.warn(`BC variantes en lote falló para ${lote.length} ítem(s).`);
  return null;
}

export type BcVariantesLote = { porItem: Record<string, BcVariante[]>; disponible: boolean };

// Variantes de una lista de ítems. `disponible=false` significa que algún lote no se
// pudo consultar: la pantalla NO debe concluir "no tiene variantes" (mismo criterio
// que bcVariantsEx). Un lote que falla no se reintenta ítem por ítem a propósito:
// con 100 líneas en pantalla eso serían 100 llamadas a BC justo cuando está mal.
export async function bcVariantesDeItems(items: string[]): Promise<BcVariantesLote> {
  // El itemNo de una línea puede traer la variante pegada ("M11-0081 -VAR 12"): BC
  // solo conoce "M11-0081", así que se pregunta por el código pelado. Es la misma
  // normalización que hace la clave de los documentos (`claveVariante`), y sin ella
  // el PDF quedaba sin el nombre justo en las líneas que sí tienen variante.
  const unicos = [...new Set((items ?? []).map((i) => codigoDeItem(i ?? "")).filter(Boolean))];
  if (!unicos.length) return { porItem: {}, disponible: true };
  const porItem: Record<string, BcVariante[]> = {};
  let disponible = true;
  for (let i = 0; i < unicos.length; i += LOTE_VARIANTES) {
    const lote = unicos.slice(i, i + LOTE_VARIANTES);
    const g = await variantesDeLote(lote);
    if (!g) { disponible = false; continue; }
    Object.assign(porItem, g);
    // Alimenta la caché de "último resultado bueno" que usa bcVariantsEx cuando BC
    // parpadea: lo que ya se preguntó en lote no hay que volver a preguntarlo suelto.
    for (const [item, vs] of Object.entries(g)) lastGoodVariants.set(item, { variantes: vs, disponible: true });
  }
  return { porItem, disponible };
}

// Nombre de cada variante, con la clave que usan los documentos ("ITEM|CODE" →
// "ZAPATO … NO. 42"). Es lo que se imprime al lado del material en el PDF de
// cotización y en el de la orden.
export async function bcNombresDeVariante(items: string[]): Promise<Record<string, string>> {
  const { porItem } = await bcVariantesDeItems(items);
  const out: Record<string, string> = {};
  for (const [item, vs] of Object.entries(porItem)) {
    for (const v of vs) {
      const code = (v.code ?? "").trim();
      if (code) out[claveVariante(item, code)] = (v.descripcion ?? "").trim();
    }
  }
  return out;
}

// systemId (GUID) de una DIMENSIÓN por su código (p.ej. "CC" = Centro de Costo).
// Se consulta en vez de hardcodearse porque el GUID es distinto en cada entorno de
// BC (Sandbox y Production tienen dimensiones con el mismo código y otro id).
const stdDimensionIdCache: Record<string, string | null> = {};
async function getStdDimensionId(cid: string, code: string): Promise<string | null> {
  if (!code) return null;
  if (code in stdDimensionIdCache) return stdDimensionIdCache[code];
  try {
    const filtro = `$filter=${encodeURIComponent(`code eq '${code}'`)}&$select=id,code`;
    const res = await bcFetch(`${stdRoot()}/companies(${cid})/dimensions?${filtro}`, { cache: "no-store" });
    if (res.ok) {
      const id = ((await res.json()).value ?? [])[0]?.id ?? null;
      stdDimensionIdCache[code] = id;
      return id;
    }
  } catch { /* sin dimensión resoluble */ }
  stdDimensionIdCache[code] = null;
  return null;
}

// Código de la dimensión Centro de Costo en BC. Configurable por si cambia el
// nombre de la dimensión; el GUID NO se configura, se consulta (ver arriba).
function codigoDimensionCC(): string {
  return (process.env.BC_DIMENSION_CC ?? "CC").trim();
}

// Estampa la dimensión Centro de Costo = obra en el ENCABEZADO de un pedido recién
// creado (tiene que estar Abierto). Es lo que hace que el pedido entre al workflow
// de aprobación de BC. Devuelve null si quedó puesta, o el motivo si no se pudo.
async function ponerCentroCosto(cid: string, poId: string, obra: string): Promise<string | null> {
  const code = codigoDimensionCC();
  const dimId = await getStdDimensionId(cid, code);
  if (!dimId) return `la dimensión ${code} no existe en Business Central (o no se pudo consultar)`;
  try {
    const res = await bcFetch(`${stdRoot()}/companies(${cid})/purchaseOrders(${poId})/dimensionSetLines`, {
      method: "POST", cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: dimId, valueCode: obra }),
    });
    if (!res.ok) return `BC ${res.status}: ${(await res.text()).slice(0, 200)}`;
  } catch (e: any) {
    return String(e?.message ?? e);
  }
  return null;
}

// Normaliza un precio a número válido para BC (directUnitCost). El precio puede
// llegar como number, o como string desde el request body / la BD, a veces con
// coma decimal o separadores de miles (es-CR: "1.234,56"). Si se manda crudo,
// BC lo recibe mal. Acá lo dejamos siempre como número limpio (5 decimales).
export function toBcAmount(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v * 1e5) / 1e5 : 0;
  if (typeof v === "string") {
    const s = v.replace(/[^\d.,-]/g, "").trim();
    // Con los dos separadores presentes, el DECIMAL es el que aparece último:
    // "1.234,56" (es-CR) → 1234.56 y "1,234.56" (en-US) → 1234.56. Antes se asumía
    // siempre formato es-CR, así que un valor en formato US se leía 1000× más chico
    // (y esto se usa para el precio que viaja a BC).
    const ultimaComa = s.lastIndexOf(",");
    const ultimoPunto = s.lastIndexOf(".");
    let limpio: string;
    if (ultimaComa >= 0 && ultimoPunto >= 0) {
      const decimal = ultimaComa > ultimoPunto ? "," : ".";
      const miles = decimal === "," ? "." : ",";
      limpio = s.split(miles).join("").replace(decimal, ".");
    } else if (ultimaComa >= 0) {
      limpio = s.replace(",", ".");   // "1234,56" → "1234.56"
    } else {
      limpio = s;
    }
    const n = parseFloat(limpio);
    return Number.isFinite(n) ? Math.round(n * 1e5) / 1e5 : 0;
  }
  return 0;
}

// Raíz OData V4 (para los web services de codeunit custom, p.ej. AdelantePO).
function odataRoot(): string {
  const { tenant, environment } = tenantYEntorno();
  return `https://api.businesscentral.dynamics.com/v2.0/${tenant}/${environment}/ODataV4`;
}

// Lanza (Release) un Pedido de compra en BC -> estado "Lanzado".
// La API estándar v2.0 NO puede liberar un pedido; se hace por el web service
// del codeunit custom "Adelante PO Actions" (publicado como "AdelantePO").
// Procedimiento esperado: AdelantePO_ReleaseOrder(orderNo) -> Text (status).
// Devuelve el texto TAL CUAL lo dijo BC, y "" si no dijo nada. Antes un 200 sin
// cuerpo devolvía "Released" por defecto: daba por lanzado algo que nadie confirmó.
// Quien DECIDE algo con el resultado usa bcReleasePedidoVerificado.
export async function bcReleasePedido(orderNo: string): Promise<string> {
  if (!orderNo) throw new Error("Falta el número de pedido para lanzar.");
  const cid = await getStdCompanyId();
  const url = `${odataRoot()}/AdelantePO_ReleaseOrder?company=${encodeURIComponent(cid)}`;
  const res = await bcFetch(url, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderNo }),
  });
  if (!res.ok) throw new Error(`BC release ${res.status}: ${(await res.text()).slice(0, 250)}`);
  const d: any = await res.json().catch(() => ({}));
  return String(d?.value ?? "").trim();
}

// Cómo quedó el pedido después de lanzarlo. Manda lo que se LEYÓ en BC después
// (GetOrderLines, el canal del estado real); lo que contestó el ReleaseOrder solo
// decide si no se pudo releer. Si ninguno de los dos dice nada, "desconocido": NO es
// lanzado. Mismo criterio que Producción desde el 4/9/2026 (CP-005143: "Lanzado" en
// la app con el pedido Abierto en BC).
export function estadoTrasLanzar(dicho: string, leido?: string): { estado: EstadoBcPedido; status: string } {
  const estadoLeido = estadoLanzamientoBc(leido);
  if (estadoLeido !== "desconocido") return { estado: estadoLeido, status: (leido ?? "").trim() };
  return { estado: estadoLanzamientoBc(dicho), status: (dicho ?? "").trim() };
}

// Lanza y después PREGUNTA. Para la aprobación automática: con "lanzado" la orden se
// marca lanzada sin que Luis la vea, así que un 200 del codeunit no alcanza.
// Tira el mismo error que bcReleasePedido si BC no deja lanzar.
export async function bcReleasePedidoVerificado(orderNo: string): Promise<{ estado: EstadoBcPedido; status: string }> {
  const dicho = await bcReleasePedido(orderNo);
  const leido = await bcEncabezadoPedido(orderNo); // null si no se pudo leer (no tira)
  return estadoTrasLanzar(dicho, leido?.status);
}

// Reabre (Reopen) un Pedido de compra en BC -> vuelve de "Lanzado" a "Abierto".
// Es el inverso de bcReleasePedido y hace falta para el flujo real: reabrir la orden
// acá, corregirla y volver a mandarla a aprobación. Con el pedido LANZADO en BC no
// se puede editar ni re-sincronizar, así que hay que des-lanzarlo primero.
// La API estándar v2.0 no puede cambiar el `status`: va por el codeunit custom
// "Adelante PO Actions" (publicado como "AdelantePO").
// Procedimiento esperado: AdelantePO_ReopenOrder(orderNo) -> Text (status).
export async function bcReopenPedido(orderNo: string): Promise<string> {
  if (!orderNo) throw new Error("Falta el número de pedido para reabrir.");
  const cid = await getStdCompanyId();
  const url = `${odataRoot()}/AdelantePO_ReopenOrder?company=${encodeURIComponent(cid)}`;
  const res = await bcFetch(url, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderNo }),
  });
  if (!res.ok) {
    const txt = (await res.text()).slice(0, 250);
    // 404 = el web service no está publicado en BC todavía. Decirlo con nombre y
    // apellido en vez de un "BC reopen 404" que no le dice nada a nadie.
    if (res.status === 404) throw new Error(`el web service AdelantePO_ReopenOrder no está publicado en Business Central`);
    throw new Error(`BC reopen ${res.status}: ${txt}`);
  }
  const d: any = await res.json().catch(() => ({}));
  return d?.value ?? "Open";
}

// CORREGIR EL PRECIO de líneas del pedido que ya tienen material recibido (sin
// facturar), vía AdelantePO_UpdateLinePrices (AdelanteAPI 1.2.31.0). Va por el codeunit
// y no por la API estándar porque ahí es todo o nada: valida todas las líneas, reabre el
// pedido si estaba lanzado y cambia los precios en una sola transacción; si algo falla,
// BC revierte también la reapertura. El pedido queda ABIERTO: relanzarlo (o mandarlo a
// aprobación) lo decide quien llama. Ver lib/corregir-precio.ts.
export async function bcActualizarPreciosPedido(
  orderNo: string,
  lineas: { lineNo: number; itemNo: string; directUnitCost: number; expectedCost: number }[],
): Promise<string> {
  if (!orderNo) throw new Error("Falta el número de pedido de BC.");
  if (!lineas.length) throw new Error("No vino ninguna línea a la que cambiarle el precio.");
  const cid = await getStdCompanyId();
  const res = await bcFetch(`${odataRoot()}/AdelantePO_UpdateLinePrices?company=${encodeURIComponent(cid)}`, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderNo, linesJson: JSON.stringify(lineas) }),
  });
  if (!res.ok) {
    const txt = (await res.text()).slice(0, 600);
    // Sin publicar, BC no conoce la acción: lo dice con un 404 o con un 400 que
    // nombra el segmento de la URL. Las dos cosas significan lo mismo para quien lee.
    if (res.status === 404 || (res.status === 400 && /UpdateLinePrices/i.test(txt) && /segment|segmento|not found|no se encontr/i.test(txt))) {
      throw new Error("Business Central todavía no tiene la acción para corregir precios (AdelantePO_UpdateLinePrices): hay que publicar la extensión AdelanteAPI 1.2.31.0. No se cambió nada.");
    }
    throw new Error(mensajeBc(txt) || `BC ${res.status} al corregir el precio`);
  }
  const d: any = await res.json().catch(() => ({}));
  return String(d?.value ?? "").trim();
}

// Las líneas del pedido CON su Proyecto, por AdelantePO_GetOrderLines: es el único canal
// que lo trae (la página custom purchaseLines y la estándar no). Lo usa la corrección de
// destino (lib/destino-lineas.ts) para saber qué líneas siguen con Proyecto.
export async function bcLineasConProyecto(orderNo: string): Promise<{ status: string; lineas: LineaBcDestino[] }> {
  const no = (orderNo ?? "").trim();
  if (!no) throw new Error("Falta el número de pedido de BC.");
  const cid = await getStdCompanyId();
  const res = await bcFetch(`${odataRoot()}/AdelantePO_GetOrderLines?company=${encodeURIComponent(cid)}`, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderNo: no }),
  });
  if (!res.ok) throw new Error(mensajeBc((await res.text()).slice(0, 600)) || `BC ${res.status} al leer las líneas de ${no}`);
  const d: any = await res.json().catch(() => ({}));
  const payload = JSON.parse(String(d?.value ?? "{}"));
  return {
    status: String(payload?.status ?? "").trim(),
    lineas: (payload?.lines ?? []).map((r: any) => ({
      lineNo: Number(r.lineNo ?? 0) || 0,
      tipo: tipoLineaBc(r.type, r.typeNo),
      itemNo: String(r.no ?? "").trim(),
      variantCode: String(r.variantCode ?? "").trim(),
      almacen: String(r.locationCode ?? "").trim(),
      cantidad: Number(r.quantity ?? 0) || 0,
      recibida: Number(r.quantityReceived ?? 0) || 0,
      jobNo: String(r.jobNo ?? "").trim(),
    })),
  };
}

// CORREGIR EL DESTINO de líneas de un pedido que ya tiene recepciones (quitarle el
// Proyecto al artículo de inventario, ponerle almacén al cargo), vía
// AdelantePO_UpdateLineDestinations (AdelanteAPI 1.2.36.0). Todo o nada, como
// UpdateLinePrices: valida todas, reabre si estaba lanzado, y la línea recibida a medias
// la PARTE (lo recibido se queda como entró, lo pendiente pasa a una línea nueva). El
// pedido queda ABIERTO: relanzarlo lo decide quien llama.
export async function bcCorregirDestinoLineas(orderNo: string, lineas: DestinoLineaBc[]): Promise<string> {
  if (!orderNo) throw new Error("Falta el número de pedido de BC.");
  if (!lineas.length) throw new Error("No vino ninguna línea que corregir.");
  const cid = await getStdCompanyId();
  const res = await bcFetch(`${odataRoot()}/AdelantePO_UpdateLineDestinations?company=${encodeURIComponent(cid)}`, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderNo, linesJson: JSON.stringify(lineas) }),
  });
  if (!res.ok) {
    const txt = (await res.text()).slice(0, 600);
    if (res.status === 404 || (res.status === 400 && /UpdateLineDestinations/i.test(txt) && /segment|segmento|not found|no se encontr/i.test(txt))) {
      throw new Error("Business Central todavía no tiene la acción para corregir el destino de las líneas (AdelantePO_UpdateLineDestinations): hay que publicar la extensión AdelanteAPI 1.2.36.0. No se cambió nada.");
    }
    throw new Error(mensajeBc(txt) || `BC ${res.status} al corregir el destino de las líneas`);
  }
  const d: any = await res.json().catch(() => ({}));
  return String(d?.value ?? "").trim();
}

// AMAZON PAGADO CON TARJETA. Antes de registrar la factura, al pedido hay que ponerle
// la FORMA DE PAGO (la tarjeta que escoge el usuario) y una DIMENSIÓN en el encabezado
// (p.ej. TM = G-GASTOS TARJETAS). Lo hace el codeunit "Adelante PO Actions"
// (AdelantePO_SetTarjetaYDimension, desde AdelanteAPI 1.2.22.0): reabre el pedido
// LANZADO, setea los dos campos, propaga la dimensión a las líneas (UpdateAllLineDim)
// y lo vuelve a lanzar con SkipCheckReleaseRestrictions, sin re-disparar la aprobación.
//
// No va por la API estándar a propósito: purchaseOrders NO expone la forma de pago, y
// un PATCH a la página purchaseDocuments chocaría con el bloqueo del estado Lanzado. El
// codeunit resuelve las dos cosas (release + propagación). Devuelve el estado resultante
// ("Released"). Si algo no calza —tarjeta o valor inexistente, valor bloqueado—, BC NO
// postea nada y acá sube el mensaje LIMPIO del codeunit, para mostrarlo tal cual.
export async function bcSetTarjetaYDimension(
  orderNo: string, paymentMethodCode: string, dimCode: string, dimValueCode: string,
): Promise<string> {
  if (!orderNo) throw new Error("Falta el número de pedido.");
  if (!paymentMethodCode) throw new Error("Falta la forma de pago (tarjeta).");
  if (!dimCode || !dimValueCode) throw new Error("Falta la dimensión o el valor para el encabezado.");
  const cid = await getStdCompanyId();
  const url = `${odataRoot()}/AdelantePO_SetTarjetaYDimension?company=${encodeURIComponent(cid)}`;
  const res = await bcFetch(url, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderNo, paymentMethodCode, dimCode, dimValueCode }),
  });
  if (!res.ok) {
    const txt = await res.text();
    if (res.status === 404) throw new Error("el web service AdelantePO_SetTarjetaYDimension no está publicado en Business Central");
    // El codeunit manda su Error en error.message; se le corta la cola técnica
    // (CorrelationId…) para que llegue el mensaje de negocio y nada más.
    let msg = "";
    try { msg = JSON.parse(txt)?.error?.message ?? ""; } catch { /* vino texto crudo */ }
    msg = (msg || txt).split(/\s*CorrelationId/i)[0].trim();
    throw new Error(msg || `BC ${res.status}`);
  }
  const d: any = await res.json().catch(() => ({}));
  return d?.value ?? "Released";
}

// Una opción de BC con su código y su nombre para mostrar (forma de pago, dimensión,
// valor de dimensión). Lo consume el flujo de "pago con tarjeta" de Amazon.
export type OpcionBc = { code: string; name: string };

// Prefijo de las formas de pago que son TARJETA de crédito en BC (TC LUIS RO, TC
// MARIO…). Configurable por si cambia la convención de nombres. Default "TC ".
function prefijoTarjeta(): string {
  return (process.env.BC_TARJETA_PREFIJO ?? "TC ").trim().toUpperCase();
}

let formasTarjetaCache: OpcionBc[] | null = null;
// Las formas de pago que son TARJETA (para el select de Amazon). Lee paymentMethods de
// la API estándar y deja solo las del prefijo TC. Cacheadas: casi nunca cambian.
export async function bcFormasDePagoTarjeta(): Promise<OpcionBc[]> {
  if (formasTarjetaCache) return formasTarjetaCache;
  const cid = await getStdCompanyId();
  const res = await bcFetch(`${stdRoot()}/companies(${cid})/paymentMethods?$select=code,displayName`, { cache: "no-store" });
  if (!res.ok) throw new Error(`BC ${res.status} al leer las formas de pago`);
  const pref = prefijoTarjeta();
  const todas: any[] = (await res.json()).value ?? [];
  formasTarjetaCache = todas
    .filter((p) => String(p.code ?? "").toUpperCase().startsWith(pref))
    .map((p) => ({ code: String(p.code), name: String(p.displayName ?? p.code) }))
    .sort((a, b) => a.name.localeCompare(b.name, "es"));
  return formasTarjetaCache;
}

let dimensionesCache: OpcionBc[] | null = null;
// Las dimensiones del encabezado que se pueden poner (AC, CC, TM). Las tres de BC.
export async function bcDimensionesEncabezado(): Promise<OpcionBc[]> {
  if (dimensionesCache) return dimensionesCache;
  const cid = await getStdCompanyId();
  const res = await bcFetch(`${stdRoot()}/companies(${cid})/dimensions?$select=code,displayName`, { cache: "no-store" });
  if (!res.ok) throw new Error(`BC ${res.status} al leer las dimensiones`);
  const dims: any[] = (await res.json()).value ?? [];
  dimensionesCache = dims.map((d) => ({ code: String(d.code), name: String(d.displayName ?? d.code) }));
  return dimensionesCache;
}

const valoresDimCache: Record<string, OpcionBc[]> = {};
// Los valores de UNA dimensión (TM → G-GASTOS TARJETAS, M-CONT…; CC → las obras). Para
// el select de valor, que depende de la dimensión escogida. Cacheado por dimensión.
export async function bcValoresDeDimension(code: string): Promise<OpcionBc[]> {
  const key = (code ?? "").trim().toUpperCase();
  if (!key) return [];
  if (valoresDimCache[key]) return valoresDimCache[key];
  const cid = await getStdCompanyId();
  const dimId = await getStdDimensionId(cid, key);
  if (!dimId) throw new Error(`la dimensión ${key} no existe en Business Central`);
  const res = await bcFetch(`${stdRoot()}/companies(${cid})/dimensions(${dimId})/dimensionValues?$select=code,displayName`, { cache: "no-store" });
  if (!res.ok) throw new Error(`BC ${res.status} al leer los valores de ${key}`);
  const vals: any[] = (await res.json()).value ?? [];
  valoresDimCache[key] = vals.map((v) => ({ code: String(v.code), name: String(v.displayName ?? v.code) }));
  return valoresDimCache[key];
}

// EL CAMBIO DE LA APP TIENE QUE LLEGAR AL PEDIDO, Y EL PEDIDO QUEDA ABIERTO.
//
// Un pedido Lanzado en BC no deja que le toquen ni el encabezado ni las líneas. Hasta
// ahora eso terminaba en un aviso rojo ("volvé a guardar") y la orden se quedaba
// distinta de BC — que es exactamente lo que pasó con CP-005249: se le corrigió el
// proveedor acá y en BC el pedido siguió a nombre del otro.
//
// El flujo real es: se corrige acá, la app lo manda a aprobación y Aprobación solo lo
// pasa a Lanzado. Así que si BC se niega por estar Lanzado, la respuesta correcta no
// es rendirse: es DES-LANZARLO y volver a empujar. Queda Abierto a propósito — el
// lanzamiento es de Aprobación, no de esta app.
//
// Se reintenta UNA sola vez. Si el segundo intento falla, el error sube tal cual: ahí
// ya no es el estado del pedido, es otra cosa, y hay que decirla.
export async function conPedidoAbierto<T>(
  orderNo: string,
  accion: () => Promise<T>,
): Promise<{ valor: T; reabierto: boolean }> {
  try {
    return { valor: await accion(), reabierto: false };
  } catch (e: any) {
    if (!bcPideAbierto(String(e?.message ?? e))) throw e;
    // Si BC no deja reabrir (ya tiene recepciones registradas, por ejemplo), su error
    // es el que hay que mostrar: explica por qué el cambio NO puede llegar.
    await bcReopenPedido(orderNo);
    return { valor: await accion(), reabierto: true };
  }
}

// Tipos de línea que se le manda a BC al reescribir un pedido. Es el shape de la
// app, no el de BC: la traducción la hace payloadReplaceLines.
export type LineaReplaceBc = {
  // Mismos cuatro tipos que LineType (lib/types.ts) y mismo mapeo al enum de BC.
  tipo: "articulo" | "recurso" | "activo_fijo" | "cargo";
  itemNo?: string; variantCode?: string; locationCode?: string;
  unidad?: string;   // unidad de COMPRA (EST): en ella están cantidad y precio
  cantidad: number; precio: number | string; descuentoPct?: number;
  jobNo?: string; taskNo?: string;
  // Centro de costo (dimensión CC) de ESTA línea: para qué obra es el material.
  // No es lo mismo que `jobNo`, y por eso son dos campos:
  //   jobNo  → consumo directo: BC lo carga contra el proyecto y NO entra a
  //            inventario. Exige tarea.
  //   centroCosto → el material entra a bodega y queda apartado para esa obra
  //            hasta que campo lo pida. No exige tarea, y es la dimensión que
  //            dispara el workflow de aprobación de BC.
  // Un consumo directo lleva los dos (el CC es su misma obra); una compra para
  // stock lleva solo el CC.
  centroCosto?: string;
  // ¿El artículo es de INVENTARIO en BC (Item.Type = Inventory)? Lo llena
  // `conTipoDeArticulo` justo antes de escribir en BC, y decide si la obra viaja
  // como Proyecto + Tarea o se queda en el almacén de la obra (ver
  // `llevaProyectoEnBc`). Sin dato = inventario, que es el 97 % del catálogo.
  inventariable?: boolean;
  chargeNo?: string; chargeMethod?: string; descripcion?: string;
  // MÁQUINA a la que va el repuesto: el "N.º máquina" del parque de maquinaria de
  // Goom (Purchase Line."GomEqp Machine No.", Code[20]). En BC vive en la LÍNEA, no
  // en el encabezado, y por eso viaja acá: un pedido con repuestos para tres
  // máquinas son tres líneas, cada una con la suya (ver lib/maquinas.ts). Es el dato
  // con el que la maquinaria arma su historial de costos; sin él el gasto queda sin
  // dueño. Solo el N.º — el nombre del parque (`maquinaNombre` en OrdenLinea) es
  // rótulo de pantalla y no se le manda a BC.
  maquinaNo?: string;
  // El IVA% que Proveeduría le puso a la línea en la orden. NO viaja al codeunit (BC
  // no recibe porcentajes: calcula el IVA con los grupos), pero SÍ manda cuando es
  // CERO: ahí se le pone el grupo exento a la línea en BC, para que allá salga en
  // cero igual que en la orden. El default de la app es 13, así que un 0 es una
  // decisión de quien armó la orden, no un campo sin llenar.
  ivaPct?: number;
};

// Almacenes que tienen el CC AMARRADO en BC (dimensión predeterminada con registro
// de valores "Igual código"). Se declara por env porque es configuración de BC:
//
//   BC_CC_POR_ALMACEN="F-MUEBLES=F-MUEBLES,VN-M.28=VN-M.28"
//   BC_CC_POR_ALMACEN="F-MUEBLES"        ← atajo: el valor forzado es el mismo código
//
// OJO CON PARA QUÉ SIRVE: manda en las líneas SIN Job No. —o sea en la compra para
// stock, donde el material entra al inventario del almacén— y no manda en las de
// consumo directo, donde el CC es el de la obra. Nació el 3 sep 2026
// (CP-005293, almacén F-MUEBLES) creyendo que en un choque el CC del almacén tenía
// que ganarle al de la obra, y eso era FALSO: la obra también amarra el suyo con
// "Igual código", así que el parche no arregló nada, solo movió el "no" de BC del
// almacén a la obra. Lo que sí hizo fue trabar cuatro pedidos que antes pasaban
// (CP-005371 el 3 sep, CP-005403, CP-005492 y CP-005701), porque `ALM-GRAL=INV` y
// `ALM-BAR=INV` le pisan a la línea el CC de la obra. Desde el 29 sep la obra manda
// cuando viaja como Job No. (ver dimensionDeLinea), y desde el 6 oct esto vuelve a
// mandar en la compra PARA STOCK, que es donde la obra no es el destino y BC exige
// el CC del almacén igual. Por eso `ALM-BAR=INV` se sacó de la env: ALM-BAR no
// amarra nada en BC, así que ahí la obra de la solicitud sí puede quedar.
//
// UN CHOQUE DE VERDAD NO SE ARREGLA DESDE ACÁ. Si el almacén amarra un valor y la
// obra amarra otro, la línea no se puede registrar con NINGÚN CC y el arreglo es en
// BC (quitarle el "Igual código"). Hoy el único almacén así es ALM-GRAL, que amarra
// INV sin ser su propio código; los otros 236 amarran el suyo, y ALM-PP y LOTES no
// amarran nada. El rodeo operativo es mandar la línea al almacén de la obra, que es
// la convención de la casa (locationCode = N.º de obra).
//
// Y SÍ SE PUEDEN LEER, al contrario de lo que decía este comentario antes:
//   GET /api/v2.0/companies({cid})/defaultDimensions?$filter=dimensionCode eq 'CC'
// devuelve todas con su `postingValidation`. Gotcha: `parentId` viene en ceros, así
// que no dice de quién es cada una; se alinean por orden de tabla+clave.
export function ccForzadoDelAlmacen(locationCode?: string): string {
  const loc = (locationCode ?? "").trim().toUpperCase();
  if (!loc) return "";
  for (const par of (process.env.BC_CC_POR_ALMACEN ?? "").split(/[,;]/)) {
    const [alm, cc] = par.split("=");
    const almacen = (alm ?? "").trim().toUpperCase();
    if (almacen && almacen === loc) return ((cc ?? "").trim() || almacen);
  }
  return "";
}

// Línea de STOCK de producto (artículo sin obra): su almacén, el vigente (F- → ALM-FAB).
// La compra a proyecto (con obra) se queda en el almacén de su obra.
export function lineaStockVigente(l: LineaReplaceBc): LineaReplaceBc {
  if (l.tipo !== "articulo" || (l.jobNo ?? "").trim()) return l;
  const loc = almacenVigente(l.locationCode);
  return loc === (l.locationCode ?? "").trim() ? l : { ...l, locationCode: loc };
}

// Traduce las líneas de la app al JSON que espera AdelantePO_ReplaceOrderLines.
// Está separado y exportado porque acá se decide QUÉ CANTIDAD y QUÉ PRECIO quedan
// en BC — o sea, contra qué van a recibir Bodega y facturar Contabilidad. Cubierto
// por lib/bc-replace.test.ts.
// El centro de costo de una línea, como lo espera el codeunit: código de la
// dimensión + valor. Se manda el código (no se asume "CC" del lado de BC) porque
// cuál es la dimensión de centro de costo es configuración: BC_DIMENSION_CC.
// Sin valor no se manda nada: mandar la clave vacía BORRARÍA la dimensión que BC
// pone sola por el ítem o el almacén (mismo error que se pagó con la unidad y la
// variante en CP-003884).
function dimensionDeLinea(l: LineaReplaceBc): Record<string, string> {
  const deLaLinea = (l.centroCosto ?? "").trim();
  const delAlmacen = ccForzadoDelAlmacen(l.locationCode);
  // CONSUMO DIRECTO (la línea lleva Job No.): MANDA EL CC DE LA OBRA. Medido contra
  // BC Production el 29 sep 2026: de 6 990 líneas ya registradas con obra, 6 989
  // llevan CC = el código de la obra. Pisárselo con el del almacén es lo que trabó
  // CP-005371, CP-005403, CP-005492 y CP-005701 (ver ccForzadoDelAlmacen).
  //
  // COMPRA PARA STOCK (sin Job No.): MANDA EL ALMACÉN. No es la regla de arriba al
  // revés, son dos cosas distintas. Acá la obra no es el destino: el material entra
  // al INVENTARIO del almacén y la obra solo dice para quién se pidió —
  // `centroCostoDeLinea` la saca de la solicitud, no de la línea—. Y de ese lado BC
  // ya tiene decidido qué CC acepta cada almacén y no negocia: ALM-GRAL amarra INV
  // con "Igual código", así que una línea a ALM-GRAL con el CC de una obra NO SE
  // PUEDE REGISTRAR, y el "no" le sale a Bodega semanas después, al recibir.
  //
  // Medido contra BC Production el 6 oct 2026: los 400 movimientos de compra a
  // ALM-GRAL desde agosto llevan TODOS CC=INV, y había 15 líneas abiertas con el CC
  // de una obra, las 15 sin recibir ni facturar (CP-005336 con PV-NOVARUM es la que
  // destapó esto; CP-005878 es del día anterior, o sea que seguía pasando).
  const valor = (l.jobNo ?? "").trim() ? (deLaLinea || delAlmacen) : (delAlmacen || deLaLinea);
  return valor ? { ccCode: codigoDimensionCC(), ccValue: valor } : {};
}

// El centro de costo de un CARGO de producto (flete, impuestos de exterior…).
//
// En BC el cargo no lleva obra (`VerifyLineTypeForJob` no acepta Job No. en una línea
// de cargo) ni almacén, así que el CC es lo único que lo amarra a algo. Salía SIEMPRE
// en blanco: el codeunit lo ignoraba (arreglado en AdelanteAPI 1.2.23.0) y
// Contabilidad lo ponía a mano. CP-006235 (29 oct 2026): impuestos de exterior de una
// compra para HER, las dos líneas con CC=HER y el cargo vacío.
//
// Qué manda, en orden:
//   1. el que Proveeduría le eligió al cargo en Editar (`centroCosto`);
//   2. si no tiene, el de las líneas de material cuando TODAS llevan el mismo: el
//      cargo es costo de ese material (BC se lo reparte al registrar) y es el que
//      Contabilidad le ponía a mano. Si van a varios, no se elige uno por la persona;
//   3. si tampoco, el que amarra el almacén, que es lo que se mandaba antes.
// Acá el almacén NO le gana a lo elegido como en la compra para stock: el cargo no
// entra a ningún almacén en BC, así que no hay "Igual código" con el que chocar.
function dimensionDeCargo(l: LineaReplaceBc, ccDeLasLineas: string): Record<string, string> {
  const valor = (l.centroCosto ?? "").trim() || ccDeLasLineas || ccForzadoDelAlmacen(l.locationCode);
  return valor ? { ccCode: codigoDimensionCC(), ccValue: valor } : {};
}

// El CC que comparten TODAS las líneas de material que van a BC, o "" si van a varios
// o alguna no lleva. Es el mismo que les arma `dimensionDeLinea`, no el que traen
// escrito: una compra para stock a ALM-GRAL viaja con INV aunque la pidiera una obra.
function ccComunDeMateriales(lineas: LineaReplaceBc[]): string {
  const ccs = new Set((lineas ?? [])
    .filter((l) => l.tipo !== "cargo" && (Number(l.cantidad) || 0) > 0)
    .map((l) => (dimensionDeLinea(l).ccValue ?? "").trim()));
  const [unico] = [...ccs];
  return ccs.size === 1 && unico ? unico : "";
}

// ── EL ARTÍCULO DE UNA OBRA VA A SU ALMACÉN, NO AL PROYECTO (9 dic 2026) ──────
// Regla de Contabilidad para pedidos y facturas:
//   1. Artículo: Almacén, CC y AC.
//   2. Servicio: Proyecto, Tarea, CC y AC.
//   3. Cargo de producto: Almacén, CC y AC.
// O sea: el artículo NUNCA lleva Proyecto. Entra al almacén de la obra (el "almacén
// virtual", mismo código que la obra) y de ahí se liquida a la tarea con BOLETA,
// como todo lo demás que se consume en obra.
//
// Hasta hoy el consumo directo viajaba con Job No. + Job Task No., y BC hacía la
// compra y el consumo en el mismo registro. El problema es la CUENTA: ese consumo
// sale con el grupo contable del PROVEEDOR (NACIONAL × BIENES), cuya cuenta de
// ajuste de inventario es «Costo por productos elaborados». La liquidación por
// boleta sale sin grupo de negocio (× BIENES) y pega en «Costo por servicios de
// construcción», que es la correcta. Medido en los movimientos contables de BC
// Production el 9 dic 2026 (una factura de consumo directo contra una boleta y un
// diario de proyecto). Contabilidad tenía que reclasificar a mano cada compra así.
//
// El SERVICIO sí sigue con Proyecto y Tarea: no se almacena (Item.Type Service o
// Non-Inventory), y su compra ya pega directo en costo de servicios de construcción.
//
// La obra no se pierde en el artículo: viaja como CENTRO DE COSTO (dimensionDeLinea)
// y como ALMACÉN (almacenDeLinea), y el AC lo pone BC con la dimensión predeterminada
// del almacén (verificado: las líneas a INF-HDAII sin proyecto ya salen con AC=PRO
// INFRA, igual que con proyecto). La tarea de Ingeniería se queda en la orden para
// quien hace la boleta.
export function llevaProyectoEnBc(l: Pick<LineaReplaceBc, "tipo" | "jobNo" | "inventariable">): boolean {
  return l.tipo === "articulo" && l.inventariable === false && !!(l.jobNo ?? "").trim();
}

// Le marca a cada línea de artículo CON OBRA si es de inventario, con el tipo que
// dice BC (Item.Type: "Inventory" / "Service" / "Non_x002D_Inventory"). Solo esas
// líneas importan: sin obra no hay Proyecto que decidir. Un artículo que BC no
// devolvió NO se adivina — sin saber el tipo no se sabe a qué cuenta va a pegar.
export function marcarInventariables(
  lineas: LineaReplaceBc[],
  tipos: Map<string, string>,
): { lineas: LineaReplaceBc[]; sinTipo: string[] } {
  const sinTipo: string[] = [];
  const out = (lineas ?? []).map((l) => {
    const itemNo = (l.itemNo ?? "").trim();
    if (l.tipo !== "articulo" || !itemNo || !(l.jobNo ?? "").trim()) return l;
    const tipo = tipos.get(itemNo.toUpperCase());
    if (!tipo) { sinTipo.push(itemNo); return l; }
    return { ...l, inventariable: tipo === "Inventory" };
  });
  return { lineas: out, sinTipo: [...new Set(sinTipo)] };
}

// Item.Type de BC por artículo (clave en mayúscula). API estándar, de a 15 por
// consulta para no pasarse del largo del $filter.
export async function bcTiposDeArticulo(itemNos: string[]): Promise<Map<string, string>> {
  const codigos = [...new Set((itemNos ?? []).map((c) => (c ?? "").trim()).filter(Boolean))];
  const out = new Map<string, string>();
  if (!codigos.length) return out;
  const cid = await getStdCompanyId();
  for (let i = 0; i < codigos.length; i += 15) {
    const filtro = codigos.slice(i, i + 15).map((c) => `number eq '${odataStr(c)}'`).join(" or ");
    const res = await bcFetch(`${stdRoot()}/companies(${cid})/items?$filter=${encodeURIComponent(filtro)}&$select=number,type`, { cache: "no-store" });
    if (!res.ok) throw new Error(`BC ${res.status} al leer el tipo de los artículos: ${(await res.text()).slice(0, 200)}`);
    for (const it of ((await res.json()).value ?? [])) {
      const no = String(it.number ?? "").trim().toUpperCase();
      if (no) out.set(no, String(it.type ?? ""));
    }
  }
  return out;
}

// Lo que corre ANTES de escribir líneas en BC: sin el tipo, un artículo de obra
// volvería a viajar con Proyecto (cuenta equivocada) o un servicio sin él (sin costo
// en la obra). Si BC no contesta, no se escribe: es el mismo BC al que se iba a
// escribir, así que reintentar en un momento es la salida.
export async function conTipoDeArticulo(lineas: LineaReplaceBc[]): Promise<LineaReplaceBc[]> {
  const conObra = (lineas ?? []).filter((l) => l.tipo === "articulo" && (l.itemNo ?? "").trim() && (l.jobNo ?? "").trim());
  if (!conObra.length) return lineas ?? [];
  let tipos: Map<string, string>;
  try { tipos = await bcTiposDeArticulo(conObra.map((l) => l.itemNo!)); }
  catch (e) {
    throw new Error(`no se pudo leer en Business Central si los artículos de obra son de inventario o servicio (${String((e as Error)?.message ?? e)}). No se tocó el pedido: reintentá en un momento.`);
  }
  const { lineas: out, sinTipo } = marcarInventariables(lineas, tipos);
  if (sinTipo.length) {
    throw new Error(`Business Central no devolvió el artículo ${sinTipo.join(", ")}, así que no se sabe si es de inventario o servicio. No se tocó el pedido: revisá que el código exista en BC.`);
  }
  return out;
}

// EL ALMACÉN DEL CARGO (regla de Contabilidad, 9 dic 2026: Cargo = Almacén + CC + AC).
// El cargo salía sin almacén y por eso sin AC, que en BC lo pone la dimensión por
// defecto del almacén. No sirve cualquier almacén: ALM-GRAL amarra CC=INV con «Igual
// código», así que un flete de obra con ALM-GRAL no se podría registrar. Se usa el de
// las líneas de material que viajan con el MISMO CC que el cargo: esa pareja almacén ×
// CC ya la aceptó BC en el mismo pedido. Si hay varias, la de mayor importe (es a la
// que BC le reparte la mayor parte del flete). Sin CC en el cargo, o sin una línea que
// lo comparta, no se manda: se queda como hasta ahora y BC no tiene nada que rechazar.
// Mandarlo es seguro contra el codeunit VIEJO (antes de 1.2.36.0): lee clave por clave
// y no conoce esta, así que el cargo entra igual, sin almacén.
export function almacenDelCargo(ccCargo: string, lineas: LineaReplaceBc[]): string {
  const cc = (ccCargo ?? "").trim();
  if (!cc) return "";
  let mejor = { loc: "", importe: -1 };
  for (const l of lineas ?? []) {
    if (l.tipo === "cargo") continue;
    const cantidad = Number(l.cantidad) || 0;
    const loc = (l.locationCode ?? "").trim();
    if (cantidad <= 0 || !loc) continue;
    if ((dimensionDeLinea(l).ccValue ?? "").trim() !== cc) continue;
    const importe = cantidad * (Number(toBcAmount(l.precio)) || 0);
    if (importe > mejor.importe) mejor = { loc, importe };
  }
  return mejor.loc;
}

export function payloadReplaceLines(lineasIn: LineaReplaceBc[]): { lines: Record<string, unknown>[]; omitidas: string[] } {
  const lines: Record<string, unknown>[] = [];
  const omitidas: string[] = [];
  // Última barrera antes de BC: el STOCK de producto no entra a una bodega F- de
  // fábrica, va a ALM-FAB (ver `almacenVigente`). Todo lo que reescribe un pedido pasa
  // por acá —crear al enviar, editar, devolver líneas—, así que ningún camino vuelve a
  // ponerle una F- a una línea que en BC ya está en ALM-FAB (CP-006892 se recibió en
  // F-AGREGADO porque un guardado le reescribió la ubicación). Va ANTES de las
  // dimensiones: el CC lo amarra el almacén (ALM-FAB → INV).
  const lineas = (lineasIn ?? []).map(lineaStockVigente);
  const ccDeLasLineas = ccComunDeMateriales(lineas);
  for (const l of lineas) {
    const nombre = l.descripcion || l.itemNo || l.chargeNo || "línea sin nombre";
    const cantidad = Number(l.cantidad) || 0;
    // El codeunit también omite las cantidades <= 0, pero se filtran acá para que el
    // aviso al usuario diga QUÉ línea se cayó y no un conteo pelado.
    if (cantidad <= 0) { omitidas.push(`${nombre} (cantidad ${cantidad})`); continue; }
    const precio = toBcAmount(l.precio);
    if (l.tipo === "cargo") {
      // El tipo de cargo tiene que ser un Item Charge REAL de BC. Sin él la línea se
      // omite y se avisa, en vez de inventar un código que BC va a rechazar.
      const chargeNo = (l.chargeNo ?? "").trim();
      if (!chargeNo) { omitidas.push(`${nombre} (cargo sin tipo)`); continue; }
      // Al cargo NO se le manda máquina, aunque la orden la traiga. El cargo es UNO
      // solo para todo el pedido y BC lo REPARTE al registrar (AsignarCargosProducto
      // le reescribe cantidad y precio): amarrarlo a una máquina sería decir que el
      // flete de un camión con repuestos de tres máquinas fue de una sola. El costo
      // del flete llega a cada máquina por el reparto, sobre las líneas de artículo
      // que sí la llevan.
      const dimCargo = dimensionDeCargo(l, ccDeLasLineas);
      const almCargo = almacenDelCargo(dimCargo.ccValue ?? "", lineas);
      lines.push({
        type: "Charge", itemChargeNo: chargeNo, description: l.descripcion || chargeNo,
        quantity: cantidad, directUnitCost: precio, chargeMethod: l.chargeMethod || "Amount",
        ...(almCargo ? { locationCode: almCargo } : {}),
        ...dimCargo,
      });
      continue;
    }
    const itemNo = (l.itemNo ?? "").trim();
    if (!itemNo) { omitidas.push(`${nombre} (sin Nº de ${l.tipo === "recurso" ? "recurso" : l.tipo === "activo_fijo" ? "activo fijo" : "artículo"})`); continue; }
    // RECURSO y ACTIVO FIJO: la misma línea de compra de BC con otro `Type`. Van con
    // menos campos a propósito, y no por falta de ganas:
    //   · CON locationCode, igual que el artículo. Acá decía lo contrario —"BC solo
    //     acepta almacén en líneas de artículo"— y es FALSO: se leyó el fuente de la
    //     Base Application 27.4 que viene dentro de los .app de .alpackages, y el
    //     campo 7 "Location Code" de la tabla 39 no tiene ninguna atadura al tipo
    //     (TableRelation incondicional, sin Editable=false, y su OnValidate nunca
    //     prueba el Type). Es más: `InitHeaderDefaults` copia el almacén del
    //     encabezado a TODAS las líneas sin mirar el tipo, así que es BC mismo el que
    //     se lo pone. Y no enciende nada de bodega: bin, WMS y recepción de almacén
    //     están todos detrás de `Type::Item`.
    //     Mandarlo importa por las DIMENSIONES: `InitDefaultDimensionSources` suma la
    //     Location como fuente de dimensión para cualquier tipo de línea, así que sin
    //     almacén esta línea se queda sin el centro de costo que el almacén amarra.
    //   · sin variantCode   → las variantes son del catálogo de artículos.
    //   · sin unidad para el activo fijo → un activo fijo no tiene unidades de
    //     medida en BC; para el recurso sí se manda la suya si viene.
    //   · el activo fijo tampoco lleva obra: BC no acepta Job No. en esas líneas
    //     (lo cobra el libro de depreciación, no el proyecto).
    //   · ni máquina para el activo fijo: la máquina que se COMPRA es el activo, no
    //     el destino del gasto. Ponerle el N.º de otra máquina le cargaría a esa el
    //     costo de un activo que no es suyo. Al recurso sí se le manda: el torno o
    //     la soldadura que se le pagó a un tercero es gasto de esa máquina, y es la
    //     misma línea de compra de BC con otro `Type`.
    if (l.tipo === "recurso" || l.tipo === "activo_fijo") {
      const otro: Record<string, unknown> = {
        type: l.tipo === "recurso" ? "Resource" : "Fixed Asset",
        itemNo, locationCode: l.locationCode ?? "",
        quantity: cantidad, directUnitCost: precio,
        lineDiscountPct: Number(l.descuentoPct) || 0,
        ...dimensionDeLinea(l),
      };
      if (l.tipo === "recurso") {
        // NO se manda jobNo/taskNo. BC prohíbe el Job No. fuera de las líneas de
        // artículo y de cuenta contable —`VerifyLineTypeForJob` en la tabla 39 hace
        // `FieldError` para Resource, Fixed Asset y Charge—, y como la reescritura es
        // TODO-O-NADA, una línea de recurso con obra no se cae sola: tumba el pedido
        // completo y BC se queda con las líneas viejas. Acá se mandaba y nadie lo
        // había topado porque todavía no se compró un servicio contra una obra.
        // La obra de esa línea no se pierde: viaja como CENTRO DE COSTO (la dimensión
        // que arma `dimensionDeLinea`), que es el único amarre a la obra que BC acepta
        // en estas líneas.
        const u = (l.unidad ?? "").trim().toUpperCase();
        if (u) otro.unitOfMeasureCode = u;
        const maq = (l.maquinaNo ?? "").trim();
        if (maq) otro.maquinaNo = maq;
      }
      if (l.descripcion) otro.description = l.descripcion;
      lines.push(otro);
      continue;
    }
    // La unidad viaja junto a la cantidad y el precio. BC igual pone la unidad de
    // compra del ítem al validar el N.º, pero mandarla explícita deja constancia de
    // en qué unidad están estos números: si algún día no coinciden, BC se queda con
    // la del ítem en vez de facturar 1 gramo al precio de un estañón.
    const unidad = (l.unidad ?? "").trim().toUpperCase();
    const variante = (l.variantCode ?? "").trim();
    // El N.º de máquina se manda tal como vino del parque de BC (solo sin espacios):
    // el catálogo lo lee la app de BC mismo, así que el código ya está escrito como
    // allá lo tiene. Mismo criterio que la variante, que también sale de un catálogo
    // de BC y por eso no se le cambia la caja.
    const maquina = (l.maquinaNo ?? "").trim();
    // Proyecto y Tarea SOLO en el servicio (ver `llevaProyectoEnBc`). El artículo de
    // inventario de una obra va a su almacén, con el CC de la obra, y se liquida
    // después con boleta. Vacío no borra nada: es lo que ya viaja en toda compra
    // para stock.
    const conProyecto = llevaProyectoEnBc(l);
    const linea: Record<string, unknown> = {
      type: "Item", itemNo, locationCode: l.locationCode ?? "",
      quantity: cantidad, directUnitCost: precio, lineDiscountPct: Number(l.descuentoPct) || 0,
      jobNo: conProyecto ? (l.jobNo ?? "") : "", taskNo: conProyecto ? (l.taskNo ?? "") : "",
      ...dimensionDeLinea(l),
    };
    // Unidad y variante EN BLANCO no se mandan: mandarlas vacías no es "que BC
    // ponga la del ítem", es BORRAR la que BC ya había puesto al validar el N.º de
    // artículo. Así se cayó CP-003884 al lanzarlo ("Unit of Measure Code must have
    // a value" / "Variant Code must have a value"): el pedido se creaba bien y
    // reventaba después, en manos del aprobador. Omitido, sobrevive el default de BC.
    if (unidad) linea.unitOfMeasureCode = unidad;
    if (variante) linea.variantCode = variante;
    // La MÁQUINA a la que va el repuesto, para que el costo tenga dueño en BC
    // (Purchase Line."GomEqp Machine No.", del parque de Goom). Sin ella la línea
    // llega igual y el gasto queda sin máquina, que es lo que pasaba hasta ahora.
    // Va vacía → no se manda, por la misma razón que la unidad y la variante: una
    // clave en blanco no es "dejá lo que había", es BORRARLO.
    // Mandar esta clave es seguro incluso contra el codeunit VIEJO: AdelantePO_
    // ReplaceOrderLines lee llave por llave con JObj.Get('itemNo'), Get('jobNo')…
    // y nunca recorre el objeto, así que una clave que todavía no conoce ni la ve.
    // O sea: si la 1.2.9.0 no está desplegada, la línea entra igual (sin máquina) y
    // nada revienta — el dato empieza a llegar solo cuando se publique la versión
    // que lo lee.
    //
    // PERO solo junto con el Proyecto (14 dic 2026). Goom no deja REGISTRAR una línea
    // de compra con máquina y sin Project No. («Project No. must have a value»): en BC
    // no hay ni una compra con máquina que se haya registrado sin proyecto. Desde que
    // el artículo de inventario va al almacén sin Proyecto (`llevaProyectoEnBc`), el
    // repuesto con máquina se trababa al facturar. Ahora la máquina NO va en la línea
    // de compra: se queda en la orden y viaja en la LIQUIDACIÓN, que la pone en el
    // diario de proyectos (lib/liquidar-obra.ts), donde queda el historial de la
    // máquina igual que antes.
    if (maquina && conProyecto) linea.maquinaNo = maquina;
    lines.push(linea);
  }
  return { lines, omitidas };
}

// Reescribe TODAS las líneas de un pedido de compra ABIERTO en BC, para reflejar una
// orden que se reabrió y se corrigió en la app. Sin esto el edit queda solo en el SQL
// y Bodega/Contabilidad reciben y facturan contra las líneas viejas.
//
// Va por el codeunit (AdelantePO_ReplaceOrderLines, desde 1.2.3.8) y no por la API
// estándar a propósito: reescribir por la estándar serían N llamadas con fallo
// parcial garantizado, y encima se traga las líneas de Item Charge sin avisar. El
// codeunit lo hace todo-o-nada y él mismo se niega si el pedido está lanzado o si ya
// tiene recepciones registradas.
// ── EL IVA DE LAS LÍNEAS LO DICE LA ORDEN ────────────────────────────────────
// El codeunit borra y recrea las líneas, y cada línea nueva nace con el grupo de IVA
// del ARTÍCULO. Hubo una capa (b55789d, ago 2026) que leía el grupo de antes y lo
// reponía después, para no pisar lo que Contabilidad hubiera corregido a mano en BC.
// Se quitó el 9 sep 2026, por dos razones:
//
//   1. NUNCA funcionó. Guardaba lo que la API DEVUELVE al leer —el VAT Identifier,
//      "EXENTO"— e intentaba escribirlo tal cual, y como código de grupo eso no
//      existe: BC contestaba `Internal_InvalidTableRelation` en cada reescritura. El
//      aviso "no se pudo volver a poner el grupo" salía siempre, sobre un pedido que
//      quedaba bien.
//   2. Ya no hace falta. La orden dice qué IVA lleva la compra y ese % viaja a BC
//      (ver `ivaOrdenPorCodigo` más abajo). No hay nada que "conservar": el IVA
//      se pone en la orden y BC queda igual, todas las veces.
export type LineaIvaBc = { id: string; code: string; taxCode: string;
  // El % que BC calcula HOY con ese grupo. Es el dato que manda: los textos de
  // `taxCode` no se pueden comparar entre leer y escribir.
  taxPercent?: number;
  // El N.º de línea de BC (10000, 20000…). Es la llave con la que se le pide a la
  // página Purchase_Order_Line_Excel la FAMILIA del grupo de IVA, que la API
  // estándar no devuelve (ver `bcFamiliasIvaDeLineas`).
  sequence?: number };

// Las líneas del pedido con su grupo de IVA, por la API estándar. null si no se pudo.
// Trae también el ESTADO del pedido: un pedido lanzado no se edita en BC, y decirlo
// antes de intentarlo es más claro que el error crudo de allá.
async function bcLineasIvaDePedido(cid: string, orderNo: string): Promise<{ poId: string; status: string; lineas: LineaIvaBc[] } | null> {
  const filtro = `$filter=${encodeURIComponent(`number eq '${odataStr(orderNo)}'`)}&$select=id,status&$top=1`;
  const res = await bcFetch(`${stdRoot()}/companies(${cid})/purchaseOrders?${filtro}`, { cache: "no-store" });
  if (!res.ok) return null;
  const po = ((await res.json())?.value ?? [])[0];
  const poId = po?.id;
  if (!poId) return null;
  const resL = await bcFetch(
    `${stdRoot()}/companies(${cid})/purchaseOrders(${poId})/purchaseOrderLines?$select=id,sequence,lineObjectNumber,taxCode,taxPercent`,
    { cache: "no-store" });
  if (!resL.ok) return null;
  const lineas: LineaIvaBc[] = (((await resL.json())?.value ?? []) as any[])
    .map((l) => ({
      id: String(l?.id ?? ""),
      code: String(l?.lineObjectNumber ?? "").trim().toUpperCase(),
      taxCode: String(l?.taxCode ?? "").trim(),
      taxPercent: Number(l?.taxPercent),
      sequence: Number(l?.sequence),
    }))
    .filter((l) => l.id && l.code);
  return { poId, status: String(po?.status ?? "").trim(), lineas };
}

// El IVA% que la app pone sola cuando nadie toca el campo. Ya no decide si algo
// viaja a BC o no —viaja todo—, pero sigue siendo el valor con el que se llena una
// línea a la que le falta el dato.
export const IVA_DEFAULT_APP = 13;

// La familia de grupos de IVA con la que se trabaja cuando BC no dice otra cosa. Es
// la que la app venía usando para el exento (EXENTO-BIENES).
export const FAMILIA_IVA_DEFAULT = "BIENES";

// Código (artículo o cargo) → el IVA% que la ORDEN le puso, y los códigos que
// quedaron ambiguos.
//
// EL % DE LA ORDEN MANDA, TODOS. Hubo una versión de unas horas (30 sep 2026) en la
// que el 13 no viajaba, para no pisarle a Contabilidad los artículos que tiene
// configurados en BC al 1%, 2% o 4%. David lo pidió al revés y tiene razón: quien
// arma la orden tiene enfrente la cotización del proveedor, que es mejor dato que
// una ficha de BC que nadie revisa. Medido ese día sobre los 266 pedidos vivos: de
// 834 líneas, 790 están en IVA13% y solo 4 tienen otra cosa por la ficha del
// artículo (M17-0290 inscripción de vehículo ×2, AF-0190, y M17-0300 papel higiénico
// en 1%); los 6 pedidos 100% exentos son importaciones, donde la orden ya dice 0.
//
// Una línea SIN `ivaPct` no es una decisión de nadie, pero el tipo la exige y del
// SQL siempre viene un número: se normaliza al default para que el caso no exista.
//
// OJO CON EL MISMO CÓDIGO DOS VECES: las líneas de la app y las de BC se casan por
// código, que es lo único que comparten después de que el codeunit las reescribe. Si
// el mismo artículo aparece dos veces con IVA distinto, allá no hay forma de saber
// cuál es cuál, así que ese código no se toca y se avisa.
export function ivaOrdenPorCodigo(lineas: LineaReplaceBc[]): { porCodigo: Record<string, number>; ambiguos: string[] } {
  const vistos = new Map<string, Set<number>>();
  for (const l of lineas ?? []) {
    const code = String(l?.tipo === "cargo" ? l?.chargeNo : codigoDeItem(String(l?.itemNo ?? ""))).trim().toUpperCase();
    if (!code) continue;
    const crudo = l?.ivaPct === undefined || l?.ivaPct === null ? IVA_DEFAULT_APP : Number(l.ivaPct);
    const pct = Number.isFinite(crudo) && crudo >= 0 ? crudo : IVA_DEFAULT_APP;
    if (!vistos.has(code)) vistos.set(code, new Set());
    vistos.get(code)!.add(pct);
  }
  const porCodigo: Record<string, number> = {};
  const ambiguos: string[] = [];
  for (const [code, pcts] of vistos) {
    if (pcts.size > 1) { ambiguos.push(code); continue; }
    porCodigo[code] = [...pcts][0];
  }
  return { porCodigo, ambiguos };
}

// De las líneas que BC tiene, las que hay que tocar: aquellas cuyo código la orden
// decidió y a las que BC les está calculando otra cosa. Las que ya coinciden se
// dejan quietas — un PATCH de más es una escritura en BC que no hace falta.
export function lineasConIvaDistinto(porCodigo: Record<string, number>, lineasBc: LineaIvaBc[]): { linea: LineaIvaBc; pct: number }[] {
  const out: { linea: LineaIvaBc; pct: number }[] = [];
  for (const l of lineasBc ?? []) {
    if (!l?.id) continue;
    const pct = porCodigo?.[String(l.code ?? "").trim().toUpperCase()];
    if (pct === undefined) continue;
    const actual = Number(l.taxPercent);
    if (Number.isFinite(actual) && Math.abs(actual - pct) < 1e-9) continue;
    out.push({ linea: l, pct });
  }
  return out;
}

// La familia de un grupo de IVA de BC: lo que va después del primer guion
// ("IVA13%-BIENES" → "BIENES"). Vacío si el texto no tiene esa forma.
export function familiaDeGrupoIva(grupo?: string): string {
  const g = String(grupo ?? "").trim().toUpperCase();
  const i = g.indexOf("-");
  return i < 0 ? "" : g.slice(i + 1).trim();
}

// El VAT Prod. Posting Group con el que BC da una tasa, dentro de una FAMILIA: así
// se llaman en `taxGroups` (EXENTO-BIENES, IVA1%-BIENES, IVA13%-SERV…). La familia
// se conserva de la que la línea ya tiene allá: cambiarle la tasa a un servicio no
// lo convierte en un bien, y el grupo equivocado manda el IVA a otra cuenta.
export function grupoIvaDeTasa(pct: number, familia?: string): string {
  const fam = (familia ?? "").trim().toUpperCase() || FAMILIA_IVA_DEFAULT;
  if (Math.abs(Number(pct)) < 1e-9) {
    // El nombre del exento sale de env por si en BC lo renombran; de ahí se toma el
    // prefijo y se le pone la familia de la línea.
    const base = grupoIvaExento();
    const i = base.indexOf("-");
    return i < 0 ? base : `${base.slice(0, i)}-${fam}`;
  }
  return `IVA${Number(pct)}%-${fam}`;
}

// Los % de IVA que BC tiene configurados para una familia, leídos de los nombres de
// sus grupos ("IVA4%-BIENES" → 4; el exento cuenta como 0). Sirve para que, cuando
// alguien pide un % que no existe, el error diga qué SÍ se puede poner.
export function tasasIvaDisponibles(grupos: string[], familia?: string): number[] {
  const fam = (familia ?? "").trim().toUpperCase() || FAMILIA_IVA_DEFAULT;
  const out = new Set<number>();
  for (const g of grupos ?? []) {
    const code = String(g ?? "").trim().toUpperCase();
    if (familiaDeGrupoIva(code) !== fam) continue;
    if (code.startsWith("EXENTO")) { out.add(0); continue; }
    const m = code.match(/^IVA(\d+(?:[.,]\d+)?)%/);
    if (m) out.add(Number(m[1].replace(",", ".")));
  }
  return [...out].sort((a, b) => a - b);
}

// La familia del grupo de IVA que cada línea tiene HOY en BC, por N.º de línea.
// Hace falta porque la API estándar, al leer, devuelve el VAT Identifier ("IVA13") y
// de ahí no sale la familia; la página Purchase_Order_Line_Excel sí da el grupo
// entero ("IVA13%-BIENES"). Es MEJOR ESFUERZO: si esa página no está publicada en el
// entorno, se devuelve vacío y cada línea cae en BIENES, que es exactamente lo que
// la app venía haciendo cuando solo empujaba el exento.
async function bcFamiliasIvaDeLineas(cid: string, orderNo: string): Promise<Record<number, string>> {
  try {
    const filtro = encodeURIComponent(`Document_Type eq 'Order' and Document_No eq '${odataStr(orderNo)}'`);
    const res = await bcFetch(
      `${odataRoot()}/Purchase_Order_Line_Excel?company=${encodeURIComponent(cid)}&$filter=${filtro}&$select=Line_No,VAT_Prod_Posting_Group`,
      { cache: "no-store" });
    if (!res.ok) return {};
    const out: Record<number, string> = {};
    for (const l of (((await res.json())?.value ?? []) as any[])) {
      const n = Number(l?.Line_No);
      const fam = familiaDeGrupoIva(l?.VAT_Prod_Posting_Group);
      if (Number.isFinite(n) && fam) out[n] = fam;
    }
    return out;
  } catch { return {}; }
}

export type ResultadoReplace = {
  resultado: string;
  omitidas: string[];
  // Líneas cuyo IVA quedó en BC como lo dice la orden ("M17-0051 → IVA1%-BIENES").
  ivaAplicado: string[];
  // Solo cuando algo NO se pudo: el IVA del pedido en BC quedó distinto al de la orden.
  avisoIva?: string;
};

export async function bcReplaceOrderLines(orderNo: string, lineasIn: LineaReplaceBc[]): Promise<ResultadoReplace> {
  if (!orderNo) throw new Error("Falta el número de pedido de BC.");
  // Todo lo que escribe líneas pasa por acá (crear al enviar, editar, devolver), así
  // que acá se decide —con el tipo que dice BC— qué línea de obra lleva Proyecto.
  const lineas = await conTipoDeArticulo(lineasIn);
  const { lines, omitidas } = payloadReplaceLines(lineas);
  if (!lines.length) throw new Error("Ninguna línea de la orden es válida para BC.");
  const cid = await getStdCompanyId();
  const url = `${odataRoot()}/AdelantePO_ReplaceOrderLines?company=${encodeURIComponent(cid)}`;
  const res = await bcFetch(url, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    // OJO: `linesJson` viaja como STRING con el JSON escapado (mismo estilo que el
    // resto del codeunit), NO como objeto anidado.
    body: JSON.stringify({ orderNo, linesJson: JSON.stringify({ lines }) }),
  });
  if (!res.ok) {
    const txt = (await res.text()).slice(0, 400);
    if (res.status === 404) throw new Error("el web service AdelantePO_ReplaceOrderLines no está publicado en Business Central");
    throw new Error(`BC ${res.status}: ${txt}`);
  }
  const d: any = await res.json().catch(() => ({}));
  const resultado = String(d?.value ?? "Líneas reescritas en BC.");
  let avisoIva: string | undefined;

  // ── EL IVA DE LA ORDEN VIAJA A BC ───────────────────────────────────────────
  // El % que Proveeduría le puso a la línea es el que tiene que salir en BC. Antes
  // solo viajaba el 0 (la importación exenta) y cualquier otro se quedaba en el
  // estimado y en el PDF: BC calculaba el suyo con el grupo del artículo y la
  // diferencia había que ir a arreglarla a mano allá.
  //
  // CP-005814 (30 sep 2026, Multisuministros): dos líneas puestas en 1%. ESCOBA
  // GRANDE salió en 1% —de casualidad, porque el artículo ya era IVA1%-BIENES en
  // BC— y PALA PARA RECOGER BASURA salió en 13%, ₡511,20 de más sobre ₡4.260.
  //
  // Solo se escribe lo que está DISTINTO allá (`lineasConIvaDistinto`): en la compra
  // normal la orden dice 13 y BC ya calcula 13, así que no sale ni un PATCH.
  const ivaAplicado: string[] = [];
  const { porCodigo, ambiguos } = ivaOrdenPorCodigo(lineas);
  if (ambiguos.length) {
    avisoIva = `OJO con el IVA: ${ambiguos.join(", ")} está en más de una línea con IVA distinto, y en Business Central las líneas se reconocen por código, así que allá ese IVA quedó como lo calcula BC. Poneles el mismo % a todas las líneas del mismo artículo.`;
  }
  if (Object.keys(porCodigo).length) {
    try {
      const post = await bcLineasIvaDePedido(cid, orderNo);
      const pendientes = lineasConIvaDistinto(porCodigo, post?.lineas ?? []);
      if (pendientes.length) {
        const familias = await bcFamiliasIvaDeLineas(cid, orderNo);
        const existentes = await bcGruposIvaProducto(cid);
        for (const { linea: l, pct } of pendientes) {
          const fam = familias[Number(l.sequence)] || FAMILIA_IVA_DEFAULT;
          const grupo = grupoIvaDeTasa(pct, fam);
          const actual = Number(l.taxPercent);
          // Un grupo que no existe en BC da un error suyo que no dice qué hacer. Se
          // corta antes y se nombran los % que esa familia sí tiene configurados.
          if (existentes && !existentes.includes(grupo.toUpperCase())) {
            const tasas = tasasIvaDisponibles(existentes, fam);
            avisoIva = [avisoIva, `OJO con el IVA: la orden dice ${pct}% en ${l.code}, pero Business Central no tiene el grupo ${grupo}, así que esa línea quedó en ${actual}%.${tasas.length ? ` Los % configurados para ${fam} son ${tasas.join(", ")}.` : ""} Corregí el % en la orden o pedile a Contabilidad que cree el grupo.`].filter(Boolean).join(" · ");
            continue;
          }
          const r = await bcFetch(`${stdRoot()}/companies(${cid})/purchaseOrders(${post!.poId})/purchaseOrderLines(${l.id})`, {
            method: "PATCH", cache: "no-store",
            headers: { "Content-Type": "application/json", "If-Match": "*" },
            body: JSON.stringify({ taxCode: grupo }),
          });
          if (r.ok) ivaAplicado.push(`${l.code} → ${grupo}`);
          else {
            // No es fatal: el pedido está bien, lo que quedó mal es el IVA. Se dice.
            avisoIva = [avisoIva, `OJO con el IVA: la orden dice ${pct}% en ${l.code} pero Business Central le sigue calculando ${actual}% y no dejó cambiarlo (${mensajeBc((await r.text()).slice(0, 300))}).`].filter(Boolean).join(" · ");
          }
        }
      }
    } catch (e: any) {
      avisoIva = [avisoIva, `OJO con el IVA: no se pudo aplicar en Business Central el IVA que la orden tiene en ${Object.keys(porCodigo).length} línea(s) (${String(e?.message ?? e)}). Revisá el IVA del pedido allá.`].filter(Boolean).join(" · ");
    }
  }
  return { resultado, omitidas, ivaAplicado, avisoIva };
}

// ── DEJAR EL PEDIDO EXENTO DE IVA EN BC ──────────────────────────────────────
// Una importación no lleva IVA: el impuesto se paga en aduana y viaja en su propia
// línea de cargo ("Impuestos Exterior"). BC no lo sabe — calcula el IVA cruzando el
// grupo del ENCABEZADO con el del ARTÍCULO, y los artículos traen IVA13, así que el
// pedido sale con 13% aunque la orden diga 0% (CP-005254, AMAZON: ₡1.270,16 de más
// sobre un artículo de ₡9.770,43).
//
// Hasta acá la app solo lo EXPLICABA y el arreglo lo hacía Contabilidad a mano en BC.
// Esto lo empuja desde la app: le pone a cada línea el grupo exento por la API
// estándar (en `purchaseOrderLines`, `taxCode` ES el VAT Prod. Posting Group) y
// vuelve a leer los totales para decir en qué quedó el IVA DE VERDAD, no en qué
// debería haber quedado.
//
// El grupo del ENCABEZADO no se toca, y no hace falta: las facturas de importación de
// AMAZON que ya están registradas en 0% (CFR-009320, CFR-008565, CFR-007919…) tienen
// el proveedor tal como está hoy y EXENTO en las líneas. Si en algún pedido esa
// combinación no diera 0, la relectura lo canta y ahí sí hay que cambiar el grupo del
// encabezado en BC (la API estándar no lo expone).
//
// El nombre del grupo sale de BC_IVA_GRUPO_EXENTO por si en BC lo renombran; el
// default es el que la compañía usa hoy.
export function grupoIvaExento(): string {
  return (process.env.BC_IVA_GRUPO_EXENTO || "EXENTO-BIENES").trim();
}

// OJO — LEER Y ESCRIBIR `taxCode` NO HABLAN EL MISMO IDIOMA.
// Al LEER, la API devuelve el VAT **Identifier** de la combinación ("EXENTO",
// "IVA13"). Al ESCRIBIR, espera el código del VAT **Prod. Posting Group**
// ("EXENTO-BIENES", "IVA13%-BIENES"), que es lo que lista `taxGroups`. Mandar el
// identifier hace que BC conteste `Internal_InvalidTableRelation` ("contains a value
// (EXENTO) that cannot be found"), que fue lo que pasó con CP-005254 el 9 sep 2026.
//
// Por eso "esta línea ya está exenta" NO se decide comparando textos: se decide con
// el % que BC está calculando. Si ya es 0, no hay nada que arreglarle; cada PATCH de
// más es una escritura en BC que no hace falta.
export function lineasAExonerar(lineas: LineaIvaBc[], grupo: string): LineaIvaBc[] {
  const g = String(grupo ?? "").trim().toUpperCase();
  if (!g) return [];
  return (lineas ?? []).filter((l) => {
    if (!l?.id) return false;
    const pct = Number(l?.taxPercent);
    if (Number.isFinite(pct) && Math.abs(pct) < 1e-9) return false;   // ya va sin IVA
    // Sin % que mirar (BC no lo dio), queda el texto: puede venir como el grupo
    // entero o como su identifier, que es el grupo hasta el primer "-".
    const actual = String(l?.taxCode ?? "").trim().toUpperCase();
    return !actual || (actual !== g && actual !== g.split("-")[0]);
  });
}

// Los VAT Prod. Posting Groups que existen en BC (`taxGroups`), en mayúscula. null si
// no se pudieron leer. Sirve para no mandarle a BC un grupo que no existe y comerse
// un error suyo que no dice qué hacer.
async function bcGruposIvaProducto(cid: string): Promise<string[] | null> {
  try {
    const res = await bcFetch(`${stdRoot()}/companies(${cid})/taxGroups?$select=code&$top=200`, { cache: "no-store" });
    if (!res.ok) return null;
    return (((await res.json())?.value ?? []) as any[])
      .map((g) => String(g?.code ?? "").trim().toUpperCase()).filter(Boolean);
  } catch { return null; }
}

// El "message" de adentro del error de BC. Sin esto, en pantalla salía el JSON crudo
// (`{"error":{"code":"Internal_InvalidTableRelation","message":"…"}}`), que es
// justamente lo que nadie puede leer cuando algo falla.
function mensajeBc(txt: string): string {
  try {
    const m = JSON.parse(txt)?.error?.message;
    if (m) return String(m).replace(/\s*CorrelationId:.*$/is, "").trim();
  } catch { /* no era JSON: se devuelve tal cual */ }
  return txt.trim();
}

export type ResultadoExonerar = {
  grupo: string;
  // "M05-0804: IVA13 → EXENTO"
  cambiadas: string[];
  yaEstaban: string[];
  fallas: string[];
  ivaAntes: number;
  ivaDespues: number;
  totalDespues: number;
  moneda: string;
  // El pedido estaba LANZADO en BC y hubo que des-lanzarlo para poder tocarle el IVA.
  // `relanzado` dice si quedó como estaba. `reabierto` en true con `relanzado` en
  // false es lo que hay que gritar: el pedido se quedó ABIERTO allá.
  reabierto: boolean;
  relanzado: boolean;
  // Lo que quedó a medias: líneas que BC no dejó cambiar, un IVA que sigue vivo
  // porque falta el grupo del encabezado, o un pedido que no se pudo volver a lanzar.
  aviso?: string;
};

export async function bcExonerarLineasPedido(orderNo: string): Promise<ResultadoExonerar> {
  if (!orderNo) throw new Error("Falta el número de pedido de BC.");
  const grupo = grupoIvaExento();
  const cid = await getStdCompanyId();
  const antes = await bcLineasIvaDePedido(cid, orderNo);
  if (!antes) {
    throw new Error(`No se pudieron leer las líneas del pedido ${orderNo} en Business Central. Reintentá; si sigue, revisá que el pedido exista allá.`);
  }
  if (!antes.lineas.length) throw new Error(`El pedido ${orderNo} no tiene líneas en Business Central.`);
  // ACÁ VIVÍA UN FRENO QUE SE RENDÍA SI `antes.status` DECÍA "Released". Se quitó el
  // 23 sep 2026, porque ese campo NO SIRVE para saberlo: CP-005636 estaba Lanzado en
  // la pantalla de BC y la API estándar lo devolvía como "Open". El freno no saltó,
  // los cuatro PATCH salieron igual y BC los rechazó uno por uno con "Status must be
  // equal to 'Open'… Current value is 'Released'" — y el aviso de la pantalla mandó a
  // Proveeduría a pedirle el arreglo a alguien más, que es justo lo que este botón
  // vino a evitar.
  //
  // Así que el estado no se pregunta: se descubre cuando BC dice que no, y entonces
  // el pedido se des-lanza, se corrige y se VUELVE A LANZAR (loop de abajo). Es el
  // mismo criterio de `conPedidoAbierto`, con una diferencia que importa: allá el
  // pedido queda Abierto a propósito porque lo va a lanzar Aprobación; acá ya estaba
  // lanzado y aprobado, así que dejarlo abierto sería quitarle a Bodega el pedido
  // contra el que recibe.
  // Que el grupo EXISTA en BC se revisa ACÁ, no en el PATCH: mandarle uno inventado
  // devuelve un `Internal_InvalidTableRelation` que no le dice a nadie qué hacer.
  const catalogo = await bcGruposIvaProducto(cid);
  if (catalogo && !catalogo.includes(grupo.toUpperCase())) {
    const exentos = catalogo.filter((g) => g.startsWith("EXENTO") || g.startsWith("EXONERADO"));
    throw new Error(
      `Business Central no tiene ningún grupo de IVA de producto que se llame "${grupo}". ` +
      (exentos.length ? `Los que hay para esto son: ${exentos.join(", ")}. ` : "") +
      `Se configura con BC_IVA_GRUPO_EXENTO.`);
  }
  const totalesAntes = await bcOrdenTotales(orderNo);

  const pendientes = lineasAExonerar(antes.lineas, grupo);
  const yaEstaban = antes.lineas.filter((l) => !pendientes.includes(l)).map((l) => l.code);
  const cambiadas: string[] = [];
  const fallas: string[] = [];
  let reabierto = false;
  let relanzado = false;
  let avisoLanzar: string | undefined;

  // El PATCH de una línea. Devuelve null si BC lo aceptó, o el motivo del "no" ya
  // legible. Es una función porque en el peor caso se llama dos veces por línea: una
  // para saber si BC deja y otra después de des-lanzar el pedido.
  const ponerleElGrupo = async (l: LineaIvaBc): Promise<string | null> => {
    const r = await bcFetch(`${stdRoot()}/companies(${cid})/purchaseOrders(${antes.poId})/purchaseOrderLines(${l.id})`, {
      method: "PATCH", cache: "no-store",
      headers: { "Content-Type": "application/json", "If-Match": "*" },
      body: JSON.stringify({ taxCode: grupo }),
    });
    return r.ok ? null : mensajeBc((await r.text()).slice(0, 400));
  };

  for (const l of pendientes) {
    let falla = await ponerleElGrupo(l);
    // "Tiene que estar Abierto": se des-lanza UNA vez y se reintenta. Las líneas que
    // siguen ya encuentran el pedido abierto.
    if (falla && bcPideAbierto(falla) && !reabierto) {
      try {
        await bcReopenPedido(orderNo);
        reabierto = true;
        falla = await ponerleElGrupo(l);
      } catch (e: any) {
        // BC puede negarse a reabrir (el pedido ya tiene recepciones registradas, por
        // ejemplo). Ese "no" es el que explica por qué el IVA no se puede cambiar.
        falla = `${falla} — y tampoco dejó reabrir el pedido para corregirlo: ${String(e?.message ?? e)}`;
      }
    }
    if (falla) fallas.push(`${l.code} (${falla})`);
    else cambiadas.push(`${l.code}: ${l.taxCode || "(sin grupo)"} → ${grupo}`);
  }

  // Se lo devuelve a BC como estaba. Si esto falla hay que decirlo fuerte: el pedido
  // quedaría Abierto allá y Bodega no puede recibir contra un pedido sin lanzar.
  if (reabierto) {
    try {
      await bcReleasePedido(orderNo);
      relanzado = true;
    } catch (e: any) {
      avisoLanzar = `OJO: para cambiarle el IVA hubo que des-lanzar el pedido ${orderNo} en Business Central y NO se pudo volver a lanzar (${String(e?.message ?? e)}). Allá quedó ABIERTO: lanzalo en BC o pedíselo a Aprobación, porque si no Bodega no puede recibir contra él.`;
    }
  }

  // BC recalcula al momento: los totales de después son el resultado real, no el
  // esperado. Eso es lo que se le muestra a quien apretó el botón.
  const despues = await bcOrdenTotales(orderNo);
  const ivaAntes = Number(totalesAntes?.iva ?? 0);
  const ivaDespues = Number(despues?.iva ?? 0);
  let aviso: string | undefined;
  if (fallas.length) {
    aviso = `Business Central no dejó cambiarle el grupo de IVA a ${fallas.length} línea(s) del pedido ${orderNo}: ${fallas.join("; ")}. Esas líneas siguen con el IVA de antes.`;
  } else if (despues && Math.abs(ivaDespues) > 0.01) {
    aviso = `Las líneas del pedido ${orderNo} quedaron en ${grupo}, pero Business Central sigue calculando IVA (${ivaDespues.toFixed(2)}). Eso ya es el grupo de IVA del ENCABEZADO: en BC, en el pedido, poné el Grupo registro IVA negocio en EXTRANJERO (y lo mismo en la ficha del proveedor, para los pedidos que vengan).`;
  }
  // El pedido abierto y sin volver a lanzar va PRIMERO: es lo más urgente de todo lo
  // que esta función puede dejar a medias.
  aviso = [avisoLanzar, aviso].filter(Boolean).join(" ") || undefined;
  return {
    grupo, cambiadas, yaEstaban, fallas,
    ivaAntes, ivaDespues,
    totalDespues: Number(despues?.total ?? 0),
    moneda: String(despues?.currencyCode ?? totalesAntes?.currencyCode ?? ""),
    reabierto, relanzado,
    aviso,
  };
}

// Traduce las líneas de una orden de la app (las que devuelve `getOrden`) a las
// que entiende el codeunit. Estaba escrito dos veces —al editar y al enviar a
// aprobación— y los dos caminos TIENEN que mandar exactamente lo mismo: si no,
// guardar una orden cambiaría en BC algo que crearla no había puesto.
//
// El almacén cae al de recepción por defecto cuando la línea no trae uno: sin
// locationCode el material no entra a ningún lado y el stock no sube. Y la línea que
// va a una obra viaja SIEMPRE al almacén de su obra, diga lo que diga el SQL
// (`almacenDeLinea`): así una orden vieja que quedó con ALM-GRAL se cura sola al
// volver a guardarla o enviarla.
export function lineasOrdenParaBc(
  lineas: OrdenLinea[],
  // Obra de la SOLICITUD por línea (idPedidoCompraDet → obra). Es de dónde sale el
  // centro de costo de una compra para STOCK: ahí la obra existe —el material queda
  // apartado en bodega para ella— pero no puede viajar como Job No., porque BC exige
  // tarea con él y una compra para stock no la tiene.
  obraDeSolicitud?: Map<string, string>,
): LineaReplaceBc[] {
  return lineas.map((l) => ({
    tipo: l.tipo,
    itemNo: l.articuloId, variantCode: l.variantCode,
    locationCode: almacenDeLinea(l, l.almacen || process.env.BC_RECEPCION_LOCATION || ""),
    unidad: l.unidad,
    cantidad: l.cantidad, precio: l.precioUnitario, descuentoPct: l.descuentoPct,
    jobNo: l.proyecto, taskNo: l.taskNo,
    centroCosto: centroCostoDeLinea(l, obraDeSolicitud),
    chargeNo: l.chargeNo, chargeMethod: l.chargeMethod, descripcion: l.descripcion,
    // La máquina del repuesto viaja con la línea, no con el pedido: si esto no se
    // copia acá, el N.º que Proveeduría eligió se queda en el SQL de la app y en BC
    // la maquinaria nunca ve el costo. Solo el N.º — `maquinaNombre` es rótulo de
    // pantalla y no tiene a dónde llegar en BC.
    maquinaNo: l.maquinaNo,
    ivaPct: l.ivaPct,
  }));
}

// Para qué obra es esta línea, en los DOS tipos de pedido:
//  · consumo directo → su propia obra (la que ya viaja como Job No.);
//  · para stock      → la obra de la solicitud que la originó.
// En una compra directa sin obra no hay centro de costo y no se manda ninguno.
// OJO: en el caso de stock esto es una PREFERENCIA, no la última palabra. Si el
// almacén de destino amarra un CC en BC, ese gana (ver dimensionDeLinea): la obra
// de la solicitud dice para quién se pidió el material, pero el que entra al
// inventario es el almacén y BC no acepta otro valor que el suyo.
export function centroCostoDeLinea(l: OrdenLinea, obraDeSolicitud?: Map<string, string>): string {
  const propia = (l.proyecto ?? "").trim();
  if (propia) return propia;
  const dePedido = l.pedidoLineaId ? (obraDeSolicitud?.get(String(l.pedidoLineaId)) ?? "") : "";
  return dePedido.trim();
}

// Líneas que llevan obra pero NO tarea, descritas para el usuario. Es el chequeo
// que faltaba y por el que se trabaron las primeras órdenes creadas desde acá:
// el codeunit NO se niega —crea la línea con Job No. y sin Job Task No., y solo
// devuelve un aviso—, así que el pedido queda en BC y el error aparece mucho
// después, cuando el aprobador le da lanzar ("Job Task No. must have a value") y
// no tiene cómo arreglarlo. Se corta antes de tocar BC.
export function obrasSinTarea(lineas: LineaReplaceBc[]): string[] {
  return (lineas ?? [])
    // SOLO el artículo lleva obra a BC como Job No. Recurso, activo fijo y cargo no
    // la aceptan (`VerifyLineTypeForJob`), así que `payloadReplaceLines` no se las
    // manda y exigirles tarea trababa la orden por un dato que nunca iba a viajar —
    // en el recurso, además, la obligaba a llevar justo el dato que hace fallar la
    // reescritura. En esas líneas la obra viaja como centro de costo, y el CC no
    // necesita tarea.
    .filter((l) => l.tipo === "articulo" && (l.jobNo ?? "").trim() && !(l.taskNo ?? "").trim())
    .map((l) => `${l.descripcion || l.itemNo || "línea"} (obra ${(l.jobNo ?? "").trim()})`);
}

// Líneas de artículo SIN unidad de compra. Mismo criterio que obrasSinTarea: se
// corta antes de tocar BC porque el pedido se crearía igual y reventaría al
// lanzarlo, ya en manos del aprobador ("Unit of Measure Code must have a value").
//
// Acá NO se adivina la unidad. La cantidad y el precio de la línea están expresados
// EN la unidad de compra, así que dejar que BC ponga la unidad BASE del ítem no
// arregla nada: convierte el número en otro. Un estañón son 255.000 gramos, o sea
// un error de 255.000× facturado. Sin unidad, la línea no viaja.
export function lineasSinUnidad(lineas: LineaReplaceBc[]): string[] {
  return (lineas ?? [])
    // Solo el ARTÍCULO. El riesgo que justifica este freno es la conversión de
    // unidades del catálogo de artículos (1 EST = 255.000 GR); un recurso se cobra
    // por hora o por día sin factores de por medio, y un activo fijo no tiene
    // unidad en BC. Exigírsela dejaba esas órdenes sin poder enviarse.
    .filter((l) => l.tipo === "articulo" && (l.itemNo ?? "").trim() && !(l.unidad ?? "").trim())
    .map((l) => `${l.descripcion || l.itemNo || "línea"}`);
}

// Líneas de artículo SIN almacén (locationCode). Es el único de los tres que BC NO
// castiga: el pedido se crea, se lanza y se registra igual, y el material no entra a
// ningún lado. Nadie se entera hasta que alguien busca el stock y no está — o hasta
// que Proveeduría tiene que arreglarlo en BC, y lo arregla BORRANDO el pedido y
// creando otro. Ahí la orden de la app queda apuntando a un número que ya no existe
// y no hay cómo re-apuntarla (CP-004719 → CP-005200, ago 2026).
//
// Se corre sobre el resultado de `lineasOrdenParaBc`, o sea con el default de
// BC_RECEPCION_LOCATION YA aplicado: si igual llega vacío es que no hay a dónde caer,
// ni en la línea ni en la configuración. Ahí no se manda nada a BC. (Cubierto por tests.)
export function lineasSinAlmacen(lineas: LineaReplaceBc[]): string[] {
  return (lineas ?? [])
    // Solo el ARTÍCULO tiene almacén en BC: un recurso y un activo fijo no entran a
    // ninguna bodega, y de hecho su línea viaja SIN locationCode.
    .filter((l) => l.tipo === "articulo" && (l.itemNo ?? "").trim() && !(l.locationCode ?? "").trim())
    .map((l) => `${l.descripcion || l.itemNo || "línea"}`);
}

// Ítems que EXIGEN variante y cuya línea viene sin ella. BC solo lo dice al LANZAR
// ("Variant Code must have a value"), igual que la unidad y la tarea, así que el
// error le cae al aprobador y no a quien puede arreglarlo.
//
// Devuelve las líneas con la variante RESUELTA y las que no se pudieron resolver:
//   · el ítem no tiene variantes, o el catálogo de BC no contesta → la línea pasa
//     tal cual (un endpoint caído no puede volverse un pedido que no se deja enviar);
//   · tiene UNA sola → se pone, porque no hay nada que elegir: BC exige variante y
//     esa es la única válida. No es adivinar, es la única opción posible;
//   · tiene VARIAS → `ambiguas`, con los códigos, porque elegir el color o la medida
//     del material no es una decisión que pueda tomar el servidor.
//
// Lo pide la app y no el codeunit porque las pantallas de nueva/editar orden todavía
// no tienen selector de variante: las líneas que vienen de una solicitud llegan con
// la que puso Ingeniería, o sin ninguna.
// La DECISIÓN, separada de la consulta a BC para poder probarla: `catalogo` es
// itemNo → códigos de variante que existen en BC. Un ítem AUSENTE del mapa es "no
// sabemos" (no tiene variantes, o el catálogo no contestó) y su línea pasa igual.
export function decidirVariantes(
  lineas: LineaReplaceBc[],
  catalogo: Map<string, string[]>,
): { lineas: LineaReplaceBc[]; ambiguas: string[] } {
  const ambiguas: string[] = [];
  const out = (lineas ?? []).map((l) => {
    // Las variantes son del catálogo de ARTÍCULOS: un recurso o un activo fijo no
    // tienen, y preguntar por ellos devuelve vacío (o ruido).
    if (l.tipo !== "articulo") return l;
    const itemNo = (l.itemNo ?? "").trim();
    if (!itemNo || (l.variantCode ?? "").trim()) return l;
    const cods = (catalogo.get(itemNo) ?? []).filter(Boolean);
    if (cods.length === 1) return { ...l, variantCode: cods[0] };
    if (cods.length > 1) {
      ambiguas.push(`${l.descripcion || itemNo} (elegí una: ${cods.slice(0, 6).join(", ")}${cods.length > 6 ? "…" : ""})`);
    }
    return l;
  });
  return { lineas: out, ambiguas };
}

export async function resolverVariantesRequeridas(
  lineas: LineaReplaceBc[],
): Promise<{ lineas: LineaReplaceBc[]; ambiguas: string[] }> {
  const items = [...new Set((lineas ?? [])
    .filter((l) => l.tipo === "articulo" && (l.itemNo ?? "").trim() && !(l.variantCode ?? "").trim())
    .map((l) => l.itemNo!.trim()))];
  if (!items.length) return { lineas: lineas ?? [], ambiguas: [] };

  // Un solo chequeo por ítem, aunque el pedido repita el mismo material. Si el
  // catálogo no contesta, el ítem NO entra al mapa y su línea pasa.
  const catalogo = new Map<string, string[]>();
  await Promise.all(items.map(async (itemNo) => {
    try {
      const r = await bcVariantsEx(itemNo);
      if (r.disponible) catalogo.set(itemNo, r.variantes.map((v) => v.code).filter(Boolean));
    } catch { /* sin catálogo: la línea pasa */ }
  }));
  return decidirVariantes(lineas, catalogo);
}

// Obra que se le estampa al ENCABEZADO como dimensión Centro de Costo. El workflow
// de aprobación de BC (MS-POAPW-01) dispara por esa dimensión del encabezado con
// valor *VN*/*VB* — NO por el almacén de las líneas—, así que sin esto el pedido
// nunca entra a aprobación: `SendForApproval` contesta 200, el pedido se queda
// Abierto (no le aplica workflow) y `ReleaseOrder` lo lanza sin pasar por Luis.
//
// BC guarda UN valor por dimensión en el encabezado. Si el pedido mezcla obras se
// usa la PRIMERA (las líneas llevan la suya en jobNo, que es lo que costea de
// verdad); alcanza para que el pedido entre a aprobación, que es de lo que se trata.
// El centro de costo que va al ENCABEZADO. Con el CC ya puesto en cada línea, el del
// encabezado es solo el disparador del workflow de aprobación de BC (que filtra por
// *VN*/*VB*), así que alcanza con el de la primera línea que tenga.
//
// Devuelve además si la orden mezcla obras: el encabezado no puede representarlas a
// todas —tiene un solo CC— y eso hay que decirlo en vez de que parezca que toda la
// compra es de una sola.
export function centroCostoDeOrden(lineas: LineaReplaceBc[]): { cc: string; mezcla: string[] } {
  const ccs = [...new Set((lineas ?? [])
    .filter((l) => l.tipo !== "cargo")
    .map((l) => (l.centroCosto ?? "").trim())
    .filter(Boolean))];
  return { cc: ccs[0] ?? "", mezcla: ccs.length > 1 ? ccs : [] };
}

// Crea el Pedido de compra en BC en estado ABIERTO (sin lanzar), con todas sus
// líneas. Se llama al ENVIAR A APROBACIÓN: así el pedido ya existe allá y el
// aprobador (app de Producción) solo tiene que LANZARLO.
//
// El encabezado va por la API estándar y las líneas por el codeunit
// AdelantePO_ReplaceOrderLines —el mismo camino que el edit— a propósito: la API
// estándar de purchaseOrderLines no sabe de obra/tarea (jobNo/taskNo), ni de
// unidad de compra, ni de descuento de línea, y se traga las líneas de Cargo sin
// avisar. Sobre un pedido recién creado (Abierto y sin recepciones) el codeunit
// nunca se niega, así que reescribir "todas" las líneas es insertarlas.
//
// Si las líneas no entran, el encabezado se BORRA: un pedido vacío en BC no se
// puede lanzar y nadie sabría de dónde salió.
export async function bcCrearPedidoAbierto(input: { vendorNo: string; currencyCode?: string; lineas: LineaReplaceBc[] }): Promise<{ number: string; id: string; omitidas: string[]; avisoCC?: string }> {
  if (!input?.vendorNo) throw new Error("la orden no tiene el código de proveedor de BC (PROV-…)");
  const { lines, omitidas } = payloadReplaceLines(input.lineas ?? []);
  if (!lines.length) throw new Error(`ninguna línea de la orden es válida para BC${omitidas.length ? ` — ${omitidas.join("; ")}` : ""}`);
  const cid = await getStdCompanyId();
  const headerBody: Record<string, unknown> = { vendorNumber: input.vendorNo };
  const cur = (input.currencyCode ?? "").toUpperCase();
  if (cur && cur !== "CRC") headerBody.currencyCode = cur;
  const resH = await bcFetch(`${stdRoot()}/companies(${cid})/purchaseOrders`, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(headerBody),
  });
  if (!resH.ok) throw new Error(`BC ${resH.status} al crear el pedido: ${(await resH.text()).slice(0, 300)}`);
  const po: any = await resH.json().catch(() => ({}));
  const number = String(po?.number ?? "");
  try {
    if (!number) throw new Error("BC creó el pedido pero no devolvió su N.º");
    await bcReplaceOrderLines(number, input.lineas);
  } catch (e) {
    try { await bcFetch(`${stdRoot()}/companies(${cid})/purchaseOrders(${po?.id})`, { method: "DELETE", cache: "no-store" }); }
    catch { /* best effort: si tampoco se puede borrar, queda el encabezado vacío */ }
    throw e;
  }
  // Dimensión Centro de Costo = obra, en el encabezado: es la que mete el pedido al
  // workflow de aprobación de BC. Se pone DESPUÉS de las líneas (el pedido sigue
  // Abierto) y NO es fatal: si falla, el pedido existe y sirve, pero se va a lanzar
  // sin pasar por el aprobador — eso hay que decirlo, no tragárselo.
  let avisoCC: string | undefined;
  const { cc: obra, mezcla } = centroCostoDeOrden(input.lineas ?? []);
  if (obra) {
    const err = await ponerCentroCosto(cid, String(po?.id ?? ""), obra);
    if (err) avisoCC = `El pedido ${number} se creó, pero NO se le pudo poner el Centro de Costo ${obra} (${err}): en BC no va a entrar al circuito de aprobación de Luis y quedaría listo para lanzar directo. Revisalo en BC.`;
    else if (mezcla.length) {
      // Cada línea lleva SU centro de costo; el del encabezado es uno solo y por eso
      // no representa a todas. Decirlo, que si no parece que toda la compra es de una.
      avisoCC = `El pedido ${number} mezcla ${mezcla.length} centros de costo (${mezcla.join(", ")}). Cada línea lleva el suyo; el encabezado quedó con ${obra}, que es el que dispara la aprobación en BC.`;
    }
  } else {
    // Sin centro de costo el pedido no entra al workflow que filtra por obra (sí al
    // que filtra por almacén, si el almacén es de los que lo exigen). Se avisa igual:
    // que se lance sin pasar por nadie no puede ser una sorpresa.
    avisoCC = `El pedido ${number} se creó SIN centro de costo (ninguna línea trae obra). En BC solo va a requerir aprobación si su almacén la exige.`;
  }
  return { number, id: String(po?.id ?? ""), omitidas, avisoCC };
}

// ¿Se crea el pedido en BC al enviar a aprobación? Sí, salvo que se apague con
// BC_CREAR_AL_ENVIAR=0. El interruptor existe por la otra app: si la de
// Producción también crea el pedido al aprobar, en BC quedan DOS por orden, y
// eso hay que poder apagarlo desde Azure sin esperar un despliegue.
export function crearEnBcAlEnviar(): boolean {
  const v = (process.env.BC_CREAR_AL_ENVIAR ?? "").trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "no");
}

// BC se niega a TOCAR EL ENCABEZADO de un pedido lanzado, y los tres registros
// (recibir, recibir+facturar, facturar lo recibido) empiezan justo por ahí: N.º de
// factura del proveedor, fecha de registro y fecha del documento.
//
// Con el pedido en MONEDA EXTRANJERA eso revienta: al validar la fecha de registro,
// BC busca el tipo de cambio DE ESE DÍA y, si cambió respecto al del pedido,
// reescribe los importes de todas las líneas — y reescribir líneas sí exige el
// documento abierto:
//   "Status must be equal to 'Open' in Purchase Header … Current value is 'Released'"
// Un pedido en colones nunca lo pega (no hay tipo de cambio que recalcular), por eso
// apareció recién con la primera factura en dólares.
//
// El registro SÍ se puede hacer: lo que falta es reabrir el pedido. Se hace acá, se
// reintenta UNA vez, y `Purch.-Post` lo vuelve a lanzar al registrar. Si el reintento
// también falla, el mensaje avisa que el pedido quedó abierto en BC.
//
// "debe estar Abierto" es el freno del propio codeunit en AdelantePO_ReplaceOrderLines
// ("El pedido X debe estar Abierto para reescribir líneas. Estado actual: Released").
// Sin él, el reenvío de una orden con el pedido Lanzado y el encabezado igual (nada
// que sincronizar, así que nadie lo reabría antes) no reabría nunca: las líneas
// quedaban VIEJAS en BC y la orden se iba a aprobación igual (CP-006578, 26 nov 2026).
const BC_PIDE_ABIERTO = /Status must be equal to 'Open'|El estado debe ser igual a 'Abierto'|no está Abierto en Business Central|debe estar Abierto/i;

/** ¿El error de BC es "este pedido tiene que estar Abierto"? (cubierto por tests) */
export function bcPideAbierto(textoDelError: string): boolean {
  return BC_PIDE_ABIERTO.test(textoDelError ?? "");
}

// ---- Por qué dijo NO Business Central ------------------------------------
//
// Cuando BC rechaza un registro hay dos mundos, y la app los trataba igual
// ("la orden queda por recibir para reintentar"):
//
//  · REINTENTABLE — periodo cerrado, permisos, BC caído, un dato de la línea.
//    Reintentar sirve.
//  · YA ESTÁ HECHO ALLÁ — reintentar no va a servir NUNCA. Son dos:
//      1. "Purchase Invoice 586265 already exists for this vendor": el chequeo
//         estándar de N.º de factura de proveedor repetido. BC ya la registró.
//      2. "Pedido de compra CP-005148 no encontrado en BC": el PurchHeader.Get
//         de nuestros codeunits. Cuando un pedido se recibe y factura COMPLETO,
//         `Purch.-Post` BORRA el pedido de compra (queda la recepción y la
//         factura registradas), así que el pedido ausente suele significar
//         justamente que ya se registró todo.
//
//    En los dos casos el material YA entró en BC y la app se quedaba con la
//    orden "por recibir" para siempre, mandando a Bodega a reintentar contra una
//    pared. Caso real: CP-005148 y la factura 586265, 28 ago 2026.
const BC_FACTURA_DUPLICADA = /already exists for this vendor|ya existe para este proveedor/i;
const BC_SIN_PEDIDO = /no encontrado en BC|not found in BC|pedido de compra .{0,40}no (?:encontrado|existe)/i;

export type FalloRegistroBc = "factura-duplicada" | "pedido-no-existe" | "reintentable";

/** Qué clase de "no" dijo BC, leyendo su respuesta. (cubierto por tests) */
export function clasificarFalloBc(textoDelError: string): FalloRegistroBc {
  const t = textoDelError ?? "";
  if (BC_FACTURA_DUPLICADA.test(t)) return "factura-duplicada";
  if (BC_SIN_PEDIDO.test(t)) return "pedido-no-existe";
  return "reintentable";
}

// ---- El "no" por DIMENSIONES (el CC amarrado al almacén) -------------------
//
// CP-005293, 3 sep 2026. BC rechazó el registro con:
//
//   "The dimensions used in Order CP-005293, line no. 10000 are invalid.
//    The Dimension Value Code must be F-MUEBLES for Dimension Code CC for
//    Location F-MUEBLES. Currently it's VN-L.34."
//
// Traducido: la UBICACIÓN F-MUEBLES tiene en BC una dimensión predeterminada
// CC = F-MUEBLES con registro de valores "Igual código", o sea que toda línea que
// entre a ese almacén está obligada a llevar ESE valor de CC y ningún otro. La app
// le manda el CC de la OBRA (ver dimensionDeLinea), y los dos no pueden convivir.
//
// Lo caro no es el rechazo: es CUÁNDO llega. BC no valida esa combinación al crear
// la línea ni al lanzar el pedido, solo AL REGISTRAR — el pedido se creó bien,
// Aprobación lo lanzó bien, y el "no" le aparece a Bodega con el camión en la puerta.
//
// Y contra este "no" REINTENTAR NO SIRVE NUNCA: no es un parpadeo de BC ni un dato
// de la factura, es configuración de dimensiones. Cada reintento da exactamente el
// mismo error. Por eso se detecta y se explica en vez de caer en "la orden queda por
// recibir para reintentar", que era lo único que la pantalla sabía decir.
const BC_DIMENSIONES_INVALIDAS =
  /dimensions used in .{0,120}?\bare invalid|dimensiones (?:utilizadas|usadas) en .{0,120}?no son v[áa]lidas/i;

// Lo que BC alcanzó a decir del choque. Los campos van vacíos cuando el texto no se
// pudo desarmar (BC contesta en el idioma de la sesión del web service, así que el
// mensaje llega en inglés o en español según quién pregunte): el aviso tiene que
// servir igual, aunque sea sin los detalles.
export type ConflictoDimensiones = {
  lineNo: string;     // "10000"    — la línea DEL PEDIDO EN BC, no la de la app
  dimension: string;  // "CC"       — qué dimensión choca
  debeSer: string;    // "F-MUEBLES"— el valor que BC exige
  actual: string;     // "VN-L.34"  — el que lleva la línea (el de la obra)
  porQue: string;     // "Location F-MUEBLES" — quién impone la obligación
};

// El "for <algo>" y el "Currently it's <valor>" se cortan con `. ` y no con el
// primer punto: hay códigos CON punto adentro (la obra VN-L.34, la bodega VN-M.28),
// y cortar en el punto los partía a la mitad.
const DIM_LINEA = /(?:line no\.?\s*|n\.?[ºo°]?\s*de l[íi]nea\s*|l[íi]nea n\.?[ºo°]?\s*)(\d+)/i;
const DIM_DEBE = /must be\s+(\S+?)\s+for\s+Dimension\s+Code\s+(\S+?)\s+for\s+(.+?)\.\s*(?:Currently|CorrelationId|$)/i;
const DIM_DEBE_ES = /debe ser\s+(\S+?)\s+para (?:el )?c[óo]digo de dimensi[óo]n\s+(\S+?)\s+para\s+(.+?)\.\s*(?:Actualmente|CorrelationId|$)/i;
const DIM_ACTUAL = /(?:Currently it'?s|Actualmente es)\s+([^\s.]+(?:\.[^\s.]+)*)/i;

/**
 * ¿El "no" de BC es un choque de dimensiones? Devuelve lo que se le pudo sacar al
 * mensaje, o null si es otra cosa. (cubierto por tests)
 */
export function conflictoDeDimensiones(textoDelError: string): ConflictoDimensiones | null {
  const t = textoDelError ?? "";
  if (!BC_DIMENSIONES_INVALIDAS.test(t)) return null;
  const debe = DIM_DEBE.exec(t) ?? DIM_DEBE_ES.exec(t);
  return {
    lineNo: DIM_LINEA.exec(t)?.[1] ?? "",
    dimension: debe?.[2] ?? "",
    debeSer: debe?.[1] ?? "",
    actual: DIM_ACTUAL.exec(t)?.[1] ?? "",
    porQue: (debe?.[3] ?? "").trim(),
  };
}

// BC nombra al culpable con su propia palabra y en su propio idioma ("Location
// F-MUEBLES"). Acá se dice en castellano: el aviso lo lee Bodega, no un consultor.
const QUIEN_OBLIGA: [RegExp, string][] = [
  [/^(?:Location|Ubicaci[óo]n)\s+/i, "el almacén "],
  [/^(?:Item|Art[íi]culo)\s+/i, "el artículo "],
  [/^(?:Vendor|Proveedor)\s+/i, "el proveedor "],
  [/^(?:Job|Proyecto|Obra)\s+/i, "la obra "],
];

/**
 * El choque contado para quien está en la pantalla: qué no le gustó a BC y qué hay
 * que hacer (que NO es reintentar). Sin el verbo del principio — ese lo pone cada
 * ruta, porque no es lo mismo "NO se recibió" que "NO se facturó". (cubierto por tests)
 */
export function explicarConflictoDimensiones(c: ConflictoDimensiones, orderNo = ""): string {
  const donde = [
    c.lineNo ? `la línea ${c.lineNo}` : "una línea",
    orderNo ? `del pedido ${orderNo}` : "",
  ].filter(Boolean).join(" ");
  let quien = c.porQue;
  for (const [en, es] of QUIEN_OBLIGA) if (en.test(quien)) { quien = quien.replace(en, es); break; }
  const choque = c.dimension && c.debeSer
    ? `${quien || "su almacén"} obliga a que la dimensión ${c.dimension} sea ${c.debeSer}`
      + (c.actual ? `, y la línea lleva ${c.actual}` : "")
    : "las dimensiones de la línea no son las que exige su almacén";
  return `Business Central no acepta las dimensiones de ${donde}: ${choque}.\n\n`
    + `Esto NO se arregla reintentando: es configuración de dimensiones en Business Central, `
    + `y cada intento va a dar el mismo error. Se corrige allá — o quitándole el "Igual código" `
    + `a la dimensión predeterminada que lo obliga, o dejando en la línea el valor que BC exige. `
    + `Avisale a Proveeduría. Nada se guardó.`;
}

// ── FALTA CONFIGURACIÓN CONTABLE EN BC ───────────────────────────────────────
//
// Familia entera de "no" que salen del mismo Text001 de la Base Application
// —"%1 is missing in %2 %3."— cuando una COMBINACIÓN no está dada de alta en una
// tabla de configuración de registro: Inventory Posting Setup (almacén × grupo de
// inventario), General Posting Setup, VAT Posting Setup.
//
// CP-005759 (28 sep 2026) fue el primero: una FAJA INDUSTRIAL (grupo REPUESTOS)
// hacia F-MAD-NUE, y en BC esa pareja nunca se configuró — al almacén nuevo de la
// mueblería habían entrado 825 líneas de MATERIALES y ni un repuesto. Bodega vio el
// JSON de BC en crudo, en inglés, y abajo "La orden queda por recibir para
// reintentar", que es un consejo FALSO: reintentar da exactamente lo mismo.
//
// Es el mismo patrón que conflictoDeDimensiones, con dos diferencias que importan:
// no es por línea (es la combinación entera), y lo arregla CONTABILIDAD, no
// Proveeduría: quien agrega la cuenta en la configuración de BC.
export type FaltaConfigContable = {
  cuenta: string;   // "Inventory Account"      — qué cuenta falta (puede venir vacío)
  tabla: string;    // "Inventory Posting Setup"— dónde falta (puede venir vacío)
  claves: { etiqueta: string; valor: string }[];  // el almacén F-MAD-NUE, el grupo REPUESTOS
};

const BC_FALTA_CONFIG =
  /\bis missing in\b[^"{}]{0,70}?\bSetup\b|\bFalta\b[^"{}]{0,80}?\ben\s+(?:Config|Configuraci[óo]n)/i;

// `.{3,40}?Posting Setup` perezoso corta en el PRIMER "Posting Setup", que es el
// nombre de la tabla: lo que sigue ya son las claves.
const CFG_CUENTA_TABLA = /([^"{}:,]{3,60}?)\s+is missing in\s+(.{3,40}?Posting Setup)/i;

// Las etiquetas se reconocen por SUBSTRING y no por igualdad: el texto de BC llega
// embebido en el JSON del error, así que lo que precede a los dos puntos arrastra
// basura ("...is missing in Inventory Posting Setup Location Code"). El valor sí
// sale limpio porque los códigos de BC no llevan espacios ni comas.
const CFG_ETIQUETAS: [RegExp, string][] = [
  [/location|almac[ée]n/i, "el almacén"],
  [/invt\.?\s*posting group|grupo.*inventario/i, "el grupo de registro de inventario"],
  [/gen\.?\s*bus\.?\s*posting group|grupo.*negocio/i, "el grupo registro negocio"],
  [/gen\.?\s*prod\.?\s*posting group|grupo.*producto/i, "el grupo registro producto"],
  [/vat bus|iva.*negocio/i, "el grupo de IVA del negocio"],
  [/vat prod|iva.*producto/i, "el grupo de IVA del producto"],
];

// Pares "Etiqueta: VALOR" del final del mensaje. Se parte por coma primero porque
// los valores son códigos (sin comas ni espacios) y las etiquetas sí traen puntos
// adentro ("Invt. Posting Group Code"), o sea que cortar por punto los partiría.
const CFG_PAR = /([A-Za-zÁÉÍÓÚÑáéíóúñ][^:"{}]{1,60}):\s*([A-Z0-9][A-Z0-9\-_.]*)/;

/**
 * ¿El "no" de BC es una configuración contable que falta? Devuelve lo que se le pudo
 * sacar al mensaje, o null si es otra cosa. Los campos van vacíos cuando el texto no
 * se pudo desarmar: el aviso tiene que servir igual. (cubierto por tests)
 */
export function faltaConfigContable(textoDelError: string): FaltaConfigContable | null {
  const t = textoDelError ?? "";
  if (!BC_FALTA_CONFIG.test(t)) return null;
  const limpio = t.split(/\s*CorrelationId/i)[0];
  const ct = CFG_CUENTA_TABLA.exec(limpio);
  const claves: { etiqueta: string; valor: string }[] = [];
  for (const trozo of limpio.split(",")) {
    const m = CFG_PAR.exec(trozo);
    if (!m) continue;
    const crudo = m[1].trim();
    const conocida = CFG_ETIQUETAS.find(([re]) => re.test(crudo));
    claves.push({
      // Sin etiqueta conocida se deja lo último del texto, que es donde vive el
      // nombre del campo; el ruido de adelante es del JSON, no de BC.
      etiqueta: conocida ? conocida[1] : crudo.split(/\s+/).slice(-3).join(" "),
      valor: m[2].replace(/\.$/, ""),
    });
  }
  return { cuenta: ct?.[1]?.trim() ?? "", tabla: ct?.[2]?.trim() ?? "", claves };
}

/**
 * La falta contada para quien está en la pantalla: qué combinación no está dada de
 * alta en BC y a quién avisarle (que NO es reintentar). Sin el verbo del principio
 * — ese lo pone cada ruta. (cubierto por tests)
 */
export function explicarFaltaConfigContable(c: FaltaConfigContable, orderNo = ""): string {
  const donde = orderNo ? ` del pedido ${orderNo}` : "";
  const combo = c.claves.length
    ? c.claves.map((k) => `${k.etiqueta} ${k.valor}`).join(" y ")
    : "la combinación de esta línea";
  return `Business Central no tiene configurada la cuenta contable para ${combo}.\n\n`
    + `Esto NO se arregla reintentando: en Business Central falta dar de alta esa combinación `
    + `en la configuración de registro${c.tabla ? ` (${c.tabla})` : ""}, y mientras no esté, `
    + `cada intento va a dar el mismo error. No es un error tuyo ni de la orden${donde}: `
    + `avisale a Contabilidad para que agregue la cuenta. Nada se guardó.`;
}

// ── UN CAMPO OBLIGATORIO VACÍO EN UNA FICHA DE BC ────────────────────────────
//
// El `TestField` de la Base Application: "%1 must have a value in %2: %3. It cannot
// be zero or empty." Sale cuando una FICHA de BC está a medio llenar y recién se
// nota al usarla.
//
// PROV-000477 (CARMIOL INDUSTRIAL, 30 sep 2026): el proveedor se creó ese mismo día
// en BC sin "Gen. Bus. Posting Group", y BC se negó a crear el pedido. Proveeduría
// vio el JSON crudo de BC, en inglés, y ni qué campo era ni a quién decirle. Nada
// de esto lo arregla la app: la ficha se completa en BC.
export type CampoVacioBc = {
  campo: string;   // "Gen. Bus. Posting Group"
  ficha: string;   // "Vendor"       — qué tabla de BC
  cual: string;    // "PROV-000477"  — cuál registro (sin el "No.=")
};

const BC_CAMPO_VACIO =
  /must have a value in\b|debe tener un valor en\b/i;
// La clave llega como "No.=PROV-000477" (a veces con varias partes separadas por
// coma). Se corta en el punto FINAL de la oración, no en el primero: "No." lo lleva
// adentro, igual que "Invt. Posting Group Code" en faltaConfigContable.
const CAMPO_VACIO =
  /([^"{}:,]{2,60}?)\s+(?:must have a value in|debe tener un valor en)\s+([^:"{}]{2,60}?):\s*([^"{}]{1,120}?)\.\s*(?:It cannot|No puede|CorrelationId|$)/i;

// Las fichas de BC dichas en castellano, y a quién le toca completarlas.
const FICHAS_BC: [RegExp, string, string][] = [
  [/vendor|proveedor/i, "la ficha del proveedor", "quien mantiene proveedores en Business Central"],
  [/customer|cliente/i, "la ficha del cliente", "Contabilidad"],
  [/^item$|art[íi]culo/i, "la ficha del artículo", "quien mantiene el catálogo en Business Central"],
  [/location|almac[ée]n/i, "la ficha del almacén", "Contabilidad"],
  [/resource|recurso/i, "la ficha del recurso", "quien mantiene el catálogo en Business Central"],
  [/fixed asset|activo/i, "la ficha del activo fijo", "Contabilidad"],
];

/**
 * ¿El "no" de BC es una ficha a medio llenar? Devuelve el campo, la ficha y cuál
 * registro, o null si es otra cosa. (cubierto por tests)
 */
export function campoVacioEnBc(textoDelError: string): CampoVacioBc | null {
  const t = textoDelError ?? "";
  if (!BC_CAMPO_VACIO.test(t)) return null;
  const m = CAMPO_VACIO.exec(t.split(/\s*CorrelationId/i)[0]);
  if (!m) return null;
  const ficha = m[2].trim();
  // SOLO las fichas MAESTRAS que se saben nombrar. El mismo TestField sale también
  // sobre el documento ("Posting Date must have a value in Purchase Header"), y ahí
  // ni es una ficha que alguien deba completar ni el consejo de este aviso sirve:
  // eso se deja pasar al diagnóstico de siempre en vez de dar una instrucción falsa.
  if (!FICHAS_BC.some(([re]) => re.test(ficha))) return null;
  return {
    campo: m[1].trim(),
    ficha,
    // "No.=PROV-000477" → "PROV-000477"; si trae varias partes se deja tal cual.
    cual: m[3].trim().replace(/^[^=]{0,30}=\s*/, ""),
  };
}

/**
 * La ficha incompleta contada para quien está en la pantalla: qué falta, dónde y a
 * quién avisarle. Sin el verbo del principio — ese lo pone cada ruta.
 * (cubierto por tests)
 */
export function explicarCampoVacioEnBc(c: CampoVacioBc): string {
  const conocida = FICHAS_BC.find(([re]) => re.test(c.ficha));
  const donde = conocida ? conocida[1] : c.ficha ? `la ficha de ${c.ficha}` : "una ficha de Business Central";
  const aQuien = conocida ? conocida[2] : "quien mantiene esa ficha en Business Central";
  const que = c.campo ? `el campo «${c.campo}»` : "un campo obligatorio";
  return `${donde.charAt(0).toUpperCase()}${donde.slice(1)}${c.cual ? ` ${c.cual}` : ""} está incompleta en `
    + `Business Central: le falta ${que}, y sin eso BC no deja crear el pedido.\n\n`
    + `Esto NO se arregla reintentando ni cambiando la orden: es la ficha en Business Central, `
    + `y mientras esté así cada intento va a dar el mismo error. Avisale a ${aQuien} `
    + `para que la complete, y volvé a enviar la orden cuando esté lista. Nada se guardó.`;
}

// ── EL PERIODO CONTABLE CERRADO ──────────────────────────────────────────────
//
// "Posting Date is not within your range of allowed posting dates."
//
// La fecha de registro cae fuera del rango que BC permite. El rango sale de DOS
// lados y gana el más estrecho: la FICHA DE USUARIO (User Setup) del usuario con el
// que la app postea, y Configuración contabilidad ("Registro permitido desde/hasta").
// El "your" del mensaje es literal: habla del rango de ESE usuario, no del de la
// empresa — por eso el aviso nombra los dos lugares.
//
// 2 oct 2026, primer intento del mes nuevo con octubre todavía sin abrir: Bodega vio
// el JSON crudo de BC, en inglés y con CorrelationId, debajo de un "la orden queda
// por recibir para reintentar" que acá miente. Reintentar con la MISMA fecha da
// siempre lo mismo; con una fecha de adentro del rango, entra. De ahí que el aviso
// diga las dos salidas en vez de mandar a reintentar a ciegas.
const BC_FECHA_FUERA_DE_RANGO =
  /posting date is not within your range of allowed posting dates|fecha de registro no est[áa] dentro d(?:el|e)\s*(?:su\s*)?(?:rango|intervalo)/i;

export function fechaFueraDeRangoBc(textoDelError: string): boolean {
  return BC_FECHA_FUERA_DE_RANGO.test(textoDelError ?? "");
}

// dd/mm/aaaa a partir del ISO que viajó. Vacío si no vino o no se entiende: el aviso
// tiene que servir igual, como el resto de los "no" de BC.
function fechaCrDeIso(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec((iso ?? "").trim());
  return m ? `${m[3]}/${m[2]}/${m[1]}` : "";
}

export function explicarFechaFueraDeRangoBc(postingDate = ""): string {
  const f = fechaCrDeIso(postingDate);
  const cual = f ? `la fecha de registro ${f}` : "la fecha de registro que se mandó";
  return `Business Central no acepta ${cual}: está fuera del rango de fechas permitidas para registrar.\n\n`
    + `No es un error de la orden ni de la factura: en Business Central ese periodo está cerrado. `
    + `Hay dos salidas — registrarla con una fecha que sí esté abierta (la del periodo que Contabilidad `
    + `todavía tiene abierto), o pedirle a Contabilidad que abra el rango: "Registro permitido desde/hasta" `
    + `en Configuración contabilidad, y el de la ficha de usuario con la que registra la app, que manda `
    + `sobre el de la empresa. Reintentar con la MISMA fecha va a dar siempre lo mismo. Nada se guardó.`;
}

// ── BUSINESS CENTRAL EN MANTENIMIENTO ────────────────────────────────────────
//
// 26 nov 2026, 12:03: Bodega intentó registrar una factura tres veces en el mismo
// minuto y las tres recibió el JSON crudo de BC —`503 {"code":"Upgrade","message":
// "Tenant under maintenance…"}`— debajo de un "queda por recibir para reintentar".
// Microsoft estaba actualizando el tenant: reintentar SÍ sirve, pero dentro de un
// rato, no en el segundo siguiente. Eso es lo que el aviso tiene que decir.
//
// Solo el 503 (y el texto de mantenimiento): ahí BC no llegó a procesar nada. Un
// 502/504 o un tope de espera NO entran acá a propósito: es la pasarela la que dejó
// de esperar, y BC pudo haber registrado igual — esos siguen al diagnóstico, que
// pregunta si la factura quedó allá antes de dejar reintentar.
const BC_EN_MANTENIMIENTO = /tenant under maintenance|maintenance type|"code"\s*:\s*"Upgrade"|\bBC (?:[a-z-]+ )?503\b/i;

export function bcEnMantenimiento(textoDelError: string): boolean {
  return BC_EN_MANTENIMIENTO.test(textoDelError ?? "");
}

const NADA_SE: Record<"registrar" | "recibir" | "facturar", string> = {
  registrar: "No se registró nada",
  recibir: "No se recibió nada",
  facturar: "No se facturó nada",
};

/** Sin punto final: el toast le agrega "La orden queda por recibir para reintentar". */
export function explicarBcEnMantenimiento(accion: "registrar" | "recibir" | "facturar"): string {
  return `Business Central no está disponible en este momento: Microsoft lo tiene en mantenimiento. `
    + `${NADA_SE[accion]}, ni allá ni acá. Esperá unos minutos y volvé a intentar; `
    + `si después de una hora sigue igual, avisale a TI`;
}

export type BcPedidoEstado = "existe" | "no-existe" | "sin-respuesta";

// ¿Existe el pedido de compra en BC? Distingue "no está" de "BC no contesta",
// que es la diferencia entre "esto ya se registró / el N.º apunta a nada" y
// "volvé a intentar en un rato" (mismo criterio que /api/bc/orden-totales).
export async function bcEstadoDelPedido(orderNo: string): Promise<BcPedidoEstado> {
  if (!(orderNo ?? "").trim()) return "no-existe";
  try {
    const cid = await getStdCompanyId();
    const filtro = `$filter=${encodeURIComponent(`number eq '${odataStr(orderNo.trim())}'`)}&$select=number&$top=1`;
    const res = await bcFetch(`${stdRoot()}/companies(${cid})/purchaseOrders?${filtro}`, { cache: "no-store" });
    if (!res.ok) return "sin-respuesta";
    const d: any = await res.json().catch(() => ({}));
    // La consulta contestó 200: si el pedido no vino, no está. No hace falta
    // sondear /companies como en orden-totales (ahí el 200 no era observable).
    return (d?.value ?? []).length ? "existe" : "no-existe";
  } catch {
    return "sin-respuesta";
  }
}

// ── ARTÍCULOS BLOQUEADOS EN BC ───────────────────────────────────────────────
// Un artículo con "Bloqueado" marcado NO se puede comprar: BC rechaza la línea al
// insertarla en el pedido. Y ahí está la causa REAL, verificada, de la línea que se
// perdió en CP-005172: `M06-0116 TORNILLO P/GYP 1-1/4 P FINA` estaba bloqueado en BC
// desde el 14/08/2026 — once días antes de la orden. BC rechazó esa línea, quien la
// creó siguió con las demás, y el pedido se lanzó con 6 de 7 líneas.
//
// El catálogo de la app ya esconde los bloqueados (bcItemsPagina/bcItems los filtran),
// pero eso no alcanza: la línea puede venir de una SOLICITUD de Ingeniería hecha antes
// del bloqueo, o el artículo puede bloquearse después de armada la orden. El único
// momento que sirve para preguntarlo es justo antes de mandar el pedido a BC — y eso
// es al enviar a aprobación, pero también al GUARDAR una orden que ya vive allá.
//
// Devuelve los artículos bloqueados que trae la orden (vacío = todo en orden). Si BC
// no contesta devuelve vacío: no se traba una orden por una consulta que falló.
// Solo mira tipo y N.º, así que sirve también con las líneas tal como las manda la
// pantalla de editar, antes de que lleguen al SQL.
export async function itemsBloqueadosDeLineas(lineas: Pick<LineaReplaceBc, "tipo" | "itemNo">[]): Promise<string[]> {
  const codigos = [...new Set((lineas ?? [])
    // Solo artículos: el N.º de un recurso o de un activo fijo no está en el
    // catálogo de artículos y preguntarlo ahí no dice nada de si está bloqueado.
    .filter((l) => l.tipo === "articulo")
    .map((l) => codigoDeItem(String(l.itemNo ?? "")).trim().toUpperCase())
    .filter(Boolean))];
  if (!codigos.length) return [];
  const bloqueados = new Set<string>();
  try {
    const cid = await getCompanyId();
    // De a 20 por consulta: el $filter va en la URL y con una orden de 30 líneas se
    // pasa de largo.
    for (let i = 0; i < codigos.length; i += 20) {
      const trozo = codigos.slice(i, i + 20);
      const filtro = trozo.map((c) => `No eq '${odataStr(c)}'`).join(" or ");
      const url = `${customRoot("inventory")}/companies(${cid})/items?$filter=${encodeURIComponent(filtro)}&$select=No,Description,Blocked`;
      const res = await bcFetch(url, { cache: "no-store" });
      if (!res.ok) return [];
      for (const it of ((await res.json())?.value ?? [])) {
        if (it?.Blocked ?? it?.blocked) {
          const no = String(it.No ?? it.no ?? "").trim();
          const desc = String(it.Description ?? it.description ?? "").replace(/ /g, " ").trim();
          bloqueados.add(desc ? `${no} (${desc})` : no);
        }
      }
    }
  } catch { return []; }
  return [...bloqueados];
}

// ── LA PARED: la orden de la app contra el pedido de BC ──────────────────────
// Se llama en los tres momentos en que la app y BC se pueden separar:
//   1. al CREAR el pedido (enviar a aprobación) — ahí es gratis arreglarlo;
//   2. al GUARDAR una orden que ya vive en BC;
//   3. antes de RECIBIR/FACTURAR — ahí ya es plata.
//
// `estado`:
//   "ok"           → las líneas coinciden. Es lo único que autoriza a seguir.
//   "desalineado"  → coinciden en parte: `cotejo.diferencias` dice exactamente qué.
//   "sin-pedido"   → BC contestó y NO tiene ese pedido. Ojo: en una orden COMPLETADA
//                    esto es NORMAL (al registrarlo todo, BC borra el pedido), y por
//                    eso quien llama tiene que mirar el estado de la orden antes de
//                    gritar (lo hace components/orden-detalle.tsx con `ordenCerrada`).
//   "sin-lectura"  → no se pudo leer BC (caído, sin permiso, API no publicada). NO
//                    es lo mismo que "está mal": no se afirma nada.
export type EstadoChequeoBc = "ok" | "desalineado" | "sin-pedido" | "sin-lectura";
export type ChequeoBc = {
  estado: EstadoChequeoBc;
  fuente?: "custom" | "estandar";
  cotejo?: Cotejo;
  // El cotejo del ENCABEZADO: ¿el pedido de allá sigue siendo del mismo proveedor?
  // `verificado:false` = no se pudo mirar (no es que esté bien).
  proveedor?: FrenoProveedor;
  // El estado REAL del pedido en BC ("desconocido" si la lectura no lo trajo).
  estadoBc?: EstadoBcPedido;
  mensaje: string;
  // Fecha en que se hizo (la pone quien lo guarda; acá no se inventan relojes).
};

// Traduce las líneas de la orden de la app a lo que entiende el cotejo. El itemNo se
// deja crudo a propósito: `claveLinea` es la que pela la variante pegada, y así el
// cotejo trata igual a "M11-0081 -VAR 12" y a "M11-0081".
export function lineasOrdenParaCotejo(lineas: OrdenLinea[]): LineaApp[] {
  return (lineas ?? []).map((l) => ({
    id: String(l.id),
    tipo: l.tipo,
    itemNo: String((l.tipo === "cargo" ? l.chargeNo : l.articuloId) ?? ""),
    variantCode: String(l.variantCode ?? ""),
    descripcion: String(l.descripcion ?? ""),
    cantidad: Number(l.cantidad) || 0,
    precioUnitario: Number(l.precioUnitario) || 0,
    // La unidad NO es opcional acá: sin ella no se detecta el caso más caro de todos
    // (la misma cantidad en otra unidad — 1 EST son 255.000 GR).
    unidad: String(l.unidad ?? ""),
    // El IVA% que la orden decidió. No entra al cotejo de `cotejarLineas` (que mira
    // cantidades y precios); lo usa el freno de precio al registrar.
    ivaPct: Number.isFinite(Number(l.ivaPct)) ? Number(l.ivaPct) : undefined,
  }));
}

// Lo que REALMENTE se le mandó a BC, en forma de cotejo. Se usa en el momento de
// crear/reescribir: ahí la comparación tiene que ser contra el payload que salió
// —no contra el SQL crudo— porque la app resuelve la variante en vuelo
// (resolverVariantesRequeridas) y todavía no la guardó. Comparar contra SQL daría
// "falta en BC" en cada línea con variante resuelta, que es un falso positivo.
export function lineasReplaceParaCotejo(lineas: LineaReplaceBc[]): LineaApp[] {
  return (lineas ?? []).map((l, i) => ({
    id: String(i),
    tipo: l.tipo,
    itemNo: String((l.tipo === "cargo" ? l.chargeNo : l.itemNo) ?? ""),
    variantCode: String(l.variantCode ?? ""),
    descripcion: String(l.descripcion ?? ""),
    cantidad: Number(l.cantidad) || 0,
    precioUnitario: toBcAmount(l.precio),
    unidad: String(l.unidad ?? ""),
  }));
}

export async function chequearOrdenContraBc(orderNo: string, lineas: LineaApp[], proveedorNo = "", estadoOrden = ""): Promise<ChequeoBc> {
  const no = (orderNo ?? "").trim();
  if (!no) return { estado: "sin-lectura", mensaje: "La orden no tiene N.º de Business Central." };
  const bc = await bcLineasPedido(no);
  if (!bc) {
    // Se distingue "no está" de "no se pudo ver": la primera es un hecho sobre BC,
    // la segunda es un hecho sobre la red. Confundirlas fue lo que llenó la pantalla
    // de falsos "BC no tiene el pedido".
    const est = await bcEstadoDelPedido(no);
    if (est === "no-existe") {
      return { estado: "sin-pedido", mensaje: `Business Central no tiene el pedido ${no}.` };
    }
    return { estado: "sin-lectura", mensaje: `No se pudieron leer las líneas de ${no} en Business Central (BC no contestó o la API de líneas no está publicada).` };
  }
  // Un pedido que existe pero devuelve CERO líneas es un pedido vacío en BC: no se
  // puede lanzar y no hay nada que recibir. Cuenta como desalineado del peor tipo.
  const cotejo = cotejarLineas(lineas, bc.lineas, {
    ignorarVariante: bc.fuente === "estandar",
    soloArticulos: true,
  });
  // El ENCABEZADO también se coteja. Una orden puede tener las líneas perfectas y
  // estar apuntando a un pedido que allá es de otro proveedor — y eso es más grave
  // que cualquier diferencia de cantidades, porque la plata termina en otra cuenta
  // por pagar. Por eso manda sobre el resultado de las líneas y abre el mensaje.
  // El proveedor sale del MISMO llamado que trajo las líneas cuando ese canal lo
  // entrega; solo si no vino se le pregunta aparte a la API estándar.
  // El encabezado (proveedor + estado) puede venir con las líneas o no, según por
  // cuál de los tres caminos las haya leído `bcLineasPedido`: la página API
  // `purchaseLines` devuelve líneas y nada más. Cuando no vino, se pregunta aparte
  // — no se da por bueno lo que no se miró.
  const enc = bc.status || bc.vendorNo ? bc : (await bcEncabezadoPedido(no)) ?? {};
  const prov = enc.vendorNo
    ? cotejoProveedor(no, { vendorNo: enc.vendorNo, vendorName: "" }, proveedorNo)
    : await verificarProveedorDelPedido(no, proveedorNo);
  const sinVariante = bc.fuente === "estandar" ? " (Verificado sin variante: la API de líneas de Adelante no contestó.)" : "";
  // Y el ESTADO: la orden puede figurar aprobada acá y el pedido seguir Abierto en
  // BC, porque quien lanza es la app de Aprobación. Con las líneas y el proveedor
  // bien, esto es lo único que separa a Bodega de un error crudo de BC.
  const estadoBc = estadoLanzamientoBc(enc.status);
  const appDiceLanzada = estadoOrden === "lanzado" || estadoOrden === "completado";
  if (appDiceLanzada && (estadoBc === "abierto" || estadoBc === "pendiente-aprobacion")) {
    const comoEsta = estadoBc === "abierto" ? "Abierto" : "Pendiente de aprobación";
    return {
      estado: "desalineado", fuente: bc.fuente, cotejo, proveedor: prov, estadoBc,
      mensaje: `SIN LANZAR EN BC — la orden figura ${estadoOrden} acá, pero el pedido ${no} está ${comoEsta} en Business Central. `
        + `Bodega no va a poder recibir hasta que Aprobación lo lance allá.`
        + (cotejo.ok ? "" : ` Además: ${cotejo.resumen}`) + sinVariante,
    };
  }
  if (!prov.ok) {
    return {
      estado: "desalineado", fuente: bc.fuente, cotejo, proveedor: prov, estadoBc,
      mensaje: `PROVEEDOR DISTINTO — ${prov.mensaje}.`
        + (cotejo.ok ? ` (Las ${cotejo.lineasApp} línea(s) sí coinciden.)` : ` Además: ${cotejo.resumen}`)
        + sinVariante,
    };
  }
  if (cotejo.ok) {
    return {
      estado: "ok", fuente: bc.fuente, cotejo, proveedor: prov, estadoBc,
      mensaje: `${no}: las ${cotejo.lineasApp} línea(s) de la orden están en Business Central`
        + (prov.verificado ? ` y el pedido es del proveedor ${prov.bc?.vendorNo}, como acá.` : ".")
        + sinVariante,
    };
  }
  return {
    estado: "desalineado", fuente: bc.fuente, cotejo, proveedor: prov, estadoBc,
    mensaje: `${no}: ${cotejo.resumen}` + sinVariante,
  };
}

// ── LO QUE BC REGISTRÓ DE VERDAD (factura de compra registrada) ──────────────
// Para cotejar una orden que ya se completó: allá el pedido ya no existe (BC lo
// borra al registrarlo todo), así que la única prueba de qué entró es la factura
// registrada. Es lo que hizo falta para entender CP-005172: su factura CFR-009599
// tenía 6 líneas y la orden 7.
//
// Va por la API estándar (`purchaseInvoices` + $expand de sus líneas), que alcanza
// para lo que importa: artículo, cantidad y precio. No trae el código de variante —
// por eso el cotejo contra facturas se hace ignorando la variante.
export async function bcLineasFacturaRegistrada(numeroFactura: string): Promise<LineaBc[] | null> {
  const no = (numeroFactura ?? "").trim();
  if (!no) return null;
  try {
    const cid = await getStdCompanyId();
    const url = `${stdRoot()}/companies(${cid})/purchaseInvoices`
      + `?$filter=${encodeURIComponent(`number eq '${odataStr(no)}'`)}&$top=1&$select=number`
      + `&$expand=purchaseInvoiceLines($select=sequence,lineType,lineObjectNumber,description,unitOfMeasureCode,quantity,unitCost)`;
    const res = await bcFetch(url, { cache: "no-store" });
    if (!res.ok) return null;
    const inv = ((await res.json())?.value ?? [])[0];
    if (!inv) return null;
    return (inv.purchaseInvoiceLines ?? []).map((l: any) => {
      const cantidad = Number(l.quantity ?? 0) || 0;
      return {
        documentNo: no,
        lineNo: Number(l.sequence ?? 0) || 0,
        tipo: tipoLineaBc(l.lineType),
        itemNo: String(l.lineObjectNumber ?? "").trim(),
        variantCode: "",
        descripcion: String(l.description ?? "").trim(),
        unidad: String(l.unitOfMeasureCode ?? "").trim(),
        almacen: "",
        cantidad,
        recibida: cantidad,
        facturada: cantidad,
        pendiente: 0,
        precioUnitario: Number(l.unitCost ?? 0) || 0,
      };
    });
  } catch { return null; }
}

// Lo que BC REGISTRÓ contra ESTE pedido, buscado por el N.º de pedido de origen
// (`Order No.` de las líneas de factura registrada). Es el camino bueno para mirar
// hacia atrás: no depende de que la app haya guardado el N.º del documento —cosa que
// solo hace desde el 1 de septiembre de 2026—, así que alcanza también a las órdenes
// viejas, que son justamente las que nadie revisó nunca.
//
// Necesita la página API `postedInvoiceLines` (50247, desde la versión 1.2.6.0 de la
// extensión). Mientras no esté publicada devuelve null y el cotejo cae al camino por
// N.º de factura guardado.
export async function bcLineasFacturadasDePedido(orderNo: string): Promise<LineaBc[] | null> {
  const no = (orderNo ?? "").trim();
  if (!no) return null;
  try {
    const rows = await listCustom(
      "purchasing",
      `postedInvoiceLines?$filter=${encodeURIComponent(`orderNo eq '${odataStr(no)}'`)}&$orderby=documentNo,lineNo`,
    );
    return rows.map((r: any) => {
      const cantidad = Number(r.quantity ?? 0) || 0;
      return {
        documentNo: String(r.documentNo ?? ""),
        lineNo: Number(r.lineNo ?? 0) || 0,
        tipo: tipoLineaBc(r.type),
        itemNo: String(r.no ?? "").trim(),
        variantCode: String(r.variantCode ?? "").trim(),
        descripcion: String(r.description ?? "").trim(),
        unidad: String(r.unitOfMeasureCode ?? "").trim(),
        almacen: String(r.locationCode ?? "").trim(),
        cantidad,
        recibida: cantidad,
        facturada: cantidad,
        pendiente: 0,
        precioUnitario: Number(r.directUnitCost ?? 0) || 0,
        // A nombre de quién quedó la factura registrada. La página API ya lo
        // devolvía y la app lo tiraba: por eso CFR-009891 (CP-005289, facturada a
        // EPA en vez de Mercasa) salía en verde con las líneas cuadradas.
        vendorNo: String(r.buyFromVendorNo ?? "").trim(),
      };
    });
  } catch { return null; }
}

// ── ¿EL PEDIDO NO ESTÁ EN BC PORQUE YA SE REGISTRÓ? ─────────────────────────
// La pregunta barata ("¿hay un pedido ABIERTO con este N.º?") tiene dos respuestas
// distintas metidas en la misma palabra:
//
//   a) el pedido se borró o nunca se creó  → el N.º apunta a nada, hay que avisar;
//   b) se recibió y facturó COMPLETO       → `Purch.-Post` lo borra y lo archiva, y
//                                            en su lugar queda la factura registrada.
//
// Son opuestas: (a) es plata que no va a entrar y (b) es plata que YA entró. La app
// las mostraba iguales —el banner rojo de "o se borró allá, o no llegó a crearse"—
// y así CP-005394 (registrada en BC como CFR-010109 el 10/09/2026, ₡973.359,85, con
// las 4 líneas exactas) se veía en pantalla como un desastre. Esta función es la
// segunda pregunta, la que separa una de la otra.
export type FacturaRegistradaBc = {
  numero: string; fecha: string; vendorNo: string;
  subtotal: number; iva: number; total: number; currencyCode: string;
  // El estado del documento en BC (Open | Paid | Canceled | Corrective | Draft).
  // Una factura ANULADA sigue apareciendo acá: si no se mira el estado, se concilia
  // contra algo que allá ya se deshizo (caso CP-005380 / CFR-010133, el subcontrato
  // que se re-facturó como CP-005587).
  status: string;
  // El N.º que trae el papel del proveedor (vendorInvoiceNumber). Es el que Bodega
  // escribe al recibir y el que usa el guard de factura duplicada en createRecepcion.
  facturaProveedor: string;
};

export async function bcFacturasRegistradasDePedido(orderNo: string): Promise<FacturaRegistradaBc[] | null> {
  const no = (orderNo ?? "").trim();
  if (!no) return null;
  try {
    const cid = await getStdCompanyId();
    const filtro = `$filter=${encodeURIComponent(`orderNumber eq '${odataStr(no)}'`)}`
      + `&$select=number,postingDate,vendorNumber,vendorInvoiceNumber,status,currencyCode,totalAmountExcludingTax,totalTaxAmount,totalAmountIncludingTax`;
    const res = await bcFetch(`${stdRoot()}/companies(${cid})/purchaseInvoices?${filtro}`, { cache: "no-store" });
    if (!res.ok) return null;
    const filas: any[] = (await res.json())?.value ?? [];
    return filas.map((f) => ({
      numero: String(f.number ?? ""),
      fecha: String(f.postingDate ?? "").slice(0, 10),
      vendorNo: String(f.vendorNumber ?? "").trim(),
      subtotal: Number(f.totalAmountExcludingTax) || 0,
      iva: Number(f.totalTaxAmount) || 0,
      total: Number(f.totalAmountIncludingTax) || 0,
      currencyCode: String(f.currencyCode ?? "").trim(),
      status: String(f.status ?? "").trim(),
      facturaProveedor: String(f.vendorInvoiceNumber ?? "").trim(),
    }));
  } catch { return null; }
}

// ── TODAS LAS FACTURAS DEL PERÍODO, DE UN SOLO VIAJE ─────────────────────────
// `bcFacturasRegistradasDePedido` pregunta por UN pedido. Conciliación BC la llama
// orden por orden y por eso va por tandas: barrer 657 órdenes son 657 viajes a BC
// y varios minutos.
//
// Esta es la misma pregunta al revés: "dame TODO lo que registraste en el período".
// Son 4.744 facturas del 2026 en dos o tres páginas, segundos, y con eso se cruza
// la app entera sin volver a hablar con BC. Así se encontraron, el 30 de setiembre
// de 2026, las 70 órdenes que BC ya había facturado y acá seguían "por recibir".
// El tipo y la constante viven en `barrido-bc.ts` (el módulo puro que hace el
// cruce): así las pruebas lo importan sin arrastrar este archivo entero.
export type { FacturaBcPeriodo } from "./barrido-bc.ts";

export async function bcFacturasRegistradasDelPeriodo(desde: string, hasta?: string): Promise<FacturaBcPeriodo[]> {
  const d = (desde ?? "").trim();
  if (!d) return [];
  const cid = await getStdCompanyId();
  const cond = [`postingDate ge ${d}`, `orderNumber ne ''`];
  if ((hasta ?? "").trim()) cond.push(`postingDate le ${hasta!.trim()}`);
  const sel = "number,orderNumber,postingDate,vendorNumber,vendorName,vendorInvoiceNumber,totalAmountIncludingTax,currencyCode,status";
  let url: string | null =
    `${stdRoot()}/companies(${cid})/purchaseInvoices?$filter=${encodeURIComponent(cond.join(" and "))}&$select=${sel}`;
  const out: FacturaBcPeriodo[] = [];
  let guard = 0;
  while (url && guard++ < 50) {
    const res = await bcFetch(url, { cache: "no-store" });
    if (!res.ok) throw new Error(`BC ${res.status} al leer las facturas registradas: ${(await res.text()).slice(0, 200)}`);
    const data: any = await res.json();
    for (const f of data.value ?? []) {
      out.push({
        numero: String(f.number ?? "").trim(),
        pedido: String(f.orderNumber ?? "").trim(),
        fecha: String(f.postingDate ?? "").slice(0, 10),
        vendorNo: String(f.vendorNumber ?? "").trim(),
        vendorName: String(f.vendorName ?? "").trim(),
        facturaProveedor: String(f.vendorInvoiceNumber ?? "").trim(),
        total: Number(f.totalAmountIncludingTax) || 0,
        currencyCode: String(f.currencyCode ?? "").trim(),
        estado: String(f.status ?? "").trim(),
      });
    }
    url = data["@odata.nextLink"] ?? null;
  }
  return out;
}

// ── QUIÉN REGISTRÓ LA FACTURA EN BC ──────────────────────────────────────────
// La pregunta que parte el hallazgo en dos: si el usuario es la integración
// (BUSINESSCENTRAL_API_ADELANTE) fue ESTA app la que posteó y no alcanzó a guardar
// acá; si es una persona (KATTYA, BRENDA, JESSIE…) la factura se registró a mano en
// BC y la app nunca se enteró. Sin esto, las dos se ven iguales.
//
// El usuario NO sale ni de la API estándar ni de `Histórico_facturas_compra_Excel`:
// solo del movimiento de proveedor (`Facturas_Proveedores`, tabla 25). Se pide por
// tandas porque el filtro va en la URL y BC corta las muy largas.
export async function bcQuienRegistro(documentos: string[]): Promise<Record<string, string>> {
  const docs = [...new Set(documentos.map((d) => (d ?? "").trim()).filter(Boolean))];
  if (!docs.length) return {};
  const empresa = await getCompanyName();
  const base = `${odataRoot()}/Company('${encodeURIComponent(empresa)}')/Facturas_Proveedores`;
  const out: Record<string, string> = {};
  for (let i = 0; i < docs.length; i += 40) {
    const filtro = docs.slice(i, i + 40).map((d) => `Document_No eq '${odataStr(d)}'`).join(" or ");
    try {
      const res = await bcFetch(`${base}?$filter=${encodeURIComponent(filtro)}&$select=Document_No,User_ID`, { cache: "no-store" });
      if (!res.ok) continue;   // sin el usuario el barrido igual sirve: no se tumba por esto
      for (const e of (await res.json())?.value ?? []) {
        const doc = String(e.Document_No ?? "").trim();
        if (doc) out[doc] = String(e.User_ID ?? "").trim();
      }
    } catch { /* idem: es un dato de color, no el hallazgo */ }
  }
  return out;
}

// ── ¿LA FACTURA AL PROVEEDOR EQUIVOCADO YA SE CORRIGIÓ? ──────────────────────
// Una factura que quedó a nombre de otro proveedor no se deshace en el pedido —a
// esa altura el pedido ya no existe— sino con una NOTA DE CRÉDITO contra ese
// proveedor. El detector no sabía mirar eso: seguía gritando "FACTURA A NOMBRE DE
// OTRO PROVEEDOR" meses después de que Contabilidad lo arreglara. CP-005289
// (CFR-009891 a EPA en vez de Mercasa) salió en rojo hasta octubre aunque la NC
// CNCR-000411 se posteó el 1/9/2026, el mismo día. Un aviso que acusa lo ya
// corregido es justo el que hace que nadie mire el que sí es de verdad.
//
// Se da por revertida cuando contra el MISMO proveedor hay una nota de crédito por
// el MISMO monto, posteada el día de la factura o después. Es la firma del arreglo
// que hace Contabilidad acá (CNCR-000405 para CP-005183, CNCR-000411 para
// CP-005289), y el documento se nombra en el mensaje para que se pueda comprobar en
// BC en diez segundos en vez de creerle a la app.
//
// Si BC no contesta no se inventa nada: sin respuesta no hay reversión y el aviso
// queda como estaba. Equivocarse hacia el lado del aviso es el lado barato.
export type ReversionBc = { documentNo: string; fecha: string; monto: number };

export async function bcReversionesDeFacturas(documentos: string[]): Promise<Record<string, ReversionBc>> {
  const docs = [...new Set(documentos.map((d) => (d ?? "").trim()).filter(Boolean))];
  if (!docs.length) return {};
  const out: Record<string, ReversionBc> = {};
  try {
    const empresa = await getCompanyName();
    const base = `${odataRoot()}/Company('${encodeURIComponent(empresa)}')/Facturas_Proveedores`;
    const campos = "Document_No,Document_Type,Vendor_No,Posting_Date,Amount";

    // 1) El movimiento de cada factura: de quién es, de cuándo y por cuánto.
    const filtro = docs.map((d) => `Document_No eq '${odataStr(d)}'`).join(" or ");
    const resF = await bcFetch(
      `${base}?$filter=${encodeURIComponent(`(${filtro}) and Document_Type eq 'Invoice'`)}&$select=${campos}`,
      { cache: "no-store" },
    );
    if (!resF.ok) return {};
    const facturas = ((await resF.json())?.value ?? []).map((e: any) => ({
      documentNo: String(e.Document_No ?? "").trim(),
      vendorNo: String(e.Vendor_No ?? "").trim(),
      fecha: String(e.Posting_Date ?? "").slice(0, 10),
      monto: Math.abs(Number(e.Amount) || 0),
    })).filter((f: any) => f.documentNo && f.vendorNo && f.monto > 0);
    if (!facturas.length) return {};

    // 2) Las notas de crédito de esos proveedores desde la más vieja de las
    //    facturas. Una consulta por proveedor, no una por factura.
    const porProveedor = new Map<string, string>();
    for (const f of facturas) {
      const desde = porProveedor.get(f.vendorNo);
      if (!desde || f.fecha < desde) porProveedor.set(f.vendorNo, f.fecha);
    }
    for (const [vendorNo, desde] of porProveedor) {
      const res = await bcFetch(
        `${base}?$filter=${encodeURIComponent(
          `Vendor_No eq '${odataStr(vendorNo)}' and Document_Type eq 'Credit Memo' and Posting_Date ge ${desde}`,
        )}&$select=${campos}&$top=200`,
        { cache: "no-store" },
      );
      if (!res.ok) continue;
      const notas = ((await res.json())?.value ?? []).map((e: any) => ({
        documentNo: String(e.Document_No ?? "").trim(),
        fecha: String(e.Posting_Date ?? "").slice(0, 10),
        monto: Math.abs(Number(e.Amount) || 0),
      }));
      for (const f of facturas.filter((x: any) => x.vendorNo === vendorNo)) {
        // Un céntimo de tolerancia: el redondeo del IVA mueve la última cifra.
        const nc = notas.find((n: any) => n.documentNo && Math.abs(n.monto - f.monto) <= 0.01 && n.fecha >= f.fecha);
        if (nc) out[f.documentNo] = nc;
      }
    }
  } catch { /* sin lectura no hay reversión: el aviso queda como estaba */ }
  return out;
}

// ── EL FRENO ANTES DE REGISTRAR ──────────────────────────────────────────────
// Antes de recibir o facturar, se comprueba que CADA línea que se va a postear
// exista en el pedido de BC y tenga saldo suficiente.
//
// Por qué acá y no solo en BC: los tres procedures de registro del codeunit buscan
// la línea con `FindFirst()` y, si no la encuentran, NO HACEN NADA — sin error y
// sin decirlo. BC devuelve el N.º de la factura registrada igual, la app da el
// registro por bueno y marca recibido lo que allá nunca entró. Así se facturó
// CP-005172 con ₡22.820 de menos y así entró material a la bodega que el inventario
// de BC nunca vio.
//
// El criterio replica EXACTAMENTE los filtros del AL (No. + Variant Code + saldo),
// así que lo que pasa este chequeo es lo que el codeunit va a poder calzar.
// ── INTERRUPTORES DE EMERGENCIA ──────────────────────────────────────────────
// Los dos cortes nuevos (no dejar enviar a aprobación una orden que en BC quedó
// distinta, y no dejar registrar una línea que BC no va a poder calzar) FRENAN
// trabajo real. Si alguno diera un falso positivo en producción, Proveeduría no
// puede mandar órdenes o Bodega no puede recibir un camión — y esperar un despliegue
// para destrabarlo no es una opción. Se apagan desde App Settings de Azure, igual que
// BC_CREAR_AL_ENVIAR:
//
//   BC_PARED_APROBACION=0   → el cotejo se hace y se guarda, pero NO frena el envío.
//   BC_FRENO_REGISTRO=0     → no se verifica antes de postear (queda solo el freno
//                             del codeunit, cuando la extensión 1.2.6.0 esté publicada).
//
// Apagados, la app NO vuelve a ser ciega: sigue cotejando, guardando el resultado en
// la orden y avisando. Lo único que se pierde es el corte.
export function paredAprobacionActiva(): boolean {
  const v = (process.env.BC_PARED_APROBACION ?? "").trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "no");
}
export function frenoRegistroActivo(): boolean {
  const v = (process.env.BC_FRENO_REGISTRO ?? "").trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "no");
}
export function frenoProveedorActivo(): boolean {
  const v = (process.env.BC_FRENO_PROVEEDOR ?? "").trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "no");
}
//   BC_FRENO_PRECIO=0      → no se compara el precio ni el IVA de las líneas contra
//                            BC antes de postear. Mismo criterio que los otros tres:
//                            apagado se sigue pudiendo registrar, pero vuelve a ser
//                            posible que BC facture a un precio que la orden no dice.
export function frenoPrecioActivo(): boolean {
  const v = (process.env.BC_FRENO_PRECIO ?? "").trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "no");
}

// ── EL PROVEEDOR DEL PEDIDO EN BC ────────────────────────────────────────────
// La app le manda el proveedor a BC UNA sola vez: al crear el pedido. De ahí en
// adelante todo lo que hace —reescribir líneas al editar, lanzar, recibir,
// facturar— identifica el pedido SOLO por su número. El "Comprar a" del
// encabezado no se vuelve a leer nunca, y el nombre que muestran las pantallas
// sale de NUESTRA base (OrdenCompra.proveedorNombre), congelado el día que se
// creó la orden. O sea: si allá le cambian el proveedor al pedido, acá no se nota.
//
// Eso fue CP-005183 (25 ago 2026): la orden decía FERRETERIA EPA S.A
// (PROV-000522) —y en BC ese código SÍ es EPA—, pero para el 28 el pedido en BC
// había pasado a PROV-000163 (Corazón de Papel). Bodega recibió contra el número,
// BC registró contra el proveedor que el pedido tenía ese día, y la factura 15403
// de EPA (₡425.034,36) quedó en la cuenta por pagar de otro proveedor. En BC no
// quedó rastro de quién lo cambió: el registro de cambios está apagado.
//
// Se lee por la API estándar v2.0, la MISMA con la que la app crea el pedido, así
// que si crear funciona, leer también.
export type ProveedorBc = { vendorNo: string; vendorName: string };
export async function bcProveedorDePedido(orderNo: string): Promise<ProveedorBc | null> {
  const no = (orderNo ?? "").trim();
  if (!no) return null;
  try {
    const cid = await getStdCompanyId();
    const filtro = `$filter=${encodeURIComponent(`number eq '${odataStr(no)}'`)}&$top=1`;
    const pedir = async (select: string) =>
      bcFetch(`${stdRoot()}/companies(${cid})/purchaseOrders?${filtro}${select}`, { cache: "no-store" });
    // Con $select la respuesta es mínima; pero si algún día BC renombra un campo, un
    // $select inválido devuelve 400 y este freno se quedaría CIEGO sin que nadie se
    // entere — que es justo el modo de falla que vino a tapar. Por eso reintenta sin
    // $select antes de rendirse, y si igual falla lo dice en el log.
    let res = await pedir("&$select=number,vendorNumber,vendorName");
    if (!res.ok) res = await pedir("");
    if (!res.ok) {
      console.warn(`No se pudo leer el proveedor del pedido ${no} en BC (${res.status}): el freno de proveedor queda sin verificar.`);
      return null;
    }
    const d: any = await res.json().catch(() => ({}));
    const row = (d?.value ?? [])[0];
    // Sin fila: el pedido no existe allá (o ya se registró del todo y BC lo borró).
    // No hay proveedor que cotejar, y eso NO es un desajuste.
    if (!row) return null;
    return { vendorNo: String(row.vendorNumber ?? "").trim(), vendorName: String(row.vendorName ?? "").trim() };
  } catch {
    return null;
  }
}

// ── EL ENCABEZADO TAMBIÉN SE SINCRONIZA ──────────────────────────────────────
// Editar una orden que ya vive en BC le reescribía las LÍNEAS al pedido y nada más.
// El proveedor y la moneda están en el ENCABEZADO, y nadie los tocaba: la orden
// cambiaba de proveedor acá, el pedido seguía siendo del otro allá, y la pared de
// "PROVEEDOR DISTINTO" frenaba el reenvío mandando a "corregir la orden acá" — que
// era justo lo que ya se había hecho y no servía para nada. Caso real: CP-005295
// (4 sep 2026), PROV-000522 en BC y PROV-000101 en la orden, sin salida.
//
// Se cambia por la API estándar, la misma que crea el encabezado. Va ANTES de
// reescribir las líneas, a propósito: al cambiar de proveedor BC recrea las líneas
// con los precios del proveedor nuevo y vuelve a armar las dimensiones del
// encabezado desde las del proveedor. Las líneas las vuelve a poner el codeunit
// después; el Centro de Costo del encabezado —el que mete el pedido al workflow de
// aprobación— se vuelve a poner acá.

export type EncabezadoStd = { id: string; vendorNo: string; vendorName: string; currencyCode: string; status: string };

// La moneda local es "" en la app y "CRC" en la API estándar de BC. Se comparan con
// el mismo nombre.
export function monedaBc(code?: string): string {
  return (code ?? "").trim().toUpperCase() || "CRC";
}

export type CambioEncabezado = { campo: "proveedor" | "moneda"; body: Record<string, unknown>; texto: string };

// Qué le falta al encabezado de BC para decir lo que dice la orden. Sin red, para
// probarlo. Vienen en el ORDEN en que hay que mandarlos: el proveedor primero,
// porque BC le pone al pedido la moneda del proveedor nuevo y, si la orden dice
// otra, se corrige después de releer.
export function cambiosDeEncabezado(
  bc: { vendorNo: string; currencyCode: string },
  deseado: { vendorNo: string; currencyCode?: string },
): CambioEncabezado[] {
  const out: CambioEncabezado[] = [];
  const provOrden = (deseado.vendorNo ?? "").trim().toUpperCase();
  const provBc = (bc.vendorNo ?? "").trim().toUpperCase();
  if (provOrden && provOrden !== provBc) {
    out.push({ campo: "proveedor", body: { vendorNumber: provOrden }, texto: `el proveedor (de ${provBc || "ninguno"} a ${provOrden})` });
  }
  const monOrden = monedaBc(deseado.currencyCode);
  const monBc = monedaBc(bc.currencyCode);
  if (monOrden !== monBc) {
    out.push({ campo: "moneda", body: { currencyCode: monOrden }, texto: `la moneda (de ${monBc} a ${monOrden})` });
  }
  return out;
}

export type SyncEncabezado =
  | { estado: "igual" }
  | { estado: "cambiado"; cambios: string[]; aviso?: string }
  | { estado: "sin-pedido" }
  | { estado: "sin-lectura"; motivo: string };

async function bcLeerEncabezadoStd(cid: string, no: string): Promise<EncabezadoStd | null> {
  const filtro = `$filter=${encodeURIComponent(`number eq '${odataStr(no)}'`)}&$top=1`;
  const pedir = (select: string) =>
    bcFetch(`${stdRoot()}/companies(${cid})/purchaseOrders?${filtro}${select}`, { cache: "no-store" });
  // Mismo criterio que bcProveedorDePedido: si el $select se volviera inválido, se
  // reintenta sin él antes de rendirse.
  let res = await pedir("&$select=id,number,vendorNumber,vendorName,currencyCode,status");
  if (!res.ok) res = await pedir("");
  if (!res.ok) throw new Error(`BC ${res.status} al leer el encabezado del pedido ${no}`);
  const d: any = await res.json().catch(() => ({}));
  const row = (d?.value ?? [])[0];
  if (!row) return null;
  return {
    id: String(row.id ?? ""),
    vendorNo: String(row.vendorNumber ?? "").trim(),
    vendorName: String(row.vendorName ?? "").trim(),
    currencyCode: String(row.currencyCode ?? "").trim(),
    status: String(row.status ?? "").trim(),
  };
}

// Deja el encabezado del pedido como dice la orden: proveedor y moneda. Si el
// proveedor cambió, vuelve a poner el Centro de Costo del encabezado (BC lo rearma
// desde el proveedor nuevo y lo pierde).
//
// No tira error por no poder LEER (BC caído no puede trabar el guardado; el cotejo
// de después lo va a decir). SÍ tira error cuando BC contestó y se negó a cambiar
// el encabezado: eso es un hecho sobre el pedido, y quien llama decide qué hacer.
export async function bcSincronizarEncabezado(
  orderNo: string,
  deseado: { vendorNo: string; currencyCode?: string; lineas?: LineaReplaceBc[] },
): Promise<SyncEncabezado> {
  const no = (orderNo ?? "").trim();
  if (!no) return { estado: "sin-lectura", motivo: "la orden no tiene N.º de Business Central" };
  if (!(deseado.vendorNo ?? "").trim()) return { estado: "sin-lectura", motivo: "la orden no tiene el código de proveedor de BC (PROV-…)" };
  let cid: string;
  let enc: EncabezadoStd | null;
  try {
    cid = await getStdCompanyId();
    enc = await bcLeerEncabezadoStd(cid, no);
  } catch (e: any) {
    return { estado: "sin-lectura", motivo: String(e?.message ?? e) };
  }
  if (!enc) return { estado: "sin-pedido" };
  const poId = enc.id;
  const estadoLeido = enc.status;
  const patch = async (body: Record<string, unknown>) => {
    const res = await bcFetch(`${stdRoot()}/companies(${cid})/purchaseOrders(${poId})`, {
      method: "PATCH", cache: "no-store",
      headers: { "Content-Type": "application/json", "If-Match": "*" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const txt = (await res.text()).slice(0, 400);
      // El encabezado de un pedido Lanzado no se toca: es el mismo "reabrilo" que ya
      // conoce ReplaceOrderLines, dicho en el idioma de la pantalla.
      if (BC_PIDE_ABIERTO.test(txt) || /Status must be|El estado debe ser/i.test(txt)) {
        throw new Error(`el pedido ${no} no está Abierto en Business Central (está ${estadoLeido || "lanzado"}) y así no se le puede cambiar el encabezado: reabrilo primero`);
      }
      throw new Error(`BC ${res.status}: ${txt}`);
    }
  };
  const cambios: string[] = [];
  let proveedorCambio = false;
  // Un cambio por vuelta y se relee entre uno y otro: después de cambiar el
  // proveedor, la moneda del pedido ya no es la que se había leído.
  for (let vuelta = 0; vuelta < 3; vuelta++) {
    const pendientes = cambiosDeEncabezado(enc, deseado);
    if (!pendientes.length) break;
    const c = pendientes[0];
    await patch(c.body);
    cambios.push(c.texto);
    if (c.campo === "proveedor") proveedorCambio = true;
    try { enc = (await bcLeerEncabezadoStd(cid, no)) ?? enc; }
    catch { break; /* lo principal ya cambió; lo que falte lo dice el cotejo */ }
  }
  if (!cambios.length) return { estado: "igual" };
  let aviso: string | undefined;
  if (proveedorCambio) {
    const { cc: obra } = centroCostoDeOrden(deseado.lineas ?? []);
    if (obra) {
      const err = await asegurarCentroCosto(cid, poId, obra);
      if (err) aviso = `OJO: al cambiar de proveedor, BC rearmó las dimensiones del encabezado y NO se le pudo volver a poner el Centro de Costo ${obra} (${err}). Sin él, el pedido ${no} no entra al circuito de aprobación de BC: revisalo allá.`;
    }
  }
  return { estado: "cambiado", cambios, aviso };
}

// El Centro de Costo del encabezado, puesto o corregido según haga falta. Distinto
// de `ponerCentroCosto` (que solo inserta, para un pedido recién nacido): acá el
// encabezado ya tiene dimensiones —las que BC armó desde el proveedor nuevo— y la
// del CC puede estar, no estar, o estar con otro valor.
async function asegurarCentroCosto(cid: string, poId: string, obra: string): Promise<string | null> {
  const code = codigoDimensionCC();
  try {
    const base = `${stdRoot()}/companies(${cid})/purchaseOrders(${poId})/dimensionSetLines`;
    const res = await bcFetch(base, { cache: "no-store" });
    if (!res.ok) return `BC ${res.status} al leer las dimensiones del encabezado`;
    const d: any = await res.json().catch(() => ({}));
    const actual = (d?.value ?? []).find((x: any) => String(x?.code ?? "").trim().toUpperCase() === code.toUpperCase());
    if (!actual) return ponerCentroCosto(cid, poId, obra);
    if (String(actual.valueCode ?? "").trim().toUpperCase() === obra.toUpperCase()) return null;
    const r = await bcFetch(`${base}(${actual.id})`, {
      method: "PATCH", cache: "no-store",
      headers: { "Content-Type": "application/json", "If-Match": "*" },
      body: JSON.stringify({ valueCode: obra }),
    });
    if (!r.ok) return `BC ${r.status}: ${(await r.text()).slice(0, 200)}`;
    return null;
  } catch (e: any) {
    return String(e?.message ?? e);
  }
}

// ── DAR DE BAJA EL PEDIDO EN BC (anular una orden que no va a salir) ─────────
// La orden que ya tiene N.º de BC no se podía descartar: la salida era "reabrila o
// cerrala", pero una orden Abierta que simplemente NO va a salir (se va a comprar
// distinto, o quedó atorada) no tenía cómo morirse, y su material se quedaba "ya
// ordenado" en la solicitud. CP-005295 (4 sep 2026): Angie quería soltar la línea y
// armar otra OC, y no había botón para eso.
//
// Se borra por la API estándar. En BC, borrar un pedido de compra deja un documento
// en ₡0,00 (la localización CR lo registra para no romper la numeración fiscal): es
// lo esperado y no hay que anularlo. Solo se borra lo que está Abierto: un pedido
// lanzado ya está en manos del proveedor, y uno en aprobación es de Aprobación.
export type BajaPedidoBc = { estado: "borrado" } | { estado: "no-existia" };

export async function bcBorrarPedidoAbierto(orderNo: string): Promise<BajaPedidoBc> {
  const no = (orderNo ?? "").trim();
  if (!no) throw new Error("la orden no tiene N.º de Business Central");
  let cid: string;
  let enc: EncabezadoStd | null;
  try {
    cid = await getStdCompanyId();
    enc = await bcLeerEncabezadoStd(cid, no);
  } catch (e: any) {
    throw new Error(`no se pudo consultar el pedido ${no} en Business Central (${String(e?.message ?? e)}). Reintentá en un momento: la orden no se anula sin saber qué quedó allá.`);
  }
  if (!enc) return { estado: "no-existia" };
  // El estado REAL sale del codeunit: la API estándar dice "Open" hasta para los
  // lanzados (ver bcOrdenTotales). Si el codeunit no contesta se sigue igual: BC
  // mismo se niega a borrar lo que tenga recepciones.
  const real = await bcEncabezadoPedido(no);
  const estadoBc = estadoLanzamientoBc(real?.status);
  if (estadoBc === "lanzado") {
    throw new Error(`el pedido ${no} está LANZADO en Business Central: no se anula una orden cuyo pedido ya salió al proveedor. Usá "Volver a abrir" primero, o cerrala.`);
  }
  if (estadoBc === "pendiente-aprobacion") {
    throw new Error(`el pedido ${no} está en aprobación en Business Central: cancelá esa aprobación allá (o esperá la respuesta) antes de anular la orden.`);
  }
  const res = await bcFetch(`${stdRoot()}/companies(${cid})/purchaseOrders(${enc.id})`, {
    method: "DELETE", cache: "no-store", headers: { "If-Match": "*" },
  });
  if (!res.ok) {
    const txt = (await res.text()).slice(0, 400);
    throw new Error(`Business Central no dejó borrar el pedido ${no} (BC ${res.status}): ${txt}`);
  }
  return { estado: "borrado" };
}

// ── EL MOVIMIENTO DE COMPRAS DE UN ARTÍCULO, SEGÚN BC ────────────────────────
// Sus recepciones de compra registradas (Item Ledger Entry de compra con cantidad
// > 0), por la misma API custom que alimenta la columna "Última compra" de
// Inventarios. Es el movimiento REAL del insumo, incluidas las compras anteriores
// a esta app. Pedido de Proveeduría (4 sep 2026): "ver el movimiento de compras de
// cada insumo".
export type CompraBcItem = {
  fecha: string; documentNo: string; vendorNo: string; locationCode: string; variantCode: string;
  cantidad: number; unidad: string; costoUnitario: number; importe: number;
};
export async function bcComprasDeItem(itemNo: string, top = 100): Promise<CompraBcItem[]> {
  const no = (itemNo ?? "").trim();
  if (!no) return [];
  const rows = await listCustom("purchasing",
    `lastPurchasePrices?$filter=${encodeURIComponent(`itemNo eq '${odataStr(no)}'`)}&$orderby=postingDate desc,entryNo desc&$top=${top}`);
  return rows.map((r) => ({
    fecha: String(r.postingDate ?? ""),
    documentNo: String(r.documentNo ?? ""),
    vendorNo: String(r.vendorNo ?? ""),
    locationCode: String(r.locationCode ?? ""),
    variantCode: String(r.variantCode ?? ""),
    cantidad: Number(r.quantity ?? 0) || 0,
    unidad: String(r.unitOfMeasureCode ?? ""),
    costoUnitario: Number(r.unitCost ?? 0) || 0,
    importe: Number(r.costAmountActual ?? 0) || 0,
  }));
}

export type FrenoProveedor = { ok: boolean; verificado: boolean; mensaje?: string; bc?: ProveedorBc };

// ── EL ENCABEZADO COMPLETO: PROVEEDOR + ESTADO ───────────────────────────────
// Las dos preguntas que hay que hacerle a BC antes de registrar, en UNA sola
// lectura (AdelantePO_GetOrderLines devuelve las dos cosas junto con las líneas):
//
//   1. ¿Sigue siendo del mismo proveedor?   → CP-005183
//   2. ¿Está LANZADO?                       → CP-005143
//
// El caso 2: quien aprueba y lanza el pedido en BC es la app de Aprobación
// (produccion.adelante.cr). Esta app solo se entera de que "quedó aprobada", y
// hasta ahora se lo creía: marcaba `lanzado` en su base sin preguntarle a BC. Si
// el lanzamiento de allá no pasó, el pedido se queda Abierto y Bodega lo descubre
// contra la pared, con el error crudo de BC ("must be approved and released").
// De 113 órdenes lanzadas, dos quedaron así: CP-005143 y CP-005180.
//
// Como siempre: si no se pudo leer, NO se frena (`verificado:false`).
export type ProblemaEncabezado = "proveedor" | "no-lanzado";
export type FrenoEncabezado = {
  ok: boolean; verificado: boolean; problema?: ProblemaEncabezado; mensaje?: string;
  bcVendorNo?: string; bcVendorName?: string; bcEstado?: EstadoBcPedido;
};

// El ENCABEZADO por el canal que dice la verdad. Va DIRECTO al codeunit y no por
// `bcLineasPedido`, a propósito: esa función prueba primero la página API
// `purchaseLines`, que devuelve las líneas pero NO el encabezado. Si el freno se
// colgara de ella, en el entorno donde esa página contesta el estado llegaría
// siempre vacío y el freno no frenaría nunca — sin que nadie se entere, que es
// justo el modo de falla que vinimos a tapar.
export async function bcEncabezadoPedido(orderNo: string): Promise<{ status?: string; vendorNo?: string } | null> {
  const no = (orderNo ?? "").trim();
  if (!no) return null;
  try {
    const cid = await getStdCompanyId();
    const res = await bcFetch(`${odataRoot()}/AdelantePO_GetOrderLines?company=${encodeURIComponent(cid)}`, {
      method: "POST", cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderNo: no }),
    });
    if (!res.ok) return null;
    const d: any = await res.json().catch(() => ({}));
    const payload = JSON.parse(String(d?.value ?? "{}"));
    return {
      status: String(payload?.status ?? "").trim() || undefined,
      vendorNo: String(payload?.vendorNo ?? "").trim() || undefined,
    };
  } catch {
    return null;
  }
}

export async function verificarEncabezadoDelPedido(orderNo: string, proveedorNoOrden: string): Promise<FrenoEncabezado> {
  const no = (orderNo ?? "").trim();
  if (!no) return { ok: true, verificado: false };
  const bc = await bcEncabezadoPedido(no);
  const bcEstado = estadoLanzamientoBc(bc?.status);

  // 1) PROVEEDOR. Se prefiere el `vendorNo` que vino con las líneas (mismo canal por
  //    el que la app escribe); si esa lectura no lo trajo, se pregunta por la API
  //    estándar antes de dar el tema por verificado.
  const prov = bc?.vendorNo
    ? cotejoProveedor(no, { vendorNo: bc.vendorNo, vendorName: "" }, proveedorNoOrden)
    : await verificarProveedorDelPedido(no, proveedorNoOrden).catch(() => ({ ok: true, verificado: false }) as FrenoProveedor);
  if (!prov.ok) {
    return {
      ok: false, verificado: true, problema: "proveedor", mensaje: prov.mensaje,
      bcVendorNo: prov.bc?.vendorNo, bcVendorName: prov.bc?.vendorName, bcEstado,
    };
  }

  // 2) ESTADO. Solo frena lo que BC afirmó: "desconocido" es no haber podido leer.
  if (bcEstado === "abierto" || bcEstado === "pendiente-aprobacion") {
    const comoEsta = bcEstado === "abierto" ? "ABIERTO" : "PENDIENTE DE APROBACIÓN";
    return {
      ok: false, verificado: true, problema: "no-lanzado", bcEstado,
      mensaje: `el pedido ${no} está ${comoEsta} en Business Central, no lanzado. `
        + `Business Central no deja recibir ni facturar contra un pedido sin lanzar. `
        + `La orden figura aprobada acá, pero en BC el lanzamiento todavía no entró: `
        + `tiene que lanzarlo Aprobación desde su app`,
    };
  }
  return { ok: true, verificado: bcEstado === "lanzado" || prov.verificado, bcEstado, bcVendorNo: prov.bc?.vendorNo };
}

// ¿El pedido de BC sigue siendo del proveedor de esta orden? Se usa como freno
// antes de recibir/facturar y como parte del cotejo de "Verificar contra BC".
//
// Igual que el freno de líneas: si NO se pudo leer, no se frena (`verificado:false`).
// Trabar a Bodega por una consulta que falló sería peor que el problema; y si BC no
// contesta, el registro tampoco va a entrar y el error sale por su propio camino.
// Se frena SOLO cuando BC contestó y dijo otro proveedor.
export async function verificarProveedorDelPedido(orderNo: string, proveedorNoOrden: string): Promise<FrenoProveedor> {
  const esperado = (proveedorNoOrden ?? "").trim();
  if (!esperado || !(orderNo ?? "").trim()) return { ok: true, verificado: false };
  return cotejoProveedor(orderNo, await bcProveedorDePedido(orderNo), esperado);
}

// La decisión, sin red: separada para poder probarla. `bc` en null es "no se pudo
// leer o el pedido ya no está allá" — las dos cosas se tratan igual, como
// "no verificado", porque ninguna de las dos afirma que haya un desajuste.
export function cotejoProveedor(orderNo: string, bc: ProveedorBc | null, proveedorNoOrden: string): FrenoProveedor {
  const esperado = (proveedorNoOrden ?? "").trim();
  if (!esperado) return { ok: true, verificado: false };
  if (!bc || !bc.vendorNo.trim()) return { ok: true, verificado: false };
  if (bc.vendorNo.trim().toUpperCase() === esperado.toUpperCase()) return { ok: true, verificado: true, bc };
  return {
    ok: false, verificado: true, bc,
    mensaje: `el pedido ${orderNo} en Business Central es del proveedor ${bc.vendorNo}`
      + `${bc.vendorName ? ` (${bc.vendorName})` : ""}, pero esta orden es de ${esperado}. `
      + `O le cambiaron el proveedor al pedido en BC, o la orden quedó apuntando al pedido equivocado. `
      + `Registrarlo así le carga esta compra a la cuenta de otro proveedor`,
  };
}

export type ModoRegistro = "recibir" | "facturar-recibido";

export type FrenoRegistro = {
  ok: boolean; problemas: string[]; verificado: boolean;
  // Las líneas del pedido tal como se leyeron acá. Viajan de vuelta para que el
  // freno de PRECIO no tenga que volver a preguntarle a BC lo mismo: registrar ya
  // es la pantalla más lenta de la app y una lectura de más se nota.
  bc?: BcLineasPedido | null;
};

// El tipo con el que se indexa una línea acá. Las líneas viejas (y los llamadores
// que todavía no lo mandan) son artículos: así era todo antes de que la orden
// directa pudiera llevar recurso o activo fijo.
type TipoPosteable = "articulo" | "recurso" | "activo_fijo";
function tipoPosteable(t: unknown): TipoPosteable {
  const v = String(t ?? "").trim().toLowerCase();
  return v === "recurso" || v === "activo_fijo" ? v : "articulo";
}
const NOMBRE_TIPO_POSTEABLE: Record<TipoPosteable, string> = {
  articulo: "artículo", recurso: "recurso", activo_fijo: "activo fijo",
};

export async function verificarLineasPosteables(
  orderNo: string,
  lineas: { itemNo: string; qty: number; variantCode?: string; tipo?: string }[],
  modo: ModoRegistro = "recibir",
): Promise<FrenoRegistro> {
  const pedidas = (lineas ?? []).filter((l) => (l.itemNo ?? "").trim() && (Number(l.qty) || 0) > 0);
  if (!pedidas.length) return { ok: true, problemas: [], verificado: false, bc: null };
  const bc = await bcLineasPedido(orderNo);
  // Sin lectura no se frena: si BC no contesta, el registro tampoco va a entrar y
  // el error va a salir por su propio camino. Bloquear acá sería trabar a Bodega
  // por un problema de red. `verificado:false` deja constancia de que no se miró.
  if (!bc) return { ok: true, problemas: [], verificado: false, bc: null };

  const problemas: string[] = [];
  // Se consume el saldo a medida que se valida, igual que hace el codeunit al
  // asignar cantidades: dos líneas del mismo material no pueden usar el mismo saldo.
  //
  // Las claves llevan el TIPO adelante porque el codeunit busca la línea por N.º Y
  // por tipo: un recurso "MO-001" y un artículo "MO-001" son dos líneas distintas
  // en BC, y sin el tipo en la clave una le comería el saldo a la otra.
  const saldo = new Map<string, number>();
  const porItem = new Map<string, LineaBc[]>();
  for (const l of bc.lineas) {
    if (l.tipo !== "articulo" && l.tipo !== "recurso" && l.tipo !== "activo_fijo") continue;
    const item = `${l.tipo}|${codigoDeItem(l.itemNo).toUpperCase()}`;
    porItem.set(item, [...(porItem.get(item) ?? []), l]);
    const disponible = modo === "facturar-recibido" ? Math.max(0, l.recibida - l.facturada) : l.pendiente;
    saldo.set(`${item}|${l.variantCode.trim().toUpperCase()}`, (saldo.get(`${item}|${l.variantCode.trim().toUpperCase()}`) ?? 0) + disponible);
  }
  const queFalta = modo === "facturar-recibido" ? "recibido sin facturar" : "pendiente de recibir";

  for (const p of pedidas) {
    const tipo = tipoPosteable(p.tipo);
    const item = `${tipo}|${codigoDeItem(String(p.itemNo)).toUpperCase()}`;
    const variante = String(p.variantCode ?? "").trim().toUpperCase();
    const enBc = porItem.get(item) ?? [];
    if (!enBc.length) {
      problemas.push(`${p.itemNo}: el pedido ${orderNo} de Business Central NO tiene ninguna línea de ${NOMBRE_TIPO_POSTEABLE[tipo]} con ese N.º. Si se registra, BC lo va a ignorar en silencio y la app lo va a dar por recibido.`);
      continue;
    }
    // La variante solo se puede exigir si BC nos la devolvió (la API estándar no
    // la trae). Si se comparó sin ella, se avisa pero no se frena por variante.
    const clave = bc.fuente === "custom" && variante ? `${item}|${variante}` : "";
    if (clave && !saldo.has(clave)) {
      const otras = [...new Set(enBc.map((l) => l.variantCode || "(sin variante)"))].join(", ");
      problemas.push(`${p.itemNo}: la orden lo recibe con variante "${variante}" y en BC la(s) línea(s) de ese artículo tienen ${otras}. El registro filtra por variante: no va a calzar y BC lo va a saltar sin avisar.`);
      continue;
    }
    // Saldo: sumado por artículo+variante cuando hay variante, y por artículo cuando
    // no (que es como lo va a resolver el codeunit).
    // Sin variante se puede tomar saldo de cualquier variante del artículo, pero se
    // empieza por la línea SIN variante: si no, esta línea le come el saldo a la
    // variante que otra línea sí pidió por nombre y la frena después sin motivo.
    const claves = clave
      ? [clave]
      : [`${item}|`, ...[...saldo.keys()].filter((k) => k.startsWith(`${item}|`) && k !== `${item}|`)];
    const disponible = claves.reduce((s, k) => s + (saldo.get(k) ?? 0), 0);
    const q = Number(p.qty) || 0;
    if (disponible + 1e-6 < q) {
      problemas.push(`${p.itemNo}: se quieren registrar ${q} y en BC solo hay ${disponible} ${queFalta} en el pedido ${orderNo}.`);
      continue;
    }
    // Descontar del saldo, en orden, para que la siguiente línea del mismo material
    // no vuelva a contar lo mismo.
    let resta = q;
    for (const k of claves) {
      if (resta <= 0) break;
      const s = saldo.get(k) ?? 0;
      const usa = Math.min(s, resta);
      saldo.set(k, s - usa);
      resta -= usa;
    }
  }
  return { ok: problemas.length === 0, problemas, verificado: true, bc };
}

export type BcFacturaProveedor = {
  numero: string; vendorNo: string; fecha: string; total: number; estado: string;
  // De qué pedido salió (orderNumber): '' = se registró sin pedido; null = BC no lo
  // dijo. Es lo que separa "este pedido ya está registrado" de "ese N.º lo usó otro
  // pedido" (ver lib/factura-ajena.ts). Opcional para no romper a quien la arma a mano.
  pedido?: string | null;
  // La nota de crédito que la anuló, si se buscó y se encontró. Una factura anulada
  // no prueba que la recepción esté registrada, aunque sea de este mismo pedido.
  anuladaCon?: string;
};

// La factura de compra que BC YA tiene con ese N.º de factura del proveedor, si
// existe. Es la prueba de que el registro sí entró (aunque la app lo haya
// reportado como fallido) —SIEMPRE que `pedido` sea el de esta orden— y lo que se
// le muestra a Bodega antes de conciliar.
// null = no está, o BC no dejó buscarla: nunca inventa un "sí".
export async function bcFacturaDeProveedor(vendorInvoiceNo: string, vendorNo = ""): Promise<BcFacturaProveedor | null> {
  const inv = (vendorInvoiceNo ?? "").trim();
  const prov = (vendorNo ?? "").trim();
  if (!inv) return null;
  const CAMPOS = "&$select=number,vendorInvoiceNumber,vendorNumber,invoiceDate,status,totalAmountIncludingTax,orderNumber";
  const mapear = (r: any): BcFacturaProveedor => ({
    numero: String(r?.number ?? ""),
    vendorNo: String(r?.vendorNumber ?? ""),
    fecha: String(r?.invoiceDate ?? ""),
    total: Number(r?.totalAmountIncludingTax ?? 0) || 0,
    estado: String(r?.status ?? ""),
    pedido: r?.orderNumber == null ? null : String(r.orderNumber).trim(),
  });
  try {
    const cid = await getStdCompanyId();
    const pedir = async (filtro: string, top: number, orderby = ""): Promise<any[] | null> => {
      const url = `${stdRoot()}/companies(${cid})/purchaseInvoices?$filter=${encodeURIComponent(filtro)}`
        + `${orderby ? `&$orderby=${orderby}` : ""}${CAMPOS}&$top=${top}`;
      const res = await bcFetch(url, { cache: "no-store" });
      if (!res.ok) return null;
      const d: any = await res.json().catch(() => ({}));
      return (d?.value ?? []) as any[];
    };
    const conds = [`vendorInvoiceNumber eq '${odataStr(inv)}'`];
    if (prov) conds.push(`vendorNumber eq '${odataStr(prov)}'`);
    let rows = await pedir(conds.join(" and "), 5);
    // Si BC no deja filtrar por vendorInvoiceNumber, se piden las últimas
    // facturas del proveedor y se compara acá.
    if (rows === null && prov) {
      const ultimas = await pedir(`vendorNumber eq '${odataStr(prov)}'`, 100, "invoiceDate desc");
      rows = (ultimas ?? []).filter((r) => String(r?.vendorInvoiceNumber ?? "").trim().toLowerCase() === inv.toLowerCase());
    }
    return rows && rows.length ? mapear(rows[0]) : null;
  } catch {
    return null;
  }
}

// La nota de crédito que anuló una factura registrada (purchaseCreditMemos trae
// `invoiceNumber` = la factura que corrige). '' = no tiene; null = BC no contestó.
// Hace falta porque una factura anulada con nota correctiva queda "Paid", no
// "Canceled": por el estado no se ve (CFR-012069 / CNCR-000507, 10 nov 2026).
export async function bcNotaQueAnulaFactura(facturaNo: string): Promise<string | null> {
  const no = (facturaNo ?? "").trim();
  if (!no) return null;
  try {
    const cid = await getStdCompanyId();
    const url = `${stdRoot()}/companies(${cid})/purchaseCreditMemos?$filter=${encodeURIComponent(`invoiceNumber eq '${odataStr(no)}'`)}&$select=number,invoiceNumber&$top=1`;
    const res = await bcFetch(url, { cache: "no-store" });
    if (!res.ok) return null;
    const d: any = await res.json().catch(() => ({}));
    return String(d?.value?.[0]?.number ?? "").trim();
  } catch { return null; }
}

// De qué pedido salió una factura registrada en BC (CFR-…). '' = sin pedido;
// null = no está o BC no contestó (y entonces no se frena nada por esto).
export async function bcPedidoDeFacturaRegistrada(facturaNo: string): Promise<string | null> {
  const no = (facturaNo ?? "").trim();
  if (!no) return null;
  try {
    const cid = await getStdCompanyId();
    const url = `${stdRoot()}/companies(${cid})/purchaseInvoices?$filter=${encodeURIComponent(`number eq '${odataStr(no)}'`)}&$select=number,orderNumber&$top=1`;
    const res = await bcFetch(url, { cache: "no-store" });
    if (!res.ok) return null;
    const d: any = await res.json().catch(() => ({}));
    const f = d?.value?.[0];
    if (!f || f.orderNumber == null) return null;
    return String(f.orderNumber).trim();
  } catch { return null; }
}

export type DiagnosticoBc = {
  // "factura-ya-usada" no sale de leer el texto de BC (clasificarFalloBc): sale de ir
  // a ver la factura repetida y encontrar que es de OTRO pedido, sin pedido, o que
  // se anuló. Esta recepción NO está registrada y no hay nada que conciliar.
  motivo: FalloRegistroBc | "factura-ya-usada";
  yaEnBc: boolean;                       // true = BC ya tiene el movimiento DE ESTA ORDEN
  pedido: BcPedidoEstado | null;
  facturaBc: BcFacturaProveedor | null;  // la factura que BC ya tiene, si se pudo ver
};

// La factura repetida, con la nota de crédito que la anuló si la hay. La nota se
// busca siempre que haya factura: anulada, ni siquiera la de este pedido prueba nada.
async function facturaConAnulacion(vendorInvoiceNo: string, vendorNo: string): Promise<BcFacturaProveedor | null> {
  const f = await bcFacturaDeProveedor(vendorInvoiceNo, vendorNo);
  if (!f?.numero) return f;
  const anuladaCon = await bcNotaQueAnulaFactura(f.numero);
  return anuladaCon ? { ...f, anuladaCon } : f;
}

// Traduce el "no" de BC a algo que la pantalla pueda usar: ¿se reintenta, o esto
// ya está registrado allá y lo único que falta es guardarlo acá?
//
// "Ya está registrado" se da SOLO con prueba: la factura salió de ESTE pedido y no
// se anuló. Antes bastaba con que BC dijera "la factura ya existe", y así CP-006578
// quedó "Completa" en la app enlazada a CFR-012069, que era de CP-006485 y estaba
// anulada: BC no deja repetir el N.º de factura de un proveedor, así que el "ya
// existe" también sale cuando el número lo usó otro pedido. Ver lib/factura-ajena.ts.
export async function diagnosticarFalloBc(error: string, orderNo: string, vendorInvoiceNo = "", vendorNo = ""): Promise<DiagnosticoBc> {
  const motivo = clasificarFalloBc(error);
  if (motivo === "reintentable") return { motivo, yaEnBc: false, pedido: null, facturaBc: null };
  if (motivo === "factura-duplicada") {
    const facturaBc = await facturaConAnulacion(vendorInvoiceNo, vendorNo);
    const dueno = duenoDeLaFactura(facturaBc?.pedido, orderNo);
    if (pruebaQueYaEntro(dueno, facturaBc?.anuladaCon)) return { motivo, yaEnBc: true, pedido: null, facturaBc };
    // Nada que conciliar: esta recepción NO se registró, y BC no va a aceptar ese N.º.
    if (facturaBc && facturaNoSirve(dueno, facturaBc.anuladaCon)) {
      return { motivo: "factura-ya-usada", yaEnBc: false, pedido: null, facturaBc };
    }
    // BC dijo "ya existe" pero no se pudo ver de qué pedido es: sin prueba no se
    // pinta como seguro (la pantalla pide verificar en BC antes de conciliar).
    return { motivo, yaEnBc: false, pedido: null, facturaBc };
  }
  // "Pedido no encontrado": se confirma contra BC antes de darlo por cierto. Si el
  // pedido sí está, el mensaje hablaba de otra cosa (o fue un parpadeo) y esto se
  // puede reintentar como siempre.
  const pedido = await bcEstadoDelPedido(orderNo);
  if (pedido !== "no-existe") return { motivo: "reintentable", yaEnBc: false, pedido, facturaBc: null };
  // Sin pedido en BC, la factura registrada es la prueba de que ya se registró
  // todo (Purch.-Post borra el pedido al completarlo) — si salió de ESTE pedido y
  // sigue viva. Una de otro pedido, o anulada, no prueba nada y no se muestra.
  const facturaBc = await facturaConAnulacion(vendorInvoiceNo, vendorNo);
  const prueba = pruebaQueYaEntro(duenoDeLaFactura(facturaBc?.pedido, orderNo), facturaBc?.anuladaCon);
  return { motivo, yaEnBc: prueba, pedido, facturaBc: prueba ? facturaBc : null };
}

// Qué hacer con el pedido que ESTA APP des-lanzó para poder reintentar un posteo,
// cuando el reintento tampoco entró. La regla va aparte y pura porque es lo único
// delicado de todo esto: relanzar de más sería aprobar por la espalda.
//
//  · lanzado  → se relanza: lo dejamos como estaba y nadie se entera de nada.
//  · abierto  → nada: ya estaba así, no lo rompimos nosotros.
//  · pendiente de aprobación → NO se relanza. Reabrirlo ya le canceló la solicitud a
//    Aprobación; lanzarlo desde acá sería firmar por Luis. Se avisa y lo resuelve
//    una persona.
//  · desconocido → tampoco se adivina: se avisa.
export function devolucionTrasFallo(estadoAntes: EstadoBcPedido): "relanzar" | "avisar" | "nada" {
  if (estadoAntes === "lanzado") return "relanzar";
  if (estadoAntes === "abierto") return "nada";
  return "avisar";
}

// Le devuelve a BC el pedido como estaba antes del intento.
//
// El posteo de un pedido en MONEDA EXTRANJERA obliga a des-lanzarlo (mover la fecha
// de registro re-cotiza el tipo de cambio y eso BC solo lo deja con el pedido
// Abierto). Hasta hoy, si el reintento fallaba, el pedido quedaba ABIERTO y el aviso
// se iba con el toast: la orden seguía diciendo "Lanzado" acá, y Bodega chocaba días
// después contra "el pedido no está lanzado" sin que nadie supiera por qué. Eso fue
// CP-005541 (des-lanzada el 28 sep 2026, descubierta el 29).
// Es el mismo "se lo devuelve a BC como estaba" que ya hace el flujo de quitar el IVA.
async function devolverPedidoComoEstaba(orderNo: string, antes: EstadoBcPedido): Promise<{ texto: string; quedoAbierto: boolean }> {
  const que = devolucionTrasFallo(antes);
  if (que === "nada") return { texto: "", quedoAbierto: false };
  if (que === "relanzar") {
    try {
      await bcReleasePedido(orderNo);
      return { texto: `El pedido ${orderNo} quedó LANZADO en Business Central otra vez, como estaba antes del intento.`, quedoAbierto: false };
    } catch (e: any) {
      return {
        texto: `OJO: para reintentar hubo que des-lanzar el pedido ${orderNo} en Business Central y NO se pudo volver a lanzar (${String(e?.message ?? e)}). `
          + `Allá quedó ABIERTO: lanzalo en BC o pedíselo a Aprobación, porque si no Bodega no puede recibir contra él.`,
        quedoAbierto: true,
      };
    }
  }
  const comoEstaba = antes === "pendiente-aprobacion"
    ? "esperando aprobación en BC, y al reabrirlo esa solicitud se canceló"
    : "en un estado que no se pudo leer";
  return {
    texto: `OJO: para reintentar hubo que reabrir el pedido ${orderNo} en Business Central y allá quedó ABIERTO (estaba ${comoEstaba}). `
      + `No se relanza desde acá: mandalo otra vez a aprobación.`,
    quedoAbierto: true,
  };
}

// LA RED DE ATRÁS, para el des-lanzamiento que la app NO ve.
//
// `devolverPedidoComoEstaba` cubre el reabrir que hace ESTA app. Pero el pedido
// también se des-lanza del otro lado: el codeunit reabre solo (PrepararFechaRegistro)
// para poder moverle la fecha de registro a un pedido en moneda extranjera, y si el
// posteo se cae después, la app nunca vio un "Status must be equal to 'Open'" que la
// avisara. Así quedó CP-005541: Abierta en BC, "Lanzada" acá, once días.
//
// La regla es la misma de siempre y por eso va pura: solo se repone lo que CONSTA que
// estaba lanzado (el freno de encabezado lo leyó al empezar el registro, ver
// lib/freno-encabezado.ts). Si no consta, o si ahora está esperando aprobación, no se
// toca: lanzar de más sería aprobar por la espalda.
export function hayQueReponerLanzamiento(alEmpezar: EstadoBcPedido | undefined, ahora: EstadoBcPedido): boolean {
  return alEmpezar === "lanzado" && ahora === "abierto";
}

// Devuelve null cuando no hay nada que reponer (que es el caso normal). Nunca lanza:
// esto corre dentro del catch de un posteo que ya falló.
export async function reponerLanzamientoTrasFallo(
  orderNo: string,
  alEmpezar: EstadoBcPedido | undefined,
): Promise<{ texto: string; quedoAbierto: boolean } | null> {
  const no = (orderNo ?? "").trim();
  if (!no || alEmpezar !== "lanzado") return null;
  let ahora: EstadoBcPedido = "desconocido";
  try { ahora = estadoLanzamientoBc((await bcEncabezadoPedido(no))?.status); }
  catch { return null; /* no se pudo mirar: no es un hecho sobre el pedido */ }
  if (!hayQueReponerLanzamiento(alEmpezar, ahora)) return null;
  try {
    await bcReleasePedido(no);
    return { texto: `El pedido ${no} se había quedado ABIERTO en Business Central y se volvió a lanzar: quedó como estaba antes del intento.`, quedoAbierto: false };
  } catch (e: any) {
    return {
      texto: `OJO: el intento dejó el pedido ${no} ABIERTO en Business Central y NO se pudo volver a lanzar (${String(e?.message ?? e)}). `
        + `Lanzalo en BC o pedíselo a Aprobación, porque si no Bodega no puede recibir contra él.`,
      quedoAbierto: true,
    };
  }
}

async function bcPostear(procedimiento: string, etiqueta: string, orderNo: string, body: Record<string, unknown>): Promise<string> {
  const cid = await getStdCompanyId();
  const url = `${odataRoot()}/${procedimiento}?company=${encodeURIComponent(cid)}`;
  const llamar = () => bcFetch(url, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let res = await llamar();
  if (!res.ok) {
    const txt = (await res.text()).slice(0, 400);
    if (!BC_PIDE_ABIERTO.test(txt)) throw new Error(`BC ${etiqueta} ${res.status}: ${txt.slice(0, 250)}`);
    // Cómo estaba el pedido ANTES de que lo toquemos. Se pregunta acá y no después,
    // porque lo que sigue lo cambia: sin este dato no hay forma de devolvérselo a BC
    // igual si el reintento no entra.
    const antes = estadoLanzamientoBc((await bcEncabezadoPedido(orderNo))?.status);
    await bcReopenPedido(orderNo);   // si esto falla, sube su propio error (dice qué pasó)
    res = await llamar();
    if (!res.ok) {
      const txt2 = (await res.text()).slice(0, 250);
      const vuelta = await devolverPedidoComoEstaba(orderNo, antes);
      const err = new Error(`BC ${etiqueta} ${res.status}: ${txt2}${vuelta.texto ? ` · ${vuelta.texto}` : ""}`);
      // La bandera viaja con el error hasta la ruta, que es la única que sabe de qué
      // ORDEN se trata y puede dejarlo escrito donde se vea (ver lib/fallo-posteo.ts).
      if (vuelta.quedoAbierto) (err as Error & { pedidoAbiertoEnBc?: string }).pedidoAbiertoEnBc = orderNo;
      throw err;
    }
  }
  const d: any = await res.json().catch(() => ({}));
  return String(d?.value ?? "");
}

// "Realizado por": el nombre de la persona de la app tal como BC lo puede guardar.
// El campo de BC es Text[50], así que se recorta acá (mandar más largo lo recortaría
// igual del otro lado, pero entonces el tope viviría solo en AL).
export function nombreRealizadoPor(nombre: unknown): string {
  return String(nombre ?? "").trim().slice(0, 50);
}

// Deja escrito en el PEDIDO de BC quién va a registrar, ANTES de postear. Sirve para
// que el consumo directo de la obra (línea con obra/tarea) salga en los Movs. proyecto
// con "Realizado por" = la persona de la app, y no en blanco: el "Id. usuario" de BC
// es siempre la cuenta de servicio S2S y no dice nada. El nombre viaja pedido →
// Job Journal Line → Mov. proyecto (codeunit 50245 en la extensión).
//
// NUNCA tumba el registro: si la extensión de BC todavía no tiene el procedure (o el
// pedido no se deja tocar), se pierde el nombre y se sigue. Registrar la factura del
// proveedor importa mucho más que la firma del movimiento.
export async function bcSellarRealizadoPor(orderNo: string, realizadoPor: string): Promise<boolean> {
  const quien = nombreRealizadoPor(realizadoPor);
  // "Sistema" es el relleno de lib/actor.ts cuando no hay a quién creerle (sin sesión).
  // En la bitácora de la app significa algo; en BC sería una firma inventada, y ahí es
  // mejor el campo vacío que un nombre que no es de nadie.
  if (!orderNo || !quien || quien.toLowerCase() === "sistema") return false;
  try {
    const cid = await getStdCompanyId();
    const url = `${odataRoot()}/AdelantePO_SetRealizadoPor?company=${encodeURIComponent(cid)}`;
    const res = await bcFetch(url, {
      method: "POST", cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderNo, realizadoPor: quien }),
    });
    if (!res.ok) {
      console.warn(`BC "Realizado por" en ${orderNo} no se pudo sellar (${res.status}): ${(await res.text()).slice(0, 200)}`);
      return false;
    }
    return true;
  } catch (e) {
    console.warn(`BC "Realizado por" en ${orderNo} no se pudo sellar:`, e);
    return false;
  }
}

// Deja escrito en el PEDIDO de BC quién CREÓ la orden en esta app — el login de
// Proveeduría que la armó (OrdenCompra.creadoPor), no quien la manda a aprobación. El
// "Id. usuario" de BC es siempre la cuenta de servicio S2S y no dice quién fue, así que
// este campo (que llena la extensión vía AdelantePO_SetPedidoCreadoPor) es el único
// rastro de la persona. Gemela de bcSellarRealizadoPor, que marca quién REGISTRA la
// factura: se sella al crear el pedido, o sea al enviar a aprobación.
//
// NUNCA tumba el envío: si la extensión todavía no tiene el procedure (o el pedido no
// se deja tocar), se pierde el nombre y se sigue. Crear el pedido en BC importa mucho
// más que la firma de quién lo creó.
export async function bcSellarCreadoPor(orderNo: string, creadoPor: string): Promise<boolean> {
  const quien = nombreRealizadoPor(creadoPor); // mismo recorte Text[50] que "Realizado por"
  // "Sistema" es el relleno de lib/actor.ts cuando no hay sesión a quién creerle: en BC
  // sería una firma inventada, y ahí es mejor el campo vacío que un nombre de nadie.
  if (!orderNo || !quien || quien.toLowerCase() === "sistema") return false;
  try {
    const cid = await getStdCompanyId();
    const url = `${odataRoot()}/AdelantePO_SetPedidoCreadoPor?company=${encodeURIComponent(cid)}`;
    const res = await bcFetch(url, {
      method: "POST", cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderNo, creadoPor: quien }),
    });
    if (!res.ok) {
      console.warn(`BC "Creado por" en ${orderNo} no se pudo sellar (${res.status}): ${(await res.text()).slice(0, 200)}`);
      return false;
    }
    return true;
  } catch (e) {
    console.warn(`BC "Creado por" en ${orderNo} no se pudo sellar:`, e);
    return false;
  }
}

// Las líneas que se le mandan a los procedures de registro (PostInvoice /
// PostReceipt / PostInvoiceOfReceived). El `tipo` de la app se traduce al `type` del
// enum de BC para que el codeunit busque la línea correcta del pedido: sin él busca
// solo entre las de artículo y una compra de servicio o de activo fijo "no calza".
// Se omite cuando es artículo, para que el JSON siga siendo idéntico al de siempre
// contra una extensión que todavía no conoce el campo.
export type LineaPostBc = { itemNo: string; qty: number; variantCode?: string; tipo?: string };
function lineasPost(lines: LineaPostBc[]): { itemNo: string; qty: number; variantCode?: string; type?: string }[] {
  return (lines ?? []).map((l) => {
    const t = tipoPosteable(l.tipo);
    const { tipo: _tipo, ...resto } = l;
    return t === "articulo" ? resto : { ...resto, type: t === "recurso" ? "Resource" : "Fixed Asset" };
  });
}

// Registra (Recibir + Facturar) una factura parcial del pedido en BC con todos sus
// movimientos contables, vía el web service custom AdelantePO_PostInvoice.
// lines = cantidades recibidas en ESTA factura por item ({itemNo, qty}).
export async function bcRegistrarFactura(
  orderNo: string,
  vendorInvoiceNo: string,
  lines: LineaPostBc[],
  postingDate = "", // fecha de registro (ISO yyyy-mm-dd). "" → BC usa la fecha del día
  // Cargo de transporte de ESTA factura/viaje (opcional). Se agrega a la OC y se
  // reparte entre lo que se recibe en este registro, según `metodo`.
  cargo?: { itemChargeNo: string; descripcion?: string; monto: number; metodo?: string },
  // Quién registra (nombre de la app). Se sella en el pedido antes de postear para que
  // el consumo de la obra salga firmado en los Movs. proyecto. Ver bcSellarRealizadoPor.
  realizadoPor = "",
): Promise<string> {
  if (!orderNo) throw new Error("Falta el número de pedido de BC.");
  if (!vendorInvoiceNo) throw new Error("Falta el N.º de factura del proveedor.");
  await bcSellarRealizadoPor(orderNo, realizadoPor);
  // Cargo de transporte por viaje: se agrega la línea de Cargo (Prod.) a la OC y se
  // asigna con el método elegido ANTES de registrar (para que quede repartido en
  // esta factura sobre lo recibido). Debe ir antes del PostInvoice.
  if (cargo && cargo.itemChargeNo && cargo.monto > 0) {
    await bcAddChargeLine(orderNo, cargo.itemChargeNo, cargo.descripcion || "Transporte", 1, cargo.monto);
    try { await bcAssignItemCharges(orderNo, (cargo.metodo || "Amount").trim() || "Amount"); }
    catch (e) { console.warn(`BC asignar cargo de transporte en ${orderNo} falló:`, e); }
  }
  return (await bcPostear("AdelantePO_PostInvoice", "registrar", orderNo,
    { orderNo, vendorInvoiceNo, linesJson: JSON.stringify(lineasPost(lines)), postingDate })) || "Registrado";
}

// MODO 2 — Solo RECEPCIÓN (material llega bien, la factura queda en revisión).
// Registra la recepción en BC (Receive=true, Invoice=false) vía AdelantePO_PostReceipt.
// Mueve inventario/cantidad recibida sin tocar la factura ni el ledger del proveedor.
export async function bcRecibir(orderNo: string, lines: LineaPostBc[], postingDate = "", realizadoPor = ""): Promise<string> {
  if (!orderNo) throw new Error("Falta el número de pedido de BC.");
  // La recepción sola no genera el consumo de la obra (eso lo hace la factura), pero el
  // nombre queda sellado en el pedido: si nadie lo vuelve a sellar al facturar, el
  // movimiento sale con el de quien recibió el material.
  await bcSellarRealizadoPor(orderNo, realizadoPor);
  return (await bcPostear("AdelantePO_PostReceipt", "recibir", orderNo,
    { orderNo, linesJson: JSON.stringify(lineasPost(lines)), postingDate })) || "Recibido";
}

// MODO 2 — Solo FACTURA de lo ya recibido (Kattya revisa y registra después).
// Factura en BC lo que estaba recibido-no-facturado (Receive=false, Invoice=true)
// vía AdelantePO_PostInvoiceOfReceived.
export async function bcFacturarRecibido(orderNo: string, vendorInvoiceNo: string, lines: LineaPostBc[], postingDate = "", realizadoPor = ""): Promise<string> {
  if (!orderNo) throw new Error("Falta el número de pedido de BC.");
  if (!vendorInvoiceNo) throw new Error("Falta el N.º de factura del proveedor.");
  await bcSellarRealizadoPor(orderNo, realizadoPor);
  return (await bcPostear("AdelantePO_PostInvoiceOfReceived", "facturar", orderNo,
    { orderNo, vendorInvoiceNo, linesJson: JSON.stringify(lineasPost(lines)), postingDate })) || "Facturado";
}

// ── LIQUIDACIÓN A LA OBRA (consumo directo, como una boleta) ─────────────────────
// Desde el 9 dic 2026 el ARTÍCULO de una compra de consumo directo viaja a BC sin
// Proyecto/Tarea: entra al almacén de la obra con Almacén + CC + AC (la regla de
// Contabilidad), y después se liquida a la obra y la tarea con el MISMO camino que usa
// Boletas: el diario de proyectos, que registra en la cuenta de costo de construcción
// correcta. Si la línea del pedido llevaba el Job, BC consumía en la misma factura
// con el grupo de registro del proveedor y caía en otra cuenta que Contabilidad tenía
// que ajustar a mano. Ver lib/liquidar-obra.ts.

// Un movimiento de producto (Item Ledger Entry) de COMPRA que todavía tiene saldo:
// lo que entró con una recepción y nadie consumió aún. `restante` va en unidad BASE.
export type EntradaAbiertaBc = {
  entryNo: number; itemNo: string; variantCode: string; locationCode: string;
  restante: number; documentNo: string; documentLineNo: number; fecha: string;
};

// Las líneas de TODAS las recepciones registradas de un pedido, con la línea del
// pedido de la que salió cada una (`orderLineNo`). Es lo que dice a qué línea de la
// orden —y por lo tanto a qué máquina— fue lo que entró, cuando un mismo repuesto va
// para varias máquinas: el registro manda cantidades por ARTÍCULO y BC decide qué
// línea recibe. API custom `postedReceiptLines` (la del cargo sobre recepción).
export type LineaRecepcionBc = { documentNo: string; lineNo: number; orderLineNo: number; itemNo: string; variantCode: string };
export async function bcLineasRecepcionDelPedido(orderNo: string): Promise<LineaRecepcionBc[]> {
  const no = (orderNo ?? "").trim();
  if (!no) return [];
  const rows = await listCustom("purchasing",
    `postedReceiptLines?$filter=${encodeURIComponent(`orderNo eq '${odataStr(no)}'`)}&$select=documentNo,lineNo,orderLineNo,no,variantCode`);
  return rows
    .map((r: any) => ({
      documentNo: String(r.documentNo ?? "").trim(), lineNo: Number(r.lineNo) || 0,
      orderLineNo: Number(r.orderLineNo) || 0, itemNo: String(r.no ?? "").trim(), variantCode: String(r.variantCode ?? "").trim(),
    }))
    .filter((l) => l.documentNo && l.lineNo > 0 && l.orderLineNo > 0);
}

// Las recepciones registradas de un pedido (N.º CR-… y fecha), sin repetir. Sirve para
// saber cuál dejó el registro que se acaba de hacer: PostInvoice devuelve el N.º de la
// FACTURA, no el de la recepción que crea junto con ella.
export async function bcRecepcionesDelPedido(orderNo: string): Promise<{ documentNo: string; fecha: string }[]> {
  const no = (orderNo ?? "").trim();
  if (!no) return [];
  const rows = await listCustom("purchasing",
    `postedReceiptLines?$filter=${encodeURIComponent(`orderNo eq '${odataStr(no)}'`)}&$select=documentNo,postingDate`);
  const vistas = new Map<string, string>();
  for (const r of rows) {
    const d = String(r.documentNo ?? r.DocumentNo ?? "").trim();
    if (d && !vistas.has(d)) vistas.set(d, String(r.postingDate ?? r.PostingDate ?? ""));
  }
  return [...vistas].map(([documentNo, fecha]) => ({ documentNo, fecha }));
}

// Los movimientos de COMPRA de una recepción que siguen abiertos (con saldo). Lo que
// BC ya consumió en la misma factura —las líneas que todavía viajaban con Job No.—
// sale cerrado y no aparece: por eso reintentar o pasar dos veces nunca consume doble.
export async function bcEntradasAbiertasDeRecepcion(documentNo: string): Promise<EntradaAbiertaBc[]> {
  const no = (documentNo ?? "").trim();
  if (!no) return [];
  const cid = await getStdCompanyId();
  const filtro = encodeURIComponent(`Document_No eq '${odataStr(no)}' and Entry_Type eq 'Purchase' and Open eq true`);
  const res = await bcFetch(
    `${odataRoot()}/Moviminetos_Producto?company=${encodeURIComponent(cid)}&$filter=${filtro}`
      + `&$select=Entry_No,Item_No,Variant_Code,Location_Code,Remaining_Quantity,Document_No,Document_Line_No,Posting_Date`,
    { cache: "no-store" });
  if (!res.ok) throw new Error(`BC no dejó leer los movimientos de la recepción ${no} (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return ((((await res.json())?.value ?? []) as any[]))
    .map((r) => ({
      entryNo: Number(r.Entry_No) || 0,
      itemNo: String(r.Item_No ?? ""), variantCode: String(r.Variant_Code ?? ""),
      locationCode: String(r.Location_Code ?? ""),
      restante: Number(r.Remaining_Quantity) || 0,
      documentNo: String(r.Document_No ?? ""), documentLineNo: Number(r.Document_Line_No) || 0,
      fecha: String(r.Posting_Date ?? ""),
    }))
    .filter((e) => e.entryNo > 0 && e.restante > 0);
}

// Le dice a BC para qué TAREA es un movimiento que está en el almacén de la obra (la
// tabla "GomJob Warehouse Quantity", que es lo que Producción llama "listo para
// liquidar"). Sin esa fila el consumo se niega: "No se encontraron tareas asignadas".
// Las boletas la crean al transferir; una recepción de compra no la crea, así que se
// pone acá. Si el movimiento ya tiene la tarea, no se duplica; si alguien ya lo había
// asignado a OTRA tarea, no se pisa: se devuelve el motivo y la línea queda pendiente.
export async function bcAsignarTareaEnAlmacen(entryNo: number, jobNo: string, taskNo: string, cantidad: number): Promise<string | null> {
  const cid = await getCompanyId();
  const base = `${customRoot("inventory")}/companies(${cid})/warehouseQuantities`;
  const res = await bcFetch(`${base}?$filter=${encodeURIComponent(`ItemLedgerEntryNo eq ${Number(entryNo)}`)}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`BC no dejó leer la asignación del movimiento ${entryNo} (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const filas = (((await res.json())?.value ?? []) as any[]);
  const igual = (a: unknown, b: string) => String(a ?? "").trim().toUpperCase() === b.trim().toUpperCase();
  const otra = filas.find((f) => Number(f.quantity) > 0 && !(igual(f.JobNo, jobNo) && igual(f.JobTaskNo, taskNo)));
  if (otra) return `en BC ya estaba asignado a ${String(otra.JobNo ?? "")} · tarea ${String(otra.JobTaskNo ?? "")}`;
  const ya = filas.find((f) => igual(f.JobNo, jobNo) && igual(f.JobTaskNo, taskNo));
  if (ya) {
    if (Math.abs(Number(ya.quantity) - cantidad) < 1e-9) return null;
    const up = await bcFetch(`${base}(${ya.systemId})`, {
      method: "PATCH", cache: "no-store",
      headers: { "Content-Type": "application/json", "If-Match": String(ya["@odata.etag"] ?? "*") },
      body: JSON.stringify({ quantity: cantidad }),
    });
    if (!up.ok) throw new Error(`BC no dejó corregir la asignación del movimiento ${entryNo} (${up.status}): ${(await up.text()).slice(0, 200)}`);
    return null;
  }
  const alta = await bcFetch(base, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ItemLedgerEntryNo: Number(entryNo), JobNo: jobNo, JobTaskNo: taskNo, quantity: cantidad }),
  });
  if (!alta.ok) throw new Error(`BC no dejó asignar el movimiento ${entryNo} a ${jobNo} · tarea ${taskNo} (${alta.status}): ${(await alta.text()).slice(0, 200)}`);
  return null;
}

// `maquinaEnBc`: la máquina que quedó en el movimiento de proyecto, leída de lo que
// devuelve el codeunit (desde AdelanteAPI 1.2.40.0). undefined = BC no dijo nada.
export type ConsumoObraBc = { ok: boolean; mensaje: string; maquinaEnBc?: string };

// La versión de BC que lleva la máquina al consumo todavía no está publicada: la API
// de consumo no conoce el campo `machineNo` y BC contesta 400 con su nombre adentro.
export function faltaMaquinaEnConsumo(texto: string): boolean {
  return /machineNo/i.test(texto) && /(could not find|no se encontr|property|propiedad)/i.test(texto);
}
export const AVISO_FALTA_MAQUINA_EN_BC =
  "BC todavía no tiene la versión de la extensión que pone la máquina en el consumo (AdelanteAPI 1.2.40.0). " +
  "El repuesto quedó en el almacén sin liquidar; cuando esté publicada se liquida con su máquina desde «Reintentar liquidación»";

// Las máquinas que quedaron en los movimientos de proyecto, del JSON que devuelve el
// codeunit en `result` ([{itemNo, entryNo, …, machineNo}]). undefined si no se puede leer.
function maquinaDelResultado(result: unknown): string | undefined {
  try {
    const filas = JSON.parse(String(result ?? ""));
    if (!Array.isArray(filas) || !filas.length || !filas.some((f) => f && "machineNo" in f)) return undefined;
    return String(filas.find((f) => String(f?.machineNo ?? "").trim())?.machineNo ?? "").trim();
  } catch { return undefined; }
}

// Consume en la obra y su tarea los movimientos dados, con la operación de BC que usa
// Boletas (materialConsumptionOperations → codeunit "GJW Material Consumption"):
// diario de proyectos, Usage, aplicado al movimiento de compra. El cuerpo va en ESTE
// orden a propósito: el consumo corre al validar `executeConsumption`, así que todo lo
// demás (la fecha incluida) tiene que llegar antes. Mismas dos formas de llamarla que
// usa Digitación, las dos con la compañía explícita.
//
// `maquinaNo`: la máquina del repuesto (desde AdelanteAPI 1.2.40.0). Solo se manda si
// viene: Boletas y las obras no la usan, y así siguen funcionando con cualquier versión.
export async function bcConsumirEnObra(p: {
  entryNos: number[]; jobNo: string; jobTaskNo: string; documentNo: string; realizadoPor?: string; postingDate?: string; maquinaNo?: string;
}): Promise<ConsumoObraBc> {
  const cuerpo: Record<string, unknown> = {
    itemLedgerEntryNos: p.entryNos.join(","),
    jobNo: p.jobNo, jobTaskNo: p.jobTaskNo, documentNo: p.documentNo.slice(0, 20),
    realizadoPor: nombreRealizadoPor(p.realizadoPor),
  };
  if (/^\d{4}-\d{2}-\d{2}$/.test(p.postingDate ?? "")) cuerpo.postingDate = p.postingDate;
  const maquina = (p.maquinaNo ?? "").trim();
  if (maquina) cuerpo.machineNo = maquina;
  cuerpo.executeConsumption = true;
  const cid = await getCompanyId();
  const intentos = [
    `${customRoot("inventory")}/companies(${cid})/materialConsumptionOperations(1)`,
    `${customRoot("inventory")}/materialConsumptionOperations(1)?company-id=${encodeURIComponent(cid)}`,
  ];
  let ultimo = "";
  for (const url of intentos) {
    const res = await bcFetch(url, {
      method: "PATCH", cache: "no-store",
      headers: { "Content-Type": "application/json", "If-Match": "*" },
      body: JSON.stringify(cuerpo),
    });
    const texto = await res.text();
    if (maquina && res.status === 400 && faltaMaquinaEnConsumo(texto)) throw new Error(AVISO_FALTA_MAQUINA_EN_BC);
    if (res.status === 400 || res.status === 404) { ultimo = `${res.status}: ${texto.slice(0, 250)}`; continue; }
    if (!res.ok) throw new Error(`BC ${res.status} al liquidar: ${texto.slice(0, 250)}`);
    let d: any = {};
    try { d = JSON.parse(texto); } catch { /* sin cuerpo legible */ }
    if (d?.success === false) return { ok: false, mensaje: String(d?.result || d?.message || "BC no confirmó el consumo").replace(/^Error:\s*/, "") };
    return { ok: true, mensaje: String(d?.result ?? ""), maquinaEnBc: maquina ? maquinaDelResultado(d?.result) : undefined };
  }
  throw new Error(`BC no aceptó la operación de consumo (${ultimo})`);
}

// Crea una línea de Cargo de producto (Item Charge) en un pedido, vía el codeunit
// AdelantePO_AddChargeLine. La API ESTÁNDAR se traga la línea de cargo sin avisar,
// así que las líneas de cargo van SIEMPRE por acá (las de artículo siguen por la
// API estándar). Es idempotente por itemChargeNo (no duplica si se reintenta).
export async function bcAddChargeLine(orderNo: string, itemChargeNo: string, description: string, quantity: number, directUnitCost: number): Promise<string> {
  if (!orderNo) throw new Error("Falta el número de pedido para el cargo.");
  if (!itemChargeNo) throw new Error("Falta el tipo de cargo (itemChargeNo).");
  // Agregar una línea a un pedido LANZADO también exige reabrirlo: mismo camino.
  return (await bcPostear("AdelantePO_AddChargeLine", "add cargo", orderNo,
    { orderNo, itemChargeNo, description, quantity: quantity > 0 ? quantity : 1, directUnitCost })) || "Agregado";
}

// Sugerir/aplicar la asignación de los Cargos de producto de un pedido con un
// método (Amount|Weight|Volume|Equally), vía el codeunit AdelantePO_AssignItemCharges.
export async function bcAssignItemCharges(orderNo: string, metodo = "Amount"): Promise<string> {
  if (!orderNo) throw new Error("Falta el número de pedido para asignar cargos.");
  const cid = await getStdCompanyId();
  const url = `${odataRoot()}/AdelantePO_AssignItemCharges?company=${encodeURIComponent(cid)}`;
  const res = await bcFetch(url, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderNo, metodo }),
  });
  if (!res.ok) throw new Error(`BC asignar cargos ${res.status}: ${(await res.text()).slice(0, 250)}`);
  const d: any = await res.json().catch(() => ({}));
  return d?.value ?? "Asignado";
}

export type ReceiptLineRef = { documentNo: string; lineNo: number };

// Registra en BC un Cargo de producto (flete/transporte facturado por un TERCERO)
// contra líneas de recepciones YA REGISTRADAS. En un solo codeunit server-side
// (AdelantePO_PostChargeOnReceipts) hace todo el flujo de las capturas: crea un
// pedido de compra al proveedor del cargo con UNA sola línea "Cargo (Prod.)",
// "trae" las líneas de recepción indicadas, sugiere el reparto con `metodo`, fija
// el N.º de factura del proveedor y REGISTRA. Devuelve el nº de factura registrada.
export async function bcPostChargeOnReceipts(input: {
  chargeVendorNo: string;      // proveedor del cargo (transportista)
  vendorInvoiceNo: string;     // N.º factura proveedor (obligatorio para registrar)
  itemChargeNo?: string;       // tipo de cargo (Item Charge). Alias UI: chargeNo
  chargeNo?: string;
  chargeAmount?: number;       // importe TOTAL del cargo. Si no viene: precio × cantidad
  cantidad?: number;
  precio?: number;
  metodo?: string;             // Amount | Equally | Weight | Volume
  receiptLines: ReceiptLineRef[]; // líneas de recepción destino
  documentDate?: string;       // fecha de emisión (ISO yyyy-mm-dd) → Posting/Document Date. "" = hoy
  exento?: boolean;            // la factura del cargo va SIN IVA (0%): fija el grupo exento en la línea
  tarjeta?: { paymentMethodCode: string; dimCode: string; dimValueCode: string }; // cargo pagado con tarjeta
  // NOTA: currencyCode lo resuelve BC por el proveedor del cargo (no se envía).
}): Promise<string> {
  const itemChargeNo = (input.itemChargeNo ?? input.chargeNo ?? "").trim();
  const chargeAmount = importeDelCargo(input);
  if (!input.chargeVendorNo) throw new Error("Falta el proveedor del cargo.");
  if (!input.vendorInvoiceNo) throw new Error("Falta el N.º de factura del proveedor.");
  if (!itemChargeNo) throw new Error("Falta el tipo de cargo de producto.");
  if (!(chargeAmount > 0)) throw new Error("El importe del cargo debe ser mayor que 0.");
  // Solo las dos llaves que lee el codeunit: el body de la ruta también trae el
  // detalle de cada línea para el histórico, y eso no tiene que viajar a BC.
  const lines = (input.receiptLines ?? [])
    .filter((l) => l.documentNo && l.lineNo > 0)
    .map((l) => ({ documentNo: l.documentNo, lineNo: l.lineNo }));
  if (!lines.length) throw new Error("Seleccioná al menos una línea de recepción para asignar el cargo.");
  const cid = await getStdCompanyId();
  // Según lo que lleve el cargo va por una acción DISTINTA del codeunit: AL no tiene
  // parámetros opcionales —BC rechaza la llamada si falta o sobra uno—, así que cada
  // combinación es su propia acción:
  //   · con tarjeta (±exento) → …WithTarjeta (forma de pago + dimensión + IVA)
  //   · solo exento           → …WithVat (AdelanteAPI 1.2.24.0)
  //   · nada                  → la de siempre (sirve con cualquier versión)
  const tarjeta = input.tarjeta?.paymentMethodCode ? input.tarjeta : undefined;
  const accion = tarjeta ? "AdelantePO_PostChargeOnReceiptsWithTarjeta"
    : input.exento ? "AdelantePO_PostChargeOnReceiptsWithVat"
    : "AdelantePO_PostChargeOnReceipts";
  const url = `${odataRoot()}/${accion}?company=${encodeURIComponent(cid)}`;
  // El JSON mapea 1:1 a los parámetros del codeunit: NO agregar campos de más.
  const body: Record<string, unknown> = {
    chargeVendorNo: input.chargeVendorNo,
    itemChargeNo,
    chargeAmount,
    vendorInvoiceNo: input.vendorInvoiceNo,
    metodo: (input.metodo ?? "Amount"),
    receiptLinesJson: JSON.stringify(lines),
    postingDate: input.documentDate ?? "", // "" → BC usa la fecha del día (Today)
  };
  // Cargo EXENTO (p. ej. flete internacional sin IVA, como la factura 82120 de EASYBOX
  // → CFR-011984). Sin esto, BC le pone el 13% por defecto del Item Charge y la factura
  // queda MÁS CARA que el papel (14.076 → 15.905,88). Con el VAT Prod. Posting Group
  // exento, BC registra el cargo en 0%.
  //
  // PAGO CON TARJETA (Contabilidad): forma de pago + dimensión del encabezado, como
  // AdelantePO_SetTarjetaYDimension en las órdenes normales. Un flete de EasyBox puede
  // ser exento Y con tarjeta a la vez, así que …WithTarjeta también lleva el IVA
  // ("" = IVA normal). Requiere esa acción en BC; si no está, falla en BC (no se
  // registra mal, en silencio).
  if (tarjeta) {
    body.vatProdPostingGroup = input.exento ? grupoIvaExento() : "";
    body.paymentMethodCode = tarjeta.paymentMethodCode;
    body.dimCode = tarjeta.dimCode;
    body.dimValueCode = tarjeta.dimValueCode;
  } else if (input.exento) {
    body.vatProdPostingGroup = grupoIvaExento();
  }
  const res = await bcFetch(url, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`BC cargo sobre recibido ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const d: any = await res.json().catch(() => ({}));
  return d?.value ?? "Registrado";
}

// Base de un deep link a BC apuntando a una `page` con un `filtro` OData de la UI.
//
// NUNCA lanza: devuelve "" si no se puede resolver el entorno. Un deep link es una
// comodidad ("Abrir en BC"), y `mapOrden` lo arma para CADA orden con bcNo — cuando
// esto tiraba excepción, faltar una variable de BC no dejaba a la app sin el botón:
// reventaba el bootstrap entero y la pantalla salía SIN DATOS. Las llamadas de
// verdad a BC sí siguen fallando fuerte, que es donde hay que enterarse.
function bcDeepLink(page: number, filtro: string): string {
  let tenant: string, environment: string;
  try { ({ tenant, environment } = tenantYEntorno()); }
  catch (e) { console.warn("bcDeepLink: sin config de BC, se omite el link:", e); return ""; }
  const company = process.env.BC_COMPANY || "ADELANTE_DESARROLLOS_NUEVA";
  return `https://businesscentral.dynamics.com/${tenant}/${environment}?company=${encodeURIComponent(company)}&page=${page}&filter=${encodeURIComponent(filtro)}`;
}

// Deep link al Pedido de compra en BC (Purchase Orders, page 9307), por su N.º.
export function bcDeepLinkPedido(numero: string): string {
  return bcDeepLink(9307, `'No.' IS '${numero}'`);
}

// Deep link a las Facturas de compra REGISTRADAS de BC (Posted Purchase Invoices,
// page 146), filtradas por el N.º del pedido que las originó — para que Contabilidad
// vea contra cuál factura hacer la nota de crédito.
export function bcDeepLinkFacturaRegistrada(orderNo: string): string {
  return bcDeepLink(146, `'Order No.' IS '${orderNo}'`);
}

// Deep link a UNA factura registrada, por su PROPIO N.º (el CFR-… que devolvió BC al
// registrarla). Es el hermano del de arriba, y la diferencia importa: aquel abre
// "las facturas de este pedido" (lo que Contabilidad necesita para la nota de
// crédito, donde todavía se anda buscando cuál es), y este abre la que ya se está
// mirando en la lista. Misma página 146: el histórico de facturas registradas.
export function bcDeepLinkFacturaPorNo(facturaNo: string): string {
  return bcDeepLink(146, `'No.' IS '${facturaNo}'`);
}

// Deep link a una RECEPCIÓN registrada (CR-…), por su N.º (Posted Purchase Receipts,
// page 145): la recepción a la que se le asignó un cargo de tercero.
export function bcDeepLinkRecepcion(recepcionNo: string): string {
  return bcDeepLink(145, `'No.' IS '${recepcionNo}'`);
}

// Deep link a una factura de compra SIN registrar (borrador CF-…), por su N.º
// (Purchase Invoices, page 9308): para abrirla y borrarla cuando esa misma factura
// ya se registró por otro lado.
export function bcDeepLinkFacturaBorrador(facturaNo: string): string {
  return bcDeepLink(9308, `'No.' IS '${facturaNo}'`);
}

// ¿BC ya tiene esta factura de este proveedor? Busca en las facturas de compra (la
// API estándar trae juntos los borradores y las registradas) por proveedor + N.º de
// factura del proveedor, exacto, que es como lo compara BC al registrar. El N.º va
// en mayúscula porque BC lo guarda así (es un campo Code).
export async function bcFacturasConNumeroProveedor(vendorNo: string, facturaNo: string): Promise<FacturaMismoNumero[]> {
  const v = (vendorNo ?? "").trim();
  const f = (facturaNo ?? "").trim().toUpperCase();
  if (!v || !f) return [];
  const q = (s: string) => s.replace(/'/g, "''");
  const cid = await getStdCompanyId();
  const filtro = `vendorNumber eq '${q(v)}' and vendorInvoiceNumber eq '${q(f)}'`;
  const url = `${stdRoot()}/companies(${cid})/purchaseInvoices?$filter=${encodeURIComponent(filtro)}`
    + `&$select=number,status,postingDate,invoiceDate,currencyCode,totalAmountIncludingTax`;
  const res = await bcFetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`BC ${res.status} al buscar la factura ${f}: ${(await res.text()).slice(0, 200)}`);
  const d: any = await res.json();
  return (d.value ?? []).map((x: any): FacturaMismoNumero => {
    const numero = String(x.number ?? "").trim();
    const estado = String(x.status ?? "").trim();
    const url = tipoDeFacturaBc(estado) === "borrador" ? bcDeepLinkFacturaBorrador(numero) : bcDeepLinkFacturaPorNo(numero);
    return {
      numero, estado,
      total: Number(x.totalAmountIncludingTax) || 0,
      moneda: String(x.currencyCode ?? "").trim(),
      fecha: String(x.postingDate || x.invoiceDate || "").slice(0, 10),
      url: url || undefined,
    };
  });
}

function decodeJwt(token: string): any {
  try {
    const part = token.split(".")[1];
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(Buffer.from(pad, "base64").toString("utf8"));
  } catch { return null; }
}

export async function bcHealth() {
  const out: any = { configCompanyId: soloGuid(process.env.BC_COMPANY_ID) };
  // --- DIAGNÓSTICO: qué credenciales ve el worker en runtime ---
  out.diag = {
    envClientId: process.env.BC_CLIENT_ID ?? null,
    envTenant: process.env.BC_TENANT_ID ?? null,
    envSecretLen: (process.env.BC_CLIENT_SECRET ?? "").length,
    envBaseUrl: process.env.BC_BASE_URL ?? null,
    authority: `https://login.microsoftonline.com/${process.env.BC_TENANT_ID}/oauth2/v2.0/token`,
  };
  try {
    const tok = await getToken();
    const p = decodeJwt(tok) ?? {};
    out.diag.token = { appid: p.appid, tid: p.tid, aud: p.aud, ver: p.ver, iss: p.iss, roles: p.roles, app_displayname: p.app_displayname, idtyp: p.idtyp };
    // Probes discriminantes con el MISMO token, contra /companies de cada API.
    // - standard  : si 401 => BC no reconoce la app en el entorno (registro/consent/entorno).
    // - automation: confirma reconocimiento de la app a nivel automation.
    // - custom    : si standard OK pero este 401 => permiso del API 'adelante' o extensión no publicada.
    // Mismo resolutor que usa la app (no una copia con su propio default, que fue
    // justo lo que escondía el problema). Si la config está incompleta se REPORTA y
    // se saltan las sondas: este endpoint es el que uno abre precisamente cuando la
    // config está mal, así que no puede caerse por eso.
    let entorno: { tenant: string; environment: string } | null = null;
    try { entorno = tenantYEntorno(); }
    catch (e: any) { out.diag.entornoError = String(e?.message ?? e); }
    out.diag.environment = entorno?.environment ?? null;
    // Las sondas necesitan tenant+entorno. Sin ellos no se inventa ninguno: se
    // reporta en diag.entornoError y el resto del diagnóstico sigue igual.
    if (entorno) {
      const base = `https://api.businesscentral.dynamics.com/v2.0/${entorno.tenant}/${entorno.environment}`;
      const probe = async (label: string, url: string) => {
        try {
          const r = await fetch(url, { cache: "no-store", headers: { Authorization: `Bearer ${tok}`, Accept: "application/json" } });
          let bodyMsg: string | null = null;
          if (!r.ok) { try { bodyMsg = (await r.text()).slice(0, 200); } catch { /* noop */ } }
          return {
            label, status: r.status, ok: r.ok,
            wwwAuthenticate: r.headers.get("www-authenticate"),
            msDiagnostics: r.headers.get("ms-diagnostics"),
            requestId: r.headers.get("request-id") ?? r.headers.get("x-ms-request-id"),
            body: bodyMsg,
          };
        } catch (e: any) { return { label, error: String(e?.message ?? e) }; }
      };
      const cidGuid = soloGuid(process.env.BC_COMPANY_ID);
      // Compañías que ve la API ESTÁNDAR (su systemId puede diferir del de la custom).
      try {
        const rc = await fetch(`${base}/api/v2.0/companies`, { cache: "no-store", headers: { Authorization: `Bearer ${tok}`, Accept: "application/json" } });
        if (rc.ok) out.diag.stdCompanies = ((await rc.json()).value ?? []).map((c: any) => ({ id: c.id, name: c.name }));
      } catch { /* noop */ }
      const stdCid = out.diag.stdCompanies?.[0]?.id ?? cidGuid;
      out.diag.probes = await Promise.all([
        probe("standard", `${base}/api/v2.0/companies`),
        probe("automation", `${base}/api/microsoft/automation/v2.0/companies`),
        probe("custom-adelante", `${base}/api/adelante/inventory/v1.0/companies`),
        probe("custom-itemVariants", `${base}/api/adelante/inventory/v1.0/companies(${cidGuid})/itemVariants?$top=1`),
        probe("std-itemVariants(stdCid)", `${base}/api/v2.0/companies(${stdCid})/itemVariants?$top=1`),
      ]);
    }
  } catch (e: any) { out.diag.tokenError = String(e?.message ?? e); }
  try {
    out.diag.outboundIp = (await (await fetch("https://api.ipify.org")).text()).trim();
  } catch (e: any) { out.diag.ipError = String(e?.message ?? e); }
  try { out.companies = await bcCompanies(); } catch (e: any) { out.companiesError = String(e?.message ?? e); }
  try { out.companyIdUsado = await getCompanyId(); } catch (e: any) { out.companyError = String(e?.message ?? e); }
  try { out.items = (await bcItems()).length; out.ok = true; } catch (e: any) { out.itemsError = String(e?.message ?? e); out.ok = false; }
  try { out.obras = (await bcObras()).length; } catch (e: any) { out.obrasError = String(e?.message ?? e); }
  return out;
}

// ── LLEGÓ PERO NADIE LO FACTURÓ ──────────────────────────────────────────────
//
// Material que Bodega ya recibió y que sigue sin factura registrada en BC. Es plata
// que la contabilidad no ve y que el proveedor sí: al 22 sep 2026 son ₡8,8 millones
// en 42 líneas de 17 pedidos, la más nueva con 407 días.
//
// Dos cosas que se verificaron contra Production antes de escribir esto:
//
//  · El importe sale de `Amt. Rcd. Not Invoiced (LCY)` de la LÍNEA del pedido, que la
//    API estándar v2.0 NO expone. Sí lo expone el web service OData `purchaseDocumentLines`
//    (página Purchase Line), que ya estaba publicado y nadie usaba. De paso trae
//    `Shortcut Dimension 1 Code` en la línea —lleno en las 42—, así que el corte por
//    obra es exacto y no hay que deducirlo del encabezado.
//
//  · La ANTIGÜEDAD no se puede sacar de ahí: `Receipt No.` viene vacío en las 42
//    líneas (en un pedido ese campo solo se llena en documentos de factura). La fecha
//    sale de `postedReceiptLines` —la misma API custom que ya usa el cargo sobre
//    recepción— cruzando por `orderNo` + `orderLineNo`. Se cruza por LÍNEA y no por
//    pedido a propósito: con recepciones parciales, la fecha de una recepción no es la
//    de todas las líneas del pedido. El cruce casa 42 de 42.
// Material pedido con la fecha de entrega EN BLANCO en BC. Salió buscando el "vencido" y
// resultó que no se puede: de las 644 líneas con pendiente, NINGUNA tiene una fecha puesta
// por una persona —576 la traen igual a la fecha de la orden (el relleno automático de BC)
// y 68 la traen vacía—, así que no hay contra qué medir un atraso.
//
// Lo que sí se puede y es accionable son esas 68: ₡7,4 M de material en 40 órdenes de 23
// proveedores a los que nadie les preguntó cuándo entregan. El día que alguien empiece a
// llenar `Promised Receipt Date` al confirmar con el proveedor, esto se puede cambiar por
// el atraso de verdad.
//
// OJO al tocar esto: en BC la fecha vacía es `0001-01-01`, que es MENOR que hoy y
// DISTINTA de la fecha de la orden. Cualquier filtro por fecha tiene que descartarla
// explícitamente antes de comparar, o estas 68 líneas se cuelan como "atrasadas".
export type BcSinFecha = {
  total: number;
  lineas: number;
  ordenes: number;
  proveedores: number;
};

export type BcSinFacturar = {
  total: number;
  lineas: number;
  ordenes: number;
  proveedores: number;
  masViejoDias: number | null;
  // Franjas de antigüedad. Solo las que tienen algo: hoy TODO cae en "+30 días"
  // (el atraso más nuevo es de 407), y dos franjas en cero permanente hacen que una
  // tarjeta sana se lea como rota.
  tramos: { etiqueta: string; monto: number; lineas: number }[];
  obras: string[];
};

const DIA = 86_400_000;
const FECHA_VACIA = "0001-01-01";
const soloDia = (v: unknown) => String(v ?? "").slice(0, 10);

// Una página del web service OData `purchaseDocumentLines`, con paginación.
async function leerLineasDeCompra(filtro: string, select: string): Promise<any[]> {
  const empresa = await getCompanyName();
  let url: string | null = `${odataRoot()}/Company('${encodeURIComponent(empresa)}')/purchaseDocumentLines`
    + `?$filter=${encodeURIComponent(filtro)}&$select=${select}`;
  const out: any[] = [];
  let guard = 0;
  while (url && guard++ < 50) {
    const res = await bcFetch(url, { next: { revalidate: 300 } } as RequestInit);
    if (!res.ok) throw new Error(`BC ${res.status} en purchaseDocumentLines: ${(await res.text()).slice(0, 250)}`);
    const data: any = await res.json();
    out.push(...(data.value ?? []));
    url = data["@odata.nextLink"] ?? null;
  }
  return out;
}

export async function bcSinFechaDeEntrega(): Promise<BcSinFecha> {
  const lineas = await leerLineasDeCompra(
    "documentType eq 'Order' and outstandingAmountLcy gt 0",
    "documentNumber,buyFromVendorNumber,orderDate,expectedReceiptDate,promisedReceiptDate,outstandingAmountLcy",
  );
  // SIN FECHA = el campo está EN BLANCO (`0001-01-01`), en las dos fechas.
  //
  // La tentación era contar también las líneas cuya fecha esperada es igual a la de la
  // orden —son el relleno automático de BC, no una promesa de nadie—, pero eso son 576
  // de 644 y el total daba ₡176 M: otra vez el 100 % del pendiente, o sea una cifra roja
  // que repite el número de arriba y no señala nada. Estas 68 sí señalan: son las que ni
  // siquiera tienen el relleno, y son 40 órdenes de 23 proveedores a los que se les puede
  // ir a preguntar hoy.
  const enBlanco = (v: unknown) => { const d = soloDia(v); return !d || d === FECHA_VACIA; };
  const sinFecha = lineas.filter((l) => enBlanco(l.promisedReceiptDate) && enBlanco(l.expectedReceiptDate));
  return {
    total: sinFecha.reduce((s, l) => s + (Number(l.outstandingAmountLcy) || 0), 0),
    lineas: sinFecha.length,
    ordenes: new Set(sinFecha.map((l) => String(l.documentNumber ?? ""))).size,
    proveedores: new Set(sinFecha.map((l) => String(l.buyFromVendorNumber ?? ""))).size,
  };
}

export async function bcRecibidoSinFacturar(hoyISO: string): Promise<BcSinFacturar> {
  const lineas = await leerLineasDeCompra(
    "documentType eq 'Order' and amtRcdNotInvoicedLcy gt 0",
    "documentNumber,lineNumber,buyFromVendorNumber,amtRcdNotInvoicedLcy,shortcutDimension1Code",
  );

  const total = lineas.reduce((s, l) => s + (Number(l.amtRcdNotInvoicedLcy) || 0), 0);
  const ordenes = [...new Set(lineas.map((l) => String(l.documentNumber ?? "")).filter(Boolean))];
  const proveedores = new Set(lineas.map((l) => String(l.buyFromVendorNumber ?? "")).filter(Boolean));
  const obras = [...new Set(lineas.map((l) => String(l.shortcutDimension1Code ?? "").trim()).filter(Boolean))].sort();

  // La fecha de recepción, solo de esos pedidos. El filtro se arma con sus números en
  // vez de leer las recepciones enteras: son decenas de miles de líneas y acá hacen
  // falta 17 pedidos. El `or` se parte en tandas porque una URL con 200 cláusulas
  // rebota con 400 en BC.
  const fechaPorLinea = new Map<string, string>();
  for (let i = 0; i < ordenes.length; i += 20) {
    const tanda = ordenes.slice(i, i + 20);
    const f = encodeURIComponent(tanda.map((n) => `orderNo eq '${n.replace(/'/g, "''")}'`).join(" or "));
    let u: string | null = `${customRoot("purchasing")}/companies(${await getCompanyId()})/postedReceiptLines`
      + `?$filter=${f}&$select=orderNo,orderLineNo,postingDate`;
    let g2 = 0;
    while (u && g2++ < 50) {
      const res = await bcFetch(u, { next: { revalidate: 300 } } as RequestInit);
      if (!res.ok) throw new Error(`BC ${res.status} en postedReceiptLines: ${(await res.text()).slice(0, 250)}`);
      const data: any = await res.json();
      for (const r of data.value ?? []) {
        const fecha = soloDia(r.postingDate);
        // 0001-01-01 aparece en recepciones viejas; tomarla daría "hace 740 000 días".
        if (!fecha || fecha === FECHA_VACIA) continue;
        const clave = `${r.orderNo}|${r.orderLineNo}`;
        const previa = fechaPorLinea.get(clave);
        // La MÁS VIEJA de esa línea: si se recibió en dos tandas y solo una se facturó,
        // lo que sigue esperando es lo que llegó primero.
        if (!previa || fecha < previa) fechaPorLinea.set(clave, fecha);
      }
      u = data["@odata.nextLink"] ?? null;
    }
  }

  const hoy = Date.parse(soloDia(hoyISO));
  const edad = (l: any): number | null => {
    const f = fechaPorLinea.get(`${l.documentNumber}|${l.lineNumber}`);
    if (!f) return null;
    const d = Math.floor((hoy - Date.parse(f)) / DIA);
    return Number.isFinite(d) ? Math.max(0, d) : null;
  };

  const cubos = [
    { etiqueta: "0 a 15 días", tope: 15, monto: 0, lineas: 0 },
    { etiqueta: "16 a 30 días", tope: 30, monto: 0, lineas: 0 },
    { etiqueta: "más de 30 días", tope: Infinity, monto: 0, lineas: 0 },
    { etiqueta: "sin recepción registrada", tope: -1, monto: 0, lineas: 0 },
  ];
  let masViejoDias: number | null = null;
  for (const l of lineas) {
    const d = edad(l);
    const cubo = d === null ? cubos[3] : cubos.find((c) => c.tope >= d && c.tope >= 0)!;
    cubo.monto += Number(l.amtRcdNotInvoicedLcy) || 0;
    cubo.lineas += 1;
    if (d !== null && (masViejoDias === null || d > masViejoDias)) masViejoDias = d;
  }

  return {
    total,
    lineas: lineas.length,
    ordenes: ordenes.length,
    proveedores: proveedores.size,
    masViejoDias,
    tramos: cubos.filter((c) => c.lineas > 0).map(({ etiqueta, monto, lineas }) => ({ etiqueta, monto, lineas })),
    obras,
  };
}

// ---------------------------------------------------------------------------
// VIGILANCIA DE FACTURAS — lecturas en bruto para las señales de lib/vigilancia-facturas.ts
// ---------------------------------------------------------------------------
//
// Son dos listas completas (facturas de compra y proveedores) que la pantalla de
// Vigilancia cruza en memoria. Se traen enteras y no filtradas porque las señales son
// de conjunto: "este proveedor se calló" no se puede contestar mirando una factura.
//
// OJO con la paginación: `purchaseInvoices` NO devuelve `@odata.nextLink` cuando se le
// pasa `$top`, así que hay que ir con `$skip` a mano. Con nextLink se quedaba callado
// en la fila 500 y el reporte salía recortado sin avisar.

const VIG_PAGINA = 1000;
const VIG_PAGINAS_MAX = 30;   // 30.000 facturas: más que el año y medio que existe en BC

export type BcFacturaCompra = {
  numero: string; numeroProveedor: string; proveedorCodigo: string; proveedorNombre: string;
  fecha: string; total: number; moneda: string;
};

/** Facturas de compra de BC (registradas Y borradores) desde una fecha. */
export async function bcFacturasCompra(desde: string): Promise<BcFacturaCompra[]> {
  const cid = await getStdCompanyId();
  const filtro = encodeURIComponent(`invoiceDate ge ${desde}`);
  const campos = "number,vendorInvoiceNumber,vendorNumber,vendorName,invoiceDate,totalAmountIncludingTax,currencyCode";
  const out: BcFacturaCompra[] = [];
  for (let pagina = 0; pagina < VIG_PAGINAS_MAX; pagina++) {
    const url = `${stdRoot()}/companies(${cid})/purchaseInvoices?$filter=${filtro}` +
      `&$top=${VIG_PAGINA}&$skip=${pagina * VIG_PAGINA}&$orderby=invoiceDate&$select=${campos}`;
    const res = await bcFetch(url, { cache: "no-store" });
    if (!res.ok) throw new Error(`BC ${res.status} en purchaseInvoices: ${(await res.text()).slice(0, 250)}`);
    const data: any = await res.json();
    const filas: any[] = data.value ?? [];
    for (const f of filas) {
      out.push({
        numero: f.number ?? "",
        numeroProveedor: f.vendorInvoiceNumber ?? "",
        proveedorCodigo: f.vendorNumber ?? "",
        proveedorNombre: f.vendorName ?? "",
        fecha: f.invoiceDate ?? "",
        total: Number(f.totalAmountIncludingTax ?? 0) || 0,
        moneda: f.currencyCode ?? "CRC",
      });
    }
    if (filas.length < VIG_PAGINA) break;
  }
  return out;
}

export type BcLineaFacturaCompra = {
  numeroLinea: number;
  tipo: "articulo" | "recurso" | "activo_fijo" | "cargo" | "otro";
  /** El N.º de artículo, de cuenta o de recurso, según el tipo. */
  codigo: string;
  descripcion: string;
  unidad: string;
  cantidad: number;
  precioUnitario: number;
  descuento: number;
  impuesto: number;
  /** Lo que suma esa línea con impuesto — lo comparable contra el MontoTotalLinea del XML. */
  total: number;
};

export type BcFacturaCompraDetalle = BcFacturaCompra & {
  subtotal: number;
  impuesto: number;
  pedido: string;
  /** Deep link a ESA factura en BC. Se arma acá porque lleva tenant, entorno y
   *  empresa, que el navegador no conoce. */
  url: string;
  lineas: BcLineaFacturaCompra[];
};

/**
 * UNA factura de compra de BC con sus líneas, para ponerla al lado del comprobante
 * que mandó el proveedor.
 *
 * OJO con los importes de línea: en una factura REGISTRADA, `amountExcludingTax` y
 * `amountIncludingTax` vienen en CERO —solo tienen valor mientras el documento es
 * borrador— y lo que carga el monto de verdad son los campos `net*`. Medido contra
 * Production: en CFR-010253 la suma de `netAmountIncludingTax` da exactamente el
 * total del encabezado, y la de `amountIncludingTax` da cero. Tomar los primeros
 * dejaría la columna de BC en ceros justo en las facturas que interesa auditar.
 *
 * Es pariente de `bcLineasFacturaRegistrada`, que sirve a otra pregunta (cotejar una
 * ORDEN contra lo que se le registró, y por eso devuelve `LineaBc`, el formato de la
 * conciliación). Ésta devuelve lo que necesita la auditoría: importes e impuesto.
 */
export async function bcFacturaCompraConLineas(numeroFactura: string): Promise<BcFacturaCompraDetalle | null> {
  const no = (numeroFactura ?? "").trim();
  if (!no) return null;
  const cid = await getStdCompanyId();
  const url = `${stdRoot()}/companies(${cid})/purchaseInvoices`
    + `?$filter=${encodeURIComponent(`number eq '${odataStr(no)}'`)}&$top=1`
    + `&$expand=purchaseInvoiceLines`;
  const res = await bcFetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`BC ${res.status} en purchaseInvoices: ${(await res.text()).slice(0, 250)}`);
  const inv = ((await res.json())?.value ?? [])[0];
  if (!inv) return null;

  const lineas: BcLineaFacturaCompra[] = (inv.purchaseInvoiceLines ?? []).map((l: any, i: number) => {
    const cantidad = Number(l.quantity ?? 0) || 0;
    const neto = Number(l.netAmount ?? 0) || 0;
    const impuesto = Number(l.netTaxAmount ?? 0) || 0;
    return {
      numeroLinea: Number(l.sequence ?? 0) || (i + 1) * 10000,
      tipo: tipoLineaBc(l.lineType),
      codigo: String(l.lineObjectNumber ?? "").trim(),
      descripcion: String(l.description ?? "").trim(),
      unidad: String(l.unitOfMeasureCode ?? "").trim(),
      cantidad,
      precioUnitario: Number(l.unitCost ?? 0) || 0,
      descuento: Number(l.discountAmount ?? 0) || 0,
      impuesto,
      total: Number(l.netAmountIncludingTax ?? 0) || neto + impuesto,
    };
  });

  return {
    numero: inv.number ?? no,
    numeroProveedor: inv.vendorInvoiceNumber ?? "",
    proveedorCodigo: inv.vendorNumber ?? "",
    proveedorNombre: inv.vendorName ?? "",
    fecha: inv.invoiceDate ?? "",
    moneda: inv.currencyCode || "CRC",
    subtotal: Number(inv.totalAmountExcludingTax ?? 0) || 0,
    impuesto: Number(inv.totalTaxAmount ?? 0) || 0,
    total: Number(inv.totalAmountIncludingTax ?? 0) || 0,
    pedido: String(inv.orderNumber ?? "").trim(),
    url: bcDeepLinkFacturaPorNo(inv.number ?? no),
    lineas,
  };
}

// ── NOTAS DE CRÉDITO DE COMPRA: LO QUE DEJA UNA FACTURA EN CERO ─────────────────
//
// Una factura de BC anulada con una nota de crédito por el total sigue saliendo en
// `purchaseInvoices` como registrada, y el cotejo del correo le creía. Caso que lo
// destapó (nov 2026): una factura se registró con el N.º del proveedor equivocado,
// Contabilidad la anuló con una NC interna ("NCI-…"), y la Auditoría siguió diciendo
// que ese comprobante estaba registrado y descuadrado.
//
// Registradas = Open, Paid y Corrective (la que crea "Corregir"/"Cancelar" sobre una
// factura registrada). Draft e In Review son borradores y no anulan nada.
const NC_REGISTRADA = new Set(["Open", "Paid", "Corrective"]);

export type BcNotaCreditoCompra = {
  numero: string;
  /** El N.º que se digitó del documento del proveedor ("NC-…", o "NCI-…" si es interna). */
  numeroProveedor: string;
  fecha: string;
  total: number;
  moneda: string;
  /** La factura de compra a la que se aplicó (CFR-…), si se aplicó a una. */
  aplicaA: string;
};

const CAMPOS_NC = "number,vendorCreditMemoNumber,creditMemoDate,status,totalAmountIncludingTax,currencyCode,invoiceNumber";

const notaCredito = (c: any): BcNotaCreditoCompra => ({
  numero: c.number ?? "",
  numeroProveedor: c.vendorCreditMemoNumber ?? "",
  fecha: c.creditMemoDate ?? "",
  total: Number(c.totalAmountIncludingTax ?? 0) || 0,
  moneda: c.currencyCode || "CRC",
  aplicaA: String(c.invoiceNumber ?? "").trim(),
});

/** Notas de crédito de compra REGISTRADAS desde una fecha (los borradores no cuentan). */
export async function bcNotasCreditoCompra(desde: string): Promise<BcNotaCreditoCompra[]> {
  const cid = await getStdCompanyId();
  const filtro = encodeURIComponent(`creditMemoDate ge ${desde}`);
  const out: BcNotaCreditoCompra[] = [];
  for (let pagina = 0; pagina < VIG_PAGINAS_MAX; pagina++) {
    const url = `${stdRoot()}/companies(${cid})/purchaseCreditMemos?$filter=${filtro}` +
      `&$top=${VIG_PAGINA}&$skip=${pagina * VIG_PAGINA}&$orderby=creditMemoDate&$select=${CAMPOS_NC}`;
    const res = await bcFetch(url, { cache: "no-store" });
    if (!res.ok) throw new Error(`BC ${res.status} en purchaseCreditMemos: ${(await res.text()).slice(0, 250)}`);
    const filas: any[] = (await res.json())?.value ?? [];
    for (const c of filas) if (NC_REGISTRADA.has(c.status)) out.push(notaCredito(c));
    if (filas.length < VIG_PAGINA) break;
  }
  return out;
}

/** Las notas de crédito registradas que se aplicaron a ESA factura de compra. */
export async function bcNotasDeFactura(numeroFactura: string): Promise<BcNotaCreditoCompra[]> {
  const no = (numeroFactura ?? "").trim();
  if (!no) return [];
  const cid = await getStdCompanyId();
  const url = `${stdRoot()}/companies(${cid})/purchaseCreditMemos`
    + `?$filter=${encodeURIComponent(`invoiceNumber eq '${odataStr(no)}'`)}&$select=${CAMPOS_NC}`;
  const res = await bcFetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`BC ${res.status} en purchaseCreditMemos: ${(await res.text()).slice(0, 250)}`);
  const filas: any[] = (await res.json())?.value ?? [];
  return filas.filter((c) => NC_REGISTRADA.has(c.status)).map(notaCredito);
}

export type BcProveedorCedula = { codigo: string; nombre: string; cedula: string };

/**
 * Proveedores con su cédula. Aparte de `bcVendors` a propósito: aquella sirve para
 * ESCOGER proveedor al armar una orden (y por eso esconde los bloqueados y cachea el
 * último listado bueno); ésta es para AUDITAR el padrón, así que trae todo tal cual,
 * incluido lo bloqueado y lo que tiene la cédula vacía, que es justo lo que se busca.
 */
export async function bcProveedoresConCedula(): Promise<BcProveedorCedula[]> {
  const cid = await getStdCompanyId();
  const out: BcProveedorCedula[] = [];
  for (let pagina = 0; pagina < VIG_PAGINAS_MAX; pagina++) {
    const url = `${stdRoot()}/companies(${cid})/vendors?$top=${VIG_PAGINA}&$skip=${pagina * VIG_PAGINA}` +
      `&$select=number,displayName,taxRegistrationNumber`;
    const res = await bcFetch(url, { cache: "no-store" });
    if (!res.ok) throw new Error(`BC ${res.status} en vendors: ${(await res.text()).slice(0, 250)}`);
    const data: any = await res.json();
    const filas: any[] = data.value ?? [];
    for (const v of filas) {
      out.push({
        codigo: v.number ?? "",
        nombre: v.displayName ?? v.number ?? "",
        cedula: v.taxRegistrationNumber ?? "",
      });
    }
    if (filas.length < VIG_PAGINA) break;
  }
  return out.filter((p) => p.codigo);
}

/**
 * La ficha COMPLETA de cada proveedor, para la pantalla Proveedores (contacto,
 * cédula, condiciones de pago, saldo). Sale del web service OData
 * `Ficha_proveedor_Excel` y no de la API estándar porque esa no trae celular,
 * tipo de identificación, grupos contables ni lo vencido. Trae TODO, bloqueados
 * incluidos: es para consultar, no para escoger. Solo lectura; se cachea 10 min
 * (son ~850 fichas y BC tarda unos 3 s en darlas).
 */
export async function bcFichaProveedores(): Promise<ProveedorFicha[]> {
  const empresa = await getCompanyName();
  let url: string | null = `${odataRoot()}/Company('${encodeURIComponent(empresa)}')/Ficha_proveedor_Excel?$select=${CAMPOS_FICHA}`;
  const out: ProveedorFicha[] = [];
  let guard = 0;
  while (url && guard++ < 50) {
    const res = await bcFetch(url, { next: { revalidate: 600 } } as RequestInit);
    if (!res.ok) throw new Error(`BC ${res.status} en Ficha_proveedor_Excel: ${(await res.text()).slice(0, 250)}`);
    const data: any = await res.json();
    for (const r of data.value ?? []) out.push(fichaDeOdata(r));
    url = data["@odata.nextLink"] ?? null;
  }
  return out.filter((p) => p.codigo);
}

// ── TIPO DE CAMBIO: EL MISMO CON EL QUE BC CONTABILIZA ───────────────────────
//
// El Resumen sumaba solo la moneda que mandaba y declaraba el resto aparte
// ("quedan fuera 23 órdenes en USD y 1 en EURO"): un total al que le falta plata se
// lee igual que el total. Para juntarlas hace falta un tipo de cambio, y el único
// que no inventa nada es el de BC — el mismo con el que se registran las facturas,
// así que la app y los informes de allá dicen lo mismo.
//
// Va en COLONES POR UNIDAD (₡450 por US$), que es como se lee y como se convierte:
// monto × factor. En BC el par viaja como DOS números porque una moneda puede
// cotizarse por 100 unidades; `factorDeCambio` los junta en uno.
export function factorDeCambio(exchangeRateAmount?: number, relationalExchangeRateAmount?: number): number | null {
  const uni = Number(exchangeRateAmount);
  const crc = Number(relationalExchangeRateAmount);
  if (!Number.isFinite(uni) || !Number.isFinite(crc) || uni <= 0 || crc <= 0) return null;
  return crc / uni;
}

// El factor de cada moneda y DE QUÉ DÍA es. La fecha no es decoración: BC guarda una
// fila por día pero solo de las monedas que se mueven, y al 22/09/2026 el dólar está
// al día mientras que el EURO es del 15/07. Un tipo de cambio viejo no es un error
// —es el que BC usaría—, pero quien lee el número tiene que saberlo.
export type TipoCambio = { factor: Record<string, number>; fecha: Record<string, string> };

const TTL_TIPO_CAMBIO = 60 * 60 * 1000;
let cacheTipoCambio: { at: number; tc: TipoCambio } | null = null;
let tipoCambioEnVuelo: Promise<TipoCambio> | null = null;

export async function bcTipoCambio(): Promise<TipoCambio> {
  const frescura = cacheTipoCambio ? Date.now() - cacheTipoCambio.at : Infinity;
  if (frescura < TTL_TIPO_CAMBIO) return cacheTipoCambio!.tc;
  // Vencido: se sirve el viejo y se refresca por detrás, igual que el mapa de
  // unidades. El tipo de cambio de hace una hora no vale una pantalla esperando.
  if (cacheTipoCambio) { void cargarTipoCambio().catch(() => {}); return cacheTipoCambio.tc; }
  return cargarTipoCambio();
}

function cargarTipoCambio(): Promise<TipoCambio> {
  if (!tipoCambioEnVuelo) {
    tipoCambioEnVuelo = construirTipoCambio().finally(() => { tipoCambioEnVuelo = null; });
  }
  return tipoCambioEnVuelo;
}

async function construirTipoCambio(): Promise<TipoCambio> {
  const tc: TipoCambio = { factor: {}, fecha: {} };
  try {
    const cid = await getStdCompanyId();
    const hoy = new Date().toISOString().slice(0, 10);
    const resM = await bcFetch(`${stdRoot()}/companies(${cid})/currencies?$select=code&$top=50`, { cache: "no-store" });
    if (!resM.ok) throw new Error(`BC ${resM.status} al leer las monedas`);
    const monedas = (((await resM.json())?.value ?? []) as any[])
      .map((m) => String(m?.code ?? "").trim().toUpperCase()).filter(Boolean);
    // Una consulta por moneda —hoy son dos— pidiendo la ÚLTIMA fila con fecha de
    // inicio hasta hoy. Traer el rango entero y elegir acá sería más datos para lo
    // mismo, y con el EURO (que no cotiza todos los días) habría que adivinar el
    // ancho de la ventana.
    for (const code of monedas) {
      const filtro = encodeURIComponent(`currencyCode eq '${odataStr(code)}' and startingDate le ${hoy}`);
      const res = await bcFetch(
        `${stdRoot()}/companies(${cid})/currencyExchangeRates?$filter=${filtro}&$orderby=startingDate desc&$top=1`
        + `&$select=currencyCode,startingDate,exchangeRateAmount,relationalExchangeRateAmount`,
        { cache: "no-store" });
      if (!res.ok) continue;
      const fila = (((await res.json())?.value ?? []) as any[])[0];
      const f = factorDeCambio(fila?.exchangeRateAmount, fila?.relationalExchangeRateAmount);
      if (f == null) continue;
      tc.factor[code] = f;
      tc.fecha[code] = String(fila?.startingDate ?? "").slice(0, 10);
    }
    cacheTipoCambio = { at: Date.now(), tc };
    return tc;
  } catch {
    // Sin BC se devuelve lo último bueno, o vacío: el Resumen vuelve a dejar esas
    // órdenes afuera y lo dice, que es exactamente lo que hacía antes.
    return cacheTipoCambio?.tc ?? tc;
  }
}
