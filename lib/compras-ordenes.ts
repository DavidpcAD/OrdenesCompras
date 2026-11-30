import { ordenCorregidaPorIngeniero, ordenEsperaCorreccion } from "./helpers.ts";
import { ordenEnviada } from "./envio-proveedor.ts";
import type { Orden } from "./types.ts";

// LOS FILTROS DE LA PESTAÑA "ÓRDENES" DE COMPRAS.
//
// Igual que en Solicitudes, las tarjetas de arriba y las pastillas de abajo son UN
// solo filtro. Las tarjetas son lo que le toca mover a Proveeduría; las pastillas,
// lo que se consulta o lo que espera a otra persona.
//
// "Por atender" suma las cuatro paradas de órdenes donde la próxima jugada es de
// Proveeduría (las mismas que "Lo que está en tu cancha" del Resumen):
//   · Abiertas ............. armadas acá, sin enviar a aprobación
//   · Rechazadas ........... Aprobación las devolvió: corregir y reenviar
//   · Corregidas ........... volvieron corregidas del ingeniero: lanzarlas
//   · Sin mandar ........... lanzadas en BC y el proveedor no tiene el PDF
//
// "espera" y "corregida" no son estados de la base: se derivan de las líneas y de la
// bitácora (ver `ordenEsperaCorreccion` y `ordenCorregidaPorIngeniero`). Por eso
// salen de "Abiertas", que son las que de verdad están en manos de Proveeduría.
//
// Los valores son los mismos que ya usaba la pestaña (los guarda la sesión y el
// Resumen aterriza en ellos): solo se agregan "atender" y "sin_enviar".

export type FiltroOrdenes =
  | "todas" | "atender" | "abierto" | "espera" | "corregida" | "sin_enviar"
  | "pendiente_aprobacion" | "rechazado" | "lanzado" | "completado";

export const FILTROS_ORDENES: FiltroOrdenes[] = [
  "todas", "atender", "abierto", "espera", "corregida", "sin_enviar",
  "pendiente_aprobacion", "rechazado", "lanzado", "completado",
];

const esAbierta = (o: Orden) => o.estado === "abierto" && !ordenEsperaCorreccion(o) && !ordenCorregidaPorIngeniero(o);
// Aprobada y el proveedor no se ha enterado. Las completadas no cuentan: si ya llegó
// todo el material, que el PDF nunca saliera dejó de ser un problema.
export const ordenSinMandar = (o: Orden) => o.estado === "lanzado" && !ordenEnviada(o);

export function cumpleFiltroOrden(o: Orden, f: FiltroOrdenes): boolean {
  switch (f) {
    case "todas": return true;
    case "abierto": return esAbierta(o);
    case "espera": return ordenEsperaCorreccion(o);
    case "corregida": return ordenCorregidaPorIngeniero(o);
    case "sin_enviar": return ordenSinMandar(o);
    case "atender": return esAbierta(o) || o.estado === "rechazado" || ordenCorregidaPorIngeniero(o) || ordenSinMandar(o);
    default: return o.estado === f;
  }
}

export function filtrarOrdenes(ordenes: Orden[], f: FiltroOrdenes): Orden[] {
  return f === "todas" ? ordenes : ordenes.filter((o) => cumpleFiltroOrden(o, f));
}

export function conteoOrdenes(ordenes: Orden[]): Record<FiltroOrdenes, number> {
  const n = Object.fromEntries(FILTROS_ORDENES.map((f) => [f, 0])) as Record<FiltroOrdenes, number>;
  for (const o of ordenes) for (const f of FILTROS_ORDENES) if (cumpleFiltroOrden(o, f)) n[f]++;
  return n;
}
