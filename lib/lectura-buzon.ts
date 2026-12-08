// LEER EL BUZÓN DE FACTURACIÓN Y GUARDAR LO NUEVO, sin cotejar contra BC.
//
// Son los pasos 1 y 2 de la sincronización de la Auditoría
// (app/api/vigilancia/sincronizar). Viven acá porque ahora los usan DOS:
//
//  · la pantalla, que al abrirse y cada 3 minutos hace la vuelta completa (esto +
//    el cotejo contra Business Central);
//  · el servidor por su cuenta, cada 10 minutos en horario de trabajo, SOLO esto.
//
// ¿Por qué el servidor? Hasta dic 2026 el buzón se leía únicamente mientras alguien
// tenía la Auditoría abierta. Un día que nadie la abre, `dbo.FacturaCorreo` se queda
// con el correo de ayer, y lo que la consulta al registrar —la fecha sugerida en
// «Registrar factura», y el freno contra el total del comprobante— no ve las
// facturas de hoy. Ahí es justo cuando hacen falta.
//
// El servidor NO coteja contra BC: eso es bajar ~10.000 facturas cada vez, y el
// plan del App Service ya llega al tope de CPU en las horas pico. Leer solo el
// correo nuevo desde el marcador es liviano. El cotejo lo sigue haciendo la pantalla
// al abrirse, que es cuando alguien lo va a mirar.
import { estadoBuzon, leerBuzon, type Progreso } from "./graph-buzon.ts";
import {
  guardarComprobantes, guardarSincronizacion, leerSincronizacion, marcarRechazadas, tablaCorreoExiste,
} from "./repo-facturas-correo.ts";
import { LECTURA_BUZON_CADA_MIN, tocaLeerBuzon } from "./horario-buzon.ts";

// Se relee con traslape de 10 minutos a propósito: un correo que entra mientras corre
// la lectura se perdería si el marcador avanzara al filo del último leído.
const TRASLAPE_MIN = 10;

// ── UNA LECTURA A LA VEZ ─────────────────────────────────────────────────────
//
// Microsoft no deja más de cuatro peticiones simultáneas por app y por buzón, y la
// lectura abre adjuntos en lote. Dos corridas encimadas se pasan del tope solas y
// Graph contesta 429 `ApplicationThrottled` —pasó el 5 de octubre de 2026—. Ahora
// pueden encimarse la pantalla (una corrida por pestaña) y el reloj del servidor.
//
// El candado vive en `globalThis` y no en una variable del módulo: Next empaqueta la
// ruta y el arranque del servidor (instrumentation.ts) por separado, y si cada uno
// tuviera su copia del módulo, tendría su propio candado y no se verían.
//
// Es de ESTE proceso: si Azure levanta más de una instancia, cada una tiene el suyo
// — alcanza para lo que de verdad pasa y no pretende ser un candado distribuido. Y
// vence solo: una corrida colgada en un socket no puede dejar el buzón muerto.
const CORRIDA_MAX_MIN = 15;
const g = globalThis as typeof globalThis & { __buzonCorriendoDesde?: number | null; __buzonReloj?: boolean };

export function hayCorridaDelBuzon(): boolean {
  const desde = g.__buzonCorriendoDesde;
  return desde != null && Date.now() - desde < CORRIDA_MAX_MIN * 60_000;
}

// `true` si la tomó; `false` si ya había una corriendo.
export function tomarCorridaDelBuzon(): boolean {
  if (hayCorridaDelBuzon()) return false;
  g.__buzonCorriendoDesde = Date.now();
  return true;
}

export function soltarCorridaDelBuzon(): void {
  g.__buzonCorriendoDesde = null;
}

export type ResultadoLectura = { leidos: number; nuevos: number; rechazadas: number; error: string | null };

// Lee los correos nuevos desde el marcador, guarda los comprobantes que no estaban y
// marca los que Hacienda rechazó. Nunca lanza: el error vuelve en `error` y queda
// en `FacturaCorreoSync`, que es donde la pantalla lo muestra.
//
// No toma el candado: lo toma quien la llama, que es quien sabe cuánto dura su
// corrida (la de la pantalla sigue con el cotejo).
export async function leerYGuardarBuzon(emitir?: (o: { fase: string } & Progreso) => void): Promise<ResultadoLectura> {
  let leidos = 0, nuevos = 0, rechazadas = 0;
  try {
    emitir?.({ fase: "correo", hechos: 0, total: 0 });
    const sync = await leerSincronizacion();
    const desde = sync?.marcador ? conTraslape(sync.marcador) : null;
    const r = await leerBuzon(desde, (p) => emitir?.({ fase: "correo", ...p }));
    leidos = r.leidos;
    const entradas = r.correos.flatMap((c) =>
      c.comprobantes.map((comprobante) => ({
        comprobante, fechaCorreo: c.recibido, webLink: c.webLink, remitente: c.remitente,
      })),
    );
    nuevos = await guardarComprobantes(entradas, (h, t) => emitir?.({ fase: "guardando", hechos: h, total: t }));
    // Y DESPUÉS de guardar, los rechazos: el acuse suele venir en el mismo correo
    // que la factura, así que la fila tiene que existir para poder marcarla. Las
    // que no estén todavía no pasa nada — se marcan cuando el acuse se relea, y si
    // no, la factura rechazada igual nunca aparece en BC y queda a la vista.
    const rechazos = r.correos.flatMap((c) =>
      c.acuses.filter((a) => a.estado === "rechazado").map((a) => ({ clave: a.clave, detalle: a.detalle })));
    rechazadas = await marcarRechazadas(rechazos);
    await guardarSincronizacion({ marcador: r.masNuevo, error: null, leidos, nuevos });
    return { leidos, nuevos, rechazadas, error: null };
  } catch (e: any) {
    const error = e?.message ?? "No se pudo leer el buzón.";
    await guardarSincronizacion({ error }).catch(() => {});
    return { leidos, nuevos, rechazadas, error };
  }
}

function conTraslape(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  return new Date(t - TRASLAPE_MIN * 60_000).toISOString();
}

// ── EL RELOJ DEL SERVIDOR ────────────────────────────────────────────────────
//
// Lo arranca instrumentation.ts una vez, al levantar el servidor. Solo en
// producción: en `next dev` leería el buzón real desde la máquina de quien
// programa. `BUZON_LECTURA_SOLA=0` en los app settings lo apaga sin desplegar.
export function arrancarLecturaDelBuzon(): void {
  if (g.__buzonReloj) return;                      // ya arrancó (recarga del módulo)
  if (process.env.NODE_ENV !== "production") return;
  if (process.env.BUZON_LECTURA_SOLA === "0") {
    console.info("[buzón] lectura sola apagada (BUZON_LECTURA_SOLA=0)");
    return;
  }
  const estado = estadoBuzon();
  if (!estado.listo) {
    console.info(`[buzón] lectura sola sin arrancar: ${estado.falta}`);
    return;
  }
  g.__buzonReloj = true;
  console.info(`[buzón] lectura sola cada ${LECTURA_BUZON_CADA_MIN} min en horario de trabajo`);
  const timer = setInterval(() => { void unaVuelta(); }, LECTURA_BUZON_CADA_MIN * 60_000);
  // Que el reloj no sea lo único que mantiene vivo al proceso.
  timer.unref?.();
}

async function unaVuelta(): Promise<void> {
  if (!tocaLeerBuzon(new Date())) return;
  if (!tomarCorridaDelBuzon()) return;   // la pantalla está en eso: no hace falta
  try {
    if (!(await tablaCorreoExiste())) return;
    const r = await leerYGuardarBuzon();
    // Solo se anota lo que dice algo: cada 10 minutos sin novedad sería ruido.
    if (r.error) console.warn(`[buzón] la lectura sola falló: ${r.error}`);
    else if (r.nuevos || r.rechazadas) console.info(`[buzón] lectura sola: ${r.nuevos} comprobante(s) nuevo(s), ${r.rechazadas} rechazado(s) por Hacienda`);
  } catch (e: any) {
    console.warn(`[buzón] la lectura sola falló: ${e?.message ?? e}`);
  } finally {
    soltarCorridaDelBuzon();
  }
}
