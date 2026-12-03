// FRENO DE ARTÍCULO BLOQUEADO al registrar: que reconozca el "no" de BC por lo que
// es, que no confunda el bloqueo de OTRA ficha con el de un artículo, y que el aviso
// diga cuál es y qué hacer en vez del JSON crudo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { articuloBloqueadoEnBc, explicarArticuloBloqueado, lineasParaFrenoBloqueo } from "./freno-bloqueado.ts";

const CRUDO = `BC registrar 400: {"error":{"code":"Application_FieldValidationException","message":"Blocked must be equal to 'No'  in Item: No.=ART-0001. Current value is 'Yes'. CorrelationId:  00000000-0000-0000-0000-000000000000."}}`;

test("reconoce el artículo bloqueado en el error crudo de BC", () => {
  assert.equal(articuloBloqueadoEnBc(CRUDO), "ART-0001");
});

test("no confunde el bloqueo de un proveedor o una cuenta con el de un artículo", () => {
  assert.equal(articuloBloqueadoEnBc("Blocked must be equal to ' ' in Vendor: No.=PROV-000001. Current value is 'All'."), null);
  assert.equal(articuloBloqueadoEnBc("Blocked must be equal to 'No' in G/L Account: No.=999999."), null);
  assert.equal(articuloBloqueadoEnBc("Posting Date is not within your range of allowed posting dates."), null);
  assert.equal(articuloBloqueadoEnBc(""), null);
});

test("el aviso nombra el artículo, el pedido y qué hacer", () => {
  const t = explicarArticuloBloqueado(["ART-0001 (SERVICIO DE PRUEBA)"], "CP-000001");
  assert.match(t, /^El artículo ART-0001 \(SERVICIO DE PRUEBA\) está BLOQUEADO en Business Central/);
  assert.match(t, /CP-000001/);
  assert.match(t, /Proveeduría/);
  assert.match(t, /Volver a abrir → Editar → Enviar a aprobación/);
  assert.match(t, /La orden queda por recibir\.$/);
});

test("con varios artículos los lista sin repetir", () => {
  const t = explicarArticuloBloqueado(["ART-0002", "ART-0003", "ART-0002"], "CP-000002");
  assert.match(t, /^2 artículos están BLOQUEADOS en Business Central: ART-0002; ART-0003,/);
});

test("sin N.º igual se entiende", () => {
  assert.match(explicarArticuloBloqueado([], ""), /^El artículo de una de las líneas está BLOQUEADO/);
});

test("las líneas de la pantalla pasan con su tipo; sin tipo cuentan como artículo", () => {
  assert.deepEqual(lineasParaFrenoBloqueo([
    { itemNo: "ART-0001", qty: 1, tipo: "articulo" },
    { itemNo: " R-001 ", qty: 2, tipo: "recurso" },
    { itemNo: "ART-0004", qty: 1 },
    { itemNo: "", qty: 1 },
    { itemNo: "X", tipo: "raro" },
  ]), [
    { tipo: "articulo", itemNo: "ART-0001" },
    { tipo: "recurso", itemNo: "R-001" },
    { tipo: "articulo", itemNo: "ART-0004" },
    { tipo: "articulo", itemNo: "X" },
  ]);
  assert.deepEqual(lineasParaFrenoBloqueo(null), []);
});
