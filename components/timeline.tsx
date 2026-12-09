"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Skeleton } from "@/components/ui";
import { useStore } from "@/lib/store";
import { EVENTO_DATOS_CAMBIADOS } from "@/lib/fetch-guard";
import { DETALLE_EN_REVISION, formatDateTime, leerNotaRevision, ROL_LABEL, numeroOrden } from "@/lib/helpers";
import type { Movimiento } from "@/lib/types";

// Códigos de estado -> nombre legible (pedidos y órdenes).
const ESTADO_LABEL: Record<string, string> = {
  borrador: "Borrador",
  aprobado: "Aprobado",
  en_orden: "En orden",
  cerrado: "Cerrado",
  abierto: "Abierto",
  pendiente_aprobacion: "Pendiente de aprobación",
  lanzado: "Lanzado",
  parcial: "Parcial",
  completado: "Completado",
  anulado: "Anulado",
};
const estadoLabel = (c?: string) => (c ? (ESTADO_LABEL[c] ?? c) : undefined);

const LABEL: Record<string, string> = {
  creado: "Creado",
  reabierto: "Reabierto",
  rechazado: "Rechazado",
  editado: "Editado",
  aprobado: "Aprobado",
  en_orden: "Pasó a orden de compra",
  cerrado: "Cerrado",
  enviado_aprobacion: "Enviado a aprobación",
  aprobado_lanzado: "Aprobado y lanzado",
  aprobado_automatico: "Lanzado sin aprobación",
  completado: "Completado",
  recepcion_parcial: "Recepción parcial",
  recepcion_total: "Recepción total",
  eliminado: "Eliminado",
  bc_renumerado: "N.º de Business Central corregido",
  encabezado_cambiado: "Cambió el proveedor o la moneda",
  bc_iva_exento: "IVA quitado en Business Central",
  precio_corregido: "Precio corregido (con material recibido)",
  recepcion_juntada: "Recepciones en revisión juntadas en un solo registro",
  recepcion_no_llego: "Material que no llegó: salió de revisión",
  pdf_proveedor: "PDF bajado para el proveedor",
  enviada_proveedor: "Marcada como enviada al proveedor",
  envio_deshecho: "Se quitó la marca de enviada",
  adjunto_agregado: "Archivo adjuntado",
  adjunto_quitado: "Se quitó un adjunto",
  factura_dif_correo: "Factura registrada con diferencia contra el correo",
};

// Etiqueta contextual: el mismo tipo de movimiento se lee distinto según
// la etapa (pedido vs. orden vs. recepción), para que la traza completa
// se entienda de un vistazo.
function etiqueta(m: Movimiento): string {
  if (m.entidad === "orden") {
    if (m.tipoMovimiento === "creado") return "En proveeduría · orden de compra creada";
    if (m.tipoMovimiento === "enviado_aprobacion") return "Orden enviada a aprobación";
    if (m.tipoMovimiento === "aprobado_lanzado") return "Orden aprobada y lanzada";
    // Menor a ₡210 000 o Holcim (lib/aprobacion-automatica.ts): el porqué va en el detalle.
    if (m.tipoMovimiento === "aprobado_automatico") return "Orden lanzada sin pasar por aprobación";
    if (m.tipoMovimiento === "rechazado") return "Orden rechazada por Aprobación";
    // Recibido SIN registrar la factura: la orden no se cierra hasta que Contabilidad
    // la registre, así que el tipo queda en "parcial" aunque haya entrado todo. Decir
    // "(parcial)" ahí hacía creer que faltaba material, cuando lo pendiente es la factura.
    if ((m.tipoMovimiento === "recepcion_parcial" || m.tipoMovimiento === "recepcion_total") && esEnRevision(m))
      return "Recibido en bodega · factura en revisión";
    if (m.tipoMovimiento === "recepcion_parcial") return "Recibido en bodega (parcial)";
    if (m.tipoMovimiento === "recepcion_total") return "Recibido en bodega (total)";
    if (m.tipoMovimiento === "nc_resuelta") return "Nota de crédito acreditada";
    if (m.tipoMovimiento === "nc_reabierta") return "Nota de crédito reabierta";
    // Cerrada a mano por Proveeduría (el proveedor no trajo el resto, se compró en
    // otro lado). El motivo va en el detalle del movimiento.
    if (m.tipoMovimiento === "cerrado") return "Orden cerrada por Proveeduría";
    // Cotejo contra BC. Se guarda en la bitácora justamente para que dentro de un
    // mes se pueda saber DESDE CUÁNDO una orden estaba descuadrada con BC.
    if (m.tipoMovimiento === "bc_creado") return "Pedido creado en Business Central";
    // El cambio ACÁ (al editar la orden). El de allá es `bc_encabezado`: cuando los
    // dos aparecen juntos, la corrección llegó completa; cuando falta el segundo, el
    // pedido de BC se quedó a nombre del proveedor viejo — que es como nacieron
    // CP-005183, CP-005249 y CP-005289.
    if (m.tipoMovimiento === "encabezado_cambiado") return "A la orden le cambiaron el proveedor o la moneda";
    if (m.tipoMovimiento === "bc_encabezado") return "El pedido en Business Central cambió de proveedor o moneda";
    // Que la orden SALIÓ hacia el proveedor. Es lo que contesta, semanas después,
    // "¿esta se la mandamos?" — y con qué, porque bajar el PDF y marcarla a mano no
    // son lo mismo (uno es el documento saliendo, el otro la palabra de quien la mandó).
    if (m.tipoMovimiento === "pdf_proveedor") return "Se bajó el PDF para mandárselo al proveedor";
    if (m.tipoMovimiento === "enviada_proveedor") return "Marcada como enviada al proveedor";
    if (m.tipoMovimiento === "envio_deshecho") return "Se quitó la marca de enviada al proveedor";
    // El intento de registrar/recibir/facturar que BC rechazó. Antes moría en la
    // pantalla de quien lo intentó: sin esto, una orden podía quedar semanas trabada
    // sin que en su historia apareciera que alguien la intentó mover.
    if (m.tipoMovimiento === "bc_fallo") return "⚠ Business Central rechazó el registro";
    if (m.tipoMovimiento === "bc_desalineado") return "⚠ La orden y Business Central NO coinciden";
    // Consumo directo: el artículo entra al almacén de la obra y se liquida a su tarea
    // como una boleta (ver lib/liquidar-obra.ts). El detalle dice qué y contra qué tarea.
    if (m.tipoMovimiento === "obra_liquidada") return "Liquidado a la obra";
    if (m.tipoMovimiento === "obra_sin_liquidar") return "⚠ Material en el almacén de la obra sin liquidar";
    // Corrección del 9 dic 2026 a los pedidos vivos: el artículo de obra dejó de llevar
    // Proyecto/Tarea en BC (iba a la cuenta equivocada). El detalle dice qué se hizo.
    if (m.tipoMovimiento === "bc_sin_proyecto") return "Business Central: el material de obra ahora va al almacén de la obra";
    if (m.tipoMovimiento === "bc_alineado") return "La orden y Business Central coinciden";
  }
  if (m.entidad === "pedido") {
    // El tipo "cerrado" lo comparten la orden y la solicitud, y se distinguen solo
    // por `entidad`: en la traza de una solicitud que además tiene una orden cerrada
    // aparecían dos eventos que decían literalmente lo mismo. El motivo va en el
    // detalle del movimiento, que el Timeline ya imprime al lado.
    if (m.tipoMovimiento === "cerrado") return "Solicitud archivada por Proveeduría";
    if (m.tipoMovimiento === "reabierto" && m.estadoAnterior === "cerrado") return "Se deshizo el archivado";
  }
  if (m.entidad === "recepcion" && m.tipoMovimiento === "creado") return "Factura registrada";
  if (m.entidad === "recepcion" && m.tipoMovimiento === "recibido") return "Recibido sin factura · en revisión";
  return LABEL[m.tipoMovimiento] ?? m.tipoMovimiento;
}

const esEnRevision = (m: Movimiento) => (m.detalle ?? "").startsWith(DETALLE_EN_REVISION);

// Lo que va en el renglón gris de cada movimiento. Cuando Bodega mandó una factura a
// revisión, el porqué NO se deja ahí metido: va en su propio renglón (ver Timeline),
// porque es lo que Proveeduría y Aprobación vienen a buscar y en gris no se veía.
// El "Recepción (factura en revisión)" del inicio ya lo dice la etiqueta.
function detalleVisible(m: Movimiento): string {
  const d = m.detalle ?? "";
  if (!esEnRevision(m)) return d;
  if (leerNotaRevision(d)) return "";
  const resto = d.slice(DETALLE_EN_REVISION.length).replace(/^\s*·\s*/, "");
  // Las de antes de la confirmación de Bodega (6 nov 2026) no traen el porqué: se
  // dice, para que no parezca que la pantalla se lo está comiendo.
  return resto || "Sin motivo anotado";
}

// Color del punto por etapa, para que cada evento se distinga de un vistazo.
function colorPunto(m: Movimiento): string {
  if (m.entidad === "orden") {
    switch (m.tipoMovimiento) {
      case "creado": return "var(--ds-color-gray-400)";   // En proveeduría · neutral (gris)
      case "enviado_aprobacion": return "var(--ds-color-yellow)"; // pendiente · amarillo
      case "aprobado_lanzado":
      case "aprobado_automatico": return "var(--ds-color-green-200)"; // lanzada · verde
      case "recepcion_parcial": return "var(--ds-color-yellow)"; // recibido parcial · amarillo
      case "recepcion_total":
      case "completado": return "var(--ds-color-green-200)"; // recibido total / completado · verde fuerte
      case "rechazado": return "var(--ds-color-red-200)";    // rechazada · rojo
      case "cerrado": return "var(--ds-color-gray-400)";     // cerrada a mano · neutral
      case "bc_renumerado": return "var(--ds-color-yellow)";  // se re-apuntó a otro pedido de BC
      case "bc_creado": return "var(--ds-color-gray-300)";   // el pedido nació en BC
      case "encabezado_cambiado": return "var(--ds-color-yellow)"; // le cambiaron el proveedor/moneda a la orden
      case "bc_encabezado": return "var(--ds-color-yellow)";  // cambió el proveedor/moneda del pedido
      case "bc_iva_exento": return "var(--ds-color-yellow)";  // se le quitó el IVA al pedido en BC
      case "precio_corregido": return "var(--ds-color-yellow)";  // cambió el precio de algo ya recibido
      case "factura_dif_correo": return "var(--ds-color-yellow)"; // se registró aunque no cuadraba con el XML
      case "recepcion_juntada": return "var(--ds-color-gray-400)"; // dos recepciones en revisión, ahora una
      case "recepcion_no_llego": return "var(--ds-color-red-100)"; // se había dado por recibido y no llegó
      case "pdf_proveedor":
      case "enviada_proveedor": return "var(--ds-color-green-100)";  // salió al proveedor
      case "envio_deshecho": return "var(--ds-color-gray-400)";      // se deshizo la marca
      case "bc_fallo": return "var(--ds-color-red-100)";       // BC rechazó el intento
      case "bc_desalineado": return "var(--ds-color-red-200)"; // BC no tiene lo mismo · rojo
      case "bc_alineado": return "var(--ds-color-green-200)";  // verificado y coincide
      case "obra_liquidada": return "var(--ds-color-green-100)";   // consumido a la obra y su tarea
      case "obra_sin_liquidar": return "var(--ds-color-red-100)";  // quedó en el almacén de la obra
      case "bc_sin_proyecto": return "var(--ds-color-gray-300)";     // corrección de líneas en BC, sin cambio de montos
      case "eliminado": return "var(--ds-color-red-100)";
    }
  }
  // Pedido (ingeniería)
  switch (m.tipoMovimiento) {
    case "creado": return "var(--ds-color-gray-300)";     // creado · gris
    case "aprobado": return "var(--ds-color-green-100)";  // aprobado · verde lima
    case "reabierto": return "var(--ds-color-gray-400)";
    // Archivada a mano · neutro, el mismo gris que la orden cerrada. Sin este case
    // caía al default gris-300 y no se distinguía de "creado", que es el otro extremo.
    case "cerrado": return "var(--ds-color-gray-400)";
    case "eliminado":
    case "rechazado": return "var(--ds-color-red-100)";
  }
  return "var(--ds-color-gray-300)";
}

export function Timeline({
  entidad,
  idEntidad,
  traza = false,
}: {
  entidad: Movimiento["entidad"];
  idEntidad: string;
  // Si es true y la entidad es un pedido, suma los movimientos de la(s)
  // orden(es) en las que entró el pedido (proveeduría → aprobación → bodega),
  // para mostrar el historial completo hasta que se factura.
  traza?: boolean;
}) {
  const { movimientos, pedidos, ordenes, modoApi } = useStore();

  // Mapa idOrden -> número de orden, para mostrar de qué orden viene cada evento.
  const numeroDeOrden = new Map(ordenes.map((o) => [o.id, numeroOrden(o)]));

  // Órdenes que incluyen al menos una línea de este pedido (enlace N:M): sus
  // movimientos completan la traza pedido → orden → recepción.
  const idsOrdenLigadas = useMemo(() => {
    if (!(traza && entidad === "pedido")) return [] as string[];
    const pedido = pedidos.find((p) => p.id === idEntidad);
    const lineasPedido = new Set(pedido?.lineas.map((l) => l.id) ?? []);
    return ordenes.filter((o) => o.lineas.some((l) => l.pedidoLineaId && lineasPedido.has(l.pedidoLineaId))).map((o) => o.id);
  }, [traza, entidad, idEntidad, pedidos, ordenes]);

  // En modo API el historial se pide POR ENTIDAD (`/api/movimientos`). Antes venía
  // entero dentro del bootstrap: la tabla Movimiento completa viajaba en cada carga
  // y en cada auto-refresh (45s) solo para pintar estas dos pantallas de detalle.
  const [remotos, setRemotos] = useState<Movimiento[] | null>(null);
  const [fallo, setFallo] = useState(false);
  const clave = `${entidad}:${idEntidad}:${idsOrdenLigadas.join(",")}`;

  // La bitácora se pedía UNA sola vez, al abrir la pantalla, y ahí se quedaba. Pero
  // casi todo lo que se hace en estas dos pantallas ESCRIBE un movimiento: se cerraba
  // una orden con su motivo, el encabezado pasaba a "Completado" (eso sí lo refresca
  // el bootstrap) y abajo el historial seguía mostrando la última recepción, sin el
  // cierre ni el porqué, hasta recargar la página a mano. Ahora se vuelve a pedir con
  // el aviso de `adelante:datos-cambiados`, que cubre las dos puntas: lo que escribe
  // esta pantalla (lib/fetch-guard.ts) y lo que llega de AFUERA —Bodega recibiendo
  // mientras Proveeduría tiene la orden abierta—, que entra por el bootstrap y lo
  // avisa lib/store.tsx cuando de verdad trajo algo distinto.
  const [recargas, setRecargas] = useState(0);
  useEffect(() => {
    // Con un respiro: cerrar una orden y archivar sus solicitudes de origen son
    // tres escrituras seguidas, y para el historial son un solo cambio.
    let t: ReturnType<typeof setTimeout> | undefined;
    const alCambiar = () => { clearTimeout(t); t = setTimeout(() => setRecargas((n) => n + 1), 400); };
    window.addEventListener(EVENTO_DATOS_CAMBIADOS, alCambiar);
    return () => { clearTimeout(t); window.removeEventListener(EVENTO_DATOS_CAMBIADOS, alCambiar); };
  }, []);

  // Qué entidad es la que ya está pintada abajo. Sirve para distinguir "abrí otra
  // orden" (hay que vaciar y mostrar el esqueleto) de "se escribió algo en esta"
  // (la lista que está en pantalla se queda hasta que llegue la nueva, si no el
  // historial parpadea cada vez que alguien guarda).
  const pintada = useRef<string | null>(null);
  useEffect(() => {
    if (!modoApi) return;
    let vivo = true;
    const refresco = pintada.current === clave;
    if (!refresco) { setRemotos(null); setFallo(false); }
    const pedir = async (ent: string, id: string) => {
      const r = await fetch(`/api/movimientos?entidad=${encodeURIComponent(ent)}&id=${encodeURIComponent(id)}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      return Array.isArray(d) ? (d as Movimiento[]) : [];
    };
    Promise.all([pedir(entidad, idEntidad), ...idsOrdenLigadas.map((oid) => pedir("orden", oid))])
      .then((partes) => { if (vivo) { setRemotos(partes.flat()); setFallo(false); pintada.current = clave; } })
      // Que se caiga el REFRESCO no borra lo que ya se había leído: el historial de
      // hace diez segundos sigue siendo cierto, y cambiarlo por "no se pudo cargar"
      // sería tapar información buena con un aviso.
      .catch(() => { if (vivo && !refresco) { setRemotos([]); setFallo(true); } });
    return () => { vivo = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modoApi, clave, recargas]);

  let items: Movimiento[];
  if (modoApi) {
    // Tres renglones en skeleton con la forma de un movimiento (punto + texto):
    // la bitácora se ve llegar, no se anuncia.
    if (remotos === null) return (
      <div className="col gap-3" aria-busy="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="row gap-3" style={{ alignItems: "center" }}>
            <Skeleton width={22} height={22} radius={999} />
            <div className="col gap-2" style={{ flex: 1 }}>
              <Skeleton width={`${62 - i * 12}%`} height={12} radius={6} style={{ display: "block" }} />
              <Skeleton width={`${38 - i * 6}%`} height={10} radius={6} style={{ display: "block" }} />
            </div>
          </div>
        ))}
      </div>
    );
    // No decir "sin movimientos" cuando en realidad no se pudo consultar.
    if (fallo) return <div className="ds-muted ds-label">No se pudo cargar el historial.</div>;
    items = remotos;
  } else {
    items = movimientos.filter((m) => m.entidad === entidad && m.idEntidad === idEntidad);
    if (idsOrdenLigadas.length) {
      const ids = new Set(idsOrdenLigadas);
      items = [...items, ...movimientos.filter((m) => m.entidad === "orden" && ids.has(m.idEntidad))];
    }
  }

  const ordenados = items.slice().sort((a, b) => (a.fecha < b.fecha ? 1 : -1));

  if (ordenados.length === 0) {
    return <div className="ds-muted ds-label">Sin movimientos registrados todavía.</div>;
  }

  return (
    <div className="timeline">
      {ordenados.map((m) => {
        const ctxOrden = m.entidad === "orden" ? numeroDeOrden.get(m.idEntidad) : undefined;
        const nota = esEnRevision(m) ? leerNotaRevision(m.detalle) : null;
        const detalle = detalleVisible(m);
        return (
          <div key={m.id} className="timeline__item">
            <span className="timeline__dot" style={{ background: colorPunto(m) }} />
            <div className="timeline__title">
              {etiqueta(m)}
              {ctxOrden && <span className="ds-muted" style={{ fontWeight: 400 }}> · {ctxOrden}</span>}
              {(() => {
                const ant = estadoLabel(m.estadoAnterior);
                const nue = estadoLabel(m.estadoNuevo);
                if (ant && nue && m.estadoAnterior !== m.estadoNuevo)
                  return <span className="ds-muted" style={{ fontWeight: 400 }}> · {ant} → {nue}</span>;
                if (nue)
                  return <span className="ds-muted" style={{ fontWeight: 400 }}> · {nue}</span>;
                return null;
              })()}
            </div>
            <div className="timeline__meta">
              {m.usuario} · {ROL_LABEL[m.rol]} · {formatDateTime(m.fecha)}{detalle ? ` · ${detalle}` : ""}
            </div>
            {nota && (
              <div className="timeline__nota">
                <span className="ds-muted">Motivo: </span>{nota.motivo}
                <span className="ds-muted"> · {nota.facturaProveedor ? `Factura del proveedor ${nota.facturaProveedor}` : "Sin factura del proveedor"}</span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
