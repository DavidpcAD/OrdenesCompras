"use client";

import { useCallback, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, FiltroPastilla, useToast } from "@/components/ui";
import { OrdenesLista } from "@/components/ordenes-lista";
import { ListaConDetalle } from "@/components/lista-con-detalle";
import { DestinoOrden } from "@/components/destino-linea";
import { badgePrioridad } from "@/components/prioridad";
import { IconDescargar, IconWarning } from "@/components/icons";
import { useStore } from "@/lib/store";
import { useFiltroPantalla } from "@/lib/use-filtro-pantalla";
import { useVariantes } from "@/lib/use-variantes";
import { codigoDeItem } from "@/lib/unidad";
import { esLineaRecibible, etiquetaTipoLinea, formatDate, formatDateTime, isoLocal, money, num, numeroOrden, ordenAvance, ordenBadgeDe, ordenCorregidaPorIngeniero, ordenEsDirecta, ordenEsperaCorreccion, ordenIva, ordenLineaImporte, ordenPedidos, ordenSubtotal, ordenTotalConIva, proveedorLabel, tieneBc, todayISO } from "@/lib/helpers";
import { conteoOrdenes, filtrarOrdenes, ordenSinMandar, type FiltroOrdenes } from "@/lib/compras-ordenes";
import { diasDesde, esperaTexto } from "@/lib/compras-solicitudes";
import { vaAlProveedor } from "@/lib/envio-proveedor";
import type { Orden } from "@/lib/types";

// La pestaña "Órdenes" de Compras, con el mismo armazón que Solicitudes
// (components/lista-con-detalle.tsx): tocar una fila abre la orden en el panel de la
// derecha —aviso de qué falta, datos, recepción, líneas, totales y actividad— y
// desde ahí se baja el PDF o se abre la orden completa.
//
// Arriba, dos renglones de pastillas: lo que le toca mover a Proveeduría (Por
// atender, Borradores, Rechazadas, Por enviar) más Todas; abajo, lo que espera a otra
// persona. Son UN solo filtro: ver lib/compras-ordenes.ts. Lanzadas y Completadas se
// filtran desde "Estado" en la barra de la tabla.
//
// A diferencia de Solicitudes, arranca en "Todas": esta lista también es donde se
// BUSCA cualquier orden (por N.º, proveedor, factura), y un filtro puesto de entrada
// hacía que la búsqueda no encontrara las que quedaban fuera.

// Los filtros que tienen pastilla. Uno guardado que ya no la tiene (Lanzadas,
// Completadas, de antes) dejaría la tabla filtrada sin nada encendido que lo diga:
// se descarta y la pestaña abre en "Todas".
const CON_PASTILLA: FiltroOrdenes[] = ["todas", "atender", "abierto", "rechazado", "sin_enviar", "pendiente_aprobacion", "espera", "corregida"];

export function ComprasOrdenes() {
  const { ordenes, pedidos } = useStore();
  const router = useRouter();
  // El filtro elegido se recuerda por sesión, y vence como los otros: uno del viernes
  // no puede seguir puesto el lunes (ver `use-filtro-pantalla`).
  const [filtro, , setFiltro] = useFiltroPantalla<FiltroOrdenes>(
    "adelante_oc_kpi_ordenes-prov", "todas", (v) => (CON_PASTILLA as string[]).includes(v));

  // Tocar una pastilla NO se guarda, a propósito. La lista va con `key={filtro}`: si el
  // filtro se restaurara en un efecto, la pantalla montaría primero en "todas"
  // —pintando cientos de órdenes de corrido— y al cambiar el key remontaría en el
  // guardado. Ese primer montaje desechado se come la marca de la fila, y volver de una
  // orden dejaba de devolverte a la fila donde ibas. (Por lo mismo, la PESTAÑA de
  // Compras se lee de la URL en el render y no en un efecto.) Tocar la que ya está
  // elegida la suelta y vuelve a "Todas".
  const tocar = (f: FiltroOrdenes) => setFiltro(filtro === f && f !== "todas" ? "todas" : f);

  const n = useMemo(() => conteoOrdenes(ordenes), [ordenes]);
  const lista = useMemo(() => filtrarOrdenes(ordenes, filtro), [ordenes, filtro]);

  const [selId, setSelId] = useState<string | null>(null);
  // Se busca en TODAS y no en las filtradas: si el auto-refresh la cambia de cubeta
  // (Aprobación la lanzó), el panel no se cierra solo en la cara.
  const sel = selId ? ordenes.find((o) => o.id === selId) ?? null : null;
  // El N.º de solicitud abre esa solicitud. Estable entre renders: la lista arma sus
  // columnas con él y elegir una fila no debe rearmarlas.
  const pedidoHref = useCallback((numero: string) => {
    const p = pedidos.find((x) => x.numero === numero);
    return p ? `/proveeduria/solicitudes/${p.id}` : null;
  }, [pedidos]);
  const verOrden = (o: Orden) => router.push(`/proveeduria/ordenes/${o.id}`);

  // Lo que espera a otra persona: el segundo renglón, sin caja. Va DENTRO de la lista
  // para compartir renglón con "Solo mis órdenes".
  const secundarias = (
    <>
      <FiltroPastilla suave label="Pendientes de aprobación" value={num.format(n.pendiente_aprobacion)} punto="var(--ds-color-yellow)"
        active={filtro === "pendiente_aprobacion"} onClick={() => tocar("pendiente_aprobacion")}
        title="Ya están en Business Central, esperando que Aprobación las lance" />
      {/* Solo si hay: una pastilla en 0 permanente es ruido. */}
      {n.espera > 0 && (
        <FiltroPastilla suave label="Esperando corrección" value={num.format(n.espera)} punto="var(--ds-color-yellow)"
          active={filtro === "espera"} onClick={() => tocar("espera")}
          title="Todo el material volvió al ingeniero: no hay nada que hacer hasta que lo devuelva" />
      )}
      {n.corregida > 0 && (
        <FiltroPastilla suave label="Corregidas por el ingeniero" value={num.format(n.corregida)} punto="var(--ds-color-green-100)"
          active={filtro === "corregida"} onClick={() => tocar("corregida")}
          title="Volvieron corregidas: lanzarlas, o enviarlas a aprobación si nunca se aprobaron" />
      )}
    </>
  );

  return (
    <ListaConDetalle abierto={!!sel} titulo="Orden de compra" tituloModal={sel ? numeroOrden(sel) : ""}
      vacio={{ titulo: "Elegí una orden", hint: "Tocá una fila para ver sus líneas, totales y facturas sin salir de la lista." }}
      onCerrar={() => setSelId(null)}
      onAbrir={sel ? () => verOrden(sel) : undefined}
      cuerpo={(alLado) => sel && <DetalleOrden key={sel.id} orden={sel} conNumero={alLado} pedidoHref={pedidoHref} />}
      pie={sel && <AccionesOrden orden={sel} onVer={() => verOrden(sel)} />}>
      {/* LO QUE LE TOCA A PROVEEDURÍA. "Por atender" suma las otras tres más las
          corregidas por el ingeniero. */}
      <div className="pastillas mt-4" role="group" aria-label="Filtrar órdenes">
        <FiltroPastilla label="Por atender" value={num.format(n.atender)} active={filtro === "atender"} onClick={() => tocar("atender")}
          title="Borradores, rechazadas, corregidas por el ingeniero y aprobadas sin mandar al proveedor" />
        <FiltroPastilla label="Borradores" value={num.format(n.abierto)} active={filtro === "abierto"} onClick={() => tocar("abierto")}
          title="Abiertas: armadas acá, sin enviar a aprobación" />
        <FiltroPastilla label="Rechazadas" value={num.format(n.rechazado)} punto={n.rechazado ? "var(--ds-color-red-100)" : undefined}
          active={filtro === "rechazado"} onClick={() => tocar("rechazado")} title="Aprobación las devolvió: corregir y reenviar" />
        <FiltroPastilla label="Por enviar" value={num.format(n.sin_enviar)} active={filtro === "sin_enviar"} onClick={() => tocar("sin_enviar")}
          title="Aprobadas y lanzadas en Business Central que todavía no se le mandaron al proveedor" />
        <FiltroPastilla label="Todas" value={num.format(n.todas)} active={filtro === "todas"} onClick={() => setFiltro("todas")} />
      </div>

      {/* `conEnvioProveedor`: la columna "Envío" (marcar que ya salió) es de
          Proveeduría; Bodega ve estas mismas listas y ahí no va. `compacta` +
          `onSeleccionar`: tabla densa de cinco columnas, y tocar la fila la abre en el
          panel de al lado en vez de ir al detalle. */}
      <div className="mt-2">
        <OrdenesLista key={filtro} ordenes={lista} filtroMias conEnvioProveedor deCorrido compacta
          controlesAntes={secundarias}
          hrefDetalle={(id) => `/proveeduria/ordenes/${id}`} pedidoHref={pedidoHref}
          seleccionadaId={selId} onSeleccionar={(o) => setSelId(o.id)}
          vacio="No hay órdenes en esta categoría." />
      </div>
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
  const pct = av.total > 0 ? Math.round(Math.min(100, (av.recibida / av.total) * 100)) : 0;
  const moneda = o.currencyCode;
  const motivo = (o.motivoRechazo || o.notas || "").trim();
  // Las recepciones de esta orden (se recibe y se factura por partes).
  const recs = useMemo(() => recepciones.filter((r) => r.ordenId === o.id)
    .sort((a, c) => (a.fechaRecepcion || "").localeCompare(c.fechaRecepcion || "")), [recepciones, o.id]);

  // LA ACTIVIDAD se arma con lo que la orden ya trae (creada, aprobada, enviada,
  // recibida), sin pedir la bitácora: es un resumen de un vistazo; el historial
  // completo está en la orden. Lo que falta va al final, en amarillo.
  const eventos: { cuando?: string; texto: React.ReactNode; tono?: "pendiente" | "mal" }[] = [];
  eventos.push({ cuando: [formatDate(o.fecha), o.creadoPor].filter(Boolean).join(" · "), texto: "Orden creada" });
  if (o.aprobacion) eventos.push({ cuando: [formatDateTime(o.aprobacion.fecha), o.aprobacion.usuario].filter(Boolean).join(" · "), texto: "Aprobada en Business Central" });
  if (env) eventos.push({ cuando: [formatDateTime(env.fecha), env.usuario].filter(Boolean).join(" · "), texto: env.manual ? "Marcada como enviada al proveedor" : "PDF enviado al proveedor" });
  for (const r of recs) {
    eventos.push({
      cuando: [formatDate(r.fechaRecepcion), r.recibidoPor].filter(Boolean).join(" · "),
      texto: <>Recepción registrada{r.bcFacturaNo ? <> · factura {r.bcFacturaUrl
        ? <a className="link-btn" href={r.bcFacturaUrl} target="_blank" rel="noopener noreferrer" title="Abrir la factura en Business Central">{r.bcFacturaNo}</a>
        : r.bcFacturaNo}</> : null}</>,
    });
  }
  if (o.estado === "rechazado") eventos.push({ texto: "Rechazada por Aprobación", tono: "mal" });
  if (o.estado === "pendiente_aprobacion") eventos.push({ texto: "Esperando que Aprobación la lance", tono: "pendiente" });
  if (abierta) eventos.push({ texto: "Falta enviarla a aprobación", tono: "pendiente" });
  if (ordenSinMandar(o)) eventos.push({ texto: "Pendiente de envío al proveedor", tono: "pendiente" });

  return (
    <div className="det">
      <div className="det__num">
        {conNumero && <h2>{numeroOrden(o)}</h2>}
        <Badge tone={b.tone}>{b.label}</Badge>
        {prio && <Badge tone={prio.tone}>{prio.label}</Badge>}
      </div>
      <p className="det__sub det__sub--fuerte">{proveedorLabel(o, proveedores)}</p>

      {/* El aviso, arriba: dice de quién es la próxima jugada. */}
      {ordenSinMandar(o) && (
        <Aviso tono="yellow" titulo="Pendiente de enviar">La orden está aprobada. Falta enviarla al proveedor: al bajar el PDF queda marcada como enviada.</Aviso>
      )}
      {o.estado === "rechazado" && (
        <Aviso tono="red" titulo="Rechazada por Aprobación">{motivo ? <>Motivo: {motivo}. </> : null}Corregila y volvé a enviarla a aprobación.</Aviso>
      )}
      {espera && (
        <Aviso tono="yellow" titulo="Esperando la corrección del ingeniero">Todo el material volvió al ingeniero. No hay nada que hacer hasta que lo devuelva corregido.</Aviso>
      )}
      {corregida && (
        <Aviso tono="green" titulo="Corregida por el ingeniero">Ya está lista: si estaba aprobada se lanza de una vez; si no, enviala a aprobación.</Aviso>
      )}
      {abierta && (
        <Aviso titulo="Falta enviarla a aprobación">{tieneBc(o) ? "Está abierta en Business Central." : "Todavía no existe en Business Central: el pedido se crea al enviarla."}</Aviso>
      )}

      <dl className="det__datos">
        <dt>Total sin IVA</dt><dd className="ds-strong">{money(ordenSubtotal(o), moneda)}</dd>
        <dt>Fecha</dt><dd>{formatDate(o.fecha)}<span className="ds-muted"> · {esperaTexto(diasDesde(o.fecha, todayISO()))}</span></dd>
        {o.aprobacion && (<><dt>Aprobada</dt><dd>{formatDate(isoLocal(o.aprobacion.fecha))}</dd></>)}
        {o.creadoPor && (<><dt>Creada por</dt><dd>{o.creadoPor}</dd></>)}
        <dt>Destino</dt><dd>{o.lineas.length ? <DestinoOrden orden={o} inline /> : <span className="ds-muted">—</span>}</dd>
        <dt>{peds.length > 1 ? "Solicitudes" : "Solicitud"}</dt>
        <dd>
          {peds.length ? (
            <span className="row gap-2 wrap">
              {peds.map((numero) => {
                const href = pedidoHref(numero);
                return href
                  ? <button key={numero} type="button" className="link-btn" title={`Abrir la solicitud ${numero}`} onClick={() => router.push(href)}>{numero}</button>
                  : <span key={numero}>{numero}</span>;
              })}
            </span>
          ) : ordenEsDirecta(o) && !espera ? "Compra directa" : <span className="ds-muted">—</span>}
        </dd>
      </dl>

      {vaAlProveedor(o) && (
        <>
          <h3 className="det__h">Recepción</h3>
          <div className="det__avance" title={`${num.format(av.recibida)} de ${num.format(av.total)} recibidas`}>
            <span className="det__avance-barra" aria-hidden><span style={{ width: `${pct}%` }} /></span>
            <span className="det__avance-pct">{pct}%</span>
          </div>
          <p className="det__pista">{recs.length ? `${cuenta(recs.length, "entrega registrada", "entregas registradas")}.` : "Sin entregas registradas."}</p>
        </>
      )}

      <h3 className="det__h">Líneas <span className="tab-compras__n">{o.lineas.length}</span></h3>
      {o.lineas.length === 0 ? (
        <p className="det__pista">Sin líneas: el material volvió al ingeniero para que lo corrija.</p>
      ) : (
        <div className="det__tabla" role="table" aria-label="Líneas de la orden">
          <div className="det__fila det__fila--head" role="row"><span role="columnheader">Material</span><span role="columnheader">Cantidad</span></div>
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
              <div key={l.id} className="det__fila" role="row">
                <div className="det__desc" role="cell">
                  <div className="det__nombre">{l.descripcion}</div>
                  <div className="det__codigo">
                    {l.tipo !== "articulo" && <Badge tone={l.tipo === "cargo" ? "yellow" : "green"}>{etiquetaTipoLinea(l.tipo)}</Badge>}
                    {[codigo, variante].filter(Boolean).join(" · ")}
                    {estado && <>{(codigo || variante) && " · "}{estado}</>}
                  </div>
                </div>
                <div className="det__der" role="cell">
                  {num.format(l.cantidad)} <span className="ds-muted">{l.unidad}</span>
                  <small>{money(ordenLineaImporte(l), moneda)}</small>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <dl className="det__totales">
        <dt>Total sin IVA</dt><dd>{money(ordenSubtotal(o), moneda)}</dd>
        <dt>IVA</dt><dd>{money(ordenIva(o), moneda)}</dd>
        <dt className="is-total">Total con IVA</dt><dd className="is-total">{money(ordenTotalConIva(o), moneda)}</dd>
      </dl>

      <h3 className="det__h">Actividad</h3>
      <ol className="det__actividad">
        {eventos.map((e, i) => (
          <li key={i} className="det__evento">
            <span className={`det__evento-punto${e.tono ? ` is-${e.tono}` : ""}`} aria-hidden />
            <div>
              <div>{e.texto}</div>
              {e.cuando && <div className="det__evento-cuando">{e.cuando}</div>}
            </div>
          </li>
        ))}
      </ol>

      {o.observaciones?.trim() && (
        <>
          <h3 className="det__h">Observaciones para el proveedor</h3>
          <p className="det__nota">{o.observaciones}</p>
        </>
      )}
      {o.notaInterna?.trim() && (
        <>
          <h3 className="det__h">Comentario para el aprobador</h3>
          <p className="det__nota">{o.notaInterna}</p>
        </>
      )}
    </div>
  );
}

const cuenta = (n: number, uno: string, varios: string) => `${num.format(n)} ${n === 1 ? uno : varios}`;

function Aviso({ tono, titulo, children }: { tono?: "red" | "yellow" | "green"; titulo: string; children: React.ReactNode }) {
  return (
    <div className={`ds-callout${tono ? ` ds-callout--${tono}` : ""}`}>
      <span className="ds-callout__icon"><IconWarning size={18} /></span>
      <div><div className="ds-callout__title">{titulo}</div><div className="ds-callout__body">{children}</div></div>
    </div>
  );
}

function AccionesOrden({ orden: o, onVer }: { orden: Orden; onVer: () => void }) {
  const { recargar, marcarEnviadaProveedor } = useStore();
  const toast = useToast();
  const [ocupado, setOcupado] = useState(false);
  // Antes de que Aprobación la lance no hay nada que mandarle al proveedor: lo que se
  // hace con ella (enviar a aprobación, corregir, reenviar) se hace en la orden.
  if (!vaAlProveedor(o)) return <Button size="xs" onClick={onVer}>Abrir la orden →</Button>;
  const env = o.envioProveedor;
  // Para la que se mandó por otro lado (WhatsApp, correo aparte), o para quitar una
  // marca puesta por error. La misma acción que la columna "Envío".
  const alternar = async () => {
    setOcupado(true);
    try { await marcarEnviadaProveedor(o.id, !env); }
    catch (err: any) { toast(`No se pudo marcar ${numeroOrden(o)}: ${String(err?.message ?? err)}`, "error"); }
    finally { setOcupado(false); }
  };
  return (
    <>
      <Button variant="white" size="xs" onClick={onVer}>Ver orden</Button>
      <Button variant="white" size="xs" disabled={ocupado} onClick={alternar}
        title={env ? "Quitar la marca de enviada" : "Ya se la mandaste por otro lado: marcarla como enviada"}>
        {env ? "Quitar marca" : "Ya se envió"}
      </Button>
      {/* El mismo PDF de siempre: bajarlo la marca como enviada. La marca la deja el
          servidor al generarlo; el empujón a `recargar` es para que el panel y la
          lista se enteren sin esperar el refresco. */}
      <a className="ds-btn ds-btn--green ds-btn--xs" href={`/api/ordenes/${o.id}/pdf`} download
        title={`Bajar el PDF de ${numeroOrden(o)} para el proveedor · queda marcada como enviada`}
        onClick={() => window.setTimeout(() => { void recargar(); }, 1200)}>
        <IconDescargar size={15} />Bajar PDF
      </a>
    </>
  );
}
