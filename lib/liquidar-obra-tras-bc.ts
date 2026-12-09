// El paso de LIQUIDAR A LA OBRA tal como lo llaman las rutas que registran en BC
// (/api/bc/registrar, /api/bc/recibir) y la de reintentar (/api/bc/liquidar-obra).
// Lo que decide está en lib/liquidar-obra.ts; acá solo se le da la orden y se deja
// escrito en su bitácora lo que pasó.
//
// NUNCA lanza: corre cuando BC ya registró, y nada de lo que pase acá puede hacer que
// la respuesta diga que la factura no entró. BC_LIQUIDAR_OBRA=0 lo apaga desde Azure
// (el material queda en el almacén de la obra, como si se liquidara con boleta).
import { lineasOrdenParaBc } from "./bc.ts";
import { liquidarEnObra, textoBitacoraLiquidacion, type ResultadoLiquidacion } from "./liquidar-obra.ts";
import { anotarEnOrden } from "./repo.ts";
import type { Orden, Role } from "./types.ts";

export function liquidarObraActivo(): boolean {
  return (process.env.BC_LIQUIDAR_OBRA ?? "1").trim() !== "0";
}

export async function liquidarTrasRecepcion(input: {
  orden: Orden | null | undefined;
  orderNo: string;
  recepcionNo?: string;       // si BC ya lo dijo (solo recepción); si no, se busca
  postingDate?: string;
  quien: { usuario: string; rol: Role };
}): Promise<ResultadoLiquidacion | null> {
  const { orden } = input;
  if (!orden || !liquidarObraActivo()) return null;
  try {
    const r = await liquidarEnObra({
      orderNo: input.orderNo, recepcionNo: input.recepcionNo,
      lineas: lineasOrdenParaBc(orden.lineas ?? []),
      postingDate: input.postingDate, realizadoPor: input.quien.usuario,
    });
    const nota = textoBitacoraLiquidacion(r);
    const id = Number(orden.id);
    if (nota && Number.isFinite(id) && id > 0) {
      await anotarEnOrden(id, nota.tipo, nota.detalle, input.quien.usuario, input.quien.rol).catch(() => { /* la bitácora no tapa el resultado */ });
    }
    return r;
  } catch (e: any) {
    return { recepcion: input.recepcionNo ?? "", liquidadas: [], pendientes: [], error: String(e?.message ?? e) };
  }
}
