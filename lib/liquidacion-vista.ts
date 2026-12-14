// Cómo se ve en pantalla (resumen de Bodega) lo que pasó con la liquidación a la obra
// de cada línea. Sin dependencias de servidor: lo usa la página del navegador. La
// liquidación en sí está en lib/liquidar-obra.ts.

// Lo que devuelven /api/bc/registrar, /api/bc/recibir y /api/bc/liquidar-obra.
export type LiquidacionVista = {
  recepcion: string;
  liquidadas: { itemNo: string; variantCode: string; jobNo: string; taskNo: string; cantidad?: number; maquinaNo?: string }[];
  pendientes: { itemNo: string; variantCode: string; jobNo?: string; taskNo?: string; maquinaNo?: string; motivo: string }[];
  error?: string;
};

//  · liquidado → entró al almacén de la obra y se consumió a su tarea (como una boleta);
//  · pendiente → quedó en el almacén de la obra sin liquidar, con el motivo;
//  · cargado   → BC lo consumió en el mismo registro (pedido viejo que todavía lleva
//                el proyecto en la línea, o un artículo que no es de inventario).
export type EstadoLiq = "liquidado" | "pendiente" | "cargado";

export type LineaParaLiq = { tipo?: string; itemNo?: string; variantCode?: string; obra?: string; taskNo?: string; maquinaNo?: string };

const may = (s: unknown) => String(s ?? "").trim().toUpperCase();

// Consumo directo = artículo con obra Y tarea. Lo demás no se liquida solo.
export function esConsumoDirecto(l: LineaParaLiq): boolean {
  return (l.tipo ?? "articulo") === "articulo" && !!may(l.itemNo) && !!may(l.obra) && !!may(l.taskNo);
}

// `alReintentar`: en un reintento, la línea que ya no tiene movimiento abierto es
// porque se consumió (en el intento anterior o con una boleta), no porque BC la haya
// cargado al registrar.
export function estadoDeLiquidacion(l: LineaParaLiq, liq: LiquidacionVista | null | undefined, alReintentar = false): { estado?: EstadoLiq; motivo?: string } {
  if (!liq || !esConsumoDirecto(l)) return {};
  // La máquina distingue el mismo repuesto para dos máquinas; solo cuenta si los dos
  // lados la traen (las respuestas viejas y las obras no la tienen).
  const es = (x: { itemNo: string; variantCode: string; jobNo?: string; taskNo?: string; maquinaNo?: string }) =>
    may(x.itemNo) === may(l.itemNo) && may(x.variantCode) === may(l.variantCode)
    && (!x.jobNo || may(x.jobNo) === may(l.obra)) && (!x.taskNo || may(x.taskNo) === may(l.taskNo))
    && (!x.maquinaNo || !may(l.maquinaNo) || may(x.maquinaNo) === may(l.maquinaNo));
  if ((liq.liquidadas ?? []).some(es)) return { estado: "liquidado" };
  const p = (liq.pendientes ?? []).find(es);
  if (p) return { estado: "pendiente", motivo: p.motivo };
  if (liq.error) return { estado: "pendiente", motivo: liq.error };
  return { estado: alReintentar ? "liquidado" : "cargado" };
}

// Una línea para el aviso (toast) cuando no hay resumen en pantalla: recibir con la
// factura en revisión. "" si no hubo nada que liquidar.
export function avisoDeLiquidacion(liq: LiquidacionVista | null | undefined): string {
  if (!liq) return "";
  if (liq.error) return ` · OJO: lo de obra NO se liquidó a su tarea (${liq.error}); quedó en el almacén de la obra`;
  const pend = liq.pendientes ?? [];
  if (pend.length) {
    const n = pend.length;
    return ` · OJO: ${n} ${n === 1 ? "línea de obra quedó" : "líneas de obra quedaron"} sin liquidar en el almacén de la obra (${pend[0].motivo})`;
  }
  const n = (liq.liquidadas ?? []).length;
  return n ? ` · liquidado a la obra (${n} ${n === 1 ? "línea" : "líneas"}, recepción ${liq.recepcion})` : "";
}
