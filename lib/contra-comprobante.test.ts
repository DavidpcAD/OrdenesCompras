// El freno contra el comprobante del correo: cuándo frena, quién puede seguir y con qué.
//
//   npm test
//
// Montos de prueba: no son de ninguna factura real.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aceptacionValida, contraComprobante, errorDelFreno, motivosPara, puedeAceptar, textoBitacora,
  type ComprobanteCorreo,
} from "./contra-comprobante.ts";

const xml = (total: number, moneda = "CRC"): ComprobanteCorreo => ({
  consecutivo: "00100001010000009999", fechaEmision: "2026-12-01", total, moneda, nombreEmisor: "Proveedor de prueba",
});

test("sin comprobante, sin total o con otra moneda no hay comparación", () => {
  assert.equal(contraComprobante(null, 1000, "CRC"), null);
  assert.equal(contraComprobante(xml(1000), null, "CRC"), null);
  assert.equal(contraComprobante(xml(1000), 0, "CRC"), null);
  assert.equal(contraComprobante(xml(1000, "USD"), 1000, "CRC"), null);
  assert.equal(contraComprobante(xml(0), 1000, "CRC"), null);
});

test("colones se reconocen escritos de cualquier forma", () => {
  assert.ok(contraComprobante(xml(1000, "CRC"), 1000, ""));
  assert.ok(contraComprobante(xml(1000, ""), 1000, "CRC"));
});

test("el redondeo cuadra; un precio distinto no", () => {
  assert.equal(contraComprobante(xml(500_000), 500_001.2, "CRC")!.cuadra, true);
  const c = contraComprobante(xml(100_000), 250_000, "CRC")!;
  assert.equal(c.cuadra, false);
  assert.equal(c.diferencia, 150_000);
});

test("BC de más: solo Contabilidad puede seguir", () => {
  assert.equal(puedeAceptar(5000, "facturacion"), false);
  assert.equal(puedeAceptar(5000, "proveeduria"), false);
  assert.equal(puedeAceptar(5000, "contabilidad"), true);
});

test("BC de menos: cualquiera puede seguir con motivo", () => {
  assert.equal(puedeAceptar(-5000, "facturacion"), true);
  assert.equal(puedeAceptar(-5000, "contabilidad"), true);
});

test("los motivos de 'de menos' no se ofrecen cuando BC queda de más", () => {
  const demas = motivosPara(5000).map((m) => m.v);
  assert.deepEqual(demas, ["no_es_este", "otro"]);
  assert.ok(motivosPara(-5000).some((m) => m.v === "nota_credito"));
});

test("aceptar exige motivo, el motivo del lado correcto y la misma diferencia", () => {
  const menos = contraComprobante(xml(100_000), 60_000, "CRC")!;   // BC 40 000 de menos
  assert.equal(aceptacionValida(menos, null, "facturacion").ok, false);
  assert.equal(aceptacionValida(menos, { motivo: "inventado", diferencia: -40_000 }, "facturacion").ok, false);
  assert.equal(aceptacionValida(menos, { motivo: "otra_orden", diferencia: -10_000 }, "facturacion").ok, false);
  const ok = aceptacionValida(menos, { motivo: "otra_orden", diferencia: -40_000 }, "facturacion");
  assert.equal(ok.ok, true);

  const mas = contraComprobante(xml(60_000), 100_000, "CRC")!;     // BC 40 000 de más
  assert.equal(aceptacionValida(mas, { motivo: "nota_credito", diferencia: 40_000 }, "contabilidad").ok, false);
  assert.equal(aceptacionValida(mas, { motivo: "no_es_este", diferencia: 40_000 }, "facturacion").ok, false);
  assert.equal(aceptacionValida(mas, { motivo: "no_es_este", diferencia: 40_000 }, "contabilidad").ok, true);
});

test("«Otro motivo» sin escribir cuál no vale", () => {
  const c = contraComprobante(xml(100_000), 60_000, "CRC")!;
  assert.equal(aceptacionValida(c, { motivo: "otro", detalle: " ", diferencia: -40_000 }, "facturacion").ok, false);
  const ok = aceptacionValida(c, { motivo: "otro", detalle: "el flete lo cobra otro", diferencia: -40_000 }, "facturacion");
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.detalle, "el flete lo cobra otro");
});

test("el error del servidor dice cuánto, contra qué comprobante y qué hacer según el rol", () => {
  const c = contraComprobante(xml(60_000), 100_000, "CRC")!;
  const bodega = errorDelFreno(c, "registrar", "facturacion");
  assert.match(bodega, /^NO se registró/);
  assert.match(bodega, /00100001010000009999/);
  assert.match(bodega, /sin factura/);
  const revision = errorDelFreno(c, "facturar", "facturacion");
  assert.match(revision, /dejala en revisión/);
  assert.doesNotMatch(revision, /sin factura/);
  const conta = errorDelFreno(c, "facturar", "contabilidad");
  assert.match(conta, /^NO se facturó/);
  assert.doesNotMatch(conta, /sin factura/);
});

test("la bitácora deja el motivo, el detalle y los dos totales", () => {
  const c = contraComprobante(xml(100_000), 60_000, "CRC")!;
  const t = textoBitacora(c, "otro", "va en dos facturas", "F-123");
  assert.match(t, /F-123/);
  assert.match(t, /de menos/);
  assert.match(t, /Otro motivo — va en dos facturas/);
});
