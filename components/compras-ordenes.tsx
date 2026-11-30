"use client";

import { useCallback, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, FiltroChip, ProgressBar, Tile } from "@/components/ui";
import { OrdenesLista } from "@/components/ordenes-lista";
import { ListaConDetalle } from "@/components/lista-con-detalle";
import { DestinoOrden } from "@/components/destino-linea";
import { badgePrioridad } from "@/components/prioridad";
import { IconWarning } from "@/components/icons";
import { useStore } from "@/lib/store";
import { useFiltroPantalla } from "@/lib/use-filtro-pantalla";
import { useVariantes } from "@/lib/use-variantes";
import { codigoDeItem } from "@/lib/unidad";
import { esLineaRecibible, etiquetaTipoLinea, formatDate, formatDateTime, isoLocal, money, num, numeroOrden, ordenAvance, ordenBadgeDe, ordenCorregidaPorIngeniero, ordenEsDirecta, ordenEsperaCorreccion, ordenIva, ordenLineaImporte, ordenPedidos, ordenSubtotal, ordenTotalConIva, proveedorLabel, tieneBc, todayISO } from "@/lib/helpers";
import { FILTROS_ORDENES, conteoOrdenes, filtrarOrdenes, ordenSinMandar, type FiltroOrdenes } from "@/lib/compras-ordenes";
import { diasDesde, esperaTexto } from "@/lib/compras-solicitudes";
import { vaAlProveedor } from "@/lib/envio-proveedor";
import type { Orden } from "@/lib/types";

// La pestaña "Órdenes" de Compras: las órdenes de Proveeduría, con el mismo armazón
// que Solicitudes (components/lista-con-detalle.tsx). Tocar una fila la abre en el
// panel de la derecha —líneas, totales, a dónde entra, facturas de BC— sin salir de
// la lista; desde ahí se abre la orden completa o se baja el PDF para el proveedor.
//
// Arriba, cuatro tarjetas con lo que le toca mover a Proveeduría (Por atender,
// Abiertas, Rechazadas, Sin mandar al proveedor); debajo, pastillas con el resto.
// Son UN solo filtro: ver lib/compras-ordenes.ts.
//
// A diferencia de Solicitudes, arranca en "Todas": esta lista también es donde se
// BUSCA cualquier orden (por N.º, proveedor, factura), y un filtro puesto de entrada
// hacía que la búsqueda no encontrara las que quedaban fuera.

export function ComprasOrdenes() {
  const { ordenes, pedidos } = useStore();
  const router = useRouter();
  // El filtro elegido se recuerda por sesión, y vence como los otros: uno del viernes
  // no puede seguir puesto el lunes (ver `use-filtro-pantalla`).
  const [filtro, elegirFiltro, setFiltro] = useFiltroPantalla<FiltroOrdenes>(
    "adelante_oc_kpi_ordenes-prov", "todas", (v) => (FILTROS_ORDENES as string[]).includes(v));

  // Tocar una tarjeta o pastilla NO se guarda, a propósito. La lista va con
  // `key={filtro}`: si el filtro se restaurara en un efecto, la pantalla montaría
  // primero en "todas" —pintando las cientos de órdenes de corrido— y al cambiar el key
  // remontaría en el guardado. Ese primer montaje desechado se come la marca de la
  // fila, y volver de una orden dejaba de devolverte a la fila donde ibas. Guardar el
  // filtro acá pide antes sacarle el key a la lista, y eso es otro trabajo. (Por lo
  // mismo, la PESTAÑA de Compras se lee de la URL en el render y no en un efecto.)
  // Tocar la tarjeta que ya está elegida la suelta y vuelve a "Todas".
  const tocar = (f: FiltroOrdenes) => setFiltro(filtro === f && f !== "todas" ? "todas" : f);

  const n = useMemo(() => conteoOrdenes(ordenes), [ordenes]);
  const lista = useMemo(() => filtrarOrdenes(ordenes, filtro), [ordenes, filtro]);
  const etiqueta: Record<FiltroOrdenes, string> = {
    todas: "Todas las órdenes",
    atender: "Lo que te toca mover: abiertas, rechazadas, corregidas por el ingeniero y aprobadas sin mandar al proveedor",
    abierto: "Órdenes abiertas (borrador)",
    espera: "Órdenes esperando la corrección del ingeniero",
    corregida: "Órdenes que el ingeniero ya corrigió (lanzarlas, o enviarlas a aprobación si nunca se aprobaron)",
    sin_enviar: "Aprobadas y lanzadas en Business Central que todavía no se le mandaron al proveedor",
    pendiente_aprobacion: "Órdenes pendientes de aprobación (ya están en Business Central, esperando que Aprobación las lance)",
    rechazado: "Órdenes rechazadas (corregir y reenviar)",
    lanzado: "Órdenes lanzadas",
    completado: "Órdenes completadas",
  };

  const [selId, setSelId] = useState<string | null>(null);
  // Se busca en TODAS y no en las filtradas: si el auto-refresh la cambia de cubeta
  // (Aprobación la lanzó), el panel no se cierra solo en la cara.
  const sel = selId ? ordenes.find((o) => o.id === selId) ?? null : null;
  // El N.º de solicitud abre esa solicitud (el enlace va en los dos sentidos: desde
  // Solicitudes se abre la orden, y desde acá la solicitud). Estable entre renders:
  // la lista arma sus columnas con él y elegir una fila no debe rearmarlas.
  const pedidoHref = useCallback((numero: string) => {
    const p = pedidos.find((x) => x.numero === numero);
    return p ? `/proveeduria/solicitudes/${p.id}` : null;
  }, [pedidos]);

  return (
    <ListaConDetalle abierto={!!sel} rotulo="Detalle de orden" tituloModal={sel ? numeroOrden(sel) : ""}
      vacio={{ titulo: "Elegí una orden", hint: "Tocá una fila para ver sus líneas, totales y facturas sin salir de la lista." }}
      onCerrar={() => setSelId(null)}
      cuerpo={(alLado) => sel && <DetalleOrden orden={sel} conNumero={alLado} pedidoHref={pedidoHref} />}
      pie={sel && <AccionesOrden orden={sel} onVer={() => router.push(`/proveeduria/ordenes/${sel.id}`)} />}>
      {/* LO QUE LE TOCA A PROVEEDURÍA. "Por atender" suma las de al lado más las
          corregidas por el ingeniero (que tienen su pastilla cuando hay). */}
      <div className="tiles" role="group" aria-label="Filtrar órdenes">
        <Tile value={num.format(n.atender)} label="Por atender" accent="var(--ds-text)" onClick={() => tocar("atender")} active={filtro === "atender"} />
        <Tile value={num.format(n.abierto)} label="Abiertas (borrador)" accent="var(--ds-color-gray-300)" onClick={() => tocar("abierto")} active={filtro === "abierto"} />
        <Tile value={num.format(n.rechazado)} label="Rechazadas" accent="var(--ds-color-red-100)" onClick={() => tocar("rechazado")} active={filtro === "rechazado"} />
        <Tile value={num.format(n.sin_enviar)} label="Sin mandar al proveedor" accent="var(--ds-color-yellow)" onClick={() => tocar("sin_enviar")} active={filtro === "sin_enviar"} />
      </div>

      <div className="filtros" role="group" aria-label="Consultar">
        <FiltroChip value={num.format(n.todas)} label="Todas" onClick={() => setFiltro("todas")} active={filtro === "todas"} />
        {/* Solo si hay: una pastilla en 0 permanente es ruido. */}
        {n.corregida > 0 && (
          <FiltroChip value={num.format(n.corregida)} label="Corregidas por el ingeniero" accent="var(--ds-color-green-100)" onClick={() => tocar("corregida")} active={filtro === "corregida"} />
        )}
        <FiltroChip value={num.format(n.pendiente_aprobacion)} label="Pendientes de aprobación" accent="var(--ds-color-yellow)" onClick={() => tocar("pendiente_aprobacion")} active={filtro === "pendiente_aprobacion"} />
        {n.espera > 0 && (
          <FiltroChip value={num.format(n.espera)} label="Esperando corrección" accent="var(--ds-color-yellow)" onClick={() => tocar("espera")} active={filtro === "espera"} />
        )}
        <FiltroChip value={num.format(n.lanzado)} label="Lanzadas" accent="var(--ds-color-green-100)" onClick={() => tocar("lanzado")} active={filtro === "lanzado"} />
        <FiltroChip value={num.format(n.completado)} label="Completadas" accent="var(--ds-color-green-200)" onClick={() => tocar("completado")} active={filtro === "completado"} />
      </div>

      <div className="row row--between mt-4" style={{ marginBottom: 12, alignItems: "baseline", gap: "var(--ds-space-4)" }}>
        <span className="ds-label ds-muted">{etiqueta[filtro]}</span>
        {filtro !== "todas" && <button type="button" className="link-btn ds-nowrap" onClick={() => elegirFiltro("todas")}>Ver todas</button>}
      </div>

      {/* `conEnvioProveedor`: la columna "Al proveedor" (bajar el PDF + marcar que
          ya salió) es de Proveeduría; Bodega ve estas mismas listas y ahí no va.
          `compacta` + `onSeleccionar`: cinco columnas y tocar la fila la abre en el
          panel de al lado en vez de ir al detalle. */}
      <OrdenesLista key={filtro} ordenes={lista} filtroMias conEnvioProveedor deCorrido compacta
        hrefDetalle={(id) => `/proveeduria/ordenes/${id}`} pedidoHref={pedidoHref}
        seleccionadaId={selId} onSeleccionar={(o) => setSelId(o.id)}
        vacio="No hay órdenes en esta categoría." />
    </ListaConDetalle>
  );
}

// ----------------------------------------------------------------------------
// El contenido del panel: lo mismo al lado o encima de la lista.

function DetalleOrden({ orden: o, conNumero, pedidoHref }: {
  orden: Orden;
  conNumero: boolean;
  pedidoHref: (numero: string) => string | null;
}) {
  const { proveedores, recepciones } = useStore();
  const router = useRouter();
  // Las variantes se piden a BC SOLO de la orden abierta, no de toda la lista.
  const variantes = useVariantes(o.lineas.map((l) => l.articuloId));
  const b = ordenBadgeDe(o);
  const prio = badgePrioridad(o.prioridad);
  const peds = ordenPedidos(o);
  const espera = ordenEsperaCorreccion(o);
  const corregida = ordenCorregidaPorIngeniero(o);
  const abierta = o.estado === "abierto" && !espera && !corregida;
  const env = o.envioProveedor;
  const av = ordenAvance(o);
  const moneda = o.currencyCode;
  // Las facturas que quedaron registradas en BC con esta orden. Se recibe y se factura
  // por partes, así que puede haber varias; de cada una van los dos números: el de BC
  // y el del papel del proveedor.
  const facturas = useMemo(() => {
    const out: { bc: string; prov: string; url?: string }[] = [];
    for (const r of recepciones) {
      const bc = r.bcFacturaNo?.trim();
      if (r.ordenId !== o.id || !bc || out.some((x) => x.bc === bc)) continue;
      out.push({ bc, prov: (r.numeroFactura ?? "").trim(), url: r.bcFacturaUrl });
    }
    return out;
  }, [recepciones, o.id]);
  const motivo = (o.motivoRechazo || o.notas || "").trim();

  return (
    <>
      <div className="row gap-3 wrap" style={{ alignItems: "center" }}>
        {conNumero && <h2 className="ds-subtitle-lg">{numeroOrden(o)}</h2>}
        <Badge tone={b.tone}>{b.label}</Badge>
        {prio && <Badge tone={prio.tone}>{prio.label}</Badge>}
      </div>
      <p className="ld-panel__sub ds-strong">{proveedorLabel(o, proveedores)}</p>

      <dl className="rev-datos ld-panel__datos">
        <dt>Fecha</dt>
        <dd>{formatDate(o.fecha)}<span className="rev-datos__nota ds-muted"> · {esperaTexto(diasDesde(o.fecha, todayISO()))}</span></dd>
        {o.aprobacion && (<>
          <dt>Aprobada</dt>
          <dd>{formatDate(isoLocal(o.aprobacion.fecha))}{o.aprobacion.usuario && <span className="rev-datos__nota ds-muted"> · {o.aprobacion.usuario}</span>}</dd>
        </>)}
        {o.creadoPor && (<><dt>Creada por</dt><dd>{o.creadoPor}</dd></>)}
        <dt>Destino</dt>
        <dd><DestinoOrden orden={o} inline />{!o.lineas.length && <span className="ds-muted">—</span>}</dd>
        <dt>Solicitudes</dt>
        <dd>
          {peds.length ? (
            <span className="row gap-2 wrap">
              {peds.map((numero) => {
                const href = pedidoHref(numero);
                return href
                  ? <button key={numero} type="button" className="chip-link" title={`Abrir la solicitud ${numero}`} onClick={() => router.push(href)}>{numero}<span className="chip-link__ir" aria-hidden>↗</span></button>
                  : <Badge key={numero} tone="gray">{numero}</Badge>;
              })}
            </span>
          ) : ordenEsDirecta(o) && !espera ? "Compra directa" : <span className="ds-muted">—</span>}
        </dd>
        {vaAlProveedor(o) && (<>
          <dt>Al proveedor</dt>
          <dd>{env
            ? <>Enviada <span className="rev-datos__nota ds-muted">· {formatDateTime(env.fecha)}{env.usuario ? ` · ${env.usuario}` : ""}</span></>
            : <span className="ds-pending-text">Sin enviar</span>}</dd>
        </>)}
        {vaAlProveedor(o) && av.total > 0 && (<><dt>Recibido</dt><dd><ProgressBar compact value={av.recibida} total={av.total} /></dd></>)}
      </dl>

      {/* Avisos solo cuando dicen de quién es la próxima jugada. */}
      {o.estado === "rechazado" && (
        <Aviso tono="red" titulo="Rechazada por Aprobación">
          {motivo ? <>Motivo: {motivo}. </> : null}Corregila y volvé a enviarla a aprobación.
        </Aviso>
      )}
      {espera && (
        <Aviso tono="yellow" titulo="Esperando la corrección del ingeniero">
          Todo el material volvió al ingeniero. No hay nada que hacer hasta que lo devuelva corregido.
        </Aviso>
      )}
      {corregida && (
        <Aviso tono="green" titulo="Corregida por el ingeniero">
          Ya está lista: si estaba aprobada se lanza de una vez; si no, enviala a aprobación.
        </Aviso>
      )}
      {abierta && (
        <Aviso titulo="Falta enviarla a aprobación">
          {tieneBc(o) ? "Está abierta en Business Central." : "Todavía no existe en Business Central: el pedido se crea al enviarla."}
        </Aviso>
      )}
      {ordenSinMandar(o) && (
        <Aviso tono="yellow" titulo="Sin mandar al proveedor">
          Está aprobada en Business Central y el proveedor todavía no la tiene. Al bajar el PDF queda marcada como enviada.
        </Aviso>
      )}

      <h3 className="ld-panel__h">Líneas <span className="tab-compras__n">{o.lineas.length}</span></h3>
      {o.lineas.length === 0 ? (
        <p className="ds-muted ds-body-sm">Sin líneas: el material volvió al ingeniero para que lo corrija.</p>
      ) : (
        <ul className="ld-lineas" aria-label="Líneas de la orden">
          {o.lineas.map((l) => {
            const recibible = esLineaRecibible(l);
            // El CÓDIGO pelado (el guardado puede traer la variante pegada, que BC no
            // conoce). El cargo no tiene: es el flete, no material.
            const codigo = recibible ? codigoDeItem(l.articuloId ?? "") : "";
            const variante = l.variantCode ? variantes.etiqueta(l.articuloId, l.variantCode) : "";
            // El recibido solo cuando dice algo: en una orden sin recibir, "faltan"
            // en cada línea es ruido.
            const rec = recibible ? Math.min(l.cantidadRecibida, l.cantidad) : 0;
            const estado = !recibible || rec <= 0 ? null
              : rec >= l.cantidad ? "Recibida"
              : <span className="ds-pending-text">Recibido {num.format(rec)} de {num.format(l.cantidad)}</span>;
            return (
              <li key={l.id} className="ld-lineas__fila">
                <div className="ld-lineas__desc">
                  <div className="ld-lineas__nombre">{l.descripcion}</div>
                  <div className="ld-lineas__sub">
                    {l.tipo !== "articulo" && <Badge tone={l.tipo === "cargo" ? "yellow" : "green"}>{etiquetaTipoLinea(l.tipo)}</Badge>}
                    {[codigo, variante].filter(Boolean).join(" · ")}
                    {estado && <>{(codigo || variante) && " · "}{estado}</>}
                  </div>
                </div>
                <div className="ld-lineas__der">
                  <div className="ld-lineas__cant"><span className="ds-strong">{num.format(l.cantidad)}</span><span className="ds-muted ds-body-sm">{l.unidad}</span></div>
                  <div className="ld-lineas__importe">{money(ordenLineaImporte(l), moneda)}</div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <dl className="ld-panel__totales">
        <dt>Total sin IVA</dt><dd>{money(ordenSubtotal(o), moneda)}</dd>
        <dt>IVA</dt><dd>{money(ordenIva(o), moneda)}</dd>
        <dt className="is-total">Total con IVA</dt><dd className="is-total">{money(ordenTotalConIva(o), moneda)}</dd>
      </dl>

      {facturas.length > 0 && (
        <>
          <h3 className="ld-panel__h">Facturas en Business Central <span className="tab-compras__n">{facturas.length}</span></h3>
          <ul className="ld-lineas">
            {facturas.map((f) => (
              <li key={f.bc} className="ld-lineas__fila">
                {f.url
                  // En su propia pestaña: BC abre aparte y no se pierde la lista.
                  ? <a className="chip-link" href={f.url} target="_blank" rel="noopener noreferrer" title={`Abrir la factura ${f.bc} en Business Central`}>{f.bc}<span className="chip-link__ir" aria-hidden>↗</span></a>
                  : <span className="ds-strong" style={{ userSelect: "all" }}>{f.bc}</span>}
                {f.prov && <span className="ds-muted ds-body-sm" style={{ userSelect: "all" }} title="El N.º del papel del proveedor, no el de BC">Factura {f.prov}</span>}
              </li>
            ))}
          </ul>
        </>
      )}

      {o.observaciones?.trim() && (
        <>
          <h3 className="ld-panel__h">Observaciones para el proveedor</h3>
          <p className="ld-panel__nota">{o.observaciones}</p>
        </>
      )}
      {o.notaInterna?.trim() && (
        <>
          <h3 className="ld-panel__h">Comentario para el aprobador</h3>
          <p className="ld-panel__nota">{o.notaInterna}</p>
        </>
      )}
    </>
  );
}

function Aviso({ tono, titulo, children }: { tono?: "red" | "yellow" | "green"; titulo: string; children: React.ReactNode }) {
  return (
    <div className={`ds-callout${tono ? ` ds-callout--${tono}` : ""} mt-4`}>
      <span className="ds-callout__icon"><IconWarning size={18} /></span>
      <div><div className="ds-callout__title">{titulo}</div><div className="ds-callout__body">{children}</div></div>
    </div>
  );
}

function AccionesOrden({ orden: o, onVer }: { orden: Orden; onVer: () => void }) {
  const { recargar } = useStore();
  // Antes de que Aprobación la lance no hay nada que mandarle al proveedor: lo que se
  // hace con ella (enviar a aprobación, corregir, reenviar) se hace en la orden.
  if (!vaAlProveedor(o)) return <Button onClick={onVer}>Abrir la orden →</Button>;
  return (
    <>
      <Button variant="white" onClick={onVer}>Ver orden</Button>
      {/* El mismo PDF de la columna "Al proveedor": bajarlo la marca como enviada. La
          marca la deja el servidor al generarlo; el empujón a `recargar` es para que
          el panel y la lista se enteren sin esperar el refresco. */}
      <a className="ds-btn ds-btn--green" href={`/api/ordenes/${o.id}/pdf`} download
        title={`Bajar el PDF de ${numeroOrden(o)} para el proveedor · queda marcada como enviada`}
        onClick={() => window.setTimeout(() => { void recargar(); }, 1200)}>
        Bajar PDF
      </a>
    </>
  );
}
