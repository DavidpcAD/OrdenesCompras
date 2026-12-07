// Cuándo una diferencia entre el XML del proveedor y BC es de precio y no de redondeo.
//
//   npm test
//
// Los montos imitan la forma de los casos que hay: redondeos de céntimos en facturas
// de millones, y precios del pedido distintos a los de la factura. No son datos reales.
import { test } from "node:test";
import assert from "node:assert/strict";
import { descuadreDeMonto } from "./descuadre-monto.ts";

test("sin factura de BC no hay descuadre que medir", () => {
  assert.equal(descuadreDeMonto(1000, null, "CRC"), null);
  assert.equal(descuadreDeMonto(1000, undefined, "CRC"), null);
  assert.equal(descuadreDeMonto(1000, Number.NaN, "CRC"), null);
});

test("el signo dice para qué lado: positivo es BC con de más", () => {
  assert.equal(descuadreDeMonto(10_000, 12_500, "CRC")!.diferencia, 2500);
  assert.equal(descuadreDeMonto(12_500, 10_000, "CRC")!.diferencia, -2500);
});

test("céntimos de redondeo en facturas grandes no son significativos", () => {
  for (const [xml, bc] of [[2_000_000, 2_000_001.1], [1_000_000, 1_000_000.5], [100_000, 100_002]]) {
    const d = descuadreDeMonto(xml, bc, "CRC")!;
    assert.equal(d.significativo, false, `${xml} vs ${bc}`);
  }
});

test("el peor redondeo medido (₡23,17) tampoco salta", () => {
  assert.equal(descuadreDeMonto(40_000, 40_023.17, "CRC")!.significativo, false);
});

test("₡1 000 o más siempre es significativo, aunque sea poco frente al total", () => {
  assert.equal(descuadreDeMonto(20_000_000, 20_001_000, "CRC")!.significativo, true);
  assert.equal(descuadreDeMonto(20_000_000, 19_999_000, "CRC")!.significativo, true);
});

test("un precio distinto en una factura chica salta por porcentaje", () => {
  // ₡500 sobre ₡20 000 es 2,5 %: no llega a ₡1 000 pero es plata que no cuadra.
  assert.equal(descuadreDeMonto(20_000, 20_500, "CRC")!.significativo, true);
});

test("menos de ₡100 no salta por porcentaje: en una factura de ₡2 000 puede ser redondeo", () => {
  assert.equal(descuadreDeMonto(2_000, 2_030, "CRC")!.significativo, false);
});

test("entre ₡100 y ₡1 000 manda el 1 %", () => {
  assert.equal(descuadreDeMonto(250_000, 250_150, "CRC")!.significativo, false); // 0,05 %
  assert.equal(descuadreDeMonto(30_000, 30_400, "CRC")!.significativo, true);      // 1,3 %
});

test("en dólares los cortes van en dólares", () => {
  assert.equal(descuadreDeMonto(3_000, 3_000.04, "USD")!.significativo, false);
  assert.equal(descuadreDeMonto(3_000, 3_002, "USD")!.significativo, true);
  assert.equal(descuadreDeMonto(40, 40.6, "USD")!.significativo, true);   // 1,5 % y más de $0,50
  assert.equal(descuadreDeMonto(40, 40.3, "EURO")!.significativo, false); // menos del piso
});

test("moneda vacía es colones, como la manda BC", () => {
  assert.equal(descuadreDeMonto(100_000, 101_000, "")!.significativo, true);
  assert.equal(descuadreDeMonto(100_000, 100_002, null)!.significativo, false);
});

test("la diferencia sale redondeada a céntimos", () => {
  assert.equal(descuadreDeMonto(0.1, 0.3, "CRC")!.diferencia, 0.2);
});
