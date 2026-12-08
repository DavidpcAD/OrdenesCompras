import { NextResponse } from "next/server";
import { exigirSesion } from "@/lib/actor";
import { bcFichaProveedores } from "@/lib/bc";
import { cedulasDeFacturasPorProveedor } from "@/lib/repo-facturas-correo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET: la ficha de todos los proveedores tal como está en BC (pantalla Proveedores).
// Solo lectura. Si BC no contesta, la pantalla lo dice en vez de mostrar una lista vacía.
//
// `cedulasFacturas`: con qué cédula le llegan al buzón las facturas de cada proveedor,
// para señalar fichas sin cédula o con la cédula equivocada. Si la base no contesta,
// va vacío: la ficha se muestra igual, solo sin esas sugerencias.
export async function GET() {
  const sinSesion = await exigirSesion();
  if (sinSesion) return sinSesion;
  const cedulas = cedulasDeFacturasPorProveedor().catch(() => []);
  try {
    const [proveedores, cedulasFacturas] = await Promise.all([bcFichaProveedores(), cedulas]);
    return NextResponse.json({ proveedores, cedulasFacturas });
  } catch (e: any) {
    return NextResponse.json({ proveedores: [], cedulasFacturas: [], error: String(e?.message ?? e) }, { status: 200 });
  }
}
