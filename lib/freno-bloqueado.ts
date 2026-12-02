// FRENO DE ARTÍCULO BLOQUEADO al recibir / registrar / facturar.
//
// El catálogo de la app esconde los artículos bloqueados, y Enviar a aprobación,
// Guardar y Devolver líneas los frenan (ver `itemsBloqueadosDeLineas` en lib/bc.ts).
// Lo que quedaba sin cubrir es el artículo que bloquean en BC DESPUÉS de lanzado el
// pedido: la orden se ve perfecta acá, Bodega o Contabilidad registran, y BC contesta
// un 400 con el JSON crudo («Blocked must be equal to 'No' in Item…»). Pasó con un
// servicio que bloquearon el mismo día en que se lanzó el pedido, porque lo
// reemplazaron por otro código, y la factura no entraba.
//
// Acá viven las partes PURAS (sin BC ni base, para poder probarlas): qué líneas se
// preguntan, cómo se reconoce el error de BC y cómo se cuenta en pantalla. La lectura
// a BC es `itemsBloqueadosDeLineas`, que si BC no contesta devuelve vacío: este freno
// nunca traba un registro por una consulta que falló — en ese caso BC mismo dice que
// no y `articuloBloqueadoEnBc` traduce su respuesta.

export type LineaParaBloqueo = { tipo: "articulo" | "recurso" | "activo_fijo" | "cargo"; itemNo: string };

const TIPOS = new Set(["articulo", "recurso", "activo_fijo", "cargo"]);

/**
 * Las líneas que manda la pantalla, en la forma que pide `itemsBloqueadosDeLineas`.
 * Una línea sin `tipo` (llamados viejos) se trata como artículo: es el 99 % de las
 * compras, y preguntar por un N.º que no es artículo solo devuelve nada.
 * (cubierto por tests)
 */
export function lineasParaFrenoBloqueo(lineas: unknown): LineaParaBloqueo[] {
  if (!Array.isArray(lineas)) return [];
  return lineas
    .map((l) => {
      const tipo = String((l as { tipo?: unknown })?.tipo ?? "articulo");
      return {
        tipo: (TIPOS.has(tipo) ? tipo : "articulo") as LineaParaBloqueo["tipo"],
        itemNo: String((l as { itemNo?: unknown })?.itemNo ?? "").trim(),
      };
    })
    .filter((l) => l.itemNo);
}

// "Blocked must be equal to 'No'  in Item: No.=ART-0001. Current value is 'Yes'."
// Solo el bloqueo del ARTÍCULO: el mismo texto sale para proveedores, cuentas o
// almacenes, y ahí el consejo de este aviso (cambiar la línea) no sirve.
const BLOQUEADO = /Blocked\s+must\s+be\s+equal\s+to\s+'No'\s+in\s+Item\s*:\s*No\.\s*=\s*([^\s'".,]+(?:[.,][^\s'".,]+)*)/i;

/**
 * ¿El error de BC es un artículo bloqueado? Devuelve el N.º del artículo, o null.
 * (cubierto por tests)
 */
export function articuloBloqueadoEnBc(textoDelError: string): string | null {
  const m = BLOQUEADO.exec(String(textoDelError ?? ""));
  return m ? m[1].trim() : null;
}

/**
 * El bloqueo contado para quien está en la pantalla: qué artículo, por qué no entra
 * y a quién avisarle. Sin el verbo del principio («NO se registró:»): lo pone cada
 * ruta. `articulos` viene como "N.º (descripción)" desde la lectura a BC, o solo el
 * N.º cuando sale del error.
 * (cubierto por tests)
 */
export function explicarArticuloBloqueado(articulos: string[], orderNo: string): string {
  const lista = [...new Set((articulos ?? []).map((a) => String(a ?? "").trim()).filter(Boolean))];
  const pedido = String(orderNo ?? "").trim();
  const cuales = lista.length <= 1
    ? `el artículo ${lista[0] ?? "de una de las líneas"} está BLOQUEADO en Business Central`
    : `${lista.length} artículos están BLOQUEADOS en Business Central: ${lista.join("; ")}`;
  return `${cuales.charAt(0).toUpperCase()}${cuales.slice(1)}, y BC no deja recibir ni facturar un artículo bloqueado. `
    + `Pasa cuando lo bloquean después de armado el pedido${pedido ? ` ${pedido}` : ""}, por ejemplo porque lo reemplazaron por otro código; `
    + `reintentar va a dar lo mismo. Avisale a Proveeduría: que cambie esa línea por el código vigente `
    + `(Volver a abrir → Editar → Enviar a aprobación) o que pida que lo desbloqueen en BC. La orden queda por recibir.`;
}
