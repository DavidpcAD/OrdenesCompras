"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, Card, Skeleton, Textarea } from "@/components/ui";
import { IconChevronDown, IconWarning } from "@/components/icons";
import { OrderLinesTable } from "@/components/order-lines";
import { Timeline } from "@/components/timeline";
import { VersionesRecepcion } from "@/components/versiones-recepcion";
import { useStore } from "@/lib/store";
import { esLineaCargo, esLineaRecibible, money, num, formatDate, formatDateTime, ordenBadgeDe, proveedorLabel, ordenIva, ordenLineaImporte, ordenRecibidoPct, ordenPedidos, ordenEsDirecta, ordenTotalConIva, numeroOrden, tieneBc, destinoDeRecepcion, ordenEsperaCorreccion, chequeoBcVencido, envioARevisionDe, esRecepcionEnRevision, precioUnit } from "@/lib/helpers";
import { vaAlProveedor } from "@/lib/envio-proveedor";
import { badgePrioridad } from "@/components/prioridad";
import { ChipPedido } from "@/components/ordenes-lista";
import { useVolver } from "@/lib/use-volver";
import type { EnvioARevision, Movimiento, Orden, Recepcion } from "@/lib/types";

// Lo que ya se sabe del envío al proveedor, en el encabezado del detalle: cuándo
// salió, por quién y si fue bajando el PDF o marcándolo a mano. Con el botón para
// corregirlo, porque la marca la puede poner un clic de más.
function LineaEnvio({ orden }: { orden: Orden }) {
  const { marcarEnviadaProveedor, role } = useStore();
  const [ocupado, setOcupado] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!vaAlProveedor(orden)) return null;
  const env = orden.envioProveedor;
  const alternar = async () => {
    setOcupado(true); setError(null);
    try { await marcarEnviadaProveedor(orden.id, !env); }
    catch (e: any) { setError(String(e?.message ?? e)); }
    finally { setOcupado(false); }
  };
  return (
    <p className="ds-body-sm ds-muted row gap-2 wrap" style={{ alignItems: "baseline" }}>
      {env ? (
        <span>
          <span className="ds-strong" style={{ color: "var(--ds-color-green-300)" }}>✓ Enviada al proveedor</span>{" "}
          el {formatDateTime(env.fecha)}{env.usuario ? ` por ${env.usuario}` : ""} · {env.manual ? "marcada a mano" : "se bajó el PDF"}
        </span>
      ) : (
        <span>Todavía no se le ha mandado al proveedor.</span>
      )}
      {/* Marcar es de Proveeduría, que es quien manda la orden. Bodega ve estas
          mismas pantallas: ahí el dato SÍ sirve (saber si el proveedor ya la tiene)
          pero el botón sería uno que la API le va a rechazar. */}
      {role === "proveeduria" && (
        <button className="link-btn" disabled={ocupado} onClick={() => void alternar()}>
          {ocupado ? "Guardando…" : env ? "Quitar la marca" : "Marcar como enviada"}
        </button>
      )}
      {error && <span style={{ color: "var(--ds-text-danger)" }}>{error}</span>}
    </p>
  );
}

// Vista de detalle de una orden, reutilizada por Proveeduría, Aprobación y Bodega.
// `acciones` son los botones específicos de cada rol (aprobar, recibir, etc.).
export function OrdenDetalle({
  orden,
  volverHref,
  volverLabel = "Volver",
  acciones,
  solicitudHref,
  pedidoHref,
  aviso,
  onAlinearIva,
  onExonerarIva,
  refrescoBc = 0,
}: {
  orden: Orden;
  volverHref: string;
  volverLabel?: string;
  acciones?: React.ReactNode;
  solicitudHref?: (l: Orden["lineas"][number]) => string | null;
  // Link por N.º de solicitud (los chips del encabezado). Igual que en la lista: lo
  // arma la página, porque la ruta depende del rol.
  pedidoHref?: (numeroPedido: string) => string | null;
  // Aviso que tiene que QUEDARSE en pantalla (no un toast que se desvanece): p. ej.
  // "se reabrió acá pero en BC sigue Lanzado". Si eso se pierde, la orden queda
  // descuadrada con BC y nadie se enteró.
  aviso?: React.ReactNode;
  // Copiar a las líneas el IVA que BC va a contabilizar. Lo pasa la pantalla del rol
  // que puede corregir la orden (Proveeduría); sin esto el aviso solo explica.
  onAlinearIva?: () => void | Promise<void>;
  // Al revés: quitarle el IVA al pedido EN BC (importación). Abre la confirmación de
  // la pantalla, porque esto SÍ escribe en Business Central.
  onExonerarIva?: () => void;
  // Sube de número cada vez que la pantalla cambió algo EN BC. Con eso los totales se
  // vuelven a leer de allá: si no, quedan clavados en lo que se leyó al abrir.
  refrescoBc?: number;
}) {
  const { proveedores, recepciones, role, modoApi } = useStore();
  const router = useRouter();
  const [alineando, setAlineando] = useState(false);
  const [verFactura, setVerFactura] = useState<string | null>(null);
  // Totales calculados por BC (fuente de verdad). Se leen si la orden ya está en BC.
  const [bcTot, setBcTot] = useState<{ subtotal: number; iva: number; total: number; currencyCode: string } | null>(null);
  // "no-existe" = BC contestó y NO tiene ningún pedido con ese N.º. Es distinto de
  // que BC esté caído, y hay que decirlo: el N.º guardado apunta a un documento que
  // ya no está, así que ni se abre en BC ni hay nada que lanzar allá.
  const [bcMotivo, setBcMotivo] = useState<string | null>(null);
  // "registrado" = el pedido no está en BC porque YA se recibió y facturó completo.
  // Es la otra cara de `pedidoFantasma` y la contraria: acá no falta nada allá, lo
  // que falta es guardarlo acá. Trae la(s) factura(s) que BC registró y sus totales.
  const [bcRegistrado, setBcRegistrado] = useState<null | {
    subtotal: number; iva: number; total: number; currencyCode: string;
    facturas: { numero: string; fecha: string; total: number }[]; url?: string;
  }>(null);
  // Los totales se leían UNA sola vez, al abrir la orden, y el efecto solo miraba el
  // N.º de BC — que no cambia nunca. Así, después de cambiarle el IVA al pedido en BC
  // la pantalla seguía mostrando la foto vieja: el IVA "seguía ahí" aunque en BC ya
  // estuviera en cero (CP-005254). `refrescoBc` es la pantalla diciendo "eso que
  // tenías ya no vale, volvé a preguntarle a BC".
  useEffect(() => {
    if (!orden.bcNumber) { setBcTot(null); setBcMotivo(null); setBcRegistrado(null); return; }
    let vivo = true;
    fetch(`/api/bc/orden-totales?orderNo=${encodeURIComponent(orden.bcNumber)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { totales: null }))
      .then((d) => { if (!vivo) return; if (d?.totales) setBcTot(d.totales); setBcMotivo(d?.motivo ?? null); setBcRegistrado(d?.registrado ?? null); })
      .catch(() => { /* sin BC: se muestran los totales locales */ });
    return () => { vivo = false; };
  }, [orden.bcNumber, refrescoBc]);
  // Verificar contra BC a pedido: relee las líneas del pedido (o de las facturas
  // registradas, si la orden ya está completada y BC borró el pedido) y las coteja
  // con las de la orden. El resultado se guarda del lado del servidor, así que al
  // refrescar la pantalla el aviso queda actualizado.
  const [verificando, setVerificando] = useState(false);
  async function verificarBc() {
    if (!orden.bcNumber) return;
    setVerificando(true);
    try {
      const r = await fetch(`/api/ordenes/${orden.id}/chequeo-bc`, { cache: "no-store" });
      const d = await r.json().catch(() => ({} as any));
      const estado = String(d?.estado ?? "sin-lectura");
      setChequeo({ estado, mensaje: String(d?.mensaje ?? ""), diferencias: d?.diferencias ?? [] });
      // El aviso rojo GUARDADO es de la última vez. Si acabamos de verificar y ahora
      // coincide, dejarlo en pantalla sería decir dos cosas opuestas a la vez (el
      // servidor ya lo actualizó; esto es solo para no esperar a que recargue).
      if (estado === "ok") setGuardadoVencido(true);
    } catch (e: any) {
      setChequeo({ estado: "sin-lectura", mensaje: String(e?.message ?? e), diferencias: [] });
    } finally { setVerificando(false); }
  }
  // Resultado de la verificación pedida desde esta pantalla (el guardado viene en
  // `orden.bcCheck` y se sigue mostrando aunque nadie apriete nada).
  const [chequeo, setChequeo] = useState<null | { estado: string; mensaje: string; diferencias: { texto: string }[] }>(null);
  // El cotejo guardado quedó viejo porque acabamos de verificar y ahora sí coincide.
  const [guardadoVencido, setGuardadoVencido] = useState(false);

  // AL ABRIR LA ORDEN SE VUELVE A COTEJAR, si la foto guardada está vieja.
  //
  // El `bcCheck` se escribía solo cuando la app le escribía a BC, así que un cambio
  // hecho DESPUÉS en BC no lo veía nadie: la orden seguía en verde. En CP-000449
  // fueron tres días con dos precios distintos de los de BC (₡19.668,75) y Bodega
  // lista para recibir. Cuándo se considera vieja y por qué solo en las órdenes
  // lanzadas o esperando aprobación: `chequeoBcVencido`.
  //
  // Una vez por visita, sin bloquear nada: si BC no contesta, la pantalla queda como
  // estaba (`verificarBc` ya trata ese caso como "sin-lectura", que no es "está mal").
  const recotejado = useRef("");
  useEffect(() => {
    if (!modoApi) return;                       // en mock no hay BC a quién preguntarle
    if (recotejado.current === String(orden.id)) return;
    if (!chequeoBcVencido(orden)) return;
    recotejado.current = String(orden.id);
    void verificarBc();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modoApi, orden.id, orden.estado, orden.bcNumber, orden.bcCheck?.fecha]);
  // "Ya lo corregí en BC": la corrección de una orden vieja se registra en BC como un
  // documento APARTE (una factura por la línea que faltó) que no cuelga del pedido, así
  // que la app no la puede ver. Sin esta salida, esas órdenes quedan en rojo para
  // siempre — y un aviso que no se puede apagar deja de leerse.
  const [corrigiendo, setCorrigiendo] = useState(false);
  const [motivoCorregido, setMotivoCorregido] = useState("");
  async function marcarCorregida() {
    if (motivoCorregido.trim().length < 5) return;
    setVerificando(true);
    try {
      const r = await fetch(`/api/ordenes/${orden.id}/chequeo-bc`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ motivo: motivoCorregido.trim() }),
      });
      const d = await r.json().catch(() => ({} as any));
      if (!r.ok) { setChequeo({ estado: "sin-lectura", mensaje: String(d?.error ?? `Error ${r.status}`), diferencias: [] }); return; }
      setGuardadoVencido(true);
      setCorrigiendo(false);
      setChequeo({ estado: "ok", mensaje: `Marcada como corregida: ${motivoCorregido.trim()}`, diferencias: [] });
      setMotivoCorregido("");
    } catch (e: any) {
      setChequeo({ estado: "sin-lectura", mensaje: String(e?.message ?? e), diferencias: [] });
    } finally { setVerificando(false); }
  }

  // El pedido que la app tiene apuntado no está en BC.
  //
  // En una orden COMPLETADA eso es NORMAL y no hay que decir nada: cuando se recibe y
  // factura todo, `Purch.-Post` BORRA el pedido de compra (queda la recepción y la
  // factura registradas). El aviso salía igual en todas las completadas, y esa es la
  // razón por la que nadie lo miró el día que sí estaba roto: CP-005172 lo mostraba
  // mientras le faltaban ₡22.820 de verdad. Un aviso que grita siempre no avisa nada.
  const ordenCerrada = orden.estado === "completado";
  const pedidoFantasma = !!orden.bcNumber && bcMotivo === "no-existe" && !ordenCerrada;
  // Y el caso opuesto, que hasta el 10/09/2026 se veía IGUAL que el de arriba: el
  // pedido no está en BC porque allá se recibió y facturó completo. La compra salió
  // bien; la que quedó atrás es la app. No es rojo: no hay nada roto, hay algo que
  // falta guardar de este lado. Ver `bcFacturasRegistradasDePedido` en lib/bc.ts.
  const hayRegistroEnBc = !!orden.bcNumber && bcMotivo === "registrado" && !!bcRegistrado && !ordenCerrada;
  // Y el aviso amarillo pide una condición más: que de ESTE lado no haya nada
  // recibido ni facturado. Así se separa el caso tranquilo —BC registró todo y la
  // app se quedó atrás, no hay nada que contradecir— del caso feo: que las dos
  // partes tengan movimientos distintos. Ese segundo sigue saliendo en el cotejo
  // rojo, que es el que compara línea por línea y sabe decir en qué difieren.
  const nadaRecibidoAca = !orden.lineas.some((l) => (Number(l.cantidadRecibida) || 0) > 0 || (Number(l.cantidadFacturada) || 0) > 0);
  const pedidoRegistrado = hayRegistroEnBc && nadaRecibidoAca;

  const prov = proveedores.find((p) => p.id === orden.proveedorId);
  const b = ordenBadgeDe(orden);
  // Volver = pantalla anterior (con su filtro), no una ruta fija.
  const { volver, etiqueta: volverTexto } = useVolver(volverHref, volverLabel);
  const peds = ordenPedidos(orden);
  // Una orden que se quedó sin material esperando la corrección del ingeniero tiene
  // CERO líneas, y `ordenEsDirecta` se fija justamente en si alguna línea trae
  // solicitud: sin la excepción se leía "Directa · sin solicitud de origen", que es
  // lo contrario de lo que pasó (salió de una solicitud y el material volvió a ella).
  const espera = ordenEsperaCorreccion(orden);
  // El ingeniero ya la corrigió (volvió a esta orden desde Producción) pero todavía no
  // se lanzó ni se reenvió: el pedido de BC sigue con las líneas de ANTES. Sus totales
  // no son los de esta orden, y compararlos acusaba una "diferencia de IVA" que era el
  // precio corregido (CP-006835: ₡516 000 en BC contra ₡518 000 corregidos), con el
  // botón "Usar el IVA de BC" al lado. Mismo trato que `espera`: se muestra lo de acá.
  const corregidaPendiente = !espera && orden.estado === "abierto" && !!orden.correccionIngeniero?.ultima;
  const bcViejo = espera || corregidaPendiente;
  const esDirecta = ordenEsDirecta(orden) && !espera;
  const recs = recepciones.filter((r) => r.ordenId === orden.id);
  const revision = useEnviosARevision(recs);
  // El subtotal y el IVA suman TODO lo que no es cargo: material, recurso y activo
  // fijo. Con `tipo === "articulo"` una compra directa de un servicio salía con
  // subtotal ₡0 y el total no cuadraba con lo que el proveedor iba a facturar.
  const subtotal = orden.lineas.filter(esLineaRecibible).reduce((s, l) => s + ordenLineaImporte(l), 0);
  // El IVA es el de TODAS las líneas, cargos incluidos: BC también le cobra IVA al
  // flete. Sumarlo solo sobre las recibibles dejaba el estimado corto por el IVA del
  // cargo, y como el estimado es contra lo que se compara BC, TODA orden con cargo al
  // 13% acusaba una diferencia que no existe (CP-005449: ₡2 477,41, justo el 13% del
  // "Servicio de corte") — con el botón "Quitarle el IVA en BC" ofrecido al lado. El
  // PDF que firma el proveedor ya usaba ordenIva, así que la pantalla no cuadraba ni
  // con BC ni con su propio papel.
  const iva = ordenIva(orden);
  const flete = orden.lineas.filter(esLineaCargo).reduce((s, l) => s + ordenLineaImporte(l), 0);
  // BC contra el estimado de la orden. Desde el 30 sep 2026 el IVA% de la orden
  // VIAJA a BC —el que Proveeduría ponga, el que sea— así que estos dos totales
  // deberían cuadrar solos. Cuando no cuadran ya no es "la app estima distinto":
  // es que alguna línea no se pudo escribir allá (el aviso lo dice con nombre) o
  // que el pedido se tocó a mano en BC. Sigue habiendo "Usar el IVA de BC" para el
  // caso en que el bueno sea el de allá.
  // Solo se compara en la MISMA moneda: contra un pedido en dólares la resta no
  // significaría nada.
  const estimadoLocal = ordenTotalConIva(orden);
  const monedaDe = (c?: string) => ((c ?? "").trim().toUpperCase() || "CRC");
  const difBc = bcTot && monedaDe(bcTot.currencyCode) === monedaDe(orden.currencyCode)
    ? bcTot.total - estimadoLocal : 0;
  const hayDifBc = Math.abs(difBc) > 0.01;
  // El IVA que hoy está vivo para esta orden: el que BC va a contabilizar si se pudo
  // leer, si no el estimado de acá.
  const ivaVigente = bcTot && !bcViejo ? bcTot.iva : iva;
  // Una importación va sin IVA —el impuesto se paga en aduana y viene en su propia
  // línea de cargo—, pero BC le pone el 13% del artículo. Si la orden TAMBIÉN dice
  // 13%, los totales coinciden, el aviso amarillo no sale y hasta hoy no quedaba por
  // dónde quitarlo: una orden ya lanzada ni siquiera tiene Editar (CP-005636, FBG
  // SRL, EUR 215,76 de IVA sobre una compra a Italia). Por eso la salida se ofrece
  // acá también, junto al IVA que está de más. Cuando el aviso SÍ sale con BC
  // cobrando de más, el botón ya va ahí y no se repite.
  const ofrecerExonerar = !!onExonerarIva && !bcViejo && !!orden.bcNumber
    && ivaVigente > 0.01 && !(hayDifBc && difBc > 0);
  // El PDF para el proveedor solo se habilita cuando la orden fue APROBADA (Lanzada
  // en BC) — o ya completada. Antes de eso no debe enviarse nada al proveedor.
  const puedeImprimir = orden.estado === "lanzado" || orden.estado === "completado";

  return (
    <main className="page">
      <button type="button" className="back-link" onClick={volver}>{volverTexto}</button>
      <div className="page__head">
        <div className="page__title">
          <div className="row gap-3">
            {/* El N.º interno de la app NO se muestra (no existe en BC y no le
                sirve a nadie), pero va en el title: soporte lo necesita porque es
                el que anda en la bitácora y en los correos. */}
            <h1 className="ds-heading" title={`N.º interno de la app: ${orden.numero}`}>{numeroOrden(orden)}</h1>
            <Badge tone={b.tone}>{b.label}</Badge>
            {esDirecta && <Badge tone="yellow">Directa</Badge>}
            {(() => { const p = badgePrioridad(orden.prioridad); return p ? <Badge tone={p.tone}>{p.label}</Badge> : null; })()}
          </div>
          <p className="ds-muted">{orden.proveedorNo ?? prov?.code} · {proveedorLabel(orden, proveedores)} · emitida {formatDate(orden.fecha)} · recibido {ordenRecibidoPct(orden)}%{tieneBc(orden) ? "" : " · todavía no está en Business Central"}</p>
          {orden.almacenRecepcion && <p className="ds-body-sm ds-muted">Recepción en almacén <span className="ds-strong">{orden.almacenRecepcion}</span></p>}
          {orden.aprobacion && (
            <p className="ds-body-sm ds-muted">Aprobada el <span className="ds-strong">{formatDateTime(orden.aprobacion.fecha)}</span>{orden.aprobacion.usuario ? ` por ${orden.aprobacion.usuario}` : ""}</p>
          )}
          <LineaEnvio orden={orden} />
          <div className="row gap-2 wrap mt-2">
            {espera ? (
              <span className="ds-muted ds-body-sm">Su material volvió al ingeniero: la orden espera la corrección</span>
            ) : esDirecta ? (
              <span className="ds-muted ds-body-sm">Compra directa · sin solicitud de origen</span>
            ) : (
              <>
                <span className="ds-muted ds-body-sm">Solicitudes origen:</span>
                {peds.map((n) => <ChipPedido key={n} numero={n} href={pedidoHref?.(n) ?? null} />)}
              </>
            )}
          </div>
        </div>
        <div className="row gap-3">
          <Button variant="outline" size="sm" disabled={!puedeImprimir}
            title={puedeImprimir ? "Ver y descargar el PDF para el proveedor" : "El PDF para el proveedor se habilita cuando la orden esté aprobada (Lanzada)."}
            onClick={() => { if (puedeImprimir) router.push(`/proveeduria/ordenes/${orden.id}/imprimir`); }}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ marginRight: 6 }}><path d="M6 9V3h12v6" /><path d="M6 18H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2" /><rect x="6" y="14" width="12" height="7" rx="1" /></svg>
            Imprimir
          </Button>
          {/* Con el pedido fantasma el botón se esconde: abría BC en una lista vacía
              y parecía que el link estaba roto. Lo que pasa se explica en el aviso. */}
          {orden.bcDeepLink && !pedidoFantasma && !hayRegistroEnBc && (
            <button className="link-btn" title="Abrir el Pedido en Business Central (editar · vista previa de registro · registrar)"
              onClick={() => window.open(orden.bcDeepLink!, "_blank")}>↗ Abrir en BC</button>
          )}
          {orden.bcNumber && (
            <button className="link-btn" disabled={verificando}
              title="Releer el pedido en Business Central y comparar sus líneas con las de esta orden"
              onClick={() => void verificarBc()}>{verificando ? "Verificando…" : "Verificar contra BC"}</button>
          )}
          {acciones}
        </div>
      </div>

      {aviso}

      {/* COTEJO CONTRA BC. Es lo único de esta pantalla que compara la orden con lo
          que Business Central tiene de verdad, línea por línea. Se guarda en la orden
          (no es un toast) y se queda hasta que alguien lo arregle: la orden 46
          (CP-005172) llegó a la factura del proveedor con una línea de menos porque
          el aviso duraba tres segundos. */}
      {/* `chequeo` es ESTE MISMO cotejo recién corrido (y el servidor ya lo guardó):
          mostrar los dos era escribir dos veces el mismo párrafo, uno encima del
          otro, y en CP-005394 se apilaron tres avisos rojos para decir dos cosas. */}
      {!espera && !chequeo && !pedidoRegistrado && orden.bcCheck && orden.bcCheck.estado !== "ok" && !guardadoVencido && !(orden.bcCheck.estado === "sin-pedido" && ordenCerrada) && (
        <div className="ds-callout ds-callout--red mb-4" role="alert">
          <span className="ds-callout__icon"><IconWarning size={18} /></span>
          <div>
            <div className="ds-callout__title">
              {orden.bcCheck.estado === "sin-pedido"
                ? `Business Central no tiene el pedido ${orden.bcNumber}`
                : "Esta orden y el pedido en Business Central NO dicen lo mismo"}
            </div>
            <div className="ds-callout__body">
              <div style={{ whiteSpace: "pre-wrap" }}>{orden.bcCheck.detalle}</div>
              <div className="ds-body-sm ds-muted mt-2">
                Verificado {orden.bcCheck.fecha ? formatDate(orden.bcCheck.fecha) : "—"}. Mientras no coincidan, lo que Bodega
                reciba y Contabilidad facture puede entrar de menos en BC (o no entrar).
              </div>
              <div className="row gap-2 mt-2 wrap">
                <Button variant="outline" size="sm" disabled={verificando} onClick={() => void verificarBc()}>
                  {verificando ? "Verificando…" : "Volver a verificar"}
                </Button>
                {/* Solo Proveeduría: es la que corrige en BC y la única que la API deja
                    escribir sobre la orden. */}
                {role === "proveeduria" && !corrigiendo && (
                  <Button variant="outline" size="sm" onClick={() => setCorrigiendo(true)}>Ya lo corregí en BC</Button>
                )}
              </div>
              {corrigiendo && (
                <div className="col gap-2 mt-2" style={{ maxWidth: 520 }}>
                  <Textarea rows={2} value={motivoCorregido} maxLength={200} placeholder="¿Con qué se corrigió en BC? Ej.: se registró la factura CFR-009601 por la línea que faltaba."
                    onChange={(e) => setMotivoCorregido(e.target.value)} />
                  <div className="row gap-2">
                    <Button size="sm" disabled={verificando || motivoCorregido.trim().length < 5} onClick={() => void marcarCorregida()}>Guardar</Button>
                    <Button variant="outline" size="sm" onClick={() => { setCorrigiendo(false); setMotivoCorregido(""); }}>Cancelar</Button>
                  </div>
                  <span className="ds-body-sm ds-muted">Queda en la bitácora con tu nombre: dentro de un mes, “está en verde” tiene que poder explicarse.</span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {chequeo && (
        <div className={`ds-callout mb-4 ${chequeo.estado === "ok" ? "ds-callout--green" : chequeo.estado === "sin-lectura" ? "ds-callout--yellow" : "ds-callout--red"}`} role="status">
          <span className="ds-callout__icon"><IconWarning size={18} /></span>
          <div>
            <div className="ds-callout__title">
              {chequeo.estado === "ok" ? "Verificado contra Business Central" : "Verificación contra Business Central"}
            </div>
            <div className="ds-callout__body">
              <div>{chequeo.mensaje}</div>
              {!!chequeo.diferencias.length && (
                <ul style={{ margin: "6px 0 0 18px" }}>
                  {chequeo.diferencias.map((d, i) => <li key={i}>{d.texto}</li>)}
                </ul>
              )}
              {/* Mientras la orden espera la corrección, lo que sobra en BC son SUS
                  líneas viejas, y no hay que ir a borrarlas a mano: al reenviar la
                  orden el pedido se reescribe completo. */}
              {espera && chequeo.estado !== "ok" && (
                <div className="ds-body-sm ds-muted mt-2">
                  Son las líneas que volvieron al ingeniero. Se limpian solas cuando reenviés esta orden.
                </div>
              )}
              <div className="mt-2">
                <Button variant="outline" size="sm" onClick={() => setChequeo(null)}>Cerrar</Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {pedidoRegistrado && bcRegistrado && (
        <div className="ds-callout ds-callout--yellow mb-4" role="status">
          <span className="ds-callout__icon"><IconWarning size={18} /></span>
          <div>
            <div className="ds-callout__title">
              Este pedido ya se registró completo en Business Central
            </div>
            <div className="ds-callout__body">
              BC registró {bcRegistrado.facturas.map((f) => f.numero).join(", ")} contra el pedido {orden.bcNumber}
              {bcRegistrado.facturas[0]?.fecha ? ` el ${formatDate(bcRegistrado.facturas[0].fecha)}` : ""} por{" "}
              <span className="ds-strong">{money(bcRegistrado.total, bcRegistrado.currencyCode || orden.currencyCode)}</span> con IVA.
              Al registrarse completo, BC borra el pedido y lo manda al archivo — por eso no se puede abrir desde acá.
              <div className="mt-2">
                Lo que falta es de este lado: la orden sigue en <span className="ds-strong">{ordenBadgeDe(orden).label.toLowerCase()}</span> y
                recibido {ordenRecibidoPct(orden)}%. En <span className="ds-strong">Registrar factura</span> se escribe el N.º de factura del
                proveedor y se le da registrar: la app ve que BC ya la tiene y ofrece guardar la recepción acá sin volver a registrarla allá.
              </div>
              <div className="row gap-3 mt-2 wrap" style={{ alignItems: "center" }}>
                {bcRegistrado.url && (
                  <button className="link-btn" onClick={() => window.open(bcRegistrado.url!, "_blank")}>
                    ↗ Ver la factura registrada en BC
                  </button>
                )}
                <Button variant="outline" size="sm" disabled={verificando} onClick={() => void verificarBc()}>
                  {verificando ? "Verificando…" : "Cotejar línea por línea"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {pedidoFantasma && (
        <div className="ds-callout ds-callout--red mb-4" role="status">
          <span className="ds-callout__icon"><IconWarning size={18} /></span>
          <div>
            <div className="ds-callout__title">Business Central no tiene el pedido {orden.bcNumber}</div>
            <div className="ds-callout__body">
              La app guardó ese número, pero en BC no existe ningún pedido de compra con él: o se borró allá, o no llegó a crearse.
              Por eso los totales de abajo son el estimado local y no se puede abrir en BC.
              <span className="ds-strong"> Reenviarla a aprobación NO lo vuelve a crear</span> (la app ve que ya hay número y solo intenta
              reescribirle las líneas), así que quien aprueba se quedaría sin nada que lanzar. Avisá a quien lleva BC.
            </div>
          </div>
        </div>
      )}

      {/* Orden rechazada por Aprobación: el motivo se muestra arriba de las líneas
          para que Proveeduría sepa qué corregir antes de reenviarla. */}
      {orden.estado === "rechazado" && (
        <div className="ds-callout ds-callout--red mb-4" role="status">
          <span className="ds-callout__icon"><IconWarning size={18} /></span>
          <div>
            <div className="ds-callout__title">Aprobación rechazó esta orden</div>
            <div className="ds-callout__body">
              {orden.motivoRechazo
                ? <>Motivo: <span className="ds-strong">{orden.motivoRechazo}</span></>
                : "No se registró un motivo. Revisá el historial al pie o consultá con Aprobación."}
            </div>
          </div>
        </div>
      )}

      {/* Observaciones para el proveedor: se imprimen en el PDF, así que hay que
          poder verlas (y notar que están) sin abrir la vista de impresión. */}
      {orden.observaciones?.trim() && (
        <Card flat className="mb-4">
          <div className="col" style={{ gap: 4 }}>
            <span className="ds-label ds-muted">Observaciones para el proveedor · salen en el PDF</span>
            <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{orden.observaciones.trim()}</p>
          </div>
        </Card>
      )}

      {/* Comentario interno para quien aprueba. Va en una tarjeta aparte y con otro
          color para que nadie lo confunda con lo que lee el proveedor. */}
      {orden.notaInterna?.trim() && (
        <Card flat className="mb-4" style={{ background: "color-mix(in srgb, var(--ds-color-yellow) 8%, var(--ds-tint-base))" }}>
          <div className="col" style={{ gap: 4 }}>
            <span className="ds-label ds-muted">Comentario para el aprobador · interno, no sale en el PDF</span>
            <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{orden.notaInterna.trim()}</p>
          </div>
        </Card>
      )}

      <Card style={{ padding: 0, overflow: "hidden" }}>
        <OrderLinesTable orden={orden} solicitudHref={solicitudHref} />
      </Card>

      <div className="row mt-6" style={{ justifyContent: "flex-end" }}>
        <div className="totals" style={{ minWidth: 320 }}>
          {/* Con la orden esperando la corrección, los totales de BC son de las
              líneas VIEJAS del pedido (las que volvieron al ingeniero), así que
              mostrarlos es decir que una orden sin material vale ₡72.300. Se muestra
              lo que esta orden tiene hoy: nada. Los de BC vuelven en cuanto se le
              agregue el material corregido y se reenvíe. */}
          {bcTot && !bcViejo ? (
            <>
              <div className="totals__row"><span>Subtotal (excl. IVA)</span><span>{money(bcTot.subtotal, bcTot.currencyCode || orden.currencyCode)}</span></div>
              <div className="totals__row"><span>IVA</span><span>{money(bcTot.iva, bcTot.currencyCode || orden.currencyCode)}</span></div>
              <div className="totals__row totals__row--grand" style={{ gridColumn: "1 / -1" }}><span>Total (con IVA)</span><span>{money(bcTot.total, bcTot.currencyCode || orden.currencyCode)}</span></div>
              <div style={{ gridColumn: "1 / -1" }} className="ds-body-sm ds-muted">Totales calculados por Business Central ✓</div>
              {hayDifBc && (
                <div style={{ gridColumn: "1 / -1" }} className="ds-body-sm ds-pending-text">
                  {difBc > 0 ? "+" : "−"}{money(Math.abs(difBc), bcTot!.currencyCode || orden.currencyCode)} contra el estimado de la orden ({money(estimadoLocal, orden.currencyCode)})
                </div>
              )}
            </>
          ) : (
            <>
              <div className="totals__row"><span>Subtotal artículos</span><span>{money(subtotal, orden.currencyCode)}</span></div>
              <div className="totals__row"><span>Flete</span><span>{money(flete, orden.currencyCode)}</span></div>
              <div className="totals__row"><span>IVA</span><span>{money(iva, orden.currencyCode)}</span></div>
              <div className="totals__row totals__row--grand" style={{ gridColumn: "1 / -1" }}><span>Total orden</span><span>{money(estimadoLocal, orden.currencyCode)}</span></div>
              {orden.bcNumber && (
                <div style={{ gridColumn: "1 / -1" }} className="ds-body-sm ds-muted">
                  {espera
                    ? "Sin material: volvió al ingeniero. El total sale de cero cuando se le agregue el corregido."
                    : corregidaPendiente
                      ? `Estimado local · el pedido ${orden.bcNumber} de BC todavía tiene las líneas de antes de la corrección: se actualizan al lanzarla o enviarla.`
                    : hayRegistroEnBc && bcRegistrado
                      ? `Estimado local · BC ya registró ${bcRegistrado.facturas.map((f) => f.numero).join(", ")} por ${money(bcRegistrado.total, bcRegistrado.currencyCode || orden.currencyCode)} con IVA.`
                    : pedidoFantasma ? `Estimado local · BC no tiene el pedido ${orden.bcNumber}.` : "Estimado local · los totales definitivos los calcula BC."}
                </div>
              )}
            </>
          )}
          {/* La salida para la importación que salió con IVA. Escribe en BC, así que
              el botón solo abre la confirmación, que es la que explica qué se toca. */}
          {ofrecerExonerar && (
            <div style={{ gridColumn: "1 / -1" }} className="mt-2">
              <Button variant="outline" size="sm"
                title="Esta compra no lleva IVA: le pone el grupo exento a las líneas del pedido en Business Central y deja la orden con lo que BC quede calculando."
                onClick={() => onExonerarIva!()}>
                Quitarle el IVA (importación)
              </Button>
            </div>
          )}
        </div>
      </div>

      {/* Por qué el total de BC no es el de la orden. Sin esto el número aparecía
          cambiado y no había a qué agarrarse: el IVA% de la orden es solo para la
          cuenta de acá. */}
      {hayDifBc && !bcViejo && (
        <div className="ds-callout ds-callout--yellow mt-4" role="status">
          <span className="ds-callout__icon"><IconWarning size={18} /></span>
          <div>
            <div className="ds-callout__title">El total de BC no coincide con el de la orden</div>
            <div className="ds-callout__body">
              La diferencia es <span className="ds-strong">IVA</span>: el IVA lo calcula Business Central cruzando el grupo de
              IVA del <span className="ds-strong">proveedor</span> con el del <span className="ds-strong">artículo</span> — el IVA% que se
              escribe en la orden es solo para el estimado de esta pantalla, no viaja a BC.
              El que se contabiliza es el de BC. Hay dos salidas, según cuál de los dos esté bien:
              si el bueno es el de BC, se copia a la orden; si esta compra <span className="ds-strong">no lleva IVA</span> (una
              importación, que paga el impuesto en aduana y lo trae en su línea de cargo), se le quita al pedido allá
              — la app le pone el grupo exento a las líneas en BC, que recalcula al momento, y conserva ese grupo aunque
              después reescriba el pedido. El PDF al proveedor usa el IVA de la orden, no el de BC.
            </div>
            {/* Dos botones porque son dos verdades distintas, no dos maneras de lo
                mismo: uno hace que la orden le crea a BC, el otro hace que BC le crea
                a la orden. Poner solo el primero era lo que dejaba las importaciones
                cobrando 13% hasta que alguien fuera a arreglarlo a mano. */}
            {(onAlinearIva || onExonerarIva) && (
              <div className="row gap-2 wrap mt-2">
                {onAlinearIva && (
                  <Button variant="outline" size="sm" disabled={alineando}
                    title="Copia a cada línea el IVA% que Business Central va a contabilizar. No toca BC. En una importación NO lo uses: copiarías el 13% al PDF del proveedor."
                    onClick={async () => { setAlineando(true); try { await onAlinearIva(); } finally { setAlineando(false); } }}>
                    {alineando ? "Alineando…" : "Usar el IVA de BC"}
                  </Button>
                )}
                {/* Solo cuando BC cobra DE MÁS: si cobra menos que el estimado, quitarle
                    el IVA al pedido no es lo que hace falta. */}
                {onExonerarIva && difBc > 0 && (
                  <Button variant="outline" size="sm"
                    title="Esta compra no lleva IVA: le pone el grupo exento a las líneas del pedido EN Business Central y deja la orden con lo que BC quede calculando."
                    onClick={() => onExonerarIva()}>
                    Quitarle el IVA en BC
                  </Button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      <h3 className="ds-subtitle mt-6" style={{ marginBottom: 12 }}>Recepciones / facturas</h3>
      {recs.length === 0 ? (
        <Card flat><div className="ds-muted">Sin recepciones registradas todavía.</div></Card>
      ) : (
        <Card style={{ padding: 0, overflow: "hidden" }}>
          <div className="ds-table-wrap" style={{ boxShadow: "none" }}>
            <table className="ds-table">
              {/* "Factura" es el N.º del papel del proveedor; "En BC", el documento que
                  quedó registrado en Business Central. Son dos y hay que cotejarlos, así
                  que van en columnas vecinas y el de BC abre esa factura allá. */}
              <thead><tr><th>Factura</th><th>En BC</th><th>Fecha factura</th><th>Fecha registro</th><th>Destino</th><th className="ds-num">Total</th><th>Tipo</th><th></th></tr></thead>
              <tbody>
                {recs.map((r) => {
                  const abierto = verFactura === r.id;
                  const enRevision = esRecepcionEnRevision(r);
                  return (
                    <Fragment key={r.id}>
                      <tr className={`is-clickable${enRevision ? " fac-con-motivo" : ""}`} onClick={() => setVerFactura(abierto ? null : r.id)}>
                        <td className="ds-strong">{enRevision ? <span className="ds-muted" style={{ fontWeight: 400 }}>—</span> : r.numeroFactura}</td>
                        {/* Solo lo traen las recepciones posteriores a
                            sql/recepcion_bc_factura.sql; en las viejas va "—" porque no
                            hay nada que inventar. stopPropagation: el clic de la fila
                            abre el detalle de la factura, acá se pidió abrir BC. */}
                        <td>{r.bcFacturaNo ? (
                          r.bcFacturaUrl ? (
                            <a className="chip-link" href={r.bcFacturaUrl} target="_blank" rel="noopener noreferrer"
                              onClick={(e) => e.stopPropagation()}
                              title={`Abrir la factura ${r.bcFacturaNo} en Business Central`}>
                              {r.bcFacturaNo}<span className="chip-link__ir" aria-hidden>↗</span>
                            </a>
                          ) : <span style={{ userSelect: "all" }}>{r.bcFacturaNo}</span>
                        ) : <span className="ds-muted">—</span>}</td>
                        <td>{formatDate(r.fechaFactura)}</td>
                        <td>{formatDate(r.fechaRegistro)}</td>
                        {/* A dónde fue el material de ESTA factura: a una obra (al almacén
                            de la obra, que se liquida a su tarea al recibirlo) o al almacén. Una factura puede
                            traer las dos cosas; el detalle de abajo lo abre por línea. */}
                        <td className="ds-body-sm">{(() => {
                          const d = destinoDeRecepcion(r, orden);
                          if (!d.obras.length && !d.almacenes.length) return <span className="ds-muted">—</span>;
                          return (
                            <span className="row gap-2 wrap">
                              {d.obras.length > 0 && (
                                <Badge tone="blueish">
                                  {d.obras.length === 1 ? `Consumo · obra ${d.obras[0]}` : `Consumo · ${d.obras.length} obras`}
                                </Badge>
                              )}
                              {d.almacenes.length > 0 && (
                                <Badge tone="gray">
                                  {d.almacenes.length === 1 ? `Almacén ${d.almacenes[0]}` : `${d.almacenes.length} almacenes`}
                                </Badge>
                              )}
                            </span>
                          );
                        })()}</td>
                        <td className="ds-num">{money(r.total, orden.currencyCode)}</td>
                        {/* En revisión manda sobre parcial/completa: lo que falta es la FACTURA, y
                            "Completa" se leía como que ya estaba todo listo. Si la entrega
                            fue parcial lo dice el detalle desplegado. */}
                        <td>{enRevision ? <Badge tone="yellow">En revisión</Badge> : r.parcial ? <Badge tone="yellow">Parcial</Badge> : <Badge tone="green">Completa</Badge>}</td>
                        <td className="ds-num ds-muted">
                          <button type="button" className="fac-ver-btn" aria-expanded={abierto}
                            aria-label={`${abierto ? "Ocultar" : "Ver"} detalle de la factura ${r.numeroFactura}`}
                            onClick={(e) => { e.stopPropagation(); setVerFactura(abierto ? null : r.id); }}>
                            {abierto ? "ocultar" : "ver"}
                            <IconChevronDown size={16} style={{ transform: abierto ? "rotate(180deg)" : "none", transition: "transform .15s ease" }} />
                          </button>
                        </td>
                      </tr>
                      {/* El porqué, a la vista y sin abrir nada: es lo que Proveeduría
                          y Aprobación no tenían cómo saber y le tenían que preguntar a
                          Bodega. */}
                      {enRevision && (
                        <tr className="fac-motivo">
                          <td colSpan={8}>
                            <MotivoDeRevision rec={r} envio={revision.envios.get(r.id)} cargando={revision.cargando} fallo={revision.fallo} />
                          </td>
                        </tr>
                      )}
                      {abierto && (
                        <tr>
                          <td colSpan={8} style={{ background: "var(--ds-color-surface)", padding: "6px 12px 14px" }}>
                            <div className="fac-det">
                              <div className="fac-det__head">
                                <span className="ds-strong">{enRevision ? "Sin factura registrada · en revisión" : `Factura ${r.numeroFactura}`}</span>
                                <span className="ds-body-sm ds-muted">Registrada {formatDate(r.fechaRegistro)} · {r.parcial ? "entrega parcial" : "entrega completa"}</span>
                              </div>
                              <div className="fac-det__grid fac-det__colhead">
                                <span>Artículo</span>
                                <span className="fac-det__num">Cantidad</span>
                                <span className="fac-det__num">Precio factura</span>
                                <span className="fac-det__num">Importe</span>
                              </div>
                              {r.lineas.map((rl, i) => {
                                const ol = orden.lineas.find((x) => x.id === rl.ordenLineaId);
                                const precio = rl.precioFactura ?? ol?.precioUnitario ?? 0;
                                const distinto = ol != null && rl.precioFactura != null && rl.precioFactura !== ol.precioUnitario;
                                return (
                                  <div className="fac-det__grid" key={i}>
                                    <div>
                                      <div className="ds-strong">{ol?.descripcion ?? `Línea ${rl.ordenLineaId}`}</div>
                                      {ol?.articuloId && <div className="ds-body-sm ds-muted">{ol.articuloId}</div>}
                                      {/* Acá se resuelve la factura mixta: qué línea era
                                          para una obra y cuál entró al almacén. No dice si
                                          se consumió: hasta el 9 dic 2026 el artículo de
                                          obra se consumía al registrar; desde ahí entra al
                                          almacén de la obra y la app lo liquida a la tarea al recibirlo. */}
                                      {ol && (ol.proyecto
                                        ? <div className="ds-body-sm ds-muted">Para la obra <span className="ds-strong">{ol.proyecto}</span>{ol.taskNo ? ` · tarea ${ol.taskNo}` : ""}</div>
                                        : <div className="ds-body-sm ds-muted">Entró al almacén <span className="ds-strong">{ol.almacen || "—"}</span></div>)}
                                      {/* Y para QUÉ EQUIPO era el repuesto. Acá NO va
                                          `DestinoLinea`: las dos líneas de arriba son
                                          frases que explican la consecuencia en el
                                          inventario, y el componente las reemplazaría
                                          por su propio formato. Se usa el mismo rótulo
                                          ("Máquina X") para que se lea igual que en la
                                          tabla de líneas de la orden. */}
                                      {ol?.maquinaNo && (
                                        <div className="ds-body-sm ds-muted">
                                          Máquina <span className="ds-strong">{ol.maquinaNo}</span>
                                          {ol.maquinaNombre && ol.maquinaNombre !== ol.maquinaNo ? ` — ${ol.maquinaNombre}` : ""}
                                        </div>
                                      )}
                                    </div>
                                    <div className="fac-det__num">{num.format(rl.cantidadRecibida)} {ol?.unidad ?? ""}</div>
                                    <div className="fac-det__num">
                                      {precioUnit(precio, orden.currencyCode)}
                                      {distinto && <div className="ds-body-sm ds-pending-text">orden: {precioUnit(ol!.precioUnitario, orden.currencyCode)}</div>}
                                    </div>
                                    <div className="fac-det__num ds-strong">{money(precio * rl.cantidadRecibida, orden.currencyCode)}</div>
                                  </div>
                                );
                              })}
                              <div className="fac-det__total">
                                <span>Total factura</span>
                                <span className="fac-det__num">{money(r.total, orden.currencyCode)}</span>
                              </div>
                              {/* Cómo entró y cómo fue cambiando (precio corregido, factura). */}
                              <VersionesRecepcion rec={r} orden={orden} />
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <h3 className="ds-subtitle mt-6" style={{ marginBottom: 12 }}>Historial</h3>
      <Card><Timeline entidad="orden" idEntidad={orden.id} /></Card>
    </main>
  );
}

// POR QUÉ BODEGA MANDÓ CADA RECEPCIÓN A REVISIÓN (la que sigue sin factura). Sale de
// la bitácora de ESA recepción, que no viene en el bootstrap: en modo API se pide
// solo para las que están en revisión, que casi siempre son una o ninguna. Una vez
// registrada la factura la fila deja de estar en revisión y esto ya no se pide; el
// porqué sigue en el historial de la orden.
function useEnviosARevision(recs: Recepcion[]) {
  const { movimientos, modoApi } = useStore();
  const ids = recs.filter(esRecepcionEnRevision).map((r) => r.id);
  const clave = ids.join(",");
  const [remotos, setRemotos] = useState<Map<string, EnvioARevision | null> | null>(null);
  const [fallo, setFallo] = useState(false);
  useEffect(() => {
    if (!modoApi || !clave) return;
    let vivo = true;
    setRemotos(null);
    setFallo(false);
    Promise.all(clave.split(",").map(async (id) => {
      const r = await fetch(`/api/movimientos?entidad=recepcion&id=${encodeURIComponent(id)}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      return [id, envioARevisionDe(Array.isArray(d) ? (d as Movimiento[]) : [], id)] as const;
    }))
      .then((pares) => { if (vivo) setRemotos(new Map(pares)); })
      .catch(() => { if (vivo) { setRemotos(new Map()); setFallo(true); } });
    return () => { vivo = false; };
  }, [modoApi, clave]);

  if (!modoApi) {
    return { envios: new Map(ids.map((id) => [id, envioARevisionDe(movimientos, id)])), cargando: false, fallo: false };
  }
  return { envios: remotos ?? new Map<string, EnvioARevision | null>(), cargando: !!clave && remotos === null, fallo };
}

function MotivoDeRevision({ rec, envio, cargando, fallo }: { rec: Recepcion; envio?: EnvioARevision | null; cargando: boolean; fallo: boolean }) {
  if (cargando) return <Skeleton width="45%" height={12} radius={6} style={{ display: "block" }} />;
  const quien = envio?.enviadaPor || rec.recibidoPor || "Bodega";
  const cuando = envio?.enviadaEl ? formatDateTime(envio.enviadaEl) : formatDate(rec.fechaRecepcion);
  return (
    <div className="fac-motivo__txt">
      <span className="ds-strong">Por qué está en revisión: </span>
      {envio?.motivo
        ? envio.motivo
        : fallo
          ? <span className="ds-muted">no se pudo leer; está en el historial de abajo.</span>
          // Las de antes del 6 nov 2026: Bodega todavía no tenía que decir por qué.
          : <span className="ds-muted">no quedó anotado (se recibió antes de que la app pidiera el motivo)</span>}
      <span className="ds-muted">
        {envio?.motivo ? ` · ${envio.facturaProveedor ? `Factura del proveedor ${envio.facturaProveedor}` : "Sin factura del proveedor"}` : ""}
        {` · ${quien}, ${cuando}`}
      </span>
    </div>
  );
}
