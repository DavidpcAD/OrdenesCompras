import { NextRequest, NextResponse } from "next/server";
import { exigirSesion } from "@/lib/actor";
import { bcExistencias, bcTiposDeArticulo } from "@/lib/bc";
import { mensajeSeguro } from "@/lib/error-sql";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET /api/bc/existencias?itemNo=M01-0001  ó  ?locationCode=OR-4321  (al menos uno).
// Devuelve el stock neto físico por ubicación/variante desde BC (inventoryByLocation).
// Con `&conTipo=1` (y itemNo) devuelve además `tipo`, el Item.Type de BC ("Inventory",
// "Service"…): Bodega lo usa para saber si una línea de obra entró al almacén de la
// obra (artículo) o se cargó directo a la tarea (servicio). Es opcional porque es
// una consulta más a BC, y si falla sale null sin tumbar el stock.
export async function GET(req: NextRequest) {
  const sinSesion = await exigirSesion();
  if (sinSesion) return sinSesion;
  const { searchParams } = new URL(req.url);
  const itemNo = searchParams.get("itemNo") ?? undefined;
  const locationCode = searchParams.get("locationCode") ?? undefined;
  if (!itemNo?.trim() && !locationCode?.trim()) {
    return NextResponse.json({ error: "Se requiere itemNo o locationCode." }, { status: 400 });
  }
  try {
    const conTipo = searchParams.get("conTipo") === "1" && !!itemNo?.trim();
    const [existencias, tipo] = await Promise.all([
      bcExistencias({ itemNo, locationCode }),
      conTipo
        ? bcTiposDeArticulo([itemNo!]).then((m) => m.get(itemNo!.trim().toUpperCase()) ?? null).catch(() => null)
        : Promise.resolve(undefined),
    ]);
    return NextResponse.json(tipo === undefined ? { existencias } : { existencias, tipo });
  } catch (e: any) {
    return NextResponse.json({ error: mensajeSeguro(e) }, { status: 500 });
  }
}
