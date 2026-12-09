import { NextResponse } from "next/server";
import { actor, exigirSesion } from "@/lib/actor";
import { getOrden } from "@/lib/repo";
import { bcRecepcionesDelPedido } from "@/lib/bc";
import { liquidarTrasRecepcion } from "@/lib/liquidar-obra-tras-bc";
import { mensajeParaPantalla } from "@/lib/error-sql";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// REINTENTAR la liquidación a la obra de una recepción ya registrada en BC: lo que el
// registro no pudo consumir (BC no contestó, el proyecto bloqueado un rato…) y quedó
// en el almacén de la obra. Es el mismo paso que corre solo al registrar; pasar dos
// veces no consume doble, porque solo se toman movimientos de compra todavía abiertos.
// body: { ordenId, recepcionNo, postingDate? }
export async function POST(req: Request) {
  const sinSesion = await exigirSesion();
  if (sinSesion) return sinSesion;
  const cuerpo = await req.json().catch(() => ({} as any));
  const id = Number(cuerpo?.ordenId ?? 0);
  const recepcionNo = String(cuerpo?.recepcionNo ?? "").trim();
  const postingDate = String(cuerpo?.postingDate ?? "").trim();
  if (!(id > 0)) return NextResponse.json({ ok: false, error: "Falta la orden." }, { status: 400 });
  if (!/^[A-Za-z0-9-]{3,20}$/.test(recepcionNo)) return NextResponse.json({ ok: false, error: "Falta el N.º de la recepción registrada en BC." }, { status: 400 });
  try {
    const orden = await getOrden(id);
    if (!orden?.bcNumber) return NextResponse.json({ ok: false, error: "La orden no tiene pedido en Business Central." }, { status: 404 });
    // La recepción tiene que ser de ESTE pedido: sin esto, un cuerpo armado a mano
    // podría consumir en una obra material que entró con otra orden.
    const delPedido = await bcRecepcionesDelPedido(orden.bcNumber);
    if (!delPedido.some((r) => r.documentNo.toUpperCase() === recepcionNo.toUpperCase())) {
      return NextResponse.json({ ok: false, error: `La recepción ${recepcionNo} no es del pedido ${orden.bcNumber} en Business Central.` }, { status: 409 });
    }
    const quien = await actor(cuerpo);
    const r = await liquidarTrasRecepcion({ orden, orderNo: orden.bcNumber, recepcionNo, postingDate, quien });
    const liquidacion = r ?? { recepcion: recepcionNo, liquidadas: [], pendientes: [] };
    return NextResponse.json({ ok: !liquidacion.error && !liquidacion.pendientes.length, liquidacion });
  } catch (e: unknown) {
    return NextResponse.json({ ok: false, error: mensajeParaPantalla(e, "No se pudo liquidar") }, { status: 502 });
  }
}
