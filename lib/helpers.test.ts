// Pruebas de las funciones puras que tocan CANTIDADES y MONTOS — las que si se
// rompen dan números mal en pantalla o en el PDF del proveedor, sin avisar.
//
// Corre con el runner que ya trae Node (sin dependencias nuevas):
//   npm test
// Node ≥23 le quita los tipos a los .ts solo, así que no hay paso de compilación.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ordenRecibidoPct, ordenEstaCompleta, ordenEsParcial, ordenAvance, ordenLineaImporte,
  ordenSubtotal, ordenIva, ordenTotalConIva, recibidoPorLineaPedido, recibidoDeLineaPedido, pedidoLineaPendiente,
  distribuirCargo, monedaApp, formatDate, isoLocal, todayISO, nextNumero, almacenesParaRecepcion, esAlmacenFisico,
  ordenPedidos, ordenEsDirecta, money, pedidoOrdenadoPct, pedidoCompraBadge, pedidoTieneSaldo, ordenesPorPedido,
  destinoLabel, destinoCodigo, ordenLineaPendiente, ordenLineaCompleta, ultimoPrecioProveedor,
  ordenPendienteResumen, devolverPendienteAPedidos, proveedorLabel,
  numeroOrden, etiquetaInterna, tieneBc, esConsumoDirecto, obraParaOrden, obraDeLinea, destinoDeRecepcion,
  claseDestinoSolicitud, destinoSolicitudBadge, almacenesDeSolicitud,
  puedeDevolverLinea, motivoNoDevolver, ordenesDeLineaPedido, ordenEsBorradorDescartable, repartoDeSolicitud,
  ordenAdmiteDevolucion, puedeDevolverLineaOrden, motivoNoDevolverLineaOrden, ordenQuedaSinMaterial,
  lineasACotizar, observacionesParaProveedor, motivoDevolucion, devolucionesDeRol,
  estadoDeDevolucion, devolucionesPendientes, correccionDeSolicitud,
  motivoDeCierreSolicitud, comentarioDeSolicitud, pedidoBadge,
  esTipoDevolucion, esTipoEdicion,
  ordenDeDetalleDevolucion, ordenEsperaCorreccion, ordenDeDevolucion, lineasCorregidasDeOrden, ordenesQueEsperanMaterial,
  esLineaMaterial, esLineaRecibible, esLineaCargo, etiquetaTipoLinea,
  chequeoBcVencido, CHEQUEO_BC_FRESCO_MS, MONEDAS, monedaIso, lineasSinPrecio,
  componerNotaRevision, leerNotaRevision, lineasDeRecepcion,
  envioARevisionDe, esRecepcionEnRevision, DETALLE_EN_REVISION, faltaMotivoRevision,
  partirRecepcionPorFactura, repartirTotalRecepcion, motivoRestoDeFactura,
  juntarLineasDeRecepcion, detalleJuntaRecepciones, faltaDeshacerEnBc, detalleNoLlego,
} from "./helpers.ts";
import type { Movimiento, Orden, OrdenLinea, Pedido, PedidoLinea, Recepcion } from "./types.ts";

const linea = (p: Partial<OrdenLinea> & { id: string }): OrdenLinea => ({
  id: p.id, tipo: p.tipo ?? "articulo", descripcion: p.descripcion ?? "X",
  cantidad: p.cantidad ?? 0, unidad: p.unidad ?? "UND", almacen: p.almacen ?? "ALM-GRAL",
  precioUnitario: p.precioUnitario ?? 0, ivaPct: p.ivaPct ?? 13,
  cantidadRecibida: p.cantidadRecibida ?? 0, cantidadFacturada: p.cantidadFacturada ?? 0,
  descuentoPct: p.descuentoPct, pedidoLineaId: p.pedidoLineaId, chargeNo: p.chargeNo,
  pedidoNumero: p.pedidoNumero, articuloId: p.articuloId,
});

const orden = (lineas: OrdenLinea[]): Orden => ({
  id: "o1", numero: "CP-000001", proveedorId: "p1", fecha: "2026-08-17",
  currencyCode: "", estado: "lanzado", versionesArchivadas: 0, lineas,
});

// --- el flete no cuenta como material por recibir ----------------------------
// Regla del server: el saldo se mide con `tipoLinea='articulo'`. Si el cliente
// cuenta el cargo, una orden con flete nunca llega a 100% ni se completa.
test("el avance ignora las líneas de cargo", () => {
  const o = orden([
    linea({ id: "a", cantidad: 10, cantidadRecibida: 10, precioUnitario: 100 }),
    linea({ id: "f", tipo: "cargo", cantidad: 1, cantidadRecibida: 0, precioUnitario: 5000 }),
  ]);
  assert.equal(ordenRecibidoPct(o), 100);
  assert.equal(ordenEstaCompleta(o), true);
  assert.equal(ordenEsParcial(o), false);
  assert.deepEqual(ordenAvance(o), { recibida: 10, total: 10 });
});

test("recepción parcial: porcentaje sobre artículos", () => {
  const o = orden([
    linea({ id: "a", cantidad: 10, cantidadRecibida: 4 }),
    linea({ id: "b", cantidad: 10, cantidadRecibida: 0 }),
    linea({ id: "f", tipo: "cargo", cantidad: 1, cantidadRecibida: 0 }),
  ]);
  assert.equal(ordenRecibidoPct(o), 20);
  assert.equal(ordenEsParcial(o), true);
  assert.equal(ordenEstaCompleta(o), false);
});

test("orden sin líneas de artículo no está completa ni da NaN", () => {
  const o = orden([linea({ id: "f", tipo: "cargo", cantidad: 1 })]);
  assert.equal(ordenRecibidoPct(o), 0);
  assert.equal(ordenEstaCompleta(o), false);
});

// --- importes ---------------------------------------------------------------
test("el importe de línea aplica el descuento", () => {
  assert.equal(ordenLineaImporte(linea({ id: "a", cantidad: 10, precioUnitario: 1000 })), 10000);
  assert.equal(ordenLineaImporte(linea({ id: "a", cantidad: 10, precioUnitario: 1000, descuentoPct: 10 })), 9000);
});

test("el subtotal de la orden suma artículos y cargos, sin IVA", () => {
  const o = orden([
    linea({ id: "a", cantidad: 2, precioUnitario: 1000 }),
    linea({ id: "f", tipo: "cargo", cantidad: 1, precioUnitario: 500 }),
  ]);
  assert.equal(ordenSubtotal(o), 2500);
});

// Un cargo NO siempre viene como 1 × monto. CP-005449 (Polycenter) trae
// "Servicio de corte" como 17 × ₡1 121,00 = ₡19 057,00, y así viaja a BC. La
// pantalla de facturar leía el precio unitario y le mostraba a Bodega ₡1 121,00
// contra una factura de ₡19 057,00: ₡17 936 menos de los que iba a pagar.
test("un cargo con cantidad vale cantidad × precio, no el precio unitario", () => {
  const corte = linea({ id: "f", tipo: "cargo", cantidad: 17, precioUnitario: 1121, ivaPct: 13 });
  assert.equal(ordenLineaImporte(corte), 19057);
  const o = orden([linea({ id: "a", cantidad: 2, precioUnitario: 47131.875, ivaPct: 13 }), corte]);
  assert.equal(ordenSubtotal(o), 113320.75);      // 94 263,75 de lámina + 19 057 de corte
});

test("el total con IVA usa la tasa de CADA línea, cargo incluido", () => {
  const o = orden([
    linea({ id: "a", cantidad: 2, precioUnitario: 1000, ivaPct: 13 }),
    linea({ id: "b", cantidad: 1, precioUnitario: 1000, ivaPct: 0 }),   // exento
    linea({ id: "f", tipo: "cargo", cantidad: 1, precioUnitario: 500, ivaPct: 13 }),
  ]);
  assert.equal(ordenIva(o), 325);                 // (2000 + 500) × 13%, el exento no suma
  assert.equal(ordenTotalConIva(o), 3825);        // 3500 de subtotal + 325
});

// El aviso "el total de BC no coincide" se calculaba con un estimado que le daba IVA 0
// al cargo, asi que TODA orden con cargo al 13% acusaba una diferencia falsa — y al lado
// ofrecia el boton que le quita el IVA al pedido en BC. CP-005449: ₡2 477,41 de diferencia
// inventada, exactamente el 13% del "Servicio de corte".
test("el estimado de una orden con cargo incluye el IVA del cargo", () => {
  const o = orden([
    linea({ id: "a", cantidad: 2, precioUnitario: 443264.07, ivaPct: 13 }),   // los 16 articulos de CP-005449
    linea({ id: "f", tipo: "cargo", cantidad: 17, precioUnitario: 1121, ivaPct: 13 }),
  ]);
  assert.equal(Math.round(ordenSubtotal(o) * 100) / 100, 905585.14);
  assert.equal(Math.round(ordenIva(o) * 100) / 100, 117726.07);              // BC cobra este mismo
  assert.equal(Math.round(ordenTotalConIva(o) * 100) / 100, 1023311.21);
  // el IVA del cargo son ₡2 477,41: sin el, el estimado quedaba en ₡1 020 833,80
  assert.equal(Math.round((ordenTotalConIva(o) - 1020833.80) * 100) / 100, 2477.41);
});

test("una importación sin IVA no infla el total", () => {
  const o = orden([linea({ id: "a", cantidad: 1, precioUnitario: 1000, ivaPct: 0 })]);
  assert.equal(ordenIva(o), 0);
  assert.equal(ordenTotalConIva(o), ordenSubtotal(o));
});

test("el cargo se reparte proporcional al importe de cada artículo", () => {
  const ls = [
    linea({ id: "a", cantidad: 1, precioUnitario: 3000 }),
    linea({ id: "b", cantidad: 1, precioUnitario: 1000 }),
    linea({ id: "f", tipo: "cargo", cantidad: 1, precioUnitario: 800 }),
  ];
  const rep = distribuirCargo(800, ls);
  assert.equal(rep["a"], 600);
  assert.equal(rep["b"], 200);
  assert.equal(rep["f"], undefined);          // el cargo no se reparte a sí mismo
  assert.equal(rep["a"] + rep["b"], 800);     // no se pierde ni se inventa plata
});

test("repartir un cargo sin base no explota", () => {
  assert.deepEqual(distribuirCargo(500, [linea({ id: "a", cantidad: 0, precioUnitario: 0 })]), {});
});

// --- saldos de solicitudes --------------------------------------------------
test("el índice de recibido por línea de pedido suma todas las órdenes", () => {
  const o1 = orden([
    linea({ id: "a", pedidoLineaId: "pl1", cantidadRecibida: 3 }),
    linea({ id: "b", cantidadRecibida: 99 }),               // sin pedidoLineaId: no cuenta
  ]);
  const o2 = orden([linea({ id: "c", pedidoLineaId: "pl1", cantidadRecibida: 2 })]);
  const idx = recibidoPorLineaPedido([o1, o2]);
  assert.equal(idx.get("pl1"), 5);
  assert.equal(idx.size, 1);
  // El índice debe coincidir con la función línea-a-línea que reemplaza.
  assert.equal(idx.get("pl1"), recibidoDeLineaPedido([o1, o2], "pl1"));
});

test("pendiente por ordenar nunca es negativo", () => {
  assert.equal(pedidoLineaPendiente({ id: "pl1", articuloId: "a", descripcion: "x", cantidad: 10, unidad: "UND", almacen: "", cantidadOrdenada: 12 }), 0);
  assert.equal(pedidoLineaPendiente({ id: "pl1", articuloId: "a", descripcion: "x", cantidad: 10, unidad: "UND", almacen: "", cantidadOrdenada: 4 }), 6);
});

// --- varios que ya mordieron antes -----------------------------------------
test("CRC se normaliza a vacío (si no, Moneda queda en 'Seleccioná…')", () => {
  assert.equal(monedaApp("CRC"), "");
  assert.equal(monedaApp("crc"), "");
  assert.equal(monedaApp("USD"), "USD");
  assert.equal(monedaApp(undefined), "");
});

test("una fecha solo-día no se corre al día anterior por zona horaria", () => {
  assert.equal(formatDate("2026-07-21"), "21/07/2026");
  assert.equal(formatDate("2026-07-21T00:00:00"), "21/07/2026");
  assert.equal(formatDate(""), "—");
});

test("todayISO usa la fecha LOCAL, no la UTC", () => {
  const d = new Date();
  const esperado = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  assert.equal(todayISO(), esperado);
});

// El caso de Angie: "las que me aprobaron el viernes". Lo que viene de la base es un
// instante en UTC, y el filtro de las tablas compara el texto tal cual — si no se
// pasa a hora de acá, todo lo aprobado después de las 6 p. m. cae en el día siguiente.
test("isoLocal escribe el instante en hora de acá, para que el día sea el que se ve", () => {
  const iso = "2026-09-12T01:00:00.000Z";           // viernes 11 a las 7 p. m. en CR
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  assert.equal(isoLocal(iso), `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`);
  // El día del texto y el día que muestra formatDate tienen que ser el MISMO.
  assert.equal(formatDate(isoLocal(iso)).slice(0, 2), p(d.getDate()));
  // Y ordenar por ese texto sigue siendo ordenar por tiempo.
  assert.ok(isoLocal("2026-09-11T09:00:00.000Z") < isoLocal("2026-09-11T15:00:00.000Z"));
});

test("isoLocal aguanta lo que no es fecha sin inventar una", () => {
  assert.equal(isoLocal(""), "");
  assert.equal(isoLocal("cualquier cosa"), "");
});

test("el próximo número sigue al máximo existente", () => {
  assert.equal(nextNumero("CP", ["CP-000862", "CP-000863"]), "CP-000864");
  assert.equal(nextNumero("CP", []), "CP-000001");
  assert.equal(nextNumero("CP", ["basura"]), "CP-000001");
});

test("una solicitud sabe en qué órdenes de compra entró (y al revés)", () => {
  // El enlace es N:M: PED-1 se repartió en dos órdenes, y CP-2 junta dos solicitudes.
  const p1 = { numero: "PED-1", lineas: [{ id: "l1" }, { id: "l2" }] } as any;
  const p2 = { numero: "PED-2", lineas: [{ id: "l9" }] } as any;
  const ordenes = [
    // Ya está en BC: se muestra su N.º de BC.
    { id: "o1", numero: "CP-000001", bcNumber: "CP-005101", lineas: [{ pedidoNumero: "PED-1" }] },
    // Todavía no está en BC y sin pedidoNumero: se resuelve por el id de la línea de
    // pedido, y se nombra por su estado (nunca un CP- que allá no existe).
    { id: "o2", numero: "CP-000002", lineas: [{ pedidoLineaId: "l2" }, { pedidoLineaId: "l9" }] },
    // Directa: no aporta a ninguna solicitud.
    { id: "o3", numero: "CP-000003", lineas: [{ pedidoNumero: "Manual" }] },
  ] as any[];
  const m = ordenesPorPedido([p1, p2], ordenes);
  assert.deepEqual(m.get("PED-1")?.map((o) => o.numero), ["CP-005101", "Orden en armado"]);
  assert.deepEqual(m.get("PED-2")?.map((o) => o.numero), ["Orden en armado"]);
  assert.equal(m.size, 2);   // la directa no crea entradas
});

test("se ofrecen TODOS los centros de costo, con las bodegas primero", () => {
  const list = [{ codigo: "VN-M.28" }, { codigo: "ALM-GRAL" }, { codigo: "COM-MER" }, { codigo: "alm-sso" }];
  // Nadie se pierde (el material puede entrar a cualquier centro de costo) y las
  // bodegas ALM-* quedan arriba, que es donde se recibe casi siempre.
  assert.deepEqual(almacenesParaRecepcion(list).map((a) => a.codigo), ["ALM-GRAL", "alm-sso", "COM-MER", "VN-M.28"]);
  assert.equal(almacenesParaRecepcion(list).length, list.length);
  assert.equal(esAlmacenFisico("ALM-GRAL"), true);
  assert.equal(esAlmacenFisico("alm-sso"), true);   // no depende de mayúsculas
  assert.equal(esAlmacenFisico("VN-M.28"), false);
});

test("las solicitudes de origen no repiten y las líneas manuales no cuentan", () => {
  const o = orden([
    linea({ id: "a", pedidoNumero: "PED-000118" }),
    linea({ id: "b", pedidoNumero: "PED-000118" }),   // misma solicitud: una sola vez
    linea({ id: "c", pedidoNumero: "Manual" }),        // agregada a mano: no es solicitud
    linea({ id: "d", pedidoNumero: "PED-000119" }),
  ]);
  assert.deepEqual(ordenPedidos(o), ["PED-000118", "PED-000119"]);
  assert.equal(ordenEsDirecta(o), false);
});

test("una orden con solo líneas manuales es directa", () => {
  const o = orden([linea({ id: "a", pedidoNumero: "Manual" }), linea({ id: "b" })]);
  assert.deepEqual(ordenPedidos(o), []);
  assert.equal(ordenEsDirecta(o), true);
});

// --- helpers de pedido / formato -------------------------------------------
const pLinea = (p: Partial<PedidoLinea> & { id: string }): PedidoLinea => ({
  id: p.id, articuloId: p.articuloId ?? "a1", descripcion: p.descripcion ?? "X",
  cantidad: p.cantidad ?? 0, unidad: p.unidad ?? "UND", almacen: p.almacen ?? "",
  cantidadOrdenada: p.cantidadOrdenada ?? 0,
  // Las dos marcas que apagan el pendiente. Iban afuera y había que agregarlas con
  // un spread en cada test ({ ...pLinea(…), devuelta: true }), que es fácil de
  // olvidar y hace que el caso pase por el motivo equivocado.
  devuelta: p.devuelta, cerrada: p.cerrada,
});
const pedido = (lineas: PedidoLinea[], extra: Partial<Pedido> = {}): Pedido => ({
  id: "p1", numero: "PED-000001", tipoSolicitud: "material", solicitante: "Laura",
  fecha: "2026-08-17", estado: "aprobado", prioridad: "normal", lineas, ...extra,
});

test("el % comprado de una solicitud no pasa de 100 aunque se ordene de más", () => {
  const p = pedido([pLinea({ id: "l1", cantidad: 10, cantidadOrdenada: 15 })]);
  assert.equal(pedidoOrdenadoPct(p), 100);
  assert.equal(pedidoCompraBadge(p).label, "100% ordenado");
  assert.equal(pedidoTieneSaldo(p), false);
});

test("solicitud a medio comprar: badge parcial y saldo pendiente", () => {
  const p = pedido([
    pLinea({ id: "l1", cantidad: 10, cantidadOrdenada: 4 }),
    pLinea({ id: "l2", cantidad: 10, cantidadOrdenada: 0 }),
  ]);
  assert.equal(pedidoOrdenadoPct(p), 20);
  assert.equal(pedidoCompraBadge(p).label, "Parcialmente ordenado");
  assert.equal(pedidoTieneSaldo(p), true);
});

test("el destino es la obra, o la máquina si es un repuesto", () => {
  const obra = pedido([], { obraCodigo: "OBRA-001", obraNombre: "Torre Escazú" });
  assert.equal(destinoCodigo(obra), "OBRA-001");
  assert.equal(destinoLabel(obra), "Torre Escazú");
  const rep = pedido([], { tipoSolicitud: "repuesto", maquinaNo: "MAQ-0012", maquinaNombre: "Excavadora" });
  assert.equal(destinoCodigo(rep), "MAQ-0012");
  assert.equal(destinoLabel(rep), "Excavadora");
});

test("pendiente de una línea de orden y línea completa", () => {
  assert.equal(ordenLineaPendiente(linea({ id: "a", cantidad: 10, cantidadRecibida: 4 })), 6);
  assert.equal(ordenLineaPendiente(linea({ id: "a", cantidad: 10, cantidadRecibida: 12 })), 0);
  assert.equal(ordenLineaCompleta(linea({ id: "a", cantidad: 10, cantidadRecibida: 10 })), true);
  assert.equal(ordenLineaCompleta(linea({ id: "a", cantidad: 10, cantidadRecibida: 9.999999999 })), true); // tolerancia
});

test("el último precio al proveedor toma la orden MÁS RECIENTE", () => {
  const vieja: Orden = { ...orden([linea({ id: "a", articuloId: "M1", precioUnitario: 100 })]), id: "o1", fecha: "2026-01-01" };
  const nueva: Orden = { ...orden([linea({ id: "b", articuloId: "M1", precioUnitario: 130 })]), id: "o2", fecha: "2026-08-01" };
  assert.equal(ultimoPrecioProveedor([vieja, nueva], "M1", "p1"), 130);
  assert.equal(ultimoPrecioProveedor([vieja, nueva], "M1", "otro"), null);   // otro proveedor
  assert.equal(ultimoPrecioProveedor([vieja, nueva], "M9", "p1"), null);     // artículo sin historial
});

test("money usa colones por defecto y respeta la moneda de la orden", () => {
  const crc = money(1000);
  assert.ok(crc.includes("\u20a1"), `esperaba el símbolo de colón en ${crc}`);
  assert.ok(/1.?000/.test(crc), `esperaba el monto en ${crc}`);
  assert.ok(money(1000, "USD").includes("USD"));       // es-CR escribe "USD 1 000,00"
  assert.equal(money(NaN), money(0));                  // no imprime "NaN"
  assert.equal(money(undefined as unknown as number), money(0));
});

// --- lo que queda sin recibir al cerrar una orden ----------------------------
// Es la cantidad que se le devuelve a las solicitudes: si se cuenta de más, el
// pedido queda con saldo que no existe; de menos, el material se pierde y hay que
// abrir una solicitud nueva para volver a comprarlo.
test("el resumen de pendiente ignora el flete y las líneas ya completas", () => {
  const o = orden([
    linea({ id: "a", cantidad: 10, cantidadRecibida: 10 }),      // completa: no cuenta
    linea({ id: "b", cantidad: 10, cantidadRecibida: 4 }),       // faltan 6
    linea({ id: "c", cantidad: 5, cantidadRecibida: 0 }),        // faltan 5
    linea({ id: "f", tipo: "cargo", cantidad: 1, cantidadRecibida: 0 }), // flete: no cuenta
  ]);
  assert.deepEqual(ordenPendienteResumen(o), { lineas: 2, unidades: 11 });
});

test("una orden recibida al 100% no tiene nada pendiente que devolver", () => {
  const o = orden([linea({ id: "a", cantidad: 3, cantidadRecibida: 3 })]);
  assert.deepEqual(ordenPendienteResumen(o), { lineas: 0, unidades: 0 });
});

// Recibir de más (pasa cuando el proveedor manda extra) no debe generar un
// pendiente NEGATIVO que le sume saldo fantasma a la solicitud.
test("recibir de más no genera pendiente negativo", () => {
  const o = orden([linea({ id: "a", cantidad: 10, cantidadRecibida: 12 })]);
  assert.deepEqual(ordenPendienteResumen(o), { lineas: 0, unidades: 0 });
});

// --- devolver el saldo a las solicitudes al cerrar ---------------------------
// Es plata y material: si se devuelve de menos, esas unidades no se pueden volver
// a comprar nunca; si se devuelve de más, la solicitud queda con saldo inventado y
// se compra dos veces.
const pedidoCon = (lineas: { id: string; cantidad: number; cantidadOrdenada: number }[]): Pedido => ({
  id: "p1", numero: "PED-000001", tipoSolicitud: "material", obraCodigo: "OB-1", solicitante: "Laura",
  fecha: "2026-07-01", estado: "en_orden", prioridad: "normal",
  lineas: lineas.map((l) => ({ id: l.id, descripcion: "X", cantidad: l.cantidad, unidad: "UND",
    almacen: "ALM-GRAL", cantidadOrdenada: l.cantidadOrdenada })),
} as unknown as Pedido);

test("cerrar devuelve solo lo NO recibido y reabre el saldo de la solicitud", () => {
  const ped = pedidoCon([{ id: "pl1", cantidad: 10, cantidadOrdenada: 10 }]);
  const o = orden([linea({ id: "a", pedidoLineaId: "pl1", cantidad: 10, cantidadRecibida: 4 })]);
  const [r] = devolverPendienteAPedidos([ped], o);
  assert.equal(r.lineas[0].cantidadOrdenada, 4);   // se devolvieron las 6 que no llegaron
  assert.equal(r.estado, "aprobado");              // vuelve a tener saldo por comprar
});

// El caso que rompe un UPDATE...JOIN ingenuo: dos líneas de la MISMA orden contra
// la misma línea de pedido. Hay que sumar los dos pendientes antes de restar.
test("dos líneas de la orden sobre la misma línea de pedido suman al devolver", () => {
  const ped = pedidoCon([{ id: "pl1", cantidad: 20, cantidadOrdenada: 20 }]);
  const o = orden([
    linea({ id: "a", pedidoLineaId: "pl1", cantidad: 10, cantidadRecibida: 2 }),   // faltan 8
    linea({ id: "b", pedidoLineaId: "pl1", cantidad: 10, cantidadRecibida: 3 }),   // faltan 7
  ]);
  const [r] = devolverPendienteAPedidos([ped], o);
  assert.equal(r.lineas[0].cantidadOrdenada, 5);   // 20 − (8 + 7)
});

test("una orden recibida completa no devuelve nada y deja la solicitud en orden", () => {
  const ped = pedidoCon([{ id: "pl1", cantidad: 10, cantidadOrdenada: 10 }]);
  const o = orden([linea({ id: "a", pedidoLineaId: "pl1", cantidad: 10, cantidadRecibida: 10 })]);
  const [r] = devolverPendienteAPedidos([ped], o);
  assert.equal(r.lineas[0].cantidadOrdenada, 10);
  assert.equal(r.estado, "en_orden");
});

test("el flete no devuelve saldo y las líneas sin solicitud no tocan nada", () => {
  const ped = pedidoCon([{ id: "pl1", cantidad: 10, cantidadOrdenada: 10 }]);
  const o = orden([
    linea({ id: "f", tipo: "cargo", pedidoLineaId: "pl1", cantidad: 1, cantidadRecibida: 0 }),
    linea({ id: "libre", cantidad: 5, cantidadRecibida: 0 }),   // compra directa, sin solicitud
  ]);
  const [r] = devolverPendienteAPedidos([ped], o);
  assert.equal(r.lineas[0].cantidadOrdenada, 10);
});

// Datos sucios (se recibió de más, o el saldo ya venía bajo): nunca dejar el
// consumo en negativo, que dispararía saldos fantasma en la solicitud.
test("nunca deja cantidadOrdenada negativa", () => {
  const ped = pedidoCon([{ id: "pl1", cantidad: 10, cantidadOrdenada: 2 }]);
  const o = orden([linea({ id: "a", pedidoLineaId: "pl1", cantidad: 10, cantidadRecibida: 0 })]);
  const [r] = devolverPendienteAPedidos([ped], o);
  assert.equal(r.lineas[0].cantidadOrdenada, 0);
});

// --- nombre del proveedor: nunca un "—" mudo --------------------------------
// Hay órdenes con proveedorNombre en NULL (las editadas antes del fix 8b8a5d3) y
// el catálogo de BC usa GUID como id mientras la orden trae el CÓDIGO: si solo se
// busca por id, la lista muestra "—" y no se sabe de quién es la orden.
const catalogo = [{ id: "guid-1", code: "PROV-000002", nombre: "3-101-054264 S.A." }];

test("usa el nombre guardado cuando está", () => {
  assert.equal(proveedorLabel({ proveedorNombre: "EPA", proveedorNo: "PROV-000522", proveedorId: "PROV-000522" }, catalogo), "EPA");
});

test("sin nombre lo resuelve por código contra el catálogo (no por id)", () => {
  assert.equal(
    proveedorLabel({ proveedorNombre: undefined, proveedorNo: "PROV-000002", proveedorId: "PROV-000002" }, catalogo),
    "3-101-054264 S.A.",
  );
});

test("sin catálogo cae al código, no a un guión", () => {
  assert.equal(proveedorLabel({ proveedorNombre: "", proveedorNo: "PROV-001023", proveedorId: "PROV-001023" }), "PROV-001023");
});

test("un nombre en blanco cuenta como ausente", () => {
  assert.equal(proveedorLabel({ proveedorNombre: "   ", proveedorNo: "PROV-000002", proveedorId: "PROV-000002" }, catalogo), "3-101-054264 S.A.");
});

test("sin nada devuelve el guión", () => {
  assert.equal(proveedorLabel({ proveedorNombre: undefined, proveedorNo: undefined, proveedorId: "" }), "—");
});

// ---- El N.º que se muestra: el de BC, o un rótulo que no se confunda con él ----
// El caso real (24 ago 2026): la app numera con MAX+1 sobre su propia tabla usando
// el MISMO prefijo CP- y los mismos 6 dígitos que la serie C PED de BC. En pantalla
// "CP-000037" (interno) y "CP-005156" (BC) se leían igual, y el interno no existe
// en Business Central.

test("numeroOrden: con N.º de BC gana el de BC", () => {
  assert.equal(numeroOrden({ numero: "CP-000037", bcNumber: "CP-005156" }), "CP-005156");
});

test("numeroOrden: sin N.º de BC NO se muestra algo que parezca de BC", () => {
  const r = numeroOrden({ numero: "CP-000037" });
  // Ni el N.º de BC (no hay) ni el consecutivo interno de la app: ese número no
  // existe en Business Central y quien lo buscaba allá no lo encontraba.
  assert.equal(r, "Orden en armado");
  assert.doesNotMatch(r, /\d/);
  assert.ok(!/^CP-/.test(r), "no puede empezar con CP-");
});

test("numeroOrden: bcNumber vacío o en blanco cuenta como sin BC", () => {
  assert.equal(numeroOrden({ numero: "CP-000037", bcNumber: "" }), "Orden en armado");
});

test("etiquetaInterna: quita el prefijo y los ceros de relleno", () => {
  assert.equal(etiquetaInterna("CP-000001"), "Interno 1");
  assert.equal(etiquetaInterna("CP-000862"), "Interno 862");
  assert.equal(etiquetaInterna("cp-000037"), "Interno 37");
});

test("etiquetaInterna: un formato desconocido se devuelve tal cual", () => {
  // Datos migrados o de otra serie: adivinar sería peor que mostrarlos.
  assert.equal(etiquetaInterna("OC-2024-88"), "OC-2024-88");
  assert.equal(etiquetaInterna(""), "—");
});

test("tieneBc: distingue la orden que ya existe en BC", () => {
  assert.equal(tieneBc({ bcNumber: "CP-005156" }), true);
  assert.equal(tieneBc({ bcNumber: "  " }), false);
  assert.equal(tieneBc({}), false);
});

// ---- consumo directo: lo marca la TAREA, no la obra ---------------------------
// Un pedido de material SIEMPRE dice para qué obra es; solo el de consumo directo
// (CD) trae actividad. Mirar la obra sola metía en la orden un Job No. sin tarea y
// BC no podía lanzar el pedido.
test("esConsumoDirecto: la tarea es la que manda", () => {
  assert.equal(esConsumoDirecto({ taskNo: "2.2" }), true);
  assert.equal(esConsumoDirecto({ taskNo: "" }), false);
  assert.equal(esConsumoDirecto({ taskNo: "  " }), false);
  assert.equal(esConsumoDirecto({}), false);
});

test("obraParaOrden: sin tarea la obra NO viaja a la orden", () => {
  assert.equal(obraParaOrden({ proyecto: "VN-L.20", taskNo: "2.2" }), "VN-L.20");
  assert.equal(obraParaOrden({ proyecto: "F-MAD-NUE" }), "");
  assert.equal(obraParaOrden({}), "");
});

// LA CASA: lo que se MUESTRA, que no es lo mismo que lo que viaja a BC. La línea de
// arriba (F-MAD-NUE sin tarea) no lleva Job No. y aun así hay que decir para qué obra
// se pidió — si no, Proveeduría arma la orden sin saber a qué casa va el material.
test("obraDeLinea: la casa se ve aunque la obra no viaje a BC", () => {
  const mat = { tipoSolicitud: "material" as const, obraCodigo: "VN-K.21" };
  // Sin tarea: obraParaOrden la tapa, obraDeLinea la muestra.
  assert.equal(obraDeLinea(mat, { proyecto: "VN-K.21" }), "VN-K.21");
  assert.equal(obraDeLinea(mat, { proyecto: "VN-L.20" }), "VN-L.20"); // manda la de la línea
  // Línea vieja sin obra propia: cae al encabezado de la solicitud.
  assert.equal(obraDeLinea(mat, {}), "VN-K.21");
  // "(varias)" es el rótulo que pone Producción cuando el pedido toca varias obras.
  assert.equal(obraDeLinea({ tipoSolicitud: "material", obraCodigo: "(varias)" }, {}), "");
  // En stock y repuesto el encabezado NO guarda una obra: en stock guarda el ALMACÉN.
  assert.equal(obraDeLinea({ tipoSolicitud: "stock", obraCodigo: "ALM-GRAL" }, {}), "");
  assert.equal(obraDeLinea({ tipoSolicitud: "repuesto", obraCodigo: "MAQ-0012" }, {}), "");
  // Pero si la línea SÍ trae obra, se respeta sea cual sea el tipo.
  assert.equal(obraDeLinea({ tipoSolicitud: "stock", obraCodigo: "ALM-GRAL" }, { proyecto: "VN-K.21" }), "VN-K.21");
});

// ---- ALM o CD: el tag del pedido ----------------------------------------------
// Es lo que Ingeniería elige con el botón "Destino del material" y lo que Proveeduría
// necesita ver de un vistazo: lo de almacén lo recibe Bodega y sube el stock; lo de
// consumo directo se carga contra la obra. No hay columna en la base, se deriva de la
// tarea — igual que lo hace la app de Producción.
const ln = (taskNo?: string, almacen = "") => ({ taskNo, almacen } as any);

test("claseDestinoSolicitud: sin tarea en ninguna línea es de almacén", () => {
  assert.equal(claseDestinoSolicitud({ lineas: [ln(), ln(undefined, "ALM-GRAL")] }), "almacen");
});

test("claseDestinoSolicitud: con tarea en todas es consumo directo", () => {
  assert.equal(claseDestinoSolicitud({ lineas: [ln("2.2"), ln("3.1")] }), "directo");
});

test("claseDestinoSolicitud: una de cada una es mixta, y se dice", () => {
  // El botón de Ingeniería es por pedido, pero el dato vive por línea. Si alguna vez
  // llegan las dos clases juntas, escoger una sería mentir a medias.
  assert.equal(claseDestinoSolicitud({ lineas: [ln("2.2"), ln()] }), "mixta");
});

test("claseDestinoSolicitud: un pedido sin líneas no revienta", () => {
  assert.equal(claseDestinoSolicitud({ lineas: [] }), "almacen");
});

test("una obra sin tarea NO convierte el pedido en consumo directo", () => {
  // Es el error que costó los pedidos trabados: un pedido para stock igual dice para
  // qué obra es.
  assert.equal(claseDestinoSolicitud({ lineas: [{ proyecto: "VN-L.20", almacen: "ALM-GRAL" } as any] }), "almacen");
});

test("almacenesDeSolicitud: junta los almacenes sin repetir y sin los de consumo", () => {
  const p = { lineas: [ln(undefined, "ALM-GRAL"), ln(undefined, "ALM-GRAL"), ln(undefined, "F-AGREGADO"), ln("2.2", "VN-L.20")] };
  assert.deepEqual(almacenesDeSolicitud(p), ["ALM-GRAL", "F-AGREGADO"]);
});

test("destinoSolicitudBadge: cada clase trae su rótulo y su explicación", () => {
  assert.equal(destinoSolicitudBadge("almacen").label, "Almacén");
  assert.equal(destinoSolicitudBadge("directo").label, "Consumo directo");
  assert.equal(destinoSolicitudBadge("mixta").label, "Mixta");
  for (const c of ["almacen", "directo", "mixta"] as const) {
    assert.ok(destinoSolicitudBadge(c).ayuda.length > 20, `${c} sin explicación`);
  }
});

// ---- a dónde fue el material de una factura ------------------------------------
// El stock sube solo con lo que entró al almacén: lo que va contra una obra BC lo
// consume en el mismo movimiento. La factura puede traer las dos cosas.
test("destinoDeRecepcion: separa el consumo de obra de lo que entra al almacén", () => {
  const orden = {
    lineas: [
      { id: "l1", tipo: "articulo", proyecto: "VN-L.20", almacen: "VN-L.20" },
      { id: "l2", tipo: "articulo", almacen: "ALM-GRAL" },
      { id: "l3", tipo: "cargo", almacen: "ALM-GRAL" },      // el flete no es material
      { id: "l4", tipo: "articulo", proyecto: "VN-L.20", almacen: "VN-L.20" },
    ] as any,
  };
  const d = destinoDeRecepcion({ lineas: [
    { ordenLineaId: "l1", cantidadRecibida: 5 },
    { ordenLineaId: "l2", cantidadRecibida: 3 },
    { ordenLineaId: "l3", cantidadRecibida: 1 },
    { ordenLineaId: "l4", cantidadRecibida: 2 },
  ] }, orden);
  assert.deepEqual(d, { obras: ["VN-L.20"], almacenes: ["ALM-GRAL"] });
});

test("destinoDeRecepcion: una línea sin recibir no cuenta", () => {
  const orden = { lineas: [{ id: "l1", tipo: "articulo", almacen: "ALM-GRAL" }] as any };
  assert.deepEqual(destinoDeRecepcion({ lineas: [{ ordenLineaId: "l1", cantidadRecibida: 0 }] }, orden),
    { obras: [], almacenes: [] });
});

// ---- devolución POR LÍNEA al ingeniero ------------------------------------------
// Lo que Proveeduría ya convirtió en orden de compra NO se devuelve: ese material
// ya se le pidió al proveedor y devolverlo dejaría a Ingeniería creyendo que no.
const lineaPed = (p: Partial<PedidoLinea> = {}): PedidoLinea => ({
  id: "pl1", articuloId: "M01-0001", descripcion: "CEMENTO", cantidad: 10, unidad: "UND",
  almacen: "ALM-GRAL", cantidadOrdenada: 0, ...p,
});

test("puedeDevolverLinea: solo lo que no tiene orden y no está devuelto", () => {
  assert.equal(puedeDevolverLinea(lineaPed()), true);
  assert.equal(puedeDevolverLinea(lineaPed({ cantidadOrdenada: 4 })), false);
  assert.equal(puedeDevolverLinea(lineaPed({ devuelta: true })), false);
});

test("motivoNoDevolver: dice por qué la casilla está apagada", () => {
  assert.equal(motivoNoDevolver(lineaPed()), "");
  assert.match(motivoNoDevolver(lineaPed({ cantidadOrdenada: 1 })), /orden de compra/);
  assert.match(motivoNoDevolver(lineaPed({ devuelta: true })), /devuelta/);
});

// La línea devuelta queda BLOQUEADA: sin pendiente, desaparece de "materiales por
// línea", de "+ De solicitudes" y del saldo del pedido.
test("una línea devuelta no tiene pendiente aunque le sobre cantidad", () => {
  assert.equal(pedidoLineaPendiente(lineaPed({ cantidad: 10, cantidadOrdenada: 0 })), 10);
  assert.equal(pedidoLineaPendiente(lineaPed({ cantidad: 10, cantidadOrdenada: 0, devuelta: true })), 0);
});

// ---- qué orden se llevó una línea de la solicitud -------------------------------
// "No se puede devolver" a secas manda a Proveeduría a abrir orden por orden. El
// mensaje tiene que nombrar la orden y, si todavía es un borrador, decir cómo
// soltar el material.
const ordenConLinea = (p: Partial<Orden> & { id: string }, pedidoLineaId: string, cantidad = 5): Orden => ({
  id: p.id, numero: p.numero ?? `CP-00000${p.id}`, proveedorId: "PROV-1", fecha: "2026-08-25",
  currencyCode: "", estado: p.estado ?? "abierto", versionesArchivadas: 0, bcNumber: p.bcNumber,
  lineas: [{
    id: `ol-${p.id}`, tipo: "articulo", articuloId: "M01", descripcion: "PERLING", cantidad,
    unidad: "UND", almacen: "ALM-GRAL", precioUnitario: 100, ivaPct: 13,
    cantidadRecibida: 0, cantidadFacturada: 0, pedidoLineaId,
  }],
});

test("ordenesDeLineaPedido: encuentra las órdenes por pedidoLineaId y suma la cantidad", () => {
  const ords = [ordenConLinea({ id: "1" }, "pl9", 5), ordenConLinea({ id: "2" }, "otra", 3), ordenConLinea({ id: "3", bcNumber: "CP-005192", estado: "pendiente_aprobacion" }, "pl9", 2)];
  const r = ordenesDeLineaPedido(ords, "pl9");
  assert.equal(r.length, 2);
  assert.equal(r[0].cantidad, 5);
  assert.equal(r[0].enBc, false);
  assert.equal(r[1].etiqueta, "CP-005192");   // con N.º de BC se muestra ese, no el interno
  assert.equal(r[1].enBc, true);
});

// Una solicitud repartida entre proveedores: una orden por grupo de líneas. El
// reparto cuenta cuántos materiales se llevó cada orden y cuántos faltan.
test("repartoDeSolicitud: una fila por orden con su proveedor, y lo que falta por ordenar", () => {
  const conProv = (o: Orden, nombre: string): Orden => ({ ...o, proveedorNombre: nombre });
  const a = conProv(ordenConLinea({ id: "10", bcNumber: "CP-000010" }, "pl1", 10), "PROVEEDOR UNO");
  // La orden 10 también se lleva la segunda línea.
  a.lineas.push({ ...a.lineas[0], id: "ol-10b", pedidoLineaId: "pl2", cantidad: 4 });
  const b = conProv(ordenConLinea({ id: "9", bcNumber: "CP-000009", estado: "lanzado" }, "pl3", 2), "PROVEEDOR DOS");
  const ajena = ordenConLinea({ id: "11" }, "de-otra-solicitud", 1);
  const pedido = { lineas: [
    lineaPed({ id: "pl1", cantidad: 10, cantidadOrdenada: 10 }),
    lineaPed({ id: "pl2", cantidad: 4, cantidadOrdenada: 4 }),
    lineaPed({ id: "pl3", cantidad: 5, cantidadOrdenada: 2 }),   // partida: quedan 3
    lineaPed({ id: "pl4", cantidad: 8, cantidadOrdenada: 0 }),
  ] };
  const r = repartoDeSolicitud([a, b, ajena], pedido);
  assert.deepEqual(r.ordenes.map((o) => [o.etiqueta, o.proveedor, o.materiales]), [
    ["CP-000009", "PROVEEDOR DOS", 1],
    ["CP-000010", "PROVEEDOR UNO", 2],
  ]);
  assert.equal(r.sinOrdenar, 2);   // pl3 (le quedan 3) y pl4
  assert.deepEqual(repartoDeSolicitud([], { lineas: [lineaPed()] }), { ordenes: [], sinOrdenar: 1 });
});

test("ordenEsBorradorDescartable: solo abierta/rechazada y sin N.º de BC", () => {
  assert.equal(ordenEsBorradorDescartable({ estado: "abierto" }), true);
  assert.equal(ordenEsBorradorDescartable({ estado: "rechazado" }), true);
  assert.equal(ordenEsBorradorDescartable({ estado: "abierto", bcNumber: "CP-005192" }), false);
  assert.equal(ordenEsBorradorDescartable({ estado: "lanzado" }), false);
});

test("motivoNoDevolver: si la retiene un borrador, dice cómo liberarla", () => {
  const l = lineaPed({ id: "pl9", cantidadOrdenada: 5 });
  const soloBorrador = motivoNoDevolver(l, [ordenConLinea({ id: "1", numero: "CP-000070" }, "pl9")]);
  assert.match(soloBorrador, /una orden en armado/);
  assert.doesNotMatch(soloBorrador, /CP-|Interno/);
  assert.match(soloBorrador, /descartá/i);
  // Con una orden que YA está en BC no hay atajo: se nombra y punto.
  const enBc = motivoNoDevolver(l, [ordenConLinea({ id: "2", bcNumber: "CP-005192", estado: "lanzado" }, "pl9")]);
  assert.match(enBc, /CP-005192/);
  assert.doesNotMatch(enBc, /descartá/i);
});

// El caso que abrió esto (CP-005154, rechazada por "Falta variante"): la línea ya
// estaba en una orden que vive en BC, así que no se podía devolver (con orden hecha,
// no se devuelve) ni descartar la orden (ya está en BC). La única salida era que
// Proveeduría eligiera la variante, que es justo lo que no le toca.
test("devolver desde la orden: solo material de solicitud, sin recibir ni facturar", () => {
  const base = { id: "ol1", tipo: "articulo" as const, pedidoLineaId: "pl1" };
  assert.equal(puedeDevolverLineaOrden(linea(base)), true);
  assert.equal(motivoNoDevolverLineaOrden(linea(base)), "");
  // Un cargo (flete) no se le devuelve a nadie.
  assert.match(motivoNoDevolverLineaOrden(linea({ ...base, tipo: "cargo" })), /cargo/);
  // Línea agregada a mano: no hay solicitud de origen.
  assert.match(motivoNoDevolverLineaOrden(linea({ id: "ol2", tipo: "articulo" })), /a mano/);
  // Con material recibido o facturado ya no vuelve.
  assert.match(motivoNoDevolverLineaOrden(linea({ ...base, cantidadRecibida: 2 })), /recibido/);
  assert.match(motivoNoDevolverLineaOrden(linea({ ...base, cantidadFacturada: 2 })), /facturada/);
});

test("devolver desde la orden: solo mientras la orden se pueda editar", () => {
  assert.equal(ordenAdmiteDevolucion({ estado: "abierto" }), true);
  assert.equal(ordenAdmiteDevolucion({ estado: "rechazado" }), true);
  assert.equal(ordenAdmiteDevolucion({ estado: "pendiente_aprobacion" }), false);
  assert.equal(ordenAdmiteDevolucion({ estado: "lanzado" }), false);
  assert.equal(ordenAdmiteDevolucion({ estado: "completado" }), false);
});

test("ordenQuedaSinMaterial: el flete no cuenta como material que quede", () => {
  const o = { ...orden([
    linea({ id: "a", tipo: "articulo", pedidoLineaId: "p1" }),
    linea({ id: "b", tipo: "articulo", pedidoLineaId: "p2" }),
    linea({ id: "f", tipo: "cargo" }),
  ]) };
  assert.equal(ordenQuedaSinMaterial(o, ["a"]), false);
  // Si se van las dos de material, lo único que queda es el flete: la orden se
  // descarta (una orden sin artículos no se puede guardar ni enviar).
  assert.equal(ordenQuedaSinMaterial(o, ["a", "b"]), true);
});

test("motivoNoDevolver: una orden Rechazada que ya está en BC manda a devolver desde la orden", () => {
  const l = lineaPed({ id: "pl9", cantidadOrdenada: 5 });
  const m = motivoNoDevolver(l, [ordenConLinea({ id: "3", bcNumber: "CP-005154", estado: "rechazado" }, "pl9")]);
  assert.match(m, /CP-005154/);
  assert.match(m, /devolvela desde la orden/i);
  assert.doesNotMatch(m, /descartá/i);
});

test("motivoNoDevolver: una orden cerrada no tapa el consejo del borrador", () => {
  const l = lineaPed({ id: "pl9", cantidadOrdenada: 5 });
  const m = motivoNoDevolver(l, [
    ordenConLinea({ id: "9", numero: "CP-000009", estado: "completado" }, "pl9"),
    ordenConLinea({ id: "1", numero: "CP-000070" }, "pl9"),
  ]);
  assert.match(m, /descartá/i);
  assert.match(m, /una orden en armado/);
});

test("motivoNoDevolver: dos borradores se cuentan, no se listan dos veces igual", () => {
  // Sin N.º de BC las dos órdenes se llaman igual ("Orden en armado"), así que
  // listarlas daría "Orden en armado, Orden en armado" y no diría nada.
  const l = lineaPed({ id: "pl9", cantidadOrdenada: 8 });
  const m = motivoNoDevolver(l, [
    ordenConLinea({ id: "1", numero: "CP-000070" }, "pl9"),
    ordenConLinea({ id: "2", numero: "CP-000071" }, "pl9"),
  ]);
  assert.match(m, /2 órdenes en armado/);
  assert.match(m, /descartá/i);
});

test("motivoNoDevolver: mezcla de una en BC y un borrador nombra las dos cosas", () => {
  const l = lineaPed({ id: "pl9", cantidadOrdenada: 8 });
  const m = motivoNoDevolver(l, [
    ordenConLinea({ id: "1", bcNumber: "CP-005192", estado: "abierto" }, "pl9"),
    ordenConLinea({ id: "2", numero: "CP-000071" }, "pl9"),
  ]);
  assert.match(m, /CP-005192/);
  assert.match(m, /una orden en armado/);
});

test("motivoNoDevolver: sin la lista de órdenes sigue dando el motivo corto", () => {
  assert.equal(motivoNoDevolver(lineaPed({ cantidadOrdenada: 3 })), "ya tiene orden de compra");
});

// ---- el motivo de la devolución NO puede salir en el PDF del proveedor ----------
// `notaCreador` hace doble oficio (comentario del ingeniero + motivo de la
// devolución, que es como lo ven las dos apps). El PDF de cotización imprime ese
// campo como "Observaciones": sin recortar, el proveedor recibía el motivo interno.
test("observacionesParaProveedor: recorta el prefijo de la devolución", () => {
  assert.equal(
    observacionesParaProveedor("↩ Devuelta(s): CEMENTO 50KG — pidió de más · Tapia prefabricada Central AD"),
    "Tapia prefabricada Central AD",
  );
  assert.equal(observacionesParaProveedor("↩ Devuelto: no hay presupuesto"), "");
  assert.equal(observacionesParaProveedor("Tapia prefabricada Central AD"), "Tapia prefabricada Central AD");
  assert.equal(observacionesParaProveedor(undefined), "");
});

// La bandeja de Devoluciones muestra el motivo, ya sea el pedido entero o solo
// algunas líneas (mismo `notaCreador`, dos formatos distintos escritos por repo.ts).
test("motivoDevolucion: entiende el pedido entero y la devolución por línea", () => {
  assert.equal(motivoDevolucion("↩ Devuelto: no hay presupuesto"), "no hay presupuesto");
  assert.equal(
    motivoDevolucion("↩ Devuelta(s): PERLING 2X4X1.8MM H.G — cambiar código de material · nota vieja"),
    "cambiar código de material",
  );
  assert.equal(motivoDevolucion("Tapia prefabricada Central AD"), "Tapia prefabricada Central AD");
  assert.equal(motivoDevolucion(undefined), "—");
});

// El bug real: una solicitud con SOLO algunas líneas devueltas (las otras ya
// tenían orden) se quedaba afuera de Devoluciones porque solo se miraba
// `pedido.estado`. Tiene que aparecer igual que si se hubiera devuelto entera.
test("devolucionesDeRol: una solicitud con una línea devuelta aparece aunque el pedido siga su curso", () => {
  const conLineaDevuelta = pedido([{ ...pLinea({ id: "l1" }), devuelta: true }, pLinea({ id: "l2", cantidadOrdenada: 10 })], { estado: "aprobado" });
  const sinDevolver = pedido([pLinea({ id: "l1" })], { estado: "aprobado", id: "p2" });
  const { esperando, corregidas } = devolucionesDeRol("proveeduria", [conLineaDevuelta, sinDevolver], []);
  assert.deepEqual(esperando.map((p) => p.id), ["p1"]);
  assert.deepEqual(corregidas.map((p) => p.id), []);
  // Otro rol (facturación, aprobación) no gestiona devoluciones de solicitudes.
  assert.deepEqual(devolucionesDeRol("facturacion", [conLineaDevuelta], []).esperando, []);
});

// El caso que motivó todo esto (PED-000023, 1 sep 2026): Proveeduría devolvió una
// línea, el ingeniero la corrigió desde la app de Producción y la solicitud se
// esfumó de la bandeja — nadie avisó de que ya estaba lista para ordenar.
const devolucion = { fecha: "2026-08-26T16:39:00.000Z", motivo: "Cambiar código de material", lineas: "PERLING 2X4X1.8MM H.G" };

// El bug que se fue a producción: el filtro SQL buscaba '%devol%' y "devuelto" NO
// lo contiene (dice "devu-elto"), que es justo el tipo que escribe esta app. La
// bandeja salía vacía con la devolución sentada en la tabla.
test("esTipoDevolucion: reconoce devuelto/devuelta/devolución, no cualquier movimiento", () => {
  assert.equal(esTipoDevolucion("devuelto"), true);
  assert.equal(esTipoDevolucion("devuelta"), true);
  assert.equal(esTipoDevolucion("Devueltas"), true);
  assert.equal(esTipoDevolucion("devolución"), true);
  assert.equal(esTipoDevolucion("devolver"), true);
  assert.equal(esTipoDevolucion("aprobado"), false);
  assert.equal(esTipoDevolucion("recepcion_parcial"), false);
  assert.equal(esTipoDevolucion(undefined), false);
});

test("esTipoEdicion: reconoce editado/edición/modificado", () => {
  assert.equal(esTipoEdicion("editado"), true);
  assert.equal(esTipoEdicion("Edición"), true);
  assert.equal(esTipoEdicion("modificado"), true);
  assert.equal(esTipoEdicion("creado"), false);
  assert.equal(esTipoEdicion("devuelto"), false);
  assert.equal(esTipoEdicion(undefined), false);
});

test("estadoDeDevolucion: esperando mientras la línea siga marcada, corregida cuando ya no", () => {
  const marcada = pedido([{ ...pLinea({ id: "l1" }), devuelta: true }], { devolucion });
  assert.equal(estadoDeDevolucion(marcada), "esperando");

  // El ingeniero corrigió: la app de Producción le quita la marca a la línea. Lo
  // único que queda es el movimiento de la bitácora, y por eso se sabe que HUBO
  // devolución (antes, acá ya no había nada que distinguirla de una normal).
  const corregida = pedido([pLinea({ id: "l1", cantidad: 25 })], { devolucion });
  assert.equal(estadoDeDevolucion(corregida), "corregida");

  // Una solicitud que nunca se devolvió no es ninguna de las dos.
  assert.equal(estadoDeDevolucion(pedido([pLinea({ id: "l1" })])), null);
  // Y una corregida que YA se ordenó sale de la bandeja: es la condición de salida,
  // sin ella el punto rojo del menú se quedaba prendido para siempre.
  const yaOrdenada = pedido([pLinea({ id: "l1", cantidad: 25, cantidadOrdenada: 25 })], { devolucion });
  assert.equal(estadoDeDevolucion(yaOrdenada), null);
  // Pedido devuelto COMPLETO: sigue esperando aunque no haya marca por línea.
  assert.equal(estadoDeDevolucion(pedido([pLinea({ id: "l1" })], { estado: "devuelto", devolucion })), "esperando");
});

test("devolucionesPendientes: el punto rojo cuenta lo accionable (corregidas + órdenes rechazadas)", () => {
  const esperandoP = pedido([{ ...pLinea({ id: "l1" }), devuelta: true }], { id: "p1", devolucion });
  const corregidaP = pedido([pLinea({ id: "l1", cantidad: 25 })], { id: "p2", devolucion });
  const rechazada = { ...orden([linea({ id: "o1" })]), estado: "rechazado" as const };

  // Lo que espera al ingeniero NO cuenta: no hay nada que hacer con eso y dejaba el
  // menú con un número que no se podía bajar.
  assert.equal(devolucionesPendientes("proveeduria", [esperandoP], []), 0);
  assert.equal(devolucionesPendientes("proveeduria", [esperandoP, corregidaP], []), 1);
  assert.equal(devolucionesPendientes("proveeduria", [esperandoP, corregidaP], [rechazada]), 2);
  // Los otros roles no gestionan devoluciones de solicitudes: contabilidad no ve
  // ninguna, y facturación solo las órdenes rechazadas.
  assert.equal(devolucionesPendientes("contabilidad", [corregidaP], [rechazada]), 0);
  assert.equal(devolucionesPendientes("facturacion", [corregidaP], [rechazada]), 1);
});

test("correccionDeSolicitud: dice quién y cuándo si la bitácora lo tiene, y no inventa si no", () => {
  const conEdicion = pedido([pLinea({ id: "l1" })], {
    devolucion: { ...devolucion, corregida: { fecha: "2026-09-01T15:23:00.000Z", usuario: "Ana Beatriz Gomez Viquez", rol: "ingenieria" } },
  });
  assert.equal(correccionDeSolicitud(conEdicion).quien, "Ana Beatriz Gomez Viquez");
  assert.match(correccionDeSolicitud(conEdicion).fecha, /^2026-09-01/);
  // Sin la edición en el log igual se sabe que está corregida (por la marca de la
  // línea), pero la fecha no se inventa.
  const sinEdicion = pedido([pLinea({ id: "l1" })], { devolucion });
  assert.equal(correccionDeSolicitud(sinEdicion).fecha, "");
  assert.equal(correccionDeSolicitud(sinEdicion).quien, "");
});

// El fallback "si no hay pendiente, cotizá todo" no puede resucitar lo devuelto.
test("lineasACotizar: sin pendiente cotiza el resto, nunca lo devuelto", () => {
  const ped = {
    id: "p1", numero: "PED-000123", tipoSolicitud: "material" as const, solicitante: "Laura",
    fecha: "2026-08-25", estado: "aprobado" as const, prioridad: "normal" as const,
    lineas: [
      lineaPed({ id: "a", cantidad: 5, cantidadOrdenada: 5 }),
      lineaPed({ id: "b", cantidad: 7, cantidadOrdenada: 0, devuelta: true }),
    ],
  };
  const r = lineasACotizar(ped);
  assert.equal(r.length, 1);
  assert.equal(r[0].linea.id, "a");
});

// ── Devolver el material corregido a LA MISMA orden ───────────────────────────
// Proveeduría devuelve al ingeniero el material de una orden que ya vive en BC; el
// ingeniero lo corrige; ese material tiene que volver a ESA orden (mismo pedido en
// BC), no a una nueva.

test("ordenDeDetalleDevolucion: saca la orden del detalle que escribe la devolución", () => {
  // El texto real que arma `devolverLineasDeOrden` (lib/repo.ts).
  const detalle = "Devuelta(s) 1 línea(s): ROLLO SARAN NEGRO · Devuelta desde la orden CP-005337 · Motivo: La confusión de almacén y liquidación directa";
  assert.equal(ordenDeDetalleDevolucion(detalle), "CP-005337");
});

test("ordenDeDetalleDevolucion: una devolución hecha desde la SOLICITUD no trae orden", () => {
  // Ahí el material no lo tenía ninguna orden, así que no hay a dónde volver.
  assert.equal(ordenDeDetalleDevolucion("Devuelta(s) 2 línea(s): ARENA; CEMENTO · Motivo: no se ocupa"), undefined);
  assert.equal(ordenDeDetalleDevolucion(""), undefined);
});

test("ordenDeDetalleDevolucion: también con el rótulo interno, no solo con el N.º de BC", () => {
  assert.equal(ordenDeDetalleDevolucion("Devuelta desde la orden CP-000210 · Motivo: x"), "CP-000210");
});

test("ordenEsperaCorreccion: en BC y sin material = esperando al ingeniero", () => {
  assert.equal(ordenEsperaCorreccion({ bcNumber: "CP-005337", lineas: [] }), true);
  // Con un cargo (flete) suelto sigue sin material: el flete no es material.
  assert.equal(ordenEsperaCorreccion({ bcNumber: "CP-005337", lineas: [{ tipo: "cargo" } as OrdenLinea] }), true);
});

test("ordenEsperaCorreccion: con material, o sin N.º de BC, NO espera nada", () => {
  assert.equal(ordenEsperaCorreccion({ bcNumber: "CP-005337", lineas: [{ tipo: "articulo" } as OrdenLinea] }), false);
  // Sin N.º de BC una orden sin material no existe: la devolución la descarta.
  assert.equal(ordenEsperaCorreccion({ bcNumber: "", lineas: [] }), false);
  assert.equal(ordenEsperaCorreccion({ lineas: [] }), false);
});

test("ordenDeDevolucion: encuentra la orden por su N.º de BC y por el interno", () => {
  const ords = [ordenConLinea({ id: "1", bcNumber: "CP-005337" }, "pl1"), ordenConLinea({ id: "2", numero: "CP-000210" }, "pl2")];
  assert.equal(ordenDeDevolucion(ords, { devolucion: { fecha: "2026-09-03", orden: "CP-005337" } })?.id, "1");
  assert.equal(ordenDeDevolucion(ords, { devolucion: { fecha: "2026-09-03", orden: " cp-000210 " } })?.id, "2");
});

test("ordenDeDevolucion: null si no hay orden de origen o si ya no está en la app", () => {
  const ords = [ordenConLinea({ id: "1", bcNumber: "CP-005337" }, "pl1")];
  assert.equal(ordenDeDevolucion(ords, { devolucion: { fecha: "2026-09-03" } }), null);
  assert.equal(ordenDeDevolucion(ords, {}), null);
  // Devolución vieja: la orden se había descartado, así que la pantalla muestra el
  // número como texto en vez de un enlace roto.
  assert.equal(ordenDeDevolucion(ords, { devolucion: { fecha: "2026-09-03", orden: "CP-004000" } }), null);
});

// ── Traer de vuelta a la orden el material que el ingeniero corrigió ──────────
const pedDevuelto = (over: Partial<Pedido> = {}, lineas?: PedidoLinea[]): Pedido => ({
  id: "pd", numero: "PED-000132", tipoSolicitud: "material", solicitante: "Ana",
  fecha: "2026-09-01", estado: "aprobado", prioridad: "normal",
  devolucion: { fecha: "2026-09-03T15:00:00Z", orden: "CP-005294", motivo: "almacén" },
  lineas: lineas ?? [lineaPed({ id: "pl1", cantidad: 1, cantidadOrdenada: 0 })],
  ...over,
});
const ordenVacia = { numero: "CP-000172", bcNumber: "CP-005294" };

test("lineasCorregidasDeOrden: trae lo que salió de ESTA orden y sigue pendiente", () => {
  const r = lineasCorregidasDeOrden([pedDevuelto()], ordenVacia);
  assert.equal(r.length, 1);
  assert.equal(r[0].l.id, "pl1");
  assert.equal(r[0].pend, 1);
});

test("lineasCorregidasDeOrden: no trae material de otra orden", () => {
  const otra = pedDevuelto({ devolucion: { fecha: "2026-09-03T15:00:00Z", orden: "CP-009999" } });
  assert.deepEqual(lineasCorregidasDeOrden([otra], ordenVacia), []);
});

test("lineasCorregidasDeOrden: la línea que el ingeniero NO liberó no vuelve…", () => {
  // Sigue marcada devuelta y la solicitud no trae corrección: el material está en
  // manos del ingeniero, no de Proveeduría.
  const p = pedDevuelto({}, [lineaPed({ id: "pl1", cantidad: 1, cantidadOrdenada: 0, devuelta: true })]);
  assert.deepEqual(lineasCorregidasDeOrden([p], ordenVacia), []);
});

test("…pero sí vuelve si el pedido ya trae la corrección del ingeniero", () => {
  // La marca la levanta la app de Producción al corregir. Si allá no la levantan, el
  // material corregido quedaría escondido para siempre: manda la corrección.
  const p = pedDevuelto(
    { devolucion: { fecha: "2026-09-03T15:00:00Z", orden: "CP-005294", corregida: { fecha: "2026-09-03T17:33:00Z" } } },
    [lineaPed({ id: "pl1", cantidad: 1, cantidadOrdenada: 0, devuelta: true })]);
  assert.equal(lineasCorregidasDeOrden([p], ordenVacia).length, 1);
});

test("lineasCorregidasDeOrden: lo que ya se ordenó completo no vuelve", () => {
  const p = pedDevuelto({}, [lineaPed({ id: "pl1", cantidad: 5, cantidadOrdenada: 5 })]);
  assert.deepEqual(lineasCorregidasDeOrden([p], ordenVacia), []);
});

test("lineasCorregidasDeOrden: también matchea por el N.º interno de la orden", () => {
  const p = pedDevuelto({ devolucion: { fecha: "2026-09-03T15:00:00Z", orden: "cp-000172" } });
  assert.equal(lineasCorregidasDeOrden([p], ordenVacia).length, 1);
});

// ── Armar una orden NUEVA con material que otra orden está esperando ──────────
// Seis veces entre oct y nov el material corregido se metió en una orden nueva y la
// vieja quedó vacía con su pedido vivo en BC: el mismo material pedido dos veces.
const ordenEsperando = (over: Partial<Orden> = {}): Orden => ({
  id: "o-vacia", numero: "CP-000001", bcNumber: "CP-000002", proveedorId: "PROV-1",
  fecha: "2026-09-01", currencyCode: "", estado: "rechazado", versionesArchivadas: 0, lineas: [], ...over,
});
// La solicitud corregida que salió de esa orden (mismos datos de prueba que pedDevuelto).
const pedDeLaVacia = (over: Partial<Pedido> = {}) =>
  pedDevuelto({ devolucion: { fecha: "2026-09-03T15:00:00Z", orden: "CP-000002", motivo: "cantidad" }, ...over });

test("ordenesQueEsperanMaterial: el material corregido de una orden vacía la señala", () => {
  const r = ordenesQueEsperanMaterial([ordenEsperando()], [pedDeLaVacia()], ["pl1"]);
  assert.equal(r.length, 1);
  assert.equal(r[0].orden.bcNumber, "CP-000002");
  assert.deepEqual(r[0].materiales, ["CEMENTO"]);
});

test("ordenesQueEsperanMaterial: otra línea u otra solicitud no la señalan", () => {
  assert.deepEqual(ordenesQueEsperanMaterial([ordenEsperando()], [pedDeLaVacia()], ["pl9"]), []);
  const otra = pedDeLaVacia({ devolucion: { fecha: "2026-09-03T15:00:00Z", orden: "CP-000099" } });
  assert.deepEqual(ordenesQueEsperanMaterial([ordenEsperando()], [otra], ["pl1"]), []);
  assert.deepEqual(ordenesQueEsperanMaterial([ordenEsperando()], [pedDeLaVacia()], []), []);
});

test("ordenesQueEsperanMaterial: si la orden siguió con material, armar otra no duplica", () => {
  // Le devolvieron PARTE: el resto siguió y en BC ya no están las líneas devueltas.
  const conMaterial = ordenConLinea({ id: "o2", bcNumber: "CP-000002", estado: "lanzado" }, "pl-otra");
  assert.deepEqual(ordenesQueEsperanMaterial([conMaterial], [pedDeLaVacia()], ["pl1"]), []);
});

test("ordenesQueEsperanMaterial: una orden vacía ya completada o sin N.º de BC no espera nada", () => {
  assert.deepEqual(ordenesQueEsperanMaterial([ordenEsperando({ estado: "completado" })], [pedDeLaVacia()], ["pl1"]), []);
  assert.deepEqual(ordenesQueEsperanMaterial([ordenEsperando({ bcNumber: undefined })], [pedDeLaVacia()], ["pl1"]), []);
});

// ── LOS CUATRO TIPOS DE LÍNEA ────────────────────────────────────────────────
// Con solo dos tipos, `tipo === "articulo"` y `tipo !== "cargo"` daban lo mismo y
// en el código quedaron escritas las dos formas indistintamente. Con cuatro tipos
// la diferencia decide plata: si un recurso no cuenta como "recibible", una compra
// de servicio nunca llega al 100% ni se completa; si cuenta como "material", la app
// le va a buscar existencias en BC a algo que no tiene inventario.
test("esLineaMaterial es SOLO el artículo; esLineaRecibible es todo menos el cargo", () => {
  const tipos: OrdenLinea["tipo"][] = ["articulo", "recurso", "activo_fijo", "cargo"];
  const l = (t: OrdenLinea["tipo"]) => linea({ id: t, tipo: t });
  assert.deepEqual(tipos.map((t) => esLineaMaterial(l(t))), [true, false, false, false]);
  assert.deepEqual(tipos.map((t) => esLineaRecibible(l(t))), [true, true, true, false]);
  assert.deepEqual(tipos.map((t) => esLineaCargo(l(t))), [false, false, false, true]);
});

test("etiquetaTipoLinea usa el vocabulario de BC, y lo desconocido cae en Artículo", () => {
  assert.equal(etiquetaTipoLinea("articulo"), "Artículo");
  assert.equal(etiquetaTipoLinea("recurso"), "Recurso");
  assert.equal(etiquetaTipoLinea("activo_fijo"), "Activo fijo");
  assert.equal(etiquetaTipoLinea("cargo"), "Cargo");
  // Las líneas viejas de SQL pueden traer el campo vacío: eran todas artículos.
  assert.equal(etiquetaTipoLinea(undefined), "Artículo");
});

// El % recibido y el "está completa" se miden sobre lo recibible: una orden de puro
// servicio tiene que poder llegar al 100%.
test("el avance de recepción cuenta el recurso y el activo fijo, no el cargo", () => {
  const o = orden([
    linea({ id: "a", tipo: "recurso", cantidad: 10, cantidadRecibida: 10 }),
    linea({ id: "b", tipo: "activo_fijo", cantidad: 1, cantidadRecibida: 1 }),
    linea({ id: "c", tipo: "cargo", cantidad: 1, cantidadRecibida: 0 }),
  ]);
  assert.equal(ordenRecibidoPct(o), 100);
  assert.equal(ordenEstaCompleta(o), true);
  assert.deepEqual(ordenAvance(o), { recibida: 11, total: 11 });
});

// Una compra directa de puro servicio NO está esperando la corrección de ningún
// ingeniero: con el criterio viejo ("no tiene líneas de artículo") salía marcada así
// y la pantalla no dejaba enviarla a aprobación.
test("ordenEsperaCorreccion: una orden de solo recurso no espera corrección", () => {
  assert.equal(ordenEsperaCorreccion({ bcNumber: "CP-005337", lineas: [linea({ id: "a", tipo: "recurso" })] }), false);
  assert.equal(ordenEsperaCorreccion({ bcNumber: "CP-005337", lineas: [linea({ id: "a", tipo: "activo_fijo" })] }), false);
});

// Al devolverle material al ingeniero, si lo que queda es un servicio la orden
// TODAVÍA tiene qué comprar y no se descarta.
test("ordenQuedaSinMaterial: un recurso que queda mantiene viva la orden", () => {
  const o = orden([
    linea({ id: "a", tipo: "articulo", pedidoLineaId: "pl1" }),
    linea({ id: "b", tipo: "recurso" }),
  ]);
  assert.equal(ordenQuedaSinMaterial(o, ["a"]), false);
});

// Solo el material viene de una solicitud: lo demás no tiene a quién devolvérsele, y
// el motivo tiene que decir qué era (antes decía "es un cargo" para cualquier cosa).
test("motivoNoDevolverLineaOrden nombra el tipo que no se devuelve", () => {
  assert.match(motivoNoDevolverLineaOrden(linea({ id: "a", tipo: "recurso" })), /es un recurso/);
  assert.match(motivoNoDevolverLineaOrden(linea({ id: "b", tipo: "activo_fijo" })), /es un activo fijo/);
  assert.match(motivoNoDevolverLineaOrden(linea({ id: "c", tipo: "cargo" })), /es un cargo/);
  assert.equal(puedeDevolverLineaOrden(linea({ id: "d", tipo: "recurso", pedidoLineaId: "pl1" })), false);
});

// ============================================================================
// CERRAR / ARCHIVAR UNA SOLICITUD
//
// El caso: se ordenó una parte y el resto ya no se compra. Lo que se prueba acá es
// que el saldo dado de baja NO reviva por ninguna puerta — es el modo de fallar que
// no se ve en QA, porque aparece días después y en otra pantalla.
// ============================================================================

test("cerrada: la línea cancelada deja de tener pendiente, la ordenada no se toca", () => {
  const p = pedido([
    pLinea({ id: "l1", cantidad: 80, cantidadOrdenada: 80 }),            // se compró entera
    pLinea({ id: "l2", cantidad: 120, cantidadOrdenada: 0, cerrada: true }),
    pLinea({ id: "l3", cantidad: 25, cantidadOrdenada: 10, cerrada: true }),
  ], { estado: "cerrado" });
  assert.equal(pedidoLineaPendiente(p.lineas[0]), 0);
  assert.equal(pedidoLineaPendiente(p.lineas[1]), 0);   // 120 dadas de baja
  assert.equal(pedidoLineaPendiente(p.lineas[2]), 0);   // las 15 que faltaban, también
  assert.equal(pedidoTieneSaldo(p), false);
});

test("cerrada: el badge dice Archivada y no un avance de compra", () => {
  const p = pedido([pLinea({ id: "l1", cantidad: 10, cantidadOrdenada: 6, cerrada: true })], { estado: "cerrado" });
  // Sin el corte diría "Parcialmente ordenado" en amarillo: prometería que falta comprar.
  assert.equal(pedidoCompraBadge(p).label, "Archivada");
  assert.equal(pedidoBadge("cerrado").label, "Archivada");
});

test("cerrada: sale de la bandeja de Devoluciones y del punto rojo del menú", () => {
  // El escenario de todos los días: se devolvió, el ingeniero corrigió, y después se
  // decidió no comprar el resto. Con saldo vivo se quedaba clavada para siempre.
  const devolucion = { fecha: "2026-09-01T10:00:00.000Z", motivo: "faltaba la variante" };
  const corregida = pedido([pLinea({ id: "l1", cantidad: 10, cantidadOrdenada: 0 })], { devolucion });
  assert.equal(estadoDeDevolucion(corregida), "corregida");
  assert.equal(devolucionesPendientes("proveeduria", [corregida], []), 1);

  const archivada = { ...corregida, estado: "cerrado" as const, lineas: [pLinea({ id: "l1", cantidad: 10, cantidadOrdenada: 0, cerrada: true })] };
  assert.equal(estadoDeDevolucion(archivada), null);
  assert.equal(devolucionesPendientes("proveeduria", [archivada], []), 0);
});

test("cerrada: no se cotiza (el PDF mandaba a cotizar lo que se acababa de dar de baja)", () => {
  // Una archivada se queda sin pendiente, así que caía justo en el fallback que
  // cotiza "todo lo no devuelto" con la cantidad completa.
  const p = pedido([
    pLinea({ id: "l1", cantidad: 10, cantidadOrdenada: 10 }),
    pLinea({ id: "l2", cantidad: 5, cantidadOrdenada: 0, cerrada: true }),
  ], { estado: "cerrado" });
  assert.deepEqual(lineasACotizar(p), []);
});

test("cerrada: cerrar una orden suya NO la des-archiva", () => {
  // Es la puerta de atrás: cerrarOrden(devolverSaldo) le devuelve saldo a la
  // solicitud. El número sube, pero la solicitud tiene que seguir archivada.
  const ped = pedidoCon([{ id: "pl1", cantidad: 10, cantidadOrdenada: 10 }]);
  const archivada = { ...ped, estado: "cerrado" as const };
  const o = orden([linea({ id: "a", pedidoLineaId: "pl1", cantidad: 10, cantidadRecibida: 4 })]);
  const [r] = devolverPendienteAPedidos([archivada], o);
  assert.equal(r.estado, "cerrado");                // sigue archivada
  assert.equal(r.lineas[0].cantidadOrdenada, 4);    // el saldo volvió al número…
  // …pero como la línea sigue cancelada, no reaparece como trabajo pendiente.
  assert.equal(pedidoLineaPendiente({ ...r.lineas[0], cerrada: true }), 0);
});

test("cerrada: el comentario del ingeniero se lee sin el encabezado del cierre", () => {
  const p = pedido([pLinea({ id: "l1", cantidad: 1 })], {
    estado: "cerrado",
    notas: "⛔ Cerrada: Se compró en otro lado · ↩ Devuelto: faltaba la variante · Material para la losa",
  });
  assert.equal(motivoDeCierreSolicitud(p), "Se compró en otro lado");
  assert.equal(comentarioDeSolicitud(p), "Material para la losa");
  // Y el proveedor NO ve ninguno de los dos motivos internos.
  assert.equal(observacionesParaProveedor(p.notas), "Material para la losa");
  // La bandeja de Devoluciones sigue mostrando el motivo de la DEVOLUCIÓN, no el del cierre.
  assert.equal(motivoDevolucion(p.notas), "faltaba la variante");
});

test("una solicitud viva no se ve afectada por nada de esto", () => {
  const p = pedido([pLinea({ id: "l1", cantidad: 10, cantidadOrdenada: 4 })]);
  assert.equal(pedidoLineaPendiente(p.lineas[0]), 6);
  assert.equal(pedidoCompraBadge(p).label, "Parcialmente ordenado");
  assert.equal(motivoDeCierreSolicitud(p), "");
  assert.equal(lineasACotizar(p).length, 1);
});

// ── El cotejo contra BC se vence ─────────────────────────────────────────────
// El "ok" guardado es la foto del momento en que la app escribió, no una vigilancia:
// en CP-000449 quedó ok a las 12:42 p. m. y a las 4:25 p. m. BC ya tenía otros
// precios. Estas pruebas cuidan CUÁNDO vale la pena volver a preguntar.
const ordenChequeo = (o: Partial<Pick<Orden, "estado" | "bcNumber" | "bcCheck">>) =>
  ({ estado: "lanzado", bcNumber: "CP-005579", ...o }) as Pick<Orden, "estado" | "bcNumber" | "bcCheck">;
const AHORA = Date.parse("2026-09-21T15:00:00.000Z");
const haceMin = (m: number) => new Date(AHORA - m * 60_000).toISOString();

test("cotejo vencido: sin pedido en BC no hay nada que cotejar", () => {
  assert.equal(chequeoBcVencido(ordenChequeo({ bcNumber: "" }), AHORA), false);
});

test("cotejo vencido: solo en la ventana donde la respuesta sirve", () => {
  const viejo = { estado: "ok" as const, fecha: haceMin(180) };
  // Abierta: se va a reescribir entera al enviarla a aprobación.
  assert.equal(chequeoBcVencido(ordenChequeo({ estado: "abierto", bcCheck: viejo }), AHORA), false);
  // Completada: el daño ya está hecho; esa la barre Conciliación BC.
  assert.equal(chequeoBcVencido(ordenChequeo({ estado: "completado", bcCheck: viejo }), AHORA), false);
  // Lanzada y esperando aprobación: acá todavía se puede frenar a Bodega.
  assert.equal(chequeoBcVencido(ordenChequeo({ estado: "lanzado", bcCheck: viejo }), AHORA), true);
  assert.equal(chequeoBcVencido(ordenChequeo({ estado: "pendiente_aprobacion", bcCheck: viejo }), AHORA), true);
});

test("cotejo vencido: la foto que falta es la peor de todas", () => {
  assert.equal(chequeoBcVencido(ordenChequeo({ bcCheck: undefined }), AHORA), true);
  assert.equal(chequeoBcVencido(ordenChequeo({ bcCheck: { estado: "ok", fecha: "" } }), AHORA), true);
  assert.equal(chequeoBcVencido(ordenChequeo({ bcCheck: { estado: "ok", fecha: "ayer" } }), AHORA), true);
});

test("cotejo vencido: media hora de frescura, ni un minuto menos", () => {
  assert.equal(chequeoBcVencido(ordenChequeo({ bcCheck: { estado: "ok", fecha: haceMin(5) } }), AHORA), false);
  assert.equal(chequeoBcVencido(ordenChequeo({ bcCheck: { estado: "ok", fecha: haceMin(29) } }), AHORA), false);
  assert.equal(chequeoBcVencido(ordenChequeo({ bcCheck: { estado: "ok", fecha: haceMin(31) } }), AHORA), true);
  assert.equal(CHEQUEO_BC_FRESCO_MS, 30 * 60_000);
});

test("cotejo vencido: un reloj corrido no dispara una consulta por gusto", () => {
  const futuro = new Date(AHORA + 10 * 60_000).toISOString();
  assert.equal(chequeoBcVencido(ordenChequeo({ bcCheck: { estado: "ok", fecha: futuro } }), AHORA), false);
});

test("cotejo vencido: un desalineado viejo también se vuelve a preguntar", () => {
  // Si alguien ya lo arregló en BC, la orden tiene que poder salir del rojo sola.
  assert.equal(chequeoBcVencido(ordenChequeo({ bcCheck: { estado: "desalineado", fecha: haceMin(45) } }), AHORA), true);
});

// ── Monedas: el código de BC no es el ISO ────────────────────────────────────
// En BC el euro se llama "EURO" (así está en /currencies de Production). Ese es el
// que viaja al encabezado del pedido; el ISO "EUR" solo sirve para formatear, y
// confundirlos rompe una cosa distinta en cada punta.
// Intl separa los miles con un espacio que NO es el de la barra espaciadora (es
// angosto y sin salto), así que comparar textos pide normalizarlo antes.
const sinEspacios = (t: string) => t.replace(/\s/g, " ");

test("moneda: el euro viaja como EURO y se formatea como EUR", () => {
  assert.deepEqual(MONEDAS.map((m) => m.value), ["", "USD", "EURO"]);
  assert.equal(monedaIso("EURO"), "EUR");
  assert.equal(monedaIso("euro"), "EUR");
  assert.equal(monedaIso(""), "CRC");
  assert.equal(monedaIso("CRC"), "CRC");
  assert.equal(monedaIso("USD"), "USD");
  // Intl no conoce "EURO": sin la traducción, pintar un importe reventaba la pantalla.
  // (En es-CR la moneda extranjera sale con el código, no con el símbolo: "EUR 2 109,70".)
  assert.equal(sinEspacios(money(2109.7, "EURO")), "EUR 2 109,70");
  assert.equal(monedaApp("EURO"), "EURO");   // y el Select lo encuentra
});

test("moneda: un código que Intl no conozca muestra el número, no una pantalla en blanco", () => {
  // "EUROS" no es un código ISO válido: Intl tira RangeError y sin el respaldo se
  // caía la pantalla entera (que es como se descubrió lo del euro).
  assert.equal(sinEspacios(money(1234.5, "EUROS")), "EUROS 1 234,5");
  // Uno bien formado pero ajeno lo formatea Intl sin quejarse; tampoco se rompe.
  assert.equal(sinEspacios(money(1234.5, "XYZ")), "XYZ 1 234,50");
});


// ---- PRECIO EN CERO -----------------------------------------------------------
// Una orden no se manda a aprobar con material sin precio: no hay monto que aprobar
// y BC no deja lanzar el pedido, así que el "no" le cae al aprobador. Pasó el 6 oct
// 2026 con la orden de PED-000524 (CINTA MALLA 2" en ₡0,00). El freno vive en UNA
// función porque hay tres caminos de envío (armar orden, compra directa y el botón
// del detalle) y antes solo uno de los tres lo tenía.
test("precio: la línea en cero se nombra y la que tiene precio no", () => {
  const ls = [
    linea({ id: "1", descripcion: "CINTA MALLA 2\" ADHESIVA P/GYPSUM", precioUnitario: 0 }),
    linea({ id: "2", descripcion: "PLASTICO NEGRO 4M", precioUnitario: 512 }),
  ];
  assert.deepEqual(lineasSinPrecio(ls), ["CINTA MALLA 2\" ADHESIVA P/GYPSUM"]);
});

test("precio: un campo vacío o con texto NO es precio (Number da 0 y NaN)", () => {
  // Así llegan de las pantallas, donde el precio es un <input> y viaja como texto.
  assert.deepEqual(lineasSinPrecio([{ precio: "", descripcion: "A" }]), ["A"]);
  assert.deepEqual(lineasSinPrecio([{ precio: "abc", descripcion: "B" }]), ["B"]);
  assert.deepEqual(lineasSinPrecio([{ precio: "-5", descripcion: "C" }]), ["C"]);
  assert.deepEqual(lineasSinPrecio([{ precio: "0.01", descripcion: "D" }]), []);
});

test("precio: sirve igual con la línea de la orden y con la fila de la pantalla", () => {
  // OrdenLinea trae `precioUnitario`; las filas de nueva/directa traen `precio`.
  assert.deepEqual(lineasSinPrecio([{ precioUnitario: 0, descripcion: "orden" }]), ["orden"]);
  assert.deepEqual(lineasSinPrecio([{ precio: 0, descripcion: "pantalla" }]), ["pantalla"]);
  assert.deepEqual(lineasSinPrecio([{ precioUnitario: 1200, descripcion: "orden" }]), []);
});

test("precio: sin descripción se nombra con el código, no con 'undefined'", () => {
  assert.deepEqual(lineasSinPrecio([{ precio: 0, itemNo: "M04-0014" }]), ["M04-0014"]);
  assert.deepEqual(lineasSinPrecio([{ precio: 0, articuloId: "M04-0015" }]), ["M04-0015"]);
  assert.deepEqual(lineasSinPrecio([{ precio: 0 }]), ["línea"]);
});

test("precio: sin líneas no hay nada que frenar", () => {
  assert.deepEqual(lineasSinPrecio([]), []);
  assert.deepEqual(lineasSinPrecio(null), []);
  assert.deepEqual(lineasSinPrecio(undefined), []);
});

test("precio: el CARGO en cero también cuenta (un flete de ₡0 no viaja a BC)", () => {
  assert.deepEqual(lineasSinPrecio([{ precio: 0, descripcion: "FLETE / TRANSPORTE" }]), ["FLETE / TRANSPORTE"]);
});

// ── Recibir sin factura: el motivo y el N.º viajan en la nota de la bitácora ──
test("revisión: la nota lleva el N.º y el motivo, y se vuelve a leer igual", () => {
  const nota = componerNotaRevision(" 8600 ", "precio", "cobró ₡2 600 c/u");
  assert.equal(nota, "Factura del proveedor 8600 · Motivo: El precio no coincide con la orden — cobró ₡2 600 c/u");
  // Como queda en la bitácora: con el encabezado que le pone createRecepcion delante.
  assert.deepEqual(leerNotaRevision(`Recepción (factura en revisión) · ${nota}`),
    { facturaProveedor: "8600", motivo: "El precio no coincide con la orden — cobró ₡2 600 c/u" });
});

test("revisión: sin N.º de factura se dice, y 'otro' es solo lo que escribió Bodega", () => {
  const nota = componerNotaRevision("", "otro", "  el proveedor   la manda mañana ");
  assert.equal(nota, "Sin factura del proveedor · Motivo: el proveedor la manda mañana");
  assert.deepEqual(leerNotaRevision(`Recepción (factura en revisión) · ${nota}`), { motivo: "el proveedor la manda mañana" });
});

test("revisión: un '·' en el N.º no rompe la lectura", () => {
  const nota = componerNotaRevision("FE · 001", "sin_factura");
  assert.deepEqual(leerNotaRevision(nota), { facturaProveedor: "FE-001", motivo: "La factura no vino con el material" });
});

test("revisión: las recepciones de antes (sin nota) no inventan motivo", () => {
  assert.equal(leerNotaRevision("Recepción (factura en revisión)"), null);
  assert.equal(leerNotaRevision("Recepción (factura en revisión) · Aviso de cargo: flete"), null);
  assert.equal(leerNotaRevision(undefined), null);
});

test("revisión: sin N.º de factura la recepción está en revisión aunque no traiga la bandera", () => {
  assert.equal(esRecepcionEnRevision({ numeroFactura: "" }), true);
  assert.equal(esRecepcionEnRevision({ numeroFactura: "  " }), true);
  assert.equal(esRecepcionEnRevision({ numeroFactura: "8600" }), false);
  assert.equal(esRecepcionEnRevision({ numeroFactura: "8600", facturaEnRevision: true }), true);
});

test("revisión: el porqué de una recepción sale de SU movimiento 'recibido', no del de otra", () => {
  const mov = (p: Partial<Movimiento>): Movimiento => ({
    id: "x", entidad: "recepcion", idEntidad: "r1", documentoNo: "", tipoMovimiento: "recibido",
    usuario: "bodega1", rol: "facturacion", fecha: "2026-11-03T22:21:00Z", ...p,
  });
  const nota = componerNotaRevision("8600", "precio", "viene más caro");
  const movs = [
    mov({ id: "a", detalle: `${DETALLE_EN_REVISION} · ${nota}` }),
    mov({ id: "b", idEntidad: "r2", detalle: `${DETALLE_EN_REVISION} · ${componerNotaRevision("", "sin_factura")}` }),
    mov({ id: "c", tipoMovimiento: "creado", detalle: "Factura 8600 registrada (venía de revisión)" }),
    mov({ id: "d", entidad: "orden", tipoMovimiento: "recepcion_parcial", detalle: `${DETALLE_EN_REVISION} · ${nota}` }),
  ];
  assert.deepEqual(envioARevisionDe(movs, "r1"), {
    recepcionId: "r1", enviadaEl: "2026-11-03T22:21:00Z", enviadaPor: "bodega1",
    facturaProveedor: "8600", motivo: "El precio no coincide con la orden — viene más caro",
  });
  // La de antes de la confirmación: dice quién y cuándo, sin inventar el motivo.
  const vieja = envioARevisionDe([mov({ detalle: DETALLE_EN_REVISION })], "r1");
  assert.equal(vieja?.enviadaPor, "bodega1");
  assert.equal(vieja?.motivo, undefined);
  assert.equal(envioARevisionDe(movs, "r9"), null);
});

test("revisión: el servidor no acepta una recepción sin factura y sin motivo (pestaña con el código viejo)", () => {
  // Lo que mandaba una pestaña abierta antes del 6 nov: sin nota.
  assert.match(faltaMotivoRevision({ numeroFactura: "", nota: undefined }) ?? "", /falta el motivo/);
  assert.match(faltaMotivoRevision({ numeroFactura: "  " }) ?? "", /Recargá la página/);
  // Una nota que no es de revisión (o vacía) tampoco cuenta como motivo.
  assert.ok(faltaMotivoRevision({ numeroFactura: "", nota: "Aviso de cargo: flete" }));
  assert.ok(faltaMotivoRevision({ numeroFactura: "", nota: componerNotaRevision("8600", "") }));
  // Con la confirmación de Bodega pasa, con y sin N.º del proveedor.
  assert.equal(faltaMotivoRevision({ numeroFactura: "", nota: componerNotaRevision("8600", "precio") }), null);
  assert.equal(faltaMotivoRevision({ numeroFactura: "", nota: componerNotaRevision("", "otro", "vino a nombre de otra empresa") }), null);
  // Con factura no es revisión: no se pide motivo.
  assert.equal(faltaMotivoRevision({ numeroFactura: "8600" }), null);
  assert.equal(faltaMotivoRevision(undefined), null);
});

test("líneas de una recepción: precio de la factura si lo hay, si no el de la orden, con descuento", () => {
  const o = { id: "o", lineas: [
    linea({ id: "l1", precioUnitario: 100, descuentoPct: 10 }),
    linea({ id: "l2", precioUnitario: 50 }),
  ] } as unknown as Orden;
  const rec = { id: "r", ordenId: "o", lineas: [
    { ordenLineaId: "l1", cantidadRecibida: 2 },
    { ordenLineaId: "l2", cantidadRecibida: 3, precioFactura: 40 },
    { ordenLineaId: "ya-no-esta", cantidadRecibida: 1 },
  ] } as unknown as Recepcion;
  const f = lineasDeRecepcion(rec, o);
  assert.deepEqual(f.map((x) => x.importe), [180, 120, 0]);
  assert.equal(f[2].ol, undefined);
});

// Facturar menos de lo recibido: lo facturado se queda, lo demás sigue en revisión.
// Los datos son de prueba (no de una orden real): 3 líneas, una que no viene en la
// factura y una que viene con menos.
const REC_3 = [
  { ordenLineaId: "a", cantidadRecibida: 45 },
  { ordenLineaId: "b", cantidadRecibida: 50, precioFactura: 10 },
  { ordenLineaId: "c", cantidadRecibida: 20 },
];

test("partir recepción: sin cantidades se factura todo (lo de siempre)", () => {
  const p = partirRecepcionPorFactura(REC_3);
  assert.equal(p.error, undefined);
  assert.deepEqual(p.facturadas, REC_3);
  assert.deepEqual(p.quedan, []);
});

test("partir recepción: una línea fuera de la factura y otra con menos pasan a revisión", () => {
  const p = partirRecepcionPorFactura(REC_3, [
    { ordenLineaId: "a", cantidad: 45 },
    { ordenLineaId: "b", cantidad: 0 },
    { ordenLineaId: "c", cantidad: 12.5 },
  ]);
  assert.equal(p.error, undefined);
  assert.deepEqual(p.facturadas, [
    { ordenLineaId: "a", cantidadRecibida: 45 },
    { ordenLineaId: "c", cantidadRecibida: 12.5 },
  ]);
  // El precio de la factura viaja con la línea a la recepción nueva.
  assert.deepEqual(p.quedan, [
    { ordenLineaId: "b", cantidadRecibida: 50, precioFactura: 10 },
    { ordenLineaId: "c", cantidadRecibida: 7.5 },
  ]);
});

test("partir recepción: la línea que no viene en la lista es 0 (no viene en la factura)", () => {
  const p = partirRecepcionPorFactura(REC_3, [{ ordenLineaId: "a", cantidad: 45 }]);
  assert.deepEqual(p.facturadas.map((l) => l.ordenLineaId), ["a"]);
  assert.deepEqual(p.quedan.map((l) => [l.ordenLineaId, l.cantidadRecibida]), [["b", 50], ["c", 20]]);
});

test("partir recepción: nunca acota en silencio — más de lo recibido es error", () => {
  const p = partirRecepcionPorFactura(REC_3, [{ ordenLineaId: "a", cantidad: 60 }]);
  assert.match(p.error ?? "", /trae 60 en la factura y solo se recibieron 45/);
  assert.match(p.error ?? "", /Bodega tiene que recibir la diferencia/);
  assert.deepEqual(p.facturadas, []);
});

test("partir recepción: números raros, líneas ajenas o repetidas, y nada que facturar", () => {
  assert.match(partirRecepcionPorFactura(REC_3, [{ ordenLineaId: "a", cantidad: -1 }]).error ?? "", /no es válida/);
  assert.match(partirRecepcionPorFactura(REC_3, [{ ordenLineaId: "a", cantidad: Number.NaN }]).error ?? "", /no es válida/);
  assert.match(partirRecepcionPorFactura(REC_3, [{ ordenLineaId: "zz", cantidad: 1 }]).error ?? "", /no está en esta recepción/);
  assert.match(partirRecepcionPorFactura(REC_3, [{ ordenLineaId: "a", cantidad: 1 }, { ordenLineaId: "a", cantidad: 2 }]).error ?? "", /misma línea dos veces/);
  assert.match(partirRecepcionPorFactura(REC_3, []).error ?? "", /nada que registrar/);
  assert.match(partirRecepcionPorFactura([...REC_3, { ordenLineaId: "a", cantidadRecibida: 1 }], []).error ?? "", /misma línea dos veces/);
});

test("partir recepción: decimales de 4 cifras sin arrastrar error de coma flotante", () => {
  const p = partirRecepcionPorFactura([{ ordenLineaId: "a", cantidadRecibida: 0.3 }], [{ ordenLineaId: "a", cantidad: 0.1 }]);
  assert.deepEqual(p.quedan, [{ ordenLineaId: "a", cantidadRecibida: 0.2 }]);
});

// Juntar dos recepciones en revisión de la misma orden: la factura trae más de lo que
// tenía una sola (datos de prueba: 45 + 15 de la misma línea, y una línea que solo
// está en la otra recepción).
test("juntar recepciones: la misma línea se suma y la que falta se muda", () => {
  const j = juntarLineasDeRecepcion(REC_3, [
    { ordenLineaId: "a", cantidadRecibida: 15 },
    { ordenLineaId: "d", cantidadRecibida: 3, precioFactura: 7 },
  ]);
  assert.equal(j.error, undefined);
  assert.deepEqual(j.lineas, [
    { ordenLineaId: "a", cantidadRecibida: 60 },
    { ordenLineaId: "b", cantidadRecibida: 50, precioFactura: 10 },
    { ordenLineaId: "c", cantidadRecibida: 20 },
    { ordenLineaId: "d", cantidadRecibida: 3, precioFactura: 7 },
  ]);
  assert.deepEqual(j.sumadas, ["a"]);
  assert.deepEqual(j.mudadas, ["d"]);
  // No toca lo que le pasaron.
  assert.equal(REC_3[0].cantidadRecibida, 45);
  // Ya juntas, la factura de 60 se puede registrar.
  assert.equal(partirRecepcionPorFactura(j.lineas, [{ ordenLineaId: "a", cantidad: 60 }]).error, undefined);
});

test("juntar recepciones: el precio de factura de una sola de las dos se conserva", () => {
  const j = juntarLineasDeRecepcion([{ ordenLineaId: "a", cantidadRecibida: 1 }], [{ ordenLineaId: "a", cantidadRecibida: 2, precioFactura: 9.5 }]);
  assert.deepEqual(j.lineas, [{ ordenLineaId: "a", cantidadRecibida: 3, precioFactura: 9.5 }]);
  const k = juntarLineasDeRecepcion([{ ordenLineaId: "a", cantidadRecibida: 0.1, precioFactura: 9.5 }], [{ ordenLineaId: "a", cantidadRecibida: 0.2, precioFactura: 9.5 }]);
  assert.deepEqual(k.lineas, [{ ordenLineaId: "a", cantidadRecibida: 0.3, precioFactura: 9.5 }]);
});

test("juntar recepciones: precios distintos, líneas repetidas o nada que juntar es error", () => {
  assert.match(juntarLineasDeRecepcion(REC_3, [{ ordenLineaId: "b", cantidadRecibida: 1, precioFactura: 11 }]).error ?? "", /precios de factura distintos/);
  assert.match(juntarLineasDeRecepcion(REC_3, []).error ?? "", /no tiene líneas/);
  assert.match(juntarLineasDeRecepcion(REC_3, [{ ordenLineaId: "a", cantidadRecibida: 1 }, { ordenLineaId: "a", cantidadRecibida: 1 }]).error ?? "", /misma línea dos veces/);
  assert.match(juntarLineasDeRecepcion([...REC_3, { ordenLineaId: "a", cantidadRecibida: 1 }], [{ ordenLineaId: "z", cantidadRecibida: 1 }]).error ?? "", /misma línea dos veces/);
  assert.match(juntarLineasDeRecepcion(REC_3, [{ ordenLineaId: "a", cantidadRecibida: Number.NaN }]).error ?? "", /no es válida/);
});

test("juntar recepciones: la bitácora guarda lo que traía la otra", () => {
  assert.equal(
    detalleJuntaRecepciones({ otraNo: "REC-000002", lineas: 1, fechaRecepcion: "2026-01-04", recibidoPor: "Bodega", facturaProveedor: "0001", motivo: "Llegó más" }),
    "Se le juntó la recepción REC-000002 del 04/01/2026 de Bodega (1 línea · Factura del proveedor 0001 · Motivo: Llegó más): queda un solo registro para la factura.",
  );
  assert.equal(detalleJuntaRecepciones({ lineas: 2 }), "Se le juntó la recepción en revisión (2 líneas): queda un solo registro para la factura.");
});

// "No llegó": solo se saca de revisión si BC ya no lo tiene recibido.
test("no llegó: si BC ya deshizo la recepción, deja", () => {
  assert.equal(faltaDeshacerEnBc([{ descripcion: "Material de prueba", unidad: "UND", enEsta: 50, recibidaApp: 50, recibidaBc: 0 }]), null);
  // Otra recepción de la misma línea sí llegó: BC se queda con esa parte.
  assert.equal(faltaDeshacerEnBc([{ descripcion: "Material de prueba", enEsta: 5, recibidaApp: 12, recibidaBc: 7 }]), null);
  assert.equal(faltaDeshacerEnBc([{ descripcion: "Material de prueba", enEsta: 0.3, recibidaApp: 0.5, recibidaBc: 0.2 }]), null);
});

test("no llegó: si BC todavía lo tiene recibido (o no tiene la línea), no deja y dice qué hacer", () => {
  const m = faltaDeshacerEnBc([
    { descripcion: "Material A", unidad: "UND", enEsta: 50, recibidaApp: 50, recibidaBc: 50 },
    { descripcion: "Material B", enEsta: 1, recibidaApp: 1 },
  ]) ?? "";
  assert.match(m, /^No se sacó de revisión/);
  assert.match(m, /Material A: BC todavía tiene 50 UND recibidos y sin esta recepción deberían ser 0 UND/);
  assert.match(m, /Material B: Business Central no tiene esa línea/);
  assert.match(m, /Deshacer recepción/);
  assert.match(m, /hoja de aplicación/);
});

test("no llegó: la bitácora dice qué, cuánto y por qué", () => {
  assert.equal(
    detalleNoLlego({ recepcionNo: "REC-000001", lineas: [{ descripcion: "Material  de prueba", cantidad: 50, unidad: "UND" }], motivo: "  El proveedor no lo trajo " }),
    "No llegó (REC-000001): 50 UND Material de prueba. Se sacó de revisión y la orden ya no lo cuenta como recibido. Motivo: El proveedor no lo trajo",
  );
});

test("repartir total: las dos partes suman exactamente lo guardado", () => {
  const r = repartirTotalRecepcion(1000.01, 1, 3);
  assert.equal(r.facturado, 333.34);
  assert.equal(Math.round((r.facturado + r.queda) * 100) / 100, 1000.01);
  // Sin importes (todo a precio 0): se queda todo en lo facturado.
  assert.deepEqual(repartirTotalRecepcion(50, 0, 0), { facturado: 50, queda: 0 });
});

test("motivo de lo que no vino en la factura: se lee como cualquier envío a revisión", () => {
  const m = motivoRestoDeFactura(" 731 ", "  el proveedor   la manda aparte ");
  assert.equal(m, "No venía en la factura 731; lo demás de la recepción ya se registró con ella. El proveedor la manda aparte");
  const nota = componerNotaRevision("", "otro", m);
  assert.deepEqual(leerNotaRevision(`${DETALLE_EN_REVISION} · ${nota}`), { motivo: m });
  assert.equal(faltaMotivoRevision({ numeroFactura: "", nota }), null);
});
