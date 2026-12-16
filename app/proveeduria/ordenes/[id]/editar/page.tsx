"use client";

import { useParams, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, Card, EmptyState, Field, Input, Modal, Select, Textarea, useToast, Skeleton } from "@/components/ui";
import { DestinoLinea } from "@/components/destino-linea";
import { AgregarLineasSolicitud } from "@/components/agregar-lineas-solicitud";
import { IconWarning } from "@/components/icons";
import { Combobox } from "@/components/combobox";
import { CampoMaquina, RepartoMaquinasModal, nombreDeMaquina, useMaquinasBc } from "@/components/maquina-linea";
import { useStore } from "@/lib/store";
import { cuenta, etiquetaTipoLinea, money, num, ordenEsDirecta, ordenEsperaCorreccion, lineasCorregidasDeOrden, ordenPedidos, almacenesParaRecepcion, almacenesElegibles, almacenVigente, almacenDeLinea, esAlmacenFisico, repartoDeLineaSolicitud, pedidoLineaPendiente, obraDeLinea, obraParaOrden, ultimoPrecioProveedor, monedaApp, numeroOrden, MONEDAS } from "@/lib/helpers";
import { precioEnUnidad, precioEntreUnidades, cantidadEntreUnidades, equivalencia, equivalenciaDeUnidad, mismaMoneda, codigoDeItem, opcionesDeUnidad, type UnidadDeItem, type PrecioRef } from "@/lib/unidad";
import { useVariantes } from "@/lib/use-variantes";
import { useSalida } from "@/lib/use-volver";
import { PrioridadTag } from "@/components/prioridad";
import type { LineaDeMaquina } from "@/lib/maquinas";
import type { OrdenLinea, Prioridad } from "@/lib/types";

// OJO con los dos campos de destino, que NO son lo mismo (y estaban pegados en uno):
//   almacen  -> locationCode: DÓNDE entra el material en BC.
//   proyecto -> Project No. (Job): a qué OBRA se carga como consumo. Opcional, y
//               tiene que existir en BC.
// `maquinaNo` no es ninguna de las dos: es el "N.º máquina" (parque GomEqp) que BC
// lleva en la LÍNEA, o sea QUÉ EQUIPO se come el repuesto. Tiene que estar en la fila
// porque esta pantalla REESCRIBE el pedido en BC con lo que haya acá: un Row sin
// máquina significa que reabrir y guardar una orden le borra la máquina a la línea
// —en el SQL y en BC—, que es peor que no tener el campo.
interface Row { key: string; tipo: OrdenLinea["tipo"]; articuloId: string; variantCode?: string; descripcion: string; unidad: string; unidadBase?: string; factorCompra?: number; almacen: string; cantidad: string; precio: string; iva: string; descuento: string; proyecto?: string; taskNo?: string; obraCasa?: string; maquinaNo?: string; maquinaNombre?: string; pedidoLineaId?: string; pedidoNumero?: string; }
// Cargo de producto (Item Charge de BC) de la orden: flete, servicio de corte,
// impuestos de exterior… Va en su propio estado y no en `rows` porque casi toda la
// lógica de las filas (variantes, unidades, último precio, tarea, saldo de la
// solicitud) es de material y no aplica; pero se MUESTRA en la misma tabla, abajo,
// como lo muestra el detalle de la orden. `chargeMethod` y `almacen` se conservan
// tal cual vienen: la pantalla no los edita.
// `cc` es el CENTRO DE COSTO del cargo, el único destino que tiene en BC: ahí no lleva
// obra (no acepta Job No.) ni almacén. Se guarda en la obra de la línea (`proyecto`)
// y viaja como dimensión CC. Vacío = el de las líneas (ver `dimensionDeCargo` en
// lib/bc.ts).
interface CargoRow { key: string; chargeNo: string; descripcion: string; cantidad: string; precio: string; iva: string; unidad: string; chargeMethod?: string; almacen?: string; cc?: string; }
type Obra = { codigo: string; nombre: string };
type Tarea = { jobTaskNo: string; descripcion: string; tipo: string };
const uid = () => Math.random().toString(36).slice(2, 9);

const filasDeCargos = (lineas: OrdenLinea[]): CargoRow[] =>
  lineas.filter((l) => l.tipo === "cargo").map((l) => ({
    key: l.id, chargeNo: l.chargeNo ?? "", descripcion: l.descripcion ?? "",
    cantidad: String(l.cantidad > 0 ? l.cantidad : 1), precio: String(l.precioUnitario), iva: String(l.ivaPct ?? 13),
    unidad: l.unidad || "UND", chargeMethod: l.chargeMethod, almacen: l.almacen, cc: l.proyecto,
  }));

// Líneas de la orden -> filas editables. Se usa en el estado inicial y al hidratar.
//
// Entra TODO lo que no es cargo (material, recurso, activo fijo). Con el filtro
// `tipo === "articulo"` que tenía antes, editar una orden que llevara un servicio o
// un activo fijo no solo no lo mostraba: al guardar, `ls` se armaba con estas filas
// y la línea desaparecía del SQL y del pedido en BC sin que nadie lo viera.
const filasDeOrden = (lineas: OrdenLinea[]): Row[] =>
  lineas.filter((l) => l.tipo !== "cargo").map((l) => ({
    key: l.id, tipo: l.tipo, articuloId: l.articuloId ?? "", variantCode: l.variantCode, descripcion: l.descripcion, unidad: l.unidad,
    unidadBase: l.unidadBase, factorCompra: l.factorCompra, almacen: l.almacen ?? "",
    cantidad: String(l.cantidad), precio: String(l.precioUnitario), iva: String(l.ivaPct ?? 13), descuento: String(l.descuentoPct ?? 0),
    proyecto: l.proyecto, taskNo: l.taskNo,
    // LA CASA de la solicitud de origen: se MUESTRA y no se guarda (no es Job No.,
    // no viaja a BC). Sin esto, la obra que eligió el ingeniero para una compra de
    // almacén desaparecía de la pantalla apenas la orden existía.
    obraCasa: l.obraSolicitud,
    // La MÁQUINA de la línea entra igual que la obra: lo que no se copie acá se
    // pierde al guardar (ver el comentario del Row). El nombre es solo rótulo; si la
    // orden viene del SQL no lo trae y se resuelve contra el parque de BC.
    maquinaNo: l.maquinaNo, maquinaNombre: l.maquinaNombre,
    pedidoLineaId: l.pedidoLineaId, pedidoNumero: l.pedidoNumero,
  }));

// El almacén/centro de costo que comparten las líneas de artículo, o "" si tienen
// varios. Es la única verdad: `almacenRecepcion` del encabezado no se guarda en el
// SQL, así que el selector arrancaba SIEMPRE en ALM-GRAL, y como además no se
// mandaba a ninguna parte, cambiarlo no movía nada ni acá ni en BC.
function almacenComun(lineas: OrdenLinea[]): string {
  // Solo las de ARTÍCULO: un recurso o un activo fijo no entran a ninguna bodega y
  // van sin almacén, así que contarlas dejaría el selector vacío ("varios").
  const articulos = lineas.filter((l) => l.tipo === "articulo");
  // Y de esas, las que NO van a una obra: las otras entran al almacén de su obra y el
  // selector no las mueve (ver `almacenDeLinea`), así que contarlas haría que una
  // orden mixta saliera siempre "varios". Si todas van a obra, se muestran igual.
  const sinObra = articulos.filter((l) => !(l.proyecto ?? "").trim());
  const codigos = [...new Set((sinObra.length ? sinObra : articulos).map((l) => (l.almacen ?? "").trim()))];
  return codigos.length === 1 ? codigos[0] : "";
}

export default function EditarOrdenPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const toast = useToast();
  // Salir de acá NUNCA deja esta pantalla en el historial: después de guardar, la
  // orden ya no está Abierta y volver a caer en Editar es la pantalla "No se puede
  // editar" (lo que pasaba con el `push` que había).
  const salirALaOrden = useSalida(`/proveeduria/ordenes/${id}`);
  const { ordenes, proveedores, almacenes, recepciones, pedidos, updateOrden, cargando } = useStore();
  const orden = ordenes.find((o) => o.id === id);
  // id del pedido (solicitud) de origen de una línea, para enlazar a su detalle.
  const pedidoIdDe = (pedidoLineaId?: string, pedidoNumero?: string) =>
    (pedidoLineaId && pedidos.find((p) => p.lineas.some((l) => l.id === pedidoLineaId))?.id)
    || (pedidoNumero && pedidos.find((p) => p.numero === pedidoNumero)?.id)
    || null;

  const [bcProv, setBcProv] = useState<typeof proveedores | null>(null);
  const [itemsBc, setItemsBc] = useState<{ code: string; descripcion: string; unidad: string; unidadBase?: string; factorCompra?: number }[]>([]);
  // Unidades de cada material tal como están en BC, para poder cambiar con cuál se
  // le pide al proveedor sin salir de la corrección de la orden.
  const [unidadesPorItem, setUnidadesPorItem] = useState<Record<string, UnidadDeItem[]>>({});
  const unidadesPedidasRef = useRef<Set<string>>(new Set());
  const [bcAlm, setBcAlm] = useState<typeof almacenes | null>(null);
  // Obras y sus tareas (Job No. / Job Task No. de BC), para el diálogo de destino.
  const [obras, setObras] = useState<Obra[]>([]);
  const [tareasPorObra, setTareasPorObra] = useState<Record<string, Tarea[]>>({});
  // Línea cuyo destino (obra + tarea + máquina) se está corrigiendo (null = cerrado).
  const [editObra, setEditObra] = useState<Row | null>(null);
  // Cargo cuyo centro de costo se está eligiendo (null = cerrado).
  const [editCargoCC, setEditCargoCC] = useState<CargoRow | null>(null);
  // Línea que se está repartiendo entre varias máquinas (null = cerrado).
  const [reparto, setReparto] = useState<Row | null>(null);
  // Parque de maquinaria de BC. Se pide aparte de los catálogos de abajo porque la
  // primera lectura del día tarda ~70 s; el hook se encarga de seguir preguntando.
  const { maquinas: catMaq, cargando: maqCargando } = useMaquinasBc();
  // Diálogo para SUMARLE a la orden líneas de solicitud que quedaron pendientes.
  const [addOpen, setAddOpen] = useState(false);
  const [itemCharges, setItemCharges] = useState<{ no: string; descripcion: string }[]>([]);
  useEffect(() => {
    fetch("/api/bc/vendors").then((r) => (r.ok ? r.json() : { proveedores: [] })).then((d) => { if (Array.isArray(d.proveedores) && d.proveedores.length) setBcProv(d.proveedores); }).catch(() => {});
    // Igual que en compra directa: la unidad que manda es la de COMPRA de BC.
    fetch("/api/bc/items").then((r) => (r.ok ? r.json() : { items: [] })).then((d) => { if (Array.isArray(d.items)) setItemsBc(d.items.map((i: any) => ({ code: i.code, descripcion: i.descripcion, unidad: (i.unidadCompra || i.unidad || "UND"), unidadBase: i.unidad || undefined, factorCompra: i.factorCompra }))); }).catch(() => {});
    fetch("/api/bc/almacenes").then((r) => (r.ok ? r.json() : { almacenes: [] })).then((d) => { if (Array.isArray(d.almacenes) && d.almacenes.length) setBcAlm(d.almacenes); }).catch(() => {});
    // Obras (Job No.) para poder CORREGIR el destino de una línea: una orden que se
    // mandó con la obra o la tarea equivocada se arreglaba borrándola y armándola
    // de nuevo, porque acá el destino era solo texto.
    fetch("/api/bc/obras").then((r) => (r.ok ? r.json() : { obras: [] }))
      .then((d) => { if (Array.isArray(d.obras)) setObras(d.obras.map((o: any) => ({ codigo: o.codigo, nombre: o.nombre }))); }).catch(() => {});
    // Tipos de cargo de producto (Item Charge de BC), los mismos que ofrece compra
    // directa: sin esto la pantalla solo sabía decir "flete" y no había forma de ver
    // ni de corregir qué cargo trae la orden.
    fetch("/api/bc/itemcharges").then((r) => (r.ok ? r.json() : { itemCharges: [] }))
      .then((d) => { if (Array.isArray(d.itemCharges)) setItemCharges(d.itemCharges); }).catch(() => {});
  }, []);
  const catProv = bcProv ?? proveedores;
  const catAlm = almacenesParaRecepcion(bcAlm ?? almacenes);

  const [proveedorId, setProveedorId] = useState(orden?.proveedorId ?? "");
  const [currency, setCurrency] = useState(monedaApp(orden?.currencyCode));
  // Los cargos de producto de la orden, TODOS y como líneas. NO son siempre flete:
  // pueden ser impuestos de exterior, servicio de corte, etc. — el tipo es un Item
  // Charge real de BC. Antes esta pantalla editaba solo el primero, desde un campo
  // "Monto del cargo" arriba: la línea no salía en la tabla (el detalle sí la
  // muestra), los demás cargos no se veían, y no había cómo sumarle otro a la orden.
  // Se edita cantidad × precio, igual que en compra directa: un cargo puede venir
  // como 17 × ₡1 121,00 y no como 1 × ₡19 057,00.
  const [cargoRows, setCargoRows] = useState<CargoRow[]>(filasDeCargos(orden?.lineas ?? []));
  // Una orden vieja de stock en una bodega F- abre ya en ALM-FAB (`almacenVigente`).
  const [almacen, setAlmacen] = useState(almacenVigente(almacenComun(orden?.lineas ?? [])));
  const [observaciones, setObservaciones] = useState(orden?.observaciones ?? "");
  const [notaInterna, setNotaInterna] = useState(orden?.notaInterna ?? "");
  const [prioridad, setPrioridad] = useState<Prioridad>(orden?.prioridad ?? "normal");
  const [rows, setRows] = useState<Row[]>(filasDeOrden(orden?.lineas ?? []));

  // Si la orden llega DESPUÉS del primer render (modo API: el bootstrap tarda, o se
  // entra por link directo), los useState de arriba ya corrieron con `undefined` y el
  // formulario quedaba VACÍO aunque la orden tuviera datos. Se rellena UNA sola vez,
  // cuando aparece; después no se vuelve a tocar, para no pisar lo que el usuario
  // escribió cuando el auto-refresh trae la orden de nuevo.
  const hidratado = useRef(false);
  useEffect(() => {
    if (!orden || hidratado.current) return;
    hidratado.current = true;
    setProveedorId(orden.proveedorId ?? "");
    setCurrency(monedaApp(orden.currencyCode));
    setAlmacen(almacenVigente(almacenComun(orden.lineas)));
    setObservaciones(orden.observaciones ?? "");
    setNotaInterna(orden.notaInterna ?? "");
    setPrioridad(orden.prioridad ?? "normal");
    setCargoRows(filasDeCargos(orden.lineas));
    setRows(filasDeOrden(orden.lineas));
  }, [orden]);
  const [qaCode, setQaCode] = useState(""); const [qaQty, setQaQty] = useState(""); const [qaPrecio, setQaPrecio] = useState("");

  // El proveedor de la orden viene como CÓDIGO ("PROV-000002": mapOrden pone
  // proveedorId = proveedorNo), pero el catálogo de /api/bc/vendors usa el GUID de BC
  // como `id`. Si solo se busca por id NUNCA hay match: el campo sale vacío y al
  // guardar viajaba `proveedorNombre: undefined` — así se perdió el nombre del
  // proveedor de las órdenes que se editaron (p. ej. CP-000029 quedó en "—").
  const provSel = catProv.find((x) => x.id === proveedorId) ?? catProv.find((x) => x.code === proveedorId);
  const setRow = (k: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === k ? { ...r, ...patch } : r)));
  const removeRow = (k: string) => setRows((rs) => rs.filter((r) => r.key !== k));
  const setCargo = (k: string, patch: Partial<CargoRow>) => setCargoRows((cs) => cs.map((c) => (c.key === k ? { ...c, ...patch } : c)));
  const removeCargo = (k: string) => setCargoRows((cs) => cs.filter((c) => c.key !== k));
  // El cargo nuevo arranca SIN tipo a propósito: sin Item Charge BC no lo acepta, y
  // uno puesto por defecto ("flete") pasaría sin que nadie lo eligiera. El método de
  // reparto es el que ya usan los otros cargos de la orden (BC: Amount si no hay).
  const addCargo = (key = `c-${uid()}`) => setCargoRows((cs) => [...cs, {
    key, chargeNo: "", descripcion: "", cantidad: "1", precio: "", iva: "13", unidad: "UND",
    chargeMethod: cs.find((c) => c.chargeMethod)?.chargeMethod,
  }]);
  // El mismo botón también va ARRIBA, junto al buscador de artículos: con 16 líneas el
  // del pie queda tres pantallas abajo, y quien busca "servicio de corte" lo busca
  // donde se agregan las líneas. Como el cargo entra al final de la tabla, desde
  // arriba hay que llevar a la persona hasta él; si no, parece que no pasó nada.
  const cargoPorMostrar = useRef<string | null>(null);
  const addCargoDesdeArriba = () => {
    const key = `c-${uid()}`;
    cargoPorMostrar.current = key;
    addCargo(key);
  };
  useEffect(() => {
    const key = cargoPorMostrar.current;
    if (!key) return;
    cargoPorMostrar.current = null;
    const fila = document.getElementById(`cargo-${key}`);
    fila?.scrollIntoView({ block: "center" });
    // Al tipo, que es lo primero que hay que elegir (es el primer botón de la fila).
    fila?.querySelector("button")?.focus({ preventScroll: true });
  }, [cargoRows]);
  // La descripción sigue al tipo: es la del Item Charge en BC.
  const elegirTipoCargo = (k: string, no: string) => {
    const ic = itemCharges.find((x) => x.no === no);
    setCargo(k, { chargeNo: no, ...(ic ? { descripcion: ic.descripcion } : {}) });
  };
  const cargoImporte = (c: CargoRow) => (Number(c.cantidad) || 0) * (Number(c.precio) || 0);
  // Lo que se le dice del CC a un cargo que no tiene uno propio. La regla vive en el
  // servidor (`dimensionDeCargo`): hereda el de las líneas cuando todas llevan el
  // mismo. Acá solo se ve la obra de las filas; si van a stock, el CC lo pone el
  // almacén y la pantalla no lo sabe, así que dice "el de las líneas" sin código.
  const obrasDeLineas = [...new Set(rows.map((r) => (r.proyecto ?? "").trim()))];
  const ccDeLineas = obrasDeLineas.length === 1 ? obrasDeLineas[0] : "";
  const lineasVariasObras = obrasDeLineas.filter(Boolean).length > 1;
  // Deshacer un "Agregar" del diálogo sin salir de él. Solo puede tocar líneas
  // agregadas EN ESA PASADA: el diálogo únicamente lista líneas que al abrirlo NO
  // estaban en la orden, así que no hay forma de que se lleve una vieja.
  const quitarDeSolicitud = (l: { id: string }) => setRows((rs) => rs.filter((r) => r.pedidoLineaId !== l.id));
  function agregarLinea() {
    const it = itemsBc.find((x) => x.code === qaCode);
    if (!it || !(Number(qaQty) > 0)) { toast("Elegí un artículo y una cantidad.", "error"); return; }
    // Almacén de la línea nueva: el de la orden. Si la orden tiene varios (el campo
    // de arriba queda en blanco), el de la primera línea que tenga uno: una línea sin
    // almacén la rechaza el envío a aprobación, y acá hay con qué rellenarla.
    const almLinea = almacen || rows.find((r) => (r.almacen ?? "").trim())?.almacen || "";
    setRows((rs) => [...rs, { key: `m-${uid()}`, tipo: "articulo" as const, articuloId: it.code, descripcion: it.descripcion, unidad: it.unidad, unidadBase: it.unidadBase, factorCompra: it.factorCompra, almacen: almLinea, cantidad: String(Number(qaQty)), precio: String(Number(qaPrecio) || 0), iva: "13", descuento: "0", pedidoNumero: "Manual" }]);
    setQaCode(""); setQaQty(""); setQaPrecio(""); setQaRef(null);
  }

  // Unidad de medida del artículo elegido en "Agregar artículo" (la de compra).
  const qaItem = itemsBc.find((x) => x.code === qaCode);
  const qaUnidad = qaItem?.unidad ?? "";
  const qaEquiv = equivalencia({ base: qaItem?.unidadBase ?? "", compra: qaUnidad, factor: qaItem?.factorCompra });

  // Unidades de los materiales de las líneas, una sola vez por material.
  useEffect(() => {
    for (const itemNo of new Set(rows.filter((r) => r.tipo === "articulo").map((r) => codigoDeItem(r.articuloId)).filter(Boolean))) {
      if (unidadesPedidasRef.current.has(itemNo)) continue;
      unidadesPedidasRef.current.add(itemNo);
      fetch(`/api/bc/unidades?item=${encodeURIComponent(itemNo)}`)
        .then((r) => (r.ok ? r.json() : { unidades: [] }))
        .then((d) => setUnidadesPorItem((m) => ({ ...m, [itemNo]: Array.isArray(d.unidades) ? d.unidades : [] })))
        .catch(() => setUnidadesPorItem((m) => ({ ...m, [itemNo]: [] })));
    }
  }, [rows]);
  // Variantes de los materiales de las líneas, en UNA sola llamada para toda la
  // tabla. BC EXIGE la variante en el ítem que la tiene, pero solo lo dice al LANZAR
  // el pedido — o sea que el error le caía al aprobador y acá no había forma de
  // elegirla (venía la que puso Ingeniería, o ninguna).
  const variantes = useVariantes(rows.filter((r) => r.tipo === "articulo").map((r) => r.articuloId));
  // Con una sola opción se pone sola: no hay nada que elegir y BC la exige igual.
  useEffect(() => {
    setRows((rs) => {
      let cambio = false;
      const out = rs.map((r) => {
        if ((r.variantCode ?? "").trim()) return r;
        const vs = variantes.variantesDe(r.articuloId);
        if (vs.length !== 1) return r;
        cambio = true;
        return { ...r, variantCode: vs[0].code };
      });
      // El MISMO array si no hubo cambios: uno nuevo volvería a disparar el efecto.
      return cambio ? out : rs;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [variantes.version, rows]);
  // Tareas de una obra, una sola vez por obra. Solo las de tipo "Posting": las de
  // tipo Heading/Total son rótulos del presupuesto y BC rechaza la línea de compra
  // que apunte a una de ellas. Si la API no manda el tipo, se dejan todas.
  const cargarTareas = (jobNo: string) => {
    const j = (jobNo ?? "").trim();
    if (!j || tareasPorObra[j]) return;
    fetch(`/api/bc/jobtasks?jobNo=${encodeURIComponent(j)}`)
      .then((r) => (r.ok ? r.json() : { jobTasks: [] }))
      .then((d) => {
        const todas: Tarea[] = Array.isArray(d.jobTasks) ? d.jobTasks : [];
        const posting = todas.filter((t) => (t.tipo ?? "").toLowerCase() === "posting");
        setTareasPorObra((m) => ({ ...m, [j]: posting.length ? posting : todas }));
      })
      .catch(() => setTareasPorObra((m) => ({ ...m, [j]: [] })));
  };
  // Las tareas de las obras que las líneas YA traen: así el diálogo abre con la
  // lista puesta y se puede mostrar el nombre de la tarea en la tabla.
  useEffect(() => {
    for (const j of new Set(rows.map((r) => (r.proyecto ?? "").trim()).filter(Boolean))) cargarTareas(j);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows]);
  const tareasDe = (jobNo: string) => tareasPorObra[(jobNo ?? "").trim()] ?? [];
  // El Combobox no se puede vaciar solo: "Sin obra" es una opción más (código "").
  const obrasConVacio = useMemo(() => [{ codigo: "", nombre: "Sin obra — entra al almacén" }, ...obras], [obras]);
  const etiquetaObra = (o: Obra) => (o.codigo ? `${o.codigo} — ${o.nombre}` : o.nombre);
  const etiquetaTarea = (t: Tarea) => `${t.jobTaskNo} — ${t.descripcion}`;
  const nombreTarea = (jobNo: string, taskNo: string) => tareasDe(jobNo).find((t) => t.jobTaskNo === taskNo)?.descripcion ?? "";
  const nombreObra = (jobNo: string) => obras.find((o) => o.codigo === jobNo)?.nombre ?? "";
  const nombreAlmacen = (cod: string) => catAlm.find((a) => a.codigo === cod)?.nombre ?? "";
  // El nombre de la máquina sale del PARQUE, no de la línea: una orden leída del SQL
  // trae solo el N.º (es lo único que se guarda), así que sin esto la celda mostraría
  // "MAQ00017" pelado. Si el parque todavía no llegó, vale el rótulo que traiga la fila.
  const nombreMaquina = (no: string, deLaFila = "") => nombreDeMaquina(catMaq, no) || deLaFila;

  const unidadesDe = (itemNo: string) => unidadesPorItem[codigoDeItem(itemNo)] ?? [];
  const variantesDe = (itemNo: string) => variantes.variantesDe(itemNo);
  // Líneas de ítems que exigen variante y siguen sin elegirla. BC rechaza el
  // lanzamiento con "Variant Code must have a value", así que se frena el guardado
  // acá, donde sí se puede arreglar.
  const sinVariante = rows.filter((r) => variantesDe(r.articuloId).length > 1 && !(r.variantCode ?? "").trim());

  // ---- Partir una línea en varias filas, una por variante -----------------------
  //
  // Lo mismo que al armar la orden: la solicitud pidió "10 PAR" de un zapato que en
  // BC existe por talla y hay que comprar 2 de la 39 y 3 de la 42. Las filas nuevas
  // CONSERVAN el enlace con la línea de solicitud (a diferencia de "+ Agregar
  // artículo", que crea una línea manual y deja el pendiente abierto).
  const lineaDeSolicitud = (pedidoLineaId?: string) => {
    if (!pedidoLineaId) return null;
    for (const p of pedidos) {
      const l = p.lineas.find((x) => x.id === pedidoLineaId);
      if (l) return l;
    }
    return null;
  };
  const filasDe = (pedidoLineaId?: string) => (pedidoLineaId ? rows.filter((r) => r.pedidoLineaId === pedidoLineaId) : []);
  // Cuánto se puede repartir entre las filas de una misma línea de solicitud. Acá el
  // pendiente incluye lo que ESTA orden ya le tiene tomado: al guardar, el saldo se
  // revierte y se vuelve a aplicar (ver updateOrden). `pendiente: null` = no se puede
  // comparar porque alguna línea está en otra unidad de compra.
  function repartoDe(pedidoLineaId?: string) {
    const linea = lineaDeSolicitud(pedidoLineaId);
    const r = repartoDeLineaSolicitud(filasDe(pedidoLineaId), linea);
    if (!linea || r.pendiente == null) return { ...r, pendiente: null as number | null };
    const norm = (u?: string) => (u ?? "").trim().toUpperCase();
    const guardadas = (orden?.lineas ?? []).filter((l) => l.pedidoLineaId === pedidoLineaId);
    if (guardadas.some((l) => norm(l.unidad) !== norm(linea.unidad))) return { ...r, pendiente: null as number | null };
    return { ...r, pendiente: r.pendiente + guardadas.reduce((s, l) => s + l.cantidad, 0) };
  }
  function partirLinea(fila: Row) {
    setRows((rs) => {
      const i = rs.findIndex((x) => x.key === fila.key);
      if (i < 0) return rs;
      const { total, pendiente } = repartoDe(fila.pedidoLineaId);
      const resto = pendiente != null ? Math.max(0, pendiente - total) : 0;
      const nueva: Row = { ...fila, key: `v-${uid()}`, variantCode: "", cantidad: resto > 0 ? String(resto) : "" };
      return [...rs.slice(0, i + 1), nueva, ...rs.slice(i + 1)];
    });
  }

  // ---- Partir una línea entre VARIAS MÁQUINAS -----------------------------------
  //
  // Tres filtros para tres vagonetas no caben en una línea: BC lleva el N.º máquina EN
  // la línea, así que la única forma de que cada equipo quede con su costo (y con su
  // historial de repuestos) es una línea por equipo. La cuenta la hace el diálogo con
  // lib/maquinas.ts y devuelve las líneas que van a quedar; acá solo se reemplaza la
  // fila por ellas. Conservan el enlace con la solicitud, igual que "+ otra variante":
  // entre todas suman la misma cantidad, así que el saldo del pedido no se mueve.
  function guardarReparto(ls: LineaDeMaquina[]) {
    const fila = reparto;
    if (!fila) return;
    setRows((rs) => rs.flatMap((r) => (r.key !== fila.key ? [r] : ls.map((l) => ({
      ...r, key: `mq-${uid()}`, cantidad: String(l.cantidad),
      maquinaNo: l.maquinaNo || undefined, maquinaNombre: l.maquinaNombre || undefined,
    })))));
    const conMaq = ls.filter((l) => l.maquinaNo).length;
    setReparto(null);
    // Y se dice que falta guardar: acá el reparto NO se aplica al SQL ni a BC hasta
    // que se le dé a "Guardar cambios" (a diferencia de compra directa, donde la orden
    // todavía no existe).
    toast(conMaq > 1
      ? `La línea quedó partida en ${ls.length} — una por máquina. Todavía hay que darle a “Guardar cambios”.`
      : conMaq === 1
        ? "Máquina asignada a la línea. Todavía hay que darle a “Guardar cambios”."
        : "La línea quedó sin máquina. Todavía hay que darle a “Guardar cambios”.", "success");
  }
  // Lo que se ofrece en la celda: las de BC + la que la línea ya tiene.
  const opcionesFila = (itemNo: string, actual: string) => opcionesDeUnidad(unidadesDe(itemNo), actual);
  const factorDe = (itemNo: string, code: string) => {
    const c = (code ?? "").trim().toUpperCase();
    return unidadesDe(itemNo).find((u) => u.code.trim().toUpperCase() === c)?.factor;
  };
  const equivFila = (r: Row) =>
    equivalenciaDeUnidad(unidadesDe(r.articuloId), r.unidad, r.unidadBase ?? "")
    ?? equivalencia({ base: r.unidadBase ?? "", compra: r.unidad, factor: r.factorCompra });
  // Cambiar la unidad de una línea: cantidad y precio se convierten con ella, o el
  // pedido pasa de 1 estañón a 255.000 sin que nadie lo note.
  function elegirUnidadFila(r: Row, code: string) {
    const p = Number(r.precio) || 0;
    const q = Number(r.cantidad) || 0;
    const nuevoP = precioEntreUnidades(p, factorDe(r.articuloId, r.unidad), factorDe(r.articuloId, code));
    const nuevaQ = cantidadEntreUnidades(q, factorDe(r.articuloId, r.unidad), factorDe(r.articuloId, code));
    setRow(r.key, {
      unidad: code,
      factorCompra: factorDe(r.articuloId, code),
      ...(p > 0 ? { precio: nuevoP != null ? String(Number(nuevoP.toFixed(5))) : "" } : {}),
      ...(q > 0 && nuevaQ != null ? { cantidad: String(Number(nuevaQ.toFixed(8))) } : {}),
    });
  }
  const [qaRef, setQaRef] = useState<{ precio: number; unidad: string; moneda: string; factor?: number } | null>(null);

  // EL ÚLTIMO PRECIO PAGADO, EN CADA FILA.
  //
  // Corregir el precio de una línea que YA existe era escribir a ciegas: la
  // referencia ("últ. compra …") solo salía en el recuadro de agregar artículo, así
  // que para saber a cómo se le compró ese material a ESTE proveedor había que ir a
  // otra pantalla y traérselo de memoria. Con tres tubos casi iguales en la misma
  // orden —"TUBO 2X4X1.8MM HN", "TUBO 3X3X1.8MM H.N." y "TUBO 3X3 HG 1.8 MM"— eso
  // se cruza: en CP-000449 (18/09/2026) el precio del galvanizado terminó en el tubo
  // negro y al revés, ₡19.668,75 de diferencia contra el pedido de BC que nadie vio
  // hasta tres días después.
  //
  // Va MUDO a propósito —gris, sin ícono y sin color, aunque no se parezca a lo
  // escrito— y NO toca lo que hay en el campo: el precio que manda es el que se
  // negoció. Esto es para comparar de reojo, no una alarma.
  const [ultimos, setUltimos] = useState<Record<string, (PrecioRef & { fuente?: string }) | null>>({});
  const yaPedidos = useRef<Set<string>>(new Set());
  const montado = useRef(true);
  useEffect(() => () => { montado.current = false; }, []);
  const vendorCode = provSel?.code ?? "";
  // Los códigos de las filas, como texto estable: `rows` cambia con cada tecla
  // (cantidad, precio), y sin esto el efecto saldría a preguntarle a BC en cada una.
  const itemsDeFilas = useMemo(
    () => [...new Set(rows.filter((r) => r.tipo === "articulo" && r.articuloId).map((r) => r.articuloId))].sort().join(","),
    [rows]);
  useEffect(() => {
    if (!vendorCode || !itemsDeFilas) return;
    for (const item of itemsDeFilas.split(",")) {
      const k = `${vendorCode}|${item}`;
      // Una sola vez por artículo y proveedor: la respuesta no cambia mientras se
      // edita, y la orden puede tener veinte líneas.
      if (yaPedidos.current.has(k)) continue;
      yaPedidos.current.add(k);
      fetch(`/api/bc/lastprice?item=${encodeURIComponent(item)}&vendor=${encodeURIComponent(vendorCode)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (!montado.current) return;
          const precio = Number(d?.precio);
          setUltimos((m) => ({
            ...m,
            [k]: precio > 0
              ? { precio, unidad: String(d.unidad ?? ""), moneda: String(d.moneda ?? ""), factor: d.factor, fuente: String(d.fuente ?? "") }
              : null,
          }));
        })
        // Que BC no conteste no rompe nada: la fila se queda sin referencia. Se
        // suelta la llave para que el próximo cambio de líneas lo reintente.
        .catch(() => { yaPedidos.current.delete(k); });
    }
  }, [itemsDeFilas, vendorCode]);

  // La referencia de una fila, ya pasada a la unidad de la línea cuando se puede.
  // Cuando NO se puede (el precio viene por unidad base y la línea va en otra, o es
  // de otra moneda) se muestra igual pero CON SU UNIDAD: callarla sería esconder el
  // dato, y mostrarla pelada es el ₡1,74 por estañón de `precioEnUnidad`.
  function ultimoDeFila(r: Row): { texto: string; titulo: string } | null {
    if (r.tipo !== "articulo") return null;
    const ref = ultimos[`${vendorCode}|${r.articuloId}`];
    if (!ref) return null;
    const mismaM = mismaMoneda(ref.moneda, currency);
    const pu = mismaM ? precioEnUnidad(ref, r.unidad, r.unidadBase ?? ref.unidad) : null;
    const deDonde = ref.fuente === "proveedor" ? `lo que se le facturó a ${provSel?.nombre ?? "este proveedor"}`
      : ref.fuente === "compra" ? "la última recepción registrada de este material, de cualquier proveedor"
      : ref.fuente === "movimiento" ? "el último movimiento de inventario de este material"
      : "el último costo directo que Business Central le guarda al artículo";
    const titulo = `Último precio de compra según ${deDonde}. Es referencia: el de la orden es el que se negoció.`;
    if (pu != null && pu > 0) return { texto: `últ. ${money(pu, currency)}`, titulo };
    return {
      texto: `últ. ${money(ref.precio, monedaApp(ref.moneda))}${ref.unidad ? ` / ${ref.unidad}` : ""}`,
      titulo: `${titulo} OJO: ese precio es por ${ref.unidad || "otra unidad"}${mismaM ? "" : ` y en ${monedaApp(ref.moneda)}`}, no por ${r.unidad || "la unidad de la línea"}.`,
    };
  }

  // PRECIOS QUE LA ORDEN YA TENÍA, leídos del pedido en Business Central.
  //
  // Cuando el material vuelve al ingeniero, las líneas salen de la orden y con ellas
  // se van los precios que ya estaban negociados con el proveedor — pero el pedido de
  // BC las conserva. Al reponer el material corregido hay que ponerle ESE precio y no
  // "el último precio de compra del artículo", que puede ser de otra obra, otra
  // cantidad u otro año: en CP-005294 el histórico daba ₡85.283 contra los ₡63.983
  // que el pedido tenía de verdad.
  //
  // `null` = todavía no se sabe; `{}` = BC no contestó (ahí se cae al histórico).
  const [preciosBc, setPreciosBc] = useState<Record<string, { precio: number; unidad: string }> | null>(null);
  useEffect(() => {
    const bc = (orden?.bcNumber ?? "").trim();
    // Solo hace falta cuando la orden se quedó sin material: es el único caso donde
    // hay que recuperar precios que la orden ya no tiene.
    const sinMaterial = !!orden && !orden.lineas.some((l) => l.tipo !== "cargo");
    if (!bc || !sinMaterial) return;
    let vivo = true;
    fetch(`/api/ordenes/${orden!.id}/lineas-bc`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { lineas: [] }))
      .then((d) => {
        if (!vivo) return;
        const m: Record<string, { precio: number; unidad: string }> = {};
        for (const l of (d?.lineas ?? []) as { itemNo: string; variantCode?: string; unidad?: string; precioUnitario?: number }[]) {
          const precio = Number(l.precioUnitario) || 0;
          if (!l.itemNo || precio <= 0) continue;
          const unidad = String(l.unidad ?? "");
          // Con variante y sin variante: la línea corregida puede traer otra variante
          // y el precio del artículo sigue sirviendo.
          m[`${l.itemNo}|${(l.variantCode ?? "").trim().toUpperCase()}`] = { precio, unidad };
          m[l.itemNo] ??= { precio, unidad };
        }
        setPreciosBc(m);
      })
      .catch(() => { if (vivo) setPreciosBc({}); });
    return () => { vivo = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orden?.id, orden?.bcNumber]);
  const calcImporte = (r: Row) => Number(r.cantidad) * Number(r.precio) * (1 - (Number(r.descuento) || 0) / 100);
  const subtotal = useMemo(() => rows.reduce((s, r) => s + calcImporte(r), 0), [rows]);
  const ivaLineas = useMemo(() => rows.reduce((s, r) => s + calcImporte(r) * ((Number(r.iva) || 0) / 100), 0), [rows]);
  const cargosTotal = cargoRows.reduce((s, c) => s + cargoImporte(c), 0);
  // Cada cargo con SU IVA (BC también le cobra IVA al flete, y hay cargos exentos):
  // sin esto el total quedaba por debajo del de BC.
  const ivaTotal = ivaLineas + cargoRows.reduce((s, c) => s + cargoImporte(c) * ((Number(c.iva) || 0) / 100), 0);
  const total = subtotal + cargosTotal + ivaTotal;
  const [guardando, setGuardando] = useState(false);

  if (!orden) {
    if (cargando) return <main className="page"><div className="col gap-4" aria-busy="true">
      <Skeleton style={{ display: "block", width: 240, height: 30, borderRadius: 8 }} />
      <Skeleton style={{ display: "block", width: "100%", height: 340, borderRadius: 16, marginTop: 8 }} />
    </div></main>;
    return <><main className="page"><EmptyState icon={<IconWarning size={24} />} title="Orden no encontrada." /></main></>;
  }
  // No se puede editar una orden que ya tiene recepciones: reescribir las líneas
  // rompería la trazabilidad de lo recibido/facturado (y su enlace a las recepciones).
  const tieneRecepciones = recepciones.some((r) => r.ordenId === orden.id)
    || orden.lineas.some((l) => l.cantidadRecibida > 0 || l.cantidadFacturada > 0);
  if (tieneRecepciones) {
    return <><main className="page">
      <button type="button" className="back-link" onClick={salirALaOrden}>Volver a la orden</button>
      <EmptyState icon={<IconWarning size={24} />} title="No se puede editar" hint="Esta orden ya tiene recepciones registradas: editarla reescribiría las líneas y se perdería la trazabilidad de lo recibido y facturado." />
    </main></>;
  }
  if (orden.estado !== "abierto" && orden.estado !== "rechazado") {
    return <><main className="page">
      <button type="button" className="back-link" onClick={salirALaOrden}>Volver a la orden</button>
      <EmptyState icon={<IconWarning size={24} />} title="No se puede editar" hint="Solo se puede editar mientras la orden está Abierta o Rechazada." />
    </main></>;
  }

  // El buscador de artículos del catálogo se ofrece en TODA orden Abierta, nazca de
  // una solicitud o no. Antes solo lo tenían las directas: una orden de solicitud
  // solo podía sumar líneas de OTRAS solicitudes, y para "un material más que ocupo
  // yo" había que armarle al mismo proveedor una orden directa aparte (CP-005353 se
  // reabrió por un material mal puesto y no había cómo meterle la línea que
  // faltaba). La línea suelta viaja con pedidoNumero "Manual": no descuenta saldo de
  // ninguna solicitud, no se puede devolver al ingeniero (se quita editando) y la
  // orden sigue contando como "de solicitud" (ver `ordenPedidos`).
  // `esDirecta` decide solo si se muestran "+ De solicitudes" y el material corregido.
  // OJO con la orden que se quedó ESPERANDO LA CORRECCIÓN: no tiene líneas, así que
  // `ordenEsDirecta` la da por directa (se fija en si alguna línea trae solicitud) y
  // se quedaría sin "+ De solicitudes", que es justo lo que necesita. La excepción va
  // acá y no en el helper: la lista y el detalle sí la tratan bien.
  const espera = ordenEsperaCorreccion(orden);
  const esDirecta = ordenEsDirecta(orden) && !espera;
  const peds = ordenPedidos(orden);

  // ---- Sumarle líneas de solicitud a una orden que sigue Abierta ---------------
  //
  // El caso real: la solicitud pedía 3 materiales y la orden se armó con 2 (el
  // tercero se dejó para preguntar precio). Mientras la orden esté Abierta —o sea,
  // el pedido en BC todavía no se lanzó; los demás estados ya se frenaron arriba—
  // la línea que faltaba tiene que poder entrar a ESTA orden. Antes no había cómo:
  // "Editar" solo dejaba ajustar y quitar, así que había que armarle otra orden al
  // mismo proveedor y el mismo día.
  //
  // Se ofrecen las líneas pendientes de CUALQUIER solicitud viva (no solo las de
  // origen de la orden), igual que al armarla: si al proveedor se le puede sumar
  // material de otra solicitud, mejor una orden que dos. Las de la propia orden van
  // primero. Y el artículo SUELTO (sin solicitud) entra por el buscador del
  // catálogo, igual que en una orden directa.
  const yaEnOrden = new Set(rows.map((r) => r.pedidoLineaId));
  const esOrigen = new Set(peds);
  const lineasDisponibles = pedidos
    // También el pedido cuya CABECERA quedó en "devuelto": si la app de Producción
    // corrige las líneas y no le regresa el encabezado a Aprobado, el material
    // corregido no aparecería en ninguna parte y no habría cómo devolvérselo a la
    // orden. Las líneas que siguen devueltas no se cuelan: su pendiente es 0.
    .filter((p) => p.estado === "aprobado" || p.estado === "en_orden" || p.estado === "devuelto")
    .flatMap((p) => p.lineas
      .filter((l) => pedidoLineaPendiente(l) > 0 && !yaEnOrden.has(l.id))
      .map((l) => ({ p, l, pend: pedidoLineaPendiente(l), origen: esOrigen.has(p.numero) })))
    .sort((a, b) => Number(b.origen) - Number(a.origen) || a.p.numero.localeCompare(b.p.numero));
  function agregarDeSolicitud(p: (typeof pedidos)[number], l: (typeof pedidos)[number]["lineas"][number], pend: number) {
    // La obra viaja SOLO si la línea es consumo directo (trae tarea): un Job No. sin
    // tarea lo rechaza BC, y la obra de una compra para stock es informativa.
    const obra = obraParaOrden(l);
    // Precio de arranque. Manda EL DE LA ORDEN: si el pedido en BC todavía tiene esa
    // línea (el material salió de acá y volvió corregido), su precio es el que se le
    // cotizó al proveedor para esta compra. Solo si no está se cae al último precio
    // pagado a ESTE proveedor según el historial de la app, y si tampoco hay queda en
    // 0 para que Proveeduría escriba lo acordado.
    const deBc = preciosBc?.[`${l.articuloId}|${(l.variantCode ?? "").trim().toUpperCase()}`] ?? preciosBc?.[l.articuloId];
    // El precio de BC es por SU unidad: si la línea corregida viene en otra (se pidió
    // en metros y el pedido estaba en rollos), no se copia — un precio en la unidad
    // equivocada es peor que ninguno (ver `precioEnUnidad`).
    const mismaUnidad = !!deBc && (deBc.unidad ?? "").trim().toUpperCase() === (l.unidad ?? "").trim().toUpperCase();
    const hist = mismaUnidad ? deBc!.precio
      : provSel ? ultimoPrecioProveedor(ordenes, l.articuloId, provSel.code) : null;
    const key = `s-${uid()}`;
    setRows((rs) => [...rs, {
      // Viene de una SOLICITUD de Ingeniería, así que siempre es material.
      key, tipo: "articulo" as const, articuloId: l.articuloId, variantCode: l.variantCode ?? "", descripcion: l.descripcion,
      unidad: l.unidad, unidadBase: l.unidadBase, factorCompra: l.factorCompra,
      // El almacén de arriba manda al guardar; el de la línea es el que puso quien
      // pidió el material y sirve cuando la orden tiene almacenes distintos.
      almacen: l.almacen,
      cantidad: String(pend), precio: String(hist ?? 0), iva: "13", descuento: "0",
      proyecto: obra || undefined, taskNo: obra ? (l.taskNo || undefined) : undefined,
      // La casa se MUESTRA aunque la obra no viaje a BC: son dos cosas distintas.
      obraCasa: obraDeLinea(p, l) || undefined,
      pedidoLineaId: l.id, pedidoNumero: p.numero,
    }]);
    if (obra) cargarTareas(obra);
    // Último precio REAL de compra según BC, que es el que manda. Solo se pega si es
    // de la misma moneda y se puede pasar a la unidad de la línea (ver
    // `precioEnUnidad`: un precio por gramo puesto como precio por estañón sería
    // 255.000 veces más barato), y solo si la fila sigue en 0 — si Proveeduría ya
    // escribió el precio negociado, no se le toca.
    fetch(`/api/bc/lastprice?item=${encodeURIComponent(l.articuloId)}&vendor=${encodeURIComponent(provSel?.code ?? "")}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d || !(typeof d.precio === "number" && d.precio > 0)) return;
        if (!mismaMoneda(String(d.moneda ?? ""), currency)) return;
        const ref = { precio: d.precio, unidad: String(d.unidad ?? ""), moneda: String(d.moneda ?? ""), factor: d.factor };
        const pu = precioEnUnidad(ref, l.unidad, l.unidadBase ?? ref.unidad);
        if (!(pu != null && pu > 0)) return;
        setRows((rs) => rs.map((r) => (r.key === key && !(Number(r.precio) > 0) ? { ...r, precio: String(pu) } : r)));
      })
      .catch(() => {});
  }

  // El material que salió de ESTA orden y el ingeniero ya corrigió. No hay que ir a
  // buscarlo entre las líneas de todas las solicitudes: la devolución dejó escrito de
  // qué orden salió cada línea, así que la app sabe exactamente cuáles son y las
  // repone de un clic. Es el caso normal cuando Proveeduría sigue con la misma orden.
  const corregidas = lineasCorregidasDeOrden(pedidos, orden).filter(({ l }) => !yaEnOrden.has(l.id));
  const traerCorregidas = () => { for (const { p, l, pend } of corregidas) agregarDeSolicitud(p, l, pend); };
  // Y viene PUESTO al abrir: si la orden espera la corrección y el material ya volvió,
  // que Proveeduría tenga que apretar un botón para que aparezca es un paso de más —
  // no hay ninguna otra cosa que pueda querer hacer acá. Una sola vez por visita: si
  // después quita una línea a mano, no se la vuelve a meter.
  const precargado = useRef(false);
  if (!precargado.current && espera && rows.length === 0 && corregidas.length > 0
      // Se espera a saber los precios del pedido de BC (o a que BC diga que no
      // contesta): traerlas antes sería ponerles el precio histórico y después tener
      // dos verdades en pantalla.
      && preciosBc !== null) {
    precargado.current = true;
    // En un microtask: `setRows` durante el render tira el warning de React.
    Promise.resolve().then(traerCorregidas);
  }

  async function guardar() {
    if (!proveedorId) { toast("Seleccioná un proveedor.", "error"); return; }
    // Un cargo SIN tipo lo rechaza BC (necesita un Item Charge real): la línea se
    // cae al reescribir el pedido y el aviso llega después, con la orden ya guardada.
    // Mejor cortarlo acá — es la misma regla que ya exige compra directa.
    const cargoSinTipo = cargoRows.findIndex((c) => !c.chargeNo);
    if (cargoSinTipo >= 0) {
      toast(`Elegí el tipo del cargo ${cargoSinTipo + 1} (flete, servicio de corte, impuestos de exterior…): sin tipo Business Central no lo acepta. Si sobra, quitalo con la ×.`, "error");
      return;
    }
    // Un cargo en 0 no se guarda callado: o le faltó el precio, o sobra.
    const cargoEnCero = cargoRows.find((c) => !(Number(c.cantidad) > 0) || !(Number(c.precio) > 0));
    if (cargoEnCero) {
      toast(`El cargo "${cargoEnCero.descripcion || cargoEnCero.chargeNo}" va en ${money(0, currency)}: poné cantidad y precio, o quitalo con la ×.`, "error");
      return;
    }
    // Sin resolver contra el catálogo no se sabe el nombre: guardar borraría el que
    // la orden ya tenía. Mejor frenar y pedir que lo elija.
    if (!provSel) { toast("No se pudo resolver el proveedor de la orden contra el catálogo de BC. Elegilo de nuevo en el campo Proveedor.", "error"); return; }
    if (rows.length === 0) { toast("La orden debe tener al menos una línea.", "error"); return; }
    // Cantidad/precio válidos (un campo vacío daba NaN y reescribía la orden con una
    // cantidad imposible, o hacía fallar el INSERT con un error de SQL ilegible).
    const malaCant = rows.find((r) => !(Number(r.cantidad) > 0));
    if (malaCant) { toast(`Poné una cantidad mayor que 0 en "${malaCant.descripcion}".`, "error"); return; }
    const malPrecio = rows.find((r) => !Number.isFinite(Number(r.precio)) || Number(r.precio) < 0);
    if (malPrecio) { toast(`El precio de "${malPrecio.descripcion}" no es un número válido.`, "error"); return; }
    // Obra sin tarea: BC no acepta un Job No. sin Job Task No. Solo se exige si las
    // tareas de esa obra ya cargaron (si BC no contesta, no se bloquea el guardado).
    // Solo el artículo: es el único tipo cuya obra viaja como Job No. a BC. En los
    // demás la obra es centro de costo y el CC no lleva tarea.
    const sinTarea = rows.find((r) => r.tipo === "articulo" && r.proyecto && tareasDe(r.proyecto).length > 0 && !r.taskNo);
    if (sinTarea) { toast(`Elegí la tarea de la obra ${sinTarea.proyecto} en "${sinTarea.descripcion}": sin ella Business Central no acepta la línea.`, "error"); return; }
    // Variante sin elegir: mismo criterio que la tarea. Solo se exige cuando el
    // catálogo de variantes ya cargó y ofrece más de una.
    if (sinVariante.length) { toast(`Elegí la variante de "${sinVariante[0].descripcion}": sin ella Business Central no puede lanzar el pedido.`, "error"); return; }
    // Ordenar MÁS de lo solicitado NO se frena: es el caso real de "entregaron más"
    // (granel), y la orden tiene que reflejar lo que llegó para poder recibirlo y
    // facturarlo. El exceso se muestra en la fila; la decisión es de quien compra.
    setGuardando(true);
    try {
      const ls: Omit<OrdenLinea, "id" | "cantidadRecibida" | "cantidadFacturada">[] = rows.map((r) => ({
        // La variante viaja SIEMPRE: sin esto, editar una orden le borraba el color/
        // medida a la línea en el SQL y la reescribía en BC con la variante vacía.
        // El TIPO se conserva: la fila puede ser un recurso o un activo fijo, y
        // mandarlo como artículo hace que BC busque un artículo con ese N.º y
        // rechace la reescritura completa del pedido.
        tipo: r.tipo, articuloId: r.articuloId, variantCode: r.tipo === "articulo" ? (r.variantCode || undefined) : undefined,
        pedidoLineaId: r.pedidoLineaId, pedidoNumero: r.pedidoNumero,
        descripcion: r.descripcion, cantidad: Number(r.cantidad), unidad: r.unidad,
        // El almacén de arriba manda sobre todas las líneas (es el punto de
        // "cambiarle el centro de costo a la orden"). Vacío = cada línea se queda
        // con el suyo, que es lo que pasa cuando la orden tiene varios.
        // Va en todas las líneas, del tipo que sean: en una que no es de artículo el
        // almacén no manda nada a bodega, pero es de donde BC saca la dimensión de
        // centro de costo. Antes se le quitaba al recurso y al activo fijo por una
        // regla que resultó falsa (ver lib/bc.ts) — y esta pantalla ya se lo mostraba
        // al usuario en la columna Destino, así que además mentía.
        // La línea con obra NO se mueve: entra al almacén de su obra, porque con
        // ALM-GRAL BC no la deja registrar nunca (ver `almacenDeLinea`).
        almacen: almacenDeLinea({ tipo: r.tipo, proyecto: r.proyecto }, almacen || r.almacen),
        precioUnitario: Number(r.precio), ivaPct: Number(r.iva) || 0, descuentoPct: Number(r.descuento) || 0,
        // La obra viaja a BC como Project No. y SOLO si la línea de verdad tiene una:
        // antes se caía al almacén, y un "ALM-GRAL" en Project No. hace que BC rechace
        // la reescritura completa del pedido (se quedaba con las líneas viejas).
        //
        // La obra se GUARDA en cualquier tipo de línea, también en el activo fijo y el
        // recurso. Antes acá se le borraba al activo fijo, y eso era el enredo que
        // reportó David: la pantalla se la dejaba poner, se la mostraba en Destino, y
        // al guardar desaparecía sin decir nada. La obra no se pierde ni viaja como
        // Job No. —BC no lo acepta fuera del artículo—: viaja como CENTRO DE COSTO,
        // que es el único amarre a la obra que esas líneas admiten, y de paso es de
        // donde sale el CC del encabezado que dispara la aprobación en BC.
        //
        // La TAREA sí es solo del artículo: es la otra mitad del Job No., y sin Job No.
        // no significa nada.
        proyecto: r.proyecto || undefined,
        taskNo: r.tipo === "articulo" ? (r.proyecto ? r.taskNo : undefined) : undefined,
        // El N.º máquina viaja a BC en la LÍNEA (parque GomEqp). El activo fijo no la
        // lleva: esa compra se capitaliza contra el activo, no la consume un equipo.
        // El nombre va solo para que la pantalla no muestre un código pelado; al SQL
        // y a BC solo les llega el N.º (ver lib/store.tsx).
        maquinaNo: r.tipo === "activo_fijo" ? undefined : (r.maquinaNo || undefined),
        maquinaNombre: r.tipo === "activo_fijo" ? undefined : (r.maquinaNombre || undefined),
      }));
      // Los cargos van TODOS, cada uno con lo que ya tenía (tipo de Item Charge de BC,
      // método de reparto, unidad). Sin `chargeNo` BC rechaza el cargo, por eso se
      // frena arriba. El almacén sigue la misma regla que las líneas: el de arriba
      // manda; si no hay, el suyo; si es nuevo, el de la primera línea.
      // El centro de costo viaja en `proyecto`, como la obra de un recurso: en el
      // cargo no es Job No. (BC no lo acepta), es solo la dimensión CC.
      for (const c of cargoRows) {
        ls.push({
          tipo: "cargo", chargeNo: c.chargeNo, chargeMethod: c.chargeMethod,
          descripcion: c.descripcion || c.chargeNo, cantidad: Number(c.cantidad), unidad: c.unidad || "UND",
          almacen: almacen || c.almacen || rows.find((r) => (r.almacen ?? "").trim())?.almacen || "",
          precioUnitario: Number(c.precio), ivaPct: Number(c.iva) || 0,
          proyecto: c.cc || undefined,
        });
      }
      const r = await updateOrden(orden!.id, { proveedorId, proveedorNo: provSel?.code, proveedorNombre: provSel?.nombre, currencyCode: currency, almacenRecepcion: almacen || undefined, observaciones: observaciones.trim() || undefined, notaInterna: notaInterna.trim() || undefined, prioridad, lineas: ls });
      // Si BC no quedó sincronizado, ese aviso manda: el pedido allá tendría las
      // líneas viejas y Bodega recibiría contra ellas.
      if (r?.bcAviso) toast(r.bcAviso, "info");
      // Sin "Orden" delante: `numeroOrden` ya dice "CP-005353" o, si todavía no está
      // en BC, "Orden en armado" (y salía "Orden Orden en armado actualizada").
      else toast(`${numeroOrden(orden!)} actualizada`, "success");
      salirALaOrden();
    } catch (e: any) { toast(String(e?.message ?? e), "error"); setGuardando(false); }
  }

  // Con la orden ya en BC, cambiar el proveedor cambia también el del pedido de allá
  // al guardar (antes solo se reescribían las líneas y el pedido quedaba a nombre del
  // otro: CP-005295). Se dice ANTES de guardar, en el campo, no después en un toast.
  const provActualBc = (orden.proveedorNo || orden.proveedorId || "").trim().toUpperCase();
  const cambiaProveedorBc = !!orden.bcNumber && !!provSel && (provSel.code ?? "").trim().toUpperCase() !== provActualBc;

  return (
    <>
      <main className="page page--wide" style={{ paddingBottom: 120 }}>
        <button type="button" className="back-link" onClick={salirALaOrden}>Volver a la orden</button>
        <div className="page__head">
          <div className="page__title">
            {/* Mientras la orden no está en BC no tiene número, así que el título
                dice lo que se está haciendo. Con N.º de BC, el título ES el número:
                es el que Angie tiene que poder leer y buscar allá. */}
            <div className="row gap-3">
              <h1 className="ds-heading" title={`N.º interno de la app: ${orden.numero}`}>
                {orden.bcNumber ? `Editar ${orden.bcNumber}` : "Armando orden de compra"}
              </h1>
              <Badge tone="gray">Abierta</Badge>
            </div>
            <p className="ds-muted">Ajustá proveedor, almacén, líneas y precios. Solo se puede mientras la orden esté Abierta.</p>
          </div>
        </div>

        <Card>
          <h3 className="ds-subtitle" style={{ marginBottom: 16 }}>Datos de la orden</h3>
          <div className="grid-3">
            <Field label="Proveedor" help={cambiaProveedorBc
              ? `Al guardar, el pedido ${orden.bcNumber} en Business Central también pasa a este proveedor (hoy es de ${provActualBc}).`
              : "Hereda términos y moneda"}>
              <Combobox items={catProv} value={provSel?.id ?? proveedorId} onChange={(k) => { setProveedorId(k); const p = catProv.find((x) => x.id === k); if (p) setCurrency(monedaApp(p.currencyCode)); }}
                getKey={(p) => p.id} getLabel={(p) => `${p.code} — ${p.nombre}`} getSearch={(p) => `${p.code} ${p.nombre}`} placeholder="Buscar proveedor…" />
            </Field>
            <Field label="Moneda">
              <Select value={currency} onChange={(e) => setCurrency(e.target.value)}>{MONEDAS.map((m) => <option key={m.value || "CRC"} value={m.value}>{m.label}</option>)}</Select>
            </Field>
            {/* Los cargos de producto ya NO van acá: son líneas de la tabla de abajo
                (ver `CargoRow`), donde se ven todos y se suman más. */}
            <Field label="Almacén / centro de costo de recepción"
              help={almacen
                ? "Dónde entra el material en BC. Al guardar se aplica a todas las líneas, menos las que van a una obra: esas entran siempre al almacén de su obra."
                : "Las líneas tienen almacenes distintos. Elegí uno solo si querés moverlas todas al mismo; si lo dejás en blanco, cada una se queda con el suyo."}>
              <Combobox items={almacenesElegibles(catAlm, almacen)} value={almacen} onChange={(k) => setAlmacen(k)}
                getKey={(a) => a.codigo} getLabel={(a) => `${a.codigo} — ${a.nombre}`}
                getSearch={(a) => `${a.codigo} ${a.nombre}`}
                groupBy={(a) => (esAlmacenFisico(a.codigo) ? "Bodegas" : "Centros de costo")}
                placeholder="Buscar almacén o centro de costo…" />
            </Field>
          </div>
          {/* Observaciones de la orden: instrucciones para el proveedor (horario de
              entrega, contacto, referencia de cotización…). Se imprimen AL FINAL del
              PDF que se le manda, así que es lo que él va a leer. */}
          <Field label="Observaciones para el proveedor" help="Opcional. Salen impresas al final del PDF de la orden." className="mt-4">
            <Textarea rows={3} value={observaciones} maxLength={500}
              onChange={(e) => setObservaciones(e.target.value)}
              placeholder="Ej. Entregar en bodega de 7 a. m. a 3 p. m., preguntar por Fernando. Referencia cotización #4471." />
          </Field>
          {/* Y este es el mensaje para QUIEN APRUEBA: por qué corre, por qué ese
              precio, qué pasa si no se compra hoy. NO se imprime en el PDF del
              proveedor — son dos campos distintos a propósito. */}
          <Field label="Comentario para el aprobador" help="Opcional. Interno: NO sale en el PDF del proveedor." className="mt-4">
            <Textarea rows={2} value={notaInterna} maxLength={500}
              onChange={(e) => setNotaInterna(e.target.value)}
              placeholder="Ej. Urgente para la colada del viernes. El precio subió 8% porque el proveedor cambió la presentación." />
          </Field>
          {/* Prioridad: la ve Aprobación al revisar, para saber qué mover primero.
              No sale en el PDF del proveedor ni viaja a BC. */}
          <Field label="Prioridad" help="Normal salvo que corra. La ve Aprobación al revisar." className="mt-4">
            <PrioridadTag value={prioridad} onChange={setPrioridad} />
          </Field>
        </Card>

        <Card className="mt-4" style={{ padding: 0, overflow: "hidden" }}>
          {/* Arriba, SOLO si la orden nació de una solicitud: qué es esta orden, el
              material corregido y "+ De solicitudes". Abajo, para toda orden, el
              buscador del catálogo para meter un artículo suelto (Manual). */}
          {!esDirecta && (
            <div className="row wrap gap-3" style={{ alignItems: "center", justifyContent: "space-between", padding: "12px 16px", borderBottom: "1.5px solid var(--ds-color-gray-100)", background: "color-mix(in srgb, var(--ds-color-green-100) 6%, var(--ds-tint-base))" }}>
              <span className="ds-body-sm ds-muted" style={{ flex: "1 1 320px" }}>
                {espera ? (
                  corregidas.length > 0 ? (
                    <>Este es el material que el ingeniero corrigió, ya puesto con el precio que la orden tenía en Business Central. Revisá cantidad y precio y guardá: al reenviarla se le reescriben las líneas a <span className="ds-strong">ese mismo pedido</span> ({orden.bcNumber}), no se crea otro.</>
                  ) : (
                    <>Esta orden conserva su N.º de Business Central (<span className="ds-strong">{orden.bcNumber}</span>) y espera el material corregido. Cuando el ingeniero lo devuelva va a aparecer acá para traerlo de un clic; si no, buscalo con “+ De solicitudes” o agregá el artículo del catálogo abajo.</>
                  )
                ) : (
                  <>Las líneas provienen de la solicitud ({peds.join(", ")}). Podés ajustar cantidad, precio y descuento, quitar líneas y sumar las que quedaron pendientes por ordenar. Si ocupás un material que nadie solicitó, agregalo del catálogo abajo: esa línea queda como <span className="ds-strong">Manual</span> y no descuenta saldo de ninguna solicitud.</>
                )}
              </span>
              <span className="row gap-2 wrap">
                {/* Lo que salió de ESTA orden entra de un clic. Buscarlo a mano entre
                    las líneas de todas las solicitudes era trabajo tonto y encima
                    fácil de errar. */}
                {corregidas.length > 0 && (
                  <Button onClick={traerCorregidas}
                    title="Agrega a esta orden el material que volvió al ingeniero y ya corrigió">
                    Traer el material corregido ({corregidas.length})
                  </Button>
                )}
                <Button variant="outline" onClick={() => setAddOpen(true)} disabled={lineasDisponibles.length === 0}
                  title={lineasDisponibles.length
                    ? "Sumar a esta orden líneas de solicitud que todavía no se ordenaron"
                    : "No quedan líneas de solicitud pendientes por ordenar"}>
                  + De solicitudes{lineasDisponibles.length ? ` (${lineasDisponibles.length})` : ""}
                </Button>
              </span>
            </div>
          )}
          <div className="row wrap gap-2" style={{ alignItems: "flex-end", padding: "12px 16px", borderBottom: "1.5px solid var(--ds-color-gray-100)", background: "color-mix(in srgb, var(--ds-color-green-100) 6%, var(--ds-tint-base))" }}>
            <div style={{ flex: "1 1 280px", minWidth: 220 }}>
              {/* En una orden de solicitud se dice qué es: un artículo que NADIE pidió,
                  para que no se confunda con "+ De solicitudes". */}
              <label className="ds-label ds-muted" style={{ display: "block", marginBottom: 4 }}>{esDirecta ? "Agregar artículo" : "Agregar artículo suelto (sin solicitud)"}</label>
              <Combobox items={itemsBc} value={qaCode} onChange={(k) => {
                  setQaCode(k); setQaPrecio(""); setQaRef(null);
                  const it = itemsBc.find((x) => x.code === k);
                  if (!k) return;
                  fetch(`/api/bc/lastprice?item=${encodeURIComponent(k)}&vendor=${encodeURIComponent(provSel?.code ?? "")}`)
                    .then((r) => r.json()).then((d) => {
                      if (!(typeof d.precio === "number" && d.precio > 0)) return;
                      const ref = { precio: d.precio, unidad: String(d.unidad ?? ""), moneda: String(d.moneda ?? ""), factor: d.factor };
                      setQaRef(ref);
                      // Solo se prellena si el precio corresponde a esta unidad y moneda.
                      const p = mismaMoneda(ref.moneda, currency)
                        ? precioEnUnidad(ref, it?.unidad ?? ref.unidad, it?.unidadBase ?? ref.unidad)
                        : null;
                      if (p != null) setQaPrecio(String(p));
                    }).catch(() => {});
                }} getKey={(i) => i.code} getLabel={(i) => `${i.code} — ${i.descripcion}`}
                // La UNIDAD a la par de cada opción: se elige el material sabiendo si
                // va por SACO, M3 o UND, sin tener que elegirlo para averiguarlo.
                // `.combo__item` es flex, así que el margin-left:auto la manda a la
                // derecha y queda en columna, alineada entre filas.
                renderItem={(i) => <>{`${i.code} — ${i.descripcion}`}<small style={{ marginLeft: "auto", paddingLeft: 12, whiteSpace: "nowrap" }}
                  title={equivalencia({ base: i.unidadBase ?? "", compra: i.unidad, factor: i.factorCompra }) ?? undefined}>{i.unidad}</small></>}
                // También se puede buscar por unidad ("saco", "m3").
                getSearch={(i) => `${i.code} ${i.descripcion} ${i.unidad}`} minChars={2} placeholder="Buscar artículo del catálogo…" />
            </div>
            <div>
              <label className="ds-label ds-muted" style={{ display: "block", marginBottom: 4 }}>Cantidad</label>
              {/* Íd. que en compra directa: la unidad del artículo elegido al lado
                  del campo, para no escribir una cantidad a ciegas. */}
              <span className="row gap-2" style={{ alignItems: "center" }}>
                <Input type="number" min={0} value={qaQty} onChange={(e) => setQaQty(e.target.value)} placeholder="0" style={{ width: 90 }} />
                {qaUnidad && <span className="ds-body-sm ds-muted" style={{ whiteSpace: "nowrap" }} title={qaEquiv ?? undefined}>{qaUnidad}</span>}
              </span>
              {qaEquiv && <div className="ds-body-sm ds-muted" style={{ marginTop: 2 }}>{qaEquiv}</div>}
            </div>
            <div><label className="ds-label ds-muted" style={{ display: "block", marginBottom: 4 }}>Precio</label><Input type="number" min={0} value={qaPrecio} onChange={(e) => setQaPrecio(e.target.value)} placeholder="0" style={{ width: 110 }} />{qaRef ? <div className="ds-body-sm ds-muted" style={{ marginTop: 2 }}>últ. compra {money(qaRef.precio, monedaApp(qaRef.moneda))}{qaRef.unidad ? ` / ${qaRef.unidad}` : ""}</div> : null}</div>
            <Button variant="outline" onClick={agregarLinea} disabled={!qaCode || !(Number(qaQty) > 0)}>+ Agregar línea</Button>
            <Button variant="outline" onClick={addCargoDesdeArriba}
              title="Flete, servicio de corte, impuestos de exterior… van como cargo de producto, no como artículo. Se agrega al final de la tabla.">+ Agregar cargo</Button>
          </div>
          <div className="ds-table-wrap" style={{ boxShadow: "none" }}>
            <table className="ds-table">
              <thead><tr><th>Artículo</th><th>Solicitud</th><th>Destino</th><th className="ds-num">Cantidad</th><th className="ds-num">Precio</th><th className="ds-num">Desc%</th><th className="ds-num">IVA%</th><th className="ds-num">Importe</th><th className="ds-col-fija" style={{ width: 56 }} /></tr></thead>
              <tbody>
                {rows.length === 0 && <tr><td colSpan={9}><div className="empty">Sin líneas. Agregá al menos una.</div></td></tr>}
                {rows.map((r) => (
                  <tr key={r.key}>
                    <td>
                      <div className="ds-clamp-2" title={r.descripcion} style={{ maxWidth: 360, minWidth: 220 }}>{r.descripcion}</div>
                      {/* Variante: solo aparece si el ítem la tiene y hay más de una
                          (con una sola ya quedó puesta). BC no deja lanzar el pedido
                          sin ella, así que sin elegir se marca en rojo acá y no allá. */}
                      {r.tipo !== "articulo" && (
                        <div className="ds-body-sm ds-muted" style={{ marginTop: 2 }}>
                          <Badge tone="green">{etiquetaTipoLinea(r.tipo)}</Badge>{" "}
                          {r.articuloId}
                        </div>
                      )}
                      {r.tipo === "articulo" && variantesDe(r.articuloId).length > 1 && (
                        <div className="row gap-2 wrap" style={{ alignItems: "center", marginTop: 4, maxWidth: 360 }}>
                          <span className="ds-label ds-muted">Variante</span>
                          <span style={!(r.variantCode ?? "").trim() ? { outline: "1.5px solid var(--ds-color-red-100)", borderRadius: 8 } : undefined}>
                            <Select ariaLabel={`Variante de ${r.descripcion}`} className="ds-select--celda"
                              value={r.variantCode ?? ""} onChange={(e) => setRow(r.key, { variantCode: e.target.value })}>
                              <option value="">Elegí…</option>
                              {variantesDe(r.articuloId).map((v) => <option key={v.code} value={v.code}>{v.code} — {v.descripcion}</option>)}
                            </Select>
                          </span>
                          {/* Otra fila del mismo material para pedir otra variante
                              (dos tallas, dos grados), sin perder la solicitud. */}
                          {r.pedidoLineaId && (
                            <button type="button" className="link-btn ds-body-sm" onClick={() => partirLinea(r)}
                              title="Partir la línea: agrega otra fila del mismo material para pedir otra variante. Entre todas no se puede pasar de lo solicitado.">
                              + otra variante
                            </button>
                          )}
                        </div>
                      )}
                      {/* El reparto de la línea partida, y el exceso cuando se ordena
                          más de lo solicitado (que se puede: entregaron más). */}
                      {(() => {
                        const { total, pendiente, unidad } = repartoDe(r.pedidoLineaId);
                        if (pendiente == null) return null;
                        const exceso = total - pendiente;
                        const partida = filasDe(r.pedidoLineaId).length > 1;
                        if (exceso <= 1e-9 && !partida) return null;
                        return (
                          <div className={`ds-body-sm ${exceso > 1e-9 ? "ds-pending-text" : "ds-muted"}`} style={{ marginTop: 2 }}>
                            {exceso > 1e-9
                              ? `${num.format(total)} ${unidad} · ${num.format(exceso)} más de lo solicitado (${num.format(pendiente)})`
                              : `Repartido ${num.format(total)} de ${num.format(pendiente)} ${unidad}`}
                          </div>
                        );
                      })()}
                    </td>
                    <td className="ds-body-sm">{(() => {
                      const pid = pedidoIdDe(r.pedidoLineaId, r.pedidoNumero);
                      if (r.pedidoNumero && pid) return <button type="button" className="linklike" title="Ver la solicitud (quién la pidió)" onClick={() => router.push(`/proveeduria/solicitudes/${pid}`)}>{r.pedidoNumero}</button>;
                      return <span className="ds-muted">{r.pedidoNumero || "—"}</span>;
                    })()}</td>
                    {/* Destino de ESTA línea: UNA cosa sola. Consumo directo de una
                        obra (la línea lleva tarea) -> obra y tarea; compra para stock
                        -> el almacén al que entra. Se corrige en un diálogo: dos
                        buscadores no caben en la celda (la fila ya tiene seis campos).
                        Ver components/destino-linea.tsx. */}
                    <td className="ds-body-sm">
                      {(() => {
                        const alm = almacenDeLinea({ tipo: r.tipo, proyecto: r.proyecto }, almacen || r.almacen || "");
                        return <DestinoLinea
                          almacen={alm} almacenNombre={nombreAlmacen(alm)}
                          obra={r.proyecto} obraNombre={nombreObra(r.proyecto ?? "")} obraInformativa={r.obraCasa}
                          tarea={r.taskNo} tareaNombre={nombreTarea(r.proyecto ?? "", r.taskNo ?? "")}
                          maquina={r.maquinaNo} maquinaNombre={nombreMaquina(r.maquinaNo ?? "", r.maquinaNombre)} />;
                      })()}
                      <span className="row wrap gap-3" style={{ marginTop: 2 }}>
                        <button type="button" className="link-btn" onClick={() => { setEditObra(r); if (r.proyecto) cargarTareas(r.proyecto); }}>
                          {r.proyecto || r.maquinaNo ? "Cambiar" : "Asignar destino"}
                        </button>
                        {/* Una línea de 1 no se reparte entre máquinas: para esa, la
                            máquina se elige en «Cambiar». Y el activo fijo no lleva
                            ninguna (BC lo capitaliza contra el activo). */}
                        {r.tipo !== "activo_fijo" && Number(r.cantidad) > 1 && (
                          <button type="button" className="link-btn" onClick={() => setReparto(r)}
                            title="Repartir la cantidad de esta línea entre varias máquinas: queda una línea por máquina, que es como BC lleva el N.º máquina.">
                            Repartir entre máquinas
                          </button>
                        )}
                      </span>
                    </td>
                    <td className="ds-num">
                      {/* La unidad al lado de la cantidad: "40" solo no dice nada
                          cuando el material se compra por M3, KG o SACO. */}
                      <span className="row gap-2" style={{ justifyContent: "flex-end", alignItems: "baseline" }}>
                        <input className="ds-cell-input" aria-label="Cantidad" type="number" min={0} value={r.cantidad} style={{ width: 70 }} onChange={(e) => setRow(r.key, { cantidad: e.target.value })} />
                        {opcionesFila(r.articuloId, r.unidad).length > 1 ? (
                          <span title={equivFila(r) ?? undefined}>
                            <Select ariaLabel="Unidad de compra" className="ds-select--celda" value={r.unidad}
                              style={{ width: 104 }} onChange={(e) => elegirUnidadFila(r, e.target.value)}>
                              {opcionesFila(r.articuloId, r.unidad).map((u) => <option key={u.code} value={u.code}>{u.code}</option>)}
                            </Select>
                          </span>
                        ) : (
                          <span className="ds-body-sm ds-muted" style={{ whiteSpace: "nowrap" }}
                            title={equivFila(r) ?? undefined}>{r.unidad || "—"}</span>
                        )}
                      </span>
                    </td>
                    <td className="ds-num">
                      <input className="ds-cell-input" aria-label="Precio" type="number" min={0} value={r.precio} style={{ width: 92 }} onChange={(e) => setRow(r.key, { precio: e.target.value })} />
                      {/* El último precio pagado, debajo del campo y en gris: es para
                          comparar de reojo mientras se escribe (ver `ultimoDeFila`). */}
                      {(() => {
                        const u = ultimoDeFila(r);
                        return u ? <div className="ds-body-sm ds-muted" style={{ marginTop: 2, whiteSpace: "nowrap" }} title={u.titulo}>{u.texto}</div> : null;
                      })()}
                    </td>
                    <td className="ds-num"><input className="ds-cell-input" aria-label="Descuento %" type="number" min={0} max={100} value={r.descuento} style={{ width: 60 }} onChange={(e) => setRow(r.key, { descuento: e.target.value })} /></td>
                    <td className="ds-num"><input className="ds-cell-input" aria-label="IVA %" type="number" min={0} value={r.iva} style={{ width: 56 }} onChange={(e) => setRow(r.key, { iva: e.target.value })} /></td>
                    <td className="ds-num ds-strong">{money(calcImporte(r) || 0, currency)}</td>
                    <td className="ds-num ds-col-fija"><button type="button" className="icon-btn icon-btn--quitar" title="Quitar línea" aria-label="Quitar línea" onClick={() => removeRow(r.key)}>×</button></td>
                  </tr>
                ))}
                {/* Los cargos de producto, abajo de los materiales y como líneas, igual
                    que en el detalle de la orden y en el pedido de BC. */}
                {cargoRows.map((c, i) => {
                  const ccNombre = c.cc ? nombreObra(c.cc) : "";
                  return (
                    <tr key={c.key} id={`cargo-${c.key}`} className="fila-cargo">
                      <td>
                        <div className="row gap-2" style={{ alignItems: "center", minWidth: 220, maxWidth: 360 }}>
                          <Badge tone="yellow">Cargo</Badge>
                          {/* Sin tipo, BC no acepta el cargo: se marca en rojo acá, igual
                              que la variante que falta. */}
                          <span style={{ flex: 1, minWidth: 0, ...(!c.chargeNo ? { outline: "1.5px solid var(--ds-color-red-100)", borderRadius: 8 } : {}) }}>
                            <Select ariaLabel={`Tipo del cargo ${i + 1}`} className="ds-select--celda" placeholder="Elegí el tipo…"
                              value={c.chargeNo} onChange={(e) => elegirTipoCargo(c.key, e.target.value)}>
                              {/* El tipo que ya trae el cargo se ofrece aunque el catálogo de
                                  BC no haya cargado (o ya no lo tenga): si no, guardar lo borraría. */}
                              {c.chargeNo && !itemCharges.some((ic) => ic.no === c.chargeNo) && (
                                <option value={c.chargeNo}>{c.chargeNo} · {c.descripcion}</option>
                              )}
                              {itemCharges.map((ic) => <option key={ic.no} value={ic.no}>{ic.no} · {ic.descripcion}</option>)}
                            </Select>
                          </span>
                        </div>
                      </td>
                      <td className="ds-body-sm ds-muted">—</td>
                      {/* El destino de un cargo es su CENTRO DE COSTO: en BC no lleva
                          obra ni entra a ningún almacén. Antes acá salía el almacén —que
                          en el cargo no viaja— y no había cómo ponerle el CC, así que
                          Contabilidad lo ponía a mano en BC (CP-006235). */}
                      <td className="ds-body-sm">
                        {c.cc ? (
                          <div title={`Centro de costo ${c.cc}${ccNombre ? ` — ${ccNombre}` : ""}`}>
                            <div><span className="ds-muted">Centro de costo</span> <span className="ds-strong">{c.cc}</span></div>
                            {ccNombre && <div className="ds-muted ds-clamp-2">{ccNombre}</div>}
                          </div>
                        ) : lineasVariasObras ? (
                          <div>
                            <div className="ds-pending-text">Sin centro de costo</div>
                            <div className="ds-muted">Las líneas van a varias obras: elegí a cuál se carga.</div>
                          </div>
                        ) : (
                          <div title="Sin elegir: lleva el mismo centro de costo que las líneas de material.">
                            <div><span className="ds-muted">Centro de costo</span> <span className="ds-strong">{ccDeLineas || "el de las líneas"}</span></div>
                            {ccDeLineas && <div className="ds-muted">El de las líneas</div>}
                          </div>
                        )}
                        <span className="row wrap gap-3" style={{ marginTop: 2 }}>
                          <button type="button" className="link-btn" onClick={() => setEditCargoCC(c)}>
                            {c.cc ? "Cambiar" : lineasVariasObras ? "Asignar" : "Elegir otro"}
                          </button>
                        </span>
                      </td>
                      <td className="ds-num">
                        <span className="row gap-2" style={{ justifyContent: "flex-end", alignItems: "baseline" }}>
                          <input className="ds-cell-input" aria-label={`Cantidad del cargo ${i + 1}`} type="number" min={0} step="any" value={c.cantidad} style={{ width: 70 }} onChange={(e) => setCargo(c.key, { cantidad: e.target.value })} />
                          <span className="ds-body-sm ds-muted" style={{ whiteSpace: "nowrap" }}>{c.unidad}</span>
                        </span>
                      </td>
                      <td className="ds-num"><input className="ds-cell-input" aria-label={`Precio del cargo ${i + 1}`} type="number" min={0} step="any" value={c.precio} placeholder="0" style={{ width: 92 }} onChange={(e) => setCargo(c.key, { precio: e.target.value })} /></td>
                      <td className="ds-num ds-muted">—</td>
                      {/* IVA del cargo editable: hay cargos exentos (p. ej. impuestos de
                          exterior) y un 13% fijo inventaba un IVA que BC no cobra. */}
                      <td className="ds-num"><input className="ds-cell-input" aria-label={`IVA % del cargo ${i + 1}`} type="number" min={0} value={c.iva} style={{ width: 56 }} onChange={(e) => setCargo(c.key, { iva: e.target.value })} /></td>
                      <td className="ds-num ds-strong">{money(cargoImporte(c), currency)}</td>
                      <td className="ds-num ds-col-fija"><button type="button" className="icon-btn icon-btn--quitar" title="Quitar cargo" aria-label="Quitar cargo" onClick={() => removeCargo(c.key)}>×</button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {/* Fuera de la tabla a propósito: la tabla scrollea de lado y un botón en su
              pie quedaría corrido a la derecha, fuera de vista. */}
          <div className="row wrap gap-3" style={{ alignItems: "center", justifyContent: "space-between", padding: "12px 16px", borderTop: "1.5px solid var(--ds-color-gray-100)" }}>
            <span className="ds-body-sm ds-muted" style={{ flex: "1 1 320px" }}>
              Cargos de producto: flete, servicio de corte, impuestos de exterior… Business Central los reparte entre las líneas al registrar la factura.
            </span>
            <Button variant="outline" size="sm" onClick={() => addCargo()}>+ Agregar cargo</Button>
          </div>
        </Card>

        <div className="row mt-6" style={{ justifyContent: "flex-end" }}>
          <div className="totals" style={{ minWidth: 340 }}>
            <div className="totals__row"><span>Subtotal (excl. IVA)</span><span>{money(subtotal, currency)}</span></div>
            <div className="totals__row"><span>Cargos</span><span>{money(cargosTotal, currency)}</span></div>
            <div className="totals__row"><span>IVA</span><span>{money(ivaTotal, currency)}</span></div>
            <div className="totals__row totals__row--grand" style={{ gridColumn: "1 / -1" }}><span>Total</span><span>{money(total, currency)}</span></div>
          </div>
        </div>
      </main>

      {editCargoCC && (
        <Modal title="Centro de costo del cargo" onClose={() => setEditCargoCC(null)}
          footer={<>
            <Button variant="outline" onClick={() => setEditCargoCC(null)}>Cancelar</Button>
            <Button onClick={() => { setCargo(editCargoCC.key, { cc: editCargoCC.cc || undefined }); setEditCargoCC(null); }}>Guardar</Button>
          </>}>
          <p className="ds-body-sm ds-muted" style={{ marginBottom: 16 }}>{[editCargoCC.chargeNo, editCargoCC.descripcion].filter(Boolean).join(" — ") || "Cargo nuevo"}</p>
          <Field label="Centro de costo" help="El cargo va a Business Central con este centro de costo. No lleva obra ni tarea: BC no acepta N.º proyecto en una línea de cargo.">
            {/* "El de las líneas" es la opción vacía: el Combobox no se puede vaciar
                solo, igual que "Sin obra" en el destino de una línea. */}
            <Combobox items={[{ codigo: "", nombre: ccDeLineas ? `El de las líneas (${ccDeLineas})` : "El de las líneas" }, ...obras]}
              value={editCargoCC.cc ?? ""} onChange={(k) => setEditCargoCC({ ...editCargoCC, cc: k })}
              getKey={(o) => o.codigo} getLabel={etiquetaObra} getSearch={(o) => `${o.codigo} ${o.nombre}`} placeholder="El de las líneas…" />
          </Field>
          {/* Mismo aviso que en el destino de una línea: un código que no es obra en BC
              no aparece en el buscador, y al guardar la orden se descarta. */}
          {!!editCargoCC.cc && obras.length > 0 && !obras.some((o) => o.codigo === editCargoCC.cc) && (
            <p className="ds-body-sm" style={{ color: "var(--ds-text-danger)", margin: "8px 0 0" }}>
              El cargo trae <span className="ds-strong">{editCargoCC.cc}</span>, que no está en el catálogo de obras de
              Business Central. Elegí uno de la lista: al guardar la orden, un código que no es obra se descarta.
            </p>
          )}
        </Modal>
      )}

      {editObra && (
        <Modal title="Destino de la línea" onClose={() => setEditObra(null)}
          footer={<>
            <Button variant="outline" onClick={() => setEditObra(null)}>Cancelar</Button>
            <Button
              disabled={!!editObra.proyecto && tareasDe(editObra.proyecto).length > 0 && !editObra.taskNo}
              onClick={() => {
                setRow(editObra.key, {
                  proyecto: editObra.proyecto || undefined, taskNo: editObra.proyecto ? (editObra.taskNo || undefined) : undefined,
                  maquinaNo: editObra.maquinaNo || undefined, maquinaNombre: editObra.maquinaNombre || undefined,
                });
                setEditObra(null);
              }}>Guardar</Button>
          </>}>
          <p className="ds-body-sm ds-muted" style={{ marginBottom: 16 }}>{[editObra.articuloId, editObra.descripcion].filter(Boolean).join(" — ")}</p>
          <Field label="Obra" help="Con obra, el material entra al almacén de esa obra y al recibirlo se liquida solo a la tarea, como una boleta (un servicio se carga directo a la obra). Sin obra, entra al almacén de recepción.">
            <Combobox items={obrasConVacio} value={editObra.proyecto ?? ""}
              onChange={(k) => { setEditObra({ ...editObra, proyecto: k, taskNo: "" }); if (k) cargarTareas(k); }}
              getKey={(o) => o.codigo} getLabel={etiquetaObra} getSearch={(o) => `${o.codigo} ${o.nombre}`} placeholder="Sin obra…" />
          </Field>
          {/* Casi todas las órdenes viejas traen el código del ALMACÉN copiado en el
              campo Obra (el bug que se arregló en el servidor). Si ese código no
              es una obra de BC, el Combobox de arriba no lo encuentra y sale
              vacío: hay que decir por qué, o parece que la línea no tiene obra. */}
          {!!editObra.proyecto && obras.length > 0 && !obras.some((o) => o.codigo === editObra.proyecto) && (
            <p className="ds-body-sm" style={{ color: "var(--ds-text-danger)", margin: "8px 0 0" }}>
              La línea trae <span className="ds-strong">{editObra.proyecto}</span>, que no está en el catálogo de obras de
              Business Central (por eso el campo de arriba sale vacío). Elegí la obra real o dejala sin obra: BC rechaza
              el pedido completo si el Project No. no existe.
            </p>
          )}
          {!!editObra.proyecto && editObra.tipo !== "articulo" && (
            <p className="ds-body-sm ds-muted" style={{ margin: "8px 0 0" }}>
              En una línea de {etiquetaTipoLinea(editObra.tipo).toLowerCase()}, la obra viaja a Business Central como
              <span className="ds-strong"> centro de costo</span>, no como proyecto: BC no acepta N.º proyecto fuera de
              las líneas de artículo. Por eso no lleva tarea.
            </p>
          )}
          {!!editObra.proyecto && editObra.tipo === "articulo" && (
            <Field label="Tarea" help="Obligatoria cuando la línea va a una obra: BC no acepta un Job No. sin tarea." className="mt-4">
              <Combobox items={tareasDe(editObra.proyecto)} value={editObra.taskNo ?? ""}
                onChange={(k) => setEditObra({ ...editObra, taskNo: k })}
                getKey={(t) => t.jobTaskNo} getLabel={etiquetaTarea} getSearch={(t) => `${t.jobTaskNo} ${t.descripcion}`}
                placeholder={tareasDe(editObra.proyecto).length ? "Elegí tarea…" : "Sin tareas en BC"} />
            </Field>
          )}
          {/* La MÁQUINA es otra cosa que la obra: no dice a dónde entra el material
              sino qué equipo se lo come. Va en la misma línea del pedido en BC, así
              que se corrige acá y viaja al guardar la orden. El activo fijo no la
              lleva (se capitaliza contra el activo). */}
          {editObra.tipo !== "activo_fijo" && (
            <CampoMaquina className="mt-4" maquinas={catMaq} cargando={maqCargando}
              value={editObra.maquinaNo ?? ""} nombre={editObra.maquinaNombre ?? ""}
              help="Opcional. El equipo al que va el repuesto (N.º máquina de la línea en BC). Si esta línea va a varias máquinas, cerrá y usá «Repartir entre máquinas»."
              onChange={(no, nom) => setEditObra({ ...editObra, maquinaNo: no, maquinaNombre: nom })} />
          )}
        </Modal>
      )}

      {reparto && (
        <RepartoMaquinasModal
          codigo={reparto.articuloId} descripcion={reparto.descripcion}
          total={Number(reparto.cantidad) || 0} unidad={reparto.unidad}
          maquinaInicial={reparto.maquinaNo ?? ""} maquinaNombreInicial={nombreMaquina(reparto.maquinaNo ?? "", reparto.maquinaNombre)}
          maquinas={catMaq} cargando={maqCargando}
          onClose={() => setReparto(null)} onGuardar={guardarReparto} />
      )}

      {addOpen && (
        <AgregarLineasSolicitud
          lineas={lineasDisponibles}
          yaAgregada={(l) => yaEnOrden.has(l.id)}
          onAgregar={agregarDeSolicitud}
          onQuitar={quitarDeSolicitud}
          onClose={(n) => { setAddOpen(false); if (n > 0) toast(`${cuenta(n, "línea agregada", "líneas agregadas")} — todavía hay que darle a “Guardar cambios”.`, "success"); }} />
      )}

      <div className="action-bar">
        <div className="action-bar__inner">
          <span className="ds-muted">{cuenta(rows.length + cargoRows.length, "línea", "líneas")} · <span className="ds-strong">{money(total, currency)}</span></span>
          <div className="row gap-3 action-bar__cta">
            <Button variant="outline" onClick={salirALaOrden}>Cancelar</Button>
            <Button onClick={guardar} disabled={guardando}>{guardando ? "Guardando…" : "Guardar cambios"}</Button>
          </div>
        </div>
      </div>
    </>
  );
}
