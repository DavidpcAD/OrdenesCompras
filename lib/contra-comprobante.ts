// ════════════════════════════════════════════════════════════════════════════════
// LO QUE VA A QUEDAR EN BC CONTRA LO QUE COBRÓ EL PROVEEDOR — antes de registrar.
//
// Por qué existe (Contabilidad, dic 2026): la Auditoría encontró facturas registradas
// por la app con miles —y en una, cientos de miles— de colones de diferencia contra el
// XML del proveedor. Todas igual: la app registra con el precio del PEDIDO (le manda a
// BC N.º de artículo y cantidad, nada más) y el proveedor había facturado otro precio.
// El freno de precio (lib/freno-precio.ts) no lo ve porque compara la orden contra el
// pedido de BC, y esos dos estaban de acuerdo entre sí: el que no estaba de acuerdo
// era el papel.
//
// El papel ya está en la app: el XML que el proveedor mandó al buzón de facturación,
// el mismo que lee la Auditoría. Acá se compara su total contra el total con IVA que
// se va a registrar, con el mismo criterio de "significativo" que la Auditoría
// (lib/descuadre-monto.ts): los céntimos de redondeo pasan, un precio distinto no.
//
// LA REGLA, según para qué lado no cuadra:
//   · BC DE MÁS (se registraría más de lo que cobró el proveedor). No hay caso normal
//     que lo explique: es pagar de más. Solo Contabilidad puede seguir, con motivo.
//     Bodega recibe el material sin factura y Contabilidad corrige el precio y la
//     registra desde Facturas en revisión.
//   · BC DE MENOS (se registraría menos). Hay casos legítimos —la factura trae material
//     de otra orden, o cobra algo que no se registra ahora, o el proveedor cobró de más
//     y se le pide nota de crédito—, así que cualquiera puede seguir diciendo cuál.
//
// Sin comprobante en el correo (todavía no llegó, o el N.º no calza con uno solo) NO
// se frena: no hay contra qué comparar, y trabar un registro por la falta de un correo
// sería peor que no tener el freno.
//
// Esto es lo PURO (lo usan la pantalla y el servidor). Lo que lee la base vive en
// lib/freno-comprobante.ts.
// ════════════════════════════════════════════════════════════════════════════════
import { descuadreDeMonto } from "./descuadre-monto.ts";
import { money } from "./helpers.ts";

/** El comprobante del correo que corresponde al N.º de factura que se está digitando. */
export type ComprobanteCorreo = {
  consecutivo: string;
  fechaEmision: string;
  total: number;
  moneda: string;
  nombreEmisor: string;
};

export type ContraComprobante = {
  comprobante: ComprobanteCorreo;
  /** El total con IVA que se va a registrar en BC, en la moneda de la orden. */
  totalBc: number;
  moneda: string;
  /** BC menos el proveedor. Positivo = BC quedaría con de más. */
  diferencia: number;
  /** La diferencia es redondeo (o no hay): se puede registrar sin preguntar nada. */
  cuadra: boolean;
};

const monedaNormal = (m: string | null | undefined) => {
  const v = String(m ?? "").trim().toUpperCase();
  return v === "" || v === "LCY" ? "CRC" : v;
};

/**
 * La comparación, o `null` cuando no hay nada que comparar: sin comprobante, sin total,
 * o con monedas distintas (un total en dólares contra uno en colones no dice nada sin
 * el tipo de cambio, y adivinarlo sería inventar una diferencia).
 */
export function contraComprobante(
  comprobante: ComprobanteCorreo | null | undefined,
  totalBc: number | null | undefined,
  monedaOrden: string | null | undefined,
): ContraComprobante | null {
  if (!comprobante || totalBc == null || !Number.isFinite(totalBc) || totalBc <= 0) return null;
  if (!Number.isFinite(comprobante.total) || comprobante.total <= 0) return null;
  if (monedaNormal(comprobante.moneda) !== monedaNormal(monedaOrden)) return null;
  const d = descuadreDeMonto(comprobante.total, totalBc, monedaOrden);
  if (!d) return null;
  return {
    comprobante, totalBc, moneda: String(monedaOrden ?? ""),
    diferencia: d.diferencia, cuadra: !d.significativo,
  };
}

export type MotivoDescuadre = "otra_orden" | "falta_material" | "nota_credito" | "no_es_este" | "otro";

export const MOTIVOS_DESCUADRE: { v: MotivoDescuadre; label: string; lado: "menos" | "ambos" }[] = [
  { v: "otra_orden", label: "La factura trae material de otra orden", lado: "menos" },
  { v: "falta_material", label: "La factura cobra material que no se registra ahora", lado: "menos" },
  { v: "nota_credito", label: "El proveedor cobró de más: se le pide nota de crédito", lado: "menos" },
  { v: "no_es_este", label: "El comprobante del correo no es esta factura", lado: "ambos" },
  { v: "otro", label: "Otro motivo", lado: "ambos" },
];

/** Los motivos que tienen sentido para el lado de la diferencia. */
export function motivosPara(diferencia: number) {
  return MOTIVOS_DESCUADRE.filter((m) => m.lado === "ambos" || diferencia < 0);
}

/** Lo que manda la pantalla cuando la persona dice por qué no cuadra. */
export type DescuadreAceptado = {
  motivo: MotivoDescuadre;
  detalle?: string;
  /** La diferencia que vio la persona al aceptar: si cambió, la aceptación no vale. */
  diferencia: number;
};

/** BC de menos: cualquiera, con motivo. BC de más: solo Contabilidad. */
export function puedeAceptar(diferencia: number, rol: string | null | undefined): boolean {
  return diferencia < 0 || rol === "contabilidad";
}

const DETALLE_MINIMO = 5;

/**
 * ¿Lo que mandó la pantalla alcanza para registrar con esta diferencia? El servidor no
 * le cree a la pantalla: vuelve a comparar, y la aceptación tiene que ser de ESTA
 * diferencia (si cambiaron las cantidades después de aceptar, se vuelve a preguntar).
 */
export function aceptacionValida(
  c: ContraComprobante,
  a: unknown,
  rol: string | null | undefined,
): { ok: true; motivo: MotivoDescuadre; detalle: string } | { ok: false; razon: string } {
  if (!puedeAceptar(c.diferencia, rol)) {
    return { ok: false, razon: "Solo Contabilidad puede registrar una factura por más de lo que cobró el proveedor." };
  }
  const x = (a ?? null) as Partial<DescuadreAceptado> | null;
  if (!x || typeof x !== "object" || !x.motivo) return { ok: false, razon: "Falta decir por qué no cuadra." };
  if (!motivosPara(c.diferencia).some((m) => m.v === x.motivo)) {
    return { ok: false, razon: "Ese motivo no explica una diferencia para ese lado." };
  }
  const detalle = String(x.detalle ?? "").trim().slice(0, 300);
  if (x.motivo === "otro" && detalle.length < DETALLE_MINIMO) {
    return { ok: false, razon: "Con «Otro motivo» hay que escribir cuál." };
  }
  const vista = Number(x.diferencia);
  if (!Number.isFinite(vista) || Math.abs(vista - c.diferencia) > 1) {
    return { ok: false, razon: "La diferencia cambió desde que se aceptó: hay que volver a revisarla." };
  }
  return { ok: true, motivo: x.motivo, detalle };
}

/** "₡185 399,69 de más" */
export function textoDiferencia(c: ContraComprobante): string {
  return `${money(Math.abs(c.diferencia), c.moneda)} de ${c.diferencia > 0 ? "más" : "menos"}`;
}

/** El titular, igual en la pantalla y en el error del servidor. */
export function tituloContraComprobante(c: ContraComprobante): string {
  return `El proveedor cobró ${money(c.comprobante.total, c.moneda)} y esto va a quedar en Business Central por ${money(c.totalBc, c.moneda)}`;
}

/**
 * Qué hacer, según el lado, quién está registrando y desde dónde: en Registrar factura
 * el material todavía se puede recibir sin factura; en Facturas en revisión ya está
 * recibido y lo que queda es que Contabilidad la registre.
 */
export function queHacer(c: ContraComprobante, rol: string | null | undefined, accion: "registrar" | "facturar" = "registrar"): string {
  const plata = money(Math.abs(c.diferencia), c.moneda);
  if (c.diferencia > 0) {
    const base = `Le quedarían ${plata} de más en la cuenta por pagar al proveedor. `
      + "Casi siempre es que la orden tiene otro precio que la factura: compará precio por precio contra el papel.";
    return rol === "contabilidad"
      ? `${base} Si el precio de la orden está mal, corregilo antes de registrar. Si de verdad va así, decí por qué.`
      : accion === "facturar"
        ? `${base} Así no se puede registrar: dejala en revisión y avisale a Contabilidad para que corrija el precio y la registre.`
        : `${base} Así no se puede registrar: si el material llegó, recibilo sin factura («¿Llegó el material pero no la factura?») `
          + "y Contabilidad corrige el precio y la registra desde Facturas en revisión.";
  }
  return `Se registrarían ${plata} menos de lo que cobró el proveedor. `
    + "Si la factura trae material de otra orden o que no se registra ahora, o el proveedor cobró de más y se le pide nota de crédito, decí cuál. "
    + "Si no, compará precio por precio contra el papel.";
}

/** El "no" del servidor, completo, para cuando la pantalla no lo vio venir. */
export function errorDelFreno(c: ContraComprobante, accion: "registrar" | "facturar", rol: string | null | undefined, razon?: string): string {
  return `NO se ${accion === "registrar" ? "registró" : "facturó"}: ${tituloContraComprobante(c)} `
    + `(comprobante ${c.comprobante.consecutivo}).\n\n${queHacer(c, rol, accion)}`
    + (razon ? `\n\n${razon}` : "");
}

/** Lo que queda escrito en la bitácora de la orden cuando alguien siguió igual. */
export function textoBitacora(c: ContraComprobante, motivo: MotivoDescuadre, detalle: string, numeroFactura: string): string {
  const etiqueta = MOTIVOS_DESCUADRE.find((m) => m.v === motivo)?.label ?? motivo;
  return `Factura ${numeroFactura} registrada con ${textoDiferencia(c)} contra el comprobante del correo `
    + `${c.comprobante.consecutivo} (proveedor ${money(c.comprobante.total, c.moneda)}, BC ${money(c.totalBc, c.moneda)}). `
    + `Motivo: ${etiqueta}${detalle ? ` — ${detalle}` : ""}`;
}
