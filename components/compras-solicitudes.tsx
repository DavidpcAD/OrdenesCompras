"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { Badge, Button, FiltroPastilla, QtyRing, useToast } from "@/components/ui";
import { DataTable } from "@/components/data-table";
import { IconWarning } from "@/components/icons";
import { ListaConDetalle } from "@/components/lista-con-detalle";
import { useStore } from "@/lib/store";
import { useFiltroPantalla } from "@/lib/use-filtro-pantalla";
import { cuenta, formatDate, num, numeroOrden, pedidoCompraBadge, pedidoOrdenadoPct, pedidoLineaPendiente, ordenesPorPedido, recibidoPorLineaPedido, destinoCodigo, destinoLabel, tipoSolicitudBadge, comentarioDeSolicitud, claseDestinoSolicitud, destinoSolicitudBadge, almacenesDeSolicitud, todayISO } from "@/lib/helpers";
import { FILTROS_SOLICITUDES, conteoSolicitudes, diasDesde, esperaTexto, filtrarSolicitudes, type FiltroSolicitudes } from "@/lib/compras-solicitudes";
import { useVariantes } from "@/lib/use-variantes";
import type { Pedido } from "@/lib/types";

// La pestaña "Solicitudes" de Compras: lo que pidió Ingeniería, con el avance de sus
// órdenes. Es una LISTA CON DETALLE AL LADO (components/lista-con-detalle.tsx): tocar
// una fila abre la solicitud en el panel de la derecha y desde ahí se arma la orden o
// se abre la solicitud completa, sin ir y volver del detalle por cada una.
//
// Arriba, una sola fila de pastillas: la cola de trabajo (Por gestionar, Sin OC,
// Parciales, Urgentes) y lo que se consulta (Todas, 100 % ordenadas, Archivadas). Las
// siete son UN solo filtro: ver lib/compras-solicitudes.ts. La tabla va en modo denso
// (ver `densa` en components/data-table.tsx).

const PRIORIDAD: Record<string, string> = { urgente: "Urgente", alta: "Alta", normal: "Normal" };

export function ComprasSolicitudes() {
  const { pedidos, ordenes, setBorrador } = useStore();
  const router = useRouter();
  const toast = useToast();
  // El filtro elegido se recuerda por sesión, así que volver de un detalle te deja la
  // pantalla como estaba. Vence si la pantalla se dejó de usar (ver
  // `use-filtro-pantalla`) y se valida contra la lista: un valor guardado que ya no
  // existe dejaba la tabla vacía sin nada en qué tocar para salir.
  //
  // Arranca en "Por gestionar" y no en "Todas": esta pestaña es la cola de trabajo, y
  // lo que ya se ordenó completo es consulta. "Todas" está en la misma fila.
  const [filtro, elegirFiltro] = useFiltroPantalla<FiltroSolicitudes>(
    "adelante_oc_kpi_solicitudes-prov", "gestionar",
    (v) => (FILTROS_SOLICITUDES as string[]).includes(v),
  );
  const n = useMemo(() => conteoSolicitudes(pedidos), [pedidos]);
  // Un filtro guardado de "archivadas" cuando ya no queda ninguna: su pastilla no se
  // dibuja, así que se cae a la cola de trabajo para no dejar una tabla vacía sin salida.
  const filtroVivo: FiltroSolicitudes = filtro === "archivadas" && n.archivadas === 0 ? "gestionar" : filtro;
  const base = useMemo(() => filtrarSolicitudes(pedidos, filtroVivo), [pedidos, filtroVivo]);
  // Tocar la que ya está elegida la suelta y vuelve a la cola completa: sin esto, la
  // única salida de "Urgentes" era adivinar que "Por gestionar" la quita.
  const tocar = (f: FiltroSolicitudes) => elegirFiltro(filtroVivo === f && f !== "gestionar" ? "gestionar" : f);

  // Índice recibido-por-línea: un pase sobre las órdenes en vez de recorrerlas
  // enteras por cada línea de cada fila (la tabla lo recalculaba en cada render).
  const recibidoPorLinea = useMemo(() => recibidoPorLineaPedido(ordenes), [ordenes]);
  // En qué orden(es) de compra entró cada solicitud, para poder mostrarla y abrirla.
  const ocsPorPedido = useMemo(() => ordenesPorPedido(pedidos, ordenes), [pedidos, ordenes]);
  const recibidoDe = (p: Pedido) => p.lineas.reduce((s, l) => s + (recibidoPorLinea.get(l.id) ?? 0), 0);
  const entregadoPct = (p: Pedido) => {
    const total = p.lineas.reduce((s, l) => s + l.cantidad, 0);
    return total > 0 ? Math.round(Math.min(100, (recibidoDe(p) / total) * 100)) : 0;
  };

  const [selId, setSelId] = useState<string | null>(null);
  // Se busca en TODAS y no en las filtradas: si el auto-refresh cambia de cubeta a la
  // que se está mirando (alguien la ordenó), el panel no se cierra solo en la cara.
  const sel = selId ? pedidos.find((p) => p.id === selId) ?? null : null;

  const verSolicitud = (p: Pedido) => router.push(`/proveeduria/solicitudes/${p.id}`);
  // Lo mismo que "Crear orden de compra →" del detalle sin nada marcado: todo lo que
  // le queda por ordenar. Para repartir entre proveedores está el detalle completo.
  const crearOrden = (p: Pedido) => {
    if (p.estado === "cerrado") return;
    const lineas = p.lineas
      .filter((l) => pedidoLineaPendiente(l) > 0)
      .map((l) => ({ pedidoLineaId: l.id, cantidad: pedidoLineaPendiente(l), precio: 0, iva: 13 }));
    if (!lineas.length) { toast(`${p.numero} no tiene líneas pendientes por ordenar.`, "error"); return; }
    setBorrador(lineas);
    router.push("/proveeduria/nueva");
  };

  const columns = useMemo<ColumnDef<Pedido, any>[]>(() => [
    {
      // El N.º con lo que más se pregunta de un vistazo debajo: cuántos artículos y de
      // qué tipo. La columna "Tipo" sigue existiendo (oculta) para filtrar por ella.
      id: "num", header: "Solicitud", accessorFn: (p) => p.numero, meta: { label: "Solicitud" },
      cell: (c) => {
        const p = c.row.original;
        return (
          <div className="celda-2">
            <span className="ds-strong ds-nowrap">{p.numero}</span>
            <span className="celda-2__sub">{cuenta(p.lineas.length, "artículo", "artículos")} · {tipoSolicitudBadge(p.tipoSolicitud).label}</span>
          </div>
        );
      },
    },
    {
      id: "obra", header: "Destino", accessorFn: (p) => `${destinoCodigo(p)} ${destinoLabel(p)}`.trim(), meta: { label: "Destino" },
      cell: (c) => { const p = c.row.original; return <div className="celda-2"><span className="ds-nowrap">{destinoCodigo(p)}</span><span className="celda-2__sub" style={{ maxWidth: 220 }} title={destinoLabel(p)}>{destinoLabel(p)}</span></div>; },
    },
    { id: "fecha", header: "Fecha", accessorFn: (p) => p.fecha, meta: { label: "Fecha", date: true }, cell: (c) => <span className="ds-nowrap">{formatDate(c.getValue())}</span> },
    {
      // "Normal" va en texto y no en pastilla: con una pastilla gris en cada fila, las
      // dos que importan (Alta, Urgente) se perdían entre cuarenta iguales.
      id: "prioridad", header: "Prioridad", accessorFn: (p) => PRIORIDAD[p.prioridad] ?? p.prioridad, meta: { label: "Prioridad" },
      cell: (c) => { const p = c.row.original; return p.prioridad === "urgente" ? <Badge tone="red">Urgente</Badge> : p.prioridad === "alta" ? <Badge tone="yellow">Alta</Badge> : <span className="ds-muted">Normal</span>; },
    },
    {
      // CUÁNTO DE LA SOLICITUD YA TIENE ORDEN. La fracción cuenta artículos con orden
      // (no cantidades): "3/7" se lee de una; la barra sí va por cantidades.
      id: "estado", header: "Cobertura", meta: { label: "Cobertura" },
      accessorFn: (p) => coberturaDe(p).label,
      cell: (c) => <Cobertura pedido={c.row.original} />,
    },
    // De acá para abajo, columnas que arrancan OCULTAS (ver `columnVisibilityInicial`):
    // lo dicen el panel o la segunda línea de "Solicitud", pero se pueden prender en
    // "Columnas", filtrar por ellas y el buscador las sigue mirando.
    {
      // Los N.º de orden de compra, para que el buscador encuentre la solicitud por
      // la orden en la que entró (en el panel se ven y se abren).
      id: "ocs", header: "Orden de compra", meta: { label: "Orden de compra" },
      accessorFn: (p) => (ocsPorPedido.get(p.numero) ?? []).map((o) => o.numero).join(" "),
      cell: (c) => <span className="ds-body-sm">{c.getValue() || "—"}</span>,
    },
    { id: "tipo", header: "Tipo", accessorFn: (p) => tipoSolicitudBadge(p.tipoSolicitud).label, meta: { label: "Tipo" }, cell: (c) => { const t = tipoSolicitudBadge(c.row.original.tipoSolicitud); return <Badge tone={t.tone}>{t.label}</Badge>; } },
    {
      // A DÓNDE ENTRA EL MATERIAL, que es otra cosa que PARA QUÉ OBRA es. Lo de almacén
      // lo recibe Bodega y sube el stock; lo de consumo directo se carga contra la
      // obra y el stock no se mueve. Se deriva de la tarea de las líneas.
      id: "entraA", header: "Entra a", meta: { label: "Entra a" },
      accessorFn: (p) => [destinoSolicitudBadge(claseDestinoSolicitud(p)).label, ...almacenesDeSolicitud(p)].join(" "),
      cell: (c) => {
        const p = c.row.original;
        const d = destinoSolicitudBadge(claseDestinoSolicitud(p));
        const almacenes = almacenesDeSolicitud(p);
        return <div className="celda-2" title={d.ayuda}><span>{d.label}</span>{!!almacenes.length && <span className="celda-2__sub">{almacenes.join(" · ")}</span>}</div>;
      },
    },
    // El comentario del ingeniero, sin los encabezados internos que le apila encima
    // el cierre o la devolución (esos se leen en el detalle, con su tarjeta).
    { id: "comentario", header: "Comentario", accessorFn: (p) => comentarioDeSolicitud(p), meta: { label: "Comentario" }, cell: (c) => <div className="ds-body-sm ds-muted ds-truncate" style={{ maxWidth: 220 }} title={c.getValue()}>{c.getValue() || "—"}</div> },
    { id: "solicitante", header: "Solicitante", accessorFn: (p) => p.solicitante, meta: { label: "Solicitante" }, cell: (c) => c.getValue() },
    { id: "lineas", header: "Líneas", accessorFn: (p) => p.lineas.length, meta: { label: "Líneas", num: true }, enableColumnFilter: false, cell: (c) => c.getValue() },
    { id: "entregado", header: "Entregado", accessorFn: (p) => entregadoPct(p), meta: { label: "Entregado" }, enableColumnFilter: false, cell: (c) => { const p = c.row.original; const total = p.lineas.reduce((s, l) => s + l.cantidad, 0); return <div className="row gap-3" style={{ alignItems: "center" }}><QtyRing recibida={recibidoDe(p)} total={total} /><span className="ds-body-sm ds-muted">{entregadoPct(p)}%</span></div>; } },
  ], [recibidoPorLinea, ocsPorPedido]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <ListaConDetalle abierto={!!sel} titulo="Solicitud" tituloModal={sel?.numero ?? ""}
      vacio={{ titulo: "Elegí una solicitud", hint: "Tocá una fila para ver sus artículos y armar la orden sin salir de la lista." }}
      onCerrar={() => setSelId(null)}
      onAbrir={sel ? () => verSolicitud(sel) : undefined}
      // `conNumero`: al lado, el N.º va en el cuerpo; encima, ya es el título del Modal.
      cuerpo={(alLado) => sel && (
        <DetalleSolicitud key={sel.id} pedido={sel} ocs={ocsPorPedido.get(sel.numero) ?? []}
          conNumero={alLado} onAbrirOrden={(id) => router.push(`/proveeduria/ordenes/${id}`)} />
      )}
      pie={sel && <AccionesSolicitud pedido={sel} onVer={() => verSolicitud(sel)} onCrear={() => crearOrden(sel)} />}>
      {/* LA COLA DE TRABAJO y, en la misma fila, lo que se consulta. "Por gestionar"
          es Sin OC + Parciales; "Urgentes" sale de esa misma cola. */}
      <div className="pastillas mt-4" role="group" aria-label="Filtrar solicitudes">
        <FiltroPastilla label="Por gestionar" value={num.format(n.gestionar)} active={filtroVivo === "gestionar"} onClick={() => tocar("gestionar")}
          title="Lo que todavía hay que comprar: sin orden de compra o parcialmente ordenadas" />
        <FiltroPastilla label="Sin OC" value={num.format(n.pendiente)} active={filtroVivo === "pendiente"} onClick={() => tocar("pendiente")}
          title="Sin orden de compra" />
        <FiltroPastilla label="Parciales" value={num.format(n.parcial)} active={filtroVivo === "parcial"} onClick={() => tocar("parcial")}
          title="Parcialmente ordenadas" />
        <FiltroPastilla label="Urgentes" value={num.format(n.urgentes)} punto="var(--ds-color-red-100)" active={filtroVivo === "urgentes"} onClick={() => tocar("urgentes")}
          title="Urgentes que todavía falta ordenar" />
        <FiltroPastilla label="Todas" value={num.format(n.todas)} active={filtroVivo === "todas"} onClick={() => elegirFiltro("todas")} />
        <FiltroPastilla label="100% ordenadas" value={num.format(n.ordenado)} active={filtroVivo === "ordenado"} onClick={() => tocar("ordenado")} />
        {/* Solo si hay: una pastilla en 0 permanente es ruido. */}
        {n.archivadas > 0 && (
          <FiltroPastilla label="Archivadas" value={num.format(n.archivadas)} active={filtroVivo === "archivadas"} onClick={() => tocar("archivadas")} />
        )}
      </div>

      <DataTable data={base} columns={columns} tablaKey="solicitudes-prov" densa filtrosRapidos={["obra", "prioridad"]}
        nombreFilas={["solicitud", "solicitudes"]}
        buscarPlaceholder="Buscar solicitud, material u obra…" getRowId={(p) => p.id}
        onRowClick={(p) => setSelId(p.id)}
        columnVisibilityInicial={{ ocs: false, tipo: false, entraA: false, comentario: false, solicitante: false, lineas: false, entregado: false }}
        vacio={filtroVivo === "archivadas" ? "Todavía no hay solicitudes archivadas." : filtroVivo === "urgentes" ? "No hay urgentes por gestionar." : "No hay solicitudes que coincidan."}
        rowClassName={(p) => [p.estado === "cerrado" ? "dt-row-archivada" : "", p.id === selId ? "is-panel" : ""].filter(Boolean).join(" ")} />
    </ListaConDetalle>
  );
}

// ----------------------------------------------------------------------------
// Cobertura: cuánto de la solicitud ya tiene orden de compra.

function coberturaDe(p: Pedido): { label: string; tone: string; pct: number; conOrden: number; total: number } {
  const vivas = p.lineas.filter((l) => !l.devuelta);
  const conOrden = vivas.filter((l) => l.cantidadOrdenada > 0).length;
  const pct = pedidoOrdenadoPct(p);
  if (p.estado === "cerrado") return { label: "Archivada", tone: "gray", pct, conOrden, total: vivas.length };
  if (pct >= 100) return { label: "Ordenada", tone: "green", pct, conOrden, total: vivas.length };
  if (pct > 0) return { label: "Parcial", tone: "yellow", pct, conOrden, total: vivas.length };
  return { label: "Sin OC", tone: "gray", pct, conOrden, total: vivas.length };
}

function Cobertura({ pedido }: { pedido: Pedido }) {
  const c = coberturaDe(pedido);
  if (c.label !== "Parcial") return <Badge tone={c.tone}>{c.label}</Badge>;
  return (
    <span className="cobertura" title={`${c.conOrden} de ${c.total} artículos ya tienen orden de compra · ${c.pct} % de las cantidades`}>
      <Badge tone="yellow">Parcial · {c.conOrden}/{c.total}</Badge>
      <span className="cobertura__barra" aria-hidden><span style={{ width: `${c.pct}%` }} /></span>
    </span>
  );
}

// ----------------------------------------------------------------------------
// El contenido del panel: lo mismo al lado o encima de la lista.

function DetalleSolicitud({ pedido: p, ocs, conNumero, onAbrirOrden }: {
  pedido: Pedido;
  ocs: { id: string; numero: string }[];
  conNumero: boolean;
  onAbrirOrden: (id: string) => void;
}) {
  const { ordenes } = useStore();
  const [pestana, setPestana] = useState<"articulos" | "actividad">("articulos");
  // Las variantes se piden a BC SOLO de la solicitud abierta, no de toda la lista
  // (son cientos de materiales).
  const variantes = useVariantes(p.lineas.map((l) => l.articuloId));
  const b = pedidoCompraBadge(p);
  const tipo = tipoSolicitudBadge(p.tipoSolicitud);
  const entra = destinoSolicitudBadge(claseDestinoSolicitud(p));
  const almacenes = almacenesDeSolicitud(p);
  const espera = esperaTexto(diasDesde(p.fecha, todayISO()));
  const comentario = comentarioDeSolicitud(p);
  const cerrada = p.estado === "cerrado";
  const devueltas = p.lineas.filter((l) => l.devuelta).length;
  const sinVariante = cerrada ? 0 : p.lineas.filter((l) => pedidoLineaPendiente(l) > 0 && variantes.falta(l.articuloId, l.variantCode)).length;
  const pendientes = cerrada ? 0 : p.lineas.filter((l) => pedidoLineaPendiente(l) > 0).length;

  // LA ACTIVIDAD se arma con lo que la solicitud ya trae (cuándo se pidió, en qué
  // órdenes entró y cuándo, si se devolvió), sin pedir la bitácora: es un resumen de
  // un vistazo; el historial completo está en la solicitud.
  const eventos = useMemo(() => {
    const ev: { fecha: string; texto: React.ReactNode; quien?: string; tono?: "pendiente" | "mal" }[] = [
      { fecha: p.fecha, texto: "Solicitud enviada", quien: p.solicitante },
    ];
    for (const o of ocs) {
      const orden = ordenes.find((x) => x.id === o.id);
      ev.push({
        fecha: orden?.fecha ?? p.fecha,
        texto: <>Entró en la orden <button type="button" className="link-btn" onClick={() => onAbrirOrden(o.id)}>{orden ? numeroOrden(orden) : o.numero}</button></>,
        quien: orden?.creadoPor,
      });
    }
    if (p.devolucion) ev.push({ fecha: p.devolucion.fecha, texto: `Devuelta al ingeniero${p.devolucion.motivo ? `: ${p.devolucion.motivo}` : ""}`, quien: p.devolucion.usuario, tono: "mal" });
    ev.sort((a, c) => (a.fecha || "").localeCompare(c.fecha || ""));
    if (!cerrada && pendientes > 0) ev.push({ fecha: "", texto: `Falta ordenar ${cuenta(pendientes, "artículo", "artículos")}`, tono: "pendiente" });
    if (cerrada) ev.push({ fecha: "", texto: "Archivada: lo que faltaba se dio de baja" });
    return ev;
  }, [p, ocs, ordenes, cerrada, pendientes, onAbrirOrden]);

  return (
    <div className="det">
      <div className="det__num">
        {conNumero && <h2>{p.numero}</h2>}
        <Badge tone={b.tone}>{b.label}</Badge>
        {p.prioridad === "urgente" && <Badge tone="red">Urgente</Badge>}
        {p.prioridad === "alta" && <Badge tone="yellow">Alta</Badge>}
      </div>
      <p className="det__sub">{tipo.label} · {cuenta(p.lineas.length, "artículo", "artículos")}</p>

      <dl className="det__datos">
        <dt>Solicitado por</dt><dd>{p.solicitante || "—"}</dd>
        <dt>Fecha</dt><dd>{formatDate(p.fecha)}{espera && <span className="ds-muted"> · {espera}</span>}</dd>
        <dt>Destino</dt><dd>{destinoCodigo(p)}{destinoLabel(p) && <span className="ds-muted"> · {destinoLabel(p)}</span>}</dd>
        <dt>Recepción</dt><dd title={entra.ayuda}>{entra.label}{!!almacenes.length && <span className="ds-muted"> · {almacenes.join(" · ")}</span>}</dd>
      </dl>

      {/* Avisos solo cuando cambian lo que se puede hacer con la solicitud. */}
      {cerrada && (
        <Aviso titulo="Archivada">Lo que faltaba por ordenar se dio de baja: ya no se compra.</Aviso>
      )}
      {devueltas > 0 && (
        <Aviso tono="yellow" titulo={`${cuenta(devueltas, "línea devuelta", "líneas devueltas")} al ingeniero`}>
          No se pueden ordenar hasta que {p.solicitante || "quien la pidió"} las corrija.
        </Aviso>
      )}
      {sinVariante > 0 && (
        <Aviso tono="yellow" titulo={cuenta(sinVariante, "línea sin variante", "líneas sin variante")}>
          El material tiene varias variantes en Business Central y la solicitud no dice cuál. Elegila al armar la orden.
        </Aviso>
      )}

      <div className="det__tabs" role="tablist" aria-label="Detalle">
        <button type="button" role="tab" aria-selected={pestana === "articulos"} className={`det__tab${pestana === "articulos" ? " is-active" : ""}`} onClick={() => setPestana("articulos")}>
          Artículos <span className="tab-compras__n">{p.lineas.length}</span>
        </button>
        <button type="button" role="tab" aria-selected={pestana === "actividad"} className={`det__tab${pestana === "actividad" ? " is-active" : ""}`} onClick={() => setPestana("actividad")}>
          Actividad
        </button>
      </div>

      {pestana === "articulos" ? (
        <>
          <div className="det__tabla" role="table" aria-label="Artículos de la solicitud">
            <div className="det__fila det__fila--head" role="row"><span role="columnheader">Material</span><span role="columnheader">Pendiente</span></div>
            {p.lineas.map((l) => {
              const pend = cerrada ? 0 : pedidoLineaPendiente(l);
              const variante = l.variantCode ? variantes.etiqueta(l.articuloId, l.variantCode) : "";
              // Lo que dice la línea cuando ya no hay nada que ordenar de ella.
              const yaNo = l.devuelta ? <span className="ds-pending-text">Devuelta</span>
                : cerrada && l.cantidadOrdenada < l.cantidad ? "Dada de baja"
                : "Ordenada";
              return (
                <div key={l.id} role="row" className={`det__fila${pend <= 0 ? " is-apagada" : ""}`}>
                  <div className="det__desc" role="cell">
                    <div className="det__nombre">{l.descripcion}</div>
                    <div className="det__codigo">
                      {[l.articuloId, variante].filter(Boolean).join(" · ")}
                      {!l.variantCode && pend > 0 && variantes.falta(l.articuloId, l.variantCode) && <> · <span className="ds-pending-text">Sin variante</span></>}
                    </div>
                  </div>
                  <div className="det__der" role="cell">
                    {pend > 0
                      ? <>{num.format(pend)} <span className="ds-muted">{l.unidad}</span>{pend < l.cantidad && <small>de {num.format(l.cantidad)}</small>}</>
                      : <small>{yaNo}</small>}
                  </div>
                </div>
              );
            })}
          </div>
          <p className="det__pista">
            {cerrada ? "La solicitud está archivada."
              : pendientes ? `${cuenta(pendientes, "artículo pendiente", "artículos pendientes")} de ordenar.`
              : "Todo ya tiene orden de compra."}
          </p>
          {comentario && (
            <>
              <h3 className="det__h">Observaciones</h3>
              <p className="det__nota">{comentario}</p>
            </>
          )}
        </>
      ) : (
        <ol className="det__actividad">
          {eventos.map((e, i) => (
            <li key={i} className="det__evento">
              <span className={`det__evento-punto${e.tono ? ` is-${e.tono}` : ""}`} aria-hidden />
              <div>
                <div>{e.texto}</div>
                {(e.fecha || e.quien) && <div className="det__evento-cuando">{[e.fecha ? formatDate(e.fecha) : "", e.quien].filter(Boolean).join(" · ")}</div>}
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function Aviso({ tono, titulo, children }: { tono?: "red" | "yellow" | "green"; titulo: string; children: React.ReactNode }) {
  return (
    <div className={`ds-callout${tono ? ` ds-callout--${tono}` : ""}`}>
      <span className="ds-callout__icon"><IconWarning size={18} /></span>
      <div><div className="ds-callout__title">{titulo}</div><div className="ds-callout__body">{children}</div></div>
    </div>
  );
}

function AccionesSolicitud({ pedido: p, onVer, onCrear }: { pedido: Pedido; onVer: () => void; onCrear: () => void }) {
  const hayPendiente = p.estado !== "cerrado" && p.lineas.some((l) => pedidoLineaPendiente(l) > 0);
  return (
    <>
      <Button variant="white" size="xs" onClick={onVer}>Ver solicitud</Button>
      <Button size="xs" onClick={onCrear} disabled={!hayPendiente}
        title={hayPendiente ? "Arma una orden con todo lo que le falta por ordenar" : "No le queda nada por ordenar"}>
        Crear orden →
      </Button>
    </>
  );
}
