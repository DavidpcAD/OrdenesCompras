// Corrige en BC el destino de las líneas de un pedido que YA tiene recepciones: el
// artículo de inventario de una obra sin Proyecto, el cargo con almacén (regla de
// Contabilidad del 9 dic 2026). El plan lo arma `planDestinoDeLineas` comparando lo que
// la app le mandaría a BC con lo que BC tiene; acá solo se lee y se escribe.
//
// `seco: true` no escribe nada: devuelve el plan, para mirarlo antes.
// Escribiendo, el pedido queda ABIERTO (como con UpdateLinePrices): relanzarlo, si estaba
// lanzado, lo hace quien llama con `bcReleasePedidoVerificado`.
import {
  bcLineasConProyecto, bcCorregirDestinoLineas, conTipoDeArticulo, payloadReplaceLines,
  estadoLanzamientoBc, type LineaReplaceBc, type EstadoBcPedido,
} from "./bc.ts";
import { planDestinoDeLineas, type PlanDestino } from "./destino-lineas.ts";

export type ResultadoDestino = {
  plan: PlanDestino;
  estadoAntes: EstadoBcPedido;
  resultado?: string;   // el texto de BC, línea por línea, cuando se escribió
};

export async function corregirDestinoDelPedido(
  orderNo: string,
  lineasOrden: LineaReplaceBc[],
  opts: { seco?: boolean } = {},
): Promise<ResultadoDestino> {
  // El tipo de cada artículo (inventario o servicio) lo dice BC: sin él no se sabe a
  // cuál se le quita el Proyecto. Si BC no contesta, conTipoDeArticulo frena.
  const lineas = await conTipoDeArticulo(lineasOrden);
  const { lines: payload } = payloadReplaceLines(lineas);
  const leido = await bcLineasConProyecto(orderNo);
  const plan = planDestinoDeLineas(leido.lineas, payload);
  const estadoAntes = estadoLanzamientoBc(leido.status);
  if (opts.seco || !plan.lineas.length) return { plan, estadoAntes };
  const resultado = await bcCorregirDestinoLineas(orderNo, plan.lineas);
  return { plan, estadoAntes, resultado };
}
