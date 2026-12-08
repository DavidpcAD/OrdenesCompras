import { getAuthPool, getPool, pedir, pedirTx, sql } from "./db.ts";
import { bcDeepLinkPedido, bcDeepLinkFacturaRegistrada, bcDeepLinkFacturaPorNo, bcDeepLinkFacturaBorrador, bcDeepLinkRecepcion, bcUnidadesDeCompra, sanearObrasDeLineas } from "./bc.ts";
import { unidadCorregida, codigoDeItem } from "./unidad.ts";
import { componerNotaRevision, DETALLE_EN_REVISION, detalleJuntaRecepciones, detalleNoLlego, etiquetaInterna, esTipoDevolucion, esTipoEdicion, juntarLineasDeRecepcion, leerNotaRevision, MARCA_DESDE_REVISION, MOV_RECEPCION_JUNTADA, MOV_RECEPCION_NO_LLEGO, motivoRestoDeFactura, ordenDeDetalleDevolucion, partirRecepcionPorFactura, repartirTotalRecepcion, type CantidadFacturada } from "./helpers.ts";
import { resumirCambiosDeLineas } from "./cambios-orden.ts";
import { MOV_PRECIO_CORREGIDO } from "./corregir-precio.ts";
import { componerNotaCierre, detalleDeCierre, lineaCancelada, motivoObligatorio, quitarNotaCierre } from "./cierre-solicitud.ts";
import { envioDeSello, leerSello, MOV_DESHECHO, MOV_ENVIADA, MOV_PDF, SELLO_SEP, type Sello } from "./envio-proveedor.ts";
import { MARCA_CORRECCION_INGENIERO } from "./aprobacion-automatica.ts";
import type { UnidadCompraItem } from "./bc.ts";
import type { DevolucionSolicitud, EnvioARevision, FacturadaDesdeRevision, Orden, OrdenLinea, Pedido, PedidoLinea, Prioridad, Recepcion, RecepcionFoto, RecepcionLinea, Role, NotaCreditoLinea, CargoRecibidoHist, LineaCargoHist } from "./types.ts";

/* ============================================================================
   Capa de acceso a datos (SQL Server) para Compras Adelante.
   Mapea las tablas PedidoCompra/Det, OrdenCompra/Det, RecepcionCompra/Det y
   Movimiento a los tipos de la app.
   Nota: `estado` en la app es un código; en SQL es idEstado (FK a Estado.nombre).
   Se mantiene un diccionario código <-> nombre y se resuelve idEstado contra
   el catálogo Estado (creando los que falten).
   ============================================================================ */

const NOMBRE_POR_CODIGO: Record<string, string> = {
  // pedido
  borrador: "Borrador", aprobado: "Aprobado", en_orden: "En orden", cerrado: "Cerrado", devuelto: "Devuelto",
  // orden
  abierto: "Abierto", pendiente_aprobacion: "Pendiente de aprobación", rechazado: "Rechazado", lanzado: "Lanzado", completado: "Completado",
};
const CODIGO_POR_NOMBRE: Record<string, string> = Object.fromEntries(
  Object.entries(NOMBRE_POR_CODIGO).map(([c, n]) => [n, c])
);
// Normaliza un nombre de estado (sin acentos, sin espacios extra, minúsculas) para
// tolerar cómo lo escriba otra app en la MISMA dbo.Estado (p. ej. Producción):
// "Aprobado" / "aprobado" / "APROBADO" / "En Orden" / "En orden" → mismo código.
const DIACRITICOS = new RegExp("[\u0300-\u036f]", "g");
const norm = (s: string) => (s ?? "").normalize("NFD").replace(DIACRITICOS, "").trim().toLowerCase();
const CODIGO_POR_NOMBRE_NORM: Record<string, string> = Object.fromEntries(
  Object.entries(NOMBRE_POR_CODIGO).map(([c, n]) => [norm(n), c])
);

let estadoNombreToId: Map<string, number> | null = null;
let estadoIdToNombre: Map<number, string> | null = null;

async function ensureEstados() {
  if (estadoNombreToId) return;
  const pool = await getPool();
  // crear los nombres que falten.
  // OJO: la tabla dbo.Estado es compartida con boletas: la columna del nombre
  // se llama `estado` (no `nombre`), y `creadoPor`/`fechaCreacion` son NOT NULL.
  for (const nombre of new Set(Object.values(NOMBRE_POR_CODIGO))) {
    await pedir(pool).input("n", sql.NVarChar(50), nombre).query(
      "IF NOT EXISTS (SELECT 1 FROM dbo.Estado WHERE estado=@n AND modulo='Compras') " +
      "INSERT dbo.Estado(estado,modulo,fechaCreacion,creadoPor) VALUES(@n,'Compras',SYSUTCDATETIME(),'sistema')"
    );
  }
  // ESCRITURA (nombre→id): solo módulo Compras, para no agarrar un id de boletas.
  const rC = await pedir(pool).query("SELECT idEstado, estado FROM dbo.Estado WHERE modulo='Compras'");
  estadoNombreToId = new Map();
  for (const row of rC.recordset) estadoNombreToId.set(row.estado, row.idEstado);
  // LECTURA (id→nombre): TODOS los módulos. Así un pedido cuyo idEstado lo escribió
  // otra app (p. ej. Producción, aunque el estado viva en otro módulo) igual resuelve
  // su nombre real y NO cae por defecto a "borrador" (que lo escondería).
  const rAll = await pedir(pool).query("SELECT idEstado, estado FROM dbo.Estado");
  estadoIdToNombre = new Map();
  for (const row of rAll.recordset) estadoIdToNombre.set(row.idEstado, row.estado);
}

async function idDeEstado(codigo?: string): Promise<number | null> {
  if (!codigo) return null;
  await ensureEstados();
  const nombre = NOMBRE_POR_CODIGO[codigo] ?? codigo;
  return estadoNombreToId!.get(nombre) ?? null;
}
// Agrupa las filas de detalle por su FK de cabecera en un solo pase. Antes cada
// cabecera hacía un .filter() sobre TODAS las líneas (cabeceras × líneas): con
// cientos de órdenes eso escala mal, y esto se ejecuta en cada bootstrap.
function porCabecera<T extends Record<string, any>>(filas: T[], fk: string): Map<number, T[]> {
  const m = new Map<number, T[]>();
  for (const f of filas) {
    const k = f[fk] as number;
    const arr = m.get(k);
    if (arr) arr.push(f); else m.set(k, [f]);
  }
  return m;
}

// ── CARGA POR LOTES ──────────────────────────────────────────────────────────
// La carga inicial traía TODA la historia de un solo viaje: solicitudes, órdenes y
// recepciones con sus líneas. Con 787 órdenes eso es ~1,2 MB y entre 1 y 3 segundos
// de base, y la pantalla no muestra una fila hasta que llega el último byte. Crece
// para siempre: cada mes la app arranca más lenta para todos.
//
// Un LOTE es "los N más nuevos por debajo de este id". El cliente pide el primero,
// lo pinta, y sigue pidiendo hacia atrás hasta que no queda nada. Se pagina por id y
// no por fecha porque el id ya es el orden en que las pantallas muestran todo
// (ORDER BY id DESC) y no depende de que una fecha esté bien puesta.
export type Lote = { antesDeId?: number | null; limite?: number | null };

// El TOP y el "más viejo que el cursor" de una consulta por lotes, con sus inputs.
// Devuelve también `atar` para que el llamador no pueda olvidarse de los parámetros:
// un TOP (@lim) sin atar @lim no es una consulta lenta, es un error en vuelo.
function clausulasLote(lote: Lote | undefined, columnaId: string) {
  const limite = lote?.limite && lote.limite > 0 ? Math.floor(lote.limite) : null;
  const antes = lote?.antesDeId && lote.antesDeId > 0 ? Math.floor(lote.antesDeId) : null;
  return {
    top: limite ? "TOP (@lim)" : "",
    filtro: antes ? ` AND ${columnaId} < @antes` : "",
    atar(req: sql.Request) {
      if (limite) req.input("lim", sql.Int, limite);
      if (antes) req.input("antes", sql.Int, antes);
      return req;
    },
  };
}

// El rango de ids que trajo el lote. Sirve para acotar el DETALLE y las consultas
// auxiliares sin mandarle 200 ids a SQL: como la página son los N vivos más nuevos
// por debajo del cursor —o sea, contiguos en el orden—, TODO id vivo entre el mínimo
// y el máximo está en la página. El BETWEEN es exacto, no una aproximación.
// Sin lote (carga completa) el rango es la tabla entera y el BETWEEN no filtra nada.
export type RangoIds = { min: number; max: number };
function rangoDeIds(filas: Array<Record<string, any>>, columna: string): RangoIds | null {
  if (!filas.length) return null;
  let min = Infinity, max = -Infinity;
  for (const f of filas) {
    const v = Number(f[columna]);
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { min, max };
}

// Filtro BETWEEN para una consulta auxiliar (los movimientos, las fotos). Sin rango
// devuelve "" y la consulta queda igual que siempre.
function filtroRango(req: sql.Request, rango: RangoIds | undefined | null, columna: string): string {
  if (!rango) return "";
  req.input("rmin", sql.Int, rango.min).input("rmax", sql.Int, rango.max);
  return ` AND ${columna} BETWEEN @rmin AND @rmax`;
}

// Cuántos hay en total, para poder decir "600 de 787" mientras se cargan los lotes.
// Son tres COUNT con el mismo filtro que las listas: el índice los resuelve sin
// tocar las líneas, que es donde está el peso.
export async function contarVivos(): Promise<{ pedidos: number; ordenes: number; recepciones: number }> {
  const pool = await getPool();
  const r = await pedir(pool).query(`
    SELECT
      (SELECT COUNT(*) FROM dbo.PedidoCompra    WHERE esEliminada = 0) AS pedidos,
      (SELECT COUNT(*) FROM dbo.OrdenCompra     WHERE esEliminada = 0) AS ordenes,
      (SELECT COUNT(*) FROM dbo.RecepcionCompra WHERE esEliminada = 0) AS recepciones`);
  const x = r.recordset[0] ?? {};
  return { pedidos: Number(x.pedidos ?? 0), ordenes: Number(x.ordenes ?? 0), recepciones: Number(x.recepciones ?? 0) };
}

function codigoDeId(id: number | null): string | undefined {
  if (id == null || !estadoIdToNombre) return undefined;
  const nombre = estadoIdToNombre.get(id);
  if (!nombre) return undefined;
  // Exacto → normalizado (tolera mayúsculas/acentos de otra app) → nombre crudo.
  return CODIGO_POR_NOMBRE[nombre] ?? CODIGO_POR_NOMBRE_NORM[norm(nombre)] ?? nombre;
}

// ----------------------------------------------------------------- health
export async function health() {
  const pool = await getPool();
  const r = await pedir(pool).query(`
    SELECT
      (SELECT COUNT(*) FROM dbo.PedidoCompra)     AS pedidos,
      (SELECT COUNT(*) FROM dbo.OrdenCompra)      AS ordenes,
      (SELECT COUNT(*) FROM dbo.RecepcionCompra)  AS recepciones,
      (SELECT COUNT(*) FROM dbo.Movimiento)       AS movimientos`);
  return { ok: true, ...r.recordset[0] };
}

// ----------------------------------------------------------------- PEDIDOS

// DEVOLUCIONES de solicitudes, reconstruidas del log de movimientos.
//
// `dbo.PedidoCompraDet.idEstado` dice si una línea está devuelta AHORA, pero se borra
// cuando el ingeniero la corrige: después de eso no queda rastro de que hubo una
// devolución y la solicitud simplemente DESAPARECÍA de la bandeja de Devoluciones —
// la única forma de enterarse de que ya la habían arreglado era acordarse de ella.
//
// El log sí lo guarda: el movimiento "devuelto" (con el motivo y las líneas, lo
// escribe esta app) y la EDICIÓN posterior del ingeniero, que la app de Producción
// escribe en la misma bitácora. Comparando las dos fechas se sabe si ya la corrigió.
//
// Son dos consultas chicas: las devoluciones son pocas en toda la vida de la base, y
// las ediciones se piden SOLO de esas solicitudes.
const isoFecha = (f: any): string => (typeof f?.toISOString === "function" ? f.toISOString() : String(f ?? ""));

async function devolucionesDeSolicitudes(rango?: RangoIds | null): Promise<Map<string, DevolucionSolicitud>> {
  const out = new Map<string, DevolucionSolicitud>();
  try {
    const pool = await getPool();
    // 1) La devolución más reciente de cada solicitud. El LIKE va ANCHO ('%dev%') y
    //    quién es devolución lo decide `esTipoDevolucion`: filtrar por '%devol%' no
    //    encuentra "devuelto" —el tipo que escribe esta app— y la bandeja salía
    //    vacía con la devolución sentada en la tabla.
    const devReq = pedir(pool);
    const devRango = filtroRango(devReq, rango, "idEntidad");
    const dev = await devReq.query(
      `SELECT idEntidad, tipoMovimiento, fecha, detalle, usuario FROM dbo.Movimiento
        WHERE entidad='pedido' AND tipoMovimiento LIKE '%dev%'${devRango}
        ORDER BY fecha DESC, idMovimiento DESC`
    );
    for (const m of dev.recordset) {
      if (!esTipoDevolucion(m.tipoMovimiento)) continue;
      const key = String(m.idEntidad);
      if (out.has(key)) continue;              // la primera es la más reciente
      const detalle = String(m.detalle ?? "");
      const motivo = (detalle.split(/·\s*Motivo:\s*/i)[1] ?? "").trim();
      const lineas = (detalle.match(/l[íi]nea\(s\):\s*([^·]*)/i)?.[1] ?? "").trim();
      out.set(key, {
        fecha: isoFecha(m.fecha),
        motivo: motivo || undefined,
        lineas: lineas || undefined,
        usuario: m.usuario ?? undefined,
        // De qué ORDEN salió el material. Ya venía escrito en el detalle desde que
        // existe la devolución por línea ("Devuelta desde la orden CP-005337", lo pone
        // `devolverLineasDeOrden`), pero nadie lo leía: se perdía el único dato que
        // dice a qué orden hay que volver cuando el ingeniero corrige. Se lee del
        // texto y no de una columna nueva a propósito: así funciona RETROACTIVO para
        // las devoluciones que ya pasaron.
        orden: ordenDeDetalleDevolucion(detalle),
      });
    }
    if (!out.size) return out;

    // 2) ¿La editaron DESPUÉS? Esa es la señal de que el ingeniero ya la corrigió.
    //    Mismo criterio que arriba: SQL ancho, decisión en `esTipoEdicion`.
    const ids = [...out.keys()].map(Number).filter(Number.isFinite);
    const req = pedir(pool);
    let filtroIds = "";
    if (ids.length <= 500) {
      const params = ids.map((id, i) => { req.input(`p${i}`, sql.Int, id); return `@p${i}`; });
      filtroIds = ` AND idEntidad IN (${params.join(",")})`;
    }
    const ed = await req.query(
      `SELECT idEntidad, tipoMovimiento, fecha, usuario, rol FROM dbo.Movimiento
        WHERE entidad='pedido'${filtroIds}
          AND (tipoMovimiento LIKE '%edit%' OR tipoMovimiento LIKE '%edic%' OR tipoMovimiento LIKE '%modific%')
        ORDER BY fecha DESC, idMovimiento DESC`
    );
    const vistos = new Set<string>();
    for (const m of ed.recordset) {
      if (!esTipoEdicion(m.tipoMovimiento)) continue;
      const key = String(m.idEntidad);
      if (vistos.has(key)) continue;           // la primera es la edición más reciente
      vistos.add(key);
      const d = out.get(key);
      if (!d) continue;
      const fecha = isoFecha(m.fecha);
      // Solo cuenta si es POSTERIOR a la devolución: las ediciones de antes son de
      // cuando la solicitud se estaba armando.
      if (fecha > d.fecha) d.corregida = { fecha, usuario: m.usuario ?? undefined, rol: m.rol ?? undefined };
    }
  } catch (e) {
    // Sin bitácora las solicitudes quedan sin dato de devolución (la pantalla no se
    // cae). Pero se LOGUEA: este catch en silencio fue lo que hizo que un filtro mal
    // escrito pasara por "no hay devoluciones" en vez de por un error.
    console.warn("devoluciones de solicitudes (bitácora)", e);
  }
  return out;
}

// PARALELO_TRAS_ENCABEZADO. Las tres listas del bootstrap (solicitudes, órdenes,
// recepciones) leen primero el encabezado —de ahí sale el rango de ids del lote— y
// después todo lo demás: líneas, unidades de compra, bitácora, fotos. Eso "demás" no
// depende entre sí, pero iba en fila: cuatro viajes seguidos a la base, que en
// producción (la app en East US 2, la base en South Central US) se sumaban en cada
// rearmado. Y el rearmado no es solo el refresco de fondo: cada guardar, aprobar o
// recibir espera uno completo antes de soltar el botón (ver lib/store.tsx). Medido
// el 8 dic 2026: 2,2–2,9 s por rearmado en producción con 5,8 MB de historia.
// Ahora es encabezado → todo lo demás JUNTO. Lo que se lee es lo mismo.
export async function listPedidos(lote?: Lote): Promise<Pedido[]> {
  await ensureEstados();
  const pool = await getPool();
  const cl = clausulasLote(lote, "idPedidoCompra");
  const h = await cl.atar(pedir(pool)).query(
    `SELECT ${cl.top} * FROM dbo.PedidoCompra WHERE esEliminada = 0${cl.filtro} ORDER BY idPedidoCompra DESC`);
  const rango = rangoDeIds(h.recordset, "idPedidoCompra");
  if (!rango) return [];
  // Solo las líneas de solicitudes VIVAS, y solo las de ESTE lote. El encabezado de
  // arriba ya filtra las eliminadas, pero el detalle se traía entero: esas líneas
  // viajaban desde SQL, se agrupaban en memoria y se tiraban sin que nadie las leyera.
  const dReq = pedir(pool);
  const dRango = filtroRango(dReq, rango, "det.idPedidoCompra");
  // Las líneas, las unidades y las devoluciones dependen solo del encabezado: salen
  // JUNTAS (ver PARALELO_TRAS_ENCABEZADO).
  const [d, unidades, devoluciones] = await Promise.all([
    dReq.query(`SELECT * FROM dbo.PedidoCompraDet det
      WHERE EXISTS (SELECT 1 FROM dbo.PedidoCompra p
                    WHERE p.idPedidoCompra = det.idPedidoCompra AND p.esEliminada = 0)${dRango}
      ORDER BY idPedidoCompraDet`),
    mapaUnidades(),
    devolucionesDeSolicitudes(rango),
  ]);
  const porPedido = porCabecera(d.recordset, "idPedidoCompra");
  return h.recordset.map((p) => mapPedido(p, porPedido.get(p.idPedidoCompra) ?? [], unidades, devoluciones));
}

export async function getPedido(id: number): Promise<Pedido | null> {
  await ensureEstados();
  const pool = await getPool();
  const h = await pedir(pool).input("id", sql.Int, id).query("SELECT * FROM dbo.PedidoCompra WHERE idPedidoCompra=@id");
  if (!h.recordset.length) return null;
  const d = await pedir(pool).input("id", sql.Int, id).query("SELECT * FROM dbo.PedidoCompraDet WHERE idPedidoCompra=@id ORDER BY idPedidoCompraDet");
  const [unidades, devoluciones] = await Promise.all([mapaUnidades(), devolucionesDeSolicitudes()]);
  return mapPedido(h.recordset[0], d.recordset, unidades, devoluciones);
}

// Unidades de compra de BC, una sola vez por request. Si BC no responde devuelve
// {} y cada línea se queda con la unidad que tiene guardada.
//
// Por qué se corrige al LEER y no solo al escribir: las solicitudes las crea la app
// de Producción, que copia la unidad BASE del catálogo. Cuando esa línea llega a
// Proveeduría ya viene con "GR" aunque el material se compre por ESTAÑON, y es acá
// donde se decide qué se le pide al proveedor. `unidadCorregida` solo cambia la
// unidad cuando la guardada es exactamente la base (o sea, la heredada por defecto).
async function mapaUnidades(): Promise<Record<string, UnidadCompraItem>> {
  try { return await bcUnidadesDeCompra(); } catch { return {}; }
}

// `tipoLinea` es texto libre en SQL (nvarchar(30)) y lo escriben DOS apps, así que
// no se puede confiar en que traiga exactamente uno de los cuatro valores. Lo que no
// se reconoce cae en "articulo", que es lo que eran todas las líneas antes de que
// existiera la columna.
function tipoLineaDeSql(t: unknown): OrdenLinea["tipo"] {
  const v = String(t ?? "").trim().toLowerCase().replace(/[\s-]/g, "_");
  if (v === "cargo") return "cargo";
  if (v === "recurso") return "recurso";
  if (v === "activo_fijo" || v === "activofijo") return "activo_fijo";
  return "articulo";
}

function unidadLinea(itemNo: string, guardada: string, mapa: Record<string, UnidadCompraItem>) {
  const u = mapa[itemNo];
  const unidad = unidadCorregida(guardada, u);
  // El factor del catálogo dice cuántas unidades base trae la unidad de COMPRA
  // (1 EST = 255.000 GR). Desde que se puede elegir con qué unidad se compra, la
  // línea puede estar en otra (LT, TANQUETA…) y ese factor ya no la describe: se
  // manda solo cuando la unidad de la línea ES la de compra. Sin factor no se
  // muestra equivalencia, que es mejor que mostrar la de otra unidad.
  const norm = (x?: string) => (x ?? "").trim().toUpperCase();
  return {
    unidad,
    unidadBase: u?.base || undefined,
    factorCompra: norm(unidad) === norm(u?.compra) ? u?.factor : undefined,
  };
}

function mapPedido(
  p: any, lineas: any[],
  unidades: Record<string, UnidadCompraItem> = {},
  devoluciones: Map<string, DevolucionSolicitud> = new Map(),
): Pedido {
  // La solicitud ARCHIVADA: su saldo sin ordenar se dio de baja. Se calcula una vez
  // acá porque cada línea lo necesita (ver `cerrada` abajo).
  const cerrado = codigoDeId(p.idEstado) === "cerrado";
  return {
    id: String(p.idPedidoCompra), numero: p.pedidoNo ?? "",
    tipoSolicitud: (p.tipoSolicitud ?? "material") as Pedido["tipoSolicitud"],
    obraCodigo: p.obra ?? undefined, obraNombre: p.proyecto ?? undefined,
    maquinaNo: p.maquinaNo ?? undefined, maquinaNombre: undefined,
    solicitante: p.solicitante ?? "", fecha: (p.fechaCreacion?.toISOString?.() ?? "").slice(0, 10),
    estado: (codigoDeId(p.idEstado) ?? "borrador") as Pedido["estado"],
    prioridad: (p.prioridad ?? "normal") as Pedido["prioridad"], notas: p.notaCreador ?? undefined,
    idClasificacion: p.idClasificacion ?? null,
    // Devolución + si el ingeniero ya la corrigió (sale de la bitácora, ver
    // devolucionesDeSolicitudes). Sin esto, una solicitud corregida no se distingue
    // de una que nunca se devolvió.
    devolucion: devoluciones.get(String(p.idPedidoCompra)),
    lineas: lineas.map((l): PedidoLinea => ({
      id: String(l.idPedidoCompraDet), articuloId: l.itemNo ?? "", descripcion: l.descripcion ?? "",
      cantidad: Number(l.quantitySolicitado ?? 0),
      ...unidadLinea(l.itemNo ?? "", l.unitOfMeasureCode ?? "", unidades),
      almacen: l.locationCode ?? "", variantCode: l.variantCode ?? undefined,
      // Obra y tarea de la SOLICITUD. Las escribe Ingeniería desde la app de
      // Producción y acá solo se leen para arrastrarlas a la orden. Los nombres de
      // columna son los de ESA app (verificados en su repo): `obra`, no `jobNo`.
      // La tarea es la que marca el CONSUMO DIRECTO (ver esConsumoDirecto).
      proyecto: l.obra ?? undefined, taskNo: l.taskNo ?? undefined, taskDescr: l.taskDescr ?? undefined,
      cantidadOrdenada: Number(l.quantityOrdenado ?? 0), notas: l.notaCreador ?? undefined,
      // Devolución POR LÍNEA: vive en dbo.PedidoCompraDet.idEstado (la columna ya
      // existía sin usarse). Así Proveeduría devuelve una línea suelta sin tumbar
      // el pedido entero, que es lo único que se podía hacer antes.
      devuelta: codigoDeId(l.idEstado) === "devuelto" || undefined,
      // Cancelada por el CIERRE de la solicitud. Es lo único de este feature que se
      // DERIVA en vez de leerse: el `updatePedido` de la app de Producción borra y
      // reinserta las líneas sin ordenar cada vez que el ingeniero edita, y son
      // justo estas, así que una marca en dbo.PedidoCompraDet.idEstado se borraría
      // sola en silencio. El encabezado, en cambio, ellos no lo tocan.
      // Ver lib/cierre-solicitud.ts.
      cerrada: lineaCancelada(cerrado, Number(l.quantitySolicitado ?? 0), Number(l.quantityOrdenado ?? 0)) || undefined,
    })),
  };
}

export interface NewPedidoDB {
  tipoSolicitud: string; obra?: string; obraNombre?: string; maquinaNo?: string;
  idClasificacion?: number | null;
  solicitante: string; prioridad: string; notas?: string; usuario: string; rol: Role;
  lineas: { itemNo: string; descripcion: string; cantidad: number; unidad: string; almacen: string; variantCode?: string }[];
}

export async function createPedido(input: NewPedidoDB): Promise<number> {
  const pool = await getPool();
  const idBorrador = await idDeEstado("borrador");
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    // número correlativo PED-000xxx
    const max = await pedirTx(tx).query(
      "SELECT MAX(CAST(SUBSTRING(pedidoNo,5,20) AS INT)) AS m FROM dbo.PedidoCompra WHERE pedidoNo LIKE 'PED-%'"
    );
    const numero = "PED-" + String((max.recordset[0].m ?? 0) + 1).padStart(6, "0");
    const ins = await pedirTx(tx)
      .input("idEstado", sql.Int, idBorrador)
      .input("pedidoNo", sql.NVarChar(50), numero)
      .input("tipoSolicitud", sql.NVarChar(15), input.tipoSolicitud)
      .input("obra", sql.NVarChar(50), input.obra ?? null)
      .input("maquinaNo", sql.NVarChar(20), input.maquinaNo ?? null)
      .input("proyecto", sql.NVarChar(150), input.obraNombre ?? null)
      .input("solicitante", sql.NVarChar(100), input.solicitante)
      .input("prioridad", sql.NVarChar(20), input.prioridad)
      .input("notaCreador", sql.NVarChar(500), input.notas ?? null)
      .input("idClasificacion", sql.Int, input.idClasificacion ?? null)
      .input("creadoPor", sql.NVarChar(100), input.usuario)
      .query(`INSERT dbo.PedidoCompra (idEstado,pedidoNo,tipoSolicitud,obra,maquinaNo,proyecto,solicitante,prioridad,notaCreador,idClasificacion,esEliminada,fechaCreacion,creadoPor)
              OUTPUT INSERTED.idPedidoCompra
              VALUES (@idEstado,@pedidoNo,@tipoSolicitud,@obra,@maquinaNo,@proyecto,@solicitante,@prioridad,@notaCreador,@idClasificacion,0,getdate(),@creadoPor)`);
    const idPedido = ins.recordset[0].idPedidoCompra as number;

    let line = 10000;
    for (const l of input.lineas) {
      await pedirTx(tx)
        .input("idPedidoCompra", sql.Int, idPedido)
        .input("lineNum", sql.Int, line)
        .input("descripcion", sql.NVarChar(250), l.descripcion)
        .input("itemNo", sql.NVarChar(50), l.itemNo)
        .input("variantCode", sql.NVarChar(20), l.variantCode ?? null)
        .input("unitOfMeasureCode", sql.NVarChar(20), l.unidad)
        .input("locationCode", sql.NVarChar(20), l.almacen)
        .input("quantitySolicitado", sql.Decimal(18, 4), l.cantidad)
        .input("creadoPor", sql.NVarChar(100), input.usuario)
        .query(`INSERT dbo.PedidoCompraDet (idPedidoCompra,lineNum,descripcion,itemNo,variantCode,unitOfMeasureCode,locationCode,quantitySolicitado,quantityOrdenado,fechaCreacion,creadoPor)
                VALUES (@idPedidoCompra,@lineNum,@descripcion,@itemNo,@variantCode,@unitOfMeasureCode,@locationCode,@quantitySolicitado,0,getdate(),@creadoPor)`);
      line += 10000;
    }
    await logMov(tx, { entidad: "pedido", idEntidad: idPedido, documentoNo: numero, tipoMovimiento: "creado", estadoNuevo: "borrador", usuario: input.usuario, rol: input.rol });
    await tx.commit();
    return idPedido;
  } catch (e) {
    await tx.rollback();
    throw e;
  }
}

export interface EditPedidoDB extends NewPedidoDB { id: number; }

export async function updatePedido(input: EditPedidoDB): Promise<void> {
  const pool = await getPool();
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    // Solo se puede editar si NO tiene nada ordenado por proveeduría.
    const chk = await pedirTx(tx).input("id", sql.Int, input.id).query(
      `SELECT p.pedidoNo,
              (SELECT ISNULL(SUM(quantityOrdenado),0) FROM dbo.PedidoCompraDet WHERE idPedidoCompra=p.idPedidoCompra) AS ordenado
       FROM dbo.PedidoCompra p WHERE p.idPedidoCompra=@id AND p.esEliminada=0`
    );
    const row = chk.recordset[0];
    if (!row) throw new Error("Pedido no encontrado");
    if (Number(row.ordenado) > 0) throw new Error("El pedido ya tiene orden de compra; no se puede editar");

    await pedirTx(tx)
      .input("id", sql.Int, input.id)
      .input("tipoSolicitud", sql.NVarChar(15), input.tipoSolicitud)
      .input("obra", sql.NVarChar(50), input.obra ?? null)
      .input("maquinaNo", sql.NVarChar(20), input.maquinaNo ?? null)
      .input("proyecto", sql.NVarChar(150), input.obraNombre ?? null)
      .input("prioridad", sql.NVarChar(20), input.prioridad)
      .input("notaCreador", sql.NVarChar(500), input.notas ?? null)
      .input("modificadoPor", sql.NVarChar(100), input.usuario)
      .query(`UPDATE dbo.PedidoCompra SET tipoSolicitud=@tipoSolicitud, obra=@obra, maquinaNo=@maquinaNo,
              proyecto=@proyecto, prioridad=@prioridad, notaCreador=@notaCreador,
              fechaModificacion=getdate(), modificadoPor=@modificadoPor WHERE idPedidoCompra=@id`);

    // Reemplazar líneas (seguro: no hay órdenes que las referencien).
    await pedirTx(tx).input("id", sql.Int, input.id).query("DELETE FROM dbo.PedidoCompraDet WHERE idPedidoCompra=@id");
    let line = 10000;
    for (const l of input.lineas) {
      await pedirTx(tx)
        .input("idPedidoCompra", sql.Int, input.id)
        .input("lineNum", sql.Int, line)
        .input("descripcion", sql.NVarChar(250), l.descripcion)
        .input("itemNo", sql.NVarChar(50), l.itemNo)
        .input("variantCode", sql.NVarChar(20), l.variantCode ?? null)
        .input("unitOfMeasureCode", sql.NVarChar(20), l.unidad)
        .input("locationCode", sql.NVarChar(20), l.almacen)
        .input("quantitySolicitado", sql.Decimal(18, 4), l.cantidad)
        .input("creadoPor", sql.NVarChar(100), input.usuario)
        .query(`INSERT dbo.PedidoCompraDet (idPedidoCompra,lineNum,descripcion,itemNo,variantCode,unitOfMeasureCode,locationCode,quantitySolicitado,quantityOrdenado,fechaCreacion,creadoPor)
                VALUES (@idPedidoCompra,@lineNum,@descripcion,@itemNo,@variantCode,@unitOfMeasureCode,@locationCode,@quantitySolicitado,0,getdate(),@creadoPor)`);
      line += 10000;
    }
    await logMov(tx, { entidad: "pedido", idEntidad: input.id, documentoNo: row.pedidoNo, tipoMovimiento: "editado", usuario: input.usuario, rol: input.rol });
    await tx.commit();
  } catch (e) {
    await tx.rollback();
    throw e;
  }
}

export async function setPedidoEstado(id: number, estado: string, usuario: string, rol: Role, motivo?: string) {
  // Cerrar NO se hace por acá. Esta función escribe el estado fuera de transacción y
  // no exige motivo, así que sería la puerta de atrás para archivar una solicitud sin
  // explicación — justo lo que el feature promete que no puede pasar. El camino es
  // `cerrarSolicitud`, que escribe estado + nota + bitácora en un solo commit.
  if (estado === "cerrado") {
    throw new Error("Para archivar una solicitud usá el cierre con motivo (POST /api/pedidos/{id}/cerrar), no un cambio de estado suelto.");
  }
  const pool = await getPool();
  const prev = await pedir(pool).input("id", sql.Int, id).query("SELECT idEstado, pedidoNo, notaCreador FROM dbo.PedidoCompra WHERE idPedidoCompra=@id");
  const idEstado = await idDeEstado(estado);
  const req = pedir(pool).input("id", sql.Int, id).input("e", sql.Int, idEstado).input("u", sql.NVarChar(100), usuario);
  // Al DEVOLVER a Ingeniería, guardamos el motivo en la nota del pedido (mismo
  // formato que el modo local) para que la bandeja de Devoluciones lo muestre en
  // ambas apps (Proveeduría e Ingeniería/Producción, que comparten esta tabla).
  let setNota = "";
  if (motivo && estado === "devuelto") {
    const prevNota = prev.recordset[0]?.notaCreador ?? "";
    req.input("nota", sql.NVarChar(sql.MAX), `↩ Devuelto: ${motivo}${prevNota ? ` · ${prevNota}` : ""}`);
    setNota = ", notaCreador=@nota";
  }
  await req.query(`UPDATE dbo.PedidoCompra SET idEstado=@e, fechaModificacion=getdate(), modificadoPor=@u${setNota} WHERE idPedidoCompra=@id`);
  const tx = new sql.Transaction(pool); await tx.begin();
  await logMov(tx, { entidad: "pedido", idEntidad: id, documentoNo: prev.recordset[0]?.pedidoNo ?? "", tipoMovimiento: estado, estadoAnterior: codigoDeId(prev.recordset[0]?.idEstado), estadoNuevo: estado, detalle: motivo ? `Motivo: ${motivo}` : undefined, usuario, rol });
  await tx.commit();
}

// ¿La línea de pedido puede llevar estado propio? La columna `idEstado` de
// dbo.PedidoCompraDet ya existe (la tabla la comparte la app de Producción y la
// trae desde su creación), pero se comprueba igual: si algún día no está, la
// devolución por línea avisa en vez de fallar con un error de SQL ilegible.
let lineaEstadoLista: boolean | null = null;
async function ensureLineaEstado(): Promise<boolean> {
  if (lineaEstadoLista !== null) return lineaEstadoLista;
  try {
    const pool = await getPool();
    const r = await pedir(pool).query("SELECT COL_LENGTH('dbo.PedidoCompraDet','idEstado') AS a");
    lineaEstadoLista = r.recordset[0]?.a != null;
  } catch { lineaEstadoLista = false; }
  return lineaEstadoLista;
}

export const MSG_LINEA_ORDENADA = "Esa línea ya tiene orden de compra: no se puede devolver.";

// Devuelve al ingeniero las LÍNEAS elegidas de una solicitud (no el pedido entero).
//
// Reglas, y el porqué:
//  · Solo se devuelve lo que Proveeduría todavía no comprometió. Con orden de compra
//    hecha el material ya se le pidió al proveedor; devolver esa línea dejaría a
//    Ingeniería creyendo que no se compró.
//  · La línea devuelta queda BLOQUEADA (idEstado = Devuelto): no se puede ordenar ni
//    devolver otra vez.
//  · El pedido ENTERO pasa a "Devuelto" solo si TODAS sus líneas quedaron devueltas.
//    Si alguna ya tiene orden, el pedido sigue su curso con las demás.
export async function devolverLineasPedido(
  idPedido: number, lineaIds: number[], motivo: string, usuario: string, rol: Role,
): Promise<{ devueltas: number; pedidoDevuelto: boolean; nombres: string[] }> {
  if (!lineaIds?.length) throw new Error("No se eligió ninguna línea para devolver.");
  if (!(await ensureLineaEstado())) throw new Error("La base todavía no tiene la columna dbo.PedidoCompraDet.idEstado, que es donde se marca la línea devuelta.");
  await ensureEstados();
  const pool = await getPool();
  const idDevuelto = await idDeEstado("devuelto");

  const cab = await pedir(pool).input("id", sql.Int, idPedido)
    .query("SELECT pedidoNo, idEstado, notaCreador FROM dbo.PedidoCompra WHERE idPedidoCompra=@id AND esEliminada=0");
  if (!cab.recordset.length) throw new Error("La solicitud no existe.");
  const pedidoNo = cab.recordset[0].pedidoNo ?? "";

  const det = await pedir(pool).input("id", sql.Int, idPedido)
    .query("SELECT idPedidoCompraDet, descripcion, itemNo, idEstado, quantitySolicitado, quantityOrdenado FROM dbo.PedidoCompraDet WHERE idPedidoCompra=@id");
  const porId = new Map<number, any>(det.recordset.map((l: any) => [l.idPedidoCompraDet as number, l]));

  const aDevolver: any[] = [];
  for (const lid of lineaIds) {
    const l = porId.get(Number(lid));
    if (!l) throw new Error(`La línea ${lid} no es de esta solicitud.`);
    if (Number(l.quantityOrdenado ?? 0) > 0) throw new Error(`${l.descripcion || l.itemNo || `Línea ${lid}`}: ${MSG_LINEA_ORDENADA}`);
    if (l.idEstado === idDevuelto) continue;   // ya devuelta: no se repite ni se duplica el movimiento
    aDevolver.push(l);
  }
  if (!aDevolver.length) {
    // Reintento sobre líneas que ya estaban devueltas (doble clic, pestaña vieja).
    // Hay que mirar igual si el pedido quedó entero devuelto: contestar `false` a
    // ciegas hacía que la pantalla dijera "sigue abierta con el resto" sobre una
    // solicitud que ya está Devuelta y desapareció de la lista.
    const yaTodo = det.recordset.every((l: any) => l.idEstado === idDevuelto);
    return { devueltas: 0, pedidoDevuelto: yaTodo, nombres: [] };
  }

  // Con TODAS las líneas devueltas, el pedido entero se va de vuelta: así aparece en
  // la bandeja de Devoluciones del ingeniero, igual que la devolución de siempre.
  const devueltasIds = new Set<number>([...det.recordset.filter((l: any) => l.idEstado === idDevuelto).map((l: any) => l.idPedidoCompraDet), ...aDevolver.map((l) => l.idPedidoCompraDet)]);
  const pedidoDevuelto = det.recordset.every((l: any) => devueltasIds.has(l.idPedidoCompraDet));
  const nombres = aDevolver.map((l) => String(l.descripcion || l.itemNo || `Línea ${l.idPedidoCompraDet}`));

  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    await marcarLineasDevueltasTx(tx, {
      idPedido, pedidoNo, idEstadoPedido: cab.recordset[0]?.idEstado,
      notaPrevia: cab.recordset[0]?.notaCreador ?? "",
      idsLinea: aDevolver.map((l) => Number(l.idPedidoCompraDet)),
      nombres, pedidoDevuelto, motivo, usuario, rol,
    });
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }
  return { devueltas: aDevolver.length, pedidoDevuelto, nombres };
}

// Marca líneas de una solicitud como DEVUELTAS, dentro de una transacción abierta.
//
// Vive aparte porque hay DOS caminos que devuelven al ingeniero y tienen que dejar el
// dato idéntico: la devolución desde la solicitud (líneas que nadie ordenó) y la
// devolución desde una ORDEN rechazada (la línea ya estaba comprometida y primero se
// le saca a la orden — ver devolverLineasDeOrden). Si el formato de la nota o el
// movimiento se escribieran dos veces, un día dirían cosas distintas y la app de
// Producción —que lee de ahí— mostraría una y no la otra.
async function marcarLineasDevueltasTx(tx: sql.Transaction, o: {
  idPedido: number; pedidoNo: string; idEstadoPedido: number | null; notaPrevia: string;
  idsLinea: number[]; nombres: string[]; pedidoDevuelto: boolean;
  motivo: string; usuario: string; rol: Role;
  // De dónde salió la devolución, para el historial ("desde la orden CP-005154").
  origen?: string;
}): Promise<void> {
  const idDevuelto = await idDeEstado("devuelto");
  for (const idLinea of o.idsLinea) {
    await pedirTx(tx)
      .input("id", sql.Int, idLinea).input("e", sql.Int, idDevuelto).input("u", sql.NVarChar(100), o.usuario)
      .query("UPDATE dbo.PedidoCompraDet SET idEstado=@e, fechaModificacion=getdate(), modificadoPor=@u WHERE idPedidoCompraDet=@id");
  }
  // La nota del pedido se toca SIEMPRE, no solo cuando vuelve entero: es el único
  // canal que la app de Producción ya muestra hoy (la bandeja de Devoluciones y el
  // detalle del ingeniero la leen de ahí). Sin esto, una devolución parcial no la
  // ve nadie del otro lado hasta que esa app lea el estado por línea.
  const encabezado = o.pedidoDevuelto ? `↩ Devuelto: ${o.motivo}` : `↩ Devuelta(s): ${o.nombres.join("; ")} — ${o.motivo}`;
  const nota = `${encabezado}${o.notaPrevia ? ` · ${o.notaPrevia}` : ""}`.slice(0, 500);
  const reqCab = pedirTx(tx)
    .input("id", sql.Int, o.idPedido).input("u", sql.NVarChar(100), o.usuario)
    .input("nota", sql.NVarChar(500), nota);
  let setEstado = "";
  if (o.pedidoDevuelto) { reqCab.input("e", sql.Int, idDevuelto); setEstado = "idEstado=@e, "; }
  await reqCab.query(`UPDATE dbo.PedidoCompra SET ${setEstado}notaCreador=@nota, fechaModificacion=getdate(), modificadoPor=@u WHERE idPedidoCompra=@id`);
  // Un solo movimiento con los nombres: el historial tiene que decir QUÉ se
  // devolvió, no solo que hubo una devolución.
  await logMov(tx, {
    entidad: "pedido", idEntidad: o.idPedido, documentoNo: o.pedidoNo,
    tipoMovimiento: "devuelto",
    estadoAnterior: codigoDeId(o.idEstadoPedido),
    estadoNuevo: o.pedidoDevuelto ? "devuelto" : codigoDeId(o.idEstadoPedido),
    detalle: `${o.pedidoDevuelto ? "Solicitud devuelta" : `Devuelta(s) ${o.nombres.length} línea(s): ${o.nombres.join("; ")}`}${o.origen ? ` · ${o.origen}` : ""}${o.motivo ? ` · Motivo: ${o.motivo}` : ""}`,
    usuario: o.usuario, rol: o.rol,
  });
}

export interface CierreSolicitud {
  numero: string;
  /** Líneas que quedaron sin comprar (las que tenían saldo). */
  lineasCanceladas: number;
  /** Unidades dadas de baja. */
  unidadesCanceladas: number;
  /** Líneas que SÍ se ordenaron: siguen su curso, no se tocan. */
  lineasOrdenadas: number;
}

/**
 * CERRAR (archivar) una solicitud: lo que quedó sin ordenar ya no se va a comprar.
 *
 * El caso real: Ingeniería pidió 8 materiales, Proveeduría le hizo orden a 5 y los
 * otros 3 no se van a pedir (cambió el alcance, se consiguieron en otro lado). Hasta
 * hoy esa solicitud se quedaba para siempre en "Sin orden de compra" y su saldo
 * seguía apareciendo en la bandeja de materiales por ordenar, sin forma de bajarlo.
 *
 * Lo que hace, todo en UN commit:
 *   · pone el encabezado en Cerrado,
 *   · escribe el motivo en `notaCreador` (con el prefijo "⛔ Cerrada:"), que es lo
 *     único que la app de Producción ya le muestra al ingeniero en su lista,
 *   · deja el movimiento con qué se dio de baja y por qué.
 *
 * Lo que NO hace, a propósito:
 *   · No toca las LÍNEAS. La marca se derivaría en vano: el `updatePedido` de
 *     Producción borra y reinserta justo las líneas sin ordenar. El front deriva
 *     `cerrada` del encabezado (ver mapPedido y lib/cierre-solicitud.ts).
 *   · No toca `quantityOrdenado`. Es el espejo exacto de las líneas vivas de
 *     OrdenCompraDet y acá no se crea ni se borra ninguna orden.
 *   · No toca Business Central. La solicitud es 100% SQL; el que vive en BC es el
 *     pedido de compra (CP-…), o sea la ORDEN, y esa sigue su curso.
 */
export async function cerrarSolicitud(
  id: number, motivo: string, usuario: string, rol: Role,
): Promise<CierreSolicitud> {
  const limpio = motivoObligatorio(motivo);   // la regla dura: nunca sin nota
  await ensureEstados();
  const pool = await getPool();

  const cab = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT pedidoNo, idEstado, notaCreador FROM dbo.PedidoCompra WHERE idPedidoCompra=@id AND esEliminada=0");
  if (!cab.recordset.length) throw new Error("La solicitud no existe.");
  const estadoActual = codigoDeId(cab.recordset[0].idEstado);
  if (estadoActual === "cerrado") throw new Error("Esta solicitud ya está archivada.");
  const pedidoNo = cab.recordset[0].pedidoNo ?? "";

  // Qué se da de baja: las líneas a las que les quedaba saldo. Las devueltas ya
  // estaban bloqueadas, así que no se cuentan de nuevo (contarlas haría que el
  // historial dijera que se canceló material que el ingeniero ya tenía en la mano).
  const idDevuelto = await idDeEstado("devuelto");
  const det = await pedir(pool).input("id", sql.Int, id).query(
    `SELECT idPedidoCompraDet, descripcion, itemNo, idEstado,
            ISNULL(quantitySolicitado,0) AS solicitado, ISNULL(quantityOrdenado,0) AS ordenado
       FROM dbo.PedidoCompraDet WHERE idPedidoCompra=@id ORDER BY idPedidoCompraDet`);
  const conSaldo = det.recordset.filter(
    (l: any) => l.idEstado !== idDevuelto && Number(l.solicitado) - Number(l.ordenado) > 1e-9);
  const nombres = conSaldo.map((l: any) => String(l.descripcion || l.itemNo || `Línea ${l.idPedidoCompraDet}`));
  const unidades = conSaldo.reduce((s: number, l: any) => s + (Number(l.solicitado) - Number(l.ordenado)), 0);
  const lineasOrdenadas = det.recordset.filter((l: any) => Number(l.ordenado) > 1e-9).length;

  const idCerrado = await idDeEstado("cerrado");
  const nota = componerNotaCierre(limpio, cab.recordset[0].notaCreador ?? "");

  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    await pedirTx(tx)
      .input("id", sql.Int, id).input("e", sql.Int, idCerrado)
      .input("u", sql.NVarChar(100), usuario)
      // NVarChar(500), no MAX: la columna es NVARCHAR(500) y la nota CONCATENA sobre
      // la previa, así que sin el recorte de componerNotaCierre esto revienta con el
      // error 8152 de truncamiento y el cierre falla entero.
      .input("nota", sql.NVarChar(500), nota)
      .query("UPDATE dbo.PedidoCompra SET idEstado=@e, notaCreador=@nota, fechaModificacion=getdate(), modificadoPor=@u WHERE idPedidoCompra=@id");
    await logMov(tx, {
      entidad: "pedido", idEntidad: id, documentoNo: pedidoNo,
      tipoMovimiento: "cerrado", estadoAnterior: estadoActual, estadoNuevo: "cerrado",
      detalle: detalleDeCierre({ nombres, unidades }, limpio),
      usuario, rol,
    });
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }

  return { numero: pedidoNo, lineasCanceladas: conSaldo.length, unidadesCanceladas: unidades, lineasOrdenadas };
}

/**
 * Deshacer el cierre: la solicitud vuelve a la bandeja con su saldo.
 *
 * Existe porque archivar es un clic y equivocarse de solicitud también. El estado al
 * que vuelve se DEDUCE del saldo (igual criterio que `devolverPendienteAPedidos` y
 * que el createOrden de Producción): si ya no le queda nada por ordenar es "en orden",
 * y si le queda, "aprobado" — que es donde Proveeduría la vuelve a ver.
 */
export async function reabrirSolicitud(
  id: number, motivo: string, usuario: string, rol: Role,
): Promise<{ numero: string; estado: string }> {
  await ensureEstados();
  const pool = await getPool();
  const cab = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT pedidoNo, idEstado, notaCreador FROM dbo.PedidoCompra WHERE idPedidoCompra=@id AND esEliminada=0");
  if (!cab.recordset.length) throw new Error("La solicitud no existe.");
  if (codigoDeId(cab.recordset[0].idEstado) !== "cerrado") throw new Error("Esta solicitud no está archivada.");
  const pedidoNo = cab.recordset[0].pedidoNo ?? "";

  const saldo = await pedir(pool).input("id", sql.Int, id).query(
    `SELECT COUNT(*) AS pend FROM dbo.PedidoCompraDet
      WHERE idPedidoCompra=@id AND ISNULL(quantityOrdenado,0) < ISNULL(quantitySolicitado,0) - 0.0001`);
  const estado = Number(saldo.recordset[0]?.pend ?? 0) > 0 ? "aprobado" : "en_orden";
  const idNuevo = await idDeEstado(estado);
  const nota = quitarNotaCierre(cab.recordset[0].notaCreador ?? "");

  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    await pedirTx(tx)
      .input("id", sql.Int, id).input("e", sql.Int, idNuevo)
      .input("u", sql.NVarChar(100), usuario).input("nota", sql.NVarChar(500), nota || null)
      .query("UPDATE dbo.PedidoCompra SET idEstado=@e, notaCreador=@nota, fechaModificacion=getdate(), modificadoPor=@u WHERE idPedidoCompra=@id");
    await logMov(tx, {
      entidad: "pedido", idEntidad: id, documentoNo: pedidoNo,
      tipoMovimiento: "reabierto", estadoAnterior: "cerrado", estadoNuevo: estado,
      detalle: `Se deshizo el archivado${String(motivo ?? "").trim() ? ` · Motivo: ${String(motivo).trim()}` : ""}`,
      usuario, rol,
    });
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }
  return { numero: pedidoNo, estado };
}

// Obra de cada línea de SOLICITUD (dbo.PedidoCompraDet.obra), por id de línea.
//
// Es de dónde sale el centro de costo de una compra para STOCK: ahí la obra existe
// —el material entra a bodega y queda apartado para ella— pero no viaja como Job No.
// porque BC exige tarea con él y el pedido para stock no la tiene. La orden guarda el
// vínculo (`idPedidoCompraDet`), así que la obra se busca en la solicitud de origen y
// no hay que duplicarla en OrdenCompraDet.
export async function obrasDeLineasPedido(ids: number[]): Promise<Map<string, string>> {
  const limpios = [...new Set((ids ?? []).map((n) => Math.trunc(Number(n))).filter((n) => Number.isSafeInteger(n) && n > 0))];
  const out = new Map<string, string>();
  if (!limpios.length) return out;
  const pool = await getPool();
  const r = await pedir(pool).query(
    `SELECT idPedidoCompraDet, obra FROM dbo.PedidoCompraDet WHERE idPedidoCompraDet IN (${limpios.join(",")})`);
  for (const row of r.recordset) {
    const obra = String(row.obra ?? "").trim();
    if (obra) out.set(String(row.idPedidoCompraDet), obra);
  }
  return out;
}

export async function softDeletePedido(id: number, usuario: string, rol: Role) {
  const pool = await getPool();
  const prev = await pedir(pool).input("id", sql.Int, id).query("SELECT pedidoNo FROM dbo.PedidoCompra WHERE idPedidoCompra=@id");
  await pedir(pool).input("id", sql.Int, id).input("u", sql.NVarChar(100), usuario)
    .query("UPDATE dbo.PedidoCompra SET esEliminada=1, fechaModificacion=getdate(), modificadoPor=@u WHERE idPedidoCompra=@id");
  const tx = new sql.Transaction(pool); await tx.begin();
  await logMov(tx, { entidad: "pedido", idEntidad: id, documentoNo: prev.recordset[0]?.pedidoNo ?? "", tipoMovimiento: "eliminado", usuario, rol });
  await tx.commit();
}

// ----------------------------------------------------------------- ORDENES

// El tipo de Cargo de producto (Item Charge de BC) y su método de reparto se
// eligen en la app —y son OBLIGATORIOS para que BC acepte el flete— pero no
// tenían dónde guardarse: se perdían al primer viaje por SQL. Estas dos columnas
// nullable las agregan (idempotente). Si el usuario de la base no tiene permiso
// de ALTER, se sigue trabajando exactamente como antes: `cargoColsListas` queda
// en false y los INSERT no las mencionan.
// Igual que `ensureCargoCols`, pero para el comentario interno de la orden (el
// mensaje al aprobador, dbo.OrdenCompra.notaInterna). Mientras la columna no
// exista, la app funciona igual y ese comentario simplemente no se guarda: nombrar
// una columna inexistente en el INSERT rompería la creación de órdenes.
// La migración es sql/orden_nota_interna.sql (o automática con MIGRAR_ESQUEMA=1).
let notaInternaLista: boolean | null = null;
async function ensureNotaInterna(): Promise<boolean> {
  if (notaInternaLista !== null) return notaInternaLista;
  try {
    const pool = await getPool();
    if (process.env.MIGRAR_ESQUEMA === "1") {
      await pedir(pool).query(`
        IF COL_LENGTH('dbo.OrdenCompra','notaInterna') IS NULL
          ALTER TABLE dbo.OrdenCompra ADD notaInterna NVARCHAR(500) NULL;`);
    }
    const r = await pedir(pool).query("SELECT COL_LENGTH('dbo.OrdenCompra','notaInterna') AS a");
    notaInternaLista = r.recordset[0]?.a != null;
  } catch {
    notaInternaLista = false;
  }
  return notaInternaLista;
}

// Igual que `ensureNotaInterna`, pero para la PRIORIDAD de la orden
// (dbo.OrdenCompra.prioridad: 'normal' | 'alta' | 'urgente'). Mientras la columna no
// exista, la orden se crea/edita igual y la prioridad simplemente no se guarda —todas
// se leen como 'normal'—: nombrar una columna inexistente en el INSERT rompería la
// creación de órdenes. La migración es sql/orden_prioridad.sql (o automática con
// MIGRAR_ESQUEMA=1).
let prioridadLista: boolean | null = null;
async function ensurePrioridad(): Promise<boolean> {
  if (prioridadLista !== null) return prioridadLista;
  try {
    const pool = await getPool();
    if (process.env.MIGRAR_ESQUEMA === "1") {
      await pedir(pool).query(`
        IF COL_LENGTH('dbo.OrdenCompra','prioridad') IS NULL
          ALTER TABLE dbo.OrdenCompra ADD prioridad NVARCHAR(20) NULL;`);
    }
    const r = await pedir(pool).query("SELECT COL_LENGTH('dbo.OrdenCompra','prioridad') AS a");
    prioridadLista = r.recordset[0]?.a != null;
  } catch {
    prioridadLista = false;
  }
  return prioridadLista;
}

let cargoColsListas: boolean | null = null;
async function ensureCargoCols(): Promise<boolean> {
  if (cargoColsListas !== null) return cargoColsListas;
  try {
    const pool = await getPool();
    // dbo.OrdenCompraDet la COMPARTE la app de Producción, así que esta app NO le
    // hace ALTER por su cuenta: solo detecta si las columnas ya están. La migración
    // se corre a mano (db/migracion_cargo_cols.sql) o, si se quiere automática,
    // poniendo MIGRAR_ESQUEMA=1 en el App Setting. Mientras no existan, todo sigue
    // funcionando como antes (sin guardar el tipo de cargo).
    if (process.env.MIGRAR_ESQUEMA === "1") {
      await pedir(pool).query(`
        IF COL_LENGTH('dbo.OrdenCompraDet','chargeNo') IS NULL
          ALTER TABLE dbo.OrdenCompraDet ADD chargeNo NVARCHAR(40) NULL;
        IF COL_LENGTH('dbo.OrdenCompraDet','chargeMethod') IS NULL
          ALTER TABLE dbo.OrdenCompraDet ADD chargeMethod NVARCHAR(20) NULL;`);
    }
    const r = await pedir(pool).query(
      "SELECT COL_LENGTH('dbo.OrdenCompraDet','chargeNo') AS a, COL_LENGTH('dbo.OrdenCompraDet','chargeMethod') AS b"
    );
    cargoColsListas = r.recordset[0]?.a != null && r.recordset[0]?.b != null;
  } catch {
    cargoColsListas = false;
  }
  return cargoColsListas;
}

// ── N.º máquina de la línea (parque GomEqp): dbo.OrdenCompraDet.maquinaNo ──
// Columna OPCIONAL (sql/orden_maquina.sql). Mientras no exista, la orden se crea y
// se edita exactamente como antes y lo único que se pierde es a qué máquina iba el
// repuesto: nombrar una columna inexistente en el INSERT reventaría la creación de
// CUALQUIER orden, no solo las de repuesto. Mismo criterio que ensureCargoCols:
// dbo.OrdenCompraDet la comparte la app de Producción, así que esta app no le hace
// ALTER por su cuenta salvo que MIGRAR_ESQUEMA=1 lo autorice.
//
// El "no está" se recuerda solo un rato, como en ensureChequeoBcCols y por lo
// mismo: la migración se corre DESPUÉS de desplegar (la corre David a mano), y con
// un caché definitivo el proceso de Azure se quedaría con "no existe" hasta que
// alguien lo reinicie — o sea, las órdenes de todo el día se guardarían sin máquina
// aunque la columna ya esté. El "sí está" sí se recuerda para siempre: una columna
// no se borra sola.
const REINTENTO_COLS_MS = 5 * 60 * 1000;   // cada cuánto se vuelve a preguntar por una columna que "no está"
let maquinaColLista: boolean | null = null;
let maquinaColRevisada = 0;
async function ensureMaquinaCol(): Promise<boolean> {
  if (maquinaColLista === true) return true;
  if (maquinaColLista === false && Date.now() - maquinaColRevisada < REINTENTO_COLS_MS) return false;
  maquinaColRevisada = Date.now();
  try {
    const pool = await getPool();
    if (process.env.MIGRAR_ESQUEMA === "1") {
      await pedir(pool).query(`
        IF COL_LENGTH('dbo.OrdenCompraDet','maquinaNo') IS NULL
          ALTER TABLE dbo.OrdenCompraDet ADD maquinaNo NVARCHAR(20) NULL;`);
    }
    const r = await pedir(pool).query("SELECT COL_LENGTH('dbo.OrdenCompraDet','maquinaNo') AS a");
    maquinaColLista = r.recordset[0]?.a != null;
  } catch {
    maquinaColLista = false;
  }
  return maquinaColLista;
}

// ── Chequeo contra BC: ¿la orden y el pedido de allá tienen las mismas líneas? ──
// Las columnas son OPCIONALES (sql/orden_chequeo_bc.sql). Sin ellas la app coteja
// igual y lo muestra en el momento; lo que se pierde es la memoria entre visitas y
// el reporte. Mismo criterio que ensureCargoCols: esta app NO le hace ALTER a una
// tabla que comparte con Producción salvo que MIGRAR_ESQUEMA lo autorice.
// El "no están" se recuerda solo un rato, a propósito: la migración se corre DESPUÉS
// de desplegar, y con un caché definitivo el proceso de Azure se quedaba con
// "no existen" hasta que alguien lo reiniciara — o sea, el cotejo no se guardaría en
// todo el día sin que nadie entienda por qué. El "sí están" sí se recuerda para
// siempre: una columna no se borra sola.
let chequeoBcColsListas: boolean | null = null;
let chequeoBcColsRevisadas = 0;
async function ensureChequeoBcCols(): Promise<boolean> {
  if (chequeoBcColsListas === true) return true;
  if (chequeoBcColsListas === false && Date.now() - chequeoBcColsRevisadas < REINTENTO_COLS_MS) return false;
  chequeoBcColsRevisadas = Date.now();
  try {
    const pool = await getPool();
    if (process.env.MIGRAR_ESQUEMA === "1") {
      await pedir(pool).query(`
        IF COL_LENGTH('dbo.OrdenCompra','bcCheckEstado') IS NULL
          ALTER TABLE dbo.OrdenCompra ADD bcCheckEstado NVARCHAR(20) NULL;
        IF COL_LENGTH('dbo.OrdenCompra','bcCheckDetalle') IS NULL
          ALTER TABLE dbo.OrdenCompra ADD bcCheckDetalle NVARCHAR(MAX) NULL;
        IF COL_LENGTH('dbo.OrdenCompra','bcCheckFecha') IS NULL
          ALTER TABLE dbo.OrdenCompra ADD bcCheckFecha DATETIME2 NULL;`);
    }
    const r = await pedir(pool).query(
      `SELECT COL_LENGTH('dbo.OrdenCompra','bcCheckEstado') AS a,
              COL_LENGTH('dbo.OrdenCompra','bcCheckDetalle') AS b,
              COL_LENGTH('dbo.OrdenCompra','bcCheckFecha') AS c`);
    const f = r.recordset[0];
    chequeoBcColsListas = f?.a != null && f?.b != null && f?.c != null;
  } catch {
    chequeoBcColsListas = false;
  }
  return chequeoBcColsListas;
}

// Los N.º de documento que BC devolvió al registrar las facturas de esta orden
// (columna opcional RecepcionCompra.bcFacturaNo, sql/recepcion_bc_factura.sql).
//
// Sirven para cotejar una orden YA COMPLETADA: BC borra el pedido de compra cuando
// se recibe y factura todo, así que lo único que queda allá para comparar son los
// documentos registrados. Sin esto, la orden 46 no se podía verificar contra nada.
export async function facturasBcDeOrden(idOrden: number): Promise<string[]> {
  if (!(await colBcFacturaExiste())) return [];
  try {
    const pool = await getPool();
    const r = await pedir(pool).input("id", sql.Int, idOrden).query(
      `SELECT bcFacturaNo FROM dbo.RecepcionCompra
        WHERE idOrdenCompra=@id AND esEliminada=0 AND bcFacturaNo IS NOT NULL AND LTRIM(RTRIM(bcFacturaNo)) <> ''`);
    return [...new Set(r.recordset.map((x: any) => String(x.bcFacturaNo).trim()))];
  } catch { return []; }
}

// Guarda en la orden la variante que la app RESOLVIÓ sola al mandar el pedido a BC.
//
// Hasta ahora esa variante viajaba a Business Central y no se guardaba en ningún lado:
// `resolverVariantesRequeridas` la pone en el payload y `OrdenCompraDet.variantCode`
// se quedaba vacío. O sea, la app y BC quedaban diciendo cosas distintas de la misma
// línea desde el minuto cero — y después, al registrar, el codeunit filtra por
// `Variant Code` y una línea que no calza se salta sin avisar. Es la forma alcanzable
// de perder una línea que sí quedó demostrada (la orden 38 es una línea con variante).
export async function guardarVariantesResueltas(
  idOrden: number,
  cambios: { idLinea: number; variantCode: string }[],
): Promise<number> {
  const utiles = (cambios ?? []).filter((c) => Number.isFinite(c.idLinea) && (c.variantCode ?? "").trim());
  if (!utiles.length) return 0;
  const pool = await getPool();
  let n = 0;
  for (const c of utiles) {
    try {
      const r = await pedir(pool)
        .input("id", sql.Int, c.idLinea)
        .input("oc", sql.Int, idOrden)
        .input("v", sql.NVarChar(20), c.variantCode.trim())
        // Solo si sigue vacía: si alguien ya eligió una variante a mano, la de la app
        // no la pisa. Y se ata a la orden para no tocar una línea de otra por un id mal.
        .query(`UPDATE dbo.OrdenCompraDet SET variantCode=@v
                 WHERE idOrdenCompraDet=@id AND idOrdenCompra=@oc
                   AND (variantCode IS NULL OR LTRIM(RTRIM(variantCode))='')`);
      n += r.rowsAffected?.[0] ?? 0;
    } catch { /* que no se pueda guardar la variante no puede frenar el envío */ }
  }
  return n;
}

// Guarda el N.º del pedido que BC acaba de crear, SIN tocar el estado de la orden.
//
// Existe porque el N.º se guardaba recién al final, junto con el cambio de estado
// (setOrdenEstado): si entre medio algo fallaba —o si el cotejo contra BC frena el
// envío, que es lo que hace ahora— el pedido quedaba creado en BC y la app no sabía
// su número. Al siguiente intento se creaba OTRO, y el primero se quedaba ahí de
// huérfano. Guardarlo apenas BC lo devuelve es lo único que garantiza que ese
// documento no se pierda.
export async function asignarBcNumber(id: number, bcNo: string, usuario: string, rol: Role, detalle?: string): Promise<void> {
  const no = (bcNo ?? "").trim();
  if (!no) return;
  const pool = await getPool();
  const prev = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT ordenNo, bcNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id");
  if (!prev.recordset.length) return;
  if (String(prev.recordset[0].bcNo ?? "").trim().toUpperCase() === no.toUpperCase()) return;
  await pedir(pool).input("id", sql.Int, id).input("bcno", sql.NVarChar(20), no).input("u", sql.NVarChar(100), usuario)
    .query("UPDATE dbo.OrdenCompra SET bcNo=@bcno, syncedToBc=1, fechaModificacion=getdate(), modificadoPor=@u WHERE idOrdenCompra=@id");
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await logMov(tx, {
      entidad: "orden", idEntidad: id, documentoNo: prev.recordset[0].ordenNo ?? "",
      tipoMovimiento: "bc_creado", detalle: detalle || `Pedido ${no} creado en Business Central.`,
      usuario, rol,
    });
    await tx.commit();
  } catch { try { await tx.rollback(); } catch { /* el N.º ya quedó guardado, que es lo que importa */ } }
}

// El proveedor o la moneda del pedido en BC cambiaron DESDE LA APP (al guardar o
// reenviar una orden que ya vivía allá). Va a la bitácora porque decide a qué cuenta
// por pagar termina la compra, y dentro de un mes nadie se acuerda de que el pedido
// nació a nombre de otro proveedor.
export async function anotarEncabezadoBc(id: number, detalle: string, usuario: string, rol: Role): Promise<void> {
  const pool = await getPool();
  const prev = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT ordenNo, bcNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id");
  const row = prev.recordset[0];
  if (!row) return;
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await logMov(tx, {
      entidad: "orden", idEntidad: id, documentoNo: row.ordenNo ?? "",
      tipoMovimiento: "bc_encabezado",
      detalle: `${row.bcNo ? `${row.bcNo}: ` : ""}${detalle}`.slice(0, 3900),
      usuario, rol,
    });
    await tx.commit();
  } catch { try { await tx.rollback(); } catch { /* el cambio en BC ya está hecho; la bitácora no lo deshace */ } }
}

// Algo que la app le hizo al pedido en BC SIN cambiar nada de este lado (hoy: reponer
// allá el precio de la orden). Lo único que queda acá es la bitácora, y es justamente
// lo que dice por qué el pedido se reabrió y se volvió a lanzar.
export async function anotarEnOrden(id: number, tipoMovimiento: string, detalle: string, usuario: string, rol: Role): Promise<void> {
  const pool = await getPool();
  const prev = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT ordenNo, bcNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id");
  const row = prev.recordset[0];
  if (!row) return;
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await logMov(tx, {
      entidad: "orden", idEntidad: id, documentoNo: row.ordenNo ?? "",
      tipoMovimiento,
      detalle: `${row.bcNo ? `${row.bcNo}: ` : ""}${detalle}`.slice(0, 3900),
      usuario, rol,
    });
    await tx.commit();
  } catch (e) { try { await tx.rollback(); } catch { /* nada que deshacer */ } throw e; }
}

// Un intento de registrar/recibir/facturar en BC que NO entró. Hasta hoy el error se
// devolvía a la pantalla (502) y no quedaba en ningún lado: cuando días después había
// que averiguar qué le pasó a una orden, no había ni rastro de que alguien lo hubiera
// intentado. Ver lib/fallo-posteo.ts y el caso CP-005541.
export async function anotarFalloBc(id: number, detalle: string, usuario: string, rol: Role): Promise<void> {
  const pool = await getPool();
  const prev = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT ordenNo, bcNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id");
  const row = prev.recordset[0];
  if (!row) return;
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await logMov(tx, {
      entidad: "orden", idEntidad: id, documentoNo: row.ordenNo ?? "",
      tipoMovimiento: "bc_fallo",
      detalle: `${row.bcNo ? `${row.bcNo}: ` : ""}${detalle}`.slice(0, 3900),
      usuario, rol,
    });
    await tx.commit();
  } catch { try { await tx.rollback(); } catch { /* el fallo ya se le respondió a la pantalla */ } }
}

// Guarda el resultado del cotejo en la orden Y en la bitácora.
//
// En la bitácora va SIEMPRE que haya algo que contar (desalineado / sin pedido /
// se arregló), aunque las columnas no existan: la bitácora es la que sobrevive a
// todo y es donde se va a mirar dentro de un mes para saber desde cuándo esa orden
// estaba mal. Un chequeo "ok" que repite otro "ok" no se registra: sería ruido.
export async function guardarChequeoBc(
  id: number,
  estado: "ok" | "desalineado" | "sin-pedido",
  detalle: string,
  usuario: string,
  rol: Role,
): Promise<void> {
  const pool = await getPool();
  const prevQ = await pedir(pool).input("id", sql.Int, id)
    .query(`SELECT ordenNo, bcNo${await ensureChequeoBcCols() ? ", bcCheckEstado" : ""} FROM dbo.OrdenCompra WHERE idOrdenCompra=@id`);
  const prev = prevQ.recordset[0];
  if (!prev) return;
  if (await ensureChequeoBcCols()) {
    await pedir(pool)
      .input("id", sql.Int, id)
      .input("e", sql.NVarChar(20), estado)
      .input("d", sql.NVarChar(sql.MAX), detalle || null)
      .query("UPDATE dbo.OrdenCompra SET bcCheckEstado=@e, bcCheckDetalle=@d, bcCheckFecha=getdate() WHERE idOrdenCompra=@id");
  }
  // Solo se anota cuando el estado CAMBIA. El reporte de conciliación puede correr
  // todos los días sobre las mismas órdenes: sin esto, la bitácora de una orden
  // descuadrada se llena de "bc_desalineado" idénticos y deja de servir para lo único
  // que importa, que es saber DESDE CUÁNDO está así.
  const antes = prev.bcCheckEstado ?? null;
  if (antes === estado) return;
  if (!antes && estado === "ok") return;   // primer chequeo y salió bien: no es noticia
  const tipo = estado === "ok" ? "bc_alineado" : "bc_desalineado";
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await logMov(tx, {
      entidad: "orden", idEntidad: id, documentoNo: prev.ordenNo ?? "",
      tipoMovimiento: tipo,
      detalle: `${prev.bcNo ? `${prev.bcNo}: ` : ""}${detalle}`.slice(0, 3900),
      usuario, rol,
    });
    await tx.commit();
  } catch { try { await tx.rollback(); } catch { /* la bitácora no puede tumbar el chequeo */ } }
}

// El motivo del rechazo NO tiene columna en dbo.OrdenCompra: vive en el log de
// movimientos (`detalle` = "Motivo: …" del movimiento de rechazo, que escribe la
// app de Aprobación/Producción). Sin esto, Devoluciones mostraba el motivo "—".
// Se toma el movimiento de rechazo MÁS RECIENTE por orden y se tolera cómo lo
// escriba la otra app (rechazado/rechazo/rechazada/devuelto…).
// Se consulta SOLO para las órdenes que están rechazadas (lo normal es que no haya
// ninguna, y entonces no se toca dbo.Movimiento): esto corre en cada bootstrap.
async function motivosRechazo(idsOrden: number[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!idsOrden.length) return out;
  try {
    const pool = await getPool();
    const req = pedir(pool);
    // Con muchísimas rechazadas no vale la pena (y SQL Server topa en ~2100
    // parámetros): se cae a filtrar solo por tipo de movimiento.
    let filtroIds = "";
    if (idsOrden.length <= 500) {
      const params = idsOrden.map((id, i) => { req.input(`id${i}`, sql.Int, id); return `@id${i}`; });
      filtroIds = ` AND idEntidad IN (${params.join(",")})`;
    }
    const r = await req.query(
      `SELECT idEntidad, detalle FROM dbo.Movimiento
        WHERE entidad='orden' AND detalle IS NOT NULL AND LTRIM(detalle) <> ''${filtroIds}
          AND (tipoMovimiento LIKE '%rechaz%' OR tipoMovimiento LIKE '%devol%')
        ORDER BY fecha DESC, idMovimiento DESC`
    );
    for (const m of r.recordset) {
      const key = String(m.idEntidad);
      if (out.has(key)) continue;            // el primero es el más reciente
      const motivo = String(m.detalle).replace(/^\s*Motivo:\s*/i, "").trim();
      if (motivo) out.set(key, motivo);
    }
  } catch { /* si el log no está disponible, la orden queda sin motivo (no rompe) */ }
  return out;
}

// CUÁNDO LA APROBARON y CUÁNDO SALIÓ AL PROVEEDOR — los dos de la bitácora, en una
// sola consulta.
//
// La aprobación la hace la app de Producción (Aprobación), no esta: acá no hay un
// evento local que marcar. Lo que sí queda es el renglón que esa app deja en
// dbo.Movimiento, y por eso se tolera cómo lo escriba (aprobado / aprobada /
// aprobado_lanzado / lanzado). "enviado_aprobacion" NO cuenta: ese es el de ESTA
// app mandándola a aprobar, que es el momento contrario.
//
// El envío al proveedor es de esta app (bajar el PDF o marcarlo a mano) y puede
// deshacerse, así que de los tres tipos se toma el ÚLTIMO y el que manda es ese.
//
// Se trae con un GROUP BY y no con una consulta por orden porque esto corre en cada
// bootstrap, con todas las órdenes: el sello viaja como texto "fecha|usuario|tipo"
// para que MAX() devuelva el movimiento más nuevo (en ISO, alfabético = cronológico).
// El tercer OR es el salvavidas por si la otra app le pone otro nombre al
// movimiento: el PASO de "pendiente de aprobación" a "lanzado" ES la aprobación,
// se llame como se llame. Va amarrado a esa transición y no a "quedó en lanzado" a
// secas, porque un movimiento cualquiera que deje la orden lanzada (una edición,
// una recepción parcial) daría una fecha de aprobación que no lo es —y MAX() se
// quedaría con esa, que es la más nueva—.
const SQL_ES_APROBACION = `((tipoMovimiento LIKE '%aprob%' AND tipoMovimiento NOT LIKE '%envi%')
      OR tipoMovimiento LIKE '%lanz%'
      OR (idEstadoNuevo = @idLanzado AND (idEstadoAnterior IS NULL OR idEstadoAnterior = @idPendiente)))
      AND tipoMovimiento NOT LIKE '%rechaz%'`;
// La 'Z' al final NO es decorativa: dbo.Movimiento.fecha la escribe getdate() en un
// servidor que corre en UTC, y así viaja marcada como el instante que es —igual que
// las demás fechas, que salen de un Date de mssql—. Sin ella el navegador la leería
// como hora de acá y todo aparecería 6 horas después.
const SQL_SELLO = `CONVERT(varchar(23), fecha, 126) + 'Z' + '${SELLO_SEP}' + ISNULL(usuario,'') + '${SELLO_SEP}' + ISNULL(tipoMovimiento,'')`;

// Lo que CAMBIA una orden (su contenido o su estado). Sirve para saber si la
// corrección del ingeniero sigue siendo lo último que le pasó: si después la editaron,
// la reenviaron, la rechazaron o la lanzaron, ya no es "la orden que Luis firmó más la
// corrección" y la regla 3 de lib/aprobacion-automatica.ts no aplica. Lo que NO cambia
// nada (el PDF, marcarla enviada, la verificación contra BC) no entra.
// Las ediciones se toleran como las lee `esTipoEdicion` (edit / edic / modific).
const SQL_ES_CAMBIO = `(tipoMovimiento IN ('encabezado_cambiado','bc_iva_exento','bc_renumerado','${MOV_PRECIO_CORREGIDO}','enviado_aprobacion','reabierto','eliminado','devuelto','cerrado','completado')
      OR tipoMovimiento LIKE '%edit%' OR tipoMovimiento LIKE '%edic%' OR tipoMovimiento LIKE '%modific%'
      OR tipoMovimiento LIKE '%rechaz%'
      OR (${SQL_ES_APROBACION}))`;

interface SellosOrden { aprobacion?: Sello; envio?: Sello; correccion?: Sello; correccionEsUltima?: boolean; rechazo?: Sello }

// `idOrden` acota a una sola orden (detalle, PDF, PATCH): sin eso, abrir una orden
// barría la bitácora entera para leer dos fechas.
// `rango` acota a las órdenes de UN lote. Importa: esto agrega sobre dbo.Movimiento,
// que es la tabla que más crece, y sin acotar cada lote la recorrería entera.
async function sellosDeOrdenes(idOrden?: number, rango?: RangoIds | null): Promise<Map<string, SellosOrden>> {
  const out = new Map<string, SellosOrden>();
  try {
    const pool = await getPool();
    const req = pedir(pool)
      .input("idLanzado", sql.Int, await idDeEstado("lanzado"))
      .input("idPendiente", sql.Int, await idDeEstado("pendiente_aprobacion"))
      .input("pdf", sql.NVarChar(50), MOV_PDF)
      .input("enviada", sql.NVarChar(50), MOV_ENVIADA)
      .input("deshecho", sql.NVarChar(50), MOV_DESHECHO)
      .input("marcaCorreccion", sql.NVarChar(100), `%${MARCA_CORRECCION_INGENIERO}%`);
    let filtroId = "";
    if (idOrden !== undefined) { req.input("idOrden", sql.Int, idOrden); filtroId = " AND idEntidad = @idOrden"; }
    else filtroId = filtroRango(req, rango, "idEntidad");
    const r = await req
      .query(`SELECT idEntidad,
                MAX(CASE WHEN ${SQL_ES_APROBACION} THEN ${SQL_SELLO} END) AS aprobacion,
                MAX(CASE WHEN tipoMovimiento IN (@pdf,@enviada,@deshecho) THEN ${SQL_SELLO} END) AS envio,
                MAX(CASE WHEN tipoMovimiento = 'editado' AND detalle LIKE @marcaCorreccion THEN ${SQL_SELLO} END) AS correccion,
                MAX(CASE WHEN ${SQL_ES_CAMBIO} THEN ${SQL_SELLO} END) AS cambio,
                MAX(CASE WHEN tipoMovimiento LIKE '%rechaz%' THEN ${SQL_SELLO} END) AS rechazo
                FROM dbo.Movimiento
               WHERE entidad='orden'${filtroId}
                 AND (tipoMovimiento IN (@pdf,@enviada,@deshecho) OR ${SQL_ES_CAMBIO})
               GROUP BY idEntidad`);
    for (const m of r.recordset) {
      out.set(String(m.idEntidad), {
        aprobacion: leerSello(m.aprobacion), envio: leerSello(m.envio),
        correccion: leerSello(m.correccion),
        // El mismo sello (fecha al milisegundo + usuario + tipo) = el mismo renglón.
        correccionEsUltima: !!m.correccion && m.correccion === m.cambio,
        rechazo: leerSello(m.rechazo),
      });
    }
  } catch { /* sin bitácora la orden queda sin fecha de aprobación: la pantalla lo dice */ }
  return out;
}

// LA CASA de una línea de orden: la obra que Ingeniería le puso a la línea de la
// SOLICITUD de origen (dbo.PedidoCompraDet.obra).
//
// No sale de OrdenCompraDet.jobNo a propósito: ahí solo hay obra cuando la compra es
// consumo directo. Una compra que entra al almacén igual se pidió PARA una casa, y esa
// obra NO puede viajar como Job No. (BC rechaza una obra sin tarea, ver obrasSinTarea).
// Así que se trae aparte, solo para mostrarla.
//
// El fallback al encabezado es para las líneas viejas, de cuando la app de Producción
// todavía no escribía la obra por línea. Se excluye `stock` y `repuesto` porque ahí el
// encabezado NO guarda una obra —en stock guarda el ALMACÉN, misma columna, otro
// significado— y "(varias)" porque es el rótulo que pone Producción cuando el pedido
// toca varias obras, no un código de obra.
const SQL_OBRA_SOLICITUD = `CASE
      WHEN LTRIM(RTRIM(ISNULL(pcd.obra,''))) <> '' THEN LTRIM(RTRIM(pcd.obra))
      WHEN ISNULL(pc.tipoSolicitud,'material') NOT IN ('stock','repuesto')
       AND LTRIM(RTRIM(ISNULL(pc.obra,''))) NOT IN ('','(varias)') THEN LTRIM(RTRIM(pc.obra))
    END AS obraSolicitud`;

export async function listOrdenes(lote?: Lote): Promise<Orden[]> {
  await ensureEstados();
  const pool = await getPool();
  const cl = clausulasLote(lote, "idOrdenCompra");
  const h = await cl.atar(pedir(pool)).query(
    `SELECT ${cl.top} * FROM dbo.OrdenCompra WHERE esEliminada = 0${cl.filtro} ORDER BY idOrdenCompra DESC`);
  const rango = rangoDeIds(h.recordset, "idOrdenCompra");
  if (!rango) return [];
  // pedidoNumero se resuelve desde el vínculo idPedidoCompraDet → PedidoCompra.pedidoNo
  // (si no, la orden se veía siempre como "Directa" aunque naciera de un pedido).
  // Ídem: solo las líneas de órdenes vivas (ver listPedidos). EXISTS y no un JOIN
  // más porque EXISTS no puede multiplicar filas si algún día hay un duplicado.
  const dReq = pedir(pool);
  const dRango = filtroRango(dReq, rango, "det.idOrdenCompra");
  const rechazadas = h.recordset.filter((o) => codigoDeId(o.idEstado) === "rechazado").map((o) => o.idOrdenCompra as number);
  // Ver PARALELO_TRAS_ENCABEZADO: eran cuatro viajes en fila.
  const [d, motivos, unidades, sellos] = await Promise.all([
    dReq.query(`SELECT det.*, pc.pedidoNo AS pedidoNumero, ${SQL_OBRA_SOLICITUD}
      FROM dbo.OrdenCompraDet det
      LEFT JOIN dbo.PedidoCompraDet pcd ON pcd.idPedidoCompraDet = det.idPedidoCompraDet
      LEFT JOIN dbo.PedidoCompra pc ON pc.idPedidoCompra = pcd.idPedidoCompra
      WHERE EXISTS (SELECT 1 FROM dbo.OrdenCompra o
                    WHERE o.idOrdenCompra = det.idOrdenCompra AND o.esEliminada = 0)${dRango}
      ORDER BY det.idOrdenCompraDet`),
    motivosRechazo(rechazadas),
    mapaUnidades(),
    sellosDeOrdenes(undefined, rango),
  ]);
  const porOrden = porCabecera(d.recordset, "idOrdenCompra");
  return h.recordset.map((o) => mapOrden(
    o,
    porOrden.get(o.idOrdenCompra) ?? [],
    motivos.get(String(o.idOrdenCompra)),
    unidades,
    sellos.get(String(o.idOrdenCompra)),
  ));
}

export async function getOrden(id: number): Promise<Orden | null> {
  await ensureEstados();
  const pool = await getPool();
  const h = await pedir(pool).input("id", sql.Int, id).query("SELECT * FROM dbo.OrdenCompra WHERE idOrdenCompra=@id");
  if (!h.recordset.length) return null;
  const d = await pedir(pool).input("id", sql.Int, id).query(`SELECT det.*, pc.pedidoNo AS pedidoNumero, ${SQL_OBRA_SOLICITUD}
      FROM dbo.OrdenCompraDet det
      LEFT JOIN dbo.PedidoCompraDet pcd ON pcd.idPedidoCompraDet = det.idPedidoCompraDet
      LEFT JOIN dbo.PedidoCompra pc ON pc.idPedidoCompra = pcd.idPedidoCompra
      WHERE det.idOrdenCompra=@id ORDER BY det.idOrdenCompraDet`);
  const esRechazada = codigoDeId(h.recordset[0].idEstado) === "rechazado";
  const motivos = await motivosRechazo(esRechazada ? [id] : []);
  const sellos = await sellosDeOrdenes(id);
  return mapOrden(h.recordset[0], d.recordset, motivos.get(String(id)), await mapaUnidades(), sellos.get(String(id)));
}

function mapOrden(o: any, lineas: any[], motivoRechazo?: string, unidades: Record<string, UnidadCompraItem> = {}, sellos?: SellosOrden): Orden {
  // Cuándo la aprobaron: manda la COLUMNA de la orden si la app de Producción la
  // llenó (es el dato de primera mano) y, si no, el renglón de la bitácora. Una de
  // las dos suele estar; cuando no hay ninguna la orden se queda sin fecha y la
  // lista lo dice, en vez de inventar la de emisión —que es otra cosa—.
  const fechaAprobado = o.fechaAprobado?.toISOString?.() ?? (o.fechaAprobado ? String(o.fechaAprobado) : "");
  const aprobacion = fechaAprobado
    ? { fecha: fechaAprobado, usuario: o.aprobadoPor || sellos?.aprobacion?.usuario || undefined }
    : sellos?.aprobacion
      ? { fecha: sellos.aprobacion.fecha, usuario: sellos.aprobacion.usuario }
      : undefined;
  return {
    id: String(o.idOrdenCompra), numero: o.ordenNo ?? "", proveedorId: o.proveedorNo ?? "",
    proveedorNo: o.proveedorNo ?? undefined, proveedorNombre: o.proveedorNombre ?? undefined,
    fecha: (o.fechaEmision?.toISOString?.() ?? o.fechaCreacion?.toISOString?.() ?? "").slice(0, 10),
    currencyCode: o.currencyCode ?? "",
    estado: (codigoDeId(o.idEstado) ?? "abierto") as Orden["estado"],
    versionesArchivadas: Number(o.versionesArchivadas ?? 0),
    motivoRechazo: motivoRechazo || undefined,
    creadoPor: o.creadoPor || undefined,     // quién generó la OC (reportes)
    aprobacion,                              // cuándo la lanzó Aprobación (para "las aprobadas el viernes")
    envioProveedor: envioDeSello(sellos?.envio),  // cuándo se le mandó el PDF al proveedor
    // El ingeniero la corrigió desde Producción (regla 3 de lib/aprobacion-automatica.ts).
    correccionIngeniero: sellos?.correccion
      ? { fecha: sellos.correccion.fecha, usuario: sellos.correccion.usuario || undefined, ultima: !!sellos.correccionEsUltima, rechazo: sellos.rechazo?.fecha }
      : undefined,
    observaciones: o.notaCreador || undefined,   // se imprimen en el PDF del proveedor
    notaInterna: o.notaInterna || undefined,     // mensaje al aprobador; NUNCA sale en el PDF
    // Prioridad (columna opcional: sql/orden_prioridad.sql). Sin la columna, o con un
    // valor raro, se lee como 'normal' —lo de siempre—, que no pinta distintivo.
    prioridad: (o.prioridad === "alta" || o.prioridad === "urgente" ? o.prioridad : "normal") as Prioridad,

    bcNumber: o.bcNo || undefined,           // Nº del Pedido en BC (para recibir/facturar)
    // Deep link al Pedido en BC. FALTABA en modo API: `bcDeepLink` solo se llenaba
    // en mock, así que en producción el botón "Abrir en BC" nunca aparecía y el
    // "Volver a abrir" no abría nada (hacía window.open(undefined)).
    bcDeepLink: (o.bcNo && bcDeepLinkPedido(String(o.bcNo))) || undefined,
    // Último cotejo contra BC (columnas opcionales: sql/orden_chequeo_bc.sql).
    bcCheck: o.bcCheckEstado
      ? {
          estado: String(o.bcCheckEstado) as NonNullable<Orden["bcCheck"]>["estado"],
          detalle: o.bcCheckDetalle || undefined,
          fecha: o.bcCheckFecha?.toISOString?.() ?? undefined,
        }
      : undefined,
    lineas: lineas.map((l): OrdenLinea => ({
      id: String(l.idOrdenCompraDet), tipo: tipoLineaDeSql(l.tipoLinea),
      articuloId: l.itemNo ?? undefined, variantCode: l.variantCode ?? undefined, pedidoLineaId: l.idPedidoCompraDet ? String(l.idPedidoCompraDet) : undefined,
      pedidoNumero: l.pedidoNumero ?? undefined, descripcion: l.descripcion ?? "", cantidad: Number(l.quantity ?? 0),
      // Solo el ARTÍCULO tiene unidad de compra que corregir (1 EST = 255.000 GR).
      // Un cargo, un recurso o un activo fijo no están en esa tabla de BC: su unidad
      // se guarda tal cual y buscarles equivalencia inventaría una que no existe.
      ...(tipoLineaDeSql(l.tipoLinea) === "articulo"
        ? unidadLinea(l.itemNo ?? "", l.unitOfMeasureCode ?? "", unidades)
        : { unidad: l.unitOfMeasureCode ?? "" }),
      almacen: l.locationCode ?? "", precioUnitario: Number(l.directUnitCost ?? 0),
      ivaPct: Number(l.vatPct ?? 0), descuentoPct: Number(l.lineDiscountPct ?? 0) || undefined,
      proyecto: l.jobNo ?? undefined, taskNo: l.taskNo ?? undefined,
      // La casa para la que se pidió, aunque el material entre al almacén y la obra
      // no viaje a BC. Ver SQL_OBRA_SOLICITUD.
      obraSolicitud: l.obraSolicitud ?? undefined,
      chargeNo: l.chargeNo ?? undefined, chargeMethod: l.chargeMethod ?? undefined,
      // Máquina a la que va el repuesto (columna opcional: sql/orden_maquina.sql).
      // Sin este renglón la máquina se guardaba pero la pantalla no la volvía a ver.
      // Solo el N.º: `maquinaNombre` es rótulo del catálogo de BC y no está en SQL a
      // propósito, así que se resuelve en el front y acá queda sin llenar.
      maquinaNo: l.maquinaNo ?? undefined,
      cantidadRecibida: Number(l.quantityRecibida ?? 0), cantidadFacturada: Number(l.quantityFacturada ?? 0),
    })),
  };
}

export interface NewOrdenDB {
  proveedorNo: string; proveedorNombre?: string; currencyCode: string; usuario: string; rol: Role;
  observaciones?: string;   // -> OrdenCompra.notaCreador (sale en el PDF)
  notaInterna?: string;     // -> OrdenCompra.notaInterna (para el aprobador)
  prioridad?: Prioridad;    // -> OrdenCompra.prioridad (columna opcional)
  lineas: {
    tipoLinea: string; itemNo?: string; variantCode?: string; idPedidoCompraDet?: number; descripcion: string; cantidad: number;
    unidad: string; almacen: string; precioUnitario: number; ivaPct: number; descuentoPct?: number; jobNo?: string; taskNo?: string;
    // Solo líneas tipo "cargo": tipo de Item Charge de BC y método de reparto.
    chargeNo?: string; chargeMethod?: string;
    // N.º de la máquina del repuesto (parque GomEqp). Solo el N.º: el nombre es
    // rótulo de pantalla y no viaja ni a SQL ni a BC.
    maquinaNo?: string;
  }[];
}

// Valida las líneas antes de tocar la base: un campo vacío en la UI llega como NaN
// (JSON lo serializa como null) y el INSERT reventaba con un error de SQL ilegible,
// o peor, guardaba una cantidad que no es.
function validarLineasOrden(lineas: NewOrdenDB["lineas"]) {
  if (!Array.isArray(lineas) || !lineas.length) throw new Error("La orden no tiene líneas.");
  for (const l of lineas) {
    const q = Number(l.cantidad), p = Number(l.precioUnitario), iva = Number(l.ivaPct ?? 0);
    const desc = l.descripcion || l.itemNo || "(sin descripción)";
    if (!Number.isFinite(q) || q <= 0) throw new Error(`Cantidad inválida en "${desc}".`);
    if (!Number.isFinite(p) || p < 0) throw new Error(`Precio inválido en "${desc}".`);
    if (!Number.isFinite(iva) || iva < 0 || iva > 100) throw new Error(`IVA inválido en "${desc}".`);
    const d = Number(l.descuentoPct ?? 0);
    if (!Number.isFinite(d) || d < 0 || d > 100) throw new Error(`Descuento inválido en "${desc}".`);
    // Artículo, recurso y activo fijo van a BC con su N.º en el mismo campo ("No."
    // de la línea de compra). Sin N.º, el codeunit se salta la línea EN SILENCIO y
    // la orden queda en BC con una línea de menos — el modo exacto en que se perdió
    // una línea de CP-005172. Se corta acá.
    const tipo = tipoLineaDeSql(l.tipoLinea);
    if (tipo !== "cargo" && !String(l.itemNo ?? "").trim()) {
      throw new Error(`Falta el N.º de ${tipo === "recurso" ? "recurso" : tipo === "activo_fijo" ? "activo fijo" : "artículo"} en "${desc}": sin él Business Central no acepta la línea.`);
    }
  }
}

// Ninguna orden puede consumir una línea DEVUELTA al ingeniero. El filtro de la
// pantalla (pendiente = 0) no alcanza: el borrador de la orden vive en memoria, así
// que se puede armar antes de la devolución y guardarse después, o llegar por una
// pestaña vieja. Sin este corte, la línea quedaba devuelta Y ordenada a la vez.
async function cortarLineasDevueltas(lineas: { idPedidoCompraDet?: number }[]) {
  const ids = [...new Set(lineas.map((l) => Math.trunc(Number(l.idPedidoCompraDet)))
    .filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (!ids.length || !(await ensureLineaEstado())) return;
  await ensureEstados();
  const idDevuelto = await idDeEstado("devuelto");
  const pool = await getPool();
  const r = await pedir(pool).input("e", sql.Int, idDevuelto)
    .query(`SELECT descripcion, itemNo FROM dbo.PedidoCompraDet
             WHERE idEstado=@e AND idPedidoCompraDet IN (${ids.join(",")})`);
  if (r.recordset.length) {
    const nombres = r.recordset.map((l: any) => l.descripcion || l.itemNo).join("; ");
    throw new Error(`No se puede ordenar material que se devolvió al ingeniero: ${nombres}. Quitá esa(s) línea(s) de la orden.`);
  }
}

export async function createOrden(input: NewOrdenDB): Promise<number> {
  validarLineasOrden(input.lineas);
  await cortarLineasDevueltas(input.lineas);
  const pool = await getPool();
  const idAbierto = await idDeEstado("abierto");
  const conCargo = await ensureCargoCols();
  const colsCargo = conCargo ? ",chargeNo,chargeMethod" : "";
  const valsCargo = conCargo ? ",@chargeNo,@chargeMethod" : "";
  // Mientras la columna de la máquina no esté, la orden se crea igual (sin máquina).
  const conMaquina = await ensureMaquinaCol();
  const colMaquina = conMaquina ? ",maquinaNo" : "";
  const valMaquina = conMaquina ? ",@maquinaNo" : "";
  // Si la columna del comentario interno todavía no está, la orden se crea igual.
  const conNotaInterna = await ensureNotaInterna();
  const colNotaInterna = conNotaInterna ? ",notaInterna" : "";
  const valNotaInterna = conNotaInterna ? ",@notaInterna" : "";
  // Igual: sin la columna la orden se crea sin prioridad (se leerá como 'normal').
  const conPrioridad = await ensurePrioridad();
  const colPrioridad = conPrioridad ? ",prioridad" : "";
  const valPrioridad = conPrioridad ? ",@prioridad" : "";
  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    // Consecutivo INTERNO de la app (no tiene nada que ver con la serie C PED de
    // Business Central; el N.º de BC llega después, al lanzarse).
    //
    // El applock serializa SOLO la generación del número, contra otras createOrden.
    // Se probó antes con WITH (UPDLOCK, HOLDLOCK) sobre el SELECT y estaba mal: el
    // único índice de `ordenNo` es filtrado (WHERE ordenNo IS NOT NULL AND
    // esEliminada = 0) y esta consulta no filtra por esEliminada, así que el motor
    // escanea el clustered y se queda con candados sobre TODA dbo.OrdenCompra hasta
    // el commit — que llega después de insertar el encabezado, todas las líneas y la
    // bitácora. Eso además invierte el orden de candados contra updateOrden y
    // cerrarOrden (que tocan PedidoCompraDet primero y OrdenCompra después) y abre
    // un deadlock que antes no existía. Si el applock no se consigue, devuelve < 0
    // sin tirar error y se sigue: queda el comportamiento histórico (el índice único
    // ux_OrdenCompra_ordenNo es la última red).
    //
    // TRY_CAST y no CAST: un ordenNo migrado con otro formato hacía fallar la
    // creación de CUALQUIER orden nueva, no solo la suya.
    await pedirTx(tx).query(
      "EXEC sp_getapplock @Resource='OrdenCompra:consecutivo', @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=10000");
    const max = await pedirTx(tx).query(
      "SELECT MAX(TRY_CAST(SUBSTRING(ordenNo,4,20) AS INT)) AS m FROM dbo.OrdenCompra WHERE ordenNo LIKE 'CP-%'");
    const numero = "CP-" + String((max.recordset[0].m ?? 0) + 1).padStart(6, "0");
    const ins = await pedirTx(tx)
      .input("idEstado", sql.Int, idAbierto)
      .input("ordenNo", sql.NVarChar(50), numero)
      .input("proveedorNo", sql.NVarChar(20), input.proveedorNo)
      .input("proveedorNombre", sql.NVarChar(150), input.proveedorNombre ?? null)
      .input("currencyCode", sql.NVarChar(10), input.currencyCode || null)
      .input("creadoPor", sql.NVarChar(100), input.usuario)
      .input("notaCreador", sql.NVarChar(500), (input.observaciones ?? "").trim() || null)
      .input("notaInterna", sql.NVarChar(500), (input.notaInterna ?? "").trim() || null)
      .input("prioridad", sql.NVarChar(20), input.prioridad && input.prioridad !== "normal" ? input.prioridad : null)
      .query(`INSERT dbo.OrdenCompra (idEstado,ordenNo,proveedorNo,proveedorNombre,currencyCode,fechaEmision,notaCreador${colNotaInterna}${colPrioridad},esEliminada,fechaCreacion,creadoPor)
              OUTPUT INSERTED.idOrdenCompra
              VALUES (@idEstado,@ordenNo,@proveedorNo,@proveedorNombre,@currencyCode,CAST(getdate() AS date),@notaCreador${valNotaInterna}${valPrioridad},0,getdate(),@creadoPor)`);
    const idOrden = ins.recordset[0].idOrdenCompra as number;

    let line = 10000;
    for (const l of input.lineas) {
      await pedirTx(tx)
        .input("idOrdenCompra", sql.Int, idOrden)
        .input("idPedidoCompraDet", sql.Int, l.idPedidoCompraDet ?? null)
        .input("lineNum", sql.Int, line)
        .input("tipoLinea", sql.NVarChar(30), l.tipoLinea)
        .input("descripcion", sql.NVarChar(250), l.descripcion)
        .input("itemNo", sql.NVarChar(50), l.itemNo ?? null)
        .input("variantCode", sql.NVarChar(20), l.variantCode ?? null)
        .input("unitOfMeasureCode", sql.NVarChar(20), l.unidad)
        .input("locationCode", sql.NVarChar(20), l.almacen)
        .input("quantity", sql.Decimal(18, 4), l.cantidad)
        .input("directUnitCost", sql.Decimal(18, 4), l.precioUnitario)
        .input("vatPct", sql.Decimal(9, 4), l.ivaPct)
        .input("lineDiscountPct", sql.Decimal(9, 4), l.descuentoPct ?? 0)
        .input("jobNo", sql.NVarChar(20), l.jobNo ?? null)
        .input("taskNo", sql.NVarChar(15), l.taskNo ?? null)
        .input("creadoPor", sql.NVarChar(100), input.usuario)
        .input("chargeNo", sql.NVarChar(40), l.chargeNo ?? null)
        .input("chargeMethod", sql.NVarChar(20), l.chargeMethod ?? null)
        .input("maquinaNo", sql.NVarChar(20), l.maquinaNo ?? null)
        .query(`INSERT dbo.OrdenCompraDet (idOrdenCompra,idPedidoCompraDet,lineNum,tipoLinea,descripcion,itemNo,variantCode,unitOfMeasureCode,locationCode,quantity,quantityRecibida,quantityFacturada,directUnitCost,vatPct,lineDiscountPct,jobNo,taskNo,fechaCreacion,creadoPor${colsCargo}${colMaquina})
                VALUES (@idOrdenCompra,@idPedidoCompraDet,@lineNum,@tipoLinea,@descripcion,@itemNo,@variantCode,@unitOfMeasureCode,@locationCode,@quantity,0,0,@directUnitCost,@vatPct,@lineDiscountPct,@jobNo,@taskNo,getdate(),@creadoPor${valsCargo}${valMaquina})`);
      // descontar saldo del pedido origen
      if (l.idPedidoCompraDet) {
        await pedirTx(tx).input("id", sql.Int, l.idPedidoCompraDet).input("q", sql.Decimal(18, 4), l.cantidad)
          .query("UPDATE dbo.PedidoCompraDet SET quantityOrdenado = ISNULL(quantityOrdenado,0) + @q WHERE idPedidoCompraDet=@id");
      }
      line += 10000;
    }
    await logMov(tx, { entidad: "orden", idEntidad: idOrden, documentoNo: numero, tipoMovimiento: "creado", estadoNuevo: "abierto", usuario: input.usuario, rol: input.rol });
    await tx.commit();
    return idOrden;
  } catch (e) {
    await tx.rollback();
    throw e;
  }
}

export interface UpdateOrdenDB {
  proveedorNo: string; proveedorNombre?: string; currencyCode: string; usuario: string; rol: Role;
  observaciones?: string;   // -> OrdenCompra.notaCreador (sale en el PDF)
  notaInterna?: string;     // -> OrdenCompra.notaInterna (para el aprobador)
  prioridad?: Prioridad;    // -> OrdenCompra.prioridad (columna opcional)
  lineas: NewOrdenDB["lineas"];
}

// Reescribe una orden ABIERTA/RECHAZADA (encabezado + líneas) y reajusta el saldo
// (quantityOrdenado) de los pedidos de origen: revierte el consumo de las líneas
// viejas y aplica el de las nuevas. Se bloquea si la orden ya tiene recepciones.
export async function updateOrden(id: number, input: UpdateOrdenDB) {
  const pool = await getPool();
  const conCargo = await ensureCargoCols();
  const colsCargo = conCargo ? ",chargeNo,chargeMethod" : "";
  const valsCargo = conCargo ? ",@chargeNo,@chargeMethod" : "";
  // Igual que al crear: sin la columna, editar la orden funciona y la máquina no se
  // guarda. Ojo que este UPDATE BORRA y reinserta las líneas, así que si la columna
  // llegara a faltar acá la máquina se pierde en el edit aunque estuviera guardada.
  const conMaquina = await ensureMaquinaCol();
  const colMaquina = conMaquina ? ",maquinaNo" : "";
  const valMaquina = conMaquina ? ",@maquinaNo" : "";
  const setNotaInterna = (await ensureNotaInterna()) ? ", notaInterna=@notaInterna" : "";
  const setPrioridad = (await ensurePrioridad()) ? ", prioridad=@prioridad" : "";
  const rec = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT COUNT(*) AS n FROM dbo.RecepcionCompra WHERE idOrdenCompra=@id AND esEliminada=0");
  if ((rec.recordset[0]?.n ?? 0) > 0) throw new Error("La orden ya tiene recepciones registradas; no se puede editar.");
  // El proveedor y la moneda ANTERIORES se leen acá, antes de que el UPDATE los
  // pise: son el dato que faltó para reconstruir CP-005183, CP-005249 y CP-005289
  // (el movimiento "editado" decía solo "N línea(s)", así que de qué proveedor
  // venía la orden no quedaba en ninguna parte). `bc_encabezado` registra el cambio
  // en BC; esto registra el cambio de este lado, y también cuando BC lo rechazó.
  const head = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT ordenNo, idEstado, proveedorNo, proveedorNombre, currencyCode FROM dbo.OrdenCompra WHERE idOrdenCompra=@id AND esEliminada=0");
  if (!head.recordset.length) throw new Error("Orden no encontrada.");
  // Misma regla que la pantalla de edición, pero del lado del server: solo se
  // reescribe una orden ABIERTA o RECHAZADA. Protege el caso de la pestaña vieja —
  // Angie abre el editor con la orden abierta, Aprobación la lanza a BC mientras
  // tanto, ella guarda: el SQL quedaría reescrito y BC con las líneas viejas.
  await ensureEstados();
  const estadoActual = codigoDeId(head.recordset[0].idEstado);
  if (estadoActual && estadoActual !== "abierto" && estadoActual !== "rechazado") {
    throw new Error(`La orden ya no está abierta (${NOMBRE_POR_CODIGO[estadoActual] ?? estadoActual}); recargá la pantalla antes de editarla.`);
  }
  const ordenNo = head.recordset[0].ordenNo ?? "";
  const antesProv: string = head.recordset[0].proveedorNo ?? "";
  const antesProvNombre: string = head.recordset[0].proveedorNombre ?? "";
  const antesMoneda: string = head.recordset[0].currencyCode ?? "";
  // Las LÍNEAS de antes, por lo mismo que el proveedor: el movimiento "editado" decía
  // solo "N línea(s)" y con eso, mirando la orden días después, no había forma de
  // saber si le tocaron la cantidad, el precio, o si le quitaron una y pusieron otra.
  const det = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT itemNo, variantCode, descripcion, quantity, directUnitCost FROM dbo.OrdenCompraDet WHERE idOrdenCompra=@id ORDER BY lineNum");
  const antesLineas = det.recordset.map((r: any) => ({
    itemNo: r.itemNo, variantCode: r.variantCode, descripcion: r.descripcion,
    cantidad: Number(r.quantity ?? 0), precioUnitario: Number(r.directUnitCost ?? 0),
  }));
  const lineas = (input.lineas ?? []).filter((l) => l.tipoLinea !== "articulo" || (l.itemNo && l.cantidad > 0) || l.cantidad > 0);
  validarLineasOrden(lineas);   // mismas reglas que al crear (cantidad/precio/IVA/descuento)
  await cortarLineasDevueltas(lineas);
  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    // 1) revertir el saldo consumido por las líneas ACTUALES.
    // Se agrupa por línea de pedido ANTES de restar: en un UPDATE ... FROM JOIN,
    // si dos líneas de la orden apuntan a la misma línea de pedido, SQL Server
    // toca la fila destino UNA sola vez (con una de las dos cantidades) y el saldo
    // quedaría inflado para siempre. Con el SUM el resultado no depende de eso.
    await pedirTx(tx).input("id", sql.Int, id).query(`
      UPDATE pcd SET pcd.quantityOrdenado = ISNULL(pcd.quantityOrdenado,0) - x.q
      FROM dbo.PedidoCompraDet pcd
      JOIN (SELECT idPedidoCompraDet, SUM(quantity) AS q
              FROM dbo.OrdenCompraDet
             WHERE idOrdenCompra = @id AND idPedidoCompraDet IS NOT NULL
             GROUP BY idPedidoCompraDet) x ON x.idPedidoCompraDet = pcd.idPedidoCompraDet`);
    // 2) borrar líneas actuales
    await pedirTx(tx).input("id", sql.Int, id).query("DELETE FROM dbo.OrdenCompraDet WHERE idOrdenCompra=@id");
    // 3) encabezado
    await pedirTx(tx).input("id", sql.Int, id)
      .input("proveedorNo", sql.NVarChar(20), input.proveedorNo)
      .input("proveedorNombre", sql.NVarChar(150), input.proveedorNombre ?? null)
      .input("currencyCode", sql.NVarChar(10), input.currencyCode || null)
      .input("u", sql.NVarChar(100), input.usuario)
      .input("notaCreador", sql.NVarChar(500), (input.observaciones ?? "").trim() || null)
      .input("notaInterna", sql.NVarChar(500), (input.notaInterna ?? "").trim() || null)
      .input("prioridad", sql.NVarChar(20), input.prioridad && input.prioridad !== "normal" ? input.prioridad : null)
      .query(`UPDATE dbo.OrdenCompra SET proveedorNo=@proveedorNo, proveedorNombre=@proveedorNombre, currencyCode=@currencyCode, notaCreador=@notaCreador${setNotaInterna}${setPrioridad}, fechaModificacion=getdate(), modificadoPor=@u WHERE idOrdenCompra=@id`);
    // 4) reinsertar líneas + reaplicar saldo
    let line = 10000;
    for (const l of lineas) {
      await pedirTx(tx)
        .input("idOrdenCompra", sql.Int, id)
        .input("idPedidoCompraDet", sql.Int, l.idPedidoCompraDet ?? null)
        .input("lineNum", sql.Int, line)
        .input("tipoLinea", sql.NVarChar(30), l.tipoLinea)
        .input("descripcion", sql.NVarChar(250), l.descripcion)
        .input("itemNo", sql.NVarChar(50), l.itemNo ?? null)
        .input("variantCode", sql.NVarChar(20), l.variantCode ?? null)
        .input("unitOfMeasureCode", sql.NVarChar(20), l.unidad)
        .input("locationCode", sql.NVarChar(20), l.almacen)
        .input("quantity", sql.Decimal(18, 4), l.cantidad)
        .input("directUnitCost", sql.Decimal(18, 4), l.precioUnitario)
        .input("vatPct", sql.Decimal(9, 4), l.ivaPct)
        .input("lineDiscountPct", sql.Decimal(9, 4), l.descuentoPct ?? 0)
        .input("jobNo", sql.NVarChar(20), l.jobNo ?? null)
        .input("taskNo", sql.NVarChar(15), l.taskNo ?? null)
        .input("creadoPor", sql.NVarChar(100), input.usuario)
        .input("chargeNo", sql.NVarChar(40), l.chargeNo ?? null)
        .input("chargeMethod", sql.NVarChar(20), l.chargeMethod ?? null)
        .input("maquinaNo", sql.NVarChar(20), l.maquinaNo ?? null)
        .query(`INSERT dbo.OrdenCompraDet (idOrdenCompra,idPedidoCompraDet,lineNum,tipoLinea,descripcion,itemNo,variantCode,unitOfMeasureCode,locationCode,quantity,quantityRecibida,quantityFacturada,directUnitCost,vatPct,lineDiscountPct,jobNo,taskNo,fechaCreacion,creadoPor${colsCargo}${colMaquina})
                VALUES (@idOrdenCompra,@idPedidoCompraDet,@lineNum,@tipoLinea,@descripcion,@itemNo,@variantCode,@unitOfMeasureCode,@locationCode,@quantity,0,0,@directUnitCost,@vatPct,@lineDiscountPct,@jobNo,@taskNo,getdate(),@creadoPor${valsCargo}${valMaquina})`);
      if (l.idPedidoCompraDet) {
        await pedirTx(tx).input("id", sql.Int, l.idPedidoCompraDet).input("q", sql.Decimal(18, 4), l.cantidad)
          .query("UPDATE dbo.PedidoCompraDet SET quantityOrdenado = ISNULL(quantityOrdenado,0) + @q WHERE idPedidoCompraDet=@id");
      }
      line += 10000;
    }
    // Qué cambió del ENCABEZADO, dicho con nombre y apellido. Va en un movimiento
    // aparte (filtrable en la bitácora) y no colgado del "editado", porque un
    // cambio de proveedor no es lo mismo que tocar una cantidad: es el que puede
    // dejar la compra a nombre de otro.
    const cambiosEnc: string[] = [];
    if ((antesProv || "").trim().toUpperCase() !== (input.proveedorNo || "").trim().toUpperCase()) {
      const conNombre = (no?: string, nombre?: string) => `${no || "(sin proveedor)"}${nombre ? ` ${nombre}` : ""}`;
      cambiosEnc.push(`Proveedor: ${conNombre(antesProv, antesProvNombre)} → ${conNombre(input.proveedorNo, input.proveedorNombre)}`);
    }
    if ((antesMoneda || "").trim().toUpperCase() !== (input.currencyCode || "").trim().toUpperCase()) {
      cambiosEnc.push(`Moneda: ${antesMoneda || "—"} → ${input.currencyCode || "—"}`);
    }
    if (cambiosEnc.length) {
      await logMov(tx, {
        entidad: "orden", idEntidad: id, documentoNo: ordenNo, tipoMovimiento: "encabezado_cambiado",
        detalle: cambiosEnc.join(" · "), usuario: input.usuario, rol: input.rol,
      });
    }
    // Qué cambió de las líneas. Si no cambió ninguna (el edit tocó solo el encabezado
    // o una nota), se cae al conteo de siempre en vez de mentir con un cambio que no
    // hubo: el "editado" tiene que quedar igual, porque la orden sí se reescribió.
    const cambiosLin = resumirCambiosDeLineas(antesLineas, lineas.map((l) => ({
      itemNo: l.itemNo, variantCode: l.variantCode, descripcion: l.descripcion,
      cantidad: Number(l.cantidad ?? 0), precioUnitario: Number(l.precioUnitario ?? 0),
    })));
    const nArt = lineas.filter((l) => tipoLineaDeSql(l.tipoLinea) !== "cargo").length;
    await logMov(tx, { entidad: "orden", idEntidad: id, documentoNo: ordenNo, tipoMovimiento: "editado", detalle: cambiosLin || `${nArt} línea(s), sin cambios`, usuario: input.usuario, rol: input.rol });
    await tx.commit();
  } catch (e) {
    await tx.rollback();
    throw e;
  }
}

export interface CierreOrden { pendienteDevuelto: number; lineasConPendiente: number }

// Cierra una orden LANZADA que ya no va a recibir el resto del material (el
// proveedor no lo trajo, se descontinuó, se compró en otro lado). Queda en
// "completado" con el motivo en la bitácora.
//
// Lo importante es `devolverSaldo`: el saldo NO RECIBIDO vuelve a las solicitudes
// de origen. Si no se devuelve, esas unidades quedan "ya ordenadas" para siempre
// (quantityOrdenado) y nadie puede volver a comprarlas sin abrir una solicitud
// nueva — el material simplemente se pierde del sistema.
export async function cerrarOrden(
  id: number, motivo: string, usuario: string, rol: Role, devolverSaldo = true,
): Promise<CierreOrden> {
  if (!String(motivo ?? "").trim()) throw new Error("Poné el motivo del cierre: queda en el historial de la orden.");
  await ensureEstados();
  const pool = await getPool();
  const head = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT ordenNo, idEstado FROM dbo.OrdenCompra WHERE idOrdenCompra=@id AND esEliminada=0");
  if (!head.recordset.length) throw new Error("Orden no encontrada.");
  const estadoActual = codigoDeId(head.recordset[0].idEstado);
  // Solo tiene sentido cerrar lo que está en la calle. Una abierta se edita o se
  // deja; una completada ya está cerrada.
  if (estadoActual !== "lanzado") {
    throw new Error(`Solo se puede cerrar una orden lanzada (esta está ${NOMBRE_POR_CODIGO[estadoActual ?? ""] ?? estadoActual}).`);
  }
  const ordenNo = head.recordset[0].ordenNo ?? "";
  const idCompletado = await idDeEstado("completado");

  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    // Lo que quedó sin recibir. Sin los cargos: un flete no tiene saldo que devolver.
    const pend = await pedirTx(tx).input("id", sql.Int, id).query(`
      SELECT ISNULL(SUM(quantity - ISNULL(quantityRecibida,0)),0) AS unidades, COUNT(*) AS lineas
        FROM dbo.OrdenCompraDet
       WHERE idOrdenCompra=@id AND ISNULL(tipoLinea,'articulo') <> 'cargo' AND quantity - ISNULL(quantityRecibida,0) > 0`);
    const pendienteDevuelto = Number(pend.recordset[0]?.unidades ?? 0);
    const lineasConPendiente = Number(pend.recordset[0]?.lineas ?? 0);

    if (devolverSaldo && lineasConPendiente > 0) {
      // Se agrupa por línea de pedido ANTES de restar: en un UPDATE ... FROM JOIN,
      // dos líneas de la orden apuntando a la misma línea de pedido tocarían la
      // fila una sola vez y el saldo quedaría mal (mismo cuidado que updateOrden).
      // El CASE evita dejar quantityOrdenado negativo si los datos vienen sucios.
      await pedirTx(tx).input("id", sql.Int, id).query(`
        UPDATE pcd SET pcd.quantityOrdenado =
          CASE WHEN ISNULL(pcd.quantityOrdenado,0) - x.q < 0 THEN 0 ELSE ISNULL(pcd.quantityOrdenado,0) - x.q END
        FROM dbo.PedidoCompraDet pcd
        JOIN (SELECT idPedidoCompraDet, SUM(quantity - ISNULL(quantityRecibida,0)) AS q
                FROM dbo.OrdenCompraDet
               WHERE idOrdenCompra=@id AND idPedidoCompraDet IS NOT NULL
                 AND ISNULL(tipoLinea,'articulo') <> 'cargo' AND quantity - ISNULL(quantityRecibida,0) > 0
               GROUP BY idPedidoCompraDet) x ON x.idPedidoCompraDet = pcd.idPedidoCompraDet`);
    }

    await pedirTx(tx).input("id", sql.Int, id).input("e", sql.Int, idCompletado).input("u", sql.NVarChar(100), usuario)
      .query("UPDATE dbo.OrdenCompra SET idEstado=@e, fechaModificacion=getdate(), modificadoPor=@u WHERE idOrdenCompra=@id");

    const detalle = pendienteDevuelto > 0
      ? `${motivo} · ${pendienteDevuelto} u. sin recibir ${devolverSaldo ? "devueltas a las solicitudes" : "NO devueltas (quedan consumidas)"}`
      : motivo;
    await logMov(tx, {
      entidad: "orden", idEntidad: id, documentoNo: ordenNo, tipoMovimiento: "cerrado",
      estadoAnterior: "lanzado", estadoNuevo: "completado", detalle, usuario, rol,
    });
    await tx.commit();
    return { pendienteDevuelto, lineasConPendiente };
  } catch (e) {
    await tx.rollback();
    throw e;
  }
}

// Cierra la orden y arma una NUEVA (abierta) con lo que quedó pendiente: el caso
// de "el proveedor entregó la mitad y el resto se lo compro a otro".
// El orden importa: primero cerrar (devuelve el saldo) y después crear (lo vuelve
// a consumir). Al revés, si el cierre fallara, las dos órdenes estarían
// consumiendo el mismo saldo del pedido. Si falla la creación, el cierre ya quedó
// hecho y las líneas volvieron a Solicitudes: se rearma a mano, no se pierde nada.
export async function nuevaOrdenDesdePendiente(
  id: number, motivo: string, usuario: string, rol: Role,
): Promise<{ idOrden: number; numero: string; origen: string }> {
  const pool = await getPool();
  const head = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT ordenNo, bcNo, proveedorNo, proveedorNombre, currencyCode FROM dbo.OrdenCompra WHERE idOrdenCompra=@id AND esEliminada=0");
  if (!head.recordset.length) throw new Error("Orden no encontrada.");
  const h = head.recordset[0];
  const det = await pedir(pool).input("id", sql.Int, id).query(`
    SELECT * FROM dbo.OrdenCompraDet
     WHERE idOrdenCompra=@id AND ISNULL(tipoLinea,'articulo') <> 'cargo' AND quantity - ISNULL(quantityRecibida,0) > 0
     ORDER BY lineNum`);
  if (!det.recordset.length) throw new Error("Esta orden no tiene material pendiente: no hay nada que pasar a una orden nueva.");

  await cerrarOrden(id, motivo, usuario, rol, true);

  // Las líneas se copian tal cual de la orden vieja, así que arrastran su jobNo. Si
  // esa orden es de las viejas (con un almacén metido en el campo obra), la orden
  // nueva nacería envenenada igual que ella: acá no pasa por las rutas HTTP, así que
  // el saneo se hace en este punto.
  const lineasPendientes = await sanearObrasDeLineas(det.recordset.map((l: any) => ({
      // El tipo se ARRASTRA: si el pendiente era un recurso o un activo fijo, la
      // orden nueva tiene que pedirle a BC lo mismo. Con "articulo" fijo, BC iba a
      // buscar un artículo con el N.º del recurso y rechazar la línea.
      tipoLinea: tipoLineaDeSql(l.tipoLinea),
      itemNo: l.itemNo ?? undefined, variantCode: l.variantCode ?? undefined,
      idPedidoCompraDet: l.idPedidoCompraDet ?? undefined,
      descripcion: l.descripcion ?? "",
      cantidad: Number(l.quantity ?? 0) - Number(l.quantityRecibida ?? 0),
      unidad: l.unitOfMeasureCode ?? "", almacen: l.locationCode ?? "",
      precioUnitario: Number(l.directUnitCost ?? 0), ivaPct: Number(l.vatPct ?? 0),
      descuentoPct: Number(l.lineDiscountPct ?? 0) || undefined,
      jobNo: l.jobNo ?? undefined, taskNo: l.taskNo ?? undefined,
      // La MÁQUINA se arrastra por lo mismo que el tipo de línea (el agujero de
      // arriba ya se pagó una vez): el repuesto pendiente sigue siendo para esa
      // máquina, y si la orden nueva naciera sin ella el costo del repuesto que se
      // compra al segundo proveedor queda sin dueño y la máquina pierde su
      // historial — justo lo que esta columna vino a arreglar.
      maquinaNo: l.maquinaNo ?? undefined,
    })));
  const idOrden = await createOrden({
    proveedorNo: h.proveedorNo, proveedorNombre: h.proveedorNombre ?? undefined,
    currencyCode: h.currencyCode ?? "", usuario, rol,
    lineas: lineasPendientes.lineas,
  });

  const nueva = await pedir(pool).input("id", sql.Int, idOrden)
    .query("SELECT ordenNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id");
  const numero = nueva.recordset[0]?.ordenNo ?? "";
  // Deja la traza en las dos puntas: sin esto, en la orden nueva no se ve de dónde
  // salió y en la vieja no se ve a dónde se fue el pendiente.
  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    await logMov(tx, { entidad: "orden", idEntidad: idOrden, documentoNo: numero, tipoMovimiento: "creado",
      // Por su N.º de BC si ya lo tiene: la orden vieja está lanzada (solo esas se
      // cierran), así que en toda la app se la ve como CP-005156, y la bitácora
      // decía CP-000037 — un número que allá no existe.
      detalle: `Con el pendiente de ${h.bcNo || etiquetaInterna(h.ordenNo)}`, usuario, rol });
    await logMov(tx, { entidad: "orden", idEntidad: id, documentoNo: h.ordenNo, tipoMovimiento: "cerrado",
      // El rótulo y no el CP- interno: la orden nueva se muestra "Interno 46" en
      // toda la app, y dejar acá un "CP-000046" manda a buscarlo a BC, donde no
      // existe. (El `documentoNo` sí guarda el ordenNo crudo, que es la llave.)
      detalle: `El pendiente pasó a ${etiquetaInterna(numero)}`, usuario, rol });
    await tx.commit();
  } catch { await tx.rollback(); /* la traza es informativa: no tumbar la operación */ }

  return { idOrden, numero, origen: h.ordenNo };
}

// ¿La orden ya tiene facturas/recepciones registradas? Es la línea que separa
// "todavía se puede corregir" de "ya entró material y hay que ir por devolución".
export async function ordenTieneRecepciones(id: number): Promise<boolean> {
  const pool = await getPool();
  const r = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT COUNT(*) AS n FROM dbo.RecepcionCompra WHERE idOrdenCompra=@id AND esEliminada=0");
  return (r.recordset[0]?.n ?? 0) > 0;
}

export const MSG_NO_REABRIR = "La orden ya tiene facturas/recepciones registradas: no se puede volver a abrir.";

// Descartar una orden que quedó en BORRADOR (Abierta y sin N.º de BC).
//
// Por qué hacía falta: al crear la orden, sus líneas CONSUMEN el saldo de la
// solicitud (quantityOrdenado). Si esa orden se armó por error, hasta hoy no había
// forma de deshacerla: no se puede borrar, no se puede dejar sin líneas
// ("La orden no tiene líneas") y "Cerrar orden" es solo para las LANZADAS. El
// material quedaba secuestrado: la solicitud lo daba por ordenado para siempre y
// Proveeduría tampoco podía devolvérselo al ingeniero. Solo se salía por SQL.
//
// Condiciones (estrictas a propósito): sin N.º de BC —o sea, el pedido nunca se
// creó allá— y sin recepciones. Lo que ya existe en Business Central no se descarta
// desde acá: eso se reabre o se cierra, que es lo que deja rastro en los dos lados.
// RETOMAR una orden que se descartó al devolverle todo el material al ingeniero.
//
// Existe por las que ya pasaron: hasta el arreglo de `devolverLineasDeOrden`, devolver
// TODO el material marcaba la orden como eliminada aunque viviera en Business Central.
// La fila no se borra de verdad (`esEliminada=1`), así que el pedido de BC y el número
// siguen ahí — lo único que hacía falta era poder volver a usarlos, en vez de armarle
// al mismo material una orden nueva y un SEGUNDO pedido en BC.
//
// No revive nada más: la orden vuelve tal como estaba (su estado, su proveedor, su
// cargo) y SIN material, o sea "esperando la corrección". El material corregido se le
// agrega desde la pantalla de edición.
export async function retomarOrdenDescartada(
  ref: string, usuario: string, rol: Role,
): Promise<{ id: number; ordenNo: string; bcNo: string; yaEstaba: boolean }> {
  const n = (ref ?? "").trim();
  if (!n) throw new Error("No se dijo qué orden retomar.");
  const pool = await getPool();
  // La viva primero: si la orden nunca se descartó no hay nada que hacer (`yaEstaba`).
  // Y de las descartadas, la más reciente, por si el mismo N.º de BC quedó en dos.
  const r = await pedir(pool).input("n", sql.NVarChar(50), n).query(
    `SELECT TOP 1 idOrdenCompra, ordenNo, bcNo, esEliminada
       FROM dbo.OrdenCompra
      WHERE bcNo = @n OR ordenNo = @n
      ORDER BY esEliminada ASC, idOrdenCompra DESC`);
  if (!r.recordset.length) throw new Error(`No hay ninguna orden con el número ${n} en la app.`);
  const row = r.recordset[0];
  const id = Number(row.idOrdenCompra);
  const ordenNo = String(row.ordenNo ?? "");
  const bcNo = String(row.bcNo ?? "").trim();
  if (!Number(row.esEliminada)) return { id, ordenNo, bcNo, yaEstaba: true };
  // Sin N.º de BC no hay nada que reusar: una orden que nunca llegó a BC es un
  // borrador, y armar otra es exactamente lo mismo pero sin resucitar una fila.
  if (!bcNo) {
    throw new Error(`La orden ${ordenNo} nunca llegó a Business Central, así que no hay pedido que reusar: armá una orden nueva con este material.`);
  }
  if (await ordenTieneRecepciones(id)) {
    throw new Error(`La orden ${bcNo} tiene recepciones registradas: no se retoma (ese material ya llegó).`);
  }
  await pedir(pool).input("id", sql.Int, id).input("u", sql.NVarChar(100), usuario)
    .query("UPDATE dbo.OrdenCompra SET esEliminada=0, fechaModificacion=getdate(), modificadoPor=@u WHERE idOrdenCompra=@id");
  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    await logMov(tx, {
      entidad: "orden", idEntidad: id, documentoNo: ordenNo, tipoMovimiento: "reabierto",
      detalle: `Orden retomada: se había descartado al devolverle todo el material al ingeniero, pero su pedido ${bcNo} sigue en Business Central. Se le vuelve a agregar el material corregido en vez de crear otro pedido.`,
      usuario, rol,
    });
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }
  return { id, ordenNo, bcNo, yaEstaba: false };
}

export async function descartarOrden(
  id: number, motivo: string, usuario: string, rol: Role,
  // ANULAR una orden que ya vive en BC: quien llama ya dio de baja el pedido allá
  // (bcBorrarPedidoAbierto) y acá dice cómo quedó, para la bitácora. Sin esto, una
  // orden con N.º de BC no se descarta: el rastro tiene que quedar en los dos lados.
  opts?: { bcBaja?: string },
): Promise<{ numero: string; saldoDevuelto: number }> {
  await ensureEstados();
  const pool = await getPool();
  const head = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT ordenNo, idEstado, bcNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id AND esEliminada=0");
  if (!head.recordset.length) throw new Error("Orden no encontrada.");
  const estado = codigoDeId(head.recordset[0].idEstado);
  const bcNo = String(head.recordset[0].bcNo ?? "").trim();
  if (estado !== "abierto" && estado !== "rechazado") {
    throw new Error(`Solo se descarta una orden Abierta o Rechazada; esta está ${estado === "pendiente_aprobacion" ? "esperando aprobación (cancelá el envío primero)" : estado}.`);
  }
  if (bcNo && !opts?.bcBaja) throw new Error(`Esta orden ya existe en Business Central como ${bcNo}: no se descarta desde acá. Usá "Anular orden" (borra el pedido allá) o cerrala, para que quede el rastro en los dos lados.`);
  if (await ordenTieneRecepciones(id)) throw new Error("La orden ya tiene recepciones registradas: no se puede descartar.");

  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    // Cuánto se va a devolver (solo para el mensaje). Va en un SELECT aparte y no en
    // un OUTPUT del UPDATE: en un UPDATE...FROM, el OUTPUT no puede leer columnas de
    // la tabla derivada, y si el motor lo rechaza se cae justo la vía de escape.
    const prev = await pedirTx(tx).input("id", sql.Int, id).query(`
      SELECT ISNULL(SUM(od.quantity), 0) AS q
        FROM dbo.OrdenCompraDet od
        JOIN dbo.PedidoCompraDet pcd ON pcd.idPedidoCompraDet = od.idPedidoCompraDet
       WHERE od.idOrdenCompra = @id AND od.idPedidoCompraDet IS NOT NULL`);
    const saldoDevuelto = Number(prev.recordset[0]?.q ?? 0);
    // Devolver el saldo a las líneas de solicitud. Es EXACTAMENTE el mismo UPDATE que
    // usa updateOrden (probado en producción): agrupado por línea de pedido, porque
    // dos líneas de la orden pueden colgar de la misma.
    await pedirTx(tx).input("id", sql.Int, id).query(`
      UPDATE pcd SET pcd.quantityOrdenado = ISNULL(pcd.quantityOrdenado,0) - x.q
      FROM dbo.PedidoCompraDet pcd
      JOIN (SELECT idPedidoCompraDet, SUM(quantity) AS q
              FROM dbo.OrdenCompraDet
             WHERE idOrdenCompra = @id AND idPedidoCompraDet IS NOT NULL
             GROUP BY idPedidoCompraDet) x ON x.idPedidoCompraDet = pcd.idPedidoCompraDet`);
    await pedirTx(tx).input("id", sql.Int, id).input("u", sql.NVarChar(100), usuario)
      .query("UPDATE dbo.OrdenCompra SET esEliminada=1, fechaModificacion=getdate(), modificadoPor=@u WHERE idOrdenCompra=@id");
    await logMov(tx, {
      entidad: "orden", idEntidad: id, documentoNo: head.recordset[0].ordenNo ?? "",
      tipoMovimiento: "eliminado", estadoAnterior: estado,
      detalle: `${opts?.bcBaja ? "Orden anulada" : "Borrador descartado"}${motivo ? ` · Motivo: ${motivo}` : ""}${saldoDevuelto > 0 ? ` · ${saldoDevuelto} u. volvieron a la solicitud` : ""}${opts?.bcBaja ? ` · ${opts.bcBaja}` : ""}`,
      usuario, rol,
    });
    await tx.commit();
    return { numero: head.recordset[0].ordenNo ?? "", saldoDevuelto };
  } catch (e) { await tx.rollback(); throw e; }
}

// DEVOLVER AL INGENIERO líneas que ya están dentro de una ORDEN (Abierta o
// Rechazada). Es el camino que faltaba: la variante, la medida o el grado del material
// los define QUIEN PIDE, no Proveeduría, así que cuando una orden se rechaza por eso
// (CP-005154, "Falta variante") el material tiene que volver a manos del ingeniero.
// Hasta hoy no se podía: la línea ya tenía orden —y con orden no se devuelve— y la
// orden ya existía en BC —y así no se descarta—, o sea que la única salida era que
// Proveeduría eligiera la variante, que es justo lo que no le toca.
//
// Lo que hace, en una sola transacción: le SACA las líneas a la orden (devolviéndole
// el saldo a la solicitud, con el mismo UPDATE agrupado que usa updateOrden) y recién
// entonces las marca devueltas. Si la orden se queda sin material, se descarta.
//
// Lo que NO hace: tocar Business Central. El pedido de allá lo re-sincroniza quien
// llama (mismo camino que editar la orden), y si la orden se descarta y ya existía en
// BC hay que darla de baja a mano — esta función devuelve `bcNo` justamente para
// poder decirlo. Borrar un pedido en BC no es algo que la app pueda decidir sola.
export async function devolverLineasDeOrden(
  idOrden: number, lineaIds: number[], motivo: string, usuario: string, rol: Role,
): Promise<{ ordenNo: string; bcNo: string; devueltas: number; nombres: string[]; ordenDescartada: boolean; ordenVacia: boolean; pedidos: string[] }> {
  if (!lineaIds?.length) throw new Error("No se eligió ninguna línea para devolver.");
  if (!String(motivo ?? "").trim()) throw new Error("Escribí el motivo: es lo que el ingeniero va a leer para saber qué corregir.");
  if (!(await ensureLineaEstado())) throw new Error("La base todavía no tiene la columna dbo.PedidoCompraDet.idEstado, que es donde se marca la línea devuelta.");
  await ensureEstados();
  const pool = await getPool();

  const head = await pedir(pool).input("id", sql.Int, idOrden)
    .query("SELECT ordenNo, idEstado, bcNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id AND esEliminada=0");
  if (!head.recordset.length) throw new Error("Orden no encontrada.");
  const estado = codigoDeId(head.recordset[0].idEstado);
  const ordenNo = String(head.recordset[0].ordenNo ?? "");
  const bcNo = String(head.recordset[0].bcNo ?? "").trim();
  if (estado !== "abierto" && estado !== "rechazado") {
    throw new Error(`Solo se devuelve material de una orden Abierta o Rechazada; esta está ${estado === "pendiente_aprobacion" ? "esperando aprobación (cancelá el envío primero)" : estado}.`);
  }
  if (await ordenTieneRecepciones(idOrden)) throw new Error("La orden ya tiene recepciones registradas: ese material ya llegó y no se devuelve al ingeniero.");

  const det = await pedir(pool).input("id", sql.Int, idOrden).query(
    `SELECT od.idOrdenCompraDet, od.idPedidoCompraDet, od.tipoLinea, od.descripcion, od.quantity,
            od.quantityRecibida, od.quantityFacturada, pcd.idPedidoCompra
       FROM dbo.OrdenCompraDet od
       LEFT JOIN dbo.PedidoCompraDet pcd ON pcd.idPedidoCompraDet = od.idPedidoCompraDet
      WHERE od.idOrdenCompra = @id`);
  const porId = new Map<number, any>(det.recordset.map((l: any) => [Number(l.idOrdenCompraDet), l]));

  const aDevolver: any[] = [];
  for (const lid of lineaIds) {
    const l = porId.get(Number(lid));
    if (!l) throw new Error(`La línea ${lid} no es de esta orden.`);
    const nombre = String(l.descripcion || `Línea ${lid}`);
    // Solo el material de inventario viene de una solicitud: un cargo, un recurso o
    // un activo fijo no tienen a quién devolvérselos.
    if (tipoLineaDeSql(l.tipoLinea) !== "articulo") throw new Error(`${nombre}: no es material de una solicitud (es ${tipoLineaDeSql(l.tipoLinea) === "cargo" ? "un cargo" : tipoLineaDeSql(l.tipoLinea) === "recurso" ? "un recurso" : "un activo fijo"}), así que no se devuelve al ingeniero. Quitala editando la orden.`);
    if (!l.idPedidoCompraDet) throw new Error(`${nombre}: esta línea no viene de una solicitud (se agregó a mano), así que no hay a quién devolvérsela. Quitala editando la orden.`);
    if (Number(l.quantityRecibida ?? 0) > 0 || Number(l.quantityFacturada ?? 0) > 0) {
      throw new Error(`${nombre}: ya tiene recibido/facturado, no se puede devolver.`);
    }
    // La línea dice de qué solicitud viene, pero esa solicitud tiene que EXISTIR: si
    // el enlace quedó colgando (línea borrada del otro lado), devolverla sacaría el
    // material de la orden sin que nadie lo reciba de vuelta. Mejor frenar y decirlo.
    if (!Number.isFinite(Number(l.idPedidoCompra))) {
      throw new Error(`${nombre}: la solicitud de origen ya no existe, así que no hay a quién devolvérsela. Quitala editando la orden.`);
    }
    aDevolver.push(l);
  }
  const ids = aDevolver.map((l) => Number(l.idOrdenCompraDet));
  const nombres = aDevolver.map((l) => String(l.descripcion || `Línea ${l.idOrdenCompraDet}`));
  // ¿Queda material en la orden?
  //
  // Sin material y SIN N.º de BC es un borrador que no le sirve a nadie: se descarta.
  // Pero si la orden YA VIVE EN BC no se descarta, y esto no es un gusto: es la misma
  // regla que la app ya tiene escrita en el otro camino de baja (`descartarOrden`
  // PROHÍBE descartar una orden con bcNo, más abajo). Que la devolución sí la borrara
  // era una incoherencia, y tenía dos costos: el pedido de BC quedaba huérfano allá, y
  // cuando el ingeniero corregía el material había que armarle una orden NUEVA — o
  // sea un segundo pedido en BC por el mismo material.
  //
  // Se queda Abierta/Rechazada y con cero líneas, que es exactamente "esperando la
  // corrección del ingeniero" (`ordenEsperaCorreccion` en lib/helpers.ts lo deriva de
  // ahí: no hace falta una columna, porque la ÚNICA forma de que una orden quede sin
  // artículos es esta devolución — guardar con cero líneas está prohibido).
  const quedan = det.recordset.filter((l: any) => tipoLineaDeSql(l.tipoLinea) !== "cargo" && !ids.includes(Number(l.idOrdenCompraDet)));
  const ordenVacia = quedan.length === 0 && !!bcNo;
  const ordenDescartada = quedan.length === 0 && !bcNo;

  // Líneas de solicitud agrupadas por solicitud: la devolución se escribe POR PEDIDO
  // (su nota, su estado, su movimiento), y una orden puede mezclar varias.
  const porPedido = new Map<number, number[]>();
  for (const l of aDevolver) {
    const k = Number(l.idPedidoCompra);
    porPedido.set(k, [...(porPedido.get(k) ?? []), Number(l.idPedidoCompraDet)]);
  }

  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    // 1) devolverle el saldo a la solicitud SOLO por las líneas que se van. Mismo
    //    UPDATE agrupado de updateOrden/descartarOrden: dos líneas de la orden pueden
    //    colgar de la misma línea de solicitud y en un JOIN eso se toca una sola vez.
    const reqSaldo = pedirTx(tx).input("id", sql.Int, idOrden);
    const paramsIds = ids.map((x, i) => { reqSaldo.input(`l${i}`, sql.Int, x); return `@l${i}`; });
    await reqSaldo.query(`
      UPDATE pcd SET pcd.quantityOrdenado =
        CASE WHEN ISNULL(pcd.quantityOrdenado,0) - x.q < 0 THEN 0 ELSE ISNULL(pcd.quantityOrdenado,0) - x.q END
      FROM dbo.PedidoCompraDet pcd
      JOIN (SELECT idPedidoCompraDet, SUM(quantity) AS q
              FROM dbo.OrdenCompraDet
             WHERE idOrdenCompra = @id AND idPedidoCompraDet IS NOT NULL
               AND idOrdenCompraDet IN (${paramsIds.join(",")})
             GROUP BY idPedidoCompraDet) x ON x.idPedidoCompraDet = pcd.idPedidoCompraDet`);

    // 2) sacarle las líneas a la orden
    const reqDel = pedirTx(tx).input("id", sql.Int, idOrden);
    const paramsDel = ids.map((x, i) => { reqDel.input(`d${i}`, sql.Int, x); return `@d${i}`; });
    await reqDel.query(`DELETE FROM dbo.OrdenCompraDet WHERE idOrdenCompra=@id AND idOrdenCompraDet IN (${paramsDel.join(",")})`);

    // 3) marcar devueltas las líneas de cada solicitud (ya sin saldo comprometido)
    for (const [idPedido, idsLinea] of porPedido) {
      const cab = await pedirTx(tx).input("id", sql.Int, idPedido)
        .query("SELECT pedidoNo, idEstado, notaCreador FROM dbo.PedidoCompra WHERE idPedidoCompra=@id");
      if (!cab.recordset.length) continue;
      const idDevuelto = await idDeEstado("devuelto");
      const lineasPedido = await pedirTx(tx).input("id", sql.Int, idPedido)
        .query("SELECT idPedidoCompraDet, idEstado, descripcion FROM dbo.PedidoCompraDet WHERE idPedidoCompra=@id");
      const yaDevueltas = new Set<number>([
        ...lineasPedido.recordset.filter((l: any) => l.idEstado === idDevuelto).map((l: any) => Number(l.idPedidoCompraDet)),
        ...idsLinea,
      ]);
      const pedidoDevuelto = lineasPedido.recordset.every((l: any) => yaDevueltas.has(Number(l.idPedidoCompraDet)));
      const nombresPedido = lineasPedido.recordset
        .filter((l: any) => idsLinea.includes(Number(l.idPedidoCompraDet)))
        .map((l: any) => String(l.descripcion || `Línea ${l.idPedidoCompraDet}`));
      await marcarLineasDevueltasTx(tx, {
        idPedido, pedidoNo: cab.recordset[0].pedidoNo ?? "", idEstadoPedido: cab.recordset[0].idEstado,
        notaPrevia: cab.recordset[0].notaCreador ?? "",
        idsLinea, nombres: nombresPedido, pedidoDevuelto, motivo, usuario, rol,
        origen: `Devuelta desde la orden ${bcNo || ordenNo}`,
      });
    }

    // 4) la orden: se descarta si se quedó sin material, o queda con el resto
    const detalleOrden = `${nombres.length} línea(s) devuelta(s) al ingeniero: ${nombres.join("; ")} · Motivo: ${motivo}`;
    if (ordenDescartada) {
      await pedirTx(tx).input("id", sql.Int, idOrden).input("u", sql.NVarChar(100), usuario)
        .query("UPDATE dbo.OrdenCompra SET esEliminada=1, fechaModificacion=getdate(), modificadoPor=@u WHERE idOrdenCompra=@id");
      await logMov(tx, {
        entidad: "orden", idEntidad: idOrden, documentoNo: ordenNo, tipoMovimiento: "eliminado",
        estadoAnterior: estado, detalle: `Orden descartada · ${detalleOrden}`, usuario, rol,
      });
    } else if (ordenVacia) {
      // Se queda esperando el material corregido, con su N.º de BC intacto.
      await pedirTx(tx).input("id", sql.Int, idOrden).input("u", sql.NVarChar(100), usuario)
        .query("UPDATE dbo.OrdenCompra SET fechaModificacion=getdate(), modificadoPor=@u WHERE idOrdenCompra=@id");
      await logMov(tx, {
        entidad: "orden", idEntidad: idOrden, documentoNo: ordenNo, tipoMovimiento: "editado",
        detalle: `Orden sin material: espera la corrección del ingeniero (conserva el N.º ${bcNo}) · ${detalleOrden}`,
        usuario, rol,
      });
    } else {
      await pedirTx(tx).input("id", sql.Int, idOrden).input("u", sql.NVarChar(100), usuario)
        .query("UPDATE dbo.OrdenCompra SET fechaModificacion=getdate(), modificadoPor=@u WHERE idOrdenCompra=@id");
      await logMov(tx, {
        entidad: "orden", idEntidad: idOrden, documentoNo: ordenNo, tipoMovimiento: "editado",
        detalle: detalleOrden, usuario, rol,
      });
    }
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }

  return {
    ordenNo, bcNo, devueltas: aDevolver.length, nombres, ordenDescartada, ordenVacia,
    pedidos: [...porPedido.keys()].map(String),
  };
}

// `mov` cambia cómo queda en la bitácora: el tipo propio y un detalle que no es un
// "Motivo:" (la orden que se lanza sin aprobación dice POR QUÉ no pasó por Luis).
export async function setOrdenEstado(id: number, estado: string, usuario: string, rol: Role, motivo?: string, bcNumber?: string, mov?: { tipoMovimiento?: string; detalle?: string }) {
  const pool = await getPool();
  // Con material ya recibido/facturado, reabrir es corregir una orden que en BC ya
  // tiene recepciones registradas: quedaría descuadrada y allá tampoco se puede
  // des-lanzar. Se corta acá además de en la pantalla (pestaña vieja, llamada directa).
  if (estado === "abierto" && await ordenTieneRecepciones(id)) throw new Error(MSG_NO_REABRIR);
  const prev = await pedir(pool).input("id", sql.Int, id).query("SELECT idEstado, ordenNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id");
  const idEstado = await idDeEstado(estado);
  // Si BC devolvió el Nº del pedido, lo guardamos en bcNo (una vez creado en BC,
  // el reintento solo relanza y la recepción/factura ya lo encuentran).
  const req = pedir(pool).input("id", sql.Int, id).input("e", sql.Int, idEstado).input("u", sql.NVarChar(100), usuario);
  let setBc = "";
  if (bcNumber) { req.input("bcno", sql.NVarChar(20), bcNumber); setBc = ", bcNo=@bcno, syncedToBc=1"; }
  await req.query(`UPDATE dbo.OrdenCompra SET idEstado=@e, fechaModificacion=getdate(), modificadoPor=@u${setBc} WHERE idOrdenCompra=@id`);
  const tipo = mov?.tipoMovimiento
    ?? (estado === "pendiente_aprobacion" ? "enviado_aprobacion" : estado === "lanzado" ? "aprobado_lanzado" : estado === "abierto" ? "reabierto" : estado);
  const detalle = [mov?.detalle, motivo ? `Motivo: ${motivo}` : ""].filter(Boolean).join(" · ") || undefined;
  const tx = new sql.Transaction(pool); await tx.begin();
  await logMov(tx, { entidad: "orden", idEntidad: id, documentoNo: prev.recordset[0]?.ordenNo ?? "", tipoMovimiento: tipo, estadoAnterior: codigoDeId(prev.recordset[0]?.idEstado), estadoNuevo: estado, detalle, usuario, rol });
  await tx.commit();
}

// Re-apuntar la orden a OTRO pedido de Business Central. No toca el estado ni las
// líneas: cambia el único dato con el que Bodega recibe y Contabilidad factura.
//
// Hace falta porque en BC un pedido no se corrige, se borra y se crea otro. Sin esto
// la orden queda amarrada de por vida al número viejo: reenviarla a aprobación solo
// reescribe las líneas del pedido que ya no existe, y descartarla está prohibido
// justamente por tener bcNo. El número VIEJO queda en la bitácora: dentro de tres
// meses, cuando las fechas no calcen, esa línea es la única explicación.
export async function setOrdenBcNumber(
  id: number, bcNo: string, usuario: string, rol: Role, motivo?: string, anterior?: string,
) {
  const pool = await getPool();
  const prev = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT ordenNo, bcNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id AND esEliminada=0");
  if (!prev.recordset.length) throw new Error("Orden no encontrada.");
  const viejo = String(anterior ?? prev.recordset[0].bcNo ?? "").trim();
  await pedir(pool)
    .input("id", sql.Int, id).input("bcno", sql.NVarChar(20), bcNo).input("u", sql.NVarChar(100), usuario)
    .query("UPDATE dbo.OrdenCompra SET bcNo=@bcno, syncedToBc=1, fechaModificacion=getdate(), modificadoPor=@u WHERE idOrdenCompra=@id");
  const tx = new sql.Transaction(pool); await tx.begin();
  await logMov(tx, {
    entidad: "orden", idEntidad: id, documentoNo: prev.recordset[0]?.ordenNo ?? "",
    tipoMovimiento: "bc_renumerado",
    detalle: [`N.º de Business Central: ${viejo || "(ninguno)"} → ${bcNo}`, motivo ? `Motivo: ${motivo}` : ""].filter(Boolean).join(" · "),
    usuario, rol,
  });
  await tx.commit();
}

// Adoptar en la orden el IVA que BC va a contabilizar (código de artículo/cargo → %).
//
// El IVA% de la app es solo su estimado: no viaja a BC, que lo calcula con el grupo
// de IVA del proveedor cruzado con el del artículo. Cuando no coinciden, el total de
// la orden, el del PDF que firma el proveedor y el que ve quien aprueba quedan mal
// (CP-005254: la app decía 0% y BC cobra 13%). Esto los alinea SIN tocar BC: BC es la
// fuente, la app copia. Si el que está mal es el de BC, se corrige allá el grupo de
// IVA y se vuelve a correr esto.
export async function aplicarIvaDeBcEnOrden(
  id: number, porCodigo: Record<string, number>, usuario: string, rol: Role,
): Promise<{ ordenNo: string; cambiadas: number; detalle: string[] }> {
  const pool = await getPool();
  const head = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT ordenNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id AND esEliminada=0");
  if (!head.recordset.length) throw new Error("Orden no encontrada.");
  const ordenNo = String(head.recordset[0].ordenNo ?? "");

  const det = await pedir(pool).input("id", sql.Int, id).query(
    `SELECT idOrdenCompraDet, tipoLinea, itemNo, ${await ensureCargoCols() ? "chargeNo" : "NULL AS chargeNo"}, descripcion, vatPct
       FROM dbo.OrdenCompraDet WHERE idOrdenCompra=@id`);

  const norm = (x: any) => String(x ?? "").trim().toUpperCase();
  const cambios: { idLinea: number; de: number; a: number; nombre: string }[] = [];
  for (const l of det.recordset) {
    // El itemNo de una línea puede traer la variante pegada ("M11-0081 -VAR 12"): el
    // código con el que BC nombra la línea es el pelado.
    const code = tipoLineaDeSql(l.tipoLinea) === "cargo" ? norm(l.chargeNo) : norm(codigoDeItem(String(l.itemNo ?? "")));
    if (!code || !(code in porCodigo)) continue;
    const nuevo = Number(porCodigo[code]);
    const viejo = Number(l.vatPct ?? 0);
    if (!Number.isFinite(nuevo) || Math.abs(nuevo - viejo) < 1e-9) continue;
    cambios.push({ idLinea: Number(l.idOrdenCompraDet), de: viejo, a: nuevo, nombre: String(l.descripcion || code) });
  }
  if (!cambios.length) return { ordenNo, cambiadas: 0, detalle: [] };

  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    for (const c of cambios) {
      await pedirTx(tx).input("id", sql.Int, c.idLinea).input("p", sql.Decimal(9, 4), c.a)
        .query("UPDATE dbo.OrdenCompraDet SET vatPct=@p WHERE idOrdenCompraDet=@id");
    }
    const detalle = cambios.map((c) => `${c.nombre}: ${c.de}% → ${c.a}%`);
    await logMov(tx, {
      entidad: "orden", idEntidad: id, documentoNo: ordenNo, tipoMovimiento: "editado",
      detalle: `IVA alineado con Business Central · ${detalle.join(" · ")}`, usuario, rol,
    });
    await tx.commit();
    return { ordenNo, cambiadas: cambios.length, detalle };
  } catch (e) { await tx.rollback(); throw e; }
}

// Dejar en la bitácora que a ESTE pedido se le quitó el IVA en Business Central.
//
// El cambio vive allá (el grupo de IVA de las líneas), no en ninguna columna de acá:
// sin esta línea, dentro de tres meses el pedido aparece en 0% y nada dice quién lo
// puso así ni cuándo. Es el mismo criterio del N.º de BC corregido.
export async function anotarIvaExoneradoEnBc(
  id: number, detalle: string, usuario: string, rol: Role,
): Promise<string> {
  const pool = await getPool();
  const prev = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT ordenNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id AND esEliminada=0");
  if (!prev.recordset.length) throw new Error("Orden no encontrada.");
  const ordenNo = String(prev.recordset[0].ordenNo ?? "");
  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    await logMov(tx, {
      entidad: "orden", idEntidad: id, documentoNo: ordenNo,
      tipoMovimiento: "bc_iva_exento", detalle, usuario, rol,
    });
    await tx.commit();
    return ordenNo;
  } catch (e) { await tx.rollback(); throw e; }
}

// CORREGIR EL PRECIO de líneas de una orden que ya tiene material recibido (ver
// lib/corregir-precio.ts). Se llama DESPUÉS de que BC aceptó el precio nuevo.
//
// A diferencia de updateOrden, el precio se cambia EN SU LUGAR: updateOrden borra y
// reinserta las líneas, y con recepciones eso dejaría cada RecepcionCompraDet
// apuntando a un idOrdenCompraDet que ya no existe. Acá no se borra nada.
//
// Lo que se recalcula: el total guardado de las recepciones que siguen EN REVISIÓN
// (es el "Total est." de Archivo). Las ya facturadas no: su importe es el de su factura.
// Y a sus líneas se les FIJA el precio con que se facturaron (precioFactura), porque la
// pantalla muestra el precio de la orden cuando la recepción no tiene uno propio: sin
// esto, una factura vieja pasaba a mostrar el precio nuevo.
export async function corregirPreciosOrden(
  idOrden: number, cambios: { idOrdenCompraDet: number; precio: number }[], detalle: string, usuario: string, rol: Role,
): Promise<{ ordenNo: string; recepcionesRecalculadas: number }> {
  if (!cambios.length) throw new Error("No vino ningún precio que cambiar.");
  const pool = await getPool();
  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    const ord = await pedirTx(tx).input("id", sql.Int, idOrden)
      .query("SELECT ordenNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id AND esEliminada=0");
    if (!ord.recordset.length) throw new Error("Orden no encontrada.");
    const ordenNo = String(ord.recordset[0].ordenNo ?? "");
    for (const c of cambios) {
      // La línea tiene que ser de ESTA orden y no estar facturada completa: lo mismo
      // que validó la pantalla, pero contra lo que hay ahora en la base.
      const r = await pedirTx(tx).input("d", sql.Int, c.idOrdenCompraDet).input("o", sql.Int, idOrden)
        .query(`SELECT descripcion, quantity, ISNULL(quantityFacturada,0) AS facturada, directUnitCost AS precioAntes
                  FROM dbo.OrdenCompraDet WHERE idOrdenCompraDet=@d AND idOrdenCompra=@o`);
      const l = r.recordset[0];
      if (!l) throw new Error(`La línea ${c.idOrdenCompraDet} no es de esta orden. Recargá la página.`);
      if (Number(l.quantity) > 0 && Number(l.facturada) >= Number(l.quantity) - 1e-6) {
        throw new Error(`«${l.descripcion}» ya está facturada completa: su precio ya no se cambia.`);
      }
      if (l.precioAntes != null) {
        await pedirTx(tx).input("d", sql.Int, c.idOrdenCompraDet).input("antes", sql.Decimal(18, 4), Number(l.precioAntes))
          .query(`UPDATE d SET precioFactura=@antes
                    FROM dbo.RecepcionCompraDet d
                    JOIN dbo.RecepcionCompra r ON r.idRecepcionCompra = d.idRecepcionCompra
                   WHERE d.idOrdenCompraDet=@d AND d.precioFactura IS NULL AND r.esEliminada=0
                     AND LTRIM(RTRIM(ISNULL(r.numeroFactura,''))) <> ''`);
      }
      await pedirTx(tx).input("d", sql.Int, c.idOrdenCompraDet).input("p", sql.Decimal(18, 4), c.precio)
        .query("UPDATE dbo.OrdenCompraDet SET directUnitCost=@p WHERE idOrdenCompraDet=@d");
    }
    const rec = await pedirTx(tx).input("o", sql.Int, idOrden).query(`
      UPDATE r SET total = x.total
        FROM dbo.RecepcionCompra r
        JOIN (SELECT d.idRecepcionCompra,
                     ROUND(SUM(d.quantityRecibida * ISNULL(d.precioFactura, ISNULL(o.directUnitCost,0))
                               * (1 - ISNULL(o.lineDiscountPct,0) / 100.0)), 2) AS total
                FROM dbo.RecepcionCompraDet d
                JOIN dbo.OrdenCompraDet o ON o.idOrdenCompraDet = d.idOrdenCompraDet
               GROUP BY d.idRecepcionCompra) x ON x.idRecepcionCompra = r.idRecepcionCompra
       WHERE r.idOrdenCompra=@o AND r.esEliminada=0 AND LTRIM(RTRIM(ISNULL(r.numeroFactura,'')))=''`);
    await logMov(tx, { entidad: "orden", idEntidad: idOrden, documentoNo: ordenNo, tipoMovimiento: MOV_PRECIO_CORREGIDO, detalle, usuario, rol });
    await tx.commit();
    return { ordenNo, recepcionesRecalculadas: Number(rec.rowsAffected?.[0] ?? 0) };
  } catch (e) { await tx.rollback(); throw e; }
}

// ----------------------------------------------------------------- RECEPCIONES
export interface NewRecepcionDB {
  idOrdenCompra: number; numeroFactura: string; fechaFactura: string; fechaRecepcion: string; fechaRegistro: string;
  total: number; usuario: string; rol: Role;
  lineas: { idOrdenCompraDet: number; cantidadRecibida: number; precioFactura?: number }[];
  // N.º de la factura que quedó registrada EN BC (lo devuelve BC al registrar).
  bcFacturaNo?: string;
  // Línea extra para la BITÁCORA de esta recepción. Hoy la usa la CONCILIACIÓN:
  // la recepción se guarda acá sin postear en BC porque BC ya la tenía, y eso hay
  // que poder leerlo después (si no, en la bitácora se ve igual que un registro
  // normal y nadie entiende por qué en BC quedó con otra fecha).
  nota?: string;
}

// El N.º de factura de BC vive en una columna que se agrega con
// sql/recepcion_bc_factura.sql. Todo lo de acá tolera que NO esté: sin ella la
// recepción se guarda igual y el número simplemente no se muestra. Una migración
// pendiente no puede impedir que Bodega reciba material.
let hayColBcFactura: boolean | null = null;
async function colBcFacturaExiste(): Promise<boolean> {
  if (hayColBcFactura !== null) return hayColBcFactura;
  try {
    const pool = await getPool();
    const r = await pedir(pool).query("SELECT COL_LENGTH('dbo.RecepcionCompra','bcFacturaNo') AS len");
    hayColBcFactura = r.recordset[0]?.len != null;
  } catch {
    hayColBcFactura = false;
  }
  return hayColBcFactura;
}

export async function createRecepcion(input: NewRecepcionDB): Promise<number> {
  const pool = await getPool();
  const tx = new sql.Transaction(pool); await tx.begin();
  // MODO 2: si la factura viene EN REVISIÓN (sin número), solo se recibe el
  // material; NO se sube lo facturado ni se cierra la orden. Kattya registra
  // la factura después vía setRecepcionFactura.
  const enRevision = !String(input.numeroFactura ?? "").trim();
  try {
    const ord = await pedirTx(tx).input("id", sql.Int, input.idOrdenCompra).query("SELECT ordenNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id");
    const ordenNo = ord.recordset[0]?.ordenNo ?? "";
    // Misma factura dos veces en la misma orden = registro duplicado (doble envío o
    // error de dedo). Se corta acá: en contabilidad una factura repetida se paga dos
    // veces. En revisión (sin número) no aplica.
    if (!enRevision) {
      const dup = await pedirTx(tx)
        .input("id", sql.Int, input.idOrdenCompra).input("f", sql.NVarChar(40), String(input.numeroFactura).trim())
        .query("SELECT COUNT(*) AS n FROM dbo.RecepcionCompra WHERE idOrdenCompra=@id AND esEliminada=0 AND LTRIM(RTRIM(numeroFactura))=@f");
      if ((dup.recordset[0]?.n ?? 0) > 0) {
        throw new Error(`La factura ${input.numeroFactura} ya está registrada en ${ordenNo}. Revisá "Facturas digitadas" antes de volver a registrarla.`);
      }
    }
    const numero = await siguienteRecepcionNo(tx);
    // El N.º de BC entra en el mismo INSERT, pero solo si la columna ya está: se
    // pregunta antes en vez de romper el registro por una migración pendiente.
    const bcNo = String(input.bcFacturaNo ?? "").trim().slice(0, 50);
    const conBc = !!bcNo && (await colBcFacturaExiste());
    const rq = pedirTx(tx)
      .input("idOrdenCompra", sql.Int, input.idOrdenCompra)
      .input("recepcionNo", sql.NVarChar(50), numero)
      .input("numeroFactura", sql.NVarChar(40), input.numeroFactura)
      .input("fechaFactura", sql.Date, input.fechaFactura)
      .input("fechaRecepcion", sql.Date, input.fechaRecepcion)
      .input("fechaRegistro", sql.Date, input.fechaRegistro)
      .input("total", sql.Decimal(18, 2), input.total)
      .input("creadoPor", sql.NVarChar(100), input.usuario);
    if (conBc) rq.input("bcFacturaNo", sql.NVarChar(50), bcNo);
    const ins = await rq
      .query(`INSERT dbo.RecepcionCompra (idOrdenCompra,recepcionNo,numeroFactura,fechaFactura,fechaRecepcion,fechaRegistro,total,esEliminada,fechaCreacion,creadoPor${conBc ? ",bcFacturaNo" : ""})
              OUTPUT INSERTED.idRecepcionCompra
              VALUES (@idOrdenCompra,@recepcionNo,@numeroFactura,@fechaFactura,@fechaRecepcion,@fechaRegistro,@total,0,getdate(),@creadoPor${conBc ? ",@bcFacturaNo" : ""})`);
    const idRec = ins.recordset[0].idRecepcionCompra as number;

    // Guard de SOBRE-RECEPCIÓN: la cantidad se acotaba solo en el cliente, así que
    // un POST repetido (retry, doble envío con red lenta) podía dejar
    // quantityRecibida > quantity y descuadrar la orden contra BC para siempre.
    // Se valida DENTRO de la transacción y se aborta con un mensaje claro.
    const idsLinea = [...new Set(input.lineas.map((l) => l.idOrdenCompraDet))];
    if (idsLinea.length) {
      const rq = pedirTx(tx);
      const params = idsLinea.map((idl, i) => { rq.input(`l${i}`, sql.Int, idl); return `@l${i}`; });
      const act = await rq.query(
        `SELECT idOrdenCompraDet, descripcion, quantity, ISNULL(quantityRecibida,0) AS recibida
           FROM dbo.OrdenCompraDet WHERE idOrdenCompraDet IN (${params.join(",")})`
      );
      const porId = new Map(act.recordset.map((r: any) => [Number(r.idOrdenCompraDet), r]));
      for (const l of input.lineas) {
        const r = porId.get(Number(l.idOrdenCompraDet));
        if (!r) throw new Error(`La línea ${l.idOrdenCompraDet} ya no existe en la orden; recargá la pantalla.`);
        const pend = Number(r.quantity) - Number(r.recibida);
        if (Number(l.cantidadRecibida) > pend + 1e-6) {
          throw new Error(`"${r.descripcion}": querés recibir ${l.cantidadRecibida} y solo quedan ${pend} pendientes (puede que ya se haya registrado). Recargá la pantalla.`);
        }
      }
    }

    let line = 10000;
    for (const l of input.lineas) {
      await pedirTx(tx)
        .input("idRecepcionCompra", sql.Int, idRec)
        .input("idOrdenCompraDet", sql.Int, l.idOrdenCompraDet)
        .input("lineNum", sql.Int, line)
        .input("quantityRecibida", sql.Decimal(18, 4), l.cantidadRecibida)
        .input("precioFactura", sql.Decimal(18, 4), l.precioFactura ?? null)
        .input("creadoPor", sql.NVarChar(100), input.usuario)
        .query(`INSERT dbo.RecepcionCompraDet (idRecepcionCompra,idOrdenCompraDet,lineNum,quantityRecibida,precioFactura,fechaCreacion,creadoPor)
                VALUES (@idRecepcionCompra,@idOrdenCompraDet,@lineNum,@quantityRecibida,@precioFactura,getdate(),@creadoPor)`);
      // acumular en la orden (en revisión: solo recibida, la facturada se sube al registrar la factura)
      await pedirTx(tx).input("id", sql.Int, l.idOrdenCompraDet).input("q", sql.Decimal(18, 4), l.cantidadRecibida)
        .query(`UPDATE dbo.OrdenCompraDet SET quantityRecibida=ISNULL(quantityRecibida,0)+@q${enRevision ? "" : ", quantityFacturada=ISNULL(quantityFacturada,0)+@q"} WHERE idOrdenCompraDet=@id`);
      line += 10000;
    }
    // ¿orden completa?
    const saldo = await pedirTx(tx).input("id", sql.Int, input.idOrdenCompra)
      .query("SELECT SUM(quantity - ISNULL(quantityRecibida,0)) AS pend FROM dbo.OrdenCompraDet WHERE idOrdenCompra=@id AND ISNULL(tipoLinea,'articulo') <> 'cargo'");
    // En revisión NO cierra la orden: queda pendiente de factura hasta que Kattya la registre.
    const completa = !enRevision && Number(saldo.recordset[0].pend ?? 0) <= 0;
    if (completa) {
      const idComp = await idDeEstado("completado");
      await pedirTx(tx).input("id", sql.Int, input.idOrdenCompra).input("e", sql.Int, idComp)
        .query("UPDATE dbo.OrdenCompra SET idEstado=@e WHERE idOrdenCompra=@id");
    }
    const nota = String(input.nota ?? "").trim();
    const detMov = (enRevision ? DETALLE_EN_REVISION : `Factura ${input.numeroFactura}`) + (nota ? ` · ${nota}` : "");
    await logMov(tx, { entidad: "recepcion", idEntidad: idRec, documentoNo: input.numeroFactura || "(en revisión)", tipoMovimiento: enRevision ? "recibido" : "creado", usuario: input.usuario, rol: input.rol, detalle: detMov });
    await logMov(tx, { entidad: "orden", idEntidad: input.idOrdenCompra, documentoNo: ordenNo, tipoMovimiento: completa ? "recepcion_total" : "recepcion_parcial", estadoNuevo: completa ? "completado" : undefined, usuario: input.usuario, rol: input.rol, detalle: detMov });
    await tx.commit();
    return idRec;
  } catch (e) {
    await tx.rollback();
    throw e;
  }
}

// MODO 2 — Kattya registra la factura de una recepción que estaba EN REVISIÓN.
// Marca el número de factura, sube lo FACTURADO de la orden y cierra la orden si ya
// quedó todo recibido y facturado.
//
// `bcFacturaNo` es el CFR-… que devolvió BC al registrar (solo cuando la factura
// pasó por /api/bc/facturar-recibido). Antes se perdía: la recepción quedaba sin
// N.º de BC y sin link en "Facturas registradas", a diferencia de las que se
// registran al recibir. Igual que en createRecepcion, sin la columna se omite.
//
// `parcial` = la factura NO trae todo lo recibido (ver partirRecepcionPorFactura):
// lo facturado se queda en esta recepción y lo demás pasa a una recepción NUEVA que
// sigue en revisión, con su propio motivo en la bitácora. Es el mismo corte que hace
// BC, donde lo no facturado queda "recibido sin facturar" en el pedido. Sin
// `parcial`, se factura la recepción entera (lo de siempre).
export type FacturaParcialDB = { lineas: CantidadFacturada[]; nota?: string };
// `fechaFactura` (yyyy-mm-dd): la fecha que eligió Contabilidad, la de la factura del
// proveedor. Con esa se registró en BC (fecha de registro y del documento), así que la
// recepción la guarda como fecha de factura y de registro. Sin ella, lo de siempre.
export async function setRecepcionFactura(idRec: number, numeroFactura: string, usuario: string, rol: Role, bcFacturaNo?: string, parcial?: FacturaParcialDB | null, fechaFactura?: string): Promise<{ recepcionRestoId?: number }> {
  const num = String(numeroFactura ?? "").trim();
  if (!num) throw new Error("El número de factura es obligatorio.");
  // Solo un N.º de documento de verdad (CFR-011343): si el codeunit contestara un
  // texto ("Registrado"), eso no se guarda como si fuera el número.
  const bcNo = String(bcFacturaNo ?? "").trim().toUpperCase();
  const conBc = /^[A-Z]+-\d+$/.test(bcNo) && bcNo.length <= 50 && await colBcFacturaExiste();
  const pool = await getPool();
  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    const rec = await pedirTx(tx).input("id", sql.Int, idRec)
      .query(`SELECT idOrdenCompra, recepcionNo, numeroFactura, fechaFactura, fechaRecepcion, fechaRegistro, total, creadoPor
                FROM dbo.RecepcionCompra WHERE idRecepcionCompra=@id AND esEliminada=0`);
    const row = rec.recordset[0];
    if (!row) throw new Error(`La recepción ${idRec} no existe.`);
    // Idempotencia: esto SUMA quantityFacturada por cada línea recibida. Si la
    // recepción ya tenía factura (doble envío, reintento, dos pestañas), volver a
    // correrlo duplicaba lo facturado en la orden. Solo se permite sobre una
    // recepción que está EN REVISIÓN (sin número de factura).
    const facturaActual = String(row.numeroFactura ?? "").trim();
    if (facturaActual) {
      throw new Error(`Esa recepción ya tiene la factura ${facturaActual} registrada.`);
    }
    const idOrden = row.idOrdenCompra as number;

    // Las líneas de la recepción, con lo que hace falta para valorarlas (el precio de
    // la factura si Bodega lo anotó, si no el de la orden, menos el descuento).
    const dets = (await pedirTx(tx).input("id", sql.Int, idRec)
      .query(`SELECT d.idRecepcionCompraDet, d.idOrdenCompraDet, d.lineNum, d.quantityRecibida, d.precioFactura,
                     ISNULL(o.directUnitCost,0) AS precioOrden, ISNULL(o.lineDiscountPct,0) AS descuento
                FROM dbo.RecepcionCompraDet d
                LEFT JOIN dbo.OrdenCompraDet o ON o.idOrdenCompraDet = d.idOrdenCompraDet
               WHERE d.idRecepcionCompra=@id ORDER BY d.lineNum`)).recordset as any[];
    const lineas: RecepcionLinea[] = dets.map((d) => ({
      ordenLineaId: String(d.idOrdenCompraDet), cantidadRecibida: Number(d.quantityRecibida ?? 0),
      precioFactura: d.precioFactura != null ? Number(d.precioFactura) : undefined,
    }));
    const corte = partirRecepcionPorFactura(lineas, parcial?.lineas ?? null);
    if (corte.error) throw new Error(corte.error);
    const facturadaDe = new Map(corte.facturadas.map((l) => [l.ordenLineaId, l.cantidadRecibida]));
    const quedaDe = new Map(corte.quedan.map((l) => [l.ordenLineaId, l.cantidadRecibida]));
    const hayResto = corte.quedan.length > 0;

    if (fechaFactura && /^\d{4}-\d{2}-\d{2}$/.test(fechaFactura)) {
      await pedirTx(tx).input("id", sql.Int, idRec).input("f", sql.NVarChar(40), num).input("fecha", sql.Date, fechaFactura)
        .query("UPDATE dbo.RecepcionCompra SET numeroFactura=@f, fechaFactura=@fecha, fechaRegistro=@fecha WHERE idRecepcionCompra=@id");
    } else {
      await pedirTx(tx).input("id", sql.Int, idRec).input("f", sql.NVarChar(40), num)
        .query("UPDATE dbo.RecepcionCompra SET numeroFactura=@f, fechaFactura=ISNULL(fechaFactura,getdate()) WHERE idRecepcionCompra=@id");
    }
    if (conBc) {
      await pedirTx(tx).input("id", sql.Int, idRec).input("bc", sql.NVarChar(50), bcNo)
        .query("UPDATE dbo.RecepcionCompra SET bcFacturaNo=@bc WHERE idRecepcionCompra=@id");
    }

    // EL CORTE: lo que no vino en la factura pasa a una recepción nueva, en revisión
    // (sin N.º de factura), con la misma fecha de recepción y a nombre de quien
    // recibió el material: no lo recibió Contabilidad, solo lo separó.
    let idResto: number | undefined;
    let restoNo = "";
    if (hayResto) {
      const valor = (d: any, q: number) => q * (d.precioFactura != null ? Number(d.precioFactura) : Number(d.precioOrden)) * (1 - Number(d.descuento) / 100);
      const impTotal = dets.reduce((s, d) => s + valor(d, Number(d.quantityRecibida ?? 0)), 0);
      const impFact = dets.reduce((s, d) => s + valor(d, facturadaDe.get(String(d.idOrdenCompraDet)) ?? 0), 0);
      const totales = repartirTotalRecepcion(Number(row.total ?? 0), impFact, impTotal);
      restoNo = await siguienteRecepcionNo(tx);
      const ins = await pedirTx(tx)
        .input("idOrdenCompra", sql.Int, idOrden)
        .input("recepcionNo", sql.NVarChar(50), restoNo)
        .input("fechaFactura", sql.Date, row.fechaFactura ?? null)
        .input("fechaRecepcion", sql.Date, row.fechaRecepcion ?? null)
        .input("fechaRegistro", sql.Date, row.fechaRegistro ?? null)
        .input("total", sql.Decimal(18, 2), totales.queda)
        .input("creadoPor", sql.NVarChar(100), row.creadoPor ?? usuario)
        .query(`INSERT dbo.RecepcionCompra (idOrdenCompra,recepcionNo,numeroFactura,fechaFactura,fechaRecepcion,fechaRegistro,total,esEliminada,fechaCreacion,creadoPor)
                OUTPUT INSERTED.idRecepcionCompra
                VALUES (@idOrdenCompra,@recepcionNo,'',@fechaFactura,@fechaRecepcion,@fechaRegistro,@total,0,getdate(),@creadoPor)`);
      idResto = ins.recordset[0].idRecepcionCompra as number;
      await pedirTx(tx).input("id", sql.Int, idRec).input("t", sql.Decimal(18, 2), totales.facturado)
        .query("UPDATE dbo.RecepcionCompra SET total=@t WHERE idRecepcionCompra=@id");
      for (const d of dets) {
        const id = String(d.idOrdenCompraDet);
        const fact = facturadaDe.get(id) ?? 0;
        const queda = quedaDe.get(id) ?? 0;
        if (!queda) continue;
        if (!fact) {
          // La línea entera no vino: se MUDA tal cual (conserva quién y cuándo la recibió).
          await pedirTx(tx).input("det", sql.Int, d.idRecepcionCompraDet).input("nuevo", sql.Int, idResto)
            .query("UPDATE dbo.RecepcionCompraDet SET idRecepcionCompra=@nuevo WHERE idRecepcionCompraDet=@det");
        } else {
          // Vino con menos: aquí queda lo facturado y la diferencia va a la nueva.
          await pedirTx(tx).input("det", sql.Int, d.idRecepcionCompraDet).input("q", sql.Decimal(18, 4), fact)
            .query("UPDATE dbo.RecepcionCompraDet SET quantityRecibida=@q WHERE idRecepcionCompraDet=@det");
          await pedirTx(tx)
            .input("idRecepcionCompra", sql.Int, idResto)
            .input("idOrdenCompraDet", sql.Int, d.idOrdenCompraDet)
            .input("lineNum", sql.Int, Number(d.lineNum ?? 10000))
            .input("quantityRecibida", sql.Decimal(18, 4), queda)
            .input("precioFactura", sql.Decimal(18, 4), d.precioFactura ?? null)
            .input("creadoPor", sql.NVarChar(100), row.creadoPor ?? usuario)
            .query(`INSERT dbo.RecepcionCompraDet (idRecepcionCompra,idOrdenCompraDet,lineNum,quantityRecibida,precioFactura,fechaCreacion,creadoPor)
                    VALUES (@idRecepcionCompra,@idOrdenCompraDet,@lineNum,@quantityRecibida,@precioFactura,getdate(),@creadoPor)`);
        }
      }
    }

    // Subir lo FACTURADO de cada línea de la orden: lo que trae la factura, no lo
    // recibido (con una factura parcial, lo demás sigue sin facturar, como en BC).
    for (const [idDet, q] of facturadaDe) {
      await pedirTx(tx).input("id", sql.Int, Number(idDet)).input("q", sql.Decimal(18, 4), q)
        .query("UPDATE dbo.OrdenCompraDet SET quantityFacturada=ISNULL(quantityFacturada,0)+@q WHERE idOrdenCompraDet=@id");
    }

    const ord = await pedirTx(tx).input("id", sql.Int, idOrden).query("SELECT ordenNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id");
    const ordenNo = ord.recordset[0]?.ordenNo ?? "";
    const saldo = await pedirTx(tx).input("id", sql.Int, idOrden)
      .query("SELECT SUM(quantity - ISNULL(quantityRecibida,0)) AS pend FROM dbo.OrdenCompraDet WHERE idOrdenCompra=@id AND ISNULL(tipoLinea,'articulo') <> 'cargo'");
    // Con otra recepción todavía en revisión (la que acaba de quedar, u otra de antes)
    // la orden NO se cierra: igual que en createRecepcion, queda pendiente de factura.
    const revs = await pedirTx(tx).input("id", sql.Int, idOrden)
      .query("SELECT COUNT(*) AS n FROM dbo.RecepcionCompra WHERE idOrdenCompra=@id AND esEliminada=0 AND LTRIM(RTRIM(ISNULL(numeroFactura,'')))=''");
    const completa = Number(saldo.recordset[0].pend ?? 0) <= 0 && Number(revs.recordset[0]?.n ?? 0) === 0;
    if (completa) {
      const idComp = await idDeEstado("completado");
      await pedirTx(tx).input("id", sql.Int, idOrden).input("e", sql.Int, idComp)
        .query("UPDATE dbo.OrdenCompra SET idEstado=@e WHERE idOrdenCompra=@id");
    }
    const restoTxt = hayResto
      ? ` · la factura trae ${corte.facturadas.length} de ${lineas.length} líneas; lo demás sigue en revisión en ${restoNo}`
      : "";
    await logMov(tx, { entidad: "recepcion", idEntidad: idRec, documentoNo: num, tipoMovimiento: "creado", usuario, rol, detalle: `Factura ${num} registrada ${MARCA_DESDE_REVISION}${restoTxt}` });
    if (idResto) {
      // El "recibido" de la recepción nueva es su envío a revisión: con él Archivo y el
      // detalle de la orden muestran por qué está ahí (ver listEnviosARevision).
      const motivo = componerNotaRevision("", "otro", motivoRestoDeFactura(num, parcial?.nota ?? ""));
      await logMov(tx, { entidad: "recepcion", idEntidad: idResto, documentoNo: "(en revisión)", tipoMovimiento: "recibido", usuario, rol, detalle: `${DETALLE_EN_REVISION} · ${motivo}` });
    }
    await logMov(tx, { entidad: "orden", idEntidad: idOrden, documentoNo: ordenNo, tipoMovimiento: completa ? "recepcion_total" : "recepcion_parcial", estadoNuevo: completa ? "completado" : undefined, usuario, rol, detalle: `Factura ${num}${restoTxt}` });
    await tx.commit();
    return { recepcionRestoId: idResto };
  } catch (e) {
    await tx.rollback();
    throw e;
  }
}

// ANTES de facturar en BC: que el corte que pide la pantalla se pueda hacer acá. Si
// la factura se registra en BC y después la base rechaza el corte (una cantidad de
// más, una pestaña vieja), queda una factura en BC y la recepción "en revisión" acá,
// pidiendo que la registren otra vez. Devuelve el error para la pantalla, o null.
export async function errorDeFacturaParcial(idRec: number, parcial: FacturaParcialDB): Promise<string | null> {
  const pool = await getPool();
  const rec = await pedir(pool).input("id", sql.Int, idRec)
    .query("SELECT numeroFactura FROM dbo.RecepcionCompra WHERE idRecepcionCompra=@id AND esEliminada=0");
  const row = rec.recordset[0];
  if (!row) return "Esa recepción ya no existe. Recargá la página.";
  if (String(row.numeroFactura ?? "").trim()) return `Esa recepción ya tiene la factura ${String(row.numeroFactura).trim()} registrada. Recargá la página.`;
  const d = await pedir(pool).input("id", sql.Int, idRec)
    .query("SELECT idOrdenCompraDet, quantityRecibida FROM dbo.RecepcionCompraDet WHERE idRecepcionCompra=@id");
  const lineas: RecepcionLinea[] = d.recordset.map((x: any) => ({ ordenLineaId: String(x.idOrdenCompraDet), cantidadRecibida: Number(x.quantityRecibida ?? 0) }));
  return partirRecepcionPorFactura(lineas, parcial.lineas).error ?? null;
}

// JUNTAR dos recepciones EN REVISIÓN de la misma orden en un solo registro, para
// registrar una factura que trae más de lo que tenía una sola (ver
// juntarLineasDeRecepcion). No toca BC: allá el codeunit factura por línea del pedido
// lo recibido sin facturar, venga de la recepción que venga.
//
// Queda la que se recibió PRIMERO (el id menor): conserva su N.º, quién recibió y la
// fecha. La otra se marca eliminada —sus filas quedan para la historia, como en
// sql/deshacer_recepcion_factura_ajena.sql—, sus fotos pasan a la que queda y lo que
// traía de su envío a revisión (N.º de factura y motivo) queda en la bitácora.
// OrdenCompraDet no cambia: lo recibido es lo mismo, solo cambia en qué registro está.
export async function juntarRecepcionesEnRevision(idA: number, idB: number, usuario: string, rol: Role): Promise<{ destinoId: number; origenId: number }> {
  if (!Number.isInteger(idA) || !Number.isInteger(idB) || idA <= 0 || idB <= 0) throw new Error("Faltan las dos recepciones a juntar. Recargá la página.");
  if (idA === idB) throw new Error("Es la misma recepción: no hay nada que juntar.");
  const idDest = Math.min(idA, idB);
  const idOrig = Math.max(idA, idB);
  const pool = await getPool();
  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    // UPDLOCK: que nadie registre la factura de una de las dos mientras se juntan.
    const recs = (await pedirTx(tx).input("a", sql.Int, idDest).input("b", sql.Int, idOrig)
      .query(`SELECT idRecepcionCompra, idOrdenCompra, recepcionNo, numeroFactura, fechaRecepcion, total, creadoPor, esEliminada
                FROM dbo.RecepcionCompra WITH (UPDLOCK, ROWLOCK) WHERE idRecepcionCompra IN (@a, @b)`)).recordset as any[];
    const dest = recs.find((r) => r.idRecepcionCompra === idDest);
    const orig = recs.find((r) => r.idRecepcionCompra === idOrig);
    if (!dest || !orig || dest.esEliminada || orig.esEliminada) {
      throw new Error("Una de las dos recepciones ya no está en revisión (otra persona la juntó o la registró). Recargá la página.");
    }
    if (dest.idOrdenCompra !== orig.idOrdenCompra) throw new Error("Las dos recepciones son de órdenes distintas: no se pueden juntar.");
    for (const r of [dest, orig]) {
      const f = String(r.numeroFactura ?? "").trim();
      if (f) throw new Error(`La recepción ${r.recepcionNo} ya tiene la factura ${f} registrada: solo se juntan recepciones en revisión. Recargá la página.`);
    }

    const dets = (await pedirTx(tx).input("a", sql.Int, idDest).input("b", sql.Int, idOrig)
      .query(`SELECT idRecepcionCompraDet, idRecepcionCompra, idOrdenCompraDet, quantityRecibida, precioFactura
                FROM dbo.RecepcionCompraDet WHERE idRecepcionCompra IN (@a, @b) ORDER BY lineNum, idRecepcionCompraDet`)).recordset as any[];
    const aLinea = (d: any): RecepcionLinea => ({
      ordenLineaId: String(d.idOrdenCompraDet), cantidadRecibida: Number(d.quantityRecibida ?? 0),
      precioFactura: d.precioFactura != null ? Number(d.precioFactura) : undefined,
    });
    const dDest = dets.filter((d) => d.idRecepcionCompra === idDest);
    const dOrig = dets.filter((d) => d.idRecepcionCompra === idOrig);
    const j = juntarLineasDeRecepcion(dDest.map(aLinea), dOrig.map(aLinea));
    if (j.error) throw new Error(j.error);
    const final = new Map(j.lineas.map((l) => [l.ordenLineaId, l]));

    // La misma línea en las dos: la de la que queda pasa a tener la suma. La fila de la
    // otra se queda con ella (eliminada), para que se sepa qué traía.
    for (const id of j.sumadas) {
      const d = dDest.find((x) => String(x.idOrdenCompraDet) === id);
      const l = final.get(id);
      if (!d || !l) throw new Error("No se pudo juntar una línea. No se cambió nada: recargá la página y volvé a intentarlo.");
      await pedirTx(tx).input("det", sql.Int, d.idRecepcionCompraDet)
        .input("q", sql.Decimal(18, 4), l.cantidadRecibida).input("p", sql.Decimal(18, 4), l.precioFactura ?? null)
        .query("UPDATE dbo.RecepcionCompraDet SET quantityRecibida=@q, precioFactura=@p WHERE idRecepcionCompraDet=@det");
    }
    // La que solo está en la otra se muda tal cual (conserva quién y cuándo la recibió).
    for (const id of j.mudadas) {
      const d = dOrig.find((x) => String(x.idOrdenCompraDet) === id);
      if (!d) throw new Error("No se pudo juntar una línea. No se cambió nada: recargá la página y volvé a intentarlo.");
      await pedirTx(tx).input("det", sql.Int, d.idRecepcionCompraDet).input("dest", sql.Int, idDest)
        .query("UPDATE dbo.RecepcionCompraDet SET idRecepcionCompra=@dest WHERE idRecepcionCompraDet=@det");
    }
    // El total guardado de las dos, sumado (no recalculado): es lo que Bodega registró.
    await pedirTx(tx).input("dest", sql.Int, idDest)
      .input("t", sql.Decimal(18, 2), Math.round((Number(dest.total ?? 0) + Number(orig.total ?? 0)) * 100) / 100)
      .query("UPDATE dbo.RecepcionCompra SET total=@t WHERE idRecepcionCompra=@dest");
    await pedirTx(tx).input("orig", sql.Int, idOrig)
      .query("UPDATE dbo.RecepcionCompra SET esEliminada=1 WHERE idRecepcionCompra=@orig");
    if (await tablaFotoExiste()) {
      await pedirTx(tx).input("orig", sql.Int, idOrig).input("dest", sql.Int, idDest)
        .query("UPDATE dbo.RecepcionCompraFoto SET idRecepcionCompra=@dest WHERE idRecepcionCompra=@orig");
    }

    // Lo que la otra decía al ir a revisión (N.º de factura del proveedor y motivo).
    const env = (await pedirTx(tx).input("orig", sql.Int, idOrig)
      .query(`SELECT TOP 1 detalle FROM dbo.Movimiento
               WHERE entidad='recepcion' AND idEntidad=@orig AND tipoMovimiento='recibido'
               ORDER BY fecha DESC, idMovimiento DESC`)).recordset[0];
    const nota = leerNotaRevision(env?.detalle);
    const detalle = detalleJuntaRecepciones({
      otraNo: orig.recepcionNo, lineas: dOrig.length,
      fechaRecepcion: (orig.fechaRecepcion?.toISOString?.() ?? "").slice(0, 10) || undefined,
      recibidoPor: orig.creadoPor ?? undefined, facturaProveedor: nota?.facturaProveedor, motivo: nota?.motivo,
    });
    const ord = await pedirTx(tx).input("id", sql.Int, dest.idOrdenCompra).query("SELECT ordenNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id");
    const ordenNo = ord.recordset[0]?.ordenNo ?? "";
    await logMov(tx, { entidad: "recepcion", idEntidad: idDest, documentoNo: "(en revisión)", tipoMovimiento: MOV_RECEPCION_JUNTADA, usuario, rol, detalle });
    await logMov(tx, { entidad: "recepcion", idEntidad: idOrig, documentoNo: "(en revisión)", tipoMovimiento: "eliminado", usuario, rol,
      detalle: `Se juntó con la recepción ${dest.recepcionNo}: sus líneas pasaron a esa, que sigue en revisión, para registrar una sola factura.` });
    await logMov(tx, { entidad: "orden", idEntidad: dest.idOrdenCompra, documentoNo: ordenNo, tipoMovimiento: MOV_RECEPCION_JUNTADA, usuario, rol, detalle: `${dest.recepcionNo}: ${detalle}` });
    await tx.commit();
    return { destinoId: idDest, origenId: idOrig };
  } catch (e) {
    await tx.rollback();
    throw e;
  }
}

// "NO LLEGÓ" (ver faltaDeshacerEnBc en helpers). Primero, lo que hace falta para mirar
// BC: el pedido, y por línea de la recepción cuánto trae y cuánto tiene recibido la
// orden en la app. La ruta lo coteja contra BC ANTES de marcar nada.
export type LineaParaNoLlego = { idOrdenCompraDet: number; lineNum: number; itemNo: string; descripcion: string; unidad: string; enEsta: number; recibidaApp: number };
export async function lineasParaNoLlego(idRec: number): Promise<{ orderNo: string; recepcionNo: string; lineas: LineaParaNoLlego[] }> {
  const pool = await getPool();
  const rec = (await pedir(pool).input("id", sql.Int, idRec)
    .query(`SELECT r.recepcionNo, r.numeroFactura, o.bcNo
              FROM dbo.RecepcionCompra r JOIN dbo.OrdenCompra o ON o.idOrdenCompra = r.idOrdenCompra
             WHERE r.idRecepcionCompra=@id AND r.esEliminada=0`)).recordset[0];
  if (!rec) throw new Error("Esa recepción ya no está en revisión. Recargá la página.");
  const f = String(rec.numeroFactura ?? "").trim();
  if (f) throw new Error(`Esa recepción ya tiene la factura ${f} registrada: lo que no llegó de una factura registrada va por nota de crédito.`);
  const dets = (await pedir(pool).input("id", sql.Int, idRec)
    .query(`SELECT d.idOrdenCompraDet, ISNULL(o.lineNum,0) AS lineNum, ISNULL(o.itemNo,'') AS itemNo, ISNULL(o.descripcion,'') AS descripcion,
                   ISNULL(o.unitOfMeasureCode,'') AS unidad, d.quantityRecibida AS enEsta, ISNULL(o.quantityRecibida,0) AS recibidaApp
              FROM dbo.RecepcionCompraDet d JOIN dbo.OrdenCompraDet o ON o.idOrdenCompraDet = d.idOrdenCompraDet
             WHERE d.idRecepcionCompra=@id ORDER BY d.lineNum, d.idRecepcionCompraDet`)).recordset as any[];
  return {
    orderNo: String(rec.bcNo ?? "").trim(),
    recepcionNo: String(rec.recepcionNo ?? ""),
    lineas: dets.map((d) => ({
      idOrdenCompraDet: Number(d.idOrdenCompraDet), lineNum: Number(d.lineNum) || 0, itemNo: String(d.itemNo).trim(),
      descripcion: String(d.descripcion).trim(), unidad: String(d.unidad).trim(),
      enEsta: Number(d.enEsta ?? 0), recibidaApp: Number(d.recibidaApp ?? 0),
    })),
  };
}

// …y ya cotejado: la recepción sale de revisión (eliminada, sus filas quedan para la
// historia) y la orden deja de contar ese material como recibido. El estado de la
// orden no se toca: con lo que no llegó pendiente sigue lanzada, y Proveeduría decide
// si la cierra ("Cerrar orden" devuelve el saldo a las solicitudes) o espera el resto.
export async function marcarRecepcionNoLlego(idRec: number, motivo: string, usuario: string, rol: Role): Promise<{ ordenNo: string }> {
  const m = String(motivo ?? "").replace(/\s+/g, " ").trim();
  if (!m) throw new Error("Poné por qué no llegó: queda en el historial de la orden.");
  const pool = await getPool();
  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    const rec = (await pedirTx(tx).input("id", sql.Int, idRec)
      .query(`SELECT idOrdenCompra, recepcionNo, numeroFactura FROM dbo.RecepcionCompra WITH (UPDLOCK, ROWLOCK)
               WHERE idRecepcionCompra=@id AND esEliminada=0`)).recordset[0];
    if (!rec) throw new Error("Esa recepción ya no está en revisión. Recargá la página.");
    const f = String(rec.numeroFactura ?? "").trim();
    if (f) throw new Error(`Esa recepción ya tiene la factura ${f} registrada. Recargá la página.`);
    const dets = (await pedirTx(tx).input("id", sql.Int, idRec)
      .query(`SELECT d.idOrdenCompraDet, d.quantityRecibida AS q, ISNULL(o.quantityRecibida,0) AS recibidaApp,
                     ISNULL(o.descripcion,'') AS descripcion, ISNULL(o.unitOfMeasureCode,'') AS unidad
                FROM dbo.RecepcionCompraDet d JOIN dbo.OrdenCompraDet o ON o.idOrdenCompraDet = d.idOrdenCompraDet
               WHERE d.idRecepcionCompra=@id`)).recordset as any[];
    // La suma por línea de la orden, por si la recepción trajera la misma dos veces.
    const resta = new Map<number, { q: number; recibidaApp: number; descripcion: string }>();
    for (const d of dets) {
      const k = Number(d.idOrdenCompraDet);
      const prev = resta.get(k);
      resta.set(k, { q: (prev?.q ?? 0) + Number(d.q ?? 0), recibidaApp: Number(d.recibidaApp ?? 0), descripcion: String(d.descripcion) });
    }
    for (const [, r] of resta) {
      if (r.recibidaApp - r.q < -0.0001) {
        throw new Error(`«${r.descripcion}» quedaría con recibido negativo en la orden. No se tocó nada: avisale a Proveeduría.`);
      }
    }
    for (const [idDet, r] of resta) {
      await pedirTx(tx).input("id", sql.Int, idDet).input("q", sql.Decimal(18, 4), r.q)
        .query("UPDATE dbo.OrdenCompraDet SET quantityRecibida = ISNULL(quantityRecibida,0) - @q WHERE idOrdenCompraDet=@id");
    }
    await pedirTx(tx).input("id", sql.Int, idRec).query("UPDATE dbo.RecepcionCompra SET esEliminada=1 WHERE idRecepcionCompra=@id");
    const ord = await pedirTx(tx).input("id", sql.Int, rec.idOrdenCompra).query("SELECT ordenNo FROM dbo.OrdenCompra WHERE idOrdenCompra=@id");
    const ordenNo = String(ord.recordset[0]?.ordenNo ?? "");
    const detalle = detalleNoLlego({
      recepcionNo: rec.recepcionNo ?? undefined, motivo: m,
      lineas: dets.map((d) => ({ descripcion: String(d.descripcion).trim(), cantidad: Number(d.q ?? 0), unidad: String(d.unidad).trim() })),
    });
    await logMov(tx, { entidad: "recepcion", idEntidad: idRec, documentoNo: "(en revisión)", tipoMovimiento: "eliminado", usuario, rol, detalle });
    await logMov(tx, { entidad: "orden", idEntidad: rec.idOrdenCompra, documentoNo: ordenNo, tipoMovimiento: MOV_RECEPCION_NO_LLEGO, usuario, rol, detalle });
    await tx.commit();
    return { ordenNo };
  } catch (e) {
    await tx.rollback();
    throw e;
  }
}

// El siguiente REC-…, dentro de la transacción que lo va a usar.
async function siguienteRecepcionNo(tx: sql.Transaction): Promise<string> {
  const max = await pedirTx(tx).query("SELECT MAX(CAST(SUBSTRING(recepcionNo,5,20) AS INT)) AS m FROM dbo.RecepcionCompra WHERE recepcionNo LIKE 'REC-%'");
  return "REC-" + String((max.recordset[0].m ?? 0) + 1).padStart(6, "0");
}

// El HISTÓRICO de "Facturas en revisión": las recepciones a las que Contabilidad
// les registró la factura después. No hay columna que lo diga —una recepción
// facturada desde revisión queda igual que cualquier otra—, pero cada una deja en
// la bitácora el movimiento de setRecepcionFactura, con quién y cuándo. Se cruza
// con la recepción viva para no listar las que se eliminaron después.
//
// Es la ÚNICA lectura de la bitácora que no va por entidad (ver listMovimientos),
// así que no entra al bootstrap: la pide la pantalla de Archivo cuando se abre.
export async function listFacturadasDesdeRevision(): Promise<FacturadaDesdeRevision[]> {
  const pool = await getPool();
  const r = await pedir(pool).input("marca", sql.NVarChar(100), `%${MARCA_DESDE_REVISION}%`)
    .query(`SELECT m.idMovimiento, m.idEntidad, m.documentoNo, m.usuario, m.rol, m.fecha, o.bcNo
              FROM dbo.Movimiento m
              JOIN dbo.RecepcionCompra r ON r.idRecepcionCompra = m.idEntidad AND r.esEliminada = 0
              LEFT JOIN dbo.OrdenCompra o ON o.idOrdenCompra = r.idOrdenCompra
             WHERE m.entidad = 'recepcion' AND m.detalle LIKE @marca
             ORDER BY m.fecha DESC, m.idMovimiento DESC`);
  // Una recepción se factura una sola vez (setRecepcionFactura lo frena), pero si la
  // bitácora trajera dos renglones de la misma, manda el más reciente.
  const vistas = new Set<number>();
  const filas: FacturadaDesdeRevision[] = [];
  for (const m of r.recordset) {
    const id = Number(m.idEntidad);
    if (vistas.has(id)) continue;
    vistas.add(id);
    const bcNo = String(m.bcNo ?? "").trim();
    filas.push({
      recepcionId: String(id),
      numeroFactura: String(m.documentoNo ?? "").trim(),
      registradaEl: m.fecha?.toISOString?.() ?? "",
      registradaPor: String(m.usuario ?? "").trim(),
      rol: m.rol ?? undefined,
      bcFacturasUrl: (bcNo && bcDeepLinkFacturaRegistrada(bcNo)) || undefined,
    });
  }
  return filas;
}

// La otra punta: cuándo, quién y por qué se mandó cada recepción a revisión. Es el
// movimiento "recibido" que escribe createRecepcion cuando no hay N.º de factura;
// desde la confirmación de Bodega su detalle trae el N.º y el motivo (ver
// componerNotaRevision). Las de antes solo dicen quién y cuándo.
export async function listEnviosARevision(): Promise<EnvioARevision[]> {
  const pool = await getPool();
  const r = await pedir(pool)
    .query(`SELECT m.idMovimiento, m.idEntidad, m.detalle, m.usuario, m.fecha
              FROM dbo.Movimiento m
              JOIN dbo.RecepcionCompra r ON r.idRecepcionCompra = m.idEntidad AND r.esEliminada = 0
             WHERE m.entidad = 'recepcion' AND m.tipoMovimiento = 'recibido'
             ORDER BY m.fecha DESC, m.idMovimiento DESC`);
  const vistas = new Set<number>();
  const filas: EnvioARevision[] = [];
  for (const m of r.recordset) {
    const id = Number(m.idEntidad);
    if (vistas.has(id)) continue;
    vistas.add(id);
    const nota = leerNotaRevision(m.detalle);
    filas.push({
      recepcionId: String(id),
      enviadaEl: m.fecha?.toISOString?.() ?? "",
      enviadaPor: String(m.usuario ?? "").trim(),
      facturaProveedor: nota?.facturaProveedor,
      motivo: nota?.motivo,
    });
  }
  return filas;
}

// ------------------------------------------------- FOTOS DE LA FACTURA (Bodega)
// La imagen vive en dbo.RecepcionCompraFoto (ver sql/recepcion_foto.sql). Todo
// lo de acá tolera que la tabla NO exista todavía: la app no se puede caer por
// una migración pendiente, así que sin tabla simplemente "no hay fotos".
let hayTablaFoto: boolean | null = null;
async function tablaFotoExiste(): Promise<boolean> {
  if (hayTablaFoto !== null) return hayTablaFoto;
  const pool = await getPool();
  const r = await pedir(pool).query("SELECT OBJECT_ID('dbo.RecepcionCompraFoto') AS id");
  hayTablaFoto = r.recordset[0]?.id != null;
  return hayTablaFoto;
}

export interface NuevaFotoDB { mime: string; base64: string; ancho?: number; alto?: number }

// Guarda las fotos de una recepción ya registrada. Devuelve cuántas entraron.
// Lanza solo si la tabla no existe (para poder avisar "corré la migración").
export async function addRecepcionFotos(idRec: number, fotos: NuevaFotoDB[], usuario: string): Promise<number> {
  if (!fotos.length) return 0;
  if (!(await tablaFotoExiste())) {
    throw new Error("Falta la tabla dbo.RecepcionCompraFoto: hay que correr sql/recepcion_foto.sql en la base de la app.");
  }
  const pool = await getPool();
  let n = 0;
  for (const f of fotos) {
    const buf = Buffer.from(f.base64, "base64");
    if (!buf.length) continue;
    await pedir(pool)
      .input("idRec", sql.Int, idRec)
      .input("mime", sql.NVarChar(40), f.mime || "image/jpeg")
      .input("imagen", sql.VarBinary(sql.MAX), buf)
      .input("tamano", sql.Int, buf.length)
      .input("ancho", sql.Int, f.ancho ?? null)
      .input("alto", sql.Int, f.alto ?? null)
      .input("creadoPor", sql.NVarChar(100), usuario)
      .query(`INSERT dbo.RecepcionCompraFoto (idRecepcionCompra,mime,imagen,tamano,ancho,alto,esEliminada,fechaCreacion,creadoPor)
              VALUES (@idRec,@mime,@imagen,@tamano,@ancho,@alto,0,getdate(),@creadoPor)`);
    n++;
  }
  return n;
}

// La imagen misma (la sirve /api/recepciones/[id]/foto). Se valida que la foto
// pertenezca a esa recepción para que un id ajeno no devuelva otra factura.
export async function getRecepcionFoto(idRec: number, idFoto: number): Promise<{ mime: string; imagen: Buffer } | null> {
  if (!(await tablaFotoExiste())) return null;
  const pool = await getPool();
  const r = await pedir(pool).input("id", sql.Int, idFoto).input("rec", sql.Int, idRec)
    .query(`SELECT mime, imagen FROM dbo.RecepcionCompraFoto
             WHERE idRecepcionCompraFoto=@id AND idRecepcionCompra=@rec AND esEliminada=0`);
  const row = r.recordset[0];
  return row ? { mime: row.mime ?? "image/jpeg", imagen: row.imagen as Buffer } : null;
}

// Metadatos (sin el blob) de todas las fotos, agrupados por recepción.
async function fotosPorRecepcion(rango?: RangoIds | null): Promise<Map<number, RecepcionFoto[]>> {
  const mapa = new Map<number, RecepcionFoto[]>();
  if (!(await tablaFotoExiste())) return mapa;
  const pool = await getPool();
  const req = pedir(pool);
  const filtro = filtroRango(req, rango, "idRecepcionCompra");
  const r = await req.query(
    `SELECT idRecepcionCompraFoto, idRecepcionCompra, mime, tamano, ancho, alto
       FROM dbo.RecepcionCompraFoto WHERE esEliminada=0${filtro} ORDER BY idRecepcionCompraFoto`
  );
  for (const f of r.recordset) {
    const arr = mapa.get(f.idRecepcionCompra) ?? [];
    arr.push({ id: String(f.idRecepcionCompraFoto), mime: f.mime ?? "image/jpeg",
      tamano: f.tamano != null ? Number(f.tamano) : undefined,
      ancho: f.ancho != null ? Number(f.ancho) : undefined,
      alto: f.alto != null ? Number(f.alto) : undefined });
    mapa.set(f.idRecepcionCompra, arr);
  }
  return mapa;
}

// ----------------------------------------------------------------- listas extra
export async function listRecepciones(lote?: Lote): Promise<Recepcion[]> {
  const pool = await getPool();
  const cl = clausulasLote(lote, "idRecepcionCompra");
  const h = await cl.atar(pedir(pool)).query(
    `SELECT ${cl.top} * FROM dbo.RecepcionCompra WHERE esEliminada = 0${cl.filtro} ORDER BY idRecepcionCompra DESC`);
  const rango = rangoDeIds(h.recordset, "idRecepcionCompra");
  if (!rango) return [];
  // Ídem: solo las líneas de recepciones vivas (ver listPedidos).
  const dReq = pedir(pool);
  const dRango = filtroRango(dReq, rango, "det.idRecepcionCompra");
  // Ver PARALELO_TRAS_ENCABEZADO. Si la migración de fotos no está corrida, las
  // fotos vienen como un mapa vacío.
  const [d, fotos] = await Promise.all([
    dReq.query(`SELECT * FROM dbo.RecepcionCompraDet det
      WHERE EXISTS (SELECT 1 FROM dbo.RecepcionCompra r
                    WHERE r.idRecepcionCompra = det.idRecepcionCompra AND r.esEliminada = 0)${dRango}
      ORDER BY idRecepcionCompraDet`),
    fotosPorRecepcion(rango).catch(() => new Map<number, RecepcionFoto[]>()),
  ]);
  const porRecepcion = porCabecera(d.recordset, "idRecepcionCompra");
  return h.recordset.map((r): Recepcion => {
    // Sin la migración corrida la columna no viene en el SELECT * y esto queda
    // en undefined: la pantalla simplemente no muestra el N.º de BC.
    const bcFacturaNo = (r.bcFacturaNo ?? "").toString().trim() || undefined;
    return {
      id: String(r.idRecepcionCompra), ordenId: String(r.idOrdenCompra), numeroFactura: r.numeroFactura ?? "",
      fechaFactura: (r.fechaFactura?.toISOString?.() ?? "").slice(0, 10),
      fechaRecepcion: (r.fechaRecepcion?.toISOString?.() ?? "").slice(0, 10),
      fechaRegistro: (r.fechaRegistro?.toISOString?.() ?? "").slice(0, 10),
      total: Number(r.total ?? 0), parcial: !!r.esParcial, recibidoPor: r.creadoPor ?? undefined,
      bcFacturaNo,
      // El link a ESA factura en BC se arma acá porque lleva tenant/entorno/empresa,
      // que solo el servidor conoce. Si falta config de BC devuelve "" y se omite:
      // el número igual se ve, solo que hay que buscarlo a mano allá.
      bcFacturaUrl: (bcFacturaNo && bcDeepLinkFacturaPorNo(bcFacturaNo)) || undefined,
      fotos: fotos.get(r.idRecepcionCompra),
      lineas: (porRecepcion.get(r.idRecepcionCompra) ?? [])
        .map((l): RecepcionLinea => ({
          ordenLineaId: String(l.idOrdenCompraDet),
          cantidadRecibida: Number(l.quantityRecibida ?? 0),
          precioFactura: l.precioFactura != null ? Number(l.precioFactura) : undefined,
        })),
    };
  });
}

// ----------------------------------------------------------------- MOVIMIENTOS
interface MovIn {
  entidad: "pedido" | "orden" | "recepcion"; idEntidad: number; documentoNo: string;
  tipoMovimiento: string; estadoAnterior?: string; estadoNuevo?: string; detalle?: string; usuario: string; rol: Role;
}
async function logMov(tx: sql.Transaction, m: MovIn) {
  const idAnt = m.estadoAnterior ? await idDeEstado(m.estadoAnterior) : null;
  const idNue = m.estadoNuevo ? await idDeEstado(m.estadoNuevo) : null;
  await pedirTx(tx)
    .input("entidad", sql.NVarChar(20), m.entidad)
    .input("idEntidad", sql.Int, m.idEntidad)
    .input("documentoNo", sql.NVarChar(50), m.documentoNo)
    .input("tipoMovimiento", sql.NVarChar(50), m.tipoMovimiento)
    .input("idEstadoAnterior", sql.Int, idAnt)
    .input("idEstadoNuevo", sql.Int, idNue)
    .input("detalle", sql.NVarChar(sql.MAX), m.detalle ?? null)
    .input("usuario", sql.NVarChar(100), m.usuario)
    .input("rol", sql.NVarChar(20), m.rol)
    .query(`INSERT dbo.Movimiento (entidad,idEntidad,documentoNo,tipoMovimiento,idEstadoAnterior,idEstadoNuevo,detalle,usuario,rol,fecha)
            VALUES (@entidad,@idEntidad,@documentoNo,@tipoMovimiento,@idEstadoAnterior,@idEstadoNuevo,@detalle,@usuario,@rol,getdate())`);
}

// MARCAR QUE LA ORDEN SALIÓ AL PROVEEDOR. La escribe el PDF (bajarlo es mandarla) y
// el botón de la lista, para cuando se mandó por WhatsApp o se volvió a mandar.
// `deshacer` no borra nada: deja el movimiento contrario, que es el que pasa a
// mandar. Un log al que se le borran renglones deja de servir para explicar qué
// pasó, y acá lo que se está contestando es justamente "¿esta salió o no?".
export async function marcarEnvioProveedor(
  id: number, usuario: string, rol: Role, opts: { manual?: boolean; deshacer?: boolean } = {},
): Promise<{ enviada: boolean }> {
  await ensureEstados();
  const pool = await getPool();
  const head = await pedir(pool).input("id", sql.Int, id)
    .query("SELECT ordenNo, idEstado FROM dbo.OrdenCompra WHERE idOrdenCompra=@id AND esEliminada=0");
  if (!head.recordset.length) throw new Error("Orden no encontrada.");
  const estado = codigoDeId(head.recordset[0].idEstado);
  // Mismo candado que el PDF: al proveedor solo se le manda una orden aprobada.
  // Quitar la marca sí se permite siempre (si la orden se reabrió, la marca vieja
  // es justo lo que hay que poder borrar).
  if (!opts.deshacer && estado !== "lanzado" && estado !== "completado") {
    throw new Error(`Esta orden todavía no se le puede mandar al proveedor: está ${NOMBRE_POR_CODIGO[estado ?? ""] ?? estado}.`);
  }
  const tipo = opts.deshacer ? MOV_DESHECHO : opts.manual ? MOV_ENVIADA : MOV_PDF;
  const detalle = opts.deshacer
    ? "Se quitó la marca de enviada al proveedor."
    : opts.manual ? "Marcada a mano como enviada al proveedor." : "Se descargó el PDF para el proveedor.";
  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    await logMov(tx, { entidad: "orden", idEntidad: id, documentoNo: head.recordset[0].ordenNo ?? "", tipoMovimiento: tipo, detalle, usuario, rol });
    await tx.commit();
  } catch (e) {
    await tx.rollback();
    throw e;
  }
  return { enviada: !opts.deshacer };
}

export async function listMovimientos(entidad: string, idEntidad: number) {
  await ensureEstados();
  const pool = await getPool();
  const r = await pedir(pool).input("e", sql.NVarChar(20), entidad).input("id", sql.Int, idEntidad)
    .query("SELECT * FROM dbo.Movimiento WHERE entidad=@e AND idEntidad=@id ORDER BY fecha DESC, idMovimiento DESC");
  return r.recordset.map((m) => ({
    id: String(m.idMovimiento), entidad: m.entidad, idEntidad: String(m.idEntidad), documentoNo: m.documentoNo ?? "",
    tipoMovimiento: m.tipoMovimiento, estadoAnterior: codigoDeId(m.idEstadoAnterior), estadoNuevo: codigoDeId(m.idEstadoNuevo),
    detalle: m.detalle ?? undefined, usuario: m.usuario, rol: m.rol as Role, fecha: m.fecha?.toISOString?.() ?? "",
  }));
}

/* ============================================================================
   Plantillas de solicitud (dbo.PlantillaSolicitud). Compartidas; el front
   filtra por creadoPor. Las líneas se guardan como JSON (code+cantidad+obra).
   ============================================================================ */

export type PlantillaLineaDB = { code: string; descripcion?: string; cantidad: number; unidad?: string; obraCodigo: string };
export type TipoPlantilla = "general" | "bodega";
export type Plantilla = { id: number; nombre: string; creadoPor: string; idClasificacion: number | null; tipo: TipoPlantilla; lineas: PlantillaLineaDB[]; fechaCreacion: string };

function parseLineas(json: string): PlantillaLineaDB[] {
  try {
    const arr = JSON.parse(json);
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

// ¿Existe ya la columna dbo.PlantillaSolicitud.tipo? (migración sql/plantilla_tipo.sql).
// Permite que el código funcione con o sin la columna, sin romper el listado.
async function plantillaTieneTipo(pool: sql.ConnectionPool): Promise<boolean> {
  try {
    const r = await pedir(pool).query("SELECT COL_LENGTH('dbo.PlantillaSolicitud','tipo') AS c");
    return r.recordset[0]?.c != null;
  } catch { return false; }
}
// tipo efectivo: el guardado, o inferido (sin clasificación ⇒ bodega) para filas viejas.
const tipoEfectivo = (tipo: unknown, idClas: number | null): TipoPlantilla =>
  tipo === "bodega" ? "bodega" : tipo === "general" ? "general" : (idClas == null ? "bodega" : "general");

export async function listPlantillas(): Promise<Plantilla[]> {
  const pool = await getPool();
  const hasTipo = await plantillaTieneTipo(pool);
  const cols = `idPlantillaSolicitud, nombre, creadoPor, idClasificacion, lineasJson, fechaCreacion${hasTipo ? ", tipo" : ""}`;
  const r = await pedir(pool).query(
    `SELECT ${cols} FROM dbo.PlantillaSolicitud WHERE esEliminada = 0 ORDER BY nombre`
  );
  return r.recordset.map((row) => {
    const idClas = row.idClasificacion ?? null;
    return {
      id: row.idPlantillaSolicitud,
      nombre: row.nombre,
      creadoPor: row.creadoPor,
      idClasificacion: idClas,
      tipo: tipoEfectivo(hasTipo ? row.tipo : undefined, idClas),
      lineas: parseLineas(row.lineasJson),
      fechaCreacion: row.fechaCreacion?.toISOString?.() ?? "",
    };
  });
}

export async function createPlantilla(input: { nombre: string; creadoPor: string; tipo?: TipoPlantilla; idClasificacion?: number | null; lineas: PlantillaLineaDB[] }): Promise<number> {
  const pool = await getPool();
  const hasTipo = await plantillaTieneTipo(pool);
  const lineasJson = JSON.stringify(input.lineas ?? []);
  const idClas = input.idClasificacion ?? null;
  const tipo: TipoPlantilla = input.tipo === "bodega" ? "bodega" : "general";
  // upsert por (nombre, creadoPor): si el mismo usuario reusa el nombre, se actualiza.
  const ex = await pedir(pool)
    .input("nombre", sql.NVarChar(100), input.nombre)
    .input("creadoPor", sql.NVarChar(100), input.creadoPor)
    .query("SELECT idPlantillaSolicitud FROM dbo.PlantillaSolicitud WHERE nombre=@nombre AND creadoPor=@creadoPor AND esEliminada=0");
  if (ex.recordset.length) {
    const id = ex.recordset[0].idPlantillaSolicitud as number;
    const req = pedir(pool)
      .input("id", sql.Int, id)
      .input("idClasificacion", sql.Int, idClas)
      .input("lineasJson", sql.NVarChar(sql.MAX), lineasJson)
      .input("modificadoPor", sql.NVarChar(100), input.creadoPor);
    if (hasTipo) req.input("tipo", sql.NVarChar(15), tipo);
    await req.query(`UPDATE dbo.PlantillaSolicitud SET idClasificacion=@idClasificacion, lineasJson=@lineasJson${hasTipo ? ", tipo=@tipo" : ""}, fechaModificacion=SYSUTCDATETIME(), modificadoPor=@modificadoPor WHERE idPlantillaSolicitud=@id`);
    return id;
  }
  const ins = pedir(pool)
    .input("nombre", sql.NVarChar(100), input.nombre)
    .input("creadoPor", sql.NVarChar(100), input.creadoPor)
    .input("idClasificacion", sql.Int, idClas)
    .input("lineasJson", sql.NVarChar(sql.MAX), lineasJson);
  if (hasTipo) ins.input("tipo", sql.NVarChar(15), tipo);
  const res = await ins.query(`INSERT dbo.PlantillaSolicitud (nombre, creadoPor, idClasificacion, lineasJson${hasTipo ? ", tipo" : ""}, esEliminada, fechaCreacion) OUTPUT INSERTED.idPlantillaSolicitud VALUES (@nombre,@creadoPor,@idClasificacion,@lineasJson${hasTipo ? ",@tipo" : ""},0,SYSUTCDATETIME())`);
  return res.recordset[0].idPlantillaSolicitud as number;
}

export async function updatePlantilla(id: number, input: { nombre: string; tipo?: TipoPlantilla; idClasificacion?: number | null; lineas: PlantillaLineaDB[]; usuario: string }): Promise<void> {
  const pool = await getPool();
  const hasTipo = await plantillaTieneTipo(pool);
  const tipo: TipoPlantilla = input.tipo === "bodega" ? "bodega" : "general";
  const req = pedir(pool)
    .input("id", sql.Int, id)
    .input("nombre", sql.NVarChar(100), input.nombre)
    .input("idClasificacion", sql.Int, input.idClasificacion ?? null)
    .input("lineasJson", sql.NVarChar(sql.MAX), JSON.stringify(input.lineas ?? []))
    .input("modificadoPor", sql.NVarChar(100), input.usuario || null);
  if (hasTipo) req.input("tipo", sql.NVarChar(15), tipo);
  await req.query(`UPDATE dbo.PlantillaSolicitud SET nombre=@nombre, idClasificacion=@idClasificacion, lineasJson=@lineasJson${hasTipo ? ", tipo=@tipo" : ""}, fechaModificacion=SYSUTCDATETIME(), modificadoPor=@modificadoPor WHERE idPlantillaSolicitud=@id`);
}

export async function deletePlantilla(id: number, usuario: string): Promise<void> {
  const pool = await getPool();
  await pedir(pool)
    .input("id", sql.Int, id)
    .input("modificadoPor", sql.NVarChar(100), usuario || null)
    .query("UPDATE dbo.PlantillaSolicitud SET esEliminada=1, fechaModificacion=SYSUTCDATETIME(), modificadoPor=@modificadoPor WHERE idPlantillaSolicitud=@id");
}

/* ============================================================================
   WBS: etapa -> partida -> sub_partida (maestro de clasificaciones) + matriz.
   "Clasificación" = sub_partida (nivel 1.1.1). Ver db/schema_clasificaciones.sql
   ============================================================================ */
export type WbsEtapa = { id: number; codigo: string; nombre: string };
export type WbsPartida = { id: number; codigo: string; nombre: string; etapaId: number | null };
export type WbsSubPartida = { id: number; codigo: string; nombre: string; partidaId: number | null };
export type Clasificacion = { id: number; nombre: string; partidaId: number | null; subPartidaId: number | null };

export async function listWbs(): Promise<{ etapas: WbsEtapa[]; partidas: WbsPartida[]; subpartidas: WbsSubPartida[]; clasificaciones: Clasificacion[] }> {
  const pool = await getPool();
  // OJO: en esta base, dbo.partida usa la convención "boletas" (idPartida/idEtapa/
  // esActivo) y NO existe dbo.sub_partidas. Aliaseamos las columnas de partida y las
  // clasificaciones cuelgan solo de partida (sin sub-partida).
  const [e, p, c] = await Promise.all([
    pedir(pool).query("SELECT id, codigo, nombre FROM dbo.etapa WHERE activo = 1 ORDER BY codigo"),
    pedir(pool).query("SELECT idPartida AS id, codigo, nombre, idEtapa AS etapa_id FROM dbo.partida WHERE esActivo = 1 ORDER BY codigo"),
    pedir(pool).query("SELECT id, nombre, partida_id, sub_partida_id FROM dbo.clasificacion WHERE activo = 1 ORDER BY nombre"),
  ]);
  return {
    etapas: e.recordset.map((r) => ({ id: r.id, codigo: String(r.codigo ?? ""), nombre: r.nombre ?? "" })),
    partidas: p.recordset.map((r) => ({ id: r.id, codigo: String(r.codigo ?? ""), nombre: r.nombre ?? "", etapaId: r.etapa_id ?? null })),
    subpartidas: [],
    clasificaciones: c.recordset.map((r) => ({ id: r.id, nombre: r.nombre ?? "", partidaId: r.partida_id ?? null, subPartidaId: r.sub_partida_id ?? null })),
  };
}

// Etapas (especialidades) de un ingeniero, por username → dbo.UsuarioEtapa.
//
// Va por el pool de AUTH, no por el de datos: esta consulta necesita el PADRÓN de
// usuarios (dbo.Usuario), que vive en la base de auth junto con UsuarioEtapa — y esa
// tabla tiene FK a Usuario Y a etapa, así que solo puede existir donde están las dos.
// Los idEtapa que devuelve se comparan contra dbo.etapa de la base de DATOS; los ids
// se conservan entre bases porque partida.idEtapa depende de ellos.
//
// Defensiva: si la tabla aún no existe o el usuario no tiene mapeo, devuelve []
// (la Matriz cae a "Todas las etapas" sin romperse).
export async function etapasDeUsuario(username: string): Promise<number[]> {
  const u = (username ?? "").trim();
  if (!u) return [];
  let etapas: number[] = [];
  try {
    const pool = await getAuthPool();
    const r = await pedir(pool).input("u", sql.NVarChar(256), u).query(
      "SELECT ue.idEtapa FROM dbo.UsuarioEtapa ue " +
      "JOIN dbo.Usuario us ON us.idUsuario = ue.idUsuario " +
      "WHERE us.username = @u"
    );
    etapas = r.recordset.map((x) => x.idEtapa as number).filter((n) => n != null);
  } catch (e) {
    // Se traga el error (la Matriz no se cae por esto) pero lo DEJA en el log: en
    // silencio, "sin mapeo" y "la tabla no existe en ninguna base" se ven igual.
    console.warn("etapasDeUsuario:", e);
    return [];
  }
  if (!etapas.length) return [];

  // Una etapa SIN clasificaciones activas no sirve como filtro: al ingeniero se le
  // abriría la Matriz filtrada y VACÍA, que se lee como "se perdió mi trabajo".
  // Mientras la etapa no tenga nada que mostrar es mejor no mandarla y que caiga a
  // "todas las etapas". Pasa hoy con ELECTROMECANICO (2 partidas, 0 clasificaciones)
  // y con las etapas nuevas de Infraestructura y Postventa.
  //
  // Va en DOS consultas, una por pool, a propósito: `UsuarioEtapa` vive con el padrón
  // y `partida`/`clasificacion` con los datos. Hoy son la misma base, pero un JOIN
  // entre las dos se rompería el día que se vuelvan a separar.
  try {
    const pool = await getPool();
    const req = pedir(pool);
    const params = etapas.map((e, i) => { req.input(`e${i}`, sql.Int, e); return `@e${i}`; });
    const r = await req.query(
      `SELECT DISTINCT pa.idEtapa FROM dbo.partida pa
         JOIN dbo.clasificacion c ON c.partida_id = pa.idPartida
        WHERE pa.idEtapa IN (${params.join(",")}) AND pa.esActivo = 1 AND c.activo = 1`
    );
    const conContenido = new Set(r.recordset.map((x) => x.idEtapa as number));
    return etapas.filter((e) => conContenido.has(e));
  } catch (e) {
    // Si no se pudo verificar, se devuelve lo que hay mapeado: es lo que pasaba antes.
    console.warn("etapasDeUsuario: no se pudo comprobar si las etapas tienen contenido:", e);
    return etapas;
  }
}

// Obras por las que arranca la Matriz de un ingeniero, por username → dbo.UsuarioObra.
//
// Es el hermano de `etapasDeUsuario` por el otro eje. Para Ana y Marco la fase no
// distingue su trabajo (infraestructura y postventa son OBRAS en BC, no fases de una
// casa), así que su Matriz arranca por obra. `patron` puede ser un código exacto
// ('INF-HDAII') o un patrón ('INF-%'), y se resuelve con LIKE: con el patrón, una
// obra nueva de infraestructura entra sola, sin tocar el mapeo.
//
// Dos consultas, una por pool, por lo mismo que en etapasDeUsuario: `UsuarioObra`
// vive con el padrón y `Obra` con los datos. Hoy son la misma base; un JOIN entre las
// dos se rompería el día que se separen.
//
// Si los patrones no calzan con ninguna obra devuelve [] a propósito: el consumidor
// cae a "todas las obras" en vez de abrir la Matriz filtrada y VACÍA.
export type ObraDeUsuario = { idObra: number; numeroObra: string; nombreMostrado: string };
export async function obrasDeUsuario(username: string): Promise<{ obras: ObraDeUsuario[]; patrones: string[] }> {
  const u = (username ?? "").trim();
  if (!u) return { obras: [], patrones: [] };
  let patrones: string[] = [];
  try {
    const pool = await getAuthPool();
    const r = await pedir(pool).input("u", sql.NVarChar(256), u).query(
      "SELECT uo.patron FROM dbo.UsuarioObra uo " +
      "JOIN dbo.Usuario us ON us.idUsuario = uo.idUsuario " +
      "WHERE us.username = @u"
    );
    patrones = r.recordset.map((x) => String(x.patron ?? "").trim()).filter(Boolean);
  } catch (e) {
    // La tabla puede no estar creada todavía: se avisa en el log y la Matriz sigue
    // mostrando todo (que es el comportamiento de siempre).
    console.warn("obrasDeUsuario:", e);
    return { obras: [], patrones: [] };
  }
  if (!patrones.length) return { obras: [], patrones: [] };
  try {
    const pool = await getPool();
    const req = pedir(pool);
    const cond = patrones.map((pat, i) => { req.input(`p${i}`, sql.NVarChar(50), pat); return `numeroObra LIKE @p${i}`; });
    const r = await req.query(
      `SELECT idObra, numeroObra, nombreMostrado FROM dbo.Obra
        WHERE ${cond.join(" OR ")} ORDER BY numeroObra`);
    return {
      obras: r.recordset.map((x) => ({ idObra: x.idObra, numeroObra: String(x.numeroObra ?? "").trim(), nombreMostrado: x.nombreMostrado ?? "" })),
      patrones,
    };
  } catch (e) {
    console.warn("obrasDeUsuario: no se pudieron resolver los patrones:", e);
    return { obras: [], patrones };
  }
}

// Crea una clasificación (control del ingeniero) colgando de una partida O de una sub_partida.
export async function createClasificacion(input: { nombre: string; partidaId?: number | null; subPartidaId?: number | null }): Promise<number> {
  const pool = await getPool();
  const nombre = input.nombre.trim();
  const partidaId = input.partidaId ?? null;
  const subPartidaId = input.subPartidaId ?? null;
  if (!nombre) throw new Error("Falta el nombre");
  if ((partidaId == null) === (subPartidaId == null)) throw new Error("Indicá una partida O una sub-partida (una sola)");
  const ins = await pedir(pool)
    .input("nombre", sql.NVarChar(160), nombre)
    .input("partidaId", sql.Int, partidaId)
    .input("subPartidaId", sql.Int, subPartidaId)
    .query("INSERT dbo.clasificacion (nombre, partida_id, sub_partida_id, activo, creado_en) OUTPUT INSERTED.id VALUES (@nombre,@partidaId,@subPartidaId,1,SYSUTCDATETIME())");
  return ins.recordset[0].id as number;
}

// Actualiza una clasificación existente (nombre y padre). Mantiene el XOR
// partida/sub-partida por el CHECK de la tabla. En AdelanteSBX solo hay partida.
export async function updateClasificacion(id: number, input: { nombre: string; partidaId?: number | null; subPartidaId?: number | null }): Promise<void> {
  const pool = await getPool();
  const nombre = input.nombre.trim();
  const partidaId = input.partidaId ?? null;
  const subPartidaId = input.subPartidaId ?? null;
  if (!nombre) throw new Error("Falta el nombre");
  if ((partidaId == null) === (subPartidaId == null)) throw new Error("Indicá una partida O una sub-partida (una sola)");
  await pedir(pool)
    .input("id", sql.Int, id)
    .input("nombre", sql.NVarChar(160), nombre)
    .input("partidaId", sql.Int, partidaId)
    .input("subPartidaId", sql.Int, subPartidaId)
    .query("UPDATE dbo.clasificacion SET nombre=@nombre, partida_id=@partidaId, sub_partida_id=@subPartidaId WHERE id=@id AND activo=1");
}

// Crea una clasificación (sub_partida) bajo una partida; el código se autogenera
// como <codigoPartida>.<siguiente>.
export async function createSubPartida(input: { partidaId: number; nombre: string }): Promise<number> {
  const pool = await getPool();
  const pr = await pedir(pool).input("pid", sql.Int, input.partidaId).query("SELECT codigo FROM dbo.partida WHERE id=@pid");
  if (!pr.recordset.length) throw new Error("Partida no encontrada");
  const pcod = String(pr.recordset[0].codigo);
  const mx = await pedir(pool).input("pid", sql.Int, input.partidaId)
    .query("SELECT MAX(CAST(RIGHT(codigo, CHARINDEX('.', REVERSE(codigo)) - 1) AS INT)) AS m FROM dbo.sub_partidas WHERE partida_id=@pid AND codigo LIKE '%.%.%'");
  const next = (mx.recordset[0].m ?? 0) + 1;
  const codigo = `${pcod}.${next}`;
  const ins = await pedir(pool)
    .input("codigo", sql.VarChar(20), codigo)
    .input("nombre", sql.NVarChar(200), input.nombre)
    .input("pid", sql.Int, input.partidaId)
    .query("INSERT dbo.sub_partidas (codigo, nombre, partida_id, activo, creado_en) OUTPUT INSERTED.id VALUES (@codigo,@nombre,@pid,1,SYSUTCDATETIME())");
  return ins.recordset[0].id as number;
}

export type ObraLite = { idObra: number; numeroObra: string; nombreMostrado: string; areaCosteo: string; proyecto: string };
export async function listObras(): Promise<ObraLite[]> {
  const pool = await getPool();
  const r = await pedir(pool).query("SELECT idObra, numeroObra, nombreMostrado, areaCosteo, proyectoPadre FROM dbo.Obra ORDER BY numeroObra");
  return r.recordset.map((x) => {
    const numero = x.numeroObra ?? "";
    // Proyecto = proyectoPadre si viene, si no el prefijo del código (VN, VC, VB…).
    const prefijo = String(numero).split(/[-.\s]/)[0] || "";
    return { idObra: x.idObra, numeroObra: numero, nombreMostrado: x.nombreMostrado ?? "", areaCosteo: x.areaCosteo ?? "", proyecto: (x.proyectoPadre ?? "") || prefijo };
  });
}

export type MatrizCelda = { idObra: number; idClasificacion: number; estado: string };
export async function matrizCeldas(): Promise<MatrizCelda[]> {
  const pool = await getPool();
  const r = await pedir(pool).query("SELECT idObra, idClasificacion, estado FROM dbo.vw_MatrizObraClasificacion");
  return r.recordset.map((x) => ({ idObra: x.idObra, idClasificacion: x.idClasificacion, estado: x.estado ?? "" }));
}

/* ============================================================================
   Vistas de tabla guardadas por usuario (DataTable / TanStack). Ver
   db/schema_tabla_vistas.sql
   ============================================================================ */
export type TablaVista = { id: number; nombre: string; config: any; esPredeterminada: boolean };

export async function listVistas(usuario: string, tablaKey: string): Promise<TablaVista[]> {
  const pool = await getPool();
  const r = await pedir(pool)
    .input("usuario", sql.NVarChar(100), usuario)
    .input("tablaKey", sql.NVarChar(60), tablaKey)
    .query("SELECT id, nombre, configJson, esPredeterminada FROM dbo.TablaVista WHERE esEliminada=0 AND usuario=@usuario AND tablaKey=@tablaKey ORDER BY nombre");
  return r.recordset.map((row) => {
    let config: any = {};
    try { config = JSON.parse(row.configJson); } catch { config = {}; }
    return { id: row.id, nombre: row.nombre, config, esPredeterminada: !!row.esPredeterminada };
  });
}

export async function saveVista(input: { usuario: string; tablaKey: string; nombre: string; config: any; esPredeterminada?: boolean }): Promise<number> {
  const pool = await getPool();
  const configJson = JSON.stringify(input.config ?? {});
  const pred = input.esPredeterminada ? 1 : 0;
  if (pred) {
    await pedir(pool).input("usuario", sql.NVarChar(100), input.usuario).input("tablaKey", sql.NVarChar(60), input.tablaKey)
      .query("UPDATE dbo.TablaVista SET esPredeterminada=0 WHERE usuario=@usuario AND tablaKey=@tablaKey");
  }
  const ex = await pedir(pool)
    .input("usuario", sql.NVarChar(100), input.usuario).input("tablaKey", sql.NVarChar(60), input.tablaKey).input("nombre", sql.NVarChar(100), input.nombre)
    .query("SELECT id FROM dbo.TablaVista WHERE usuario=@usuario AND tablaKey=@tablaKey AND nombre=@nombre AND esEliminada=0");
  if (ex.recordset.length) {
    const id = ex.recordset[0].id as number;
    await pedir(pool).input("id", sql.Int, id).input("configJson", sql.NVarChar(sql.MAX), configJson).input("pred", sql.Bit, pred)
      .query("UPDATE dbo.TablaVista SET configJson=@configJson, esPredeterminada=@pred, fechaModificacion=SYSUTCDATETIME() WHERE id=@id");
    return id;
  }
  const ins = await pedir(pool)
    .input("usuario", sql.NVarChar(100), input.usuario).input("tablaKey", sql.NVarChar(60), input.tablaKey).input("nombre", sql.NVarChar(100), input.nombre)
    .input("configJson", sql.NVarChar(sql.MAX), configJson).input("pred", sql.Bit, pred)
    .query("INSERT dbo.TablaVista (usuario, tablaKey, nombre, configJson, esPredeterminada, esEliminada, fechaCreacion) OUTPUT INSERTED.id VALUES (@usuario,@tablaKey,@nombre,@configJson,@pred,0,SYSUTCDATETIME())");
  return ins.recordset[0].id as number;
}

export async function deleteVista(id: number, usuario: string): Promise<void> {
  const pool = await getPool();
  await pedir(pool).input("id", sql.Int, id).input("usuario", sql.NVarChar(100), usuario)
    .query("UPDATE dbo.TablaVista SET esEliminada=1, fechaModificacion=SYSUTCDATETIME() WHERE id=@id AND usuario=@usuario");
}

/* ============================================================================
   NOTAS DE CRÉDITO (Bodega) — líneas de factura recibida con problema (dañado /
   menos cantidad / precio distinto) para emitir una nota de crédito.
   Tabla dbo.NotaCreditoDet (ver sql/notas_credito.sql). Aislado del bootstrap.
   ============================================================================ */
export interface NewNotaCreditoDB {
  idOrdenCompra: number;
  usuario: string;
  lineas: { ordenLineaId?: string; articuloNo?: string; descripcion: string; motivo: string; cantidad: number; precioUnitario?: number; nota?: string }[];
}

// Auto-provisiona la tabla si no existe (igual que ensureEstados con el catálogo).
// Antes dependía de correr sql/notas_credito.sql a mano en la base; si no se
// corría, el INSERT/SELECT fallaba y el error se tragaba → las NC "desaparecían".
let notasCreditoTableReady = false;
async function ensureNotasCreditoTable() {
  if (notasCreditoTableReady) return;
  const pool = await getPool();
  await pedir(pool).query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'NotaCreditoDet' AND schema_id = SCHEMA_ID('dbo'))
    BEGIN
      CREATE TABLE dbo.NotaCreditoDet (
        idNotaCreditoDet  INT IDENTITY(1,1) PRIMARY KEY,
        idOrdenCompra     INT            NOT NULL,
        idOrdenCompraDet  INT            NULL,
        articuloNo        NVARCHAR(40)   NULL,
        descripcion       NVARCHAR(200)  NULL,
        motivo            NVARCHAR(30)   NOT NULL,
        cantidad          DECIMAL(18,4)  NOT NULL,
        precioUnitario    DECIMAL(18,4)  NULL,
        nota              NVARCHAR(300)  NULL,
        estado            NVARCHAR(20)   NOT NULL CONSTRAINT DF_NotaCreditoDet_estado DEFAULT ('pendiente'),
        esEliminada       BIT            NOT NULL CONSTRAINT DF_NotaCreditoDet_elim   DEFAULT (0),
        fechaCreacion     DATETIME       NOT NULL CONSTRAINT DF_NotaCreditoDet_fc     DEFAULT (getdate()),
        creadoPor         NVARCHAR(100)  NULL
      );
      CREATE INDEX IX_NotaCreditoDet_orden ON dbo.NotaCreditoDet(idOrdenCompra);
    END`);
  notasCreditoTableReady = true;
}

export async function createNotasCredito(input: NewNotaCreditoDB): Promise<number> {
  await ensureNotasCreditoTable();
  const pool = await getPool();
  let n = 0;
  for (const l of input.lineas) {
    if (!l.descripcion || !(l.cantidad > 0)) continue;
    await pedir(pool)
      .input("idOrdenCompra", sql.Int, input.idOrdenCompra)
      .input("idOrdenCompraDet", sql.Int, l.ordenLineaId ? Number(l.ordenLineaId) : null)
      .input("articuloNo", sql.NVarChar(40), l.articuloNo ?? null)
      .input("descripcion", sql.NVarChar(200), l.descripcion)
      .input("motivo", sql.NVarChar(30), l.motivo)
      .input("cantidad", sql.Decimal(18, 4), l.cantidad)
      .input("precioUnitario", sql.Decimal(18, 4), l.precioUnitario ?? null)
      .input("nota", sql.NVarChar(300), l.nota ?? null)
      .input("creadoPor", sql.NVarChar(100), input.usuario)
      .query(`INSERT dbo.NotaCreditoDet (idOrdenCompra,idOrdenCompraDet,articuloNo,descripcion,motivo,cantidad,precioUnitario,nota,estado,esEliminada,fechaCreacion,creadoPor)
              VALUES (@idOrdenCompra,@idOrdenCompraDet,@articuloNo,@descripcion,@motivo,@cantidad,@precioUnitario,@nota,'pendiente',0,getdate(),@creadoPor)`);
    n++;
  }
  return n;
}

// Cerrar (o reabrir) una línea de nota de crédito. La columna `estado` y el estado
// "resuelta" ya existían en el modelo, pero nada los escribía: la lista de
// Contabilidad solo crecía. Queda además en la bitácora de la orden, para saber
// quién la acreditó y cuándo (la tabla no tiene columna de modificación).
export async function setNotaCreditoEstado(id: number, estado: "pendiente" | "resuelta", usuario: string, rol: Role): Promise<void> {
  await ensureNotasCreditoTable();
  const pool = await getPool();
  const prev = await pedir(pool).input("id", sql.Int, id).query(
    `SELECT nc.idOrdenCompra, nc.descripcion, o.ordenNo
       FROM dbo.NotaCreditoDet nc
       LEFT JOIN dbo.OrdenCompra o ON o.idOrdenCompra = nc.idOrdenCompra
      WHERE nc.idNotaCreditoDet=@id`);
  if (!prev.recordset.length) throw new Error(`Nota de crédito ${id} no encontrada`);
  await pedir(pool).input("id", sql.Int, id).input("e", sql.NVarChar(20), estado)
    .query("UPDATE dbo.NotaCreditoDet SET estado=@e WHERE idNotaCreditoDet=@id");
  const row = prev.recordset[0];
  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    await logMov(tx, {
      entidad: "orden", idEntidad: Number(row.idOrdenCompra), documentoNo: row.ordenNo ?? "",
      tipoMovimiento: estado === "resuelta" ? "nc_resuelta" : "nc_reabierta",
      detalle: row.descripcion ?? undefined, usuario, rol,
    });
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }
}

export async function listNotasCredito(): Promise<NotaCreditoLinea[]> {
  await ensureNotasCreditoTable();
  const pool = await getPool();
  const r = await pedir(pool).query(`
    SELECT nc.idNotaCreditoDet, nc.idOrdenCompra, nc.idOrdenCompraDet, nc.articuloNo, nc.descripcion,
           nc.motivo, nc.cantidad, nc.precioUnitario, nc.nota, nc.estado, nc.fechaCreacion, o.ordenNo, o.bcNo
    FROM dbo.NotaCreditoDet nc
    LEFT JOIN dbo.OrdenCompra o ON o.idOrdenCompra = nc.idOrdenCompra
    WHERE ISNULL(nc.esEliminada,0)=0
    ORDER BY nc.fechaCreacion DESC`);
  return r.recordset.map((x: any) => ({
    id: String(x.idNotaCreditoDet),
    ordenId: String(x.idOrdenCompra),
    // El N.º que se maneja es el de BC; sin él va el rótulo interno, nunca un
    // "CP-…" que en BC no existe (antes salía el interno crudo aunque la orden ya
    // tuviera su número de BC en la misma fila de la consulta).
    ordenNumero: x.bcNo || etiquetaInterna(x.ordenNo ?? ""),
    ordenLineaId: x.idOrdenCompraDet != null ? String(x.idOrdenCompraDet) : undefined,
    articuloNo: x.articuloNo ?? undefined,
    descripcion: x.descripcion ?? "",
    motivo: x.motivo,
    cantidad: Number(x.cantidad) || 0,
    precioUnitario: x.precioUnitario != null ? Number(x.precioUnitario) : undefined,
    nota: x.nota ?? undefined,
    fecha: x.fechaCreacion instanceof Date ? x.fechaCreacion.toISOString() : String(x.fechaCreacion ?? ""),
    estado: (x.estado ?? "pendiente") as NotaCreditoLinea["estado"],
    // Deep links a BC, SOLO con el N.º de BC:
    //  • bcFacturaUrl → Facturas de compra registradas (para hacer la NC).
    //  • bcUrl → el Pedido de compra (la orden que armó Proveeduría).
    // Antes caían al N.º de la app cuando faltaba el de BC, y el link abría BC
    // filtrando por un número que allá no existe: una lista vacía sin explicación.
    // Sin N.º de BC no hay link.
    bcFacturaUrl: (x.bcNo && bcDeepLinkFacturaRegistrada(String(x.bcNo))) || undefined,
    bcUrl: (x.bcNo && bcDeepLinkPedido(String(x.bcNo))) || undefined,
  }));
}

/* ============================================================================
   CARGO SOBRE FACTURA (Contabilidad) — histórico de los cargos de un tercero
   (flete, traspaso de lotes…) que se registran en BC desde /facturacion/cargo.
   BC solo sabe que los registró la app (User_ID BUSINESSCENTRAL_API_ADELANTE) y
   la app no guardaba nada: quién lo hizo, a qué recepciones se asignó y si había
   un borrador de la misma factura en BC queda acá.
   Tablas dbo.CargoRecibido + dbo.CargoRecibidoDet (ver
   sql/cargo_recibido_historial.sql). Se crean solas, como las de notas de crédito.
   ============================================================================ */
export interface NewCargoRecibidoDB {
  facturaBc: string;
  proveedorNo: string;
  proveedorNombre?: string;
  facturaProveedor: string;
  fechaFactura?: string;       // yyyy-mm-dd
  moneda?: string;
  tipoCargo?: string;
  descripcionCargo?: string;
  cantidad: number;
  precioUnitario: number;
  importe: number;
  metodo?: string;
  borradores: string[];        // CF-… de la misma factura que había en BC al registrar
  lineas: LineaCargoHist[];
  usuario: string;
  rol: Role;
}

let cargosTablasListas = false;
async function ensureCargosRecibidosTables() {
  if (cargosTablasListas) return;
  const pool = await getPool();
  await pedir(pool).query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'CargoRecibido' AND schema_id = SCHEMA_ID('dbo'))
    BEGIN
      CREATE TABLE dbo.CargoRecibido (
        idCargoRecibido   INT IDENTITY(1,1) PRIMARY KEY,
        facturaBc         NVARCHAR(30)   NULL,
        proveedorNo       NVARCHAR(30)   NOT NULL,
        proveedorNombre   NVARCHAR(150)  NULL,
        facturaProveedor  NVARCHAR(50)   NOT NULL,
        fechaFactura      DATE           NULL,
        moneda            NVARCHAR(10)   NULL,
        tipoCargo         NVARCHAR(30)   NULL,
        descripcionCargo  NVARCHAR(150)  NULL,
        cantidad          DECIMAL(18,4)  NOT NULL,
        precioUnitario    DECIMAL(18,4)  NOT NULL,
        importe           DECIMAL(18,4)  NOT NULL,
        metodo            NVARCHAR(20)   NULL,
        borradoresBc      NVARCHAR(300)  NULL,
        esEliminada       BIT            NOT NULL CONSTRAINT DF_CargoRecibido_elim DEFAULT (0),
        fechaCreacion     DATETIME       NOT NULL CONSTRAINT DF_CargoRecibido_fc   DEFAULT (getdate()),
        creadoPor         NVARCHAR(100)  NULL,
        rol               NVARCHAR(20)   NULL
      );
    END
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'CargoRecibidoDet' AND schema_id = SCHEMA_ID('dbo'))
    BEGIN
      CREATE TABLE dbo.CargoRecibidoDet (
        idCargoRecibidoDet INT IDENTITY(1,1) PRIMARY KEY,
        idCargoRecibido    INT            NOT NULL,
        recepcionNo        NVARCHAR(30)   NOT NULL,
        lineaNo            INT            NOT NULL,
        articuloNo         NVARCHAR(40)   NULL,
        descripcion        NVARCHAR(200)  NULL,
        almacen            NVARCHAR(20)   NULL,
        cantidad           DECIMAL(18,4)  NULL,
        importeLinea       DECIMAL(18,4)  NULL,
        monedaLinea        NVARCHAR(10)   NULL,
        asignadoEstimado   DECIMAL(18,4)  NULL
      );
      CREATE INDEX IX_CargoRecibidoDet_cargo ON dbo.CargoRecibidoDet(idCargoRecibido);
    END`);
  cargosTablasListas = true;
}

export async function createCargoRecibido(input: NewCargoRecibidoDB): Promise<number> {
  await ensureCargosRecibidosTables();
  const pool = await getPool();
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(input.fechaFactura ?? "") ? new Date(`${input.fechaFactura}T00:00:00Z`) : null;
  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    const r = await pedirTx(tx)
      .input("facturaBc", sql.NVarChar(30), (input.facturaBc ?? "").slice(0, 30) || null)
      .input("proveedorNo", sql.NVarChar(30), input.proveedorNo.slice(0, 30))
      .input("proveedorNombre", sql.NVarChar(150), (input.proveedorNombre ?? "").slice(0, 150) || null)
      .input("facturaProveedor", sql.NVarChar(50), input.facturaProveedor.slice(0, 50))
      .input("fechaFactura", sql.Date, fecha)
      .input("moneda", sql.NVarChar(10), (input.moneda ?? "").slice(0, 10))
      .input("tipoCargo", sql.NVarChar(30), (input.tipoCargo ?? "").slice(0, 30) || null)
      .input("descripcionCargo", sql.NVarChar(150), (input.descripcionCargo ?? "").slice(0, 150) || null)
      .input("cantidad", sql.Decimal(18, 4), input.cantidad)
      .input("precioUnitario", sql.Decimal(18, 4), input.precioUnitario)
      .input("importe", sql.Decimal(18, 4), input.importe)
      .input("metodo", sql.NVarChar(20), (input.metodo ?? "").slice(0, 20) || null)
      .input("borradoresBc", sql.NVarChar(300), input.borradores.join(",").slice(0, 300) || null)
      .input("creadoPor", sql.NVarChar(100), input.usuario)
      .input("rol", sql.NVarChar(20), input.rol)
      .query(`INSERT dbo.CargoRecibido (facturaBc,proveedorNo,proveedorNombre,facturaProveedor,fechaFactura,moneda,tipoCargo,descripcionCargo,cantidad,precioUnitario,importe,metodo,borradoresBc,creadoPor,rol)
              OUTPUT INSERTED.idCargoRecibido AS id
              VALUES (@facturaBc,@proveedorNo,@proveedorNombre,@facturaProveedor,@fechaFactura,@moneda,@tipoCargo,@descripcionCargo,@cantidad,@precioUnitario,@importe,@metodo,@borradoresBc,@creadoPor,@rol)`);
    const id = Number(r.recordset[0].id);
    for (const l of input.lineas) {
      await pedirTx(tx)
        .input("id", sql.Int, id)
        .input("recepcionNo", sql.NVarChar(30), l.recepcionNo)
        .input("lineaNo", sql.Int, l.lineaNo)
        .input("articuloNo", sql.NVarChar(40), l.articuloNo || null)
        .input("descripcion", sql.NVarChar(200), l.descripcion || null)
        .input("almacen", sql.NVarChar(20), l.almacen || null)
        .input("cantidad", sql.Decimal(18, 4), l.cantidad)
        .input("importeLinea", sql.Decimal(18, 4), l.importe)
        .input("monedaLinea", sql.NVarChar(10), l.moneda)
        .input("asignado", sql.Decimal(18, 4), l.asignado)
        .query(`INSERT dbo.CargoRecibidoDet (idCargoRecibido,recepcionNo,lineaNo,articuloNo,descripcion,almacen,cantidad,importeLinea,monedaLinea,asignadoEstimado)
                VALUES (@id,@recepcionNo,@lineaNo,@articuloNo,@descripcion,@almacen,@cantidad,@importeLinea,@monedaLinea,@asignado)`);
    }
    await tx.commit();
    return id;
  } catch (e) { await tx.rollback(); throw e; }
}

const iso = (v: any) => (v instanceof Date ? v.toISOString() : String(v ?? ""));

export async function listCargosRecibidos(top = 300): Promise<CargoRecibidoHist[]> {
  await ensureCargosRecibidosTables();
  const pool = await getPool();
  const ultimos = `SELECT TOP (@top) idCargoRecibido FROM dbo.CargoRecibido
                    WHERE ISNULL(esEliminada,0)=0 ORDER BY fechaCreacion DESC, idCargoRecibido DESC`;
  const cab = await pedir(pool).input("top", sql.Int, top).query(
    `SELECT c.* FROM dbo.CargoRecibido c WHERE c.idCargoRecibido IN (${ultimos})
      ORDER BY c.fechaCreacion DESC, c.idCargoRecibido DESC`);
  if (!cab.recordset.length) return [];
  const det = await pedir(pool).input("top", sql.Int, top).query(
    `SELECT d.* FROM dbo.CargoRecibidoDet d WHERE d.idCargoRecibido IN (${ultimos})
      ORDER BY d.idCargoRecibido, d.idCargoRecibidoDet`);
  const lineasDe = new Map<number, LineaCargoHist[]>();
  for (const d of det.recordset as any[]) {
    const recepcionNo = String(d.recepcionNo ?? "");
    const l: LineaCargoHist = {
      recepcionNo,
      lineaNo: Number(d.lineaNo) || 0,
      articuloNo: d.articuloNo ?? "",
      descripcion: d.descripcion ?? "",
      almacen: d.almacen ?? "",
      cantidad: Number(d.cantidad) || 0,
      importe: Number(d.importeLinea) || 0,
      moneda: d.monedaLinea ?? "",
      asignado: d.asignadoEstimado != null ? Number(d.asignadoEstimado) : null,
      recepcionUrl: (recepcionNo && bcDeepLinkRecepcion(recepcionNo)) || undefined,
    };
    const k = Number(d.idCargoRecibido);
    if (!lineasDe.has(k)) lineasDe.set(k, []);
    lineasDe.get(k)!.push(l);
  }
  return (cab.recordset as any[]).map((c) => {
    const facturaBc = String(c.facturaBc ?? "").trim();
    return {
      id: String(c.idCargoRecibido),
      facturaBc,
      // Sin un N.º de BC de verdad (el codeunit contesta "Registrado" si no lo trae) no hay link.
      bcFacturaUrl: (/^[A-Z]+-\d+/.test(facturaBc) && bcDeepLinkFacturaPorNo(facturaBc)) || undefined,
      proveedorNo: c.proveedorNo ?? "",
      proveedorNombre: c.proveedorNombre ?? "",
      facturaProveedor: c.facturaProveedor ?? "",
      fechaFactura: c.fechaFactura ? iso(c.fechaFactura).slice(0, 10) : undefined,
      moneda: c.moneda ?? "",
      tipoCargo: c.tipoCargo ?? "",
      descripcionCargo: c.descripcionCargo ?? "",
      cantidad: Number(c.cantidad) || 0,
      precioUnitario: Number(c.precioUnitario) || 0,
      importe: Number(c.importe) || 0,
      metodo: c.metodo ?? "",
      borradores: String(c.borradoresBc ?? "").split(",").map((s) => s.trim()).filter(Boolean)
        .map((numero) => ({ numero, url: bcDeepLinkFacturaBorrador(numero) || undefined })),
      registradoPor: c.creadoPor ?? "",
      rol: c.rol ?? "",
      fecha: iso(c.fechaCreacion),
      lineas: lineasDe.get(Number(c.idCargoRecibido)) ?? [],
    };
  });
}
