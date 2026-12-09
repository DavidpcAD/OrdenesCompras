// Qué líneas de un pedido ya recibido se corrigen en BC (regla de Contabilidad del
// 9 dic 2026) y cuáles no. Lo que se manda acá BC lo ejecuta en un pedido VIVO, con
// recepciones: una línea de más es quitarle el Proyecto a un servicio.
//
//   npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { planDestinoDeLineas, type LineaBcDestino } from "./destino-lineas.ts";
import { payloadReplaceLines, almacenDelCargo, type LineaReplaceBc } from "./bc.ts";

const bc = (p: Partial<LineaBcDestino> = {}): LineaBcDestino => ({
  lineNo: 10000, tipo: "articulo", itemNo: "M10-0001", variantCode: "", almacen: "OBRA-A",
  cantidad: 10, recibida: 0, jobNo: "OBRA-A", ...p,
});
const item = (p: Partial<LineaReplaceBc> = {}): LineaReplaceBc => ({
  tipo: "articulo", itemNo: "M10-0001", locationCode: "OBRA-A", cantidad: 10, precio: 100,
  jobNo: "OBRA-A", taskNo: "1.1", centroCosto: "OBRA-A", inventariable: true, ...p,
});
const plan = (bcs: LineaBcDestino[], app: LineaReplaceBc[]) => planDestinoDeLineas(bcs, payloadReplaceLines(app).lines);

test("artículo de inventario con Proyecto y pendiente: se le quita, con el almacén y el CC de la obra", () => {
  const r = plan([bc({ recibida: 4 })], [item()]);
  assert.deepEqual(r.lineas, [{ lineNo: 10000, no: "M10-0001", removeJob: true, locationCode: "OBRA-A", ccCode: "CC", ccValue: "OBRA-A" }]);
  assert.deepEqual(r.avisos, []);
});

test("el servicio (artículo que no es de inventario) se queda con su Proyecto", () => {
  const r = plan([bc()], [item({ inventariable: false })]);
  assert.deepEqual(r.lineas, []);
});

test("recibida completa: ya no queda nada que corregir", () => {
  const r = plan([bc({ recibida: 10 })], [item()]);
  assert.deepEqual(r.lineas, []);
});

test("sin Proyecto en BC: no se toca aunque el almacén sea otro", () => {
  const r = plan([bc({ jobNo: "", almacen: "ALM-GRAL" })], [item()]);
  assert.deepEqual(r.lineas, []);
});

test("mismo material dos veces: se empareja en orden, sin cruzar las obras", () => {
  const r = plan(
    [bc({ lineNo: 10000, jobNo: "OBRA-A" }), bc({ lineNo: 20000, jobNo: "OBRA-B", almacen: "OBRA-B" })],
    [item(), item({ jobNo: "OBRA-B", locationCode: "OBRA-B", centroCosto: "OBRA-B" })],
  );
  assert.deepEqual(r.lineas.map((l) => [l.lineNo, l.locationCode, l.ccValue]), [[10000, "OBRA-A", "OBRA-A"], [20000, "OBRA-B", "OBRA-B"]]);
});

test("una línea de BC con Proyecto que la orden no tiene: se avisa y no se toca", () => {
  const r = plan([bc({ itemNo: "M99-0001" })], [item()]);
  assert.deepEqual(r.lineas, []);
  assert.match(r.avisos[0], /M99-0001.*no tiene esa línea/);
});

// Volver a correrlo tiene que ser inofensivo: después de partir, BC tiene la línea
// vieja cerrada (con Proyecto, todo recibido) y la nueva sin Proyecto.
test("después de partir, una segunda pasada no pide nada", () => {
  const r = plan(
    [bc({ lineNo: 10000, cantidad: 4, recibida: 4 }), bc({ lineNo: 15000, cantidad: 6, jobNo: "" })],
    [item()],
  );
  assert.deepEqual(r.lineas, []);
  assert.deepEqual(r.avisos, []);
});

test("la variante es parte del emparejamiento", () => {
  const r = plan([bc({ variantCode: "01" })], [item({ variantCode: "02" })]);
  assert.deepEqual(r.lineas, []);
  assert.equal(r.avisos.length, 1);
});

// ── El cargo: Cargo = Almacén + CC + AC ──────────────────────────────────────
const cargoApp = (p: Partial<LineaReplaceBc> = {}): LineaReplaceBc => ({
  tipo: "cargo", chargeNo: "01", descripcion: "Flete", cantidad: 1, precio: 3000, ...p,
});
const cargoBc = (p: Partial<LineaBcDestino> = {}): LineaBcDestino =>
  bc({ lineNo: 20000, tipo: "cargo", itemNo: "01", almacen: "", cantidad: 1, jobNo: "", ...p });

test("cargo sin almacén y sin recibir: se le pone el de sus líneas de material", () => {
  const r = plan([bc({ jobNo: "" }), cargoBc()], [item(), cargoApp()]);
  assert.deepEqual(r.lineas, [{ lineNo: 20000, no: "01", locationCode: "OBRA-A", ccCode: "CC", ccValue: "OBRA-A" }]);
});

test("cargo ya recibido sin almacén: se avisa, BC no deja cambiarlo", () => {
  const r = plan([bc({ jobNo: "" }), cargoBc({ recibida: 1 })], [item(), cargoApp()]);
  assert.deepEqual(r.lineas, []);
  assert.match(r.avisos[0], /cargo 01.*ya se recibió/);
});

test("cargo que ya tiene almacén: no se toca", () => {
  const r = plan([bc({ jobNo: "" }), cargoBc({ almacen: "OBRA-A" })], [item(), cargoApp()]);
  assert.deepEqual(r.lineas, []);
});

test("el almacén del cargo es el de las líneas con su mismo CC, la de mayor importe", () => {
  const lineas = [
    item({ itemNo: "M1", locationCode: "OBRA-A", centroCosto: "OBRA-A", cantidad: 1, precio: 10 }),
    item({ itemNo: "M2", locationCode: "OBRA-B", centroCosto: "OBRA-B", jobNo: "OBRA-B", cantidad: 1, precio: 500 }),
    item({ itemNo: "M3", locationCode: "OBRA-A2", centroCosto: "OBRA-A", cantidad: 3, precio: 100 }),
  ];
  assert.equal(almacenDelCargo("OBRA-A", lineas), "OBRA-A2");
  assert.equal(almacenDelCargo("OBRA-B", lineas), "OBRA-B");
  assert.equal(almacenDelCargo("OTRA", lineas), "");
  assert.equal(almacenDelCargo("", lineas), "");
});

// ALM-GRAL amarra CC=INV («Igual código»): si el cargo va con el CC de una obra, no
// puede llevar ALM-GRAL aunque el material sea de ahí. Se queda sin almacén.
test("cargo de obra con material en ALM-GRAL: no hereda un almacén que choca con su CC", () => {
  process.env.BC_CC_POR_ALMACEN = "ALM-GRAL=INV";
  try {
    const { lines } = payloadReplaceLines([
      item({ jobNo: "", taskNo: "", locationCode: "ALM-GRAL", centroCosto: "OBRA-A" }),
      cargoApp({ centroCosto: "OBRA-A" }),
    ]);
    assert.equal(lines[1].ccValue, "OBRA-A");
    assert.ok(!("locationCode" in lines[1]));
  } finally { delete process.env.BC_CC_POR_ALMACEN; }
});

test("en la reescritura completa el cargo también viaja con almacén", () => {
  const { lines } = payloadReplaceLines([item(), cargoApp()]);
  assert.equal(lines[1].type, "Charge");
  assert.equal(lines[1].locationCode, "OBRA-A");
  assert.equal(lines[1].ccValue, "OBRA-A");
});
