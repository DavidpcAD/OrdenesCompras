"use client";

import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { Button, Checkbox, EmptyState, Field, Input, Modal, Select, Skeleton, Textarea, useToast } from "@/components/ui";
import { IconWarning } from "@/components/icons";
import { OrdenDetalle } from "@/components/orden-detalle";
import { ConfirmarProveedor } from "@/components/confirmar-proveedor";
import { CorregirPrecioDialogo, type ResultadoCorreccion, type ResultadoReposicion } from "@/components/corregir-precio-dialogo";
import { errorReposicion, puedeCorregirPrecio, type ReposicionPrecioBc } from "@/lib/corregir-precio";
import { api } from "@/lib/api";
import { avisoAntesDeEnviar, correccionYaAprobada } from "@/lib/aprobacion-automatica";
import { useStore } from "@/lib/store";
import { useOrden } from "@/lib/use-orden";
import { cuenta, formatDateTime, lineasSinPrecio, money, num, ordenTotalConIva, proveedorLabel, ordenPendienteResumen, numeroOrden, ordenAdmiteDevolucion, puedeDevolverLineaOrden, motivoNoDevolverLineaOrden, ordenQuedaSinMaterial, ordenEsperaCorreccion, lineasCorregidasDeOrden, ordenPedidos } from "@/lib/helpers";

export default function ProvOrdenDetallePage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const toast = useToast();
  const { pedidos, proveedores, recepciones, setOrdenEstado, corregirBcNumber, cerrarOrden, cerrarSolicitud, descartarOrden, devolverLineasOrden, alinearIvaConBc, exonerarIvaEnBc, nuevaOrdenConPendiente, cargando, modoApi, role } = useStore();
  const [procesando, setProcesando] = useState(false);
  // Quitarle el IVA al pedido EN BC: escribe allá, así que se confirma antes.
  const [exonerando, setExonerando] = useState(false);
  // Corregir el precio de algo ya recibido: Editar no sirve con recepciones (borra y
  // reinserta las líneas), así que va por su propio camino. Ver lib/corregir-precio.ts.
  const [corrigiendoPrecio, setCorrigiendoPrecio] = useState<false | "corregir" | "reponer">(false);
  // ¿El pedido de BC tiene precios que no son los de la orden? Se le pregunta a BC al
  // abrir (y después de cada cambio allá). Pasó en decenas de pedidos cuando las líneas
  // se movieron a ALM-FAB: BC les puso el último costo del artículo y el freno de
  // precio paraba a Bodega en cada factura. null = no se sabe (BC no contestó).
  const [reposicion, setReposicion] = useState<ReposicionPrecioBc | null>(null);
  // Sube cada vez que se cambió algo en BC, para que el detalle vuelva a leer de allá
  // los totales. Sin esto quedaban clavados en lo que se leyó al abrir la orden, y el
  // IVA recién quitado seguía apareciendo en pantalla hasta recargar (CP-005254).
  const [refrescoBc, setRefrescoBc] = useState(0);
  // Aviso de BC que NO se puede perder (el toast se desvanece y el usuario se queda
  // creyendo que el pedido en BC también se reabrió).
  const [avisoBc, setAvisoBc] = useState<string | null>(null);
  // Modal de cierre. `crearNueva` convierte el cierre en "pasar el pendiente a una
  // orden nueva": por eso obliga a devolver el saldo (la nueva lo vuelve a tomar).
  const [cerrando, setCerrando] = useState(false);
  // Descartar el borrador: la orden desaparece y su material vuelve a quedar
  // pendiente en la solicitud (es la única forma de soltar lo que una orden armada
  // por error dejó "ordenado").
  // Enviar a aprobación crea (o re-sincroniza) el pedido en BC a nombre del
  // proveedor de la orden: antes de eso se enseña el nombre y se pide confirmación.
  const [confirmarEnvio, setConfirmarEnvio] = useState<{ msg: string; etiqueta: string } | null>(null);
  const [descartando, setDescartando] = useState(false);
  const [motivoDescarte, setMotivoDescarte] = useState("");
  // Devolver material al INGENIERO desde la orden: la variante, la medida o el grado
  // los define quien pide, así que cuando la orden se rechaza por eso el material
  // tiene que volver a sus manos (la línea sale de la orden y el saldo se libera).
  const [devolviendo, setDevolviendo] = useState(false);
  const [motivoDev, setMotivoDev] = useState("");
  const [selDev, setSelDev] = useState<Record<string, boolean>>({});
  // Apuntar la orden a otro pedido de BC. Allá un pedido no se corrige: se borra y se
  // crea otro, y la orden se queda hablando con un número que ya no existe (Bodega
  // registra y BC contesta "pedido no encontrado", una y otra vez).
  const [renumerando, setRenumerando] = useState(false);
  const [nuevoBc, setNuevoBc] = useState("");
  const [motivoBc, setMotivoBc] = useState("");
  const [motivo, setMotivo] = useState("");
  const [nota, setNota] = useState("");
  const [devolver, setDevolver] = useState(true);
  const [crearNueva, setCrearNueva] = useState(false);
  // Archivar de una vez la solicitud de origen. Sin esto había que cerrar la orden
  // acá y después ir a buscar la solicitud a otra pantalla para escribir el mismo
  // motivo — y como el cierre le DEVUELVE el saldo, mientras tanto reaparece en la
  // bandeja como trabajo pendiente que ya nadie va a comprar.
  const [cerrarSolis, setCerrarSolis] = useState(false);

  // La orden se pide SOLA si la carga grande todavía no llegó: abrir una orden no
  // espera a que bajen las otras 449 (ver lib/use-orden.ts).
  const orden = useOrden(id);
  const puedeReponerBc = !!orden && errorReposicion(orden) === null;
  useEffect(() => {
    if (!modoApi || !orden || !puedeReponerBc) { setReposicion(null); return; }
    let vivo = true;
    api.reposicionPrecio(orden.id)
      .then((r) => { if (vivo) setReposicion(r?.leido ? r : null); })
      .catch(() => { if (vivo) setReposicion(null); });
    return () => { vivo = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modoApi, orden?.id, orden?.estado, orden?.bcNumber, puedeReponerBc, refrescoBc]);
  if (!orden) {
    // Durante la carga inicial (SQL/BC) el store aún está vacío: mostrar skeleton
    // en vez de parpadear "no encontrada".
    if (cargando) {
      return <main className="page"><div className="col gap-4" aria-busy="true">
        <Skeleton style={{ display: "block", width: 240, height: 30, borderRadius: 8 }} />
        <Skeleton style={{ display: "block", width: 360, height: 16, borderRadius: 6 }} />
        <Skeleton style={{ display: "block", width: "100%", height: 340, borderRadius: 16, marginTop: 8 }} />
      </div></main>;
    }
    return <><main className="page"><EmptyState icon={<IconWarning size={24} />} title="Orden no encontrada." /></main></>;
  }
  // Si al enviarla no va a pasar por Aprobación (lib/aprobacion-automatica.ts), el
  // diálogo de confirmación lo dice antes, no el toast después.
  const sinAprobacion = avisoAntesDeEnviar(orden, ordenTotalConIva(orden));
  // Link de cada línea a su solicitud de origen (para ver quién la pidió).
  const solicitudHref = (l: NonNullable<typeof orden>["lineas"][number]) => {
    const p = (l.pedidoLineaId && pedidos.find((x) => x.lineas.some((ln) => ln.id === l.pedidoLineaId)))
      || (l.pedidoNumero && pedidos.find((x) => x.numero === l.pedidoNumero));
    return p ? `/proveeduria/solicitudes/${p.id}` : null;
  };

  // Cambiar el estado de la orden. Si el servidor falla hay que DECIRLO: antes la
  // promesa se rechazaba sin manejar y el botón parecía no hacer nada.
  async function act(estado: NonNullable<typeof orden>["estado"], msg: string, opts?: { reabrirBc?: boolean }) {
    if (procesando) return;            // evita el doble clic
    setProcesando(true);
    try {
      const r = await setOrdenEstado(orden!.id, estado, { reabrirBc: opts?.reabrirBc });
      // Enviar a aprobación o reabrir le reescribe las líneas al pedido en BC: los
      // totales de allá cambian y hay que volver a leerlos.
      setRefrescoBc((n) => n + 1);
      // Si BC no pudo acompañar el cambio, ese aviso manda sobre el "listo" — y queda
      // fijo en la pantalla, no solo como toast.
      // Lanzada sin aprobación: lo que se dice es eso y no "enviada a aprobación".
      const listo = r?.lanzadaSinAprobacion ? `${numeroOrden(orden!)} · ${r.lanzadaSinAprobacion}` : msg;
      if (r?.bcAviso) { setAvisoBc(r.bcAviso); toast(r?.lanzadaSinAprobacion ? `${listo} ${r.bcAviso}` : r.bcAviso, "info"); }
      else { setAvisoBc(null); toast(listo, "success"); }
    } catch (e: any) {
      // El error se QUEDA en pantalla, no solo como toast. El corte por "BC no tiene
      // lo mismo que la orden" trae el detalle línea por línea, y eso no se puede leer
      // en tres segundos: es justamente lo que hay que ir a corregir.
      const msg = String(e?.message ?? e);
      setAvisoBc(msg);
      toast(`No se pudo actualizar la orden: ${msg.split("\n")[0]}`, "error");
    } finally {
      setProcesando(false);
    }
  }

  // Con material ya recibido/facturado la orden no se reabre: en BC el pedido ya
  // tiene recepciones registradas y no se puede des-lanzar. Lo que llegó mal va por
  // devolución, no por corregir la orden.
  const tieneRecepciones = recepciones.some((r) => r.ordenId === orden.id)
    || orden.lineas.some((l) => (l.cantidadRecibida ?? 0) > 0 || (l.cantidadFacturada ?? 0) > 0);
  const corregiblePrecio = puedeCorregirPrecio(orden, tieneRecepciones);
  // Si el que cambió es BC, «Reponer precio en BC» aparece aparte, con o sin
  // recepciones: es otra tarea que «Corregir precio» (ahí la orden no cambia).
  const hayQueReponer = (reposicion?.reponer.length ?? 0) > 0;
  function precioRepuesto(r: ResultadoReposicion) {
    setCorrigiendoPrecio(false);
    setRefrescoBc((n) => n + 1);
    const lineas = r.repuestas === 1 ? "1 línea" : `${r.repuestas} líneas`;
    const listo = r.relanzada
      ? `${numeroOrden(orden!)}: precio de la orden repuesto en BC (${lineas}) y el pedido ${orden!.bcNumber} se volvió a lanzar. Ya se puede registrar la factura.`
      : `${numeroOrden(orden!)}: precio de la orden repuesto en BC (${lineas}).`;
    const extra = [r.aviso, r.omitidas.length ? `No se tocó: ${r.omitidas.map((x) => `«${x.descripcion}», ${x.porque}`).join("; ")}.` : ""].filter(Boolean).join(" ");
    if (extra) { setAvisoBc(`${listo} ${extra}`); toast(listo, "info"); }
    else { setAvisoBc(null); toast(listo, "success"); }
  }
  function precioCorregido(r: ResultadoCorreccion) {
    setCorrigiendoPrecio(false);
    setRefrescoBc((n) => n + 1);
    const listo = r.relanzada
      ? `${numeroOrden(orden!)}: precio corregido y el pedido ${orden!.bcNumber} se volvió a lanzar en BC. Ya se puede registrar la factura.`
      : `${numeroOrden(orden!)}: precio corregido. La orden quedó pendiente de aprobación.`;
    const extra = [r.aviso, r.avisos.length ? `OJO: ${r.avisos.join("; ")}` : ""].filter(Boolean).join(" ");
    if (extra) { setAvisoBc(`${listo} ${extra}`); toast(listo, "info"); }
    else { setAvisoBc(null); toast(listo, "success"); }
  }

  // Motivos típicos por los que una orden se cierra con material pendiente. El
  // motivo es obligatorio: sin él, dentro de un mes nadie sabe por qué faltó.
  const MOTIVOS = [
    "El proveedor no entregó el resto",
    "Se compró en otro lado",
    "Ya no se necesita",
    "El material se descontinuó",
    // Caso concreto de "Error en la orden" y el más común: el precio se pactó mal y
    // el pendiente hay que recomprarlo corregido (va de la mano con "Crear una orden
    // nueva con lo pendiente"). Separado porque en la bitácora "Error en la orden"
    // no dice cuál error fue.
    "Precio incorrecto",
    "Error en la orden",
  ];
  const pendiente = ordenPendienteResumen(orden);
  // Solicitudes de origen que siguen vivas: las únicas que el cierre puede archivar.
  // Una compra directa no tiene ninguna y una ya archivada no se vuelve a archivar
  // (cerrarSolicitud la rechaza con "ya está archivada" y tumbaría el aviso del cierre).
  const solisAbiertas = ordenPedidos(orden)
    .map((n) => pedidos.find((p) => p.numero === n))
    .filter((p): p is NonNullable<typeof p> => !!p && p.estado !== "cerrado");

  async function confirmarDescarte() {
    if (procesando) return;
    setProcesando(true);
    try {
      const r = await descartarOrden(orden!.id, motivoDescarte.trim());
      setDescartando(false);
      toast(`${numeroOrden(orden!)} ${orden!.bcNumber ? "anulada" : "descartada"}${r.saldoDevuelto > 0 ? ` · ${num.format(r.saldoDevuelto)} u. volvieron a la solicitud` : ""}${r.bcBaja ? ` · ${r.bcBaja}` : ""}`, "success");
      router.push("/proveeduria/compras?vista=ordenes");
    } catch (e: any) {
      toast(`No se pudo ${orden!.bcNumber ? "anular" : "descartar"}: ${String(e?.message ?? e)}`, "error");
    } finally {
      setProcesando(false);
    }
  }

  // Líneas de esta orden que se le pueden devolver al ingeniero (material de una
  // solicitud, sin recibir ni facturar).
  const lineasDevolvibles = orden.lineas.filter(puedeDevolverLineaOrden);
  const elegidasDev = Object.entries(selDev).filter(([, v]) => v).map(([k]) => k);
  const dejaSinMaterial = elegidasDev.length > 0 && ordenQuedaSinMaterial(orden, elegidasDev);

  function abrirDevolver() {
    // Todas marcadas por defecto: lo normal es que la orden se rechace completa
    // ("falta variante" en varias líneas) y desmarcar es más rápido que marcar.
    setSelDev(Object.fromEntries(lineasDevolvibles.map((l) => [l.id, true])));
    setMotivoDev("");
    setDevolviendo(true);
  }

  async function confirmarDevolucion() {
    if (!elegidasDev.length) { toast("Marcá al menos una línea para devolver.", "error"); return; }
    if (!motivoDev.trim()) { toast("Escribí qué tiene que corregir el ingeniero.", "error"); return; }
    if (procesando) return;
    setProcesando(true);
    try {
      const r = await devolverLineasOrden(orden!.id, motivoDev.trim(), elegidasDev);
      setDevolviendo(false);
      if (r.bcAviso) setAvisoBc(r.bcAviso);
      toast(`${cuenta(r.devueltas, "línea volvió", "líneas volvieron")} al ingeniero${r.ordenDescartada ? ` · ${numeroOrden(orden!)} se descartó (quedó sin material)` : ""}`, "success");
      // Sin material la orden ya no existe: quedarse en su detalle mostraría una
      // pantalla de "no encontrada".
      if (r.ordenDescartada) router.push("/proveeduria/compras?vista=ordenes");
    } catch (e: any) {
      toast(`No se pudo devolver: ${String(e?.message ?? e)}`, "error");
    } finally {
      setProcesando(false);
    }
  }

  // Copiar a las líneas el IVA que BC va a contabilizar (lo ofrece el aviso amarillo
  // del detalle cuando los totales no coinciden).
  async function usarIvaDeBc() {
    try {
      const r = await alinearIvaConBc(orden!.id);
      setRefrescoBc((n) => n + 1);
      toast(r.cambiadas > 0
        ? `IVA alineado con BC en ${cuenta(r.cambiadas, "línea", "líneas")} · ${r.detalle.join(" · ")}`
        : "El IVA de la orden ya coincide con el de BC: no había nada que cambiar.", r.cambiadas > 0 ? "success" : "info");
    } catch (e: any) {
      toast(String(e?.message ?? e), "error");
    }
  }

  // Quitarle el IVA al pedido EN Business Central: esta compra no lo lleva. Le pone el
  // grupo exento a las líneas allá y deja la orden con lo que BC quede calculando.
  // Antes esto se hacía a mano en BC y la app solo lo explicaba.
  async function confirmarExoneracion() {
    if (procesando) return;
    setProcesando(true);
    try {
      const r = await exonerarIvaEnBc(orden!.id);
      setExonerando(false);
      setRefrescoBc((n) => n + 1);   // en BC ya cambió: releé los totales de allá
      // El aviso de BC NO se va en un toast: si el IVA no bajó del todo, eso hay que
      // poder leerlo con calma (dice qué falta tocar allá).
      if (r.aviso) setAvisoBc(r.aviso);
      // TRES finales distintos, no dos. Con dos, "no cambió ninguna línea" caía
      // siempre en "ya estaban exentas" — y el 22 sep eso salió en verde sobre
      // CP-005636, donde BC había rechazado las cuatro por estar el pedido lanzado.
      // El motivo estaba en el aviso amarillo de arriba, que es fácil no ver.
      if (r.cambiadas.length > 0) {
        toast(`${orden!.bcNumber} quedó exento en BC · IVA ${money(r.ivaAntes, r.moneda || orden!.currencyCode)} → ${money(r.ivaDespues, r.moneda || orden!.currencyCode)}`
          + (r.reabierto ? (r.relanzado ? " · hubo que des-lanzarlo y se volvió a lanzar" : " · quedó ABIERTO en BC, hay que lanzarlo") : "")
          + (r.alineadas > 0 ? ` · la orden se alineó en ${cuenta(r.alineadas, "línea", "líneas")}` : ""),
          r.reabierto && !r.relanzado ? "error" : "success");
      } else if (r.aviso) {
        toast(`Business Central no le cambió el IVA al pedido ${orden!.bcNumber}. El motivo está en el aviso de arriba.`, "error");
      } else {
        toast(`Las líneas del pedido ${orden!.bcNumber} ya estaban con el grupo ${r.grupo} en BC: no había nada que cambiar.`, "info");
      }
    } catch (e: any) {
      toast(String(e?.message ?? e), "error");
      // Que se haya caído la respuesta no quiere decir que BC no lo haya hecho: si el
      // request se cortó por tiempo, allá pudo quedar aplicado. Se releen los totales
      // de BC para que la pantalla muestre cómo quedó de verdad, sin recargar.
      setRefrescoBc((n) => n + 1);
    } finally {
      setProcesando(false);
    }
  }

  async function confirmarCierre() {
    if (!motivo) { toast("Elegí el motivo del cierre.", "error"); return; }
    if (procesando) return;
    const texto = [motivo, nota.trim()].filter(Boolean).join(" — ");
    setProcesando(true);
    try {
      if (crearNueva) {
        const n = await nuevaOrdenConPendiente(orden!.id, texto);
        setCerrando(false);
        // `n` es una orden recién creada: nunca tiene N.º de BC todavía, así que no
        // se la nombra con un número (antes el toast decía "CP-000046", un número
        // que en BC no existe). La pantalla a la que rebota ya es la de ella.
        toast(`${numeroOrden(orden!)} cerrada · se armó una orden nueva con lo pendiente`, "success");
        if (n.id) router.push(`/proveeduria/ordenes/${n.id}`);
        return;
      }
      const r = await cerrarOrden(orden!.id, texto, devolver);
      setCerrando(false);
      // Las solicitudes van DESPUÉS y una por una: el cierre de la orden ya está
      // hecho y no se deshace porque una de ellas falle. Por eso cada error se
      // guarda y se avisa aparte, en vez de dejar que reviente el catch de abajo y
      // el mensaje diga "no se pudo cerrar la orden" cuando la orden sí se cerró.
      const archivadas: string[] = [];
      const fallaron: string[] = [];
      if (cerrarSolis) {
        for (const pd of solisAbiertas) {
          try { await cerrarSolicitud(pd.id, texto); archivadas.push(pd.numero); }
          catch (e: any) { fallaron.push(`${pd.numero} (${String(e?.message ?? e)})`); }
        }
      }
      const colaArchivo = archivadas.length
        ? ` · ${archivadas.join(", ")} ${archivadas.length === 1 ? "archivada" : "archivadas"}` : "";
      toast(r.pendienteDevuelto > 0
        ? `${numeroOrden(orden!)} cerrada · ${num.format(r.pendienteDevuelto)} u. sin recibir ${devolver ? "volvieron a las solicitudes" : "quedaron consumidas"}${colaArchivo}`
        : `${numeroOrden(orden!)} cerrada${colaArchivo}`, "success");
      if (fallaron.length) toast(`La orden sí se cerró, pero no se pudo archivar ${fallaron.join(" · ")}. Archivala desde la solicitud.`, "error");
    } catch (e: any) {
      toast(`No se pudo cerrar la orden: ${String(e?.message ?? e)}`, "error");
    } finally {
      setProcesando(false);
    }
  }

  async function confirmarRenumerado() {
    const nuevo = nuevoBc.trim().toUpperCase();
    if (!nuevo) { toast("Escribí el N.º del pedido en Business Central.", "error"); return; }
    if (procesando) return;
    setProcesando(true);
    try {
      const r = await corregirBcNumber(orden!.id, nuevo, motivoBc.trim());
      setRenumerando(false);
      if (r?.bcAviso) { setAvisoBc(r.bcAviso); toast(r.bcAviso, "info"); }
      else { setAvisoBc(null); toast(`${numeroOrden(orden!)} ahora apunta a ${nuevo} en Business Central`, "success"); }
    } catch (e: any) {
      // El servidor verifica contra BC que el pedido exista: ese "no" es información,
      // no una falla, y tiene que leerse completo (dice qué confirmar y con quién).
      toast(String(e?.message ?? e), "error");
    } finally {
      setProcesando(false);
    }
  }

  // Todo su material volvió al ingeniero y la orden se quedó esperando la corrección
  // (conserva su N.º de BC). No hay nada que aprobar hasta que el material vuelva, así
  // que el botón de enviar no se ofrece: el server igual lo frena con un 409.
  const espera = ordenEsperaCorreccion(orden);
  // ¿El ingeniero ya devolvió el material corregido? Si sí, esta pantalla tiene que
  // decirlo y llevar a traerlo, no dejar a Proveeduría esperando algo que ya llegó.
  const corregidas = espera ? lineasCorregidasDeOrden(pedidos, orden) : [];
  // El ingeniero la corrigió él mismo desde Producción (un subcontrato que se le
  // devolvió vuelve directo a esta orden) y eso es lo último que le pasó. Antes la orden
  // pasaba de "Esperando corrección" a una "Abierta" cualquiera y nada decía que ya
  // estaba lista. Si Luis ya la había aprobado, se LANZA sin volver a aprobación
  // (regla 3 de lib/aprobacion-automatica.ts): el botón y el aviso lo dicen.
  const corregidaIng = !espera && orden.estado === "abierto" && orden.correccionIngeniero?.ultima ? orden.correccionIngeniero : null;
  const yaAprobada = correccionYaAprobada(orden);

  const acciones = (
    <>
      {orden.estado === "abierto" && (
        <>
          <Button variant="outline" onClick={() => router.push(`/proveeduria/ordenes/${orden.id}/editar`)}>Editar</Button>
          {!espera && (
            <Button loading={procesando} onClick={() => {
              // Sin precio no sale. El servidor lo frena igual, pero el viaje se
              // ahorra y el aviso dice CUÁL línea. Este es el camino por el que se
              // coló la orden de PED-000524: guardada como Abierta (donde el precio
              // puede estar pendiente, y está bien) y enviada desde acá sin que nadie
              // mirara el ₡0,00.
              const sinPrecio = lineasSinPrecio(orden.lineas);
              if (sinPrecio.length) {
                toast(`${cuenta(sinPrecio.length, "línea va", "líneas van")} en ₡0,00 — ${sinPrecio.slice(0, 3).join("; ")}${sinPrecio.length > 3 ? "…" : ""}. Entrá a “Editar”, poné el precio acordado con el proveedor y volvé a enviarla.`, "error");
                return;
              }
              setConfirmarEnvio(yaAprobada
                ? { msg: `${numeroOrden(orden)} lanzada`, etiqueta: "Sí, lanzar" }
                : { msg: `${numeroOrden(orden)} enviada a aprobación`, etiqueta: "Sí, enviar a aprobación" });
            }}>
              {procesando ? (yaAprobada ? "Lanzando…" : "Enviando…") : yaAprobada ? "Lanzar" : "Enviar a aprobación"}
            </Button>
          )}
        </>
      )}
      {/* Devolver al ingeniero: la salida para lo que Proveeduría NO decide (la
          variante, la medida, el grado). Sirve aunque la orden ya viva en BC, que es
          justo donde antes no había salida: la línea sale de la orden, el saldo
          vuelve a la solicitud y el ingeniero la ve en SU bandeja de devoluciones. */}
      {ordenAdmiteDevolucion(orden) && lineasDevolvibles.length > 0 && (
        <Button variant="outline" disabled={procesando}
          title="Devuelve material de esta orden al ingeniero para que lo corrija (la variante, la medida, el grado). La línea sale de la orden y el saldo vuelve a la solicitud."
          onClick={abrirDevolver}>
          Devolver al ingeniero
        </Button>
      )}
      {/* Descartar / Anular: la orden que NO va a salir. Sin N.º de BC es un borrador
          y se descarta. Con N.º de BC se ANULA: el pedido de allá se borra (si sigue
          Abierto y sin recepciones) y el material vuelve a la solicitud. Antes esto no
          existía y una orden atorada en BC no tenía cómo morirse (CP-005295). */}
      {(orden.estado === "abierto" || orden.estado === "rechazado") && (
        <Button variant="outline" disabled={procesando}
          title={orden.bcNumber
            ? `Anula esta orden: borra el pedido ${orden.bcNumber} en Business Central y devuelve el material a la solicitud, para ordenarlo distinto`
            : "Descarta este borrador y devuelve el material a la solicitud, para poder ordenarlo distinto o devolvérselo al ingeniero"}
          onClick={() => { setMotivoDescarte(""); setDescartando(true); }}>
          {orden.bcNumber ? "Anular orden" : "Descartar borrador"}
        </Button>
      )}
      {orden.estado === "pendiente_aprobacion" && (
        <>
          <span className="ds-muted ds-label" style={{ alignSelf: "center" }}>En espera de aprobación de Luis Roberto</span>
          <Button variant="outline" disabled={procesando} onClick={() => act("abierto", "Solicitud de aprobación cancelada")}>Cancelar envío</Button>
        </>
      )}
      {orden.estado === "rechazado" && (
        <>
          <Button variant="outline" onClick={() => router.push(`/proveeduria/ordenes/${orden.id}/editar`)}>Editar</Button>
          {!espera && (
            <Button loading={procesando} onClick={() => setConfirmarEnvio({ msg: `${numeroOrden(orden)} corregida y reenviada a aprobación`, etiqueta: "Sí, reenviar a aprobación" })}>
              {procesando ? "Reenviando…" : "Reenviar a aprobación"}
            </Button>
          )}
        </>
      )}
      {/* Reabrir = des-lanzar también el pedido en BC (lo hace el server): con el
          pedido lanzado allá no se puede corregir ni re-sincronizar. Si BC no pudo,
          el toast lo dice y el aviso amarillo del detalle queda visible. */}
      {/* Corregir el precio con material ya recibido: en su lugar, en BC y acá. */}
      {/* BC cambió el precio solo (p. ej. al mover las líneas a ALM-FAB): se repone
          allá el de la orden, que es el que ya se aprobó. La orden no cambia. */}
      {hayQueReponer && (
        <Button variant="outline" disabled={procesando}
          title={`En Business Central el pedido ${orden.bcNumber} tiene otro precio que la orden: pone allá el precio de la orden, que es el que ya se aprobó.`}
          onClick={() => setCorrigiendoPrecio("reponer")}>
          Reponer precio en BC
        </Button>
      )}
      {corregiblePrecio && (
        <Button variant="outline" disabled={procesando}
          title="El material ya se recibió: cambia el precio de lo que todavía no está facturado, en Business Central y acá, sin tocar las recepciones."
          onClick={() => setCorrigiendoPrecio("corregir")}>
          Corregir precio
        </Button>
      )}
      {orden.estado === "lanzado" && (
        <Button variant="outline" disabled={procesando || tieneRecepciones}
          title={tieneRecepciones
            ? `Ya tiene facturas/recepciones registradas: no se puede volver a abrir. Lo que llegó mal va por devolución.${corregiblePrecio ? " Si lo que cambió es el precio, usá «Corregir precio»." : ""}`
            : "Reabre la orden acá y des-lanza el pedido en Business Central para corregirla y volver a enviarla a aprobación."}
          onClick={() => void act("abierto", `${numeroOrden(orden)} reabierta${orden.bcNumber ? ` · ${orden.bcNumber} des-lanzado en BC` : ""} — corregila y volvé a enviarla a aprobación`, { reabrirBc: true })}>
          Volver a abrir
        </Button>
      )}
      {/* Cerrar: la orden se da por terminada aunque falte material (el proveedor no
          lo trajo, se compró en otro lado). Distinto de reabrir, que es para corregirla. */}
      {orden.estado === "lanzado" && (
        <Button variant="outline" disabled={procesando}
          title="Dar por terminada la orden aunque quede material sin recibir"
          onClick={() => { setMotivo(""); setNota(""); setDevolver(true); setCrearNueva(false); setCerrarSolis(false); setCerrando(true); }}>
          Cerrar orden
        </Button>
      )}
      {/* Apuntar la orden a un pedido de BC. Dos agujeros, el mismo botón:
          · el pedido se borró allá y crearon otro (Proveeduría "corrige" así), y la
            orden se quedó hablando con un número muerto;
          · la orden vive en BC pero la app nunca se enteró del número — es el caso
            que "Volver a abrir" ya avisaba ("buscá el pedido en BC a mano") sin dar
            después ningún lugar donde anotarlo.
          En los dos casos, hasta ahora, la orden quedaba trabada sin salida. */}
      {(orden.bcNumber || orden.estado === "lanzado" || orden.estado === "pendiente_aprobacion") && (
        <Button variant="outline" disabled={procesando}
          title={orden.bcNumber
            ? `Esta orden recibe y factura contra el pedido ${orden.bcNumber} de Business Central. Si en BC lo borraron y crearon otro, apuntala al nuevo.`
            : "Esta orden no tiene N.º de Business Central guardado: buscá el pedido en BC y anotalo acá para que Bodega pueda registrar contra él."}
          onClick={() => { setNuevoBc(""); setMotivoBc(""); setRenumerando(true); }}>
          {orden.bcNumber ? "Corregir N.º de BC" : "Poner el N.º de BC"}
        </Button>
      )}
    </>
  );

  return (
    <>
      {/* Los botones de trabajo son de Proveeduría: quien consulta desde otro módulo
          (IT-6039) ve la orden entera, sin botones que el servidor le negaría. */}
      <OrdenDetalle orden={orden} volverHref="/proveeduria/compras?vista=ordenes" volverLabel="Volver a órdenes" acciones={role === "proveeduria" ? acciones : undefined} solicitudHref={solicitudHref}
        onAlinearIva={() => usarIvaDeBc()}
        onExonerarIva={() => setExonerando(true)}
        refrescoBc={refrescoBc}
        pedidoHref={(n) => { const p = pedidos.find((x) => x.numero === n); return p ? `/proveeduria/solicitudes/${p.id}` : null; }}
        aviso={espera ? (
          <div className="ds-callout ds-callout--yellow mb-4" role="status">
            <span className="ds-callout__icon"><IconWarning size={18} /></span>
            <div style={{ flex: 1 }}>
              <div className="ds-callout__title">{corregidas.length > 0 ? "El material corregido ya está listo" : "Esperando la corrección del ingeniero"}</div>
              <div className="ds-callout__body">
                {corregidas.length > 0 ? (
                  <>
                    <span className="ds-strong">El ingeniero ya corrigió {cuenta(corregidas.length, "línea", "líneas")}</span> y están listas para volver a esta
                    orden, que conserva su N.º <span className="ds-strong">{orden.bcNumber}</span>. Entrá a <span className="ds-strong">Editar</span> y
                    tocá <span className="ds-strong">“Traer el material corregido”</span>: entran con su pendiente y el último precio. Al guardar y
                    reenviar, a ese mismo pedido de Business Central se le REESCRIBEN todas las líneas — se limpia y le caen las
                    nuevas en el mismo movimiento, no se crea otro.
                  </>
                ) : (
                  <>
                    Todo el material volvió al ingeniero, pero la orden NO se descartó: conserva su N.º <span className="ds-strong">{orden.bcNumber}</span>.
                    En cuanto el ingeniero lo corrija, esta pantalla lo va a decir y se trae de un clic desde <span className="ds-strong">Editar</span>.
                    Al pedido de Business Central no se le agregan líneas: se le REESCRIBEN todas, así que al reenviar la orden ese
                    mismo pedido se limpia y le caen las nuevas (no se crea otro). Mientras esperás, allá siguen las viejas: no lo
                    recibas ni lo lances.
                  </>
                )}
              </div>
            </div>
          </div>
        ) : avisoBc ? (
          <div className="ds-callout ds-callout--yellow mb-4" role="alert">
            <span className="ds-callout__icon"><IconWarning size={18} /></span>
            <div style={{ flex: 1 }}>
              {/* "Desalineado" es el título de SIEMPRE: la orden y el pedido de BC
                  dicen cosas distintas. Pero cuando BC se negó porque una FICHA suya
                  está a medio llenar, no quedó nada desalineado —el pedido ni se
                  creó— y ese título acusa en falso. El marcador sale de
                  explicarCampoVacioEnBc (lib/bc.ts); acá llega como texto porque el
                  fetch solo propaga el mensaje. */}
              <div className="ds-callout__title">
                {/^(?!.*desalineado).*est[áa] incompleta en Business Central/is.test(avisoBc)
                  ? "Una ficha de Business Central está incompleta"
                  : /: precio corregido/.test(avisoBc)
                    ? "Precio corregido, con algo que revisar"
                    : "Business Central quedó desalineado"}
              </div>
              <div className="ds-callout__body" style={{ whiteSpace: "pre-wrap" }}>{avisoBc}</div>
            </div>
            <Button variant="outline" size="sm" onClick={() => setAvisoBc(null)}>Entendido</Button>
          </div>
        ) : corregidaIng ? (
          <div className={`ds-callout ${yaAprobada ? "ds-callout--green" : "ds-callout--yellow"} mb-4`} role="status">
            <span className="ds-callout__icon"><IconWarning size={18} /></span>
            <div style={{ flex: 1 }}>
              <div className="ds-callout__title">{yaAprobada ? "Corregida por el ingeniero: lista para lanzar" : "Corregida por el ingeniero"}</div>
              <div className="ds-callout__body">
                <span className="ds-strong">{corregidaIng.usuario || "El ingeniero"}</span> la corrigió el {formatDateTime(corregidaIng.fecha)} y
                volvió a esta orden.{" "}
                {yaAprobada ? (
                  <>
                    Ya la había aprobado <span className="ds-strong">{yaAprobada.aprobadaPor || "Aprobación"}</span> el {formatDateTime(yaAprobada.fechaAprobacion)},
                    así que no vuelve a aprobación: al tocar <span className="ds-strong">Lanzar</span>, el pedido{" "}
                    <span className="ds-strong">{orden.bcNumber}</span> de Business Central se reescribe con estas líneas y queda lanzado.
                  </>
                ) : (
                  <>
                    Al enviarla a aprobación, el pedido <span className="ds-strong">{orden.bcNumber}</span> de Business Central se
                    reescribe con estas líneas.
                  </>
                )}{" "}
                Hasta entonces BC tiene las líneas de antes de la corrección: por eso su total todavía no calza con el de la orden.
              </div>
            </div>
          </div>
        ) : null} />

      {exonerando && (
        <Modal title={`Quitarle el IVA al pedido ${orden.bcNumber} en Business Central`} onClose={() => setExonerando(false)} footer={
          <>
            <Button variant="outline" onClick={() => setExonerando(false)} disabled={procesando}>Cancelar</Button>
            <Button loading={procesando} onClick={() => void confirmarExoneracion()}>
              {procesando ? "Cambiándolo en BC…" : "Quitarle el IVA en BC"}
            </Button>
          </>
        }>
          <p className="ds-body-sm" style={{ marginTop: 0 }}>
            Esto es para una compra que <span className="ds-strong">no lleva IVA</span>: una importación, donde el impuesto se
            paga en aduana y viene en su propia línea de cargo. Business Central no lo sabe —le pone el 13% del artículo—, así
            que la app le cambia el <span className="ds-strong">grupo de IVA de las líneas</span> del pedido allá, y BC recalcula
            al momento.
          </p>
          <p className="ds-body-sm">
            Escribe <span className="ds-strong">en Business Central</span>, en el pedido {orden.bcNumber}. Después se lee el
            total de vuelta y se te dice en cuánto quedó el IVA de verdad; la orden se queda con ese mismo IVA, así que el PDF
            del proveedor y lo que ve quien aprueba dejan de estar cortos. Queda en la bitácora a tu nombre.
          </p>
          <p className="ds-body-sm ds-pending-text">
            Si esta compra <span className="ds-strong">sí</span> lleva IVA (una compra local normal), no es acá: es
            “Usar el IVA de BC”, que copia el 13% a la orden sin tocar Business Central.
          </p>
        </Modal>
      )}

      {corrigiendoPrecio && (
        <CorregirPrecioDialogo orden={orden} onClose={() => setCorrigiendoPrecio(false)} onHecho={precioCorregido}
          reposicion={reposicion} soloReponer={corrigiendoPrecio === "reponer"} onRepuesto={precioRepuesto} />
      )}

      {renumerando && (
        <Modal title={`${orden.bcNumber ? "Corregir" : "Poner"} el N.º de Business Central de ${numeroOrden(orden)}`} onClose={() => setRenumerando(false)} footer={
          <>
            <Button variant="outline" onClick={() => setRenumerando(false)} disabled={procesando}>Cancelar</Button>
            <Button onClick={() => void confirmarRenumerado()} disabled={procesando || !nuevoBc.trim()}>
              {procesando ? "Verificando en BC…" : "Apuntar a este pedido"}
            </Button>
          </>
        }>
          <p className="ds-body-sm" style={{ marginTop: 0 }}>
            {orden.bcNumber ? (<>
              Esta orden recibe y factura contra el pedido <span className="ds-strong">{orden.bcNumber}</span>.
              Si en Business Central lo <span className="ds-strong">borraron y crearon otro</span> (es lo que pasa cuando
              hay que corregirle el almacén o las líneas), apuntala acá al número nuevo: Bodega vuelve a poder registrar
              normal y BC hace la recepción y la factura de verdad.
            </>) : (<>
              Esta orden <span className="ds-strong">no tiene N.º de Business Central guardado</span>, así que Bodega no
              puede registrar contra ella y acá no se puede des-lanzar nada. Buscá el pedido en BC (por proveedor y fecha)
              y anotá su número.
            </>)}
          </p>
          <Field label="N.º del pedido en Business Central" help="Se verifica contra BC antes de guardarlo: si ese pedido no existe allá, no se guarda.">
            <Input value={nuevoBc} placeholder="CP-005300" autoFocus spellCheck={false}
              onChange={(e) => setNuevoBc(e.target.value.toUpperCase())} />
          </Field>
          <Field label="Motivo (opcional)" help="Queda en la bitácora junto con el número viejo. Dentro de tres meses es la única explicación de por qué las fechas no calzan.">
            <Textarea rows={2} value={motivoBc} maxLength={200}
              onChange={(e) => setMotivoBc(e.target.value)} placeholder="Ej. Proveeduría borró el pedido para ponerle el almacén y creó este" />
          </Field>
          {tieneRecepciones && (
            <p className="ds-body-sm ds-pending-text">
              OJO: esta orden ya tiene recepciones registradas. Lo que ya se recibió sigue apuntando al documento
              con el que se registró en su momento; el número nuevo manda solo de acá en adelante.
            </p>
          )}
        </Modal>
      )}

      {confirmarEnvio && (
        <ConfirmarProveedor
          nombre={proveedorLabel(orden, proveedores)} codigo={orden.proveedorNo || proveedores.find((p) => p.id === orden.proveedorId)?.code || orden.proveedorId}
          resumen={`${cuenta(orden.lineas.length, "línea", "líneas")} · ${money(ordenTotalConIva(orden), orden.currencyCode)}`}
          enviando={procesando} sinAprobacion={sinAprobacion}
          etiqueta={sinAprobacion ? confirmarEnvio.etiqueta.replace("a aprobación", "y lanzar") : confirmarEnvio.etiqueta}
          onCancelar={() => setConfirmarEnvio(null)}
          onConfirmar={() => { const { msg } = confirmarEnvio; setConfirmarEnvio(null); void act("pendiente_aprobacion", msg); }}
        />
      )}

      {descartando && (
        <Modal title={`${orden.bcNumber ? "Anular" : "Descartar"} ${numeroOrden(orden)}`} onClose={() => setDescartando(false)} footer={
          <>
            <Button variant="outline" onClick={() => setDescartando(false)} disabled={procesando}>Cancelar</Button>
            <Button variant="red" onClick={() => void confirmarDescarte()} disabled={procesando || (!!orden.bcNumber && !motivoDescarte.trim())}>
              {procesando ? (orden.bcNumber ? "Anulando…" : "Descartando…") : (orden.bcNumber ? "Anular orden" : "Descartar borrador")}
            </Button>
          </>
        }>
          <p className="ds-body-sm" style={{ marginTop: 0 }}>
            Esta orden se arma sobre material de una solicitud, y mientras exista ese material figura como
            <span className="ds-strong"> ya ordenado</span>. Al {orden.bcNumber ? "anularla" : "descartarla"} vuelve a quedar
            <span className="ds-strong"> pendiente en la solicitud</span>: se puede volver a ordenar (a otro proveedor, por ejemplo)
            o devolvérselo al ingeniero.
          </p>
          {orden.bcNumber ? (
            <p className="ds-body-sm ds-pending-text">
              Ya existe en Business Central como <span className="ds-strong">{orden.bcNumber}</span>: ese pedido se <span className="ds-strong">borra</span> allá
              (BC deja un documento en ₡0,00 para no romper la numeración: es normal). Solo se anula si el pedido sigue Abierto y sin
              recepciones; si ya está lanzado o en aprobación, la app no lo toca y te lo dice.
            </p>
          ) : (
            <p className="ds-body-sm ds-muted">
              La orden desaparece del listado y queda el registro en el historial. No existe en Business Central, así que allá no hay nada que deshacer.
            </p>
          )}
          <Field label={orden.bcNumber ? "Motivo" : "Motivo (opcional)"}
            help={orden.bcNumber ? "Obligatorio: se borra un pedido en Business Central y dentro de un mes hay que poder explicar por qué." : "Queda en el historial: dentro de un mes explica por qué se descartó."}>
            <Textarea rows={2} value={motivoDescarte} maxLength={200}
              onChange={(e) => setMotivoDescarte(e.target.value)}
              placeholder={orden.bcNumber ? "Ej. se va a comprar a otro proveedor; este pedido quedó con el proveedor equivocado" : "Ej. se armó con el proveedor equivocado"} />
          </Field>
        </Modal>
      )}

      {devolviendo && (
        <Modal wide title={`Devolver material de ${numeroOrden(orden)} al ingeniero`} onClose={() => setDevolviendo(false)} footer={
          <>
            <Button variant="outline" onClick={() => setDevolviendo(false)} disabled={procesando}>Cancelar</Button>
            <Button variant="red" onClick={() => void confirmarDevolucion()} disabled={procesando || !elegidasDev.length || !motivoDev.trim()}>
              {procesando ? "Devolviendo…" : `Devolver ${cuenta(elegidasDev.length, "línea", "líneas")}`}
            </Button>
          </>
        }>
          <p className="ds-body-sm" style={{ marginTop: 0 }}>
            El material que elijas <span className="ds-strong">sale de esta orden</span> y vuelve a quedar pendiente en su
            solicitud, marcado como devuelto: el ingeniero lo ve en su bandeja de devoluciones con el motivo y lo corrige
            desde Producción. Cuando vuelva corregido, aparece acá en <span className="ds-strong">Devoluciones → Listas para ordenar</span>.
          </p>
          {orden.bcNumber && (
            <p className="ds-body-sm ds-pending-text">
              Esta orden ya existe en Business Central como {orden.bcNumber}: {dejaSinMaterial
                ? "al quedar sin material se descarta acá, pero el pedido de BC hay que darlo de baja allá (se avisa con el link)."
                : "las líneas que queden se le vuelven a empujar a BC."}
            </p>
          )}
          <div className="ds-table-wrap mt-2" style={{ boxShadow: "none" }}>
            <table className="ds-table">
              <thead><tr><th style={{ width: 40 }}></th><th>Material</th><th className="ds-num">Cantidad</th><th>Solicitud</th><th>Estado</th></tr></thead>
              <tbody>
                {orden.lineas.map((l) => {
                  const bloqueo = motivoNoDevolverLineaOrden(l);
                  return (
                    <tr key={l.id} style={bloqueo ? { opacity: 0.55 } : undefined}>
                      <td>
                        <Checkbox checked={!!selDev[l.id]} disabled={!!bloqueo}
                          aria-label={`Devolver ${l.descripcion}`}
                          onChange={(e) => setSelDev((m) => ({ ...m, [l.id]: e.target.checked }))} />
                      </td>
                      <td>
                        <div className="ds-clamp-2" style={{ maxWidth: 360 }}>{l.descripcion}</div>
                        <div className="ds-body-sm ds-muted">{l.articuloId}{l.variantCode ? ` · var. ${l.variantCode}` : ""}</div>
                      </td>
                      <td className="ds-num ds-body-sm">{num.format(l.cantidad)} {l.unidad}</td>
                      <td className="ds-body-sm ds-muted">{l.pedidoNumero ?? "—"}</td>
                      <td className="ds-body-sm ds-muted">{bloqueo || "se puede devolver"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {dejaSinMaterial && (
            <p className="ds-body-sm ds-pending-text mt-2">
              Vuelve TODO el material: esta orden se queda sin líneas y se descarta.
            </p>
          )}
          <Field label="Qué tiene que corregir" help="Lo lee el ingeniero en su bandeja de devoluciones. Sé concreto: es lo único que le dice qué hacer." className="mt-4">
            <Textarea rows={2} value={motivoDev} maxLength={200}
              onChange={(e) => setMotivoDev(e.target.value)}
              placeholder="Ej. falta la variante del tapón sanitario: decinos si va cementar o roscar" />
          </Field>
        </Modal>
      )}

      {cerrando && (
        <Modal title={`Cerrar ${numeroOrden(orden)}`} onClose={() => setCerrando(false)} footer={
          <>
            <Button variant="outline" onClick={() => setCerrando(false)} disabled={procesando}>Cancelar</Button>
            <Button onClick={() => void confirmarCierre()} disabled={procesando || !motivo}>
              {procesando ? "Cerrando…" : crearNueva ? "Cerrar y crear la nueva" : "Cerrar orden"}
            </Button>
          </>
        }>
          <div className="col gap-4">
            <p className="ds-body-sm">
              {pendiente.unidades > 0
                ? <>Quedan <span className="ds-strong">{num.format(pendiente.unidades)} {pendiente.unidades === 1 ? "unidad" : "unidades"}</span> sin recibir en {cuenta(pendiente.lineas, "línea", "líneas")}. La orden pasa a <span className="ds-strong">Completada</span> y sale de “por recibir”.</>
                : <>Esta orden ya se recibió completa. Pasa a <span className="ds-strong">Completada</span>.</>}
            </p>
            <Field label="Motivo del cierre">
              <Select value={motivo} onChange={(e) => setMotivo(e.target.value)} placeholder="Elegí un motivo…">
                {MOTIVOS.map((m) => <option key={m} value={m}>{m}</option>)}
              </Select>
            </Field>
            <Field label="Nota (opcional)">
              <Textarea rows={2} value={nota} onChange={(e) => setNota(e.target.value)} placeholder="Detalle para el historial" />
            </Field>
            {pendiente.unidades > 0 && (
              <div className="col gap-2">
                <Checkbox checked={crearNueva}
                  onChange={(e) => { setCrearNueva(e.target.checked); if (e.target.checked) { setDevolver(true); setCerrarSolis(false); } }}
                  label="Crear una orden nueva con lo pendiente (para comprárselo a otro proveedor)" />
                <Checkbox checked={devolver} disabled={crearNueva}
                  onChange={(e) => setDevolver(e.target.checked)}
                  label="Devolver lo pendiente a las solicitudes, para poder volver a comprarlo" />
                {/* Sin devolver el saldo, esas unidades quedan "ya ordenadas" y nadie
                    las puede volver a pedir sin abrir una solicitud nueva. */}
                {!devolver && <span className="ds-body-sm ds-muted">Ojo: si no las devolvés, esas unidades quedan consumidas y no van a aparecer para comprar de nuevo.</span>}
              </div>
            )}
            {/* Fuera del bloque de arriba a propósito: aunque la orden se haya
                recibido completa, a la solicitud le puede quedar material que nunca
                se ordenó, y ese es justo el que hay que dar de baja con el motivo. */}
            {solisAbiertas.length > 0 && (
              <div className="col gap-2">
                <Checkbox checked={cerrarSolis} disabled={crearNueva}
                  onChange={(e) => setCerrarSolis(e.target.checked)}
                  label={solisAbiertas.length === 1
                    ? `Archivar también la solicitud ${solisAbiertas[0].numero}`
                    : `Archivar también las solicitudes de origen (${solisAbiertas.map((pd) => pd.numero).join(", ")})`} />
                <span className="ds-body-sm ds-muted">
                  {crearNueva
                    ? "No se archiva junto con la orden nueva: esa orden sale de esta misma solicitud."
                    : cerrarSolis
                      ? "Lo que le quede sin ordenar se da por cancelado, y el motivo con la nota quedan en su historial."
                      : "Si no la archivás, lo que se devuelva le vuelve a aparecer al equipo como material por comprar."}
                </span>
              </div>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
