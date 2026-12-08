// ADJUNTOS DE LA SOLICITUD — dbo.PedidoCompraAdjunto (ver sql/pedido_adjunto.sql).
//
// Todo acá tolera que la tabla NO exista todavía: la app no se puede caer por una
// migración pendiente. Sin tabla, la lista viene vacía con `sinTabla: true` y la
// tarjeta dice que falta correr el script; el resto de la solicitud sigue igual.
//
// A diferencia de la foto de la factura, la existencia de la tabla NO se recuerda
// cuando falta: se vuelve a mirar a los 60 s. Así, cuando David corre el script, los
// adjuntos aparecen solos, sin reiniciar la app.

import { getPool, pedir, sql } from "./db.ts";
import { etiquetaTipoAdjunto, MAX_ADJUNTOS_POR_SOLICITUD, type Adjunto, type TipoAdjunto } from "./adjuntos.ts";
import type { Role } from "./types.ts";

let hayTabla = false;
let miradoEn = 0;
async function tablaExiste(): Promise<boolean> {
  if (hayTabla) return true;
  if (Date.now() - miradoEn < 60_000) return false;
  const pool = await getPool();
  const r = await pedir(pool).query("SELECT OBJECT_ID('dbo.PedidoCompraAdjunto') AS id");
  hayTabla = r.recordset[0]?.id != null;
  miradoEn = Date.now();
  return hayTabla;
}

const FALTA_TABLA = "Todavía no se pueden guardar adjuntos: falta correr sql/pedido_adjunto.sql en la base de la app.";

export async function listarAdjuntos(idPedido: number): Promise<{ adjuntos: Adjunto[]; sinTabla: boolean }> {
  if (!(await tablaExiste())) return { adjuntos: [], sinTabla: true };
  const pool = await getPool();
  const r = await pedir(pool).input("id", sql.Int, idPedido).query(`
    SELECT idPedidoCompraAdjunto, tipo, nombre, mime, tamano, nota, fechaCreacion, creadoPor
      FROM dbo.PedidoCompraAdjunto
     WHERE idPedidoCompra=@id AND esEliminado=0
     ORDER BY idPedidoCompraAdjunto DESC`);
  return {
    sinTabla: false,
    adjuntos: r.recordset.map((x: any) => ({
      id: String(x.idPedidoCompraAdjunto),
      tipo: (x.tipo ?? "otro") as TipoAdjunto,
      nombre: x.nombre ?? "archivo",
      mime: x.mime ?? "application/octet-stream",
      tamano: Number(x.tamano) || 0,
      nota: x.nota ?? "",
      fecha: x.fechaCreacion?.toISOString?.() ?? "",
      creadoPor: x.creadoPor ?? "",
    })),
  };
}

/** El archivo mismo. Se valida que sea de ESA solicitud: un id ajeno no devuelve nada. */
export async function leerAdjunto(idPedido: number, idAdjunto: number): Promise<{ nombre: string; contenido: Buffer } | null> {
  if (!(await tablaExiste())) return null;
  const pool = await getPool();
  const r = await pedir(pool).input("id", sql.Int, idAdjunto).input("ped", sql.Int, idPedido).query(`
    SELECT nombre, contenido FROM dbo.PedidoCompraAdjunto
     WHERE idPedidoCompraAdjunto=@id AND idPedidoCompra=@ped AND esEliminado=0`);
  const x = r.recordset[0];
  return x ? { nombre: x.nombre ?? "archivo", contenido: x.contenido as Buffer } : null;
}

async function numeroDeSolicitud(idPedido: number): Promise<string | null> {
  const pool = await getPool();
  const r = await pedir(pool).input("id", sql.Int, idPedido)
    .query("SELECT pedidoNo FROM dbo.PedidoCompra WHERE idPedidoCompra=@id AND esEliminada=0");
  return r.recordset.length ? String(r.recordset[0].pedidoNo ?? "") : null;
}

async function anotar(idPedido: number, numero: string, tipoMovimiento: string, detalle: string, usuario: string, rol: Role) {
  const pool = await getPool();
  await pedir(pool)
    .input("idEntidad", sql.Int, idPedido)
    .input("documentoNo", sql.NVarChar(50), numero)
    .input("tipoMovimiento", sql.NVarChar(50), tipoMovimiento)
    .input("detalle", sql.NVarChar(sql.MAX), detalle)
    .input("usuario", sql.NVarChar(100), usuario)
    .input("rol", sql.NVarChar(20), rol)
    .query(`INSERT dbo.Movimiento (entidad,idEntidad,documentoNo,tipoMovimiento,idEstadoAnterior,idEstadoNuevo,detalle,usuario,rol,fecha)
            VALUES ('pedido',@idEntidad,@documentoNo,@tipoMovimiento,NULL,NULL,@detalle,@usuario,@rol,getdate())`);
}

export const MOV_ADJUNTO = "adjunto_agregado";
export const MOV_ADJUNTO_QUITADO = "adjunto_quitado";

export async function guardarAdjunto(
  idPedido: number,
  a: { tipo: TipoAdjunto; nombre: string; mime: string; contenido: Buffer; nota?: string },
  usuario: string,
  rol: Role,
): Promise<string> {
  if (!(await tablaExiste())) throw new Error(FALTA_TABLA);
  const numero = await numeroDeSolicitud(idPedido);
  if (numero === null) throw new Error("La solicitud no existe o se eliminó.");
  const pool = await getPool();
  const n = await pedir(pool).input("id", sql.Int, idPedido)
    .query("SELECT COUNT(*) AS n FROM dbo.PedidoCompraAdjunto WHERE idPedidoCompra=@id AND esEliminado=0");
  if (Number(n.recordset[0]?.n ?? 0) >= MAX_ADJUNTOS_POR_SOLICITUD) {
    throw new Error(`La solicitud ya tiene ${MAX_ADJUNTOS_POR_SOLICITUD} adjuntos, que es el máximo. Quitá alguno que ya no sirva.`);
  }
  const r = await pedir(pool)
    .input("ped", sql.Int, idPedido)
    .input("tipo", sql.NVarChar(20), a.tipo)
    .input("nombre", sql.NVarChar(200), a.nombre)
    .input("mime", sql.NVarChar(100), a.mime)
    .input("contenido", sql.VarBinary(sql.MAX), a.contenido)
    .input("tamano", sql.Int, a.contenido.length)
    .input("nota", sql.NVarChar(300), a.nota?.trim() ? a.nota.trim().slice(0, 300) : null)
    .input("creadoPor", sql.NVarChar(100), usuario)
    .query(`INSERT dbo.PedidoCompraAdjunto (idPedidoCompra,tipo,nombre,mime,contenido,tamano,nota,esEliminado,fechaCreacion,creadoPor)
            OUTPUT INSERTED.idPedidoCompraAdjunto AS id
            VALUES (@ped,@tipo,@nombre,@mime,@contenido,@tamano,@nota,0,getdate(),@creadoPor)`);
  const id = String(r.recordset[0]?.id ?? "");
  // La bitácora no es crítica: si falla, el archivo ya quedó guardado.
  await anotar(idPedido, numero, MOV_ADJUNTO, `${etiquetaTipoAdjunto(a.tipo)}: ${a.nombre}`, usuario, rol).catch(() => {});
  return id;
}

/** Borrado lógico: queda quién y cuándo, y la bitácora de la solicitud lo cuenta. */
export async function quitarAdjunto(idPedido: number, idAdjunto: number, usuario: string, rol: Role): Promise<void> {
  if (!(await tablaExiste())) throw new Error(FALTA_TABLA);
  const pool = await getPool();
  const r = await pedir(pool)
    .input("id", sql.Int, idAdjunto).input("ped", sql.Int, idPedido).input("usuario", sql.NVarChar(100), usuario)
    .query(`UPDATE dbo.PedidoCompraAdjunto
               SET esEliminado=1, fechaEliminacion=getdate(), eliminadoPor=@usuario
            OUTPUT DELETED.tipo, DELETED.nombre
             WHERE idPedidoCompraAdjunto=@id AND idPedidoCompra=@ped AND esEliminado=0`);
  const x = r.recordset[0];
  if (!x) throw new Error("Ese adjunto ya no está en la solicitud.");
  const numero = (await numeroDeSolicitud(idPedido)) ?? "";
  await anotar(idPedido, numero, MOV_ADJUNTO_QUITADO, `${etiquetaTipoAdjunto(x.tipo)}: ${x.nombre}`, usuario, rol).catch(() => {});
}
