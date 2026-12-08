import { NextResponse } from "next/server";
import { actor, exigirSesion } from "@/lib/actor";
import { mensajeSeguro } from "@/lib/error-sql";
import { contentDisposition, esTipoAdjunto, formatoDeAdjunto, MAX_ADJUNTO_BYTES, pesoLegible, validarAdjunto } from "@/lib/adjuntos";
import { guardarAdjunto, leerAdjunto, listarAdjuntos, quitarAdjunto } from "@/lib/repo-adjuntos";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Adjuntos de una solicitud (IT-8920): cotización, aprobación u otro documento.
// Verlos lo puede cualquiera con sesión; subir y quitar es de Proveeduría (la regla
// de /api/pedidos en lib/autorizacion.ts ya cubre POST y DELETE de esta ruta).
const idDe = (v: string | null | undefined) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : 0;
};

// GET /api/pedidos/{id}/adjuntos               → { adjuntos, sinTabla }
// GET /api/pedidos/{id}/adjuntos?adjunto={id}  → el archivo
export async function GET(req: Request, { params }: { params: { id: string } }) {
  const sinSesion = await exigirSesion();
  if (sinSesion) return sinSesion;
  const idPedido = idDe(params.id);
  if (!idPedido) return NextResponse.json({ error: "Solicitud inválida." }, { status: 400 });
  try {
    const idAdjunto = idDe(new URL(req.url).searchParams.get("adjunto"));
    if (!idAdjunto) return NextResponse.json(await listarAdjuntos(idPedido));
    const a = await leerAdjunto(idPedido, idAdjunto);
    if (!a) return NextResponse.json({ error: "Ese adjunto no está en la solicitud." }, { status: 404 });
    // El tipo con que se sirve sale del nombre guardado, contra la lista cerrada: lo
    // que no es PDF ni imagen se descarga, nunca se abre como página.
    const f = formatoDeAdjunto(a.nombre);
    return new NextResponse(new Uint8Array(a.contenido), {
      headers: {
        "Content-Type": f.mime,
        "Content-Length": String(a.contenido.length),
        "Content-Disposition": contentDisposition(a.nombre, f.inline),
        // Un adjunto no cambia (uno nuevo es otro id). `private`: es un documento de la empresa.
        "Cache-Control": "private, max-age=86400",
        // Aunque se abra en el navegador, que no pueda correr nada.
        "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
      },
    });
  } catch (e: any) {
    return NextResponse.json({ error: mensajeSeguro(e) }, { status: 500 });
  }
}

// POST /api/pedidos/{id}/adjuntos  (multipart: archivo, tipo, nota)
export async function POST(req: Request, { params }: { params: { id: string } }) {
  const sinSesion = await exigirSesion();
  if (sinSesion) return sinSesion;
  const idPedido = idDe(params.id);
  if (!idPedido) return NextResponse.json({ error: "Solicitud inválida." }, { status: 400 });
  // Antes de leer el cuerpo: un archivo enorme no tiene por qué llegar a memoria.
  const largo = Number(req.headers.get("content-length") ?? 0);
  if (largo > MAX_ADJUNTO_BYTES + 64 * 1024) {
    return NextResponse.json({ error: `El archivo pasa del máximo de ${pesoLegible(MAX_ADJUNTO_BYTES)}.` }, { status: 413 });
  }
  try {
    const form = await req.formData();
    const archivo = form.get("archivo");
    if (!archivo || typeof archivo === "string") return NextResponse.json({ error: "No vino ningún archivo." }, { status: 400 });
    const tipo = String(form.get("tipo") ?? "otro");
    if (!esTipoAdjunto(tipo)) return NextResponse.json({ error: "Tipo de adjunto inválido." }, { status: 400 });
    const contenido = Buffer.from(await archivo.arrayBuffer());
    const v = validarAdjunto(archivo.name, contenido);
    if (!v.ok) return NextResponse.json({ error: v.error }, { status: 400 });
    const a = await actor({ usuario: form.get("usuario") as string | null, rol: "proveeduria" });
    const id = await guardarAdjunto(idPedido, { tipo, nombre: v.nombre, mime: v.mime, contenido, nota: String(form.get("nota") ?? "") }, a.usuario, a.rol);
    return NextResponse.json({ id }, { status: 201 });
  } catch (e: any) {
    return NextResponse.json({ error: mensajeSeguro(e) }, { status: 500 });
  }
}

// DELETE /api/pedidos/{id}/adjuntos?adjunto={id}  → borrado lógico
export async function DELETE(req: Request, { params }: { params: { id: string } }) {
  const sinSesion = await exigirSesion();
  if (sinSesion) return sinSesion;
  const idPedido = idDe(params.id);
  const idAdjunto = idDe(new URL(req.url).searchParams.get("adjunto"));
  if (!idPedido || !idAdjunto) return NextResponse.json({ error: "Falta la solicitud o el adjunto." }, { status: 400 });
  try {
    const a = await actor({ rol: "proveeduria" });
    await quitarAdjunto(idPedido, idAdjunto, a.usuario, a.rol);
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ error: mensajeSeguro(e) }, { status: 500 });
  }
}
