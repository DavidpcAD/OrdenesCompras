// ¿CUÁNTO NO CUADRA, Y SI IMPORTA?
//
// La Auditoría marcaba "No cuadra" cualquier factura cuyo total en BC se separara más
// de ₡0,50 del XML del proveedor. Eso es correcto como dato, pero mezcla dos cosas que
// no tienen nada que ver:
//
//   - el REDONDEO: BC calcula el IVA renglón por renglón con otra cantidad de decimales
//     que el sistema del proveedor, y una factura de millones queda corrida un colón o dos.
//     Medido sobre los casos reales: de ₡0,06 a ₡23,17, nunca más de 0,063 %.
//   - el PRECIO: la factura se registró al precio del pedido y el proveedor cobró otro.
//     Ahí la diferencia es de miles o de cientos de miles, y es plata que se le paga
//     de más (o de menos) al proveedor.
//
// Con decenas de filas "No cuadra" casi todas de céntimos, las pocas de verdad no se
// veían (lo dijo Contabilidad: "nunca había notado esto"). Esta función separa las dos.
//
// SIGNIFICATIVA = ₡1 000 o más, o más del 1 % de la factura (con un piso de ₡100 para
// que un redondeo de céntimos en una factura chiquita no salte). En dólares y euros
// los mismos cortes en la moneda: $2 y $0,50. Los cortes van muy por encima del peor
// redondeo medido, así que una que salta es un precio distinto, no un decimal.

export type Descuadre = {
  /** Lo que tiene BC menos lo que cobró el proveedor. Positivo = BC tiene de más. */
  diferencia: number;
  /** Pasa los cortes: es un precio o una cantidad distinta, no redondeo. */
  significativo: boolean;
};

const CORTES: Record<"local" | "extranjera", { fijo: number; piso: number }> = {
  local: { fijo: 1000, piso: 100 },
  extranjera: { fijo: 2, piso: 0.5 },
};
const PORCENTAJE = 0.01;

const esColones = (moneda: string | null | undefined) => {
  const m = (moneda ?? "").trim().toUpperCase();
  return m === "" || m === "CRC" || m === "LCY";
};

const redondear = (n: number) => Math.round(n * 100) / 100;

/**
 * El descuadre entre lo que cobró el proveedor y lo que quedó en BC, en la moneda de
 * la factura. `null` si no hay contra qué comparar (sin factura de BC enlazada).
 *
 * Solo tiene sentido con la MISMA moneda en los dos lados: el cotejo no marca
 * descuadre cuando la moneda difiere, y quien la llama tiene que respetar eso.
 */
export function descuadreDeMonto(
  total: number,
  bcTotal: number | null | undefined,
  moneda: string | null | undefined,
): Descuadre | null {
  if (bcTotal == null || !Number.isFinite(bcTotal) || !Number.isFinite(total)) return null;
  const diferencia = redondear(bcTotal - total);
  const abs = Math.abs(diferencia);
  const { fijo, piso } = CORTES[esColones(moneda) ? "local" : "extranjera"];
  const base = Math.abs(total);
  const significativo = abs >= fijo || (abs >= piso && base > 0 && abs / base > PORCENTAJE);
  return { diferencia, significativo };
}

/** El corte, dicho como se le explica a Contabilidad. Una sola fuente para la pantalla. */
export const CRITERIO_DESCUADRE =
  "Sale en rojo cuando es de ₡1 000 o más ($2 en dólares) o de más del 1 % de la factura; lo de céntimos es redondeo del IVA y sale apagado.";
