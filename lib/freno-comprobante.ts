// FRENO CONTRA EL COMPROBANTE DEL CORREO — la parte que lee la base.
//
// La regla y por qué están en lib/contra-comprobante.ts. Acá solo se busca el
// comprobante que corresponde a la factura que se va a registrar (el mismo que le
// muestra la pantalla de Registrar factura para la fecha), se compara contra el total
// que manda la pantalla, y se decide si se sigue.
//
// El total viene de la pantalla y no se recalcula acá: es la misma cuenta que la
// persona ve en "Total factura (con IVA)" —con el flete de la primera entrega
// incluido—, y el freno de precio ya comprobó antes que BC va a facturar con los
// precios y el IVA de la orden. Si una pantalla vieja no lo manda, el freno no existe,
// como no existía antes.
//
// NUNCA tumba un registro por su cuenta: si la base no contesta, se sigue.
// BC_FRENO_COMPROBANTE=0 lo apaga desde Azure, como los otros frenos.
import { comprobanteDeNumero } from "./enlace-factura.ts";
import { cedulaDeProveedorBc, comprobantesPorCola, tablaCorreoExiste } from "./repo-facturas-correo.ts";
import { anotarEnOrden } from "./repo.ts";
import {
  aceptacionValida, contraComprobante, errorDelFreno, puedeAceptar, textoBitacora,
  type ComprobanteCorreo, type ContraComprobante,
} from "./contra-comprobante.ts";
import type { Orden, Role } from "./types.ts";

// El tipo de movimiento en la bitácora (components/timeline.tsx le pone nombre y color).
export const MOV_FACTURA_DIF_CORREO = "factura_dif_correo";

export function frenoComprobanteActivo(): boolean {
  const v = (process.env.BC_FRENO_COMPROBANTE ?? "").trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "no");
}

export type Freno409Comprobante = {
  ok: false; error: string; frenoComprobante: true;
  comprobante: ComprobanteCorreo; totalBc: number; diferencia: number;
  puedeAceptar: boolean;
};

export type ResultadoComprobante =
  | { freno: Freno409Comprobante }
  | { aceptado: { contra: ContraComprobante; nota: string } }
  | null;

async function buscarComprobante(orden: Orden, numeroFactura: string): Promise<ComprobanteCorreo | null> {
  if (!(await tablaCorreoExiste())) return null;
  const codigo = orden.proveedorNo || orden.proveedorId || "";
  const [filas, cedula] = await Promise.all([
    comprobantesPorCola(numeroFactura),
    cedulaDeProveedorBc(codigo).catch(() => null),
  ]);
  const c = comprobanteDeNumero(filas, numeroFactura, { nombre: orden.proveedorNombre ?? "", cedula });
  return c
    ? { consecutivo: c.consecutivo, fechaEmision: c.fechaEmision, total: c.total, moneda: c.moneda, nombreEmisor: c.nombreEmisor }
    : null;
}

/**
 * `null` = se sigue sin nada que anotar. `{ freno }` = 409. `{ aceptado }` = se sigue,
 * y después de registrar hay que dejar la nota en la bitácora (ver `anotarAceptado`).
 */
export async function frenarPorComprobante(opts: {
  orden: Orden | null | undefined;
  numeroFactura: unknown;
  totalConIva: unknown;
  aceptado: unknown;
  rol: Role | null | undefined;
  accion: "registrar" | "facturar";
}): Promise<ResultadoComprobante> {
  if (!frenoComprobanteActivo()) return null;
  const { orden, rol, accion } = opts;
  const numero = String(opts.numeroFactura ?? "").trim();
  const total = Number(opts.totalConIva);
  if (!orden || !numero || !Number.isFinite(total) || total <= 0) return null;

  const comprobante = await buscarComprobante(orden, numero).catch(() => null);
  const c = contraComprobante(comprobante, total, orden.currencyCode);
  if (!c || c.cuadra) return null;

  const v = aceptacionValida(c, opts.aceptado, rol);
  if (v.ok) return { aceptado: { contra: c, nota: textoBitacora(c, v.motivo, v.detalle, numero) } };

  // Sin aceptación no se dice la razón (la pantalla ya muestra cómo seguir); con una
  // aceptación que no alcanza, sí: es lo único que la persona no sabe.
  const razon = opts.aceptado ? v.razon : undefined;
  return {
    freno: {
      ok: false, error: errorDelFreno(c, accion, rol, razon), frenoComprobante: true,
      comprobante: c.comprobante, totalBc: c.totalBc, diferencia: c.diferencia,
      puedeAceptar: puedeAceptar(c.diferencia, rol),
    },
  };
}

/** Después de registrar: la diferencia aceptada queda escrita en la orden. Nunca falla. */
export async function anotarAceptado(
  r: ResultadoComprobante,
  ordenId: unknown,
  quien: { usuario: string; rol: Role },
): Promise<void> {
  if (!r || !("aceptado" in r)) return;
  const id = Number(ordenId);
  if (!Number.isFinite(id) || id <= 0) return;
  await anotarEnOrden(id, MOV_FACTURA_DIF_CORREO, r.aceptado.nota, quien.usuario, quien.rol).catch(() => {});
}
