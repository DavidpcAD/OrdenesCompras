// ════════════════════════════════════════════════════════════════════════════════
// LOS AJUSTES QUE CONTABILIDAD REGISTRA DESPUÉS SOBRE UNA FACTURA DE COMPRA.
//
// Por qué existe (dic 2026): catorce facturas quedaron en BC a un precio distinto del
// que cobró el proveedor (el pase a ALM-FAB del 24 nov le cambió el precio al pedido y
// Fábrica las registró sin freno). No se pueden anular y volver a registrar: el
// material de casi todas ya se usó, y BC no deja anular una factura con el material
// consumido. Contabilidad las corrige con un documento aparte por la diferencia:
//
//   · BC de más  → una NOTA DE CRÉDITO con un cargo de producto asignado a la recepción.
//   · BC de menos → una FACTURA con un cargo de producto asignado a la recepción.
//
// La factura original sigue diciendo lo mismo en BC (₡316 400 aunque el proveedor
// cobró ₡131 000,31), así que la Auditoría y el chequeo de la orden la seguían
// mostrando descuadrada para siempre. Esto encuentra esos ajustes y los suma.
//
// CÓMO SE ENCUENTRAN, sin que nadie teclee nada especial: un cargo de producto deja un
// movimiento de valor sobre el MISMO movimiento de producto (la recepción) que la
// factura original. Se cuentan como ajuste de una factura solo los que:
//   · son de una nota de crédito o factura de compra REGISTRADA y distinta de ella
//     (un cargo dentro de la misma factura ya está en su total);
//   · son del MISMO proveedor (el flete de un tercero sobre la misma recepción no es
//     una corrección de lo que cobró este proveedor);
//   · están en colones: el costo del movimiento de valor viene en la moneda local, y
//     sumarlo a una factura en dólares sería inventar un tipo de cambio.
//
// Esto es lo PURO. La lectura de BC está en `bcAjustesDeFacturas` (lib/bc.ts).
// ════════════════════════════════════════════════════════════════════════════════

/** Un movimiento de valor de BC (página Mov_valor), con lo que hace falta acá. */
export type MovValorBc = {
  documento: string;
  /** "Purchase Invoice", "Purchase Credit Memo", "Purchase Receipt"… tal cual BC. */
  tipoDoc: string;
  lineaDoc: number;
  /** Código del cargo de producto; vacío si el movimiento es del artículo mismo. */
  cargo: string;
  /** El movimiento de producto al que pertenece (la recepción). */
  ile: number;
  articulo: string;
  /** Costo en moneda local, con signo: una nota de crédito resta. */
  costo: number;
  /** Proveedor (Source No.). */
  proveedor: string;
  /** Lo crea "Valorar stock" y no un documento: no es un ajuste de nadie. */
  ajusteCosto: boolean;
};

/** El encabezado de una nota de crédito o factura que trae cargos. */
export type DocumentoAjusteBc = {
  numero: string;
  tipo: "nota_credito" | "factura";
  numeroProveedor: string;
  fecha: string;
  proveedor: string;
  moneda: string;
  sinIva: number;
  conIva: number;
};

/** Un ajuste ya atribuido a UNA factura. Los montos llevan signo: negativo = BC baja. */
export type AjusteFactura = {
  documento: string;
  tipo: "nota_credito" | "factura";
  numeroProveedor: string;
  fecha: string;
  sinIva: number;
  conIva: number;
  /** Cuánto le tocó a cada línea de la factura original, sin IVA. */
  porLinea: { linea: number; articulo: string; sinIva: number }[];
};

export const DOC_FACTURA = "Purchase Invoice";
export const DOC_NOTA_CREDITO = "Purchase Credit Memo";

const r2 = (n: number) => Math.round(n * 100) / 100;
const esLocal = (m: string | null | undefined) => {
  const v = String(m ?? "").trim().toUpperCase();
  return v === "" || v === "CRC" || v === "LCY";
};

/**
 * Los ajustes de cada factura, por número de factura (CFR-…).
 *
 * `movsFacturas` son los movimientos de valor de las facturas que interesan (de ahí
 * sale qué recepción y qué línea es de cada una); `movsCargos`, los movimientos con
 * cargo de producto sobre esas mismas recepciones; `docs`, los encabezados de los
 * documentos que traen esos cargos.
 */
export function ajustesDeFacturas(
  movsFacturas: MovValorBc[],
  movsCargos: MovValorBc[],
  docs: DocumentoAjusteBc[],
): Map<string, AjusteFactura[]> {
  // De quién es cada recepción: la línea de factura que la facturó.
  const duenno = new Map<number, { factura: string; linea: number; articulo: string; proveedor: string }>();
  for (const m of movsFacturas) {
    if (m.tipoDoc !== DOC_FACTURA || m.cargo || m.ajusteCosto || !m.ile) continue;
    if (!duenno.has(m.ile)) {
      duenno.set(m.ile, { factura: m.documento, linea: m.lineaDoc, articulo: m.articulo, proveedor: m.proveedor });
    }
  }
  const docPor = new Map(docs.map((d) => [d.numero, d]));

  // factura → documento de ajuste → línea → costo
  const acum = new Map<string, Map<string, Map<number, { articulo: string; costo: number }>>>();
  for (const m of movsCargos) {
    if (!m.cargo || m.ajusteCosto) continue;
    if (m.tipoDoc !== DOC_FACTURA && m.tipoDoc !== DOC_NOTA_CREDITO) continue;
    const d = duenno.get(m.ile);
    if (!d || m.documento === d.factura) continue;
    const doc = docPor.get(m.documento);
    if (!doc || doc.proveedor !== d.proveedor || !esLocal(doc.moneda)) continue;
    const porDoc = acum.get(d.factura) ?? new Map();
    const porLinea = porDoc.get(m.documento) ?? new Map();
    const prev = porLinea.get(d.linea);
    if (prev) prev.costo += m.costo;
    else porLinea.set(d.linea, { articulo: d.articulo, costo: m.costo });
    porDoc.set(m.documento, porLinea);
    acum.set(d.factura, porDoc);
  }

  const out = new Map<string, AjusteFactura[]>();
  for (const [factura, porDoc] of acum) {
    const lista: AjusteFactura[] = [];
    for (const [numero, porLinea] of porDoc) {
      const doc = docPor.get(numero)!;
      const sinIva = r2([...porLinea.values()].reduce((s, x) => s + x.costo, 0));
      if (!sinIva) continue;
      // Si el documento entero es de esta factura, su total con IVA es el de BC, al
      // céntimo. Si se repartió entre varias, se le saca la proporción.
      const entero = Math.abs(Math.abs(sinIva) - doc.sinIva) <= 0.01;
      const factor = doc.sinIva > 0 ? doc.conIva / doc.sinIva : 1;
      const conIva = entero ? Math.sign(sinIva) * doc.conIva : r2(sinIva * factor);
      lista.push({
        documento: numero, tipo: doc.tipo, numeroProveedor: doc.numeroProveedor, fecha: doc.fecha,
        sinIva, conIva,
        porLinea: [...porLinea].map(([linea, x]) => ({ linea, articulo: x.articulo, sinIva: r2(x.costo) })),
      });
    }
    if (lista.length) out.set(factura, lista.sort((a, b) => a.fecha.localeCompare(b.fecha) || a.documento.localeCompare(b.documento)));
  }
  return out;
}

/** Lo que de verdad quedó en BC por esa factura: su total más sus ajustes. */
export function totalConAjustes(total: number, ajustes: readonly AjusteFactura[] | undefined): number {
  return r2(total + (ajustes ?? []).reduce((s, a) => s + a.conIva, 0));
}

const CUADRA = (a: number, b: number) => Math.abs(a - b) <= 0.5;

/**
 * Las descuadradas que con sus ajustes cuadran. Solo pasa a "cuadra" la que NO
 * cuadraba sola y SÍ cuadra con los ajustes: un cargo legítimo (un flete del mismo
 * proveedor, un descuento por volumen) sobre una factura que ya cuadraba no tiene que
 * volverla descuadrada.
 */
export function separarPorAjustes<T extends {
  comprobante: { total: number; moneda: string };
  factura: { numero: string; total: number; moneda: string };
}>(
  descuadradas: T[],
  ajustes: ReadonlyMap<string, readonly AjusteFactura[]>,
): { cuadran: (T & { totalAjustado: number })[]; siguen: T[] } {
  const cuadran: (T & { totalAjustado: number })[] = [];
  const siguen: T[] = [];
  for (const d of descuadradas) {
    const aj = ajustes.get(d.factura.numero);
    const total = aj?.length ? totalConAjustes(d.factura.total, aj) : null;
    if (total != null && d.factura.moneda === d.comprobante.moneda && CUADRA(total, d.comprobante.total)) {
      cuadran.push({ ...d, totalAjustado: total });
    } else {
      siguen.push(d);
    }
  }
  return { cuadran, siguen };
}

/**
 * Las líneas registradas de BC con el precio que les dejaron los ajustes. Sirve para
 * cotejar una orden contra lo que BC facturó: el precio efectivo de la línea es su
 * importe más lo que le asignaron los ajustes, entre su cantidad.
 */
export function lineasConAjustes<T extends { documentNo: string; lineNo: number; cantidad: number; precioUnitario: number }>(
  lineas: T[],
  ajustes: ReadonlyMap<string, readonly AjusteFactura[]>,
): T[] {
  if (!ajustes.size) return lineas;
  return lineas.map((l) => {
    const aj = ajustes.get(l.documentNo);
    if (!aj?.length || !(l.cantidad > 0)) return l;
    const extra = aj.reduce((s, a) => s + a.porLinea.filter((p) => p.linea === l.lineNo).reduce((t, p) => t + p.sinIva, 0), 0);
    return extra ? { ...l, precioUnitario: l.precioUnitario + extra / l.cantidad } : l;
  });
}

/** "NC-1 (nota de crédito, −₡28 250,00)" — para los mensajes. */
export function describirAjustes(ajustes: readonly AjusteFactura[], money: (n: number) => string): string {
  return ajustes
    .map((a) => `${a.documento} (${a.tipo === "nota_credito" ? "nota de crédito" : "factura de cargo"}, ${a.conIva < 0 ? "−" : "+"}${money(Math.abs(a.conIva))})`)
    .join(", ");
}
