// Los ajustes que Contabilidad registra después sobre una factura de compra.
//
//   npm test
//
// Documentos, proveedores y montos de prueba: no son de ninguna factura real.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ajustesDeFacturas, totalConAjustes, separarPorAjustes, lineasConAjustes, describirAjustes,
  DOC_FACTURA, DOC_NOTA_CREDITO, type MovValorBc, type DocumentoAjusteBc,
} from "./ajustes-factura.ts";

const mov = (p: Partial<MovValorBc>): MovValorBc => ({
  documento: "CFR-900001", tipoDoc: DOC_FACTURA, lineaDoc: 10000, cargo: "", ile: 1, articulo: "ART-1",
  costo: 0, proveedor: "PROV-A", ajusteCosto: false, ...p,
});
const doc = (p: Partial<DocumentoAjusteBc>): DocumentoAjusteBc => ({
  numero: "NC-1", tipo: "nota_credito", numeroProveedor: "NCI-1", fecha: "2026-12-08",
  proveedor: "PROV-A", moneda: "", sinIva: 1000, conIva: 1130, ...p,
});

// La factura CFR-900001: una línea del artículo ART-1 sobre la recepción ile=1.
const factura = [mov({ costo: 10_000 })];

test("una nota de crédito con cargo sobre la recepción baja el total, con su IVA", () => {
  const cargos = [mov({ documento: "NC-1", tipoDoc: DOC_NOTA_CREDITO, cargo: "08", costo: -1000 })];
  const aj = ajustesDeFacturas(factura, cargos, [doc({})]).get("CFR-900001")!;
  assert.equal(aj.length, 1);
  assert.equal(aj[0].sinIva, -1000);
  assert.equal(aj[0].conIva, -1130);
  assert.equal(totalConAjustes(11_300, aj), 10_170);
});

test("una factura de cargo sube el total", () => {
  const cargos = [mov({ documento: "CFR-900002", cargo: "09", costo: 500 })];
  const aj = ajustesDeFacturas(factura, cargos, [doc({ numero: "CFR-900002", tipo: "factura", sinIva: 500, conIva: 565 })]);
  assert.equal(totalConAjustes(11_300, aj.get("CFR-900001")), 11_865);
});

test("el flete de OTRO proveedor sobre la misma recepción no es un ajuste", () => {
  const cargos = [mov({ documento: "CFR-900003", cargo: "01", costo: 800, proveedor: "PROV-B" })];
  const aj = ajustesDeFacturas(factura, cargos, [doc({ numero: "CFR-900003", tipo: "factura", proveedor: "PROV-B" })]);
  assert.equal(aj.size, 0);
});

test("un cargo dentro de la misma factura ya está en su total", () => {
  const cargos = [mov({ cargo: "01", costo: 300 })];
  assert.equal(ajustesDeFacturas(factura, cargos, [doc({ numero: "CFR-900001", tipo: "factura" })]).size, 0);
});

test("en dólares no se suma: el costo viene en colones", () => {
  const cargos = [mov({ documento: "NC-1", tipoDoc: DOC_NOTA_CREDITO, cargo: "08", costo: -1000 })];
  assert.equal(ajustesDeFacturas(factura, cargos, [doc({ moneda: "USD" })]).size, 0);
});

test("los movimientos de «Valorar stock» y los de otras recepciones no cuentan", () => {
  const cargos = [
    mov({ documento: "NC-1", tipoDoc: DOC_NOTA_CREDITO, cargo: "08", costo: -1000, ajusteCosto: true }),
    mov({ documento: "NC-1", tipoDoc: DOC_NOTA_CREDITO, cargo: "08", costo: -1000, ile: 99 }),
  ];
  assert.equal(ajustesDeFacturas(factura, cargos, [doc({})]).size, 0);
});

test("un documento repartido entre dos facturas: a cada una su parte, con la proporción del IVA", () => {
  const dos = [mov({ costo: 10_000 }), mov({ documento: "CFR-900009", ile: 2, costo: 10_000 })];
  const cargos = [
    mov({ documento: "NC-1", tipoDoc: DOC_NOTA_CREDITO, cargo: "08", costo: -600 }),
    mov({ documento: "NC-1", tipoDoc: DOC_NOTA_CREDITO, cargo: "08", costo: -400, ile: 2 }),
  ];
  const aj = ajustesDeFacturas(dos, cargos, [doc({ sinIva: 1000, conIva: 1130 })]);
  assert.equal(aj.get("CFR-900001")![0].conIva, -678);
  assert.equal(aj.get("CFR-900009")![0].conIva, -452);
});

test("solo pasa a cuadrar la que no cuadraba sola y sí cuadra con los ajustes", () => {
  const ajustes = new Map([["CFR-900001", [{ documento: "NC-1", tipo: "nota_credito" as const, numeroProveedor: "", fecha: "", sinIva: -1000, conIva: -1130, porLinea: [] }]]]);
  const fila = (bc: number, xml: number) => ({
    comprobante: { total: xml, moneda: "CRC" }, factura: { numero: "CFR-900001", total: bc, moneda: "CRC" },
  });
  const r = separarPorAjustes([fila(11_300, 10_170), fila(11_300, 9_000)], ajustes);
  assert.equal(r.cuadran.length, 1);
  assert.equal(r.cuadran[0].totalAjustado, 10_170);
  assert.equal(r.siguen.length, 1);
});

test("la línea de BC queda con el precio que le dejaron los ajustes", () => {
  const cargos = [mov({ documento: "NC-1", tipoDoc: DOC_NOTA_CREDITO, cargo: "08", costo: -1000 })];
  const aj = ajustesDeFacturas(factura, cargos, [doc({})]);
  const [l] = lineasConAjustes([{ documentNo: "CFR-900001", lineNo: 10000, cantidad: 4, precioUnitario: 2500 }], aj);
  assert.equal(l.precioUnitario, 2250);
  const [otra] = lineasConAjustes([{ documentNo: "CFR-900001", lineNo: 20000, cantidad: 4, precioUnitario: 2500 }], aj);
  assert.equal(otra.precioUnitario, 2500);
});

test("el mensaje nombra cada documento con su signo", () => {
  const cargos = [mov({ documento: "NC-1", tipoDoc: DOC_NOTA_CREDITO, cargo: "08", costo: -1000 })];
  const aj = ajustesDeFacturas(factura, cargos, [doc({})]).get("CFR-900001")!;
  assert.equal(describirAjustes(aj, (n) => n.toFixed(2)), "NC-1 (nota de crédito, −1130.00)");
});
