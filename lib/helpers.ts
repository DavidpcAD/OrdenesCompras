import type { EnvioARevision, LineType, MotivoNC, Movimiento, Orden, OrdenLinea, Pedido, PedidoLinea, Recepcion, RecepcionLinea, Role, TipoSolicitud } from "./types.ts";
import { comentarioSinMarcasInternas, motivoDeCierre, segmentosDeNota } from "./cierre-solicitud.ts";

// ── QUÉ ES CADA TIPO DE LÍNEA, EN UN SOLO LUGAR ──────────────────────────────
// Una orden puede llevar cuatro tipos de línea (ver LineType) y el código las
// separa por DOS criterios distintos que no hay que confundir:
//
//  · `esLineaMaterial` — es un ARTÍCULO de inventario. Es lo que tiene existencias
//    en BC, historial de compras por insumo, variante, unidad de compra convertible
//    y solicitud de origen. Un recurso o un activo fijo NO son eso.
//  · `esLineaRecibible` — se recibe y se factura POR CANTIDAD. Son las tres primeras
//    (artículo, recurso, activo fijo): un servicio o un activo también se liquidan
//    en la pantalla de Bodega. El CARGO es la excepción: no se recibe, se reparte
//    entre las demás al registrar.
//
// Antes esto se escribía como `tipo === "articulo"` o `tipo !== "cargo"` en cada
// lugar, y con solo dos tipos las dos formas daban lo mismo. Con cuatro ya no: la
// diferencia decide si una compra de un servicio traba el % recibido o si un activo
// fijo se le pide a BC como si tuviera existencias.
export const esLineaMaterial = (l: Pick<OrdenLinea, "tipo">) => l.tipo === "articulo";

// ── LÍNEAS QUE IRÍAN EN PRECIO CERO ──────────────────────────────────────────
// Una orden NO se manda a aprobar con material sin precio: no hay monto que
// aprobar, y Business Central no deja lanzar el pedido — o sea que el "no" le cae
// al aprobador, que es justo quien no lo puede arreglar. Pasó el 6 oct 2026 con la
// orden de PED-000524 (CINTA MALLA 2" ADHESIVA P/GYPSUM en ₡0,00): Luis Roberto la
// aprobó y no la pudo lanzar.
//
// Hubo un freno así desde el 13 jul 2026, pero vivía en `lib/aprobar.ts` —el
// chokepoint de cuando el pedido en BC lo creaba la app de Producción al aprobar— y
// se fue con ese archivo cuando se borró por código muerto (c834d62, 10 ago). Quedó
// solo el chequeo de la pantalla "armar orden", así que todo lo que no pasa por ahí
// (guardar como Abierta y enviar desde el detalle, o una compra directa) salía sin
// precio. Por eso ahora es UNA función que usan el servidor y las tres pantallas.
//
// Aplica a cualquier tipo de línea: un cargo en cero tampoco tiene por qué viajar
// (las pantallas ni siquiera lo agregan). Un precio que no es número cuenta como
// cero — `Number("")` da 0 y `Number("abc")` da NaN, y ninguno es precio. Guardar la
// orden como ABIERTA sigue permitido: ahí es un borrador y el precio puede estar
// pendiente de que el proveedor lo confirme. (Cubierto por tests.)
export type LineaConPrecio = {
  precio?: number | string;          // como la escriben las pantallas y el payload a BC
  precioUnitario?: number | string;  // como vive en la orden (OrdenLinea)
  descripcion?: string;
  itemNo?: string;
  articuloId?: string;
};

export function lineasSinPrecio(lineas: readonly LineaConPrecio[] | null | undefined): string[] {
  return (lineas ?? [])
    .filter((l) => !(Number(l.precio ?? l.precioUnitario) > 0))
    .map((l) => l.descripcion || l.itemNo || l.articuloId || "línea");
}
export const esLineaRecibible = (l: Pick<OrdenLinea, "tipo">) => l.tipo !== "cargo";
export const esLineaCargo = (l: Pick<OrdenLinea, "tipo">) => l.tipo === "cargo";

// Cómo se llama cada tipo en pantalla (el vocabulario de BC, que es el que usan
// Proveeduría y Contabilidad cuando abren el pedido allá).
export const ETIQUETA_TIPO_LINEA: Record<LineType, string> = {
  articulo: "Artículo",
  recurso: "Recurso",
  activo_fijo: "Activo fijo",
  cargo: "Cargo",
};
export const etiquetaTipoLinea = (t?: LineType | string) =>
  ETIQUETA_TIPO_LINEA[(t ?? "articulo") as LineType] ?? "Artículo";

// Badge del tipo de solicitud (Material / Repuesto / Stock).
export function tipoSolicitudBadge(t: TipoSolicitud): { label: string; tone: string } {
  return t === "repuesto" ? { label: "Repuesto", tone: "yellow" }
    : t === "stock" ? { label: "Stock", tone: "gray" }
    : { label: "Material", tone: "green" };
}

// Qué tipo de movimiento de la bitácora es una DEVOLUCIÓN y qué tipo es una EDICIÓN.
//
// Se decide en JS y no en el `LIKE` del SQL porque ahí ya se metió el gol: filtrar
// por '%devol%' NO encuentra "devuelto" (dice "devu-elto"), que es justo el tipo que
// escribe esta app — la bandeja salía vacía en producción con la devolución sentada
// en la tabla. El SQL filtra ancho ('%dev%', '%edit%'…) y la decisión fina, que es la
// que se puede equivocar, vive acá con pruebas.
//
// Las dos apps escriben en la misma bitácora y cada una nombra los tipos a su manera
// ("devuelto", "devuelta", "devolución"; "editado", "edición", "modificado"), así que
// se acepta cualquiera de las formas.
const norm = (t?: string) => (t ?? "").trim().toLowerCase();
export function esTipoDevolucion(tipo?: string): boolean {
  const t = norm(tipo);
  return t.includes("devuelt") || t.includes("devol");
}
export function esTipoEdicion(tipo?: string): boolean {
  const t = norm(tipo);
  return t.includes("edit") || t.includes("edic") || t.includes("modific");
}

// En qué punto va una solicitud que Proveeduría devolvió:
//   "esperando"  -> todavía tiene líneas marcadas como devueltas (o el pedido entero
//                   está devuelto): la pelota la tiene el ingeniero, no hay nada que
//                   hacer de este lado.
//   "corregida"  -> hubo devolución, ya NO queda nada marcado y TODAVÍA hay saldo por
//                   ordenar: el ingeniero la arregló y hay que comprarla. ESTO es lo
//                   accionable, y antes no se veía en ninguna parte — la solicitud
//                   simplemente desaparecía de la bandeja cuando la corregían.
//   null         -> nunca se devolvió, o ya se ordenó lo que volvió corregido.
//
// El saldo es la condición de SALIDA: sin él, una corregida se quedaba en la bandeja
// (y en el punto rojo del menú) para siempre, que es justo el número que no se puede
// bajar. Al armar la orden con lo que volvió, la solicitud se queda sin pendiente y
// sale sola. Si el ingeniero BORRÓ la línea en vez de corregirla también sale: no hay
// nada que comprar.
//
// `p.devolucion` sale de la bitácora (ver devolucionesDeSolicitudes en repo.ts): el
// estado por línea se borra al corregir, así que sin el log no habría cómo saber que
// esta solicitud pasó por una devolución.
export type EstadoDevolucion = "esperando" | "corregida";
export function estadoDeDevolucion(p: Pedido): EstadoDevolucion | null {
  // Una solicitud ARCHIVADA no es trabajo pendiente de nadie: el saldo que le queda
  // se dio de baja a propósito. Sin este corte se quedaba clavada en "Listas para
  // ordenar" y en el punto rojo del menú para siempre —`pedidoTieneSaldo` sigue
  // diciendo true—, que es exactamente el número imposible de bajar que el
  // comentario de arriba dice que se quiso evitar. Y es el caso de todos los días:
  // devuelta → el ingeniero la corrige → se decide no comprar el resto → se cierra.
  if (p.estado === "cerrado") return null;
  const marcada = p.estado === "devuelto" || p.lineas.some((l) => l.devuelta);
  if (marcada) return "esperando";
  if (!p.devolucion) return null;
  return pedidoTieneSaldo(p) ? "corregida" : null;
}

// Devoluciones que le competen a un rol: solicitudes que Proveeduría devolvió a
// Ingeniería —separadas en las que siguen esperando y las que ya volvieron
// corregidas— y órdenes que Aprobación rechazó (orden "rechazado"). Una sola regla
// para la bandeja de Devoluciones Y para el punto rojo del menú: si se escriben
// aparte, tarde o temprano dicen cosas distintas.
export function devolucionesDeRol(
  role: Role, pedidos: Pedido[], ordenes: Orden[],
): { esperando: Pedido[]; corregidas: Pedido[]; ordenes: Orden[] } {
  const mias = role === "proveeduria" ? pedidos : [];
  return {
    esperando: mias.filter((p) => estadoDeDevolucion(p) === "esperando"),
    corregidas: mias.filter((p) => estadoDeDevolucion(p) === "corregida"),
    ordenes: role === "proveeduria" || role === "facturacion" ? ordenes.filter((o) => o.estado === "rechazado") : [],
  };
}

// Lo que cuenta el punto rojo del menú: lo ACCIONABLE. Las solicitudes ya corregidas
// (volvieron del ingeniero y hay que ordenarlas) y las órdenes rechazadas (hay que
// corregirlas y relanzarlas).
//
// Lo que está esperando al ingeniero se muestra en la bandeja pero NO cuenta: tenerlo
// en el punto rojo dejaba el menú con un número permanente que no se podía bajar, y
// escondía justo lo único que sí hay que atender.
//
// Se apaga solo: al ordenar lo corregido la solicitud se queda sin saldo y sale de la
// lista; al relanzar la orden cambia de estado. No hay nada que "marcar como leído".
export function devolucionesPendientes(role: Role, pedidos: Pedido[], ordenes: Orden[]): number {
  const d = devolucionesDeRol(role, pedidos, ordenes);
  return d.corregidas.length + d.ordenes.length;
}

// Cuándo y quién corrigió la solicitud, para decirlo en la bandeja. Si la bitácora no
// tiene la edición del ingeniero (o la otra app no la escribió), se sabe que está
// corregida por el estado de las líneas pero no la fecha: se devuelve "" y la UI
// muestra el dato que sí tiene.
export function correccionDeSolicitud(p: Pedido): { fecha: string; quien: string } {
  const c = p.devolucion?.corregida;
  return { fecha: c?.fecha ?? "", quien: (c?.usuario ?? "").trim() };
}

export function destinoLabel(p: Pedido): string {
  return p.tipoSolicitud === "repuesto"
    ? `${p.maquinaNombre ?? p.maquinaNo ?? "Máquina"}`
    : `${p.obraNombre ?? p.obraCodigo ?? "Obra"}`;
}

// Código del destino (obra o máquina) — para mostrar el CÓDIGO de obra (VN-K.21),
// no la descripción del proyecto.
export function destinoCodigo(p: Pedido): string {
  return (p.tipoSolicitud === "repuesto" ? p.maquinaNo : p.obraCodigo) ?? "—";
}

// Nombres de obra "vacíos" que no le dicen nada a Proveeduría (vienen así de BC).
export function esNombreObraVacio(s?: string): boolean {
  const t = (s ?? "").trim().toLowerCase();
  return !t || t === "por definir" || t === "sin definir" || t === "n/d";
}

// Texto ÚTIL para que Proveeduría identifique una solicitud. El modelo/nombre de
// obra suele venir "POR DEFINIR" y el código de máquina (MAQ-0012) no dice nada,
// así que se prioriza el COMENTARIO del solicitante y, en repuestos, el NOMBRE de
// la máquina. `principal` es el texto fuerte; `secundaria` el dato de apoyo.
export function solicitudResumen(p: Pedido): { principal: string; secundaria?: string } {
  const comentario = p.notas?.trim() || undefined;
  if (p.tipoSolicitud === "repuesto") {
    const maquina = p.maquinaNombre?.trim() || undefined;
    if (maquina) return { principal: maquina, secundaria: comentario };
    if (comentario) return { principal: comentario };
    return { principal: p.maquinaNo || "Repuesto" };
  }
  const obra = (!esNombreObraVacio(p.obraNombre) ? p.obraNombre?.trim() : undefined) || p.obraCodigo || undefined;
  if (comentario) return { principal: comentario, secundaria: obra };
  return { principal: obra || "Material" };
}

export const CRC = new Intl.NumberFormat("es-CR", {
  style: "currency",
  currency: "CRC",
  minimumFractionDigits: 2,
});

export const num = new Intl.NumberFormat("es-CR", { maximumFractionDigits: 2 });

// LAS MONEDAS QUE SE PUEDEN ELEGIR, CON EL CÓDIGO TAL COMO LO ESCRIBE BC.
//
// Y el de BC NO es el ISO: el euro allá se llama **EURO**, no "EUR" (leído de
// /currencies en Production, donde solo existen USD y EURO). Ese código es el que
// viaja al encabezado del pedido, así que ponerle el ISO sería mandarle a Business
// Central una moneda que no existe y comerse el error al sincronizar.
//
// "" = colones: es la moneda local de la compañía y BC deja el campo en blanco.
//
// Está acá y no repetido en cada pantalla porque el euro faltaba en las CUATRO
// (armar orden, editar, compra directa y el cargo de facturación) y la orden de
// FBG SRL (CP-005636, importación italiana) terminó cargada en colones con los
// montos en euros: ₡2.109,70 donde eran 2.109,70 €.
export const MONEDAS: { value: string; label: string }[] = [
  { value: "", label: "CRC (colones)" },
  { value: "USD", label: "USD (dólares)" },
  { value: "EURO", label: "EURO (euros)" },
];

// El código ISO para FORMATEAR. `Intl` no conoce "EURO" y tira RangeError, o sea
// que una orden en euros no se veía mal: reventaba la pantalla entera al pintar el
// primer importe.
const ISO_DE_MONEDA: Record<string, string> = { "": "CRC", CRC: "CRC", EURO: "EUR" };
export function monedaIso(code?: string): string {
  const c = (code ?? "").trim().toUpperCase();
  return ISO_DE_MONEDA[c] ?? c;
}

export function money(amount: number, currencyCode?: string): string {
  const cur = monedaIso(currencyCode) || "CRC";
  try {
    return new Intl.NumberFormat("es-CR", { style: "currency", currency: cur, minimumFractionDigits: 2 }).format(amount || 0);
  } catch {
    // Un código que Intl no reconozca (BC puede tener los suyos) no puede dejar la
    // pantalla en blanco: se muestra el número con el código al lado.
    return `${cur} ${num.format(amount || 0)}`;
  }
}

// El PRECIO UNITARIO con sus decimales (hasta 4, los que guarda la base). `money`
// redondea a 2: con un precio de 4 decimales (₡x,xxxx) la pantalla mostraba un precio
// que no es el que quedó en BC, y el importe —que sí es exacto— no calzaba con
// "precio × cantidad" hecho a mano. Para totales e importes se sigue usando `money`.
export function precioUnit(amount: number, currencyCode?: string): string {
  const cur = monedaIso(currencyCode) || "CRC";
  try {
    return new Intl.NumberFormat("es-CR", { style: "currency", currency: cur, minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(amount || 0);
  } catch {
    return `${cur} ${new Intl.NumberFormat("es-CR", { maximumFractionDigits: 4 }).format(amount || 0)}`;
  }
}

// El selector de Moneda de la app usa "" = CRC (colones) y el código de BC para el
// resto (USD, EURO). BC devuelve "CRC" para proveedores en colones, que NO matchea
// la opción "" y dejaba el Select en "Seleccioná…". Normaliza el código de BC al
// valor del selector.
export function monedaApp(code?: string): string {
  const c = (code ?? "").trim().toUpperCase();
  return c === "CRC" ? "" : c;
}

export function formatDate(iso: string): string {
  if (!iso) return "—";
  // Fechas "solo día" (YYYY-MM-DD) se formatean directo, SIN convertir zona horaria:
  // new Date("2026-07-21") se parsea como UTC medianoche y en CR (UTC−6) mostraba el
  // día anterior (20/07). Acá tomamos los dígitos tal cual → dd/mm/aaaa.
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  const d = new Date(iso);
  return isNaN(+d) ? "—" : d.toLocaleDateString("es-CR", { day: "2-digit", month: "2-digit", year: "numeric" });
}

// Fecha de HOY en local (no UTC): new Date().toISOString() daba la fecha UTC, que en
// la tarde de CR ya es el día siguiente. Construimos la fecha local para que el
// default coincida con el día real.
export function todayISO(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function nowISO(): string {
  return new Date().toISOString();
}

// El MISMO instante, escrito en hora de acá (sin la Z). Hace falta porque los
// timestamps que vienen de la base son instantes en UTC y `formatDate` —y el filtro
// por fecha de las tablas— leen los primeros 10 caracteres del texto TAL CUAL: una
// orden aprobada el viernes a las 7 p. m. viaja como "…-09-12T01:00:00.000Z" y se
// leería como del sábado. Convertido a local, el día que se ve y el día por el que
// se filtra son el mismo, que es justo lo que se está preguntando ("las del viernes").
export function isoLocal(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(+d)) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function formatDateTime(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString("es-CR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

export const PERSONA_POR_ROL: Record<string, string> = {
  proveeduria: "Angie",
  facturacion: "Pedro",
  contabilidad: "Kattya",
};

// Etiquetas para MOSTRAR (historial/timeline). Incluye roles que ya no entran a
// esta app pero sí aparecen en movimientos viejos (Ingeniería/Aprobación viven
// ahora en la app de producción).
export const ROL_LABEL: Record<string, string> = {
  proveeduria: "Proveeduría",
  facturacion: "Bodega",
  contabilidad: "Contabilidad",
  ingenieria: "Ingeniería",
  aprobacion: "Aprobación",
};

// ---- líneas de pedido ----

// ¿La línea de la solicitud es CONSUMO DIRECTO de una obra? Lo dice la TAREA, no la
// obra: Ingeniería marca cada pedido de material con destino ALM (entra al almacén)
// o CD (se consume contra la obra), y solo el CD obliga a elegir la actividad. Un
// pedido de material para stock igual dice para qué obra es, así que mirar la obra
// sola metía en la orden un Job No. sin tarea — y BC rechaza el pedido entero al
// lanzarlo ("Job Task No. must have a value"), que es como se trabaron las primeras
// órdenes creadas desde acá.
//
// Mismo criterio que usa la app de Producción para su etiqueta "CD · consumo directo".
export function esConsumoDirecto(l: Pick<PedidoLinea, "taskNo">): boolean {
  return !!(l.taskNo ?? "").trim();
}

// ¿ESTE PEDIDO ES PARA ALMACÉN O PARA CONSUMO DIRECTO?
//
// Ingeniería lo elige con el botón "Destino del material · ALM | CD" al armar el
// pedido, y son dos flujos distintos para Proveeduría:
//   · ALMACÉN: el material entra al inventario del almacén elegido y se consume
//     después. Bodega lo recibe y el stock sube.
//   · CONSUMO DIRECTO: se carga contra la obra y su tarea. BC lo mete al presupuesto
//     del proyecto y el inventario NO sube.
//
// No hay columna que lo diga: la app de Producción tampoco la tiene y lo DERIVA de
// la tarea, igual que acá (`lineas.some(l => !!l.taskNo)`, verificado en su repo).
// Un pedido para stock igual dice para qué obra es, así que la obra sola no alcanza
// — lo que manda es la tarea. Ver `esConsumoDirecto`.
//
// "Mixta" existe porque el dato es POR LÍNEA aunque el botón sea por pedido: si
// alguna vez llegan las dos cosas juntas, la pantalla lo dice en vez de escoger una
// y mentir a medias.
export type ClaseDestino = "almacen" | "directo" | "mixta";

export function claseDestinoSolicitud(p: Pick<Pedido, "lineas">): ClaseDestino {
  const lineas = p.lineas ?? [];
  if (!lineas.length) return "almacen";
  const cd = lineas.filter(esConsumoDirecto).length;
  return cd === 0 ? "almacen" : cd === lineas.length ? "directo" : "mixta";
}

export function destinoSolicitudBadge(c: ClaseDestino): { label: string; tone: string; ayuda: string } {
  if (c === "directo") {
    return {
      // Verde no por "está bien" sino como COLOR DE CATEGORÍA, igual que el verde de
      // "Material" en la columna de al lado. No se usa `blueish` —que sería el tono
      // del consumo de obra en el resto de la app— porque en este DS `blueish` está
      // definido idéntico a `gray`, y entonces "Almacén" y "Consumo directo" se veían
      // iguales, que es justo lo que había que resolver. Inventar un azul no es opción:
      // la paleta del DS no lo tiene.
      label: "Consumo directo",
      tone: "green",
      ayuda: "Es para una obra y su tarea: el material entra al almacén de la obra y, al recibirlo Bodega, se liquida solo a la tarea, como una boleta.",
    };
  }
  if (c === "mixta") {
    return {
      label: "Mixta",
      tone: "yellow",
      ayuda: "Tiene líneas de las dos clases: unas entran al almacén y otras se consumen contra la obra.",
    };
  }
  return {
    label: "Almacén",
    tone: "gray",
    ayuda: "Entra al inventario del almacén elegido y se consume después.",
  };
}

/** Los almacenes a los que entra el material de un pedido, sin repetir. */
export function almacenesDeSolicitud(p: Pick<Pedido, "lineas">): string[] {
  const out = new Set<string>();
  for (const l of p.lineas ?? []) {
    if (esConsumoDirecto(l)) continue;      // en consumo directo el almacén es el de la obra
    const a = (l.almacen ?? "").trim();
    if (a) out.add(a);
  }
  return [...out];
}

// La obra que la línea le pasa a la ORDEN (Job No. de BC): solo la del consumo
// directo. Sin tarea, la obra de la solicitud es informativa y el material entra al
// almacén. Proveeduría siempre puede asignar obra+tarea a mano en la orden.
export function obraParaOrden(l: Pick<PedidoLinea, "proyecto" | "taskNo">): string {
  return esConsumoDirecto(l) ? (l.proyecto ?? "").trim() : "";
}

// EL ALMACÉN DE UNA LÍNEA QUE VA A UNA OBRA ES EL DE SU OBRA, no el que esté elegido
// arriba. En BC la obra y el almacén son las dos fuentes del centro de costo de la
// línea y las dos lo amarran con "Igual código": si apuntan a CC distintos, BC crea
// el pedido, lo deja lanzar y recién se niega AL REGISTRAR — o sea que el "no" le
// cae a Bodega. ALM-GRAL amarra INV, así que ALM-GRAL + cualquier obra no se puede
// registrar nunca (CP-005492, CP-006440). Y no se ve venir: en una línea de consumo
// directo la pantalla muestra la obra y la tarea, no el almacén.
//
// Medido contra BC Production el 29 oct 2026: las 258 obras tienen un almacén con su
// mismo código, y de 215 líneas abiertas con obra, 196 ya iban al almacén de la obra
// (las que iban a ALM-GRAL estaban todas trabadas). Es la convención de la casa, no
// un parche: el consumo directo no sube stock en ningún almacén, el almacén solo
// decide el CC.
//
// Vale para el artículo con obra (consumo directo, Job No.) y para el recurso o el
// activo fijo con obra (la obra viaja como CC). El cargo no: no lleva obra.
//
// Sin obra, el artículo es STOCK, y el stock de fábrica ya no entra a las bodegas F-:
// va a ALM-FAB (`almacenVigente`). Así una orden vieja, un pedido de antes del cambio
// o un borrador que traía F-MADERAS se cura solo al guardarla o enviarla.
export function almacenDeLinea(l: { tipo?: LineType; proyecto?: string }, elegido: string): string {
  const obra = (l.proyecto ?? "").trim();
  if (obra && l.tipo !== "cargo") return obra;
  const alm = (elegido ?? "").trim();
  return esLineaDeProducto(l.tipo) ? almacenVigente(alm) : alm;
}

// ─── Bodegas de fábrica F- → ALM-FAB (David, 24-nov-2026) ──────────────────────
// Ese día todo el inventario de las bodegas de fábrica (F-AGREGADO, F-MADERAS,
// F-MAD-NUE, F-METALES, F-MUEBLES, F-PREFA) pasó a ALM-FAB en BC (TRASL-FAB-*).
// ALM-FAB es el almacén físico de la fábrica y funciona igual que ALM-GRAL (CC INV,
// «Mismo código»; `BC_CC_POR_ALMACEN` ya lo trae). Una compra para STOCK que se
// recibe en una F- vuelve a dejar inventario ahí (CP-006911, CP-006914 y CP-006892,
// recibidas el 25-nov en F-METALES, F-MADERAS y F-AGREGADO).
//
// Solo el STOCK de producto: la compra a proyecto (línea con obra y tarea) sigue
// entrando al almacén de su obra aunque la obra sea F-MAD-NUE o F-METALES —las F-
// también son obras y esa línea se liquida sola—, y el cargo, el recurso y el activo
// fijo no son inventario.
export const ALMACEN_FABRICA = "ALM-FAB";

/** ¿Es una bodega de fábrica F-? (las reemplaza ALM-FAB para el stock) */
export function esBodegaDeFabrica(codigo: string | null | undefined): boolean {
  return (codigo ?? "").trim().toUpperCase().startsWith("F-");
}

/** El almacén al que entra hoy el stock: ALM-FAB en lugar de una F-; cualquier otro, igual. */
export function almacenVigente(codigo: string | null | undefined): string {
  const c = (codigo ?? "").trim();
  return esBodegaDeFabrica(c) ? ALMACEN_FABRICA : c;
}

/** Línea de PRODUCTO (artículo). Sin tipo = línea de material de un pedido, que es artículo. */
function esLineaDeProducto(tipo: LineType | undefined): boolean {
  return !tipo || tipo === "articulo";
}

// LA CASA: la obra PARA la que se pidió la línea, entre o no al almacén.
//
// Es la hermana de `obraParaOrden` del otro lado: esa devuelve lo que VIAJA A BC (y
// tapa la obra cuando no hay tarea, porque BC rechaza un Job No. sin Job Task No.);
// esta devuelve lo que hay que MOSTRAR. Usar la de BC para pintar la pantalla es lo
// que hacía desaparecer la casa: el ingeniero elegía la obra en cada tarjeta del
// pedido, la columna Destino decía solo "ALM-GRAL" y Proveeduría armaba la orden sin
// saber a qué casa era.
//
// El fallback al encabezado es para las líneas viejas (la app de Producción no
// siempre escribió la obra por línea). Se excluye `stock` y `repuesto` porque en esos
// el encabezado NO guarda una obra —en stock guarda el ALMACÉN, misma columna, otro
// significado— y "(varias)" porque es el rótulo que pone Producción cuando el pedido
// toca varias obras, no un código de obra.
export function obraDeLinea(
  p: Pick<Pedido, "tipoSolicitud" | "obraCodigo">,
  l: Pick<PedidoLinea, "proyecto">,
): string {
  const propia = (l.proyecto ?? "").trim();
  if (propia) return propia;
  if (p.tipoSolicitud === "stock" || p.tipoSolicitud === "repuesto") return "";
  const cab = (p.obraCodigo ?? "").trim();
  return cab === "(varias)" ? "" : cab;
}

// A dónde fue lo que entró con una factura: CONSUMO DIRECTO de una obra —la línea
// de la orden lleva Job No., BC la carga contra el presupuesto y el stock NO sube—
// o entrada al ALMACÉN. Una misma factura puede traer las dos cosas, así que se
// devuelven las dos listas y no una etiqueta sola.
//
// Se mira la línea de la ORDEN (que es lo que viajó a BC), no la solicitud: es la
// única fuente de verdad de lo que BC hizo con el material.
export function destinoDeRecepcion(
  r: Pick<Recepcion, "lineas">,
  orden: Pick<Orden, "lineas">,
): { obras: string[]; almacenes: string[] } {
  const obras = new Set<string>();
  const almacenes = new Set<string>();
  for (const rl of r.lineas ?? []) {
    const ol = orden.lineas.find((x) => x.id === rl.ordenLineaId);
    if (!ol || ol.tipo === "cargo") continue;        // el flete no es material
    if ((rl.cantidadRecibida ?? 0) <= 0) continue;
    const obra = (ol.proyecto ?? "").trim();
    if (obra) obras.add(obra);
    else almacenes.add((ol.almacen ?? "").trim() || "—");
  }
  return { obras: [...obras], almacenes: [...almacenes] };
}

export function pedidoLineaPendiente(l: PedidoLinea): number {
  // Una línea devuelta al ingeniero está BLOQUEADA: aunque le quede cantidad sin
  // ordenar, ya no se compra. Cortarlo acá la saca de una sola vez de todos lados
  // (materiales por línea, "+ De solicitudes", crear OC, saldo del pedido).
  //
  // Lo mismo la CANCELADA por el cierre de la solicitud, y por el mismo motivo: es
  // el único cuello por el que pasa "lo que falta comprar", así que apagarlo acá
  // vale por los 24 lugares que lo consultan. La diferencia entre las dos es de
  // quién es la pelota: la devuelta espera que el ingeniero la corrija; la cerrada
  // no espera nada, ya no se compra (ver lib/cierre-solicitud.ts).
  if (l.devuelta || l.cerrada) return 0;
  return Math.max(0, l.cantidad - l.cantidadOrdenada);
}

// REPARTO de una línea de solicitud entre varias líneas de la orden.
//
// Pasa con los materiales que en BC existen por variante: la solicitud pide "10 PAR"
// de un zapato y hay que comprar 2 de la talla 39 y 3 de la 42. Una fila por variante
// es la única forma de decirlo, y entonces hay que sumar TODAS las filas que salen de
// la misma línea de solicitud para no comprar más de lo que se pidió.
//
// `pendiente: null` significa que NO se puede comparar: alguna fila cambió la unidad
// de compra (la solicitud pidió 255.000 GR y se compra 1 ESTAÑON), y sumar gramos
// contra estañones daría un falso "se pasó del pendiente".
//
// OJO: pasarse del pendiente se AVISA, no se prohíbe. El proveedor de granel entrega
// lo que le cabe a la góndola (se pidieron 25.000 KG de cemento y Holcim descargó
// 27.100) y la orden tiene que reflejar lo que va a llegar, o Bodega no lo puede
// recibir ni Contabilidad calzar la factura. Frenarlo dejó a Proveeduría sin poder
// corregir una orden real el 1 sep 2026.
export function repartoDeLineaSolicitud(
  filas: { cantidad: string | number; unidad: string }[],
  linea: PedidoLinea | null | undefined,
): { total: number; pendiente: number | null; unidad: string } {
  const total = (filas ?? []).reduce((s, f) => s + (Number(f.cantidad) || 0), 0);
  if (!linea) return { total, pendiente: null, unidad: "" };
  const norm = (u?: string) => (u ?? "").trim().toUpperCase();
  const comparable = (filas ?? []).every((f) => norm(f.unidad) === norm(linea.unidad));
  return { total, pendiente: comparable ? pedidoLineaPendiente(linea) : null, unidad: linea.unidad };
}

// De qué ORDEN salió una línea devuelta, leído del detalle del movimiento que escribe
// `devolverLineasDeOrden` ("… · Devuelta desde la orden CP-005337 · Motivo: …").
//
// Se lee del texto porque ES lo que hay: la fila que llevaba el vínculo
// (OrdenCompraDet) se borra en la misma transacción en que la línea vuelve al
// ingeniero. La ventaja de leerlo y no de agregar una columna es que funciona para las
// devoluciones que YA pasaron; el precio es que si algún día cambia ese texto, hay que
// cambiar este regex con él (por eso está acá, con su test, y no suelto en una query).
export function ordenDeDetalleDevolucion(detalle: string): string | undefined {
  const m = /desde la orden\s+([A-Za-z0-9._/-]+)/i.exec(detalle ?? "");
  return m ? m[1].trim() || undefined : undefined;
}

// Una orden que se quedó SIN MATERIAL porque todo volvió al ingeniero, pero que sigue
// viva porque ya existe en Business Central: está esperando la corrección.
//
// Es derivado y no una columna a propósito: la ÚNICA forma de que una orden quede sin
// líneas de artículo es esa devolución (guardar una orden sin líneas está prohibido en
// el server y en la pantalla). Mientras está así no se puede enviar a aprobación —no
// hay nada que aprobar— y en BC su pedido conserva las líneas viejas hasta que se
// vuelva a enviar.
export function ordenEsperaCorreccion(o: Pick<Orden, "bcNumber" | "lineas">): boolean {
  // Ojo con el criterio: es "sin nada que comprar", no "sin artículos". Una orden
  // directa de puro servicio (recurso) o de un activo fijo tiene líneas de verdad
  // y no está esperando a ningún ingeniero; con `tipo === "articulo"` salía marcada
  // "Esperando corrección" y no se podía enviar a aprobación.
  return !!(o.bcNumber ?? "").trim() && !o.lineas.some(esLineaRecibible);
}

// El paso siguiente a esperar: el ingeniero ya la CORRIGIÓ él mismo desde Producción
// (un subcontrato devuelto vuelve directo a esta orden) y es lo último que le pasó.
// Sin esto pasaba de "Esperando corrección" a una "Abierta" cualquiera y nada le decía
// a Proveeduría que ya le tocaba. Si Luis ya la había aprobado se lanza sin volver a
// aprobación (`correccionYaAprobada`, regla 3 de lib/aprobacion-automatica.ts).
export function ordenCorregidaPorIngeniero(o: Pick<Orden, "estado" | "bcNumber" | "lineas" | "correccionIngeniero">): boolean {
  return o.estado === "abierto" && !ordenEsperaCorreccion(o) && !!o.correccionIngeniero?.ultima;
}

// La orden a la que hay que devolverle el material que el ingeniero acaba de corregir.
// `null` si la solicitud no salió de ninguna orden, o si esa orden ya no está en la
// app (devoluciones viejas, cuando la devolución total la descartaba): ahí la pantalla
// muestra el número como texto y no un enlace roto.
export function ordenDeDevolucion(ordenes: Orden[], p: Pick<Pedido, "devolucion">): Orden | null {
  const n = (p.devolucion?.orden ?? "").trim().toUpperCase();
  if (!n) return null;
  const igual = (v?: string) => (v ?? "").trim().toUpperCase() === n;
  return ordenes.find((o) => igual(o.bcNumber) || igual(o.numero)) ?? null;
}

// El material que salió de ESTA orden, volvió al ingeniero y ya está corregido: las
// líneas que la orden tiene que recuperar.
//
// Es lo que hace que "seguir con la misma orden" no sea trabajo a mano. La app sabe
// exactamente cuáles son: la devolución dejó escrito de qué orden salió cada línea
// (`devolucion.orden`), así que no hay que buscarlas entre las de todas las
// solicitudes ni adivinar.
//
// Una línea cuenta si le queda cantidad sin ordenar. La marca de "devuelta" no la
// descalifica cuando el pedido ya trae la corrección del ingeniero: esa marca la pone
// esta app al devolver y la levanta la app de Producción al corregir, y si allá no la
// levantan, el material corregido quedaría escondido para siempre. La corrección
// —una edición del ingeniero POSTERIOR a la devolución— es la señal que manda.
export function lineasCorregidasDeOrden(
  pedidos: Pedido[], orden: Pick<Orden, "numero" | "bcNumber">,
): { p: Pedido; l: PedidoLinea; pend: number }[] {
  const nums = [orden.bcNumber, orden.numero].map((n) => (n ?? "").trim().toUpperCase()).filter(Boolean);
  if (!nums.length) return [];
  const out: { p: Pedido; l: PedidoLinea; pend: number }[] = [];
  for (const p of pedidos) {
    const salioDeAca = nums.includes((p.devolucion?.orden ?? "").trim().toUpperCase());
    if (!salioDeAca) continue;
    const corregida = !!p.devolucion?.corregida;
    for (const l of p.lineas) {
      const pend = Math.max(0, l.cantidad - (l.cantidadOrdenada ?? 0));
      if (pend <= 0) continue;
      if (l.devuelta && !corregida) continue;   // el ingeniero todavía no la liberó
      out.push({ p, l, pend });
    }
  }
  return out;
}

// LAS ÓRDENES QUE ESTÁN ESPERANDO ESTE MATERIAL, vistas desde "Armar orden".
//
// La pantalla de la solicitud y la bandeja de Devoluciones ya mandan el material
// corregido de vuelta a su orden, pero nada impedía meterlo en una orden NUEVA. Y eso
// es lo que pasó, seis veces entre oct y nov 2026: la orden vieja quedó vacía en la
// app y su pedido siguió VIVO en Business Central con las líneas de antes. El mismo
// material, pedido dos veces allá.
//
// Solo cuenta la orden que se quedó sin material (`ordenEsperaCorreccion`) y que
// todavía se puede editar: esa es la que tiene en BC un pedido que nadie va a usar.
// Una orden a la que le devolvieron PARTE del material siguió su camino con el resto,
// y en BC ya no tiene esas líneas: armar otra para lo corregido no duplica nada.
//
// Es por SOLICITUD y no por línea, con el mismo criterio que `lineasCorregidasDeOrden`
// (que es lo que la edición de esa orden va a traer puesto): la devolución deja
// escrito de qué orden salió la solicitud, no cada línea.
export function ordenesQueEsperanMaterial(
  ordenes: Orden[], pedidos: Pedido[], pedidoLineaIds: (string | undefined)[],
): { orden: Orden; materiales: string[] }[] {
  const ids = new Set(pedidoLineaIds.filter(Boolean) as string[]);
  if (!ids.size) return [];
  const out: { orden: Orden; materiales: string[] }[] = [];
  for (const o of ordenes) {
    if (o.estado !== "abierto" && o.estado !== "rechazado") continue;
    if (!ordenEsperaCorreccion(o)) continue;
    const materiales = lineasCorregidasDeOrden(pedidos, o)
      .filter(({ l }) => ids.has(l.id))
      .map(({ l }) => l.descripcion);
    if (materiales.length) out.push({ orden: o, materiales });
  }
  return out;
}

// ¿Se puede devolver esta línea al ingeniero? Solo lo que Proveeduría todavía no
// comprometió: con orden de compra hecha, el material ya está pedido al proveedor
// y devolver la línea dejaría a Ingeniería creyendo que no se compró.
export function puedeDevolverLinea(l: PedidoLinea): boolean {
  return !l.devuelta && (l.cantidadOrdenada ?? 0) <= 0;
}

// Órdenes que se llevaron ESTA línea de solicitud, con su estado. Sirve para
// explicar por qué la línea no se puede devolver: "no se puede" a secas manda a
// alguien a revisar orden por orden cuál se la llevó.
// `proveedor`: a quién se le compró. Una solicitud se reparte entre varios
// proveedores (un grupo de líneas por orden), y sin el nombre la línea decía
// solo el N.º de la orden y había que abrirla para saber a quién se le pidió.
export type OrdenDeLinea = { id: string; etiqueta: string; estado: Orden["estado"]; cantidad: number; enBc: boolean; proveedor?: string };
export function ordenesDeLineaPedido(ordenes: Orden[], pedidoLineaId: string): OrdenDeLinea[] {
  const out: OrdenDeLinea[] = [];
  for (const o of ordenes) {
    const cantidad = o.lineas
      .filter((l) => l.tipo === "articulo" && l.pedidoLineaId === pedidoLineaId)
      .reduce((s, l) => s + (Number(l.cantidad) || 0), 0);
    if (cantidad > 0) out.push({ id: o.id, etiqueta: numeroOrden(o), estado: o.estado, cantidad, enBc: !!o.bcNumber, proveedor: o.proveedorNombre?.trim() || undefined });
  }
  return out;
}

// CÓMO SE REPARTIÓ UNA SOLICITUD entre órdenes (y por lo tanto entre proveedores):
// una fila por orden con cuántos de SUS materiales se llevó. Es lo que Proveeduría
// necesita ver cuando parte una solicitud de 9 materiales en tres órdenes: qué ya
// salió, a quién, y qué falta. `sinOrdenar` = líneas con saldo todavía por ordenar.
export type OrdenDelReparto = OrdenDeLinea & { materiales: number };
export function repartoDeSolicitud(ordenes: Orden[], pedido: Pick<Pedido, "lineas">): { ordenes: OrdenDelReparto[]; sinOrdenar: number } {
  const porOrden = new Map<string, OrdenDelReparto>();
  for (const l of pedido.lineas) {
    for (const o of ordenesDeLineaPedido(ordenes, l.id)) {
      const ya = porOrden.get(o.id);
      if (ya) ya.materiales += 1;
      else porOrden.set(o.id, { ...o, materiales: 1 });
    }
  }
  const lista = [...porOrden.values()].sort((a, b) => a.etiqueta.localeCompare(b.etiqueta, "es", { numeric: true }));
  return { ordenes: lista, sinOrdenar: pedido.lineas.filter((l) => pedidoLineaPendiente(l) > 0).length };
}

// ¿Es un BORRADOR que se puede descartar? Abierta o rechazada y sin N.º de BC: no
// existe en Business Central, así que descartarla no deja nada colgando allá.
// OJO con el segundo campo: acá entran tanto órdenes completas (`bcNumber`) como la
// proyección por línea de `ordenesDeLineaPedido` (que trae `enBc`). Mirando solo
// `bcNumber`, la proyección lo daba SIEMPRE por descartable y la pantalla aconsejaba
// "descartá ese borrador" sobre una orden que ya vive en BC — donde descartar falla.
export function ordenEsBorradorDescartable(o: { estado: Orden["estado"]; bcNumber?: string; enBc?: boolean }): boolean {
  return (o.estado === "abierto" || o.estado === "rechazado") && !(o.bcNumber || o.enBc);
}

// ---- Devolver al ingeniero DESDE UNA ORDEN -----------------------------------
//
// La variante, la medida o el grado del material los define QUIEN PIDE, no
// Proveeduría. Cuando una orden se rechaza por eso ("Falta variante"), el material
// tiene que volver al ingeniero — pero la línea ya estaba comprometida en la orden, y
// con orden hecha no se devolvía. Estas reglas son la salida: la línea sale de la
// orden y recién ahí se marca devuelta (ver devolverLineasDeOrden en repo.ts).

// Una orden admite devolver material mientras se pueda editar: Abierta o Rechazada.
// Lanzada ya está en manos del proveedor, y completada ya llegó.
export function ordenAdmiteDevolucion(o: Pick<Orden, "estado">): boolean {
  return o.estado === "abierto" || o.estado === "rechazado";
}

// Y la línea, si es material de una solicitud que todavía nadie recibió ni facturó.
// Un cargo (flete) no se le devuelve a nadie, y una línea agregada a mano no tiene
// solicitud de origen: esa se quita editando la orden.
export function puedeDevolverLineaOrden(l: OrdenLinea): boolean {
  return !motivoNoDevolverLineaOrden(l);
}

export function motivoNoDevolverLineaOrden(l: OrdenLinea): string {
  // Solo el material de inventario viene de una solicitud de Ingeniería: un cargo,
  // un recurso o un activo fijo no tienen a quién devolverse.
  if (!esLineaMaterial(l)) return `es un ${etiquetaTipoLinea(l.tipo).toLowerCase()}, no material de una solicitud`;
  if (!l.pedidoLineaId) return "se agregó a mano: no viene de una solicitud (quitala editando la orden)";
  if ((l.cantidadRecibida ?? 0) > 0) return "ya tiene material recibido";
  if ((l.cantidadFacturada ?? 0) > 0) return "ya está facturada";
  return "";
}

// ¿La orden se queda SIN material si se devuelven estas líneas? Ahí no tiene sentido
// dejarla viva (una orden sin artículos no se puede guardar ni enviar): se descarta.
export function ordenQuedaSinMaterial(o: Orden, lineaIds: string[]): boolean {
  const ids = new Set(lineaIds);
  // Mismo criterio que ordenEsperaCorreccion: si quedan líneas de recurso o de
  // activo fijo, la orden sigue teniendo qué comprar y no se descarta.
  return !o.lineas.some((l) => esLineaRecibible(l) && !ids.has(l.id));
}

// Cómo se NOMBRAN varias órdenes en una frase. Las que todavía no están en BC no
// tienen número y todas se llaman igual, así que dos borradores se CUENTAN ("2
// órdenes en armado") en vez de listarse dos veces con el mismo nombre.
function nombresDeOrdenes(os: { etiqueta: string }[]): string {
  const conNumero = [...new Set(os.map((o) => o.etiqueta).filter((e) => e !== ORDEN_SIN_BC))];
  const sinNumero = os.length - os.filter((o) => o.etiqueta !== ORDEN_SIN_BC).length;
  const partes = [...conNumero];
  if (sinNumero === 1) partes.push("una orden en armado");
  else if (sinNumero > 1) partes.push(`${sinNumero} órdenes en armado`);
  return partes.join(", ");
}

// Motivo por el que una línea NO se puede devolver (para decirlo en la pantalla en
// vez de dejar la casilla apagada sin explicación). Con las órdenes a mano, nombra
// la que se la llevó y dice cómo soltarla: descartando el borrador, o devolviéndola
// desde la propia orden si ya vive en Business Central.
export function motivoNoDevolver(l: PedidoLinea, ordenes?: Orden[]): string {
  if (l.devuelta) return "ya está devuelta";
  if ((l.cantidadOrdenada ?? 0) <= 0) return "";
  const suyas = ordenes ? ordenesDeLineaPedido(ordenes, l.id) : [];
  if (!suyas.length) return "ya tiene orden de compra";
  // Una orden CERRADA sigue apuntando a la línea aunque ya le haya devuelto el saldo
  // (al cerrar no se borran sus líneas). Si hay órdenes vivas, el saldo lo retienen
  // esas: mirar solo esas es lo que hace que el consejo del borrador salga cuando
  // corresponde en vez de quedar tapado por una orden vieja.
  const vivas = suyas.filter((o) => o.estado !== "completado");
  const base = vivas.length ? vivas : suyas;
  const nombres = nombresDeOrdenes(base);
  const borradores = base.filter((o) => ordenEsBorradorDescartable(o));
  if (borradores.length === base.length) {
    // Todavía no se le pidió nada a nadie: el material se suelta descartando ese
    // borrador (o quitando la línea de él) y ahí sí se puede devolver.
    return `está en ${nombres} (todavía sin enviar a Business Central) — descartá ese borrador y esta línea se libera`;
  }
  // Orden Abierta o Rechazada que ya existe en BC: no se descarta, pero el material
  // SÍ se puede devolver desde esa orden (la línea sale de ahí y vuelve al ingeniero).
  if (base.every((o) => ordenAdmiteDevolucion(o))) {
    return `está en ${nombres} — devolvela desde la orden`;
  }
  return `ya tiene orden de compra (${nombres})`;
}

// Qué se cotiza: lo que falta por ordenar. Si ya se ordenó todo (o la solicitud es
// vieja y se quiere volver a cotizar), se manda la solicitud completa — pero NUNCA
// lo devuelto al ingeniero: ese material no se va a comprar, y el fallback lo
// mandaba a cotizar con su cantidad completa (se escribió cuando "sin pendiente"
// solo podía significar "ya se ordenó todo").
export function lineasACotizar(pedido: Pedido): { linea: PedidoLinea; cantidad: number }[] {
  // La solicitud ARCHIVADA no se cotiza: no le queda nada por comprar. Va antes del
  // fallback a propósito, porque una cerrada por definición se queda sin pendiente y
  // caería justo ahí — mandándole al proveedor a cotizar TODAS las líneas por su
  // cantidad completa, incluidas las que se acaban de dar de baja. Es el mismo
  // incidente que ya pasó con lo devuelto y que este fallback tuvo que aprender.
  if (pedido.estado === "cerrado") return [];
  const pendientes = pedido.lineas
    .map((l) => ({ linea: l, cantidad: pedidoLineaPendiente(l) }))
    .filter((x) => x.cantidad > 0);
  if (pendientes.length) return pendientes;
  return pedido.lineas.filter((l) => !l.devuelta).map((l) => ({ linea: l, cantidad: l.cantidad }));
}

// El comentario que SÍ se le imprime al proveedor. `notaCreador` hace doble oficio:
// es el comentario del ingeniero y también donde queda escrito el motivo de una
// devolución (para que lo vean las dos apps). Ese motivo es INTERNO — "el ingeniero
// pidió de más, no hay presupuesto" no puede salir en el papel que recibe el
// proveedor —, así que acá se recorta el prefijo de la devolución y queda solo el
// comentario original.
//
// Desde que también se puede CERRAR una solicitud, la nota puede traer dos
// encabezados internos apilados ("⛔ Cerrada: … · ↩ Devuelto: … · <comentario>"), así
// que la poda se delega en `comentarioSinMarcasInternas`, que los saca todos. Con el
// recorte viejo —un solo prefijo, y solo si empezaba con "↩"— una solicitud cerrada
// después de una devolución le imprimía al proveedor los dos motivos internos.
export function observacionesParaProveedor(notas?: string): string {
  return comentarioSinMarcasInternas(notas);
}

// El motivo de la devolución para la bandeja de Devoluciones: soporta el pedido
// entero ("↩ Devuelto: <motivo>") y la devolución por línea
// ("↩ Devuelta(s): <líneas> — <motivo>"), donde el motivo va después del em-dash.
//
// Busca el tramo de la devolución en toda la nota y no solo en el primero: si la
// solicitud se cerró después, adelante quedó el "⛔ Cerrada: …" y mirando el primero
// la bandeja de Devoluciones mostraba el motivo del CIERRE como si fuera el de la
// devolución.
export function motivoDevolucion(notas?: string): string {
  const segs = segmentosDeNota(notas);
  for (const seg of segs) {
    const porLineas = seg.match(/^↩\s*Devuelta\(s\):.*—\s*(.*)$/i);
    if (porLineas) return porLineas[1].trim() || "—";
    const entero = seg.match(/^↩\s*Devuelto:\s*(.*)$/i);
    if (entero) return entero[1].trim() || "—";
  }
  return segs[0] || "—";
}

// Por qué se archivó esta solicitud. Sale de la nota y no de la bitácora porque la
// nota es el único canal que la app de Producción ya muestra hoy: el ingeniero lee
// el porqué en su lista, sin abrir el detalle. "" = se cerró sin nota (solicitudes
// viejas, o cerradas por fuera de la app).
export function motivoDeCierreSolicitud(p: Pedido): string {
  return p.estado === "cerrado" ? motivoDeCierre(p.notas) : "";
}

// El comentario del ingeniero, sin los encabezados internos que le apilan encima la
// devolución y el cierre. Es lo que va en la tarjeta "Comentario": el motivo del
// cierre tiene su propia tarjeta y repetirlo en las dos es ruido.
export function comentarioDeSolicitud(p: Pedido): string {
  return comentarioSinMarcasInternas(p.notas);
}

export function pedidoTieneSaldo(p: Pedido): boolean {
  return p.lineas.some((l) => pedidoLineaPendiente(l) > 0);
}

// % de la solicitud que Proveeduría ya convirtió en órdenes de compra
// (cantidadOrdenada / cantidad). Es el avance de COMPRA, distinto del de entrega.
export function pedidoOrdenadoPct(p: Pedido): number {
  const total = p.lineas.reduce((s, l) => s + l.cantidad, 0);
  if (total === 0) return 0;
  const ord = p.lineas.reduce((s, l) => s + Math.min(l.cantidadOrdenada, l.cantidad), 0);
  return Math.round(Math.min(100, (ord / total) * 100));
}

// Cuánto de una línea de pedido ya LLEGÓ (recibido en bodega), rastreando las
// órdenes en las que entró esa línea (enlace N:M por OrdenLinea.pedidoLineaId).
export function recibidoDeLineaPedido(ordenes: Orden[], pedidoLineaId: string): number {
  let total = 0;
  for (const o of ordenes) {
    for (const l of o.lineas) {
      if (l.pedidoLineaId === pedidoLineaId) total += l.cantidadRecibida;
    }
  }
  return total;
}

// Índice pedidoLineaId → cantidad recibida, armado en UN pase sobre las órdenes.
// Para listas (una fila por solicitud, con varias líneas cada una) usar esto en un
// useMemo: llamar recibidoDeLineaPedido por línea recorre TODAS las órdenes cada vez.
export function recibidoPorLineaPedido(ordenes: Orden[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const o of ordenes) {
    for (const l of o.lineas) {
      if (!l.pedidoLineaId) continue;
      m.set(l.pedidoLineaId, (m.get(l.pedidoLineaId) ?? 0) + l.cantidadRecibida);
    }
  }
  return m;
}

// ---- líneas de orden ----
export function ordenLineaPendiente(l: OrdenLinea): number {
  return Math.max(0, l.cantidad - l.cantidadRecibida);
}

// Resumen de lo que una orden dejó SIN recibir. Es lo que se devuelve a las
// solicitudes al cerrarla y lo que se pasaría a una orden nueva. Solo artículos:
// un cargo (flete) no tiene saldo por recibir.
export function ordenPendienteResumen(o: Orden): { lineas: number; unidades: number } {
  const pend = soloArticulos(o).map(ordenLineaPendiente).filter((q) => q > 0);
  return { lineas: pend.length, unidades: pend.reduce((s, q) => s + q, 0) };
}

// Devuelve a las solicitudes lo que una orden dejó SIN recibir, al cerrarla.
// Sin esto, esas unidades quedan "ya ordenadas" para siempre y nadie las puede
// volver a comprar sin abrir una solicitud nueva.
// OJO: se SUMA el pendiente de todas las líneas de la orden que apuntan a la misma
// línea de pedido antes de restar. Si se restara línea por línea (o con un JOIN que
// toca la fila una sola vez, como en SQL), una orden con el mismo material repetido
// devolvería de menos y el saldo quedaría mal para siempre.
export function devolverPendienteAPedidos(pedidos: Pedido[], orden: Orden): Pedido[] {
  const porLinea = new Map<string, number>();
  for (const l of soloArticulos(orden)) {
    if (!l.pedidoLineaId) continue;
    const pend = ordenLineaPendiente(l);
    if (pend > 0) porLinea.set(l.pedidoLineaId, (porLinea.get(l.pedidoLineaId) ?? 0) + pend);
  }
  if (!porLinea.size) return pedidos;
  return pedidos.map((p) => {
    let tocado = false;
    const ls = p.lineas.map((pl) => {
      const dev = porLinea.get(pl.id) ?? 0;
      if (dev <= 0) return pl;
      tocado = true;
      return { ...pl, cantidadOrdenada: Math.max(0, pl.cantidadOrdenada - dev) };
    });
    if (!tocado) return p;
    // La solicitud ARCHIVADA no revive porque una orden suya se haya cerrado o
    // descartado: el saldo vuelve al número, pero el cierre lo mantiene dado de baja
    // (`cerrada` deja su pendiente en 0). Sin este corte, cerrar una solicitud y
    // después cerrar una de sus órdenes la des-cerraba sola y volvía a "aprobado".
    if (p.estado === "cerrado") return { ...p, lineas: ls };
    // Si volvió a quedar saldo, la solicitud deja de estar "en orden": tiene que
    // reaparecer en "Por línea" para que Proveeduría la pueda comprar de nuevo.
    const sinSaldo = ls.every((pl) => pl.cantidadOrdenada >= pl.cantidad - 1e-9);
    return { ...p, lineas: ls, estado: (sinSaldo ? "en_orden" : "aprobado") as Pedido["estado"] };
  });
}

// Nombre del proveedor para mostrar, sin quedarse nunca en un "—" mudo.
// En producción `proveedorId` de la orden es el CÓDIGO ("PROV-000002") mientras el
// catálogo de BC usa el GUID como `id`, así que buscar solo por id no encuentra
// nada. Se prueba por id, por código, y si no hay catálogo se muestra el código —
// que al menos identifica al proveedor.
// Hace falta porque hay órdenes con `proveedorNombre` en NULL: las editadas antes
// del fix 8b8a5d3. Para arreglar los datos, ver sql/repair_proveedor_nombre.sql.
export function proveedorLabel(
  o: Pick<Orden, "proveedorNombre" | "proveedorNo" | "proveedorId">,
  catalogo: { id: string; code: string; nombre: string }[] = [],
): string {
  const nombre = (o.proveedorNombre ?? "").trim();
  if (nombre) return nombre;
  const codigo = (o.proveedorNo ?? o.proveedorId ?? "").trim();
  const hit = catalogo.find((p) => p.id === o.proveedorId)
    ?? (codigo ? catalogo.find((p) => p.code === codigo) : undefined);
  return (hit?.nombre ?? "").trim() || codigo || "—";
}

export function ordenLineaCompleta(l: OrdenLinea): boolean {
  return l.cantidadRecibida >= l.cantidad - 1e-9;
}

// Último precio usado para un artículo con un proveedor (para detectar aumentos)
export function ultimoPrecioProveedor(ordenes: Orden[], articuloId: string, proveedorId: string): number | null {
  const cand = ordenes
    .filter((o) => o.proveedorId === proveedorId)
    .flatMap((o) => o.lineas.filter((l) => l.articuloId === articuloId).map((l) => ({ fecha: o.fecha, precio: l.precioUnitario })))
    .sort((a, b) => (a.fecha < b.fecha ? 1 : -1));
  return cand.length ? cand[0].precio : null;
}

export function ordenLineaImporte(l: OrdenLinea): number {
  return l.cantidad * l.precioUnitario * (1 - (l.descuentoPct ?? 0) / 100);
}

export function ordenSubtotal(o: Orden): number {
  return o.lineas.reduce((s, l) => s + ordenLineaImporte(l), 0);
}

// IVA estimado de la orden: cada línea con SU tasa (una misma orden mezcla 13% con
// exento, y una importación va toda en 0). Mismo criterio que el papel que se le
// manda al proveedor (`documentoDeOrden`), incluidos los cargos: BC también le
// cobra IVA al flete.
export function ordenIva(o: Orden): number {
  return o.lineas.reduce((s, l) => s + ordenLineaImporte(l) * ((l.ivaPct ?? 0) / 100), 0);
}

// Lo que el proveedor va a facturar. Es el número que Bodega compara contra el papel
// que trae el chofer, así que manda sobre el subtotal.
export function ordenTotalConIva(o: Orden): number {
  return ordenSubtotal(o) + ordenIva(o);
}

// El avance de recepción se mide sobre las líneas RECIBIBLES: las de cargo (flete)
// no se reciben en bodega, se reparten al registrar. Si se cuentan, una orden con
// flete nunca llega a 100% ni se completa — y en SQL la regla es la misma
// (`tipoLinea <> 'cargo'` en repo.ts).
const soloArticulos = (o: Orden) => o.lineas.filter(esLineaRecibible);

export function ordenRecibidoPct(o: Orden): number {
  const arts = soloArticulos(o);
  const total = arts.reduce((s, l) => s + l.cantidad, 0);
  if (total === 0) return 0;
  const rec = arts.reduce((s, l) => s + l.cantidadRecibida, 0);
  return Math.round((rec / total) * 100);
}

// Cantidades para los anillos/barras de progreso (mismo criterio: sin cargos).
export function ordenAvance(o: Orden): { recibida: number; total: number } {
  const arts = soloArticulos(o);
  return {
    recibida: arts.reduce((s, l) => s + l.cantidadRecibida, 0),
    total: arts.reduce((s, l) => s + l.cantidad, 0),
  };
}

export function ordenEstaCompleta(o: Orden): boolean {
  const arts = soloArticulos(o);
  return arts.length > 0 && arts.every(ordenLineaCompleta);
}

export function ordenEsParcial(o: Orden): boolean {
  const algo = soloArticulos(o).some((l) => l.cantidadRecibida > 0);
  return algo && !ordenEstaCompleta(o);
}

// Números de solicitud (PED-…) reales que originaron la orden. Las líneas
// agregadas a mano llevan pedidoNumero "Manual" y no cuentan como solicitud.
// N.º de la orden TAL COMO SE MANEJA: el de Business Central. Es el que existe en el
// ERP, el que ve el proveedor en el PDF y el que Contabilidad busca.
//
// Mientras la orden todavía no está en BC no hay número que mostrar, y no se
// inventa ninguno: se dice EN QUÉ ESTADO está. Antes salía el consecutivo interno
// de la app ("Interno 900"), y era un número que no le servía a nadie — en BC no
// existe, y quien lo leía o lo buscaba allá sin encontrarlo, o lo confundía con un
// pedido de verdad. El número aparece cuando BC lo da, o sea al enviar la orden a
// aprobación (ahí la app crea el pedido Abierto en BC y se guarda su N.º).
//
// El consecutivo interno NO desaparece: sigue en la bitácora, en los correos y en
// la búsqueda de las listas, y las pantallas lo ponen en el `title` para soporte.
export const ORDEN_SIN_BC = "Orden en armado";
export function numeroOrden(o: { numero: string; bcNumber?: string }): string {
  return (o.bcNumber ?? "").trim() || ORDEN_SIN_BC;
}

// Rótulo con el consecutivo INTERNO de una orden que todavía no está en BC.
//
// Ya no se usa en las pantallas (ver `numeroOrden`): queda para la bitácora y los
// reportes, donde una fila por orden necesita algo que la distinga de las otras y
// "Orden en armado" repetido no distinguiría nada.
//
// El `numero` interno de la app es una serie aparte (MAX+1 sobre su propia tabla,
// ver createOrden) que además usa el MISMO prefijo y el MISMO formato de 6 dígitos
// que la serie C PED de BC: "CP-000037" se lee igual que "CP-005156" pero en BC no
// existe. Alguien lo buscaba allá y no aparecía. Por eso acá se rompe el disfraz:
// "Interno 37" no se puede confundir con un pedido de BC.
//
// Un formato que no sea CP-<dígitos> se devuelve tal cual: es un dato migrado o de
// otra serie y adivinar sería peor que mostrarlo.
export function etiquetaInterna(numero: string): string {
  const n = (numero ?? "").trim();
  if (!n) return "—";
  const m = /^CP-0*(\d+)$/i.exec(n);
  return m ? `Interno ${m[1]}` : n;
}

// ¿La orden ya existe en Business Central? Es lo que separa "N.º de verdad" de
// "rótulo interno", y decide si tiene sentido ofrecer un link a BC.
export function tieneBc(o: { bcNumber?: string }): boolean {
  return !!(o.bcNumber ?? "").trim();
}

export function ordenPedidos(o: Orden): string[] {
  return [...new Set(o.lineas.filter((l) => l.pedidoNumero && l.pedidoNumero !== "Manual").map((l) => l.pedidoNumero!))];
}

// Almacén(es)/centro(s) de costo a donde entra el material de la orden
// (locationCode de las líneas de artículo). Casi siempre es uno solo: es el dato
// que Proveeduría necesita ver en la lista para saber a dónde va la compra sin
// abrir la orden. Las líneas de cargo (flete) no cuentan: heredan el almacén.
export function ordenAlmacenes(o: Orden): string[] {
  return [...new Set(soloArticulos(o).map((l) => (l.almacen ?? "").trim()).filter(Boolean))];
}

// Obra(s) a las que se carga la orden como consumo (Job No. de las líneas). Vacío
// = la compra entra a inventario, no a una obra.
export function ordenObras(o: Orden): string[] {
  return [...new Set(soloArticulos(o).map((l) => (l.proyecto ?? "").trim()).filter(Boolean))];
}

// Orden "directa" = compra armada sin partir de una solicitud (ninguna línea
// proviene de un pedido real). Las órdenes que nacen de solicitudes tienen al
// menos una línea con su PED-… de origen.
export function ordenEsDirecta(o: Orden): boolean {
  return ordenPedidos(o).length === 0;
}

// ---- badges ----
export function pedidoBadge(estado: Pedido["estado"]): { label: string; tone: string } {
  switch (estado) {
    case "borrador": return { label: "Borrador", tone: "gray" };
    case "aprobado": return { label: "En proveeduría", tone: "green" };
    case "en_orden": return { label: "En orden", tone: "yellow" };
    // Misma palabra que el panel de la lista y que el botón: si el badge dijera
    // "Cerrada" y el panel "Archivadas", nadie relaciona las dos pantallas.
    case "cerrado": return { label: "Archivada", tone: "gray" };
    case "devuelto": return { label: "Devuelto", tone: "red" };
  }
}

// Estado de una solicitud frente a las ÓRDENES DE COMPRA, tal como lo ve
// Proveeduría (derivado del avance de órdenes, no del ciclo borrador/aprobado).
//
// Dice "ordenado", no "comprado", a propósito: que exista la orden de compra solo
// significa que se le pidió al proveedor. Comprado de verdad es cuando llega y se
// factura, y eso lo cuenta la columna "Entregado".
export function pedidoCompraBadge(p: Pedido): { label: string; tone: string } {
  // La archivada no se mide por avance: decir "Parcialmente ordenado" en amarillo
  // sobre una solicitud que se cerró al 60% es prometer que falta comprar algo. Va
  // acá y no en la celda de la tabla porque el buscador indexa esta etiqueta.
  if (p.estado === "cerrado") return { label: "Archivada", tone: "gray" };
  const pct = pedidoOrdenadoPct(p);
  if (pct >= 100) return { label: "100% ordenado", tone: "green" };
  if (pct > 0) return { label: "Parcialmente ordenado", tone: "yellow" };
  return { label: "Sin orden de compra", tone: "gray" };
}

// Índice solicitud (N.º PED) -> órdenes de compra en las que entró. El enlace es
// N:M: una solicitud puede repartirse en varias órdenes y una orden puede juntar
// varias solicitudes. Se resuelve por el N.º de pedido de la línea y, si no viene,
// por el id de la línea de pedido (más fiable que el string).
export function ordenesPorPedido(pedidos: Pedido[], ordenes: Orden[]): Map<string, { id: string; numero: string }[]> {
  const pedidoDeLinea = new Map<string, string>();
  for (const p of pedidos) for (const l of p.lineas) pedidoDeLinea.set(l.id, p.numero);
  const m = new Map<string, { id: string; numero: string }[]>();
  for (const o of ordenes) {
    const numeros = new Set<string>();
    for (const l of o.lineas) {
      const num = (l.pedidoNumero && l.pedidoNumero !== "Manual")
        ? l.pedidoNumero
        : (l.pedidoLineaId ? pedidoDeLinea.get(l.pedidoLineaId) : undefined);
      if (num) numeros.add(num);
    }
    for (const num of numeros) {
      const arr = m.get(num) ?? [];
      // El N.º que se muestra es el que se maneja: el de BC (ver numeroOrden).
      if (!arr.some((x) => x.id === o.id)) arr.push({ id: o.id, numero: numeroOrden(o) });
      m.set(num, arr);
    }
  }
  return m;
}

export function ordenBadge(estado: Orden["estado"]): { label: string; tone: string } {
  switch (estado) {
    case "abierto": return { label: "Abierto", tone: "gray" };
    case "pendiente_aprobacion": return { label: "Pendiente de aprobación", tone: "yellow" };
    case "rechazado": return { label: "Rechazada", tone: "red" };
    case "lanzado": return { label: "Lanzado", tone: "green" };
    case "completado": return { label: "Completado", tone: "green" };
  }
}

// El estado TAL COMO SE LEE en pantalla. La base solo guarda Abierto/Rechazado/…, y
// una orden que se quedó sin material esperando la corrección del ingeniero se leía
// como una "Abierta" cualquiera en ₡0 — que es justo lo que hace que a nadie le quede
// claro por qué está parada y de quién es la próxima jugada.
export function ordenBadgeDe(o: Pick<Orden, "estado" | "bcNumber" | "lineas" | "correccionIngeniero">): { label: string; tone: string } {
  if (ordenEsperaCorreccion(o)) return { label: "Esperando corrección", tone: "yellow" };
  if (ordenCorregidaPorIngeniero(o)) return { label: "Corregida por el ingeniero", tone: "green" };
  return ordenBadge(o.estado);
}

// Distribución proporcional de un cargo (flete) por importe de las líneas de artículo
export function distribuirCargo(monto: number, lineas: OrdenLinea[]): Record<string, number> {
  const articulos = lineas.filter((l) => l.tipo === "articulo");
  const base = articulos.reduce((s, l) => s + l.cantidad * l.precioUnitario, 0);
  const res: Record<string, number> = {};
  if (base === 0) return res;
  articulos.forEach((l) => {
    res[l.id] = (monto * (l.cantidad * l.precioUnitario)) / base;
  });
  return res;
}

export function nextNumero(prefix: string, existentes: string[]): string {
  const nums = existentes
    .map((n) => parseInt(n.replace(/[^0-9]/g, ""), 10))
    .filter((n) => !isNaN(n));
  const max = nums.length ? Math.max(...nums) : 0;
  return `${prefix}-${String(max + 1).padStart(6, "0")}`;
}

// Solo almacenes físicos (códigos ALM-*). Oculta bodegas de obra (VN-M.28, etc.),
// que no son ubicaciones físicas de recepción y no deben ofrecerse al armar órdenes.
// Un almacén FÍSICO es una bodega de la empresa (ALM-*). El resto de las
// ubicaciones de BC son centros de costo: una por obra/área.
export function esAlmacenFisico(codigo: string): boolean {
  return (codigo ?? "").toUpperCase().startsWith("ALM-");
}

// TODOS los almacenes/centros de costo de BC para elegir dónde se recibe, con las
// BODEGAS primero y el resto por código. Antes la lista se filtraba a ALM-* y solo
// se ofrecían 4 opciones; el material puede entrar a cualquier centro de costo, así
// que filtrarlos era decidir por el usuario algo que no nos toca.
export function almacenesParaRecepcion<T extends { codigo: string }>(list: T[]): T[] {
  return [...list].sort((a, b) =>
    Number(esAlmacenFisico(b.codigo)) - Number(esAlmacenFisico(a.codigo)) ||
    a.codigo.localeCompare(b.codigo, "es"));
}

// Lo que ofrece el selector «Almacén / centro de costo de recepción»: lo mismo, sin las
// bodegas F- de fábrica (desde el 24-nov-2026 el stock de fábrica entra a ALM-FAB, que
// sale con las bodegas). `elegido` se conserva aunque sea una F-: una orden vieja que
// se abre no pierde su valor en pantalla (al guardar, `almacenDeLinea` la pasa a
// ALM-FAB). La lista completa se sigue usando para ponerle nombre a un código.
export function almacenesElegibles<T extends { codigo: string }>(list: T[], elegido = ""): T[] {
  const e = (elegido ?? "").trim();
  return list.filter((a) => !esBodegaDeFabrica(a.codigo) || (!!e && a.codigo === e));
}

// Las compras de UN insumo según las órdenes de esta app: una fila por línea de orden
// con ese artículo, de la más reciente a la más vieja. Inventarios lo muestra al
// expandir la fila junto con el historial de BC: allá está lo que ENTRÓ (recepciones
// registradas); acá también lo que está en camino (abierta, en aprobación, lanzada).
export type CompraInsumo = {
  ordenId: string; orden: string; fecha: string; proveedor: string; estado: Orden["estado"];
  cantidad: number; unidad: string; precioUnitario: number; moneda: string; recibida: number; variantCode?: string;
};
export function comprasDeInsumo(ordenes: Orden[], code: string): CompraInsumo[] {
  const c = (code ?? "").trim().toUpperCase();
  if (!c) return [];
  const out: CompraInsumo[] = [];
  for (const o of ordenes) {
    for (const l of o.lineas) {
      if (l.tipo !== "articulo" || (l.articuloId ?? "").trim().toUpperCase() !== c) continue;
      out.push({
        ordenId: o.id, orden: numeroOrden(o), fecha: o.fecha,
        proveedor: o.proveedorNombre || o.proveedorNo || o.proveedorId,
        estado: o.estado, cantidad: l.cantidad, unidad: l.unidad,
        precioUnitario: l.precioUnitario, moneda: o.currencyCode || "CRC",
        recibida: l.cantidadRecibida ?? 0, variantCode: l.variantCode || undefined,
      });
    }
  }
  return out.sort((a, b) => (b.fecha ?? "").localeCompare(a.fecha ?? ""));
}

// ── ¿EL COTEJO CONTRA BC YA NO SIRVE PARA DECIDIR? ───────────────────────────
//
// `orden.bcCheck` se escribe SOLO cuando la app le ESCRIBE a BC (al editar y al
// enviar a aprobación): es una FOTO de ese instante, no una vigilancia. Si después
// alguien mueve el pedido allá, la orden se queda enseñando el "ok" viejo para
// siempre — y un "ok" viejo es peor que nada, porque la pantalla se calla justo
// cuando habría que gritar.
//
// Caso real, CP-000449 / CP-005579 (18/09/2026): la app escribió las líneas a las
// 12:42 p. m. y el cotejo dijo ok; a las 4:25 p. m. dos líneas ya tenían otro precio
// en BC (₡19.668,75 de diferencia) y nadie se enteró en tres días, con Bodega lista
// para recibir contra la orden equivocada.
//
// Por eso el detalle vuelve a cotejar al abrirse, pero SOLO cuando hace falta:
//   · la orden tiene pedido en BC (sin N.º no hay contra qué cotejar);
//   · está en la ventana donde la respuesta todavía sirve para algo —esperando
//     aprobación o lanzada—: una orden abierta se va a reescribir entera al enviarla,
//     y en una completada el daño ya está hecho (esas las barre Conciliación BC, que
//     además compara contra las facturas registradas y cuesta varias llamadas);
//   · y la foto tiene más de media hora, o no hay ninguna.
export const CHEQUEO_BC_FRESCO_MS = 30 * 60 * 1000;

export function chequeoBcVencido(
  orden: Pick<Orden, "estado" | "bcNumber" | "bcCheck">,
  ahora: number = Date.now(),
): boolean {
  if (!(orden.bcNumber ?? "").trim()) return false;
  if (orden.estado !== "pendiente_aprobacion" && orden.estado !== "lanzado") return false;
  const f = orden.bcCheck?.fecha;
  if (!f) return true;                        // nunca se cotejó: esa es la peor foto de todas
  const t = Date.parse(f);
  if (!Number.isFinite(t)) return true;        // fecha ilegible: se coteja, no se supone
  return ahora - t > CHEQUEO_BC_FRESCO_MS;     // en el futuro (reloj corrido) cuenta como fresca
}

// "1 línea" / "3 líneas", sin el "(s)" a la vista. Se le pasan las DOS formas
// enteras y no una raíz con sufijo porque el español no se pluraliza con una regla:
// "vez" → "veces", "artículo" → "artículos", y la concordancia arrastra al
// participio ("1 línea recibida" / "2 líneas recibidas"). El cero va en plural, que
// es como se dice ("0 líneas").
// ── MOTIVOS DE NOTA DE CRÉDITO, EN UN SOLO LUGAR ─────────────────────────────
// Por qué acá y no en cada pantalla: el motivo lo ESCRIBE Bodega al recibir y lo
// LEEN Contabilidad (¿qué hago con la factura nueva de esta orden?) y la pantalla de
// notas de crédito. Hasta hoy cada una tenía su propia copia de los rótulos, así que
// la misma marca podía llamarse distinto en dos pantallas — y en la de Bodega, donde
// se guarda, ni siquiera se veía después.
export const MOTIVOS_NC: { v: MotivoNC; label: string; tone: "yellow" | "red"; queHacer: string }[] = [
  { v: "precio_distinto", label: "Precio distinto", tone: "yellow",
    queHacer: "El proveedor facturó a otro precio que el de la orden." },
  { v: "menos_cantidad", label: "Menos cantidad", tone: "yellow",
    queHacer: "Llegó menos de lo que dice la factura." },
  { v: "danado", label: "Material dañado", tone: "red",
    queHacer: "El material llegó dañado." },
  // Llegó OTRO artículo (no el de la orden): se recibe y se marca para NC.
  { v: "material_distinto", label: "Material distinto", tone: "red",
    queHacer: "Llegó un material distinto al de la orden." },
];

/** El rótulo del motivo. Si llegara uno que no conocemos, se muestra crudo antes que nada. */
export const motivoNC = (m: MotivoNC | string) =>
  MOTIVOS_NC.find((x) => x.v === m) ?? { v: m as MotivoNC, label: String(m), tone: "yellow" as const, queHacer: "" };

// Cada línea de UNA recepción, resuelta contra su línea de orden: qué se recibió,
// a qué precio (el de la factura si Bodega lo anotó distinto; si no, el del
// pedido) y cuánto suma con el descuento de la línea. La comparten el detalle de
// la recepción y el panel de líneas de Archivo, para que los dos sumen igual.
export function lineasDeRecepcion(rec: Recepcion, orden?: Orden) {
  return rec.lineas.map((rl) => {
    const ol = orden?.lineas.find((l) => l.id === rl.ordenLineaId);
    const precio = rl.precioFactura ?? ol?.precioUnitario ?? 0;
    const importe = rl.cantidadRecibida * precio * (1 - (ol?.descuentoPct ?? 0) / 100);
    return { rl, ol, precio, importe };
  });
}

// FACTURAR MENOS DE LO RECIBIDO ("Facturas en revisión"). La factura del proveedor
// no siempre trae todo lo que Bodega recibió: material que llegó y el proveedor
// factura aparte, o una línea con otra cantidad. BC ya lo permite —el codeunit de
// facturar lo recibido factura por línea lo que se le pida, hasta lo recibido sin
// facturar, y el resto se queda allá "recibido sin facturar"—, así que la recepción
// de la app se PARTE igual que en BC: lo facturado se queda en la recepción original
// (con su N.º, su bitácora y sus fotos) y lo que no vino en la factura pasa a una
// recepción nueva que sigue en revisión.
//
// `facturado` = cuánto trae la factura de cada línea. Sin darlo se factura todo (lo
// de siempre); una línea que no viene en la lista es 0, o sea, no viene en la
// factura. Nunca se acota en silencio: más de lo recibido o un número raro es un
// ERROR, porque eso solo puede venir de una pantalla vieja o de un payload a mano, y
// adivinar la cantidad de una factura es meter plata mal.
export type CantidadFacturada = { ordenLineaId: string; cantidad: number };
const r4 = (n: number) => Math.round(n * 1e4) / 1e4;
export function partirRecepcionPorFactura(
  lineas: RecepcionLinea[],
  facturado?: CantidadFacturada[] | null,
): { facturadas: RecepcionLinea[]; quedan: RecepcionLinea[]; error?: string } {
  if (!facturado) return { facturadas: lineas.filter((l) => l.cantidadRecibida > 0), quedan: [] };
  const vistas = new Set<string>();
  for (const l of lineas) {
    if (vistas.has(l.ordenLineaId)) {
      return { facturadas: [], quedan: [], error: "Esta recepción tiene la misma línea dos veces y no se puede partir. Registrá la factura completa o avisale a Proveeduría." };
    }
    vistas.add(l.ordenLineaId);
  }
  const pedido = new Map<string, number>();
  for (const f of facturado) {
    const id = String(f?.ordenLineaId ?? "");
    const q = Number(f?.cantidad);
    if (!vistas.has(id)) return { facturadas: [], quedan: [], error: "La factura trae una línea que no está en esta recepción. Recargá la página y volvé a intentarlo." };
    if (pedido.has(id)) return { facturadas: [], quedan: [], error: "La factura trae la misma línea dos veces. Recargá la página y volvé a intentarlo." };
    if (!Number.isFinite(q) || q < 0) return { facturadas: [], quedan: [], error: "Una cantidad de la factura no es válida. Revisala y volvé a intentarlo." };
    pedido.set(id, r4(q));
  }
  const facturadas: RecepcionLinea[] = [];
  const quedan: RecepcionLinea[] = [];
  for (const l of lineas) {
    const recibida = r4(Number(l.cantidadRecibida) || 0);
    const q = pedido.get(l.ordenLineaId) ?? 0;
    if (q > recibida + 1e-6) {
      return { facturadas: [], quedan: [], error: `Una línea trae ${q} en la factura y solo se recibieron ${recibida}. No se puede facturar más de lo recibido: si llegó más, Bodega tiene que recibir la diferencia primero.` };
    }
    if (q > 0) facturadas.push({ ...l, cantidadRecibida: q });
    const resto = r4(recibida - q);
    if (resto > 0) quedan.push({ ...l, cantidadRecibida: resto });
  }
  if (!facturadas.length) return { facturadas: [], quedan: [], error: "La factura no trae ninguna línea de esta recepción: no hay nada que registrar." };
  return { facturadas, quedan };
}

// El importe sin IVA de la recepción, repartido entre lo facturado y lo que sigue en
// revisión según lo que vale cada parte. Se reparte el TOTAL GUARDADO (no se
// recalcula) para que las dos partes sumen exactamente lo que Bodega registró.
export function repartirTotalRecepcion(total: number, importeFacturado: number, importeTotal: number): { facturado: number; queda: number } {
  const t = Number(total) || 0;
  const parte = importeTotal > 0 ? Math.min(1, Math.max(0, importeFacturado / importeTotal)) : 1;
  const facturado = Math.round(t * parte * 100) / 100;
  return { facturado, queda: Math.round((t - facturado) * 100) / 100 };
}

// El motivo con que queda en revisión lo que no vino en la factura. Pasa por la
// misma nota que escribe Bodega (componerNotaRevision), así Archivo y el detalle de
// la orden lo leen igual que cualquier otro envío a revisión.
export function motivoRestoDeFactura(numeroFactura: string, nota = ""): string {
  const n = String(numeroFactura ?? "").trim();
  const t = String(nota ?? "").replace(/\s+/g, " ").trim();
  const extra = t ? t[0].toLocaleUpperCase("es-CR") + t.slice(1) : "";
  return `No venía en la factura ${n}; lo demás de la recepción ya se registró con ella` + (extra ? `. ${extra}` : "");
}

// JUNTAR DOS RECEPCIONES EN REVISIÓN DE LA MISMA ORDEN. Pasa cuando la factura trae
// MÁS de lo que se recibió en una recepción: el modal de registrar no deja facturar
// más de lo recibido (BC tampoco), así que Bodega —o Contabilidad— recibe la
// diferencia aparte y quedan DOS recepciones en revisión para una sola factura. El
// N.º de factura del proveedor no se puede repetir en BC, así que hay que registrarlas
// juntas. Caso que lo trajo: una línea con una parte en la recepción de Bodega, el
// resto en otra recepción aparte, y la factura con el total de las dos.
//
// En BC no hay nada que juntar: el codeunit factura por LÍNEA DEL PEDIDO lo recibido
// sin facturar, venga de la recepción que venga. Es solo la app la que tiene que
// tener un registro.
//
// Las líneas de `origen` pasan a `destino`: si la misma línea de la orden está en las
// dos, se SUMA (partirRecepcionPorFactura no acepta la misma línea dos veces); si no,
// se muda tal cual. Nunca se juntan precios de factura distintos para la misma línea:
// sumarlas obligaría a elegir uno y eso es plata mal puesta.
export function juntarLineasDeRecepcion(
  destino: RecepcionLinea[],
  origen: RecepcionLinea[],
): { lineas: RecepcionLinea[]; sumadas: string[]; mudadas: string[]; error?: string } {
  const falla = (error: string) => ({ lineas: [], sumadas: [], mudadas: [], error });
  const porId = new Map<string, RecepcionLinea>();
  for (const l of destino) {
    if (porId.has(l.ordenLineaId)) return falla("Una de las recepciones tiene la misma línea dos veces y no se puede juntar. Avisale a Proveeduría.");
    porId.set(l.ordenLineaId, { ...l });
  }
  if (!origen.length) return falla("La otra recepción no tiene líneas: no hay nada que juntar.");
  const vistas = new Set<string>();
  const sumadas: string[] = [];
  const mudadas: string[] = [];
  const nuevas: RecepcionLinea[] = [];
  for (const l of origen) {
    if (vistas.has(l.ordenLineaId)) return falla("Una de las recepciones tiene la misma línea dos veces y no se puede juntar. Avisale a Proveeduría.");
    vistas.add(l.ordenLineaId);
    const q = Number(l.cantidadRecibida);
    if (!Number.isFinite(q) || q < 0) return falla("Una cantidad de la otra recepción no es válida. Recargá la página y volvé a intentarlo.");
    const d = porId.get(l.ordenLineaId);
    if (!d) { nuevas.push({ ...l }); mudadas.push(l.ordenLineaId); continue; }
    if (d.precioFactura != null && l.precioFactura != null && Math.abs(d.precioFactura - l.precioFactura) > 1e-6) {
      return falla("Una misma línea tiene precios de factura distintos en las dos recepciones: no se juntan para no mezclar precios. Registralas por separado o avisale a Proveeduría.");
    }
    d.cantidadRecibida = r4((Number(d.cantidadRecibida) || 0) + q);
    if (d.precioFactura == null && l.precioFactura != null) d.precioFactura = l.precioFactura;
    sumadas.push(l.ordenLineaId);
  }
  return { lineas: [...destino.map((l) => porId.get(l.ordenLineaId)!), ...nuevas], sumadas, mudadas };
}

// El tipo de movimiento de la bitácora (en la recepción que queda y en la orden).
export const MOV_RECEPCION_JUNTADA = "recepcion_juntada";

// Lo que queda escrito en la recepción que absorbe a la otra, con lo que esa otra
// traía de su envío a revisión (N.º de factura del proveedor y motivo): la otra sale
// de la lista y, sin esto, ese dato se perdía.
export function detalleJuntaRecepciones(o: {
  otraNo?: string; lineas: number; fechaRecepcion?: string; recibidoPor?: string; facturaProveedor?: string; motivo?: string;
}): string {
  const cual = [o.otraNo, o.fechaRecepcion ? `del ${formatDate(o.fechaRecepcion)}` : "", o.recibidoPor ? `de ${o.recibidoPor}` : ""]
    .filter(Boolean).join(" ");
  const traia = [cuenta(o.lineas, "línea", "líneas"), o.facturaProveedor ? `Factura del proveedor ${o.facturaProveedor}` : "", o.motivo ? `Motivo: ${o.motivo}` : ""]
    .filter(Boolean).join(" · ");
  return `Se le juntó la recepción ${cual || "en revisión"} (${traia}): queda un solo registro para la factura.`.slice(0, 600);
}

// "NO LLEGÓ": una recepción en revisión con material que Bodega dio por recibido y
// nunca llegó. Se saca de revisión y la orden deja de contarlo como recibido, para
// que Proveeduría la pueda cerrar. La app NO deshace la recepción en BC: hay que
// hacerlo allá primero (Recepciones registradas → Deshacer recepción), y si la
// entrada ya se usó —una toma física que la ajustó, por ejemplo— BC no deja
// deshacerla hasta que Contabilidad la desaplique. Así que la app MIRA BC antes: si
// allá el pedido todavía tiene ese material recibido, no deja. Si dejara, la app
// diría "no llegó" y BC "recibido", y la próxima factura o recepción se cruzaría.
//
// Por línea de la recepción: lo que la orden tiene recibido en la app, lo que trae
// ESTA recepción y lo que BC tiene recibido en esa línea del pedido (undefined = BC
// no tiene la línea). Devuelve el mensaje para la pantalla, o null si BC ya está.
export type LineaNoLlego = { descripcion: string; unidad?: string; enEsta: number; recibidaApp: number; recibidaBc?: number };
export function faltaDeshacerEnBc(lineas: LineaNoLlego[]): string | null {
  const malas: string[] = [];
  for (const l of lineas) {
    const u = l.unidad ? ` ${l.unidad}` : "";
    const esperado = r4((Number(l.recibidaApp) || 0) - (Number(l.enEsta) || 0));
    if (l.recibidaBc === undefined || !Number.isFinite(l.recibidaBc)) {
      malas.push(`${l.descripcion}: Business Central no tiene esa línea en el pedido.`);
    } else if (l.recibidaBc > esperado + 1e-6) {
      malas.push(`${l.descripcion}: BC todavía tiene ${num.format(l.recibidaBc)}${u} recibidos y sin esta recepción deberían ser ${num.format(Math.max(0, esperado))}${u}.`);
    }
  }
  if (!malas.length) return null;
  return "No se sacó de revisión: en Business Central el material todavía consta como recibido.\n\n"
    + malas.map((m) => `• ${m}`).join("\n")
    + "\n\nPrimero hay que deshacer la recepción en BC (Recepciones registradas → la recepción del pedido → la línea → Deshacer recepción). "
    + "Si BC no deja porque esa entrada ya se usó (por ejemplo, la ajustó una toma física), Contabilidad la desaplica primero en la hoja de aplicación. "
    + "Después volvé a darle «No llegó».";
}

// El tipo de movimiento en la orden, y lo que queda escrito.
export const MOV_RECEPCION_NO_LLEGO = "recepcion_no_llego";
export function detalleNoLlego(o: { recepcionNo?: string; lineas: { descripcion: string; cantidad: number; unidad?: string }[]; motivo: string }): string {
  const que = o.lineas.map((l) => `${num.format(l.cantidad)}${l.unidad ? ` ${l.unidad}` : ""} ${l.descripcion}`.replace(/\s+/g, " ").trim()).join(", ");
  const motivo = String(o.motivo ?? "").replace(/\s+/g, " ").trim();
  return `No llegó${o.recepcionNo ? ` (${o.recepcionNo})` : ""}: ${que}. Se sacó de revisión y la orden ya no lo cuenta como recibido. Motivo: ${motivo}`.slice(0, 1000);
}

// POR QUÉ UNA FACTURA QUEDA EN REVISIÓN. Bodega lo elige en la confirmación de
// "Recibir sin factura" (antes era un clic y la recepción quedaba sin decir nada):
// Contabilidad necesita saber qué revisar antes de registrarla. `otro` obliga a
// escribir el detalle.
export const MOTIVOS_REVISION = [
  { v: "sin_factura", label: "La factura no vino con el material" },
  { v: "precio", label: "El precio no coincide con la orden" },
  { v: "cantidad", label: "La cantidad de la factura no coincide con lo recibido" },
  { v: "datos", label: "La factura trae datos incorrectos (cédula, nombre, IVA)" },
  { v: "otro", label: "Otro motivo" },
] as const;
export type MotivoRevision = (typeof MOTIVOS_REVISION)[number]["v"];

// El motivo y el N.º de factura viajan en la nota de la recepción, que termina en
// la bitácora ("Recepción (factura en revisión) · Factura del proveedor 8600 ·
// Motivo: …"). No hay columna para esto: así no hace falta migración, y la
// bitácora es justo donde se busca "qué pasó con esta recepción". El formato es
// fijo porque Archivo lo vuelve a leer con `leerNotaRevision`.
const NOTA_REV_SIN_FACTURA = "Sin factura del proveedor";
const NOTA_REV_FACTURA = "Factura del proveedor ";
const NOTA_REV_MOTIVO = " · Motivo: ";
export function componerNotaRevision(factura: string, motivo: MotivoRevision | "", detalle = ""): string {
  // " · " separa los pedazos de la nota: adentro del número no puede ir.
  const f = String(factura ?? "").replace(/\s*·\s*/g, "-").replace(/\s+/g, " ").trim().slice(0, 40);
  const d = String(detalle ?? "").replace(/\s+/g, " ").trim();
  const etiqueta = MOTIVOS_REVISION.find((m) => m.v === motivo)?.label ?? "";
  const texto = motivo === "otro" ? d : [etiqueta, d].filter(Boolean).join(" — ");
  return `${f ? NOTA_REV_FACTURA + f : NOTA_REV_SIN_FACTURA}${NOTA_REV_MOTIVO}${texto || "sin especificar"}`.slice(0, 400);
}

// Lo contrario: de un `detalle` de la bitácora saca el N.º y el motivo. Null si el
// movimiento no trae nota de revisión (las recepciones de antes de la confirmación).
export function leerNotaRevision(detalle: string | undefined | null): { facturaProveedor?: string; motivo: string } | null {
  const t = String(detalle ?? "");
  const i = t.indexOf(NOTA_REV_MOTIVO);
  if (i < 0) return null;
  const antes = t.slice(0, i);
  const motivo = t.slice(i + NOTA_REV_MOTIVO.length).trim();
  const j = antes.lastIndexOf(NOTA_REV_FACTURA);
  if (j >= 0) return { facturaProveedor: antes.slice(j + NOTA_REV_FACTURA.length).trim() || undefined, motivo };
  if (antes.endsWith(NOTA_REV_SIN_FACTURA)) return { motivo };
  return null;
}

// Cómo empieza el `detalle` de la bitácora cuando Bodega recibe SIN registrar la
// factura (el movimiento de la recepción y el de la orden llevan el mismo). Lo
// escriben createRecepcion (repo) y el store de prueba, y lo lee el historial para
// no llamar "(parcial)" a lo que en realidad es una factura en revisión.
export const DETALLE_EN_REVISION = "Recepción (factura en revisión)";

// Una recepción está en revisión mientras no tenga N.º de factura: en modo API la
// bandera no viaja en el bootstrap y lo único que la distingue es el número vacío.
export function esRecepcionEnRevision(r: Pick<Recepcion, "facturaEnRevision" | "numeroFactura">): boolean {
  return !!r.facturaEnRevision || !String(r.numeroFactura ?? "").trim();
}

// Quién mandó una recepción a revisión, cuándo y por qué, sacado de SU bitácora: es
// el movimiento "recibido" que escribe createRecepcion. Null si no está (no debería
// pasar). Las de antes de la confirmación de Bodega (6 nov 2026) vuelven sin motivo.
export function envioARevisionDe(movs: Movimiento[], recepcionId: string): EnvioARevision | null {
  const m = movs
    .filter((x) => x.entidad === "recepcion" && x.idEntidad === recepcionId && x.tipoMovimiento === "recibido")
    .sort((a, b) => (a.fecha < b.fecha ? 1 : -1))[0];
  if (!m) return null;
  const nota = leerNotaRevision(m.detalle);
  return { recepcionId, enviadaEl: m.fecha, enviadaPor: m.usuario, facturaProveedor: nota?.facturaProveedor, motivo: nota?.motivo };
}

// EL FRENO DEL SERVIDOR: una recepción sin N.º de factura (va a revisión) tiene que
// traer el porqué. La confirmación de Bodega ya no deja seguir sin motivo, pero eso
// vive en el navegador: una pestaña abierta desde antes del despliegue del 6 nov
// 2026 seguía corriendo el código viejo y mandaba recepciones sin nota, y Contabilidad
// las veía como "Sin motivo anotado". Devuelve el mensaje para Bodega, o null si
// está bien (o si no es una recepción en revisión).
export function faltaMotivoRevision(r: { numeroFactura?: unknown; nota?: unknown } | null | undefined): string | null {
  if (!r || typeof r !== "object") return null;
  if (String(r.numeroFactura ?? "").trim()) return null;
  const motivo = leerNotaRevision(String(r.nota ?? ""))?.motivo ?? "";
  if (motivo && motivo !== "sin especificar") return null;
  return "No se recibió: falta el motivo de por qué la factura va a revisión, y Contabilidad lo necesita para registrarla. "
    + "Recargá la página (F5) y volvé a darle «Recibir sin factura»: te va a pedir el motivo.";
}

// La marca que deja en la bitácora una factura registrada DESPUÉS, sobre una
// recepción que había quedado en revisión ("Factura 8600 registrada (venía de
// revisión)"). No es solo texto: el histórico de Archivo y recepciones busca
// esos movimientos por esta marca (ver listFacturadasDesdeRevision), así que el
// que la escribe y el que la busca tienen que usar la misma.
export const MARCA_DESDE_REVISION = "(venía de revisión)";

export function cuenta(n: number, singular: string, plural: string): string {
  return `${n} ${n === 1 ? singular : plural}`;
}
