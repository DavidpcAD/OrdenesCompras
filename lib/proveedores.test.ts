import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cedulaLegible, claveNombre, enumBc, etiquetaBloqueo, fichaDeOdata, formaCedula, ncPendientesPorProveedor, porCorregir,
  problemasDeFichas, tieneContacto, type ProveedorFicha,
} from "./proveedores.ts";
import type { NotaCreditoLinea } from "./types.ts";

// Datos de prueba obvios: el repo es público.

test("enumBc: el espacio escapado de OData queda vacío y el de adentro vuelve a ser espacio", () => {
  assert.equal(enumBc("_x0020_"), "");
  assert.equal(enumBc(" "), "");
  assert.equal(enumBc("Cédula_x0020_Física"), "Cédula Física");
  assert.equal(enumBc(undefined), "");
});

test("ficha: la cédula sale del campo de la localización y, si está vacío, del VAT", () => {
  const a = fichaDeOdata({ No: "PROV-TEST-1", Name: "Proveedor de Prueba", GJW_No_Identificacion: "3-000-000000", VAT_Registration_No: "otro" });
  assert.equal(a.cedula, "3-000-000000");
  const b = fichaDeOdata({ No: "PROV-TEST-2", Name: "Proveedor de Prueba Dos", GJW_No_Identificacion: "", VAT_Registration_No: "1-0000-0000" });
  assert.equal(b.cedula, "1-0000-0000");
});

test("ficha: dirección en una línea, fecha vacía de BC y bloqueo en blanco quedan limpios", () => {
  const f = fichaDeOdata({
    No: "PROV-TEST-3", Name: "", Address: "Calle de prueba", Address_2: "Bodega 1",
    Last_Date_Modified: "0001-01-01", Blocked: " ", Balance_LCY: "1500.5", Currency_Code: "",
  });
  assert.equal(f.nombre, "PROV-TEST-3", "sin nombre, se ve el código");
  assert.equal(f.direccion, "Calle de prueba, Bodega 1");
  assert.equal(f.modificado, "");
  assert.equal(f.bloqueado, "");
  assert.equal(f.saldo, 1500.5);
  assert.equal(f.moneda, "", "vacío en BC = colones; la pantalla decide cómo mostrarlo");
});

test("etiquetaBloqueo: activo, bloqueado del todo o solo pagos", () => {
  assert.equal(etiquetaBloqueo(""), "");
  assert.equal(etiquetaBloqueo("_x0020_"), "");
  assert.equal(etiquetaBloqueo("All"), "Bloqueado");
  assert.equal(etiquetaBloqueo("Payment"), "Pagos bloqueados");
});

test("tieneContacto: basta teléfono, celular o correo", () => {
  assert.equal(tieneContacto({ telefono: "", celular: "", correo: "" }), false);
  assert.equal(tieneContacto({ telefono: "", celular: "8888-0000", correo: "" }), true);
  assert.equal(tieneContacto({ telefono: "", celular: "", correo: "prueba@example.com" }), true);
});

test("claveNombre: sin tildes, mayúsculas ni puntuación", () => {
  assert.equal(claveNombre("Ferretería de Prueba, S.A."), claveNombre("FERRETERIA DE PRUEBA SA"));
});

const nc = (p: Partial<NotaCreditoLinea>): NotaCreditoLinea => ({
  id: p.id ?? "nc", ordenId: "o1", ordenNumero: "CP-TEST-1", descripcion: "Material de prueba",
  motivo: "danado", cantidad: 1, fecha: "2026-11-01T00:00:00.000Z", estado: "pendiente", ...p,
});

test("NC por proveedor: agrupa por el código de la orden, suma por moneda y salta las acreditadas", () => {
  const ordenes = [
    { id: "o1", proveedorId: "PROV-TEST-1", proveedorNombre: "Proveedor de Prueba", currencyCode: "" },
    { id: "o2", proveedorId: "PROV-TEST-1", proveedorNombre: "Proveedor de Prueba", currencyCode: "USD" },
  ];
  const fichas = [{ codigo: "PROV-TEST-1", nombre: "Proveedor de Prueba" }];
  const m = ncPendientesPorProveedor([
    nc({ id: "a", ordenId: "o1", cantidad: 2, precioUnitario: 100 }),
    nc({ id: "b", ordenId: "o1", cantidad: 1, precioUnitario: 50 }),
    nc({ id: "c", ordenId: "o2", ordenNumero: "CP-TEST-2", cantidad: 3, precioUnitario: 10 }),
    nc({ id: "d", ordenId: "o1", cantidad: 9, precioUnitario: 999, estado: "resuelta" }),
  ], ordenes, fichas);
  const g = m.get("PROV-TEST-1")!;
  assert.equal(g.lineas.length, 3);
  assert.deepEqual(Object.fromEntries(g.porMoneda), { CRC: 250, USD: 30 });
  assert.deepEqual(g.ordenes.sort(), ["CP-TEST-1", "CP-TEST-2"]);
});

test("NC por proveedor: sin la orden se cruza por nombre; lo que no calza con ninguna ficha queda fuera", () => {
  const fichas = [{ codigo: "PROV-TEST-9", nombre: "Ferretería de Prueba S.A." }];
  const m = ncPendientesPorProveedor([
    nc({ id: "a", ordenId: "no-esta", proveedor: "FERRETERIA DE PRUEBA SA", precioUnitario: 10 }),
    nc({ id: "b", ordenId: "no-esta", proveedor: "Nadie Conocido" }),
  ], [], fichas);
  assert.equal(m.get("PROV-TEST-9")?.lineas.length, 1);
  assert.equal(m.size, 1);
});

// ─── Fichas por corregir (IT-2755) ───────────────────────────────────────────────
const ficha = (codigo: string, x: Partial<ProveedorFicha> = {}): ProveedorFicha => ({
  codigo, nombre: `Proveedor de prueba ${codigo}`, tipoId: "", cedula: "", telefono: "", celular: "", correo: "",
  direccion: "", ciudad: "", provincia: "", pais: "", codPostal: "", moneda: "", terminosPago: "", formaPago: "",
  grupoNegocio: "NAC", grupoIva: "NAC", grupoProveedor: "NAC", saldo: 0, vencido: 0, bloqueado: "", modificado: "",
  ...x,
});
const claves = (m: Map<string, { clave: string }[]>, codigo: string) => (m.get(codigo) ?? []).map((p) => p.clave).sort();

test("formaCedula: física 9, jurídica 10 que empieza con 3/4/5, DIMEX 11-12; lo demás no tiene forma", () => {
  assert.equal(formaCedula("1-0000-0001"), "fisica");
  assert.equal(formaCedula("3-101-000001"), "juridica");
  assert.equal(formaCedula("100000000001"), "dimex");
  assert.equal(formaCedula("12345678"), "");
  assert.equal(formaCedula("2101000001"), "");
  assert.equal(formaCedula("C.I.F. B00000000"), "");
});

test("cedulaLegible: con guiones la física y la jurídica", () => {
  assert.equal(cedulaLegible("3101000001"), "3-101-000001");
  assert.equal(cedulaLegible("100000001"), "1-0000-0001");
  assert.equal(cedulaLegible("100000000001"), "100000000001");
});

test("problemasDeFichas: una ficha sana no aparece", () => {
  const m = problemasDeFichas([ficha("PROV-T1", { cedula: "3101000001", tipoId: "Cédula Jurídica" })]);
  assert.equal(m.size, 0);
});

test("problemasDeFichas: sin grupos contables es para corregir (BC no deja hacerle pedidos)", () => {
  const m = problemasDeFichas([ficha("PROV-T1", { cedula: "3101000001", grupoNegocio: "", grupoIva: "" })]);
  const [p] = m.get("PROV-T1")!;
  assert.equal(p.clave, "sinGrupos");
  assert.equal(p.nivel, "corregir");
  assert.match(p.texto, /Le faltan los grupos contables de negocio y IVA negocio:/);
});

test("problemasDeFichas: sin cédula, con la de sus facturas → la sugiere y queda por corregir", () => {
  const m = problemasDeFichas([ficha("PROV-T1")], [{ proveedor: "PROV-T1", cedula: "3101000001", facturas: 4 }]);
  const [p] = m.get("PROV-T1")!;
  assert.equal(p.clave, "sinCedula");
  assert.equal(p.sugerencia, "3101000001");
  assert.ok(porCorregir(m.get("PROV-T1")));
  assert.match(p.texto, /Sus 4 facturas del correo vienen/);
  const una = problemasDeFichas([ficha("PROV-T2")], [{ proveedor: "PROV-T2", cedula: "3101000001", facturas: 1 }]);
  assert.match(una.get("PROV-T2")![0].texto, /Su factura del correo viene con la 3-101-000001/);
});

test("problemasDeFichas: sin cédula y sin facturas solo es por completar, no por corregir", () => {
  const m = problemasDeFichas([ficha("PROV-T1")]);
  assert.deepEqual(claves(m, "PROV-T1"), ["sinCedula"]);
  assert.equal(porCorregir(m.get("PROV-T1")), false);
});

test("problemasDeFichas: una ficha comodín con facturas de varias cédulas no recibe sugerencia", () => {
  const m = problemasDeFichas([ficha("PROV-T1"), ficha("PROV-T2", { cedula: "3101000009" })], [
    { proveedor: "PROV-T1", cedula: "3101000001", facturas: 1 },
    { proveedor: "PROV-T1", cedula: "3101000002", facturas: 1 },
    { proveedor: "PROV-T2", cedula: "3101000003", facturas: 2 },
    { proveedor: "PROV-T2", cedula: "3101000004", facturas: 2 },
  ]);
  assert.equal(m.get("PROV-T1")![0].sugerencia, undefined);
  assert.equal(m.has("PROV-T2"), false);
});

test("problemasDeFichas: la cédula de BC distinta a la de sus facturas se marca con la que va", () => {
  const m = problemasDeFichas([ficha("PROV-T1", { cedula: "310100001" })], [{ proveedor: "PROV-T1", cedula: "3-101-000001", facturas: 20 }]);
  const p = m.get("PROV-T1")!.find((x) => x.clave === "cedulaFacturas")!;
  assert.equal(p.sugerencia, "3101000001");
  assert.match(p.texto, /Sus 20 facturas del correo vienen con la 3-101-000001/);
});

test("problemasDeFichas: cédula repetida entre fichas activas; la bloqueada no cuenta ni aparece", () => {
  const m = problemasDeFichas([
    ficha("PROV-T1", { cedula: "3101000001" }),
    ficha("PROV-T2", { cedula: "3-101-000001" }),
    ficha("PROV-T3", { cedula: "3101000002" }),
    ficha("PROV-T4", { cedula: "3101000002", bloqueado: "All" }),
  ]);
  assert.deepEqual(claves(m, "PROV-T1"), ["cedulaRepetida"]);
  assert.match(m.get("PROV-T1")![0].texto, /PROV-T2/);
  assert.equal(m.has("PROV-T3"), false);
  assert.equal(m.has("PROV-T4"), false);
});

test("problemasDeFichas: cédula sin forma, salvo que el tipo diga extranjero", () => {
  const m = problemasDeFichas([
    ficha("PROV-T1", { cedula: "12345678" }),
    ficha("PROV-T2", { cedula: "B00000000", tipoId: "Extranjero no domiciliado" }),
  ]);
  assert.deepEqual(claves(m, "PROV-T1"), ["cedulaRara"]);
  assert.equal(m.has("PROV-T2"), false);
});

test("problemasDeFichas: el tipo de identificación no calza con la forma de la cédula", () => {
  const m = problemasDeFichas([ficha("PROV-T1", { cedula: "100000000001", tipoId: "Cédula Física" })]);
  assert.deepEqual(claves(m, "PROV-T1"), ["tipoNoCalza"]);
  assert.match(m.get("PROV-T1")![0].texto, /DIMEX/);
});

test("problemasDeFichas: el nombre trae otra cédula", () => {
  const m = problemasDeFichas([ficha("PROV-T1", { nombre: "Prueba S.A. 3-101-000009", cedula: "3101000001" })]);
  assert.deepEqual(claves(m, "PROV-T1"), ["nombreCedula"]);
});
