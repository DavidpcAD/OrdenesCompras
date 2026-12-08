// Pruebas del registro de navegación de la pestaña.
// De este contador cuelgan dos comportamientos que se notan enseguida cuando fallan:
// el botón "Volver" (si cree que hubo navegación interna cuando no la hubo, un back()
// saca a la persona del sistema) y la memoria de las tablas (si cree que seguimos en
// la misma visita, la lista se abre con la búsqueda de hace horas encima).
//
//   npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { calce, leerNav, modoSalida, moduloDeRuta, siguienteNav, visitaTras, type RegistroNav } from "./navegacion.ts";

const VACIO: RegistroNav = { n: 0, ruta: null, previa: null };

test("una pestaña nueva arranca sin registro", () => {
  assert.deepEqual(leerNav(null), VACIO);
});

// sessionStorage puede traer cualquier cosa de una versión anterior de la app: si eso
// tumbara la lectura, se caería la navegación entera de la pestaña.
test("la basura guardada no tumba la lectura", () => {
  for (const raw of ["", "no es json", "null", "123", '{"n":"dos"}', '{"n":-1}', "{}"]) {
    assert.deepEqual(leerNav(raw), VACIO, `con ${JSON.stringify(raw)}`);
  }
  assert.deepEqual(leerNav('{"n":3,"ruta":"/proveeduria/ordenes"}'), { n: 3, ruta: "/proveeduria/ordenes", previa: null });
});

// Entrar por un link directo (un correo, un WhatsApp) deja el contador en 0, y por eso
// "Volver" cae a su ruta de siempre en vez de sacar a la persona de la app.
test("la primera pantalla de la pestaña no cuenta como navegación", () => {
  assert.deepEqual(siguienteNav(VACIO, "/proveeduria/ordenes"), { n: 0, ruta: "/proveeduria/ordenes", previa: null });
});

test("cambiar de pantalla suma uno", () => {
  const ordenes = siguienteNav(VACIO, "/proveeduria/ordenes")!;
  const detalle = siguienteNav(ordenes, "/proveeduria/ordenes/OC-1")!;
  assert.deepEqual(detalle, { n: 1, ruta: "/proveeduria/ordenes/OC-1", previa: "/proveeduria/ordenes" });
  assert.deepEqual(siguienteNav(detalle, "/proveeduria/ordenes"), { n: 2, ruta: "/proveeduria/ordenes", previa: "/proveeduria/ordenes/OC-1" });
});

// Recargar con F5 vuelve a pintar la misma ruta: el historial no cambió, así que el
// contador tampoco. Es lo que deja que la tabla reconozca la recarga como la MISMA
// visita y no borre lo que la persona estaba buscando.
test("volver a pintar la misma ruta no es una navegación", () => {
  const ordenes = siguienteNav(VACIO, "/proveeduria/ordenes")!;
  assert.equal(siguienteNav(ordenes, "/proveeduria/ordenes"), null);
});

// El caso que motivó todo esto: la búsqueda de la mañana no puede seguir puesta al
// entrar de nuevo desde el menú, pero sí tiene que sobrevivir la ida y vuelta al
// detalle. Lo que la tabla compara es este número.
test("volver del detalle y entrar desde el menú se distinguen", () => {
  let reg = siguienteNav(VACIO, "/proveeduria/ordenes")!;
  const visitaDondeBusco = reg.n;

  // Ida al detalle y vuelta: son dos navegaciones, el número ya no es el mismo (de
  // ahí que la vuelta se reconozca por la marca de fila y no por el contador).
  reg = siguienteNav(reg, "/proveeduria/ordenes/OC-1")!;
  reg = siguienteNav(reg, "/proveeduria/ordenes")!;
  assert.notEqual(reg.n, visitaDondeBusco);

  // Y una vuelta larga por la app termina todavía más lejos: entrar desde el menú
  // nunca puede confundirse con seguir parado en la pantalla.
  reg = siguienteNav(reg, "/proveeduria/dashboard")!;
  reg = siguienteNav(reg, "/proveeduria/solicitudes")!;
  reg = siguienteNav(reg, "/proveeduria/ordenes")!;
  assert.notEqual(reg.n, visitaDondeBusco);
});

// Alternar Lista / Por proveedor desmonta y vuelve a montar la tabla sin cambiar de
// ruta: ahí sí seguimos en la misma visita y lo escrito en la barra de búsqueda tiene
// que seguir donde estaba.
test("alternar pestañas dentro de la pantalla no mueve el contador", () => {
  const reg = siguienteNav(siguienteNav(VACIO, "/proveeduria/dashboard")!, "/proveeduria/ordenes")!;
  assert.equal(siguienteNav(reg, "/proveeduria/ordenes"), null);
  assert.equal(reg.n, 1);
});

// EL DESFASE QUE SE ARREGLÓ. El AppShell anota el cambio de pantalla en un efecto, y los
// efectos corren de adentro hacia afuera: cuando la tabla de la pantalla nueva se pinta,
// el registro todavía trae la pantalla anterior. Preguntando así, la tabla sabe en qué
// visita está sin tener que esperar la anotación (y sin adelantarla, que le mentía al
// botón Volver).
test("la visita de una pantalla que se acaba de pintar es la que va a quedar anotada", () => {
  const enOrdenes: RegistroNav = { n: 4, ruta: "/proveeduria/ordenes", previa: null };
  // Pintando el detalle, antes de que el shell anote: ya cuenta como la visita 5.
  assert.equal(visitaTras(enOrdenes, "/proveeduria/ordenes/OC-1"), 5);
  // Y después de anotar, la misma pantalla sigue dando 5: dos lecturas, la misma visita.
  const enDetalle = siguienteNav(enOrdenes, "/proveeduria/ordenes/OC-1")!;
  assert.equal(visitaTras(enDetalle, "/proveeduria/ordenes/OC-1"), 5);
});

test("repintar la misma ruta (F5) no cambia de visita", () => {
  assert.equal(visitaTras({ n: 7, ruta: "/proveeduria/ordenes", previa: null }, "/proveeduria/ordenes"), 7);
});

test("la primera pantalla de la pestaña es la visita 0", () => {
  assert.equal(visitaTras({ n: 0, ruta: null, previa: null }, "/proveeduria/ordenes"), 0);
});

// SALIR DE EDITAR. Con un `push` la pantalla de Editar quedaba detrás de la orden y el
// "Volver" de la orden —que usa el historial— caía de vuelta en Editar, que para
// entonces contesta "No se puede editar": la orden recién guardada ya no está Abierta.
const EDITAR = "/proveeduria/ordenes/210/editar";
const ORDEN = "/proveeduria/ordenes/210";

test("se sale de Editar por el historial cuando se entró desde la orden", () => {
  const reg: RegistroNav = { n: 5, ruta: EDITAR, previa: ORDEN };
  assert.equal(modoSalida(reg, EDITAR, ORDEN), "back");
});

// Entrando de otro lado (desde la solicitud que originó la orden, o por un link
// directo) no hay a dónde volver: se reemplaza la entrada, que tampoco deja Editar
// atrás.
test("se reemplaza la entrada cuando se entró de otro lado", () => {
  const desdeSolicitud: RegistroNav = { n: 5, ruta: EDITAR, previa: "/proveeduria/solicitudes/ped1" };
  assert.equal(modoSalida(desdeSolicitud, EDITAR, ORDEN), "replace");
  // Link directo: Editar es la primera pantalla de la pestaña, no hay previa.
  assert.equal(modoSalida({ n: 0, ruta: EDITAR, previa: null }, EDITAR, ORDEN), "replace");
  // Otra orden, no esta: un back() ahí dejaría a la persona viendo la orden de al lado.
  const otraOrden: RegistroNav = { n: 5, ruta: EDITAR, previa: "/proveeduria/ordenes/211" };
  assert.equal(modoSalida(otraOrden, EDITAR, ORDEN), "replace");
});

// LA CARRERA QUE HAY QUE AGUANTAR: el AppShell anota la pantalla en un efecto, así que
// el registro puede estar atrasado (todavía diciendo que estamos en la orden). Leído
// así, de dónde venimos se contesta igual de bien y la salida sigue siendo un back().
test("el registro atrasado no cambia la decisión", () => {
  const atrasado: RegistroNav = { n: 4, ruta: ORDEN, previa: "/proveeduria/compras" };
  assert.equal(modoSalida(atrasado, EDITAR, ORDEN), "back");
});

// El registro guarda el pathname pelado, así que el destino se compara sin su query.
test("el query del destino no cuenta para la comparación", () => {
  const reg: RegistroNav = { n: 3, ruta: "/proveeduria/nueva", previa: "/proveeduria/compras" };
  assert.equal(modoSalida(reg, "/proveeduria/nueva", "/proveeduria/compras?vista=ordenes"), "back");
});

// ── De qué módulo es la pantalla (IT-6039) ─────────────────────────────────────
// Copia reducida de los menús de components/shell.tsx: lo que importa es cómo se pisan.
const MENUS = {
  proveeduria: [
    { href: "/proveeduria/compras", alt: ["/proveeduria$", "/proveeduria/ordenes", "/proveeduria/solicitudes"] },
    { href: "/proveeduria/devoluciones" },
  ],
  facturacion: [{ href: "/facturacion" }, { href: "/facturacion/recibidas" }, { href: "/facturacion/proveedores" }],
  contabilidad: [
    { href: "/facturacion" }, { href: "/facturacion/notas-credito" }, { href: "/facturacion/proveedores" },
    { href: "/facturacion/todas", alt: ["/facturacion/ver/"] }, { href: "/facturacion/archivo", alt: ["/facturacion/recepcion/"] },
  ],
};

test("calce: prefijo, alt y alt exacto", () => {
  assert.equal(calce("/facturacion/archivo", { href: "/facturacion" }), "/facturacion".length);
  assert.equal(calce("/facturacion/ver/9", { href: "/facturacion/todas", alt: ["/facturacion/ver/"] }), "/facturacion/ver/".length);
  assert.equal(calce("/proveeduria", { href: "/proveeduria/compras", alt: ["/proveeduria$"] }), 1000);
  assert.equal(calce("/proveeduria/x", { href: "/proveeduria/compras", alt: ["/proveeduria$"] }), 0);
});

test("moduloDeRuta: la entrada que mejor calza gana, aunque sea de otro rol", () => {
  // Bodega abre el Archivo: "/facturacion" de su menú calza, pero el de Contabilidad calza más.
  assert.equal(moduloDeRuta("/facturacion/archivo", "facturacion", MENUS), "contabilidad");
  assert.equal(moduloDeRuta("/facturacion/recibidas", "contabilidad", MENUS), "facturacion");
  assert.equal(moduloDeRuta("/proveeduria/ordenes/12", "facturacion", MENUS), "proveeduria");
  assert.equal(moduloDeRuta("/facturacion/ver/12", "proveeduria", MENUS), "contabilidad");
});

test("moduloDeRuta: en empate la pantalla es del propio", () => {
  assert.equal(moduloDeRuta("/facturacion/proveedores", "facturacion", MENUS), "facturacion");
  assert.equal(moduloDeRuta("/facturacion/proveedores", "contabilidad", MENUS), "contabilidad");
  assert.equal(moduloDeRuta("/facturacion/12", "contabilidad", MENUS), "contabilidad");
  // Quien no es de ninguno de los dos cae en el primero del mapa que calza: Bodega.
  assert.equal(moduloDeRuta("/facturacion/12", "proveeduria", MENUS), "facturacion");
});

test("moduloDeRuta: ruta que no está en ningún menú = null", () => {
  assert.equal(moduloDeRuta("/otra", "proveeduria", MENUS), null);
});
