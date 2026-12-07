// LA MEMORIA DE LA VIGILANCIA — dbo.FacturaCorreo (ver sql/factura_correo.sql).
//
// Guarda cada comprobante que llegó al buzón de facturación y en qué quedó: si ya se
// registró en Business Central, con qué número y CUÁNDO se detectó registrado.
//
// Existe porque ni el correo ni BC saben la respuesta solos. El buzón no marca nada
// —8.741 correos sin leer de 31.932— y BC solo sabe lo que se digitó. Sin esta tabla
// no se puede decir "esta lleva nueve días sin registrarse".
//
// Todo acá tolera que la tabla NO exista todavía: la app no se puede caer por una
// migración pendiente. Sin tabla, la vigilancia por correo se apaga con un aviso y el
// resto de la pantalla —las señales que salen de BC solo— sigue funcionando.

import { getPool, sql } from "./db.ts";
import { bcDeepLinkFacturaPorNo } from "./bc.ts";
import type { Comprobante } from "./cruce-correo-bc.ts";
import { TIPOS_FACTURA } from "./enlace-factura.ts";

// "rechazada" = Hacienda (o nosotros como receptores) rechazó el comprobante. No es
// una factura atrasada: es una factura que NO EXISTE para efectos fiscales y que
// nadie va a registrar nunca. El proveedor tiene que corregirla y reemitirla con otra
// clave. Antes se quedaba en "pendiente" contando días de espera contra nadie.
export type EstadoFactura = "pendiente" | "registrada" | "descuadrada" | "no_aplica" | "otra_empresa" | "rechazada";

export type FacturaCorreo = {
  clave: string;
  consecutivo: string;
  tipoDoc: string;
  cedulaEmisor: string;
  nombreEmisor: string;
  cedulaReceptor: string;
  fechaEmision: string;
  moneda: string;
  total: number;
  fechaCorreo: string | null;
  webLink: string | null;
  remitente: string | null;
  estado: EstadoFactura;
  bcNumero: string | null;
  bcProveedor: string | null;
  bcTotal: number | null;
  bcCalzePor: string | null;
  /** Lo palomeó una persona. Es un eje APARTE del estado: una factura puede estar sin
   *  registrar y ya revisada (alguien la vio y sabe por qué falta). */
  revisada: boolean;
  /** Deep link a ESA factura en BC. Se arma en el servidor porque lleva tenant,
   *  entorno y empresa, que el navegador no conoce. Sin N.º de BC no hay link: un
   *  enlace que abre una lista vacía es peor que no ponerlo. */
  bcUrl: string | null;
  fechaRegistro: string | null;
  ultimoCotejo: string | null;
  revisadoPor: string | null;
  /** Cuándo la tocó una persona por última vez. Es lo que fecha un caso cerrado. */
  revisadoEn: string | null;
  nota: string | null;
};

let hayTabla: boolean | null = null;

export async function tablaCorreoExiste(): Promise<boolean> {
  if (hayTabla !== null) return hayTabla;
  try {
    const pool = await getPool();
    const r = await pool.request().query("SELECT OBJECT_ID('dbo.FacturaCorreo') AS id");
    hayTabla = r.recordset[0]?.id != null;
  } catch {
    hayTabla = false;
  }
  return hayTabla;
}

export const FALTA_TABLA =
  "Falta la tabla dbo.FacturaCorreo: hay que correr sql/factura_correo.sql en la base de la app (AdelantePRO).";

const iso = (v: any): string | null => (v instanceof Date ? v.toISOString() : v ?? null);
const fila = (r: any): FacturaCorreo => ({
  clave: (r.clave ?? "").trim(),
  consecutivo: (r.consecutivo ?? "").trim(),
  tipoDoc: (r.tipoDoc ?? "").trim(),
  cedulaEmisor: r.cedulaEmisor ?? "",
  nombreEmisor: r.nombreEmisor ?? "",
  cedulaReceptor: r.cedulaReceptor ?? "",
  fechaEmision: (iso(r.fechaEmision) ?? "").slice(0, 10),
  moneda: r.moneda ?? "CRC",
  total: Number(r.total ?? 0) || 0,
  fechaCorreo: iso(r.fechaCorreo),
  webLink: r.webLink ?? null,
  remitente: r.remitente ?? null,
  estado: (r.estado ?? "pendiente") as EstadoFactura,
  bcNumero: r.bcNumero ?? null,
  bcProveedor: r.bcProveedor ?? null,
  bcTotal: r.bcTotal == null ? null : Number(r.bcTotal),
  bcCalzePor: r.bcCalzePor ?? null,
  revisada: !!r.revisadoEn,
  bcUrl: r.bcNumero ? (bcDeepLinkFacturaPorNo(String(r.bcNumero)) || null) : null,
  fechaRegistro: iso(r.fechaRegistro),
  ultimoCotejo: iso(r.ultimoCotejo),
  revisadoPor: r.revisadoPor ?? null,
  revisadoEn: iso(r.revisadoEn),
  nota: r.nota ?? null,
});

// Cuántas filas viajan por sentencia. SQL Server aguanta 2.100 parámetros; el INSERT
// usa 12 por fila y el UPDATE 6, así que 100 y 200 caben con aire.
const POR_TANDA = 100;
const POR_TANDA_UPD = 200;

/**
 * Deja una sola entrada por clave de Hacienda.
 *
 * El mismo comprobante llega DOS VECES en una corrida más seguido de lo que parece:
 * el proveedor reenvía el correo, o lo manda él y además la plataforma que le
 * factura. Las dos copias caían en el mismo INSERT —el `WHERE NOT EXISTS` mira lo que
 * YA está en la tabla, no lo que viene en la tanda— y SQL Server tumbaba la sentencia
 * entera: "Violation of PRIMARY KEY constraint". Con ella se caían las otras 99 filas
 * de la tanda y la lectura del buzón completa, así que el marcador no avanzaba y cada
 * sincronización volvía a estrellarse contra ese mismo correo. Pasó el 23 sep 2026 con
 * la clave 50623092600310167373600100001010000049792102201501 y dejó el buzón sin
 * entrar nada: los recuadros se quedaron clavados en 584 de 977.
 *
 * Gana la copia que llegó PRIMERO: la pantalla cuenta los días de espera desde que el
 * correo entró, y quedarse con el reenvío borraría justo la demora que hay que ver.
 * Las fechas son las de Graph (ISO en UTC, todas del mismo formato), por eso se
 * comparan como texto. Sin fecha pierde contra cualquiera que sí la tenga.
 */
export function sinClavesRepetidas<T extends { comprobante: Comprobante; fechaCorreo?: string }>(
  entradas: T[],
): T[] {
  const cuando = (x?: string) => x || "9999";  // sin fecha = lo más tarde posible
  const porClave = new Map<string, T>();
  for (const e of entradas) {
    const previa = porClave.get(e.comprobante.clave);
    if (!previa || cuando(e.fechaCorreo) < cuando(previa.fechaCorreo)) porClave.set(e.comprobante.clave, e);
  }
  return [...porClave.values()];
}

/**
 * Mete los comprobantes que trajo el buzón. Devuelve cuántos eran nuevos.
 *
 * VA POR TANDAS, no de a uno. Era un INSERT por comprobante y una corrida de 455
 * eran 455 idas y vueltas a Azure SQL: la pantalla se quedaba minutos en "Guardando
 * lo que llegó… 0 de 455". Ahora son cinco sentencias.
 *
 * El `WHERE NOT EXISTS` hace el trabajo que hacía el `IF NOT EXISTS`: la clave de
 * Hacienda es la llave primaria, así que un proveedor que reenvía el mismo correo
 * tres veces —que pasa seguido— no duplica nada, y una sincronización que relee con
 * traslape tampoco. Lo ya guardado NO se pisa: si alguien lo marcó "no aplica" o lo
 * palomeó como revisado, el reenvío no lo revive.
 *
 * Pero ese NOT EXISTS mira la TABLA, no la tanda: las repetidas de la MISMA corrida
 * las quita `sinClavesRepetidas` antes de armar el INSERT (ver ahí por qué).
 */
export async function guardarComprobantes(
  entradas: { comprobante: Comprobante; fechaCorreo?: string; webLink?: string; remitente?: string }[],
  onProgreso?: (hechos: number, total: number) => void,
): Promise<number> {
  if (!entradas.length) return 0;
  if (!(await tablaCorreoExiste())) throw new Error(FALTA_TABLA);
  const pool = await getPool();

  const buenas = sinClavesRepetidas(entradas.filter((e) => e.comprobante.clave?.length === 50));
  let nuevos = 0, hechos = 0;

  for (let i = 0; i < buenas.length; i += POR_TANDA) {
    const tanda = buenas.slice(i, i + POR_TANDA);
    const req = pool.request();
    const filas = tanda.map((e, j) => {
      const c = e.comprobante;
      req.input(`c${j}`, sql.Char(50), c.clave)
         .input(`n${j}`, sql.Char(20), c.consecutivo.padStart(20, "0").slice(0, 20))
         .input(`t${j}`, sql.Char(2), c.tipo || "01")
         .input(`e${j}`, sql.VarChar(12), c.cedulaEmisor || "")
         .input(`m${j}`, sql.NVarChar(200), (c.nombreEmisor || "").slice(0, 200))
         .input(`r${j}`, sql.VarChar(12), c.cedulaReceptor || null)
         .input(`f${j}`, sql.Date, c.fecha || null)
         .input(`d${j}`, sql.VarChar(10), c.moneda || "CRC")
         .input(`o${j}`, sql.Decimal(19, 4), c.total || 0)
         .input(`k${j}`, sql.DateTime, e.fechaCorreo ? new Date(e.fechaCorreo) : null)
         .input(`w${j}`, sql.NVarChar(1000), (e.webLink || "").slice(0, 1000) || null)
         .input(`s${j}`, sql.NVarChar(200), (e.remitente || "").slice(0, 200) || null);
      return `(@c${j},@n${j},@t${j},@e${j},@m${j},@r${j},@f${j},@d${j},@o${j},@k${j},@w${j},@s${j})`;
    }).join(",");

    const res = await req.query(`
      INSERT dbo.FacturaCorreo
        (clave, consecutivo, tipoDoc, cedulaEmisor, nombreEmisor, cedulaReceptor,
         fechaEmision, moneda, total, fechaCorreo, webLink, remitente)
      SELECT v.clave, v.consecutivo, v.tipoDoc, v.cedulaEmisor, v.nombreEmisor, v.cedulaReceptor,
             v.fechaEmision, v.moneda, v.total, v.fechaCorreo, v.webLink, v.remitente
      FROM (VALUES ${filas}) AS v(clave, consecutivo, tipoDoc, cedulaEmisor, nombreEmisor, cedulaReceptor,
                                  fechaEmision, moneda, total, fechaCorreo, webLink, remitente)
      WHERE NOT EXISTS (SELECT 1 FROM dbo.FacturaCorreo f WHERE f.clave = v.clave);
      SELECT @@ROWCOUNT AS nuevos;`);
    nuevos += Number(res.recordset?.[0]?.nuevos ?? 0) || 0;
    hechos += tanda.length;
    onProgreso?.(hechos, buenas.length);
  }
  return nuevos;
}

/**
 * Los comprobantes que todavía no se han encontrado en BC.
 *
 * Los ENLAZADOS A MANO quedan fuera aunque estén "descuadrada". Cuando una persona
 * dice "esta del correo es esta de BC" está resolviendo justo lo que el cotejo
 * automático no pudo —el número quedó mal tecleado—, así que volver a cotejarlos
 * borraría ese trabajo cada tres minutos. Un enlace a mano solo lo deshace otra
 * persona, desde la pantalla.
 *
 * TAMBIÉN las "registradas" contra un BORRADOR de BC (CF-…, no CFR-…). Hasta nov 2026
 * el cotejo tomaba los borradores como si fueran el registro: el comprobante salía
 * "Registrada" el día que alguien empezaba a digitarlo, y cuando por fin se registraba
 * BC borraba el borrador y la fila quedaba amarrada a un documento que ya no existe,
 * sin que nadie la volviera a mirar. El cotejo ya no toma borradores, y estas vuelven
 * a la cola para encontrar su CFR- o quedar pendientes.
 */
export async function pendientesDeCotejo(): Promise<FacturaCorreo[]> {
  if (!(await tablaCorreoExiste())) return [];
  const pool = await getPool();
  const r = await pool.request().query(`
    SELECT * FROM dbo.FacturaCorreo
    WHERE ${EN_COLA_DEL_COTEJO}
    ORDER BY fechaEmision ASC`);
  return r.recordset.map(fila);
}

// Lo que el cotejo automático vuelve a mirar en cada corrida. Vive en un solo lugar
// porque `bcNumerosRetenidos` es exactamente lo contrario, y si las dos se desalinean
// una factura de BC puede quedar con dos dueños o con ninguno.
// `NOT LIKE 'CFR%'` es la misma regla que `estaRegistrada` (lib/vigilancia-facturas.ts):
// la serie de las registradas es CFR-, cualquier otra cosa es un borrador.
const EN_COLA_DEL_COTEJO = `
      (estado IN ('pendiente','descuadrada')
        OR (estado = 'registrada' AND bcNumero NOT LIKE 'CFR%'))
      AND (bcCalzePor IS NULL OR bcCalzePor <> 'manual')`;

/**
 * Marca como RECHAZADAS las claves que vinieron en un acuse de Hacienda con mensaje 3.
 *
 * Solo toca las que están en "pendiente", y eso es a propósito:
 *
 *  · Si ya aparece REGISTRADA en BC, el rechazo no la borra — al contrario, es un
 *    hallazgo (se digitó una factura que Hacienda no aceptó) y taparlo con otro
 *    estado haría perder el enlace a BC, que es justo lo que hay que ir a ver.
 *  · Si una persona ya la cerró a mano ("no aplica", "es de otra empresa"), su
 *    decisión manda sobre un XML.
 *
 * El motivo se guarda en el comentario solo si está vacío: lo que escribió una
 * persona no se pisa nunca.
 *
 * Devuelve cuántas filas cambiaron de verdad, que es lo que se le reporta a la
 * pantalla ("3 rechazadas en Hacienda"), no cuántos acuses se leyeron.
 */
export async function marcarRechazadas(
  acuses: Array<{ clave: string; detalle: string }>,
): Promise<number> {
  if (!acuses.length) return 0;
  if (!(await tablaCorreoExiste())) return 0;
  const pool = await getPool();
  // Una sola entrada por clave: el mismo rechazo llega reenviado más de una vez y dos
  // filas con la misma clave en el JOIN de VALUES no aportan nada.
  const unicos = new Map<string, string>();
  for (const a of acuses) if (a.clave && !unicos.has(a.clave)) unicos.set(a.clave, a.detalle ?? "");
  const lista = [...unicos.entries()];
  let cambiadas = 0;

  for (let i = 0; i < lista.length; i += POR_TANDA_UPD) {
    const tanda = lista.slice(i, i + POR_TANDA_UPD);
    const req = pool.request();
    const filas = tanda.map(([clave, detalle], j) => {
      req.input(`c${j}`, sql.Char(50), clave)
         .input(`d${j}`, sql.NVarChar(500), (detalle || "").slice(0, 440) || null);
      return `(@c${j},@d${j})`;
    }).join(",");
    const r = await req.query(`
      UPDATE f SET
        estado       = 'rechazada',
        ultimoCotejo = getdate(),
        nota         = CASE
                         WHEN f.nota IS NULL OR LTRIM(RTRIM(f.nota)) = ''
                           THEN LEFT(CONCAT('Hacienda la rechazó. ', v.detalle), 500)
                         ELSE f.nota
                       END
      FROM dbo.FacturaCorreo f
      JOIN (VALUES ${filas}) AS v(clave, detalle) ON f.clave = v.clave
      WHERE f.estado = 'pendiente';`);
    cambiadas += r.rowsAffected?.[0] ?? 0;
  }
  return cambiadas;
}

/** El comprobante que ya tiene amarrado ese N.º de BC, si hay alguno. */
export async function facturaCorreoPorBcNumero(bcNumero: string): Promise<FacturaCorreo | null> {
  if (!(await tablaCorreoExiste())) return null;
  const pool = await getPool();
  const r = await pool.request()
    .input("bc", sql.VarChar(40), bcNumero)
    .query("SELECT TOP 1 * FROM dbo.FacturaCorreo WHERE bcNumero = @bc");
  const x = r.recordset[0];
  return x ? fila(x) : null;
}

/**
 * Los N.º de BC que ya están amarrados a algún comprobante.
 *
 * Sirve para no ofrecer como candidata una factura que ya tiene dueño: mandar a
 * alguien a enlazar dos veces la misma factura de BC es peor que no sugerir nada.
 */
export async function bcNumerosEnlazados(): Promise<Set<string>> {
  if (!(await tablaCorreoExiste())) return new Set();
  const pool = await getPool();
  const r = await pool.request().query(
    "SELECT DISTINCT bcNumero FROM dbo.FacturaCorreo WHERE bcNumero IS NOT NULL");
  return new Set(r.recordset.map((x: any) => String(x.bcNumero).trim()).filter(Boolean));
}

/**
 * Los N.º de BC que tiene amarrados un comprobante que el cotejo automático YA NO
 * revisa: los enlazados a mano y los que ya quedaron "registrada" contra un CFR-. Es
 * lo contrario de `EN_COLA_DEL_COTEJO`.
 *
 * El cotejo solo vuelve a mirar las pendientes y las descuadradas, y a cada una le
 * ofrece todas las facturas de BC. Sin este filtro, al pasar a mano una factura de BC
 * de un comprobante a otro, el primero volvía a pendientes, el cotejo veía otra vez su
 * N.º digitado en BC y se la devolvía a los tres minutos: dos comprobantes con la
 * misma factura. Las descuadradas automáticas NO entran: esas se recotejan con su propia
 * factura en cada corrida y quitársela las dejaría huérfanas.
 */
export async function bcNumerosRetenidos(): Promise<Set<string>> {
  if (!(await tablaCorreoExiste())) return new Set();
  const pool = await getPool();
  const r = await pool.request().query(`
    SELECT DISTINCT bcNumero FROM dbo.FacturaCorreo
    WHERE bcNumero IS NOT NULL
      AND NOT (${EN_COLA_DEL_COTEJO})`);
  return new Set(r.recordset.map((x: any) => String(x.bcNumero).trim()).filter(Boolean));
}

/**
 * Los comprobantes del mismo emisor, sin enlazar, a los que se les podría pasar la
 * factura de BC que hoy tiene `f`. El más parecido en monto primero.
 *
 * Es la otra puerta del mismo arreglo: cuando se abre el comprobante que se quedó una
 * factura de BC que no es suya (un comprobante chiquito contra una factura grande,
 * porque en BC se digitó su N.º), el que la debería tener suele estar en esta lista. Se mira un mes para cada
 * lado de la fecha del comprobante, que es mucho más que lo que tarda una digitación.
 */
export async function otrosDelEmisor(f: FacturaCorreo, totalBc: number, max = 6): Promise<FacturaCorreo[]> {
  if (!(await tablaCorreoExiste())) return [];
  if (!f.cedulaEmisor || !f.fechaEmision) return [];
  const pool = await getPool();
  const r = await pool.request()
    .input("ced", sql.VarChar(12), f.cedulaEmisor)
    .input("clave", sql.Char(50), f.clave)
    .input("fecha", sql.Date, f.fechaEmision)
    .input("total", sql.Decimal(19, 4), totalBc)
    .input("max", sql.Int, max)
    .query(`
      SELECT TOP (@max) * FROM dbo.FacturaCorreo
      WHERE cedulaEmisor = @ced AND clave <> @clave
        AND bcNumero IS NULL AND estado = 'pendiente'
        AND tipoDoc IN (${TIPOS_FACTURA.map((t) => `'${t}'`).join(",")})
        AND fechaEmision BETWEEN DATEADD(day, -31, @fecha) AND DATEADD(day, 31, @fecha)
      ORDER BY ABS(total - @total), ABS(DATEDIFF(day, fechaEmision, @fecha))`);
  return r.recordset.map(fila);
}

/**
 * Los comprobantes cuyo consecutivo termina con lo que se tecleó, para Registrar
 * factura. Es un prefiltro grueso; `comprobanteDeNumero` (lib/enlace-factura.ts) es el
 * que amarra al proveedor y decide.
 */
export async function comprobantesPorCola(numero: string): Promise<FacturaCorreo[]> {
  if (!(await tablaCorreoExiste())) return [];
  const digitos = String(numero ?? "").replace(/\D/g, "");
  const cola = digitos.replace(/^0+/, "");
  if (cola.length < 4) return [];
  const pool = await getPool();
  const r = await pool.request()
    .input("cola", sql.VarChar(60), `%${cola}`)
    .input("clave", sql.VarChar(60), digitos)
    .query(`
      SELECT TOP 20 * FROM dbo.FacturaCorreo
      WHERE (consecutivo LIKE @cola OR clave = @clave)
        AND tipoDoc IN (${TIPOS_FACTURA.map((t) => `'${t}'`).join(",")})
      ORDER BY fechaEmision DESC`);
  return r.recordset.map(fila);
}

/**
 * La cédula con la que llegan al correo los comprobantes de ese proveedor de BC,
 * aprendida de los que ya se cotejaron. Así Registrar factura amarra el N.º al
 * proveedor aunque la ficha de BC no tenga cédula (el 70% no la tiene) y sin
 * preguntarle nada a BC.
 */
export async function cedulaDeProveedorBc(codigo: string): Promise<string | null> {
  if (!codigo || !(await tablaCorreoExiste())) return null;
  const pool = await getPool();
  const r = await pool.request()
    .input("prov", sql.VarChar(40), codigo)
    .query(`
      SELECT TOP 1 cedulaEmisor FROM dbo.FacturaCorreo
      WHERE bcProveedor = @prov
      GROUP BY cedulaEmisor ORDER BY COUNT(*) DESC`);
  return r.recordset[0]?.cedulaEmisor ?? null;
}

export async function listarFacturasCorreo(opts: { desde?: string; hasta?: string; estado?: string } = {}): Promise<FacturaCorreo[]> {
  if (!(await tablaCorreoExiste())) return [];
  const pool = await getPool();
  const req = pool.request();
  const donde: string[] = [];
  if (opts.desde) { req.input("desde", sql.Date, opts.desde); donde.push("fechaEmision >= @desde"); }
  if (opts.hasta) { req.input("hasta", sql.Date, opts.hasta); donde.push("fechaEmision <= @hasta"); }
  if (opts.estado) { req.input("estado", sql.VarChar(20), opts.estado); donde.push("estado = @estado"); }
  const r = await req.query(`
    SELECT * FROM dbo.FacturaCorreo
    ${donde.length ? "WHERE " + donde.join(" AND ") : ""}
    ORDER BY fechaEmision DESC, fechaCorreo DESC`);
  return r.recordset.map(fila);
}

/** UN comprobante, el que se abrió para ver sus líneas. */
export async function leerFacturaCorreo(clave: string): Promise<FacturaCorreo | null> {
  if (!(await tablaCorreoExiste())) return null;
  const pool = await getPool();
  const r = await pool.request()
    .input("clave", sql.Char(50), clave)
    .query("SELECT TOP 1 * FROM dbo.FacturaCorreo WHERE clave = @clave");
  const x = r.recordset[0];
  return x ? fila(x) : null;
}

export type ResultadoCotejo = {
  clave: string;
  estado: EstadoFactura;
  bcNumero?: string | null;
  bcProveedor?: string | null;
  bcTotal?: number | null;
  bcCalzePor?: string | null;
};

/**
 * Escribe lo que encontró el cotejo contra BC.
 *
 * TAMBIÉN POR TANDAS: era un UPDATE por comprobante, y con 395 pendientes eso son 395
 * idas y vueltas a Azure SQL en cada corrida — el otro motivo de que la
 * sincronización se sintiera eterna.
 *
 * `fechaRegistro` se pone UNA sola vez, la primera vez que se ve registrada, y no se
 * vuelve a tocar: es el momento en que la factura apareció en BC, y de ahí sale
 * "cuánto tardó en digitarse". Si se reescribiera en cada corrida diría siempre "hoy".
 * La excepción es la que estaba amarrada a un BORRADOR (ver `pendientesDeCotejo`): esa
 * fecha es la del borrador, no la del registro, así que se toma la de ahora.
 */
export async function guardarCotejo(
  resultados: ResultadoCotejo[],
  onProgreso?: (hechos: number, total: number) => void,
): Promise<void> {
  if (!resultados.length) return;
  if (!(await tablaCorreoExiste())) throw new Error(FALTA_TABLA);
  const pool = await getPool();
  let hechos = 0;

  for (let i = 0; i < resultados.length; i += POR_TANDA_UPD) {
    const tanda = resultados.slice(i, i + POR_TANDA_UPD);
    const req = pool.request();
    const filas = tanda.map((x, j) => {
      req.input(`c${j}`, sql.Char(50), x.clave)
         .input(`e${j}`, sql.VarChar(20), x.estado)
         .input(`n${j}`, sql.VarChar(40), x.bcNumero ?? null)
         .input(`p${j}`, sql.VarChar(40), x.bcProveedor ?? null)
         .input(`t${j}`, sql.Decimal(19, 4), x.bcTotal ?? null)
         .input(`z${j}`, sql.VarChar(10), x.bcCalzePor ?? null);
      return `(@c${j},@e${j},@n${j},@p${j},@t${j},@z${j})`;
    }).join(",");

    await req.query(`
      UPDATE f SET
        estado        = v.estado,
        bcNumero      = v.bcNumero,
        bcProveedor   = v.bcProveedor,
        bcTotal       = v.bcTotal,
        bcCalzePor    = v.bcCalzePor,
        ultimoCotejo  = getdate(),
        fechaRegistro = CASE
                          WHEN v.estado IN ('registrada','descuadrada')
                               AND (f.fechaRegistro IS NULL OR f.bcNumero NOT LIKE 'CFR%')
                            THEN getdate()
                          WHEN v.estado NOT IN ('registrada','descuadrada')
                            THEN NULL
                          ELSE f.fechaRegistro
                        END
      FROM dbo.FacturaCorreo f
      JOIN (VALUES ${filas}) AS v(clave, estado, bcNumero, bcProveedor, bcTotal, bcCalzePor)
        ON f.clave = v.clave
      -- Cinturón además de tirantes: pendientesDeCotejo ya no los trae, pero si
      -- alguna vez se llama esto con otra lista, un enlace hecho a mano no se pisa.
      WHERE f.bcCalzePor IS NULL OR f.bcCalzePor <> 'manual';`);
    hechos += tanda.length;
    onProgreso?.(hechos, resultados.length);
  }
}

/**
 * La palomita de "ya la revisé", que es lo que permite ir bajando la lista una por una.
 *
 * Se guarda en `revisadoPor` / `revisadoEn`, que ya existían en la tabla, así que no
 * hace falta otra migración. Y NO toca el estado: revisar no es resolver. Una factura
 * puede quedar "sin registrar" y revisada a la vez —alguien la miró y ya sabe por qué
 * falta— y el cotejo automático la puede seguir moviendo sin borrar esa marca.
 */
export async function marcarRevisada(clave: string, revisada: boolean, usuario: string): Promise<void> {
  if (!(await tablaCorreoExiste())) throw new Error(FALTA_TABLA);
  const pool = await getPool();
  await pool.request()
    .input("clave", sql.Char(50), clave)
    .input("usuario", sql.NVarChar(100), revisada ? usuario : null)
    .query(`
      UPDATE dbo.FacturaCorreo
      SET revisadoPor = @usuario,
          revisadoEn  = CASE WHEN @usuario IS NULL THEN NULL ELSE getdate() END
      WHERE clave = @clave`);
}

/**
 * Las descuadradas ENLAZADAS A MANO contra una factura registrada. El cotejo
 * automático no las vuelve a mirar (el enlace a mano manda), así que cuando
 * Contabilidad corrige la factura en BC con un ajuste aparte —nota de crédito o
 * factura de cargo, ver lib/ajustes-factura.ts— nadie se enteraba. Las más nuevas
 * primero; son pocas.
 */
export async function descuadradasAMano(max = 40): Promise<FacturaCorreo[]> {
  if (!(await tablaCorreoExiste())) return [];
  const pool = await getPool();
  const r = await pool.request().input("max", sql.Int, max).query(`
    SELECT TOP (@max) * FROM dbo.FacturaCorreo
    WHERE estado = 'descuadrada' AND bcCalzePor = 'manual' AND bcNumero LIKE 'CFR%'
    ORDER BY fechaEmision DESC`);
  return r.recordset.map(fila);
}

/**
 * Cuadra con los ajustes que se le registraron en BC: pasa a "registrada" con el
 * total que de verdad quedó allá. El enlace sigue siendo a mano y la marca de
 * revisada no se toca.
 */
export async function marcarCuadraConAjustes(clave: string, total: number): Promise<void> {
  if (!(await tablaCorreoExiste())) return;
  const pool = await getPool();
  await pool.request()
    .input("clave", sql.Char(50), clave)
    .input("total", sql.Decimal(19, 4), total)
    .query(`
      UPDATE dbo.FacturaCorreo
      SET estado = 'registrada', bcTotal = @total, ultimoCotejo = getdate()
      WHERE clave = @clave AND estado = 'descuadrada'`);
}

/**
 * "Esta del correo es esta de BC" — el enlace a mano.
 *
 * Es la salida para el caso que el cotejo automático no puede resolver: la factura SÍ
 * se registró, pero con el número del proveedor mal tecleado, así que no hay forma de
 * amarrarlas sin que alguien lo diga. Queda marcado `bcCalzePor = 'manual'` con el
 * nombre de quien lo hizo, y desde ahí la sincronización lo deja en paz.
 *
 * El estado lo decide el MONTO, igual que en el cotejo automático: si cuadra queda
 * "registrada" y si no "descuadrada". Enlazar no es declarar que está bien — es decir
 * cuál es, que es otra cosa.
 */
export async function enlazarFacturaBc(
  clave: string,
  bc: DatosEnlace,
  usuario: string,
  nota?: string,
): Promise<void> {
  if (!(await tablaCorreoExiste())) throw new Error(FALTA_TABLA);
  const pool = await getPool();
  await entradasEnlace(pool.request(), clave, bc, usuario, nota).query(SQL_ENLAZAR);
}

type DatosEnlace = { numero: string; proveedor?: string | null; total?: number | null; cuadra: boolean };

const entradasEnlace = (req: sql.Request, clave: string, bc: DatosEnlace, usuario: string, nota?: string) =>
  req
    .input("clave", sql.Char(50), clave)
    .input("numero", sql.VarChar(40), bc.numero)
    .input("proveedor", sql.VarChar(40), bc.proveedor ?? null)
    .input("total", sql.Decimal(19, 4), bc.total ?? null)
    .input("estado", sql.VarChar(20), bc.cuadra ? "registrada" : "descuadrada")
    .input("usuario", sql.NVarChar(100), usuario)
    .input("nota", sql.NVarChar(500), (nota ?? "").slice(0, 500) || null);

const SQL_ENLAZAR = `
  UPDATE dbo.FacturaCorreo SET
    bcNumero      = @numero,
    bcProveedor   = @proveedor,
    bcTotal       = @total,
    bcCalzePor    = 'manual',
    estado        = @estado,
    -- Igual que en el cotejo: es CUÁNDO se supo que estaba en BC, y no se
    -- reescribe si ya se sabía.
    fechaRegistro = ISNULL(fechaRegistro, getdate()),
    ultimoCotejo  = getdate(),
    revisadoPor   = @usuario,
    revisadoEn    = getdate(),
    -- Un comentario en blanco no borra el que ya estaba escrito.
    nota          = ISNULL(@nota, nota)
  WHERE clave = @clave`;

/**
 * Pasar una factura de BC de un comprobante a otro, en un solo paso.
 *
 * Es lo que faltaba (nov 2026): Contabilidad veía "ya está enlazada al comprobante X,
 * soltala de ahí primero" y no había cómo — si el amarre lo había hecho el cotejo
 * automático, ni siquiera existía el botón de soltar. Pasa cuando en BC se digita el
 * N.º de otro comprobante del mismo proveedor: el cotejo, con razón, le cree al número.
 *
 * Va en una transacción y se suelta SOLO si el otro todavía la tiene: si alguien la
 * movió mientras tanto, no se pisa nada y se devuelve false.
 *
 * El que pierde la factura vuelve a "pendiente", y no la recupera en la próxima
 * sincronización: el enlace nuevo es a mano, y el cotejo automático no le ofrece a
 * nadie una factura de BC que ya tiene dueño fuera de su alcance (`bcNumerosRetenidos`).
 * Si no tenía comentario, se le deja dicho a dónde se fue su factura, para que el
 * próximo que lo abra no se pregunte por qué volvió a pendientes.
 */
export async function moverEnlaceBc(
  deClave: string,
  aClave: string,
  bc: DatosEnlace,
  usuario: string,
  notas: { destino?: string; origen: string },
): Promise<boolean> {
  if (!(await tablaCorreoExiste())) throw new Error(FALTA_TABLA);
  const pool = await getPool();
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const suelta = await new sql.Request(tx)
      .input("de", sql.Char(50), deClave)
      .input("numero", sql.VarChar(40), bc.numero)
      .input("usuario", sql.NVarChar(100), usuario)
      .input("notaDe", sql.NVarChar(500), notas.origen.slice(0, 500))
      .query(`
        UPDATE dbo.FacturaCorreo SET
          bcNumero = NULL, bcProveedor = NULL, bcTotal = NULL, bcCalzePor = NULL,
          estado = 'pendiente', fechaRegistro = NULL, ultimoCotejo = getdate(),
          revisadoPor = @usuario, revisadoEn = getdate(),
          nota = ISNULL(nota, @notaDe)
        WHERE clave = @de AND bcNumero = @numero`);
    if (!(suelta.rowsAffected?.[0] ?? 0)) {
      await tx.rollback();
      return false;
    }
    await entradasEnlace(new sql.Request(tx), aClave, bc, usuario, notas.destino).query(SQL_ENLAZAR);
    await tx.commit();
    return true;
  } catch (e) {
    await tx.rollback().catch(() => {});
    throw e;
  }
}

/**
 * Deshacer el enlace: vuelve a la cola de pendientes y el cotejo la retoma.
 *
 * Normalmente solo el enlace a mano. `tambienAutomatico` es para cuando la factura de
 * BC quedó anulada con nota de crédito: el cotejo ya no la toma, así que soltarla no
 * se deshace sola en la próxima corrida (la ruta lo comprueba antes de pedirlo).
 */
export async function desenlazarFacturaBc(
  clave: string,
  usuario: string,
  opts: { tambienAutomatico?: boolean } = {},
): Promise<void> {
  if (!(await tablaCorreoExiste())) throw new Error(FALTA_TABLA);
  const pool = await getPool();
  await pool.request()
    .input("clave", sql.Char(50), clave)
    .input("usuario", sql.NVarChar(100), usuario)
    .query(`
      UPDATE dbo.FacturaCorreo SET
        bcNumero = NULL, bcProveedor = NULL, bcTotal = NULL, bcCalzePor = NULL,
        estado = 'pendiente', fechaRegistro = NULL, ultimoCotejo = getdate(),
        revisadoPor = @usuario, revisadoEn = getdate()
      WHERE clave = @clave AND ${opts.tambienAutomatico ? "bcNumero IS NOT NULL" : "bcCalzePor = 'manual'"}`);
}

/**
 * El comentario de revisión, sin tocar nada más.
 *
 * Reemplaza la columna "Comentarios" del Excel que Contabilidad venía llevando
 * aparte: lo que se anota acá viaja con la factura, lo ve el que la abra después y
 * sale en la exportación.
 */
export async function guardarNota(clave: string, nota: string, usuario: string): Promise<void> {
  if (!(await tablaCorreoExiste())) throw new Error(FALTA_TABLA);
  const pool = await getPool();
  await pool.request()
    .input("clave", sql.Char(50), clave)
    .input("nota", sql.NVarChar(500), (nota ?? "").slice(0, 500) || null)
    .input("usuario", sql.NVarChar(100), usuario)
    .query(`
      UPDATE dbo.FacturaCorreo
      SET nota = @nota, revisadoPor = @usuario, revisadoEn = getdate()
      WHERE clave = @clave`);
}

/**
 * Los estados que puede poner una PERSONA.
 *
 * "registrada" no está y no puede estar: esa la pone el cotejo cuando encuentra la
 * factura en BC, o el enlace a mano contra una factura que de verdad existe allá. Si
 * se pudiera marcar a dedo, la pantalla dejaría de ser una fuente de verdad —
 * quedaría "registrada" sin nada detrás.
 */
// "rechazada" SÍ se puede poner a mano, y no es contradictorio con lo de arriba: no
// afirma que algo esté en BC, afirma lo contrario. Hace falta porque el acuse no
// siempre llega como XML adjunto —hay plataformas que mandan el rechazo solo en el
// cuerpo del correo— y porque los correos viejos ya se leyeron sin mirarlo.
export const CERRABLES: EstadoFactura[] = ["no_aplica", "otra_empresa", "rechazada", "pendiente"];

/** Cierre a mano: "no aplica", "es de otra empresa". */
export async function marcarFacturaCorreo(
  clave: string, estado: EstadoFactura, usuario: string, nota?: string,
): Promise<void> {
  if (!(await tablaCorreoExiste())) throw new Error(FALTA_TABLA);
  const pool = await getPool();
  await pool.request()
    .input("clave", sql.Char(50), clave)
    .input("estado", sql.VarChar(20), estado)
    .input("usuario", sql.NVarChar(100), usuario)
    .input("nota", sql.NVarChar(500), (nota ?? "").slice(0, 500) || null)
    .query(`
      UPDATE dbo.FacturaCorreo
      SET estado = @estado, revisadoPor = @usuario, revisadoEn = getdate(), nota = @nota
      WHERE clave = @clave`);
}

// --------------------------------------------------------------- marcador

export type Sincronizacion = {
  marcador: string | null;
  ultimaCorrida: string | null;
  ultimoError: string | null;
  leidos: number | null;
  nuevos: number | null;
};

export async function leerSincronizacion(): Promise<Sincronizacion | null> {
  if (!(await tablaCorreoExiste())) return null;
  const pool = await getPool();
  const r = await pool.request().query("SELECT TOP 1 * FROM dbo.FacturaCorreoSync WHERE id = 1");
  const x = r.recordset[0];
  if (!x) return null;
  return {
    marcador: x.marcador ?? null,
    ultimaCorrida: iso(x.ultimaCorrida),
    ultimoError: x.ultimoError ?? null,
    leidos: x.leidos ?? null,
    nuevos: x.nuevos ?? null,
  };
}

export async function guardarSincronizacion(s: {
  marcador?: string | null; error?: string | null; leidos?: number; nuevos?: number;
}): Promise<void> {
  if (!(await tablaCorreoExiste())) return;
  const pool = await getPool();
  await pool.request()
    .input("marcador", sql.NVarChar(40), s.marcador ?? null)
    .input("error", sql.NVarChar(500), (s.error ?? "").slice(0, 500) || null)
    .input("leidos", sql.Int, s.leidos ?? null)
    .input("nuevos", sql.Int, s.nuevos ?? null)
    .query(`
      UPDATE dbo.FacturaCorreoSync SET
        -- El marcador solo avanza: si una corrida falla a media lectura, no se puede
        -- perder el punto donde iba ni retroceder a releer el buzón entero.
        marcador      = CASE WHEN @marcador IS NOT NULL AND (marcador IS NULL OR @marcador > marcador)
                              THEN @marcador ELSE marcador END,
        ultimaCorrida = getdate(),
        ultimoError   = @error,
        leidos        = ISNULL(@leidos, leidos),
        nuevos        = ISNULL(@nuevos, nuevos)
      WHERE id = 1`);
}
