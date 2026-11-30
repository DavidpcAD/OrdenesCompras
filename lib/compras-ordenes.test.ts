// Las tarjetas de la pestaña Órdenes dicen qué le toca mover a Proveeduría. Si una
// cuenta de más o de menos, nadie lo ve en pantalla: se trabaja sobre la lista
// equivocada. Estas pruebas cuidan los cruces donde eso pasa en silencio.
import { test } from "node:test";
import assert from "node:assert/strict";
import { conteoOrdenes, cumpleFiltroOrden, filtrarOrdenes } from "./compras-ordenes.ts";
import type { Orden, OrdenLinea } from "./types.ts";

const linea = (o: Partial<OrdenLinea> = {}): OrdenLinea => ({
  id: "l1", tipo: "articulo", articuloId: "M01-0001", descripcion: "Material de prueba",
  cantidad: 10, unidad: "UND", almacen: "ALM-PRUEBA", precioUnitario: 100, ivaPct: 13,
  cantidadRecibida: 0, cantidadFacturada: 0, ...o,
} as OrdenLinea);

const orden = (o: Partial<Orden> = {}): Orden => ({
  id: "1", numero: "CP-000001", proveedorId: "PROV-000001", fecha: "2026-11-20",
  currencyCode: "", estado: "abierto", versionesArchivadas: 0, lineas: [linea()], ...o,
} as Orden);

const ENVIADA = { fecha: "2026-11-21T10:00:00", usuario: "Persona de prueba" };

test("por atender = abiertas + rechazadas + corregidas + lanzadas sin mandar", () => {
  const ordenes = [
    orden({ id: "abierta" }),
    orden({ id: "rechazada", estado: "rechazado", bcNumber: "CP-000002" }),
    orden({ id: "corregida", bcNumber: "CP-000003", correccionIngeniero: { fecha: "2026-11-22", ultima: true } }),
    orden({ id: "sin-mandar", estado: "lanzado", bcNumber: "CP-000004" }),
    orden({ id: "mandada", estado: "lanzado", bcNumber: "CP-000005", envioProveedor: ENVIADA }),
    orden({ id: "en-aprobacion", estado: "pendiente_aprobacion", bcNumber: "CP-000006" }),
    orden({ id: "completa", estado: "completado", bcNumber: "CP-000007" }),
  ];
  assert.deepEqual(filtrarOrdenes(ordenes, "atender").map((o) => o.id), ["abierta", "rechazada", "corregida", "sin-mandar"]);
  const n = conteoOrdenes(ordenes);
  assert.equal(n.todas, 7);
  assert.equal(n.atender, 4);
  assert.equal(n.abierto, 1, "la corregida sale de Abiertas");
  assert.equal(n.sin_enviar, 1);
  assert.equal(n.lanzado, 2, "Lanzadas sigue contando las dos, mandadas o no");
});

test("la que espera al ingeniero no le toca a Proveeduría", () => {
  const espera = orden({ bcNumber: "CP-000008", lineas: [] });
  assert.equal(cumpleFiltroOrden(espera, "espera"), true);
  assert.equal(cumpleFiltroOrden(espera, "abierto"), false);
  assert.equal(cumpleFiltroOrden(espera, "atender"), false);
});

test("una completada sin PDF ya no se cuenta como sin mandar", () => {
  const completa = orden({ estado: "completado", bcNumber: "CP-000009" });
  assert.equal(cumpleFiltroOrden(completa, "sin_enviar"), false);
  assert.equal(cumpleFiltroOrden(completa, "atender"), false);
});
