// LIQUIDAR A LA OBRA lo que entró con una recepción de consumo directo.
//
// Regla de Contabilidad (9 dic 2026): el ARTÍCULO que se compra para una obra lleva
// Almacén, CC y AC — no Proyecto ni Tarea. Entra al almacén de la obra y DESPUÉS se
// consume contra la obra y la tarea, igual que una boleta. Antes la línea del pedido
// llevaba el Job y BC consumía en la misma factura con el grupo de registro del
// proveedor: el costo caía en otra cuenta y Contabilidad lo ajustaba a mano.
//
// Esto corre DESPUÉS de que BC registró la recepción (con o sin factura). Nunca la
// tumba: lo que no se pueda liquidar queda en el almacén de la obra, dicho con su
// motivo, y se puede reintentar (o liquidar con boleta). Pasar dos veces no consume
// doble: solo se toman movimientos de compra que siguen ABIERTOS.
//
// La parte que decide (qué movimiento va a qué obra y tarea) no habla con BC y está
// cubierta por lib/liquidar-obra.test.ts. La que habla con BC entra por `io`.
import { bcRecepcionesDelPedido, bcEntradasAbiertasDeRecepcion, bcAsignarTareaEnAlmacen, bcConsumirEnObra, type EntradaAbiertaBc, type ConsumoObraBc, type LineaReplaceBc } from "./bc.ts";

// Una línea de la orden que es consumo directo: artículo con obra Y tarea. La obra sin
// tarea es compra para stock de esa obra (se liquida después con boleta, como siempre).
export type LineaCd = { itemNo: string; variantCode: string; locationCode: string; jobNo: string; taskNo: string };

export type Liquidada = { entryNo: number; itemNo: string; variantCode: string; cantidad: number; jobNo: string; taskNo: string; locationCode: string };
export type PendienteLiq = { entryNo?: number; itemNo: string; variantCode: string; cantidad: number; locationCode: string; jobNo?: string; taskNo?: string; motivo: string };

export type ResultadoLiquidacion = {
  recepcion: string;          // N.º CR-… de la recepción que se liquidó ("" si no se supo cuál)
  liquidadas: Liquidada[];
  pendientes: PendienteLiq[];
  // Fallo general: no se llegó ni a saber qué había que liquidar (BC no contestó).
  error?: string;
};

const may = (s: unknown) => String(s ?? "").trim().toUpperCase();
const clave = (item: unknown, variante: unknown, almacen: unknown) => `${may(item)}|${may(variante)}|${may(almacen)}`;

// Las líneas de consumo directo de la orden, ya traducidas como viajan a BC
// (`lineasOrdenParaBc`): de ahí sale el almacén real de cada una.
export function lineasCd(lineas: LineaReplaceBc[]): LineaCd[] {
  return (lineas ?? [])
    .filter((l) => (l.tipo ?? "articulo") === "articulo" && (l.itemNo ?? "").trim() && (l.jobNo ?? "").trim() && (l.taskNo ?? "").trim())
    .map((l) => ({
      itemNo: (l.itemNo ?? "").trim(), variantCode: (l.variantCode ?? "").trim(),
      locationCode: (l.locationCode ?? "").trim(), jobNo: (l.jobNo ?? "").trim(), taskNo: (l.taskNo ?? "").trim(),
    }));
}

// Qué movimiento se consume contra qué obra y tarea. Un movimiento de la recepción
// se empareja con la línea de la orden por artículo + variante + almacén:
//  · sin línea de consumo directo que calce → no es de obra (compra para stock), se
//    deja quieto y no se menciona;
//  · calza con una sola obra/tarea → se liquida ahí;
//  · calza con dos tareas distintas → no se adivina: queda pendiente para boleta;
//  · el artículo es de consumo directo pero entró a OTRO almacén que el de la obra →
//    pendiente: BC solo consume desde el almacén con el código de la obra.
export function planDeConsumo(entradas: EntradaAbiertaBc[], cd: LineaCd[]): { aConsumir: (EntradaAbiertaBc & { jobNo: string; taskNo: string })[]; pendientes: PendienteLiq[] } {
  const porClave = new Map<string, LineaCd[]>();
  for (const l of cd) {
    const k = clave(l.itemNo, l.variantCode, l.locationCode);
    porClave.set(k, [...(porClave.get(k) ?? []), l]);
  }
  const aConsumir: (EntradaAbiertaBc & { jobNo: string; taskNo: string })[] = [];
  const pendientes: PendienteLiq[] = [];
  for (const e of entradas ?? []) {
    if (!(e.restante > 0)) continue;
    const base = { entryNo: e.entryNo, itemNo: e.itemNo, variantCode: e.variantCode, cantidad: e.restante, locationCode: e.locationCode };
    const calzan = porClave.get(clave(e.itemNo, e.variantCode, e.locationCode)) ?? [];
    const destinos = [...new Map(calzan.map((l) => [`${may(l.jobNo)}|${may(l.taskNo)}`, l])).values()];
    if (destinos.length === 1) {
      const d = destinos[0];
      if (may(d.locationCode) !== may(d.jobNo)) {
        pendientes.push({ ...base, jobNo: d.jobNo, taskNo: d.taskNo,
          motivo: `entró al almacén ${e.locationCode}, que no es el de la obra ${d.jobNo}: se liquida con boleta` });
      } else {
        aConsumir.push({ ...e, jobNo: d.jobNo, taskNo: d.taskNo });
      }
      continue;
    }
    if (destinos.length > 1) {
      pendientes.push({ ...base, jobNo: destinos[0].jobNo,
        motivo: `la orden lo pide para ${destinos.length} tareas (${destinos.map((d) => d.taskNo).join(", ")}) y BC no dice cuál es cuál: se liquida con boleta` });
    }
  }
  return { aConsumir, pendientes };
}

// La recepción que dejó el registro recién hecho: la de N.º más alto del pedido (la
// serie de BC solo crece). Si se sabe la fecha con que se registró, tiene que coincidir:
// es la red para no liquidar una recepción vieja si la nueva todavía no aparece.
export function recepcionRecienRegistrada(recepciones: { documentNo: string; fecha: string }[], fecha?: string): string {
  const orden = [...(recepciones ?? [])].sort((a, b) => b.documentNo.localeCompare(a.documentNo, "en", { numeric: true }));
  const ultima = orden[0];
  if (!ultima) return "";
  const f = (fecha ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(f) && ultima.fecha && ultima.fecha.slice(0, 10) !== f) return "";
  return ultima.documentNo;
}

export type IoLiquidar = {
  recepcionesDelPedido: (orderNo: string) => Promise<{ documentNo: string; fecha: string }[]>;
  entradasAbiertas: (documentNo: string) => Promise<EntradaAbiertaBc[]>;
  asignarTarea: (entryNo: number, jobNo: string, taskNo: string, cantidad: number) => Promise<string | null>;
  consumir: (p: { entryNos: number[]; jobNo: string; jobTaskNo: string; documentNo: string; realizadoPor?: string; postingDate?: string }) => Promise<ConsumoObraBc>;
};

const IO_BC: IoLiquidar = {
  recepcionesDelPedido: bcRecepcionesDelPedido,
  entradasAbiertas: bcEntradasAbiertasDeRecepcion,
  asignarTarea: bcAsignarTareaEnAlmacen,
  consumir: bcConsumirEnObra,
};

// Corre `fn` sobre la lista con a lo sumo `n` a la vez, y devuelve en el MISMO orden.
async function enParalelo<T, R>(lista: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(lista.length);
  let i = 0;
  const trabajador = async () => { while (i < lista.length) { const k = i++; out[k] = await fn(lista[k]); } };
  await Promise.all(Array.from({ length: Math.min(n, lista.length) }, trabajador));
  return out;
}

const textoError = (e: unknown) => String((e as any)?.message ?? e).replace(/^Error:\s*/, "");

// Liquida lo que entró con la recepción. `recepcionNo` cuando ya se sabe (solo
// recepción: BC lo devuelve); si no, se busca la recién registrada del pedido.
// Devuelve null cuando la orden no tiene consumo directo de artículos: ahí no se le
// pregunta nada a BC.
export async function liquidarEnObra(input: {
  orderNo: string; recepcionNo?: string; lineas: LineaReplaceBc[]; postingDate?: string; realizadoPor?: string;
}, ioIn?: IoLiquidar): Promise<ResultadoLiquidacion | null> {
  const cd = lineasCd(input.lineas);
  if (!cd.length) return null;
  const io = ioIn ?? IO_BC;
  let recepcion = (input.recepcionNo ?? "").trim();
  try {
    if (!recepcion) recepcion = recepcionRecienRegistrada(await io.recepcionesDelPedido(input.orderNo), input.postingDate);
    if (!recepcion) return { recepcion: "", liquidadas: [], pendientes: [], error: `no se encontró en BC la recepción que se acaba de registrar del pedido ${input.orderNo}` };
    const { aConsumir, pendientes } = planDeConsumo(await io.entradasAbiertas(recepcion), cd);
    const liquidadas: Liquidada[] = [];
    const base = (e: (typeof aConsumir)[number]) => ({ entryNo: e.entryNo, itemNo: e.itemNo, variantCode: e.variantCode, cantidad: e.restante, locationCode: e.locationCode, jobNo: e.jobNo, taskNo: e.taskNo });
    // 1) La tarea de cada movimiento en el almacén de la obra. Son filas distintas, así
    //    que van de a varias a la vez: con muchas líneas de obra el registro no se alarga.
    const asignadas = await enParalelo(aConsumir, 4, async (e) => {
      try { return { e, motivo: await io.asignarTarea(e.entryNo, e.jobNo, e.taskNo, e.restante) }; }
      catch (err) { return { e, motivo: textoError(err) }; }
    });
    // 2) El consumo, de a UNO y en orden: todos escriben en el mismo diario de proyectos
    //    de BC (el de Boletas), y si BC rechaza uno, los demás siguen y cada línea dice lo
    //    suyo. Uno por llamada también para que el resultado sea exacto por línea.
    for (const { e, motivo } of asignadas) {
      if (motivo) { pendientes.push({ ...base(e), motivo }); continue; }
      try {
        const r = await io.consumir({ entryNos: [e.entryNo], jobNo: e.jobNo, jobTaskNo: e.taskNo, documentNo: recepcion, realizadoPor: input.realizadoPor, postingDate: input.postingDate });
        if (r.ok) liquidadas.push(base(e));
        else pendientes.push({ ...base(e), motivo: r.mensaje || "BC no confirmó el consumo" });
      } catch (err) {
        pendientes.push({ ...base(e), motivo: textoError(err) });
      }
    }
    return { recepcion, liquidadas, pendientes };
  } catch (err) {
    return { recepcion, liquidadas: [], pendientes: [], error: textoError(err) };
  }
}

// Lo que queda en la bitácora de la orden. null cuando no pasó nada que contar.
export function textoBitacoraLiquidacion(r: ResultadoLiquidacion | null): { tipo: "obra_liquidada" | "obra_sin_liquidar"; detalle: string } | null {
  if (!r) return null;
  if (r.error) return { tipo: "obra_sin_liquidar", detalle: `No se liquidó a la obra${r.recepcion ? ` lo de la recepción ${r.recepcion}` : ""}: ${r.error}. El material quedó en el almacén de la obra.` };
  if (!r.liquidadas.length && !r.pendientes.length) return null;
  const linea = (x: { itemNo: string; variantCode: string; cantidad: number; jobNo?: string; taskNo?: string }) =>
    `${x.itemNo}${x.variantCode ? ` (${x.variantCode})` : ""} × ${x.cantidad}${x.jobNo ? ` → ${x.jobNo}${x.taskNo ? ` · tarea ${x.taskNo}` : ""}` : ""}`;
  const partes: string[] = [];
  if (r.liquidadas.length) partes.push(`Liquidado a la obra (recepción ${r.recepcion}): ${r.liquidadas.map(linea).join("; ")}`);
  if (r.pendientes.length) partes.push(`Quedó en el almacén de la obra sin liquidar: ${r.pendientes.map((p) => `${linea(p)} — ${p.motivo}`).join("; ")}`);
  return { tipo: r.pendientes.length ? "obra_sin_liquidar" : "obra_liquidada", detalle: partes.join(" · ") };
}
