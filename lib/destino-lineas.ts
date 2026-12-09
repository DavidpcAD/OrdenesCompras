// QUÉ LÍNEAS DE UN PEDIDO YA RECIBIDO HAY QUE CORREGIR EN BC, y a qué destino.
//
// Regla de Contabilidad (9 dic 2026): el artículo de INVENTARIO de una obra va al
// almacén de la obra con Almacén + CC + AC, sin Proyecto/Tarea; el cargo, con Almacén +
// CC + AC. Un pedido sin recepciones se corrige reescribiéndolo entero
// (ReplaceOrderLines); uno que ya recibió algo no se puede reescribir, y para ese está
// AdelantePO_UpdateLineDestinations (AdelanteAPI 1.2.36.0), que corrige línea por línea
// y parte la que se recibió a medias.
//
// Acá NO se decide la regla: se toma el payload que la app le mandaría a
// ReplaceOrderLines (`payloadReplaceLines`, que ya sabe qué lleva Proyecto, a qué
// almacén va cada línea y con qué CC) y se compara con lo que BC tiene. Lo que difiere
// —y todavía se puede cambiar— es el plan. Así no hay dos lugares que sepan la regla.
//
// Puro (sin red): cubierto por lib/destino-lineas.test.ts.

// Una línea del pedido como la devuelve AdelantePO_GetOrderLines, que es el único
// canal que trae el Proyecto de cada línea.
export type LineaBcDestino = {
  lineNo: number;
  tipo: "articulo" | "recurso" | "activo_fijo" | "cargo" | "otro";
  itemNo: string;
  variantCode: string;
  almacen: string;
  cantidad: number;
  recibida: number;
  jobNo: string;
};

// Lo que se le manda a AdelantePO_UpdateLineDestinations por línea.
export type DestinoLineaBc = {
  lineNo: number;
  no: string;
  removeJob?: boolean;
  locationCode?: string;
  ccCode?: string;
  ccValue?: string;
};

export type PlanDestino = {
  lineas: DestinoLineaBc[];
  // Lo que está mal y NO se puede corregir por acá, dicho para quien lo lee.
  avisos: string[];
};

const txt = (v: unknown) => String(v ?? "").trim();
const clave = (tipo: string, no: string, variante: string) => `${tipo}|${no.toUpperCase()}|${variante.toUpperCase()}`;

function claveDePayload(p: Record<string, unknown>): string | null {
  if (p.type === "Item") return clave("articulo", txt(p.itemNo), txt(p.variantCode));
  if (p.type === "Charge") return clave("cargo", txt(p.itemChargeNo), "");
  return null;   // recurso y activo fijo: esta corrección no los toca
}

const pendienteDe = (l: LineaBcDestino) => Math.max(0, (Number(l.cantidad) || 0) - (Number(l.recibida) || 0));

export function planDestinoDeLineas(bc: LineaBcDestino[], payload: Record<string, unknown>[]): PlanDestino {
  // Se empareja en ORDEN por artículo + variante: el pedido lo creó la app en el orden
  // de la orden, así que la k-ésima línea de un artículo en BC es la k-ésima en la app.
  // Con el mismo material dos veces (dos obras) no se cruzan.
  const cola = new Map<string, Record<string, unknown>[]>();
  for (const p of payload ?? []) {
    const k = claveDePayload(p);
    if (!k) continue;
    cola.set(k, [...(cola.get(k) ?? []), p]);
  }
  const lineas: DestinoLineaBc[] = [];
  const avisos: string[] = [];
  const ordenadas = [...(bc ?? [])].sort((a, b) => a.lineNo - b.lineNo);
  for (const l of ordenadas) {
    if (l.tipo !== "articulo" && l.tipo !== "cargo") continue;
    const k = clave(l.tipo, l.itemNo, l.tipo === "cargo" ? "" : l.variantCode);
    const p = (cola.get(k) ?? []).shift();
    const pendiente = pendienteDe(l);
    const cc = p && txt(p.ccValue) ? { ccCode: txt(p.ccCode), ccValue: txt(p.ccValue) } : {};

    if (l.tipo === "articulo") {
      if (!txt(l.jobNo) || pendiente <= 0) continue;          // sin Proyecto, o ya entró todo
      if (!p) {
        avisos.push(`${l.itemNo} (línea ${l.lineNo}) lleva Proyecto ${l.jobNo} y la orden de la app no tiene esa línea: no se tocó.`);
        continue;
      }
      if (txt(p.jobNo)) continue;                             // servicio: ese sí va con Proyecto
      const loc = txt(p.locationCode);
      lineas.push({ lineNo: l.lineNo, no: l.itemNo, removeJob: true, ...(loc ? { locationCode: loc } : {}), ...cc });
      continue;
    }

    // Cargo: le falta el almacén (y con él el AC).
    if (txt(l.almacen) || !p) continue;
    const loc = txt(p.locationCode);
    if (!loc) continue;                                       // la app tampoco sabe cuál: no se inventa
    if ((Number(l.recibida) || 0) !== 0) {
      avisos.push(`El cargo ${l.itemNo} (línea ${l.lineNo}) ya se recibió sin almacén: BC no deja ponérselo ahora.`);
      continue;
    }
    lineas.push({ lineNo: l.lineNo, no: l.itemNo, locationCode: loc, ...cc });
  }
  return { lineas, avisos };
}
