// Pruebas de la liquidación a la obra (consumo directo como una boleta).
// Datos de prueba inventados: OBRA-X / ART-… / CR-9000… no existen en BC.
//
//   npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { lineasCd, planDeConsumo, recepcionRecienRegistrada, liquidarEnObra, textoBitacoraLiquidacion, maquinasPorMovimiento, type IoLiquidar } from "./liquidar-obra.ts";
import { faltaMaquinaEnConsumo, AVISO_FALTA_MAQUINA_EN_BC, type EntradaAbiertaBc, type LineaReplaceBc, type LineaRecepcionBc } from "./bc.ts";
import { estadoDeLiquidacion, esConsumoDirecto } from "./liquidacion-vista.ts";

const linea = (o: Partial<LineaReplaceBc>): LineaReplaceBc =>
  ({ tipo: "articulo", itemNo: "ART-001", variantCode: "", locationCode: "OBRA-X", cantidad: 1, precio: 1, jobNo: "OBRA-X", taskNo: "T-100", ...o } as LineaReplaceBc);
const entrada = (o: Partial<EntradaAbiertaBc>): EntradaAbiertaBc =>
  ({ entryNo: 1, itemNo: "ART-001", variantCode: "", locationCode: "OBRA-X", restante: 5, documentNo: "CR-900001", documentLineNo: 10000, fecha: "2026-12-09", ...o });

test("consumo directo = artículo con obra Y tarea; sin tarea o de otro tipo no se liquida", () => {
  const cd = lineasCd([
    linea({}),
    linea({ itemNo: "ART-002", taskNo: "" }),                 // obra sin tarea: stock de la obra
    linea({ itemNo: "ART-003", jobNo: "", taskNo: "" }),      // compra para stock
    linea({ itemNo: "SERV-1", tipo: "recurso" }),             // no es artículo
  ]);
  assert.deepEqual(cd.map((l) => l.itemNo), ["ART-001"]);
});

test("el movimiento que calza con una línea de obra se consume contra su obra y tarea", () => {
  const { aConsumir, pendientes } = planDeConsumo([entrada({})], lineasCd([linea({})]));
  assert.equal(aConsumir.length, 1);
  assert.equal(aConsumir[0].jobNo, "OBRA-X");
  assert.equal(aConsumir[0].taskNo, "T-100");
  assert.deepEqual(pendientes, []);
});

test("lo que entró a otro almacén (compra para stock) no se toca ni se menciona", () => {
  const { aConsumir, pendientes } = planDeConsumo(
    [entrada({ itemNo: "ART-001", locationCode: "ALM-PRUEBA" }), entrada({ entryNo: 2, itemNo: "ART-009" })],
    lineasCd([linea({})]));
  assert.equal(aConsumir.length, 0);
  assert.equal(pendientes.length, 0);
});

test("la variante cuenta: la misma pieza en otra variante no es la de la obra", () => {
  const { aConsumir } = planDeConsumo([entrada({ variantCode: "B" })], lineasCd([linea({ variantCode: "A" })]));
  assert.equal(aConsumir.length, 0);
});

test("la misma pieza para dos tareas no se adivina: queda para boleta", () => {
  const { aConsumir, pendientes } = planDeConsumo([entrada({})],
    lineasCd([linea({ taskNo: "T-100" }), linea({ taskNo: "T-200" })]));
  assert.equal(aConsumir.length, 0);
  assert.equal(pendientes.length, 1);
  assert.match(pendientes[0].motivo, /2 tareas/);
});

test("dos líneas iguales para la MISMA tarea no son ambigüedad", () => {
  const { aConsumir } = planDeConsumo([entrada({})], lineasCd([linea({}), linea({})]));
  assert.equal(aConsumir.length, 1);
});

test("si el almacén de la línea no es el de la obra, BC no puede consumir: queda pendiente", () => {
  const { aConsumir, pendientes } = planDeConsumo([entrada({ locationCode: "ALM-OBRA-X" })],
    lineasCd([linea({ locationCode: "ALM-OBRA-X" })]));
  assert.equal(aConsumir.length, 0);
  assert.match(pendientes[0].motivo, /no es el de la obra OBRA-X/);
});

test("la recepción recién registrada es la de N.º más alto, y si se sabe la fecha tiene que coincidir", () => {
  const recs = [{ documentNo: "CR-900009", fecha: "2026-12-01" }, { documentNo: "CR-900010", fecha: "2026-12-09" }];
  assert.equal(recepcionRecienRegistrada(recs), "CR-900010");
  assert.equal(recepcionRecienRegistrada(recs, "2026-12-09"), "CR-900010");
  assert.equal(recepcionRecienRegistrada(recs, "2026-12-08"), "");   // la nueva no apareció: no se toma una vieja
  assert.equal(recepcionRecienRegistrada([]), "");
});

function ioFalso(o: Partial<IoLiquidar> & { entradas?: EntradaAbiertaBc[] } = {}) {
  const llamadas: { asignar: unknown[][]; consumir: unknown[] } = { asignar: [], consumir: [] };
  const io: IoLiquidar = {
    recepcionesDelPedido: async () => [{ documentNo: "CR-900001", fecha: "2026-12-09" }],
    entradasAbiertas: async () => o.entradas ?? [entrada({})],
    asignarTarea: async (...a) => { llamadas.asignar.push(a); return null; },
    consumir: async (p) => { llamadas.consumir.push(p); return { ok: true, mensaje: "[]" }; },
    ...o,
  };
  return { io, llamadas };
}

test("una orden sin consumo directo de artículos no le pregunta nada a BC", async () => {
  let preguntas = 0;
  const { io } = ioFalso({ recepcionesDelPedido: async () => { preguntas++; return []; } });
  const r = await liquidarEnObra({ orderNo: "CP-900001", lineas: [linea({ jobNo: "", taskNo: "" })] }, io);
  assert.equal(r, null);
  assert.equal(preguntas, 0);
});

test("asigna la tarea en el almacén y consume con el N.º de la recepción y la fecha del registro", async () => {
  const { io, llamadas } = ioFalso();
  const r = await liquidarEnObra({ orderNo: "CP-900001", lineas: [linea({})], postingDate: "2026-12-09", realizadoPor: "Persona Prueba" }, io);
  assert.equal(r?.recepcion, "CR-900001");
  assert.equal(r?.liquidadas.length, 1);
  assert.deepEqual(llamadas.asignar[0], [1, "OBRA-X", "T-100", 5]);
  assert.deepEqual(llamadas.consumir[0], { entryNos: [1], jobNo: "OBRA-X", jobTaskNo: "T-100", documentNo: "CR-900001", realizadoPor: "Persona Prueba", postingDate: "2026-12-09" });
});

test("si BC dice que no, la línea queda pendiente con el motivo y las demás siguen", async () => {
  const { io } = ioFalso({
    entradas: [entrada({ entryNo: 1 }), entrada({ entryNo: 2, itemNo: "ART-002" })],
    consumir: async (p) => p.entryNos[0] === 1 ? { ok: false, mensaje: "El proyecto está bloqueado" } : { ok: true, mensaje: "" },
  });
  const r = await liquidarEnObra({ orderNo: "CP-900001", lineas: [linea({}), linea({ itemNo: "ART-002" })] }, io);
  assert.deepEqual(r?.liquidadas.map((x) => x.itemNo), ["ART-002"]);
  assert.equal(r?.pendientes[0].motivo, "El proyecto está bloqueado");
});

test("si el movimiento ya estaba asignado a otra tarea, no se pisa ni se consume", async () => {
  let consumos = 0;
  const { io } = ioFalso({ asignarTarea: async () => "en BC ya estaba asignado a OBRA-X · tarea T-999", consumir: async () => { consumos++; return { ok: true, mensaje: "" }; } });
  const r = await liquidarEnObra({ orderNo: "CP-900001", lineas: [linea({})] }, io);
  assert.equal(consumos, 0);
  assert.match(r!.pendientes[0].motivo, /T-999/);
});

test("si BC no contesta al buscar la recepción, sale un error y no se consume nada", async () => {
  const { io, llamadas } = ioFalso({ entradasAbiertas: async () => { throw new Error("BC 503"); } });
  const r = await liquidarEnObra({ orderNo: "CP-900001", lineas: [linea({})] }, io);
  assert.equal(r?.error, "BC 503");
  assert.equal(llamadas.consumir.length, 0);
});

test("la bitácora dice qué se liquidó y qué quedó en el almacén", () => {
  assert.equal(textoBitacoraLiquidacion(null), null);
  assert.equal(textoBitacoraLiquidacion({ recepcion: "CR-900001", liquidadas: [], pendientes: [] }), null);
  const ok = textoBitacoraLiquidacion({ recepcion: "CR-900001", liquidadas: [{ entryNo: 1, itemNo: "ART-001", variantCode: "", cantidad: 5, jobNo: "OBRA-X", taskNo: "T-100", locationCode: "OBRA-X" }], pendientes: [] });
  assert.equal(ok?.tipo, "obra_liquidada");
  assert.match(ok!.detalle, /ART-001 × 5 → OBRA-X · tarea T-100/);
  const mal = textoBitacoraLiquidacion({ recepcion: "", liquidadas: [], pendientes: [], error: "BC 503" });
  assert.equal(mal?.tipo, "obra_sin_liquidar");
});

// ── Lo que ve Bodega en el resumen ──

test("en pantalla: liquidado, pendiente con motivo, o cargado por BC en el mismo registro", () => {
  const l = { tipo: "articulo", itemNo: "ART-001", variantCode: "", obra: "OBRA-X", taskNo: "T-100" };
  const liq = { recepcion: "CR-900001", liquidadas: [{ itemNo: "ART-001", variantCode: "", jobNo: "OBRA-X", taskNo: "T-100" }], pendientes: [] };
  assert.equal(estadoDeLiquidacion(l, liq).estado, "liquidado");
  assert.deepEqual(estadoDeLiquidacion(l, { ...liq, liquidadas: [], pendientes: [{ itemNo: "ART-001", variantCode: "", jobNo: "OBRA-X", motivo: "proyecto bloqueado" }] }),
    { estado: "pendiente", motivo: "proyecto bloqueado" });
  assert.equal(estadoDeLiquidacion(l, { ...liq, liquidadas: [] }).estado, "cargado");
  assert.equal(estadoDeLiquidacion(l, { ...liq, liquidadas: [] }, true).estado, "liquidado");
  assert.deepEqual(estadoDeLiquidacion(l, { ...liq, liquidadas: [], error: "BC 503" }), { estado: "pendiente", motivo: "BC 503" });
  // Sin respuesta del servidor, o línea que no es de consumo directo: no se dice nada.
  assert.deepEqual(estadoDeLiquidacion(l, undefined), {});
  assert.equal(esConsumoDirecto({ ...l, taskNo: "" }), false);
  assert.equal(esConsumoDirecto({ ...l, tipo: "recurso" }), false);
});


// ── REPUESTOS CON MÁQUINA (14 dic 2026) ─────────────────────────────────────
// Goom no deja registrar una compra con máquina y sin Proyecto, así que la máquina ya
// no va en la línea de compra: viaja en la liquidación. Datos inventados: MAQ-X es la
// obra/almacén de maquinaria de prueba, REP-… los repuestos y M-01/M-02 las máquinas.
const rep = (o: Partial<LineaReplaceBc>): LineaReplaceBc =>
  linea({ itemNo: "REP-001", locationCode: "MAQ-X", jobNo: "MAQ-X", taskNo: "C-MAQ", ...o });
const entMaq = (o: Partial<EntradaAbiertaBc>): EntradaAbiertaBc =>
  entrada({ itemNo: "REP-001", locationCode: "MAQ-X", restante: 1, ...o });
const recLinea = (o: Partial<LineaRecepcionBc>): LineaRecepcionBc =>
  ({ documentNo: "CR-900001", lineNo: 10000, orderLineNo: 10000, itemNo: "REP-001", variantCode: "", ...o });

test("el repuesto de una sola máquina se consume con esa máquina", () => {
  const { aConsumir, pendientes } = planDeConsumo([entMaq({})], lineasCd([rep({ maquinaNo: "M-01" })]));
  assert.equal(aConsumir.length, 1);
  assert.equal(aConsumir[0].maquinaNo, "M-01");
  assert.deepEqual(pendientes, []);
});

test("el mismo repuesto para dos máquinas, sin saber la línea, no se adivina", () => {
  const { aConsumir, pendientes } = planDeConsumo([entMaq({})],
    lineasCd([rep({ maquinaNo: "M-01" }), rep({ maquinaNo: "M-02" })]));
  assert.equal(aConsumir.length, 0);
  assert.equal(pendientes.length, 1);
  assert.match(pendientes[0].motivo, /2 máquinas \(M-01, M-02\)/);
});

test("la máquina sale de la línea del pedido de la que salió lo recibido", () => {
  const orden = [rep({ maquinaNo: "M-01" }), linea({ itemNo: "OTRO-1" }), rep({ maquinaNo: "M-02" })];
  const pedidoBc = [
    { lineNo: 10000, itemNo: "REP-001", variantCode: "" },
    { lineNo: 20000, itemNo: "OTRO-1", variantCode: "" },
    { lineNo: 30000, itemNo: "REP-001", variantCode: "" },
  ];
  // Entró solo la segunda línea del repuesto (la 30000 del pedido) → M-02.
  const m = maquinasPorMovimiento([entMaq({ entryNo: 7, documentLineNo: 10000 })], orden,
    [recLinea({ lineNo: 10000, orderLineNo: 30000 })], pedidoBc);
  assert.deepEqual(m.get(7), { maquinaNo: "M-02" });
  const { aConsumir } = planDeConsumo([entMaq({ entryNo: 7 })], lineasCd(orden), m);
  assert.equal(aConsumir[0].maquinaNo, "M-02");
});

test("si BC ya borró el pedido, las líneas salen de las recepciones", () => {
  const orden = [rep({ maquinaNo: "M-01" }), rep({ maquinaNo: "M-02" })];
  const m = maquinasPorMovimiento(
    [entMaq({ entryNo: 1, documentLineNo: 10000 }), entMaq({ entryNo: 2, documentLineNo: 20000 })], orden,
    [recLinea({ lineNo: 10000, orderLineNo: 10000 }), recLinea({ lineNo: 20000, orderLineNo: 20000 })], []);
  assert.deepEqual(m.get(1), { maquinaNo: "M-01" });
  assert.deepEqual(m.get(2), { maquinaNo: "M-02" });
});

test("si BC tiene otra cantidad de líneas de ese repuesto que la orden, no se adivina", () => {
  const m = maquinasPorMovimiento([entMaq({ entryNo: 1 })], [rep({ maquinaNo: "M-01" }), rep({ maquinaNo: "M-02" })],
    [recLinea({})], [{ lineNo: 10000, itemNo: "REP-001", variantCode: "" }, { lineNo: 20000, itemNo: "REP-001", variantCode: "" }, { lineNo: 30000, itemNo: "REP-001", variantCode: "" }]);
  assert.match((m.get(1) as { motivo: string }).motivo, /3 líneas de REP-001 y la orden 2/);
});

test("las líneas de cantidad cero no cuentan: BC no las tiene", () => {
  const orden = [rep({ maquinaNo: "M-01", cantidad: 0 }), rep({ maquinaNo: "M-02" }), rep({ maquinaNo: "M-03" })];
  const m = maquinasPorMovimiento([entMaq({ entryNo: 1 })], orden, [recLinea({ orderLineNo: 10000 })],
    [{ lineNo: 10000, itemNo: "REP-001", variantCode: "" }, { lineNo: 20000, itemNo: "REP-001", variantCode: "" }]);
  assert.deepEqual(m.get(1), { maquinaNo: "M-02" });
});

test("liquidar: manda la máquina al consumo y la deja en la bitácora", async () => {
  const { io, llamadas } = ioFalso({ entradas: [entMaq({})],
    consumir: async (p) => { llamadas.consumir.push(p); return { ok: true, mensaje: "", maquinaEnBc: "M-01" }; } });
  const r = await liquidarEnObra({ orderNo: "CP-900001", lineas: [rep({ maquinaNo: "M-01" })] }, io);
  assert.equal((llamadas.consumir[0] as { maquinaNo?: string }).maquinaNo, "M-01");
  assert.equal(r?.liquidadas[0].maquinaNo, "M-01");
  assert.match(textoBitacoraLiquidacion(r)!.detalle, /máquina M-01/);
});

test("liquidar: el repuesto para dos máquinas pregunta a BC por la línea y usa la que es", async () => {
  const { io, llamadas } = ioFalso({ entradas: [entMaq({ documentLineNo: 20000 })],
    lineasRecepcion: async () => [recLinea({ lineNo: 20000, orderLineNo: 20000 })],
    lineasPedido: async () => [{ lineNo: 10000, itemNo: "REP-001", variantCode: "" }, { lineNo: 20000, itemNo: "REP-001", variantCode: "" }] });
  const r = await liquidarEnObra({ orderNo: "CP-900001", lineas: [rep({ maquinaNo: "M-01" }), rep({ maquinaNo: "M-02" })] }, io);
  assert.equal((llamadas.consumir[0] as { maquinaNo?: string }).maquinaNo, "M-02");
  assert.equal(r?.pendientes.length, 0);
});

test("liquidar: si BC consume pero no deja la máquina, se avisa", async () => {
  const { io } = ioFalso({ entradas: [entMaq({})], consumir: async () => ({ ok: true, mensaje: "", maquinaEnBc: "" }) });
  const r = await liquidarEnObra({ orderNo: "CP-900001", lineas: [rep({ maquinaNo: "M-01" })] }, io);
  assert.equal(r?.liquidadas[0].avisoMaquina, "BC lo consumió sin la máquina");
  assert.match(textoBitacoraLiquidacion(r)!.detalle, /OJO: BC lo consumió sin la máquina/);
});

test("liquidar: con la extensión vieja el repuesto queda pendiente, nunca se consume sin máquina", async () => {
  const { io } = ioFalso({ entradas: [entMaq({})], consumir: async () => { throw new Error(AVISO_FALTA_MAQUINA_EN_BC); } });
  const r = await liquidarEnObra({ orderNo: "CP-900001", lineas: [rep({ maquinaNo: "M-01" })] }, io);
  assert.equal(r?.liquidadas.length, 0);
  assert.match(r!.pendientes[0].motivo, /1\.2\.40\.0/);
});

test("se reconoce el 400 de BC cuando la API de consumo no conoce la máquina", () => {
  assert.equal(faltaMaquinaEnConsumo(`{"error":{"code":"BadRequest","message":"Could not find a property named 'machineNo' on type 'Microsoft.NAV.materialConsumptionOperation'."}}`), true);
  assert.equal(faltaMaquinaEnConsumo(`{"error":{"message":"El proyecto está bloqueado"}}`), false);
});

test("en pantalla, el mismo repuesto para dos máquinas se ve por máquina", () => {
  const liq = { recepcion: "CR-900001",
    liquidadas: [{ itemNo: "REP-001", variantCode: "", jobNo: "MAQ-X", taskNo: "C-MAQ", maquinaNo: "M-01" }],
    pendientes: [{ itemNo: "REP-001", variantCode: "", jobNo: "MAQ-X", taskNo: "C-MAQ", maquinaNo: "M-02", motivo: "x" }] };
  const l = { tipo: "articulo", itemNo: "REP-001", variantCode: "", obra: "MAQ-X", taskNo: "C-MAQ" };
  assert.equal(estadoDeLiquidacion({ ...l, maquinaNo: "M-01" }, liq).estado, "liquidado");
  assert.equal(estadoDeLiquidacion({ ...l, maquinaNo: "M-02" }, liq).estado, "pendiente");
});
