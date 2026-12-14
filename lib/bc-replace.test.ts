// Pruebas del payload que reescribe las líneas de un pedido en BC.
// Es la traducción app → BC de CANTIDAD y PRECIO: contra estos números Bodega
// recibe y Contabilidad factura. Si acá sale mal, entra mercadería equivocada al
// inventario y a la contabilidad, y en pantalla todo se ve bien.
//
//   npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { payloadReplaceLines, sinObrasInexistentes, avisoDeSaneo, lineasOrdenParaBc, obrasSinTarea, lineasSinUnidad, lineasSinAlmacen, centroCostoDeOrden, centroCostoDeLinea, decidirVariantes, crearEnBcAlEnviar, bcPideAbierto, devolucionTrasFallo, hayQueReponerLanzamiento, ccForzadoDelAlmacen, marcarInventariables, llevaProyectoEnBc, type LineaReplaceBc } from "./bc.ts";
import type { OrdenLinea } from "./types.ts";
import { almacenDeLinea, almacenesElegibles, almacenVigente } from "./helpers.ts";

const item = (p: Partial<LineaReplaceBc> = {}): LineaReplaceBc => ({
  tipo: "articulo", itemNo: "M01-0147", descripcion: "VARILLA DEFORME #3",
  cantidad: 6, precio: 1100, locationCode: "ALM-GRAL", ...p,
});

// Un SERVICIO con obra (inventariable: false) es el que lleva Proyecto y Tarea.
test("una línea de artículo viaja con el shape que espera el codeunit", () => {
  const { lines, omitidas } = payloadReplaceLines([item({
    variantCode: "AZUL", descuentoPct: 5, jobNo: "VB-5.01", taskNo: "1000", unidad: "UND", inventariable: false,
  })]);
  assert.equal(omitidas.length, 0);
  assert.deepEqual(lines[0], {
    type: "Item", itemNo: "M01-0147", variantCode: "AZUL", locationCode: "ALM-GRAL",
    unitOfMeasureCode: "UND",
    quantity: 6, directUnitCost: 1100, lineDiscountPct: 5, jobNo: "VB-5.01", taskNo: "1000",
  });
});

// El flete NO va como artículo: BC lo necesita como Item Charge o lo rechaza.
// La unidad de COMPRA es parte del contrato: cantidad y precio están expresados en
// ella. Un estañón de adhesivo son 255.000 gramos, así que mandar la unidad
// equivocada es un error de 255.000×.
test("la línea de artículo lleva la unidad de compra, en mayúscula y sin espacios", () => {
  const { lines } = payloadReplaceLines([item({ unidad: " est " })]);
  assert.equal(lines[0].unitOfMeasureCode, "EST");
});

// Antes esto mandaba `unitOfMeasureCode: ""` creyendo que BC pondría la del ítem.
// No: la vacía BORRA la que BC ya había puesto al validar el N.º de artículo, y el
// pedido revienta al LANZARLO ("Unit of Measure Code must have a value"), o sea en
// manos del aprobador. Probado con CP-003884 en Sandbox. Mismo caso la variante.
test("sin unidad NO se manda la clave, así sobrevive la que BC pone sola", () => {
  const { lines } = payloadReplaceLines([item({})]);
  assert.ok(!("unitOfMeasureCode" in lines[0]));
});

test("sin variante NO se manda la clave (mandarla vacía borra la del ítem)", () => {
  const { lines } = payloadReplaceLines([item({})]);
  assert.ok(!("variantCode" in lines[0]));
});

test("la variante viaja sin espacios cuando la línea la trae", () => {
  const { lines } = payloadReplaceLines([item({ variantCode: " AZUL " })]);
  assert.equal(lines[0].variantCode, "AZUL");
});

test("el cargo viaja como Charge con su tipo y método", () => {
  const { lines } = payloadReplaceLines([{
    tipo: "cargo", chargeNo: "FLETE", descripcion: "FLETE / TRANSPORTE",
    cantidad: 1, precio: 45000, chargeMethod: "Weight",
  }]);
  assert.deepEqual(lines[0], {
    type: "Charge", itemChargeNo: "FLETE", description: "FLETE / TRANSPORTE",
    quantity: 1, directUnitCost: 45000, chargeMethod: "Weight",
  });
});

// ── CENTRO DE COSTO DEL CARGO (CP-006235, 29 oct 2026) ───────────────────────
// Impuestos de exterior de una compra para HER: las dos líneas quedaron en BC con
// CC=HER y el cargo con la dimensión en blanco, y Contabilidad tenía que ponérsela a
// mano. El cargo no lleva obra ni almacén en BC: el CC es su único amarre.
const cargo = (p: Partial<LineaReplaceBc> = {}): LineaReplaceBc => ({
  tipo: "cargo", chargeNo: "03", descripcion: "Impuestos Exterior", cantidad: 1, precio: 22.79, ...p,
});

test("cargo: el CC que se le eligió manda, aunque las líneas vayan a otro", () => {
  const { lines } = payloadReplaceLines([
    item({ locationCode: "HER", jobNo: "HER", taskNo: "HER-MANT", centroCosto: "HER" }),
    cargo({ centroCosto: "MAQ", locationCode: "HER" }),
  ]);
  assert.equal(lines[1].ccValue, "MAQ");
  assert.equal(lines[1].ccCode, "CC");
});

test("cargo sin CC propio: hereda el de las líneas cuando todas llevan el mismo", () => {
  const { lines } = payloadReplaceLines([
    item({ itemNo: "M07-0518", locationCode: "HER", jobNo: "HER", taskNo: "HER-MANT", centroCosto: "HER" }),
    item({ itemNo: "M07-0519", locationCode: "HER", jobNo: "HER", taskNo: "HER-MANT", centroCosto: "HER" }),
    cargo(),
  ]);
  assert.equal(lines[2].ccValue, "HER");                // era CP-006235: el cargo iba vacío
});

// Lo que hereda es el CC con el que la línea VIAJA, no el que trae escrito: una
// compra para stock a ALM-GRAL va con INV aunque la haya pedido una obra.
test("cargo sin CC propio: hereda el CC efectivo de las líneas, no el de la solicitud", () => {
  process.env.BC_CC_POR_ALMACEN = "ALM-GRAL=INV";
  try {
    const { lines } = payloadReplaceLines([item({ locationCode: "ALM-GRAL", centroCosto: "PV-NOVARUM" }), cargo()]);
    assert.equal(lines[0].ccValue, "INV");
    assert.equal(lines[1].ccValue, "INV");
  } finally { delete process.env.BC_CC_POR_ALMACEN; }
});

// Con varias obras no hay un CC "de las líneas": elegir una sería decidir por la
// persona a quién se le carga el flete. Se queda con lo de antes (el del almacén, si
// amarra uno; si no, nada y BC deja el suyo).
test("cargo sin CC propio y líneas a varias obras: no inventa uno", () => {
  const { lines } = payloadReplaceLines([
    item({ jobNo: "VN-L.20", taskNo: "2.2", centroCosto: "VN-L.20" }),
    item({ jobNo: "VB-5.01", taskNo: "1000", centroCosto: "VB-5.01" }),
    cargo(),
  ]);
  assert.ok(!("ccValue" in lines[2]));
  assert.ok(!("ccCode" in lines[2]));
});

test("cargo sin CC propio y alguna línea sin CC: tampoco hereda", () => {
  const { lines } = payloadReplaceLines([item({ centroCosto: "VN-L.20", jobNo: "VN-L.20", taskNo: "2.2" }), item({ itemNo: "M02" }), cargo()]);
  assert.ok(!("ccValue" in lines[2]));
});

test("cargo sin CC propio ni CC común: cae al que amarra su almacén, como antes", () => {
  process.env.BC_CC_POR_ALMACEN = "HER";
  try {
    const { lines } = payloadReplaceLines([cargo({ locationCode: "HER" })]);
    assert.equal((lines[0] as any).ccValue, "HER");
  } finally { delete process.env.BC_CC_POR_ALMACEN; }
});

// De la orden de la app a BC: la obra que Proveeduría le pone al cargo en Editar
// (`proyecto`) es su centro de costo. Job No. no, porque BC no lo acepta en un cargo.
test("la obra del cargo en la orden viaja como su CC y nunca como Job No.", () => {
  const ls = lineasOrdenParaBc([
    lineaApp({ id: "a", proyecto: "HER", taskNo: "HER-MANT", almacen: "HER" }),
    lineaApp({ id: "c", tipo: "cargo", articuloId: undefined, chargeNo: "03", descripcion: "Impuestos Exterior", unidad: "UND", cantidad: 1, precioUnitario: 22.79, proyecto: "MAQ", almacen: "HER" }),
  ]);
  assert.equal(ls[1].centroCosto, "MAQ");
  const { lines } = payloadReplaceLines(ls);
  assert.equal(lines[1].ccValue, "MAQ");
  assert.ok(!("jobNo" in lines[1]));
});

test("un cargo sin método usa Amount, que es el reparto por defecto", () => {
  const { lines } = payloadReplaceLines([{ tipo: "cargo", chargeNo: "FLETE", cantidad: 1, precio: 100 }]);
  assert.equal((lines[0] as any).chargeMethod, "Amount");
  assert.equal((lines[0] as any).description, "FLETE");   // sin descripción, cae al código
});

// Un cargo sin tipo de Item Charge real hace que BC rechace la línea. Se omite y se
// REPORTA, en vez de inventar un código (el bug que ya se arregló al crear órdenes).
test("un cargo sin tipo se omite y se reporta con nombre", () => {
  const { lines, omitidas } = payloadReplaceLines([
    item(),
    { tipo: "cargo", descripcion: "FLETE SIN TIPO", cantidad: 1, precio: 100 },
  ]);
  assert.equal(lines.length, 1);
  assert.match(omitidas[0], /FLETE SIN TIPO/);
  assert.match(omitidas[0], /cargo sin tipo/);
});

test("una línea sin Nº de artículo se omite y se reporta", () => {
  const { lines, omitidas } = payloadReplaceLines([item({ itemNo: "", descripcion: "MATERIAL LIBRE" })]);
  assert.equal(lines.length, 0);
  assert.match(omitidas[0], /MATERIAL LIBRE/);
  assert.match(omitidas[0], /sin Nº de artículo/);
});

// Cantidad 0 o negativa no puede llegar a BC: el codeunit la omitiría igual, pero
// acá se captura para poder decirle al usuario QUÉ línea se cayó.
test("cantidad 0 o negativa se omite y se reporta", () => {
  const { lines, omitidas } = payloadReplaceLines([
    item({ cantidad: 0, descripcion: "CERO" }),
    item({ cantidad: -3, descripcion: "NEGATIVA" }),
    item({ descripcion: "BUENA" }),
  ]);
  assert.equal(lines.length, 1);
  assert.equal(omitidas.length, 2);
  assert.match(omitidas.join(" "), /CERO/);
  assert.match(omitidas.join(" "), /NEGATIVA/);
});

// El precio puede llegar como string desde el input. "1,234.56" (en-US) y
// "1.234,56" (es-CR) son el MISMO monto: si se lee mal, el costo va 1000× abajo
// (es el bug IT-722, que ya costó una corrección en producción).
test("normaliza el precio en cualquiera de los dos formatos", () => {
  assert.equal((payloadReplaceLines([item({ precio: "1,234.56" })]).lines[0] as any).directUnitCost, 1234.56);
  assert.equal((payloadReplaceLines([item({ precio: "1.234,56" })]).lines[0] as any).directUnitCost, 1234.56);
  assert.equal((payloadReplaceLines([item({ precio: "₡5 752,22" })]).lines[0] as any).directUnitCost, 5752.22);
});

// Un precio ilegible NO debe convertirse en 0 silencioso... pero tampoco reventar:
// queda en 0 y BC va a rechazar la línea con su propio error, que es visible.
test("un precio basura queda en 0 (BC lo rechaza y se ve el error)", () => {
  assert.equal((payloadReplaceLines([item({ precio: "abc" })]).lines[0] as any).directUnitCost, 0);
});

// Los que SÍ viajan vacíos son los que BC no rellena solo: obra, tarea, almacén y
// descuento. Vacío ahí significa "no tiene", y no borra nada.
// Unidad y variante son la excepción y por eso se OMITEN (ver más arriba): BC las
// pone al validar el N.º de artículo y mandarlas vacías las borraría.
test("los campos opcionales viajan vacíos, no como undefined", () => {
  const { lines } = payloadReplaceLines([item({ variantCode: undefined, jobNo: undefined, taskNo: undefined, locationCode: undefined })]);
  const l = lines[0] as any;
  assert.ok(!("variantCode" in l));
  assert.equal(l.jobNo, "");
  assert.equal(l.taskNo, "");
  assert.equal(l.locationCode, "");
  assert.equal(l.lineDiscountPct, 0);
  // Ninguna clave puede llegar como undefined: JSON.stringify la borraría y el
  // codeunit leería un token ausente donde esperaba un valor.
  for (const [k, v] of Object.entries(l)) assert.notEqual(v, undefined, k);
});

test("sin líneas devuelve vacío sin reventar", () => {
  assert.deepEqual(payloadReplaceLines([]), { lines: [], omitidas: [] });
});

// --- La obra (Project No.) que viaja a BC ---------------------------------
// Una obra que no existe en BC no tumba SU línea: tumba el pedido ENTERO. BC
// contesta "The field Project No. of table Purchase Line contains a value
// (ALM-GRAL) that cannot be found in the related table (Project)" y se queda con las
// líneas viejas — contra ésas recibe Bodega y factura Contabilidad.
const obrasBc = new Set(["VB-5.01", "VN-M.28"]);

test("un almacén metido de obra se descarta (y se lleva la tarea)", () => {
  const { lineas, descartadas } = sinObrasInexistentes(
    [{ jobNo: "ALM-GRAL", taskNo: "1000" }, { jobNo: "VB-5.01", taskNo: "2000" }], obrasBc);
  assert.deepEqual(lineas[0], { jobNo: undefined, taskNo: undefined });
  assert.deepEqual(lineas[1], { jobNo: "VB-5.01", taskNo: "2000" });   // la obra real no se toca
  assert.deepEqual(descartadas, ["ALM-GRAL"]);
});

test("la obra se reconoce con espacios o en minúscula", () => {
  const { lineas, descartadas } = sinObrasInexistentes([{ jobNo: " vb-5.01 " }], obrasBc);
  assert.equal(lineas[0].jobNo, " vb-5.01 ");   // se deja tal cual: BC la valida igual
  assert.deepEqual(descartadas, []);
});

// Sin catálogo (BC caído, extensión sin publicar) NO se borra nada: quitarle la obra
// a una línea que sí la tiene cambia dónde se costea el material.
test("sin catálogo de obras no se toca ninguna línea", () => {
  const ls = [{ jobNo: "ALM-GRAL", taskNo: "1000" }];
  const { lineas, descartadas } = sinObrasInexistentes(ls, null);
  assert.equal(lineas[0].jobNo, "ALM-GRAL");
  assert.deepEqual(descartadas, []);
});

test("líneas sin obra pasan intactas", () => {
  const ls = [{ jobNo: undefined }, { jobNo: "" }];
  assert.deepEqual(sinObrasInexistentes(ls, obrasBc), { lineas: ls, descartadas: [], catalogo: "ok" });
});

// "No se descartó nada" significa cosas MUY distintas según se haya podido leer el
// catálogo: sin esto, el llamador no puede avisarle a nadie que no verificó nada.
test("el saneo dice si pudo leer el catálogo o no", () => {
  assert.equal(sinObrasInexistentes([{ jobNo: "VB-5.01" }], obrasBc).catalogo, "ok");
  assert.equal(sinObrasInexistentes([{ jobNo: "VB-5.01" }], null).catalogo, "sin-leer");
});

test("el aviso nombra la obra que se quitó, y avisa cuando no se pudo verificar", () => {
  assert.match(avisoDeSaneo({ descartadas: ["ALM-GRAL"], catalogo: "ok" }), /ALM-GRAL/);
  assert.equal(avisoDeSaneo({ descartadas: [], catalogo: "ok" }), "");
  assert.match(avisoDeSaneo({ descartadas: [], catalogo: "sin-leer" }), /no se verificó/);
});

// ---- app → BC: las líneas de la orden tal como salen de getOrden ----------
// Es la MISMA traducción para crear el pedido al enviar a aprobación y para
// reescribirlo al editar. Si los dos caminos dejan de coincidir, guardar una orden
// le cambia a BC algo que crearla no le había puesto.
const lineaApp = (p: Partial<OrdenLinea> = {}): OrdenLinea => ({
  id: "1", tipo: "articulo", articuloId: "M01-0147", descripcion: "VARILLA DEFORME #3",
  cantidad: 6, unidad: "UND", almacen: "ALM-GRAL", precioUnitario: 1100, ivaPct: 13,
  cantidadRecibida: 0, cantidadFacturada: 0, ...p,
});

test("la línea de la orden llega a BC con obra, tarea, unidad y descuento", () => {
  const [l] = lineasOrdenParaBc([lineaApp({ proyecto: "VB-5.01", taskNo: "1000", descuentoPct: 5, variantCode: "AZUL" })]);
  assert.equal(l.tipo, "articulo");
  assert.equal(l.itemNo, "M01-0147");
  assert.equal(l.jobNo, "VB-5.01");
  assert.equal(l.taskNo, "1000");
  assert.equal(l.unidad, "UND");
  assert.equal(l.descuentoPct, 5);
  assert.equal(l.variantCode, "AZUL");
  // Consumo directo: entra al almacén de SU OBRA aunque la línea diga ALM-GRAL.
  assert.equal(l.locationCode, "VB-5.01");
});

// CP-006440 (29 oct 2026): tres líneas de consumo directo de VN-L.42 salieron con
// ALM-GRAL. ALM-GRAL amarra CC=INV y la obra amarra VN-L.42, los dos con "Igual
// código": BC creó y lanzó el pedido, y a Bodega le rebotó al registrar la factura.
test("la línea con obra viaja al almacén de su obra, no al de la orden", () => {
  const [cd, stock, recurso, cargo] = lineasOrdenParaBc([
    lineaApp({ proyecto: "VN-L.42", taskNo: "2.7", almacen: "ALM-GRAL" }),
    lineaApp({ almacen: "ALM-GRAL" }),
    lineaApp({ tipo: "recurso", articuloId: "R-0001", proyecto: "INF-HDAII", almacen: "ALM-GRAL" }),
    lineaApp({ tipo: "cargo", articuloId: undefined, chargeNo: "TRANSPORTE", proyecto: "VN-L.42", almacen: "ALM-GRAL" }),
  ]);
  assert.equal(cd.locationCode, "VN-L.42");
  assert.equal(stock.locationCode, "ALM-GRAL");
  assert.equal(recurso.locationCode, "INF-HDAII");
  assert.equal(cargo.locationCode, "ALM-GRAL");
  // Y el CC que viaja es el de la obra, que ahora sí calza con el almacén.
  assert.equal(cd.centroCosto, "VN-L.42");
});

// Las rutas del material, como le llegan a BC. Para almacén: entra a la bodega
// elegida y suma existencia (CR-011741: +4,32 a ALM-GRAL con CC INV, queda abierto).
// Consumo directo de ARTÍCULO (desde el 9 dic 2026): entra al almacén de SU OBRA con
// el CC de la obra y SIN Proyecto/Tarea; se liquida después con boleta. Con Proyecto,
// BC lo consumía en el mismo registro contra NACIONAL × BIENES (costo de productos
// elaborados), y la boleta pega en costo de servicios de construcción.
test("almacén suma existencia en su bodega; el artículo de obra entra al almacén de la obra sin proyecto", () => {
  // Desde el 24-nov-2026 el stock que se pedía a F-MADERAS entra a ALM-FAB (INV).
  process.env.BC_CC_POR_ALMACEN = "ALM-GRAL=INV,ALM-FAB=INV,F-MADERAS=F-MADERAS";
  try {
    const { lines } = payloadReplaceLines(lineasOrdenParaBc([
      lineaApp({ almacen: "ALM-GRAL" }),
      lineaApp({ almacen: "F-MADERAS" }),
      lineaApp({ almacen: "ALM-GRAL", proyecto: "VN-L.42", taskNo: "2.7" }),
    ]).map((l) => ({ ...l, inventariable: true })));
    const [general, fabrica, consumo] = lines;
    assert.deepEqual([general.locationCode, general.jobNo, general.taskNo, general.ccValue], ["ALM-GRAL", "", "", "INV"]);
    assert.deepEqual([fabrica.locationCode, fabrica.jobNo, fabrica.taskNo, fabrica.ccValue], ["ALM-FAB", "", "", "INV"]);
    assert.deepEqual([consumo.locationCode, consumo.jobNo, consumo.taskNo, consumo.ccValue], ["VN-L.42", "", "", "VN-L.42"]);
  } finally { delete process.env.BC_CC_POR_ALMACEN; }
});

// El SERVICIO sí lleva Proyecto y Tarea (regla 2 de Contabilidad): no se almacena,
// y su compra ya pega directo en costo de servicios de construcción (NACIONAL × SERVICIOS).
test("el servicio de una obra sigue viajando con proyecto y tarea", () => {
  const { lines } = payloadReplaceLines(lineasOrdenParaBc([
    lineaApp({ articuloId: "S24-0015", almacen: "ALM-GRAL", proyecto: "VN-L.42", taskNo: "2.7" }),
  ]).map((l) => ({ ...l, inventariable: false })));
  assert.deepEqual([lines[0].locationCode, lines[0].jobNo, lines[0].taskNo, lines[0].ccValue], ["VN-L.42", "VN-L.42", "2.7", "VN-L.42"]);
});

// Las F- de fábrica también son obras. La compra A PROYECTO de F-MADERAS entra a su
// almacén F-MADERAS (para liquidarla ahí), no a ALM-FAB: sacarle el Proyecto en BC no
// la convierte en stock de fábrica.
test("el artículo de una obra F- se queda en el almacén de la obra, no se va a ALM-FAB", () => {
  const { lines } = payloadReplaceLines(lineasOrdenParaBc([
    lineaApp({ almacen: "F-MADERAS", proyecto: "F-MADERAS", taskNo: "1.1" }),
  ]).map((l) => ({ ...l, inventariable: true })));
  assert.deepEqual([lines[0].locationCode, lines[0].jobNo, lines[0].ccValue], ["F-MADERAS", "", "F-MADERAS"]);
});

// Sin el dato del tipo, el artículo va como inventario (el 97 % del catálogo): es el
// lado que no ensucia la cuenta. Igual `conTipoDeArticulo` lo llena siempre antes de
// escribir en BC.
test("sin el tipo del artículo, la línea de obra NO lleva proyecto", () => {
  const { lines } = payloadReplaceLines([item({ jobNo: "VB-5.01", taskNo: "1000", centroCosto: "VB-5.01" })]);
  assert.equal(lines[0].jobNo, "");
  assert.equal(lines[0].taskNo, "");
  assert.equal(lines[0].ccValue, "VB-5.01");
});

test("marcarInventariables: el tipo de BC decide, solo en artículos con obra", () => {
  const tipos = new Map([["M01-0147", "Inventory"], ["S24-0015", "Service"], ["M17-0008", "Non_x002D_Inventory"]]);
  const { lineas, sinTipo } = marcarInventariables([
    item({ itemNo: "m01-0147", jobNo: "VB-5.01", taskNo: "1000" }),
    item({ itemNo: "S24-0015", jobNo: "VB-5.01", taskNo: "1000" }),
    item({ itemNo: "M17-0008", jobNo: "VB-5.01", taskNo: "1000" }),
    item({ itemNo: "M01-0147" }),                                   // sin obra: no importa
    { tipo: "recurso", itemNo: "R-0001", jobNo: "VB-5.01", cantidad: 1, precio: 1 },
  ], tipos);
  assert.deepEqual(lineas.map((l) => l.inventariable), [true, false, false, undefined, undefined]);
  assert.deepEqual(sinTipo, []);
});

test("marcarInventariables: el artículo que BC no devolvió no se adivina", () => {
  const { lineas, sinTipo } = marcarInventariables([item({ itemNo: "X-404", jobNo: "VB-5.01", taskNo: "1" })], new Map());
  assert.equal(lineas[0].inventariable, undefined);
  assert.deepEqual(sinTipo, ["X-404"]);
});

test("llevaProyectoEnBc: solo el servicio con obra", () => {
  assert.equal(llevaProyectoEnBc({ tipo: "articulo", jobNo: "VB-5.01", inventariable: false }), true);
  assert.equal(llevaProyectoEnBc({ tipo: "articulo", jobNo: "VB-5.01", inventariable: true }), false);
  assert.equal(llevaProyectoEnBc({ tipo: "articulo", jobNo: "VB-5.01" }), false);
  assert.equal(llevaProyectoEnBc({ tipo: "articulo", jobNo: "", inventariable: false }), false);
  assert.equal(llevaProyectoEnBc({ tipo: "recurso", jobNo: "VB-5.01", inventariable: false }), false);
});

test("la línea con obra y sin almacén no cae al almacén de recepción por defecto", () => {
  process.env.BC_RECEPCION_LOCATION = "ALM-GRAL";
  assert.equal(lineasOrdenParaBc([lineaApp({ proyecto: "VN-L.42", taskNo: "2.7", almacen: "" })])[0].locationCode, "VN-L.42");
  delete process.env.BC_RECEPCION_LOCATION;
});

test("almacenDeLinea: la obra manda; sin obra, el elegido", () => {
  assert.equal(almacenDeLinea({ tipo: "articulo", proyecto: " VN-L.42 " }, "ALM-GRAL"), "VN-L.42");
  assert.equal(almacenDeLinea({ proyecto: "VN-L.42" }, "ALM-GRAL"), "VN-L.42");
  assert.equal(almacenDeLinea({ tipo: "articulo", proyecto: "" }, "ALM-GRAL"), "ALM-GRAL");
  assert.equal(almacenDeLinea({ tipo: "activo_fijo", proyecto: "MAQ" }, "ALM-GRAL"), "MAQ");
  assert.equal(almacenDeLinea({ tipo: "cargo", proyecto: "VN-L.42" }, "ALM-GRAL"), "ALM-GRAL");
});

// Sin locationCode el material no entra a ningún almacén y el stock no sube.
test("una línea sin almacén cae al almacén de recepción por defecto", () => {
  process.env.BC_RECEPCION_LOCATION = "ALM-GRAL";
  assert.equal(lineasOrdenParaBc([lineaApp({ almacen: "" })])[0].locationCode, "ALM-GRAL");
  delete process.env.BC_RECEPCION_LOCATION;
  assert.equal(lineasOrdenParaBc([lineaApp({ almacen: "" })])[0].locationCode, "");
});

test("el flete viaja como cargo, con su tipo y su método", () => {
  const [l] = lineasOrdenParaBc([lineaApp({ tipo: "cargo", articuloId: undefined, chargeNo: "TRANSPORTE", chargeMethod: "Amount", descripcion: "FLETE" })]);
  assert.equal(l.tipo, "cargo");
  assert.equal(l.chargeNo, "TRANSPORTE");
  assert.equal(l.chargeMethod, "Amount");
});

// El interruptor existe para apagar la creación en BC desde Azure sin desplegar (si
// la app de Producción volviera a crear el pedido, quedarían dos por orden).
test("crear en BC al enviar viene prendido y se apaga con 0/false/no", () => {
  delete process.env.BC_CREAR_AL_ENVIAR;
  assert.equal(crearEnBcAlEnviar(), true);
  for (const v of ["0", "false", "NO", " 0 "]) {
    process.env.BC_CREAR_AL_ENVIAR = v;
    assert.equal(crearEnBcAlEnviar(), false, v);
  }
  process.env.BC_CREAR_AL_ENVIAR = "1";
  assert.equal(crearEnBcAlEnviar(), true);
  delete process.env.BC_CREAR_AL_ENVIAR;
});

// ---- obra sin tarea: el pedido se crea en BC pero NO se puede lanzar -----------
// El codeunit no se niega: deja la línea con Job No. y sin Job Task No. y solo
// avisa. El error sale mucho después, cuando el aprobador le da lanzar. Por eso
// se corta antes de tocar BC.
test("una línea con obra y sin tarea se detecta antes de mandar nada a BC", () => {
  const malas = obrasSinTarea([
    item({ jobNo: "INF-HDAII", descripcion: "REMACHADORA" }),
    item({ jobNo: "VN-L.20", taskNo: "2.2" }),
    item({}),
  ]);
  assert.deepEqual(malas, ["REMACHADORA (obra INF-HDAII)"]);
});

test("el cargo no cuenta: el flete nunca lleva obra", () => {
  assert.deepEqual(obrasSinTarea([{ tipo: "cargo", chargeNo: "TRANSPORTE", cantidad: 1, precio: 5000, jobNo: "VN-L.20" }]), []);
});

// ---- línea sin unidad de compra ------------------------------------------------
// Igual que la tarea: BC crea el pedido y revienta al lanzarlo. Y acá NO se puede
// "dejar que BC ponga la del ítem": la cantidad y el precio están expresados en la
// unidad de COMPRA, así que caer a la unidad BASE convierte 1 estañón en 1 gramo.
test("una línea de artículo sin unidad se detecta antes de mandar nada a BC", () => {
  const malas = lineasSinUnidad([
    item({ unidad: "EST" }),
    item({ descripcion: "ADHESIVO EPÓXICO" }),
    item({ unidad: "   ", descripcion: "SELLADOR" }),
  ]);
  assert.deepEqual(malas, ["ADHESIVO EPÓXICO", "SELLADOR"]);
});

test("el cargo no cuenta: un Item Charge no lleva unidad de medida", () => {
  assert.deepEqual(lineasSinUnidad([{ tipo: "cargo", chargeNo: "TRANSPORTE", cantidad: 1, precio: 5000 }]), []);
});

// ---- línea sin almacén ---------------------------------------------------------
// El único de los tres que BC no castiga: crea el pedido, lo lanza y el material no
// entra a ningún lado. Se descubre semanas después, y se "arregla" rehaciendo el
// pedido en BC — que es lo que deja la orden de la app apuntando a un número muerto.
test("una línea de artículo sin almacén se detecta antes de mandar nada a BC", () => {
  const malas = lineasSinAlmacen([
    item({ locationCode: "VN-L.30" }),
    item({ locationCode: "", descripcion: "INODORO ONE PIECE" }),
    item({ locationCode: "   ", descripcion: "LAVAMANOS PEDESTAL" }),
  ]);
  assert.deepEqual(malas, ["INODORO ONE PIECE", "LAVAMANOS PEDESTAL"]);
});

test("el cargo no cuenta: un Item Charge no entra a ningún almacén", () => {
  assert.deepEqual(lineasSinAlmacen([{ tipo: "cargo", chargeNo: "TRANSPORTE", cantidad: 1, precio: 5000 }]), []);
});

// ---- Centro de Costo del encabezado -------------------------------------------
// El workflow de aprobación de BC (MS-POAPW-01) dispara por la dimensión CC del
// ENCABEZADO con valor *VN*/*VB*. Con el CC ya puesto en cada línea, el del
// encabezado es solo eso: el disparador. OJO: sale del `centroCosto`, NO del jobNo —
// una compra para stock tiene obra (el material queda apartado para ella) y no tiene
// Job No., y ese era justo el caso que se iba sin centro de costo.
test("el Centro de Costo del encabezado sale de la primera línea que tenga", () => {
  assert.equal(centroCostoDeOrden([item({}), item({ centroCosto: "VN-I.36" }), item({ centroCosto: "VB-5.01" })]).cc, "VN-I.36");
});

test("una compra sin obra en ninguna línea no lleva Centro de Costo", () => {
  assert.equal(centroCostoDeOrden([item({}), item({})]).cc, "");
});

test("el cargo no define el Centro de Costo", () => {
  assert.equal(centroCostoDeOrden([{ tipo: "cargo", chargeNo: "TRANSPORTE", cantidad: 1, precio: 5000, centroCosto: "VN-L.20" }]).cc, "");
});

// ---- variante requerida --------------------------------------------------------
// BC exige la variante al LANZAR, no al crear. Y hoy nueva/editar orden no tienen
// selector de variante: la línea llega con la que puso Ingeniería, o sin ninguna.
// Con una sola opción no hay nada que elegir; con varias, elegir el color/medida no
// es una decisión del servidor.
test("con UNA sola variante posible se pone sola: no hay nada que elegir", () => {
  const { lineas, ambiguas } = decidirVariantes(
    [item({ itemNo: "M17-0297" })],
    new Map([["M17-0297", ["STD"]]]),
  );
  assert.equal(lineas[0].variantCode, "STD");
  assert.deepEqual(ambiguas, []);
});

test("con VARIAS variantes se frena el envío y se listan las opciones", () => {
  const { lineas, ambiguas } = decidirVariantes(
    [item({ itemNo: "M17-0297", descripcion: "TUBO PVC" })],
    new Map([["M17-0297", ["AZUL", "BLANCO"]]]),
  );
  assert.equal(lineas[0].variantCode, undefined);
  assert.match(ambiguas[0], /TUBO PVC/);
  assert.match(ambiguas[0], /AZUL, BLANCO/);
});

test("el ítem sin variantes, o cuyo catálogo no contestó, pasa igual", () => {
  // Lista vacía = BC dijo "no tiene". Ausente del mapa = no se pudo consultar.
  const conVacia = decidirVariantes([item({ itemNo: "M01-0147" })], new Map([["M01-0147", []]]));
  const ausente = decidirVariantes([item({ itemNo: "M01-0147" })], new Map());
  for (const r of [conVacia, ausente]) {
    assert.deepEqual(r.ambiguas, []);
    assert.equal(r.lineas[0].variantCode, undefined);
  }
});

test("la variante que ya trae la línea no se toca ni se cuestiona", () => {
  const { lineas, ambiguas } = decidirVariantes(
    [item({ itemNo: "M17-0297", variantCode: "BLANCO" })],
    new Map([["M17-0297", ["AZUL", "BLANCO"]]]),
  );
  assert.equal(lineas[0].variantCode, "BLANCO");
  assert.deepEqual(ambiguas, []);
});

test("un cargo nunca lleva variante", () => {
  const { lineas, ambiguas } = decidirVariantes(
    [{ tipo: "cargo", chargeNo: "TRANSPORTE", cantidad: 1, precio: 5000 }],
    new Map([["TRANSPORTE", ["A", "B"]]]),
  );
  assert.equal((lineas[0] as any).variantCode, undefined);
  assert.deepEqual(ambiguas, []);
});

// ---- "el pedido tiene que estar Abierto" ---------------------------------------
// Registrar una factura empieza tocando el encabezado del pedido. En moneda
// extranjera, validar la fecha recalcula el tipo de cambio del día y BC reescribe
// los importes de las líneas — y eso exige el documento abierto. Este es el texto
// EXACTO con el que se cayó CP-005156 (USD) el 25 ago 2026; la app lo reconoce
// para reabrir y reintentar sola.
test("se reconoce el error de BC que pide el pedido abierto", () => {
  const real = `{"error":{"code":"Application_FieldValidationException","message":"Status must be equal to 'Open' in Purchase Header: Document Type=Order, No.=CP-005156. Current value is 'Released'. CorrelationId: 2c862382-d441-49d4-8fd0-b2450762c96e."}}`;
  assert.equal(bcPideAbierto(real), true);
  assert.equal(bcPideAbierto("El estado debe ser igual a 'Abierto' en Cabecera compra"), true);
  // El mensaje que arma la propia app al sincronizar el encabezado: es el mismo hecho
  // dicho en nuestras palabras, y tiene que disparar el reabrir-y-reintentar.
  assert.equal(bcPideAbierto("el pedido CP-005249 no está Abierto en Business Central (está Released) y así no se le puede cambiar el encabezado: reabrilo primero"), true);
  // El freno del codeunit al reescribir líneas, tal como llega (con la í escapada en el
  // JSON). Sin esto el reenvío dejaba las líneas viejas en BC.
  const replace = `BC 400: {"error":{"code":"Application_DialogException","message":"El pedido CP-000000 debe estar Abierto para reescribir l\\u00edneas. Estado actual: Released. Re\\u00e1brelo primero (AdelantePO_ReopenOrder).  CorrelationId:  00000000-0000-0000-0000-000000000000."}}`;
  assert.equal(bcPideAbierto(replace), true);
  // Un error cualquiera NO puede disparar la reapertura del pedido.
  assert.equal(bcPideAbierto(`{"error":{"message":"The field Vendor Invoice No. of table Purchase Header contains a value that cannot be found"}}`), false);
  assert.equal(bcPideAbierto(""), false);
});

// ---- y qué se hace con el pedido que se reabrió, si el reintento tampoco entra ----
// Lo delicado es qué NO se relanza: reabrir un pedido que esperaba la firma de
// Aprobación le CANCELA la solicitud, así que lanzarlo desde acá sería aprobarlo por
// la espalda. Sin esto, CP-005541 quedó Abierta en BC y "Lanzada" acá once días.
test("solo se vuelve a lanzar lo que estaba lanzado", () => {
  assert.equal(devolucionTrasFallo("lanzado"), "relanzar");
});

test("un pedido que ya estaba Abierto no lo rompimos nosotros: no se toca", () => {
  assert.equal(devolucionTrasFallo("abierto"), "nada");
});

test("el que esperaba aprobación NO se relanza: se avisa", () => {
  assert.equal(devolucionTrasFallo("pendiente-aprobacion"), "avisar");
});

test("si no se pudo leer cómo estaba, tampoco se adivina", () => {
  assert.equal(devolucionTrasFallo("desconocido"), "avisar");
});

// ---- la red de atrás: el des-lanzamiento que la app NO ve ----------------------
// El codeunit reabre el pedido por su cuenta para poder moverle la fecha de registro
// cuando es en divisa, así que la app puede recibir un error cualquiera y el pedido
// quedar Abierto sin que nada se lo haya dicho. Solo se repone lo que CONSTA que
// estaba lanzado (lo leyó el freno de encabezado al empezar el registro).
test("se repone el lanzamiento que el posteo se llevó puesto", () => {
  assert.equal(hayQueReponerLanzamiento("lanzado", "abierto"), true);
});

test("si sigue lanzado no hay nada que reponer", () => {
  assert.equal(hayQueReponerLanzamiento("lanzado", "lanzado"), false);
});

// Alguien lo mandó a aprobación en el medio: lanzarlo sería saltarse la firma.
test("si quedó esperando aprobación no se lanza", () => {
  assert.equal(hayQueReponerLanzamiento("lanzado", "pendiente-aprobacion"), false);
});

// Sin constancia de cómo estaba (freno apagado, o BC que no contestó al empezar) no
// se lanza nada: sería lanzar un pedido que a lo mejor nadie aprobó.
test("sin constancia de que estuviera lanzado, no se toca", () => {
  assert.equal(hayQueReponerLanzamiento(undefined, "abierto"), false);
  assert.equal(hayQueReponerLanzamiento("abierto", "abierto"), false);
  assert.equal(hayQueReponerLanzamiento("lanzado", "desconocido"), false);
});

// ---- centro de costo: los DOS tipos de pedido ----------------------------------
// Consumo inmediato: la obra viaja como Job No. (BC lo carga contra el proyecto).
// Para stock: el material entra a bodega APARTADO para esa obra, así que no puede
// llevar Job No. —BC exige tarea con él— pero sí tiene que llevar su centro de costo.
// Antes se sacaba el CC del Job No., o sea que el segundo caso se iba sin nada.
const ordLinea = (p: Partial<import("./types.ts").OrdenLinea> = {}): import("./types.ts").OrdenLinea => ({
  id: p.id ?? "ol1", tipo: p.tipo ?? "articulo", articuloId: p.articuloId ?? "M01-0147",
  descripcion: p.descripcion ?? "VARILLA", cantidad: p.cantidad ?? 5, unidad: p.unidad ?? "UND",
  almacen: p.almacen ?? "ALM-GRAL", precioUnitario: p.precioUnitario ?? 100, ivaPct: 13,
  cantidadRecibida: 0, cantidadFacturada: 0,
  proyecto: p.proyecto, taskNo: p.taskNo, pedidoLineaId: p.pedidoLineaId,
});

test("consumo directo: el centro de costo es su propia obra", () => {
  assert.equal(centroCostoDeLinea(ordLinea({ proyecto: "VN-L.20", taskNo: "2.2" })), "VN-L.20");
});

test("para stock: el centro de costo sale de la obra de la solicitud", () => {
  const l = ordLinea({ pedidoLineaId: "77" });          // sin obra propia (va al almacén)
  assert.equal(centroCostoDeLinea(l, new Map([["77", "VN-K.26"]])), "VN-K.26");
  assert.equal(centroCostoDeLinea(l), "");              // sin el mapa no se inventa nada
});

test("compra directa sin obra: no hay centro de costo que mandar", () => {
  assert.equal(centroCostoDeLinea(ordLinea({ pedidoLineaId: undefined })), "");
});

test("lineasOrdenParaBc: el CC viaja por línea, junto al jobNo cuando lo hay", () => {
  const ls = lineasOrdenParaBc(
    [ordLinea({ id: "a", proyecto: "VN-L.20", taskNo: "2.2" }), ordLinea({ id: "b", pedidoLineaId: "77" })],
    new Map([["77", "VN-K.26"]]),
  );
  assert.equal(ls[0].jobNo, "VN-L.20");
  assert.equal(ls[0].centroCosto, "VN-L.20");
  assert.equal(ls[1].jobNo, undefined);                 // stock: NUNCA como Job No.
  assert.equal(ls[1].centroCosto, "VN-K.26");
});

test("el payload manda la dimensión por línea (código + valor), y nada si no hay", () => {
  const { lines } = payloadReplaceLines([
    item({ centroCosto: "VN-K.26" }),
    item({ itemNo: "M02" }),
  ]);
  assert.equal(lines[0].ccValue, "VN-K.26");
  assert.equal(lines[0].ccCode, "CC");                  // BC_DIMENSION_CC, default CC
  // Sin centro de costo NO se manda la clave: mandarla vacía borraría la dimensión
  // que BC pone sola por el ítem o el almacén.
  assert.ok(!("ccValue" in lines[1]));
  assert.ok(!("ccCode" in lines[1]));
});

test("el encabezado toma un CC y avisa cuando la orden mezcla obras", () => {
  const uno = centroCostoDeOrden([item({ centroCosto: "VN-K.26" }), item({ centroCosto: "VN-K.26" })]);
  assert.equal(uno.cc, "VN-K.26");
  assert.deepEqual(uno.mezcla, []);
  const varias = centroCostoDeOrden([item({ centroCosto: "VN-K.26" }), item({ centroCosto: "VB-5.01" })]);
  assert.equal(varias.cc, "VN-K.26");                   // el primero: dispara el workflow
  assert.deepEqual(varias.mezcla, ["VN-K.26", "VB-5.01"]);
  assert.equal(centroCostoDeOrden([item({})]).cc, "");
});

// ── ALMACENES CON EL CC AMARRADO (CP-005293, CP-005492) ──────────────────────
// Un almacén puede tener en BC una dimensión predeterminada de CC con "Igual
// código", que obliga ese valor y ningún otro. Se declara con BC_CC_POR_ALMACEN
// porque es configuración de BC; vacía (el default) = no se fuerza nada.
// Pero una OBRA amarra el suyo igual, así que en un choque de verdad la línea no
// registra con ningún CC y el arreglo es en BC. Por eso la regla de la app es la
// que se mide en BC: cuando hay obra, gana la obra.
test("BC_CC_POR_ALMACEN: sin la env, ningún almacén fuerza nada", () => {
  delete process.env.BC_CC_POR_ALMACEN;
  assert.equal(ccForzadoDelAlmacen("F-MUEBLES"), "");
  assert.equal(ccForzadoDelAlmacen(""), "");
  assert.equal(ccForzadoDelAlmacen(undefined), "");
});

test("BC_CC_POR_ALMACEN: mapea almacén → valor forzado, y el atajo repite el código", () => {
  process.env.BC_CC_POR_ALMACEN = "F-MUEBLES=F-MUEBLES,VN-M.28";
  try {
    assert.equal(ccForzadoDelAlmacen("F-MUEBLES"), "F-MUEBLES");
    assert.equal(ccForzadoDelAlmacen(" f-muebles "), "F-MUEBLES");   // no importa cómo venga escrito
    assert.equal(ccForzadoDelAlmacen("VN-M.28"), "VN-M.28");         // atajo: sin "=", el valor es el mismo código
    assert.equal(ccForzadoDelAlmacen("ALM-GRAL"), "");               // el resto sigue igual
  } finally { delete process.env.BC_CC_POR_ALMACEN; }
});

// CONSUMO DIRECTO. Medido contra BC Production el 29 sep 2026: de 6 990 líneas YA
// REGISTRADAS con obra, 6 989 llevan CC = el código de la obra. Pisárselo con el del
// almacén es lo que trabó CP-005371, CP-005403, CP-005492 y CP-005701 — y no salvaba
// a F-MUEBLES, porque la obra VN-L.34 amarra el suyo con "Igual código" igual que el
// almacén. Lo que hace de una línea un consumo directo es el JOB NO., no que traiga
// centro de costo: una compra a stock también trae uno (el de la solicitud).
test("con Job No., el CC de la obra le gana al que amarra el almacén", () => {
  process.env.BC_CC_POR_ALMACEN = "F-MUEBLES=F-MUEBLES,ALM-GRAL=INV";
  try {
    const { lines } = payloadReplaceLines([
      item({ locationCode: "F-MUEBLES", jobNo: "VN-L.34", taskNo: "1000", centroCosto: "VN-L.34" }),
      item({ locationCode: "ALM-GRAL", jobNo: "INF-HDAII", taskNo: "13.2", centroCosto: "INF-HDAII" }),
      item({ locationCode: "ALM-BAR", jobNo: "GEN-BAR", taskNo: "1000", centroCosto: "GEN-BAR" }),
    ]);
    assert.equal(lines[0].ccValue, "VN-L.34");
    assert.equal(lines[1].ccValue, "INF-HDAII");   // era el bug de CP-005492: iba "INV"
    assert.equal(lines[2].ccValue, "GEN-BAR");     // ALM-BAR no amarra nada: era daño gratis
  } finally { delete process.env.BC_CC_POR_ALMACEN; }
});

// COMPRA PARA STOCK (CP-005336, 6 oct 2026). Sin Job No. el material entra al
// inventario del almacén, y el CC que trae la línea es el de la obra que la PIDIÓ,
// no el de un destino. BC no lo acepta: ALM-GRAL amarra INV con "Igual código" y la
// línea se traba al registrar, en manos de Bodega. Gana el almacén.
test("sin Job No., el CC del almacén le gana al de la obra que lo pidió", () => {
  process.env.BC_CC_POR_ALMACEN = "ALM-GRAL=INV,HER=HER";
  try {
    const { lines } = payloadReplaceLines([
      item({ locationCode: "ALM-GRAL", centroCosto: "PV-NOVARUM" }),
      item({ locationCode: "HER", centroCosto: "VN-L.34" }),
      item({ locationCode: "ALM-BAR", centroCosto: "GEN-BAR" }),
    ]);
    assert.equal(lines[0].ccValue, "INV");         // era CP-005336: iba "PV-NOVARUM" y no registraba
    assert.equal(lines[1].ccValue, "HER");
    assert.equal(lines[2].ccValue, "GEN-BAR");     // almacén que no amarra: la obra de la solicitud queda
  } finally { delete process.env.BC_CC_POR_ALMACEN; }
});

// Sin obra no hay a quién respetarle nada, y ahí el valor del almacén sí sirve: deja
// la línea con el CC que BC le va a exigir en vez de mandarla sin ninguno.
test("el almacén amarrado pone el CC cuando la línea no trae obra", () => {
  process.env.BC_CC_POR_ALMACEN = "HER";
  try {
    const { lines } = payloadReplaceLines([item({ locationCode: "HER" })]);
    assert.equal(lines[0].ccValue, "HER");
    assert.equal(lines[0].ccCode, "CC");
  } finally { delete process.env.BC_CC_POR_ALMACEN; }
});

// Y sin almacén amarrado tampoco se pierde nada: el CC de la solicitud viaja igual.
test("sin almacén amarrado, la compra a stock sigue llevando la obra que la pidió", () => {
  delete process.env.BC_CC_POR_ALMACEN;
  const { lines } = payloadReplaceLines([item({ locationCode: "ALM-GRAL", centroCosto: "PV-NOVARUM" })]);
  assert.equal(lines[0].ccValue, "PV-NOVARUM");
});

// ── El IVA de las líneas lo dice la orden ───────────────────────────────────
// Acá vivían las pruebas de la capa que reponía el grupo de IVA de antes de la
// reescritura. Se quitó el 9 sep 2026: nunca funcionó (escribía el VAT Identifier,
// que como código de grupo no existe) y ya no hace falta, porque el 0% de la orden
// viaja a BC solo. Lo que la reemplaza se prueba en bc-iva.test.ts.

// ── RECURSO Y ACTIVO FIJO ────────────────────────────────────────────────────
// Una compra directa puede ser un servicio (Resource) o un activo (Fixed Asset), no
// solo material. Son la MISMA línea de compra de BC con otro `Type`, pero con menos
// campos: lo que se prueba acá es qué se les manda y qué no.
//
// OJO con la historia: hasta el 10 sep 2026 acá decía que mandarles ALMACÉN "es lo
// que hace que BC rechace la línea". Era falso y nunca se probó contra BC — se leyó
// después el fuente de la Base Application 27.4 (viene dentro de los .app de
// .alpackages) y el campo "Location Code" de la línea de compra no tiene ninguna
// atadura al tipo; BC mismo le copia el del encabezado a cualquier línea. El almacén
// ahora VIAJA, porque es de donde BC saca la dimensión de centro de costo. Lo que
// sigue sin viajar es variante (es del catálogo de artículos), unidad en el activo
// fijo (no tiene) y obra en el activo fijo (esa sí la rechaza BC).
// LA OBRA NO VIAJA COMO Job No. en una línea de recurso, y no es un detalle: BC lo
// prohíbe fuera de artículo y cuenta contable (`VerifyLineTypeForJob` hace FieldError
// para Resource, Fixed Asset y Charge), y como la reescritura es TODO-O-NADA una sola
// línea así no se cae sola — tumba el pedido entero y BC se queda con las líneas
// viejas. Hasta el 10 sep 2026 la app se lo mandaba; no había explotado porque nadie
// había comprado un servicio contra una obra.
test("una línea de recurso viaja como Resource con almacén, y SIN obra ni tarea ni variante", () => {
  const { lines, omitidas } = payloadReplaceLines([item({
    tipo: "recurso", itemNo: "MO-0001", descripcion: "ALQUILER DE VAGONETA",
    cantidad: 3, precio: 45000, unidad: "dia",
    // Lo que NO debe viajar aunque venga puesto: obra y tarea (BC las rechaza en esta
    // línea) y variante (es del catálogo de artículos). La obra igual no se pierde:
    // sale como centro de costo, que se prueba aparte.
    jobNo: "VB-5.01", taskNo: "1000", variantCode: "AZUL",
    locationCode: "ALM-GRAL",
  })]);
  assert.equal(omitidas.length, 0);
  assert.deepEqual(lines[0], {
    type: "Resource", itemNo: "MO-0001", description: "ALQUILER DE VAGONETA",
    locationCode: "ALM-GRAL",
    quantity: 3, directUnitCost: 45000, lineDiscountPct: 0,
    unitOfMeasureCode: "DIA",
  });
});

// El otro lado de lo mismo: la obra de esas líneas no se tira, viaja como DIMENSIÓN.
test("la obra de un recurso o un activo fijo viaja como centro de costo", () => {
  const { lines } = payloadReplaceLines([
    item({ tipo: "recurso", itemNo: "MO-0001", jobNo: "VB-5.01", centroCosto: "VB-5.01" }),
    item({ tipo: "activo_fijo", itemNo: "AF-000123", centroCosto: "VB-5.01" }),
  ]);
  assert.equal(lines[0].ccValue, "VB-5.01");
  assert.equal(lines[1].ccValue, "VB-5.01");
  assert.equal(lines[0].jobNo, undefined);
});

test("una línea de activo fijo viaja como Fixed Asset con almacén, sin obra ni unidad", () => {
  const { lines, omitidas } = payloadReplaceLines([item({
    tipo: "activo_fijo", itemNo: "AF-000123", descripcion: "COMPRESOR 5HP",
    cantidad: 1, precio: 890000, unidad: "UND",
    // El almacén SÍ viaja (es la fuente de la dimensión de centro de costo). La obra
    // no: BC rechaza Job No. en una línea de activo fijo, lo costea el libro de
    // depreciación.
    jobNo: "VB-5.01", taskNo: "1000", locationCode: "ALM-GRAL",
  })]);
  assert.equal(omitidas.length, 0);
  assert.deepEqual(lines[0], {
    type: "Fixed Asset", itemNo: "AF-000123", description: "COMPRESOR 5HP",
    locationCode: "ALM-GRAL",
    quantity: 1, directUnitCost: 890000, lineDiscountPct: 0,
  });
});

// El caso de CP-005454: la línea de activo fijo salió a BC sin almacén y allá quedó
// sin centro de costo. Con la orden llevando su almacén de recepción, la línea lo
// lleva también — sin que nadie tenga que elegir nada nuevo en la pantalla.
test("el activo fijo sin almacén propio no inventa uno, pero tampoco lo pierde si la orden lo trae", () => {
  const sin = payloadReplaceLines([item({ tipo: "activo_fijo", itemNo: "AF-0190", locationCode: "" })]);
  assert.equal(sin.lines[0].locationCode, "");
  const con = payloadReplaceLines([item({ tipo: "activo_fijo", itemNo: "AF-0190", locationCode: "F-MAD-NUE" })]);
  assert.equal(con.lines[0].locationCode, "F-MAD-NUE");
});

// Sin N.º el codeunit se salta la línea EN SILENCIO: el pedido queda en BC con una
// línea de menos y nadie se entera hasta que llega la factura del proveedor (así se
// perdió una línea de CP-005172). Se omite avisando, y el aviso dice de qué tipo era.
test("un recurso o un activo fijo sin N.º se omite avisando de qué tipo era", () => {
  const { lines, omitidas } = payloadReplaceLines([
    item({ tipo: "recurso", itemNo: "", descripcion: "SERVICIO SIN CÓDIGO" }),
    item({ tipo: "activo_fijo", itemNo: "  ", descripcion: "ACTIVO SIN CÓDIGO" }),
  ]);
  assert.equal(lines.length, 0);
  assert.equal(omitidas.length, 2);
  assert.match(omitidas[0], /SERVICIO SIN CÓDIGO \(sin Nº de recurso\)/);
  assert.match(omitidas[1], /ACTIVO SIN CÓDIGO \(sin Nº de activo fijo\)/);
});

// Los frenos previos a tocar BC estaban escritos como "todo lo que no es cargo", y
// con solo dos tipos daba lo mismo. Con cuatro ya no: exigirle unidad de compra o
// almacén a un activo fijo dejaba la orden sin poder enviarse a aprobación por un
// dato que en esa línea es opcional (el almacén ahora viaja si la orden lo tiene,
// pero su ausencia no rompe nada: BC no lo exige fuera del material inventariable).
test("los frenos de unidad y almacén son solo del artículo", () => {
  const lineas: LineaReplaceBc[] = [
    item({ tipo: "recurso", itemNo: "MO-0001", unidad: "", locationCode: "" }),
    item({ tipo: "activo_fijo", itemNo: "AF-000123", unidad: "", locationCode: "" }),
  ];
  assert.deepEqual(lineasSinUnidad(lineas), []);
  assert.deepEqual(lineasSinAlmacen(lineas), []);
  // Y el del artículo sigue en pie: es el que evita el error de 255.000×.
  assert.equal(lineasSinUnidad([item({ unidad: "" })]).length, 1);
  assert.equal(lineasSinAlmacen([item({ locationCode: "" })]).length, 1);
});

// La tarea se le exige SOLO al artículo: es el único tipo cuya obra viaja como Job No.,
// y el Job No. es el que BC no acepta sin tarea. Al recurso se le exigía, y era peor que
// inútil: lo obligaba a llevar justo el dato que tumba la reescritura completa.
test("la obra sin tarea frena al artículo y a nadie más", () => {
  assert.equal(obrasSinTarea([item({ tipo: "articulo", jobNo: "VB-5.01", taskNo: "" })]).length, 1);
  assert.deepEqual(obrasSinTarea([item({ tipo: "recurso", jobNo: "VB-5.01", taskNo: "" })]), []);
  assert.deepEqual(obrasSinTarea([item({ tipo: "activo_fijo", jobNo: "VB-5.01", taskNo: "" })]), []);
});

// Las variantes son del catálogo de artículos: preguntarlas por un recurso no tiene
// sentido y resolverle una sería inventarle un dato que BC va a rechazar.
test("la resolución de variantes no toca al recurso ni al activo fijo", () => {
  const catalogo = new Map([["MO-0001", ["A", "B"]], ["AF-000123", ["X"]]]);
  const { lineas, ambiguas } = decidirVariantes([
    item({ tipo: "recurso", itemNo: "MO-0001" }),
    item({ tipo: "activo_fijo", itemNo: "AF-000123" }),
  ], catalogo);
  assert.deepEqual(ambiguas, []);
  assert.equal(lineas[0].variantCode, undefined);
  assert.equal(lineas[1].variantCode, undefined);
});

// El tipo tiene que llegar hasta el payload: `lineasOrdenParaBc` es el traductor que
// usan TANTO el envío a aprobación como el edit, y si ahí se aplana a "articulo", BC
// busca un artículo con el N.º del recurso y rechaza la reescritura completa.
test("lineasOrdenParaBc conserva el tipo de cada línea", () => {
  const linea = (p: Partial<OrdenLinea>): OrdenLinea => ({
    id: "1", tipo: "articulo", articuloId: "M01-0147", descripcion: "VARILLA",
    cantidad: 1, unidad: "UND", almacen: "ALM-GRAL", precioUnitario: 100, ivaPct: 13,
    cantidadRecibida: 0, cantidadFacturada: 0, ...p,
  });
  const out = lineasOrdenParaBc([
    linea({}),
    linea({ id: "2", tipo: "recurso", articuloId: "MO-0001" }),
    linea({ id: "3", tipo: "activo_fijo", articuloId: "AF-000123" }),
    linea({ id: "4", tipo: "cargo", chargeNo: "01" }),
  ]);
  assert.deepEqual(out.map((l) => l.tipo), ["articulo", "recurso", "activo_fijo", "cargo"]);
});

// ── N.º MÁQUINA: EL REPUESTO TIENE DUEÑO ─────────────────────────────────────
// En BC el equipo que consume el repuesto viaja en la LÍNEA del pedido (Purchase
// Line."GomEqp Machine No.", del parque de maquinaria de Goom), no en el encabezado.
// Es el dato con el que la maquinaria arma su historial de costos: si se queda en el
// SQL de la app, en BC el gasto no tiene dueño y ninguna máquina sabe qué le costó.
// Estas pruebas cuidan el contrato de las cuatro puntas: `maquinaNo` en la app,
// `maquinaNo` en el linesJson, la columna de SQL y el campo de BC.
//
// Desde el 14 dic 2026 la máquina va en la línea de compra SOLO si la línea lleva
// Proyecto: Goom no deja registrar una compra con máquina y sin Project No. El
// repuesto de inventario (al almacén, sin Proyecto) deja la máquina en la orden y la
// liquidación la pone en el diario de proyectos (lib/liquidar-obra.ts).
const servicioDeObra = (p: Partial<LineaReplaceBc> = {}) =>
  item({ itemNo: "S24-0001", jobNo: "MAQ", taskNo: "CMAQ", locationCode: "MAQ", inventariable: false, ...p });

test("la línea que va con Proyecto lleva el N.º de máquina a BC", () => {
  const { lines, omitidas } = payloadReplaceLines([servicioDeObra({ maquinaNo: "MAQ00017" })]);
  assert.equal(omitidas.length, 0);
  assert.equal(lines[0].jobNo, "MAQ");
  assert.equal(lines[0].maquinaNo, "MAQ00017");
});

test("el repuesto de inventario NO lleva la máquina a BC: va sin Proyecto y Goom no lo dejaría registrar", () => {
  for (const l of [
    item({ jobNo: "MAQ", taskNo: "CMAQ", locationCode: "MAQ", inventariable: true, maquinaNo: "MAQ00017" }),
    item({ jobNo: "MAQ", taskNo: "CMAQ", locationCode: "MAQ", maquinaNo: "MAQ00017" }),   // sin dato = inventario
    item({ maquinaNo: "MAQ00017" }),                                                       // sin obra
  ]) {
    const { lines } = payloadReplaceLines([l]);
    assert.equal(lines[0].jobNo, "");
    assert.ok(!("maquinaNo" in lines[0]));
  }
});

// El código sale del catálogo que la app le lee a BC, así que ya viene escrito como
// allá lo tiene: solo se le quitan los espacios (mismo criterio que la variante).
test("el N.º de máquina viaja sin espacios y sin cambiarle la caja", () => {
  assert.equal(payloadReplaceLines([servicioDeObra({ maquinaNo: " MAQ00017 " })]).lines[0].maquinaNo, "MAQ00017");
});

// Vacía NO se manda, por lo mismo que la unidad y la variante: una clave en blanco
// no es "dejá lo que había", es borrarlo.
test("sin máquina NO se manda la clave", () => {
  for (const v of [undefined, "", "   "]) {
    const { lines } = payloadReplaceLines([servicioDeObra({ maquinaNo: v })]);
    assert.ok(!("maquinaNo" in lines[0]), String(v));
  }
});

// Al cargo no se le manda máquina aunque la orden la traiga: el cargo es uno solo
// para todo el pedido y BC le reescribe cantidad y precio al repartirlo, así que
// amarrarlo a una máquina diría que el flete de tres máquinas fue de una sola.
test("una línea de cargo NO lleva máquina, aunque venga puesta", () => {
  const { lines, omitidas } = payloadReplaceLines([{
    tipo: "cargo", chargeNo: "FLETE", descripcion: "FLETE / TRANSPORTE",
    cantidad: 1, precio: 45000, maquinaNo: "MAQ00017",
  }]);
  assert.equal(omitidas.length, 0);
  assert.ok(!("maquinaNo" in lines[0]));
});

// El activo fijo tampoco: la máquina que se COMPRA es el activo, no el destino del
// gasto. El recurso sí, que es el torno o la soldadura que se le pagó a un tercero
// POR esa máquina.
test("el recurso lleva máquina y el activo fijo no", () => {
  const { lines } = payloadReplaceLines([
    item({ tipo: "recurso", itemNo: "MO-0001", jobNo: "VB-5.01", taskNo: "1000", maquinaNo: "MAQ00017" }),
    item({ tipo: "activo_fijo", itemNo: "AF-000123", maquinaNo: "MAQ00017" }),
  ]);
  assert.equal(lines[0].maquinaNo, "MAQ00017");
  assert.ok(!("maquinaNo" in lines[1]));
});

// Tres repuestos para tres máquinas son TRES líneas, una por máquina (lib/maquinas.ts):
// en una sola el costo queda sin dueño. El payload tiene que respetar ese reparto.
test("una línea por máquina llega a BC como una línea por máquina", () => {
  const { lines } = payloadReplaceLines([
    servicioDeObra({ cantidad: 1, maquinaNo: "MAQ00017" }),
    servicioDeObra({ cantidad: 1, maquinaNo: "MAQ00018" }),
    servicioDeObra({ cantidad: 1, maquinaNo: "MAQ00020" }),
  ]);
  assert.deepEqual(lines.map((l) => l.maquinaNo), ["MAQ00017", "MAQ00018", "MAQ00020"]);
});

// El traductor app → BC es el que usan TANTO el envío a aprobación como el edit. Si
// no copia la máquina, el N.º que eligió Proveeduría muere en el SQL de la app.
test("lineasOrdenParaBc copia el N.º de máquina de la línea de la orden", () => {
  const [conMaquina, sinMaquina] = lineasOrdenParaBc([
    lineaApp({ maquinaNo: "MAQ00017", maquinaNombre: "EXCAVADORA CAT 320" }),
    lineaApp({ id: "2" }),
  ]);
  assert.equal(conMaquina.maquinaNo, "MAQ00017");
  assert.equal(sinMaquina.maquinaNo, undefined);
  // El nombre del parque es rótulo de pantalla: no tiene a dónde llegar en BC y no
  // debe colarse en el tipo que viaja (LineaReplaceBc no lo tiene).
  assert.ok(!("maquinaNombre" in conMaquina));
});

// De punta a punta, que es lo que importa: de la OrdenLinea de SQL al JSON que
// recibe el codeunit, sin pasos manuales en el medio.
test("de la línea de la orden al linesJson, la máquina no se pierde (servicio con Proyecto)", () => {
  // `inventariable` lo pone `conTipoDeArticulo` con el Item.Type de BC justo antes
  // de escribir; acá se simula un servicio (no inventario), que sí va con Proyecto.
  const { lines } = payloadReplaceLines(lineasOrdenParaBc([
    lineaApp({ maquinaNo: "MAQ00017", maquinaNombre: "EXCAVADORA CAT 320", proyecto: "MAQ", taskNo: "CMAQ" }),
  ]).map((l) => ({ ...l, inventariable: false })));
  assert.equal(lines[0].jobNo, "MAQ");
  assert.equal(lines[0].maquinaNo, "MAQ00017");
  // Y así es como sale en el body real: `linesJson` es un STRING con el JSON escapado.
  assert.match(JSON.stringify({ lines }), /"maquinaNo":"MAQ00017"/);
});

// ─── Bodegas F- de fábrica → ALM-FAB (24-nov-2026) ────────────────────────────
// CP-006911/006914 se crearon y recibieron en F-METALES/F-MADERAS después del
// traslado, y CP-006892 volvió a F-AGREGADO porque un guardado reescribió la línea.
test("stock de producto en una F-: viaja a ALM-FAB con el CC de ALM-FAB", () => {
  process.env.BC_CC_POR_ALMACEN = "ALM-GRAL=INV,ALM-FAB=INV,F-MADERAS=F-MADERAS,F-AGREGADO=F-AGREGADO";
  try {
    const { lines } = payloadReplaceLines([
      item({ locationCode: "F-MADERAS", centroCosto: "VN-L.13" }),
      item({ locationCode: "f-agregado" }),
    ]);
    assert.equal(lines[0].locationCode, "ALM-FAB");
    assert.equal(lines[0].ccValue, "INV");
    assert.equal(lines[1].locationCode, "ALM-FAB");
    assert.equal(lines[1].ccValue, "INV");
  } finally { delete process.env.BC_CC_POR_ALMACEN; }
});

test("compra a proyecto en una obra F- y líneas que no son producto: no se tocan", () => {
  const { lines } = payloadReplaceLines([
    item({ locationCode: "F-MAD-NUE", jobNo: "F-MAD-NUE", taskNo: "EM-01", centroCosto: "F-MAD-NUE" }),
    { tipo: "recurso", itemNo: "EQ-0133", cantidad: 1, precio: 500, locationCode: "F-METALES" },
  ]);
  assert.equal(lines[0].locationCode, "F-MAD-NUE");
  assert.equal(lines[1].locationCode, "F-METALES");
});

test("almacenDeLinea: el stock en una F- pasa a ALM-FAB; la obra F- y el cargo no", () => {
  assert.equal(almacenDeLinea({ tipo: "articulo", proyecto: "" }, "F-MADERAS"), "ALM-FAB");
  assert.equal(almacenDeLinea({ proyecto: "" }, " F-METALES "), "ALM-FAB");
  assert.equal(almacenDeLinea({ tipo: "articulo", proyecto: "F-MAD-NUE" }, "ALM-GRAL"), "F-MAD-NUE");
  assert.equal(almacenDeLinea({ tipo: "cargo", proyecto: "" }, "F-MADERAS"), "F-MADERAS");
  assert.equal(almacenDeLinea({ tipo: "recurso", proyecto: "" }, "F-PREFA"), "F-PREFA");
  assert.equal(almacenDeLinea({ tipo: "articulo", proyecto: "" }, "ALM-GRAL"), "ALM-GRAL");
});

test("lineasOrdenParaBc: una orden vieja de stock en F- sale hacia BC en ALM-FAB", () => {
  const l = { id: "1", tipo: "articulo", articuloId: "M01-0099", descripcion: "TUBO", cantidad: 3, unidad: "UND",
    precioUnitario: 100, almacen: "F-METALES" } as unknown as OrdenLinea;
  assert.equal(lineasOrdenParaBc([l])[0].locationCode, "ALM-FAB");
});

test("selector de recepción: sin las F-, salvo la que ya tenía la orden", () => {
  const list = [{ codigo: "ALM-GRAL" }, { codigo: "ALM-FAB" }, { codigo: "F-MADERAS" }, { codigo: "F-METALES" }, { codigo: "VN-L.13" }];
  assert.deepEqual(almacenesElegibles(list).map((a) => a.codigo), ["ALM-GRAL", "ALM-FAB", "VN-L.13"]);
  assert.deepEqual(almacenesElegibles(list, "F-METALES").map((a) => a.codigo), ["ALM-GRAL", "ALM-FAB", "F-METALES", "VN-L.13"]);
  assert.equal(almacenVigente("F-PREFA"), "ALM-FAB");
  assert.equal(almacenVigente("ALM-CAST"), "ALM-CAST");
  assert.equal(almacenVigente(""), "");
});
