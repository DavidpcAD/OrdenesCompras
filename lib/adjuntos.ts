// ADJUNTOS DE LA SOLICITUD (IT-8920, dic 2026).
//
// La cotización del proveedor y la aprobación (el correo de quien autorizó una compra
// fuera de lo normal) vivían en el correo de Proveeduría. Ahora van pegadas a la
// solicitud, donde las busca quien después pregunta "¿por qué se le compró a este?".
//
// Lo de acá es puro (se prueba con `npm test`): qué archivos se aceptan, cómo se
// sirven y cómo se nombran. El guardado está en lib/repo-adjuntos.ts y la tabla en
// sql/pedido_adjunto.sql.
//
// Seguridad: el tipo del archivo NO se le cree al navegador. Sale de la extensión,
// contra una lista cerrada, y en los formatos que tienen firma se revisan los primeros
// bytes: un .pdf que no empieza con %PDF no entra. Solo PDF e imágenes se abren en el
// navegador (inline); lo demás se descarga, para que nada se ejecute como página.

export type TipoAdjunto = "cotizacion" | "aprobacion" | "otro";

export const TIPOS_ADJUNTO: { valor: TipoAdjunto; etiqueta: string }[] = [
  { valor: "cotizacion", etiqueta: "Cotización" },
  { valor: "aprobacion", etiqueta: "Aprobación" },
  { valor: "otro", etiqueta: "Otro" },
];

export const etiquetaTipoAdjunto = (t: string): string =>
  TIPOS_ADJUNTO.find((x) => x.valor === t)?.etiqueta ?? "Otro";

export const esTipoAdjunto = (t: unknown): t is TipoAdjunto =>
  TIPOS_ADJUNTO.some((x) => x.valor === t);

/** 10 MB por archivo: una cotización escaneada de varias páginas cabe de sobra. */
export const MAX_ADJUNTO_BYTES = 10 * 1024 * 1024;
/** Tope por solicitud, para que nadie la use de bodega de archivos. */
export const MAX_ADJUNTOS_POR_SOLICITUD = 20;

const OLE = [0xd0, 0xcf, 0x11, 0xe0];       // .doc / .xls / .msg (formato viejo de Office)
const ZIP = [0x50, 0x4b, 0x03, 0x04];       // .docx / .xlsx

type Formato = { mime: string; inline: boolean; firmas?: number[][] };
const FORMATOS: Record<string, Formato> = {
  pdf: { mime: "application/pdf", inline: true, firmas: [[0x25, 0x50, 0x44, 0x46]] },
  jpg: { mime: "image/jpeg", inline: true, firmas: [[0xff, 0xd8, 0xff]] },
  jpeg: { mime: "image/jpeg", inline: true, firmas: [[0xff, 0xd8, 0xff]] },
  png: { mime: "image/png", inline: true, firmas: [[0x89, 0x50, 0x4e, 0x47]] },
  webp: { mime: "image/webp", inline: true, firmas: [[0x52, 0x49, 0x46, 0x46]] },
  xlsx: { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", inline: false, firmas: [ZIP] },
  docx: { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", inline: false, firmas: [ZIP] },
  xls: { mime: "application/vnd.ms-excel", inline: false, firmas: [OLE] },
  doc: { mime: "application/msword", inline: false, firmas: [OLE] },
  msg: { mime: "application/vnd.ms-outlook", inline: false, firmas: [OLE] },
  eml: { mime: "message/rfc822", inline: false },
};

/** Lo que el selector de archivos ofrece (atributo `accept`). */
export const ACEPTA_ADJUNTO = Object.keys(FORMATOS).map((e) => `.${e}`).join(",");

export const extension = (nombre: string): string => {
  const m = /\.([A-Za-z0-9]+)$/.exec(nombre.trim());
  return m ? m[1].toLowerCase() : "";
};

/** El nombre con que se guarda: sin carpetas, sin caracteres de control, con tope de largo. */
export function nombreSeguro(nombre: string): string {
  const base = String(nombre ?? "").split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const limpio = base.replace(/[\u0000-\u001f\u007f"<>|*?:]/g, "").replace(/\s+/g, " ").trim();
  if (!limpio) return "archivo";
  if (limpio.length <= 150) return limpio;
  const ext = extension(limpio);
  return `${limpio.slice(0, 150 - ext.length - 1)}.${ext}`;
}

const empiezaCon = (b: Uint8Array, firma: number[]) => firma.every((x, i) => b[i] === x);

export type AdjuntoValido = { ok: true; nombre: string; mime: string; inline: boolean };
export type AdjuntoInvalido = { ok: false; error: string };

/** Revisa un archivo antes de guardarlo. El error se puede mostrar tal cual. */
export function validarAdjunto(nombre: string, bytes: Uint8Array): AdjuntoValido | AdjuntoInvalido {
  const limpio = nombreSeguro(nombre);
  const ext = extension(limpio);
  const f = FORMATOS[ext];
  if (!f) {
    return { ok: false, error: `«${limpio}» no es un formato que se pueda adjuntar. Sirven PDF, fotos (JPG, PNG, WEBP), Excel, Word y correos (.msg, .eml).` };
  }
  if (!bytes.length) return { ok: false, error: `«${limpio}» está vacío.` };
  if (bytes.length > MAX_ADJUNTO_BYTES) {
    return { ok: false, error: `«${limpio}» pesa ${pesoLegible(bytes.length)}; el máximo es ${pesoLegible(MAX_ADJUNTO_BYTES)}. Si es una foto o un escaneo, bajale la resolución.` };
  }
  if (f.firmas && !f.firmas.some((s) => empiezaCon(bytes, s))) {
    return { ok: false, error: `«${limpio}» dice ser .${ext} pero por dentro no lo es. Volvé a guardarlo o exportarlo como .${ext}.` };
  }
  return { ok: true, nombre: limpio, mime: f.mime, inline: f.inline };
}

/** Cómo se sirve: los que se abren en el navegador, inline; lo demás, como descarga. */
export function formatoDeAdjunto(nombre: string): { mime: string; inline: boolean } {
  const f = FORMATOS[extension(nombre)];
  return f ? { mime: f.mime, inline: f.inline } : { mime: "application/octet-stream", inline: false };
}

/** Cabecera Content-Disposition con el nombre original, aunque tenga tildes (RFC 6266/5987). */
export function contentDisposition(nombre: string, inline: boolean): string {
  const ascii = nombreSeguro(nombre).normalize("NFD").replace(/[^\x20-\x7e]/g, "").replace(/["\\]/g, "") || "archivo";
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(nombreSeguro(nombre))}`;
}

export function pesoLegible(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`;
}

export type Adjunto = {
  id: string;
  tipo: TipoAdjunto;
  nombre: string;
  mime: string;
  tamano: number;
  nota: string;
  fecha: string;        // ISO
  creadoPor: string;
};
