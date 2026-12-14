"use client";

import { useParams, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, Card, Checkbox, EmptyState, Field, Input, Modal, Persona, Select, Skeleton, Textarea, useToast } from "@/components/ui";
import { IconChevronDown, IconWarning } from "@/components/icons";
import { DateField } from "@/components/date-field";
import { DestinoLinea, DestinoOrden } from "@/components/destino-linea";
import { useStore } from "@/lib/store";
import { useOrden } from "@/lib/use-orden";
import { useVolver } from "@/lib/use-volver";
import { cuenta, componerNotaRevision, MOTIVOS_NC, MOTIVOS_REVISION, esLineaCargo, esLineaRecibible, esNombreObraVacio, etiquetaTipoLinea, formatDate, money, distribuirCargo, num, ordenAlmacenes, ordenBadge, ordenLineaImporte, ordenLineaPendiente, ordenRecibidoPct, todayISO, numeroOrden } from "@/lib/helpers";
import { codigoDeItem } from "@/lib/unidad";
import { comprimirFoto, pesoLegible } from "@/lib/foto";
import type { FotoComprimida } from "@/lib/foto";
import type { MotivoNC, OrdenLinea } from "@/lib/types";
import type { MotivoRevision } from "@/lib/helpers";
import { AvisoContraComprobante, useComprobanteDeFactura } from "@/components/contra-comprobante";
import { contraComprobante, puedeAceptar, textoDiferencia, type DescuadreAceptado } from "@/lib/contra-comprobante";
import { explicarFacturaYaUsada, queHacerConFacturaYaUsada, tituloFacturaYaUsada } from "@/lib/factura-ajena";
import { faltaParaRegistrar, unirConY } from "@/lib/falta-para-registrar";
import { avisoDeLiquidacion, estadoDeLiquidacion, type EstadoLiq, type LiquidacionVista } from "@/lib/liquidacion-vista";

// Una opción de BC (código + nombre) para los selects de "pago con tarjeta". Mismo
// shape que OpcionBc de lib/bc.ts, acá local para no importar server-only al cliente.
type OpcionBc = { code: string; name: string };

// Resumen que se muestra al terminar de registrar ("cómo quedó en BC").
// `aInventario` es lo que DEBE subir el stock: la compra para almacén Y, desde el 9
// dic 2026, el ARTÍCULO de una obra, que ya no viaja con Proyecto sino que entra al
// almacén de la obra (ver `llevaProyectoEnBc` en lib/bc.ts). `aObra` es lo que NO
// sube el stock: el SERVICIO con obra (lleva Proyecto + Tarea y BC lo carga a la obra
// al registrar) y el artículo de consumo directo que la app liquidó a su tarea en el
// mismo registro (ver lib/liquidar-obra.ts).
// OJO con las unidades: `antes`/`despues` los devuelve BC en la unidad BASE del
// ítem (gramos), mientras que lo recibido está en la unidad de COMPRA de la línea
// (estañones). Por eso se guarda el factor: sin convertir, el chequeo
// "después = antes + recibido" salía ⚠️ aunque BC hubiera hecho todo bien.
type InvItem = { itemNo: string; desc: string; antes: number | null; recibido: number; aInventario: number; aObra: number; despues?: number | null;
  unidad?: string; unidadBase?: string; factor?: number };
// Lo que se compró PARA una obra. `alAlmacen`: artículo que entró al almacén de la
// obra; si no, servicio cargado a la obra y su tarea. `estadoLiq`: qué pasó con la
// liquidación a la tarea (consumo directo, ver lib/liquidar-obra.ts); sin él, el
// artículo queda en el almacén para liquidar con boleta (obra sin tarea).
type ConsumoObra = { obra: string; obraNombre?: string; taskNo?: string; itemNo?: string; desc: string; unidad: string; cantidad: number; importe: number; alAlmacen: boolean;
  tipo?: string; variantCode?: string; jobNo?: string; estadoLiq?: EstadoLiq; motivoLiq?: string };
// Lo que va a la obra y por eso NO sube el stock: el servicio, y el artículo que se
// liquidó a su tarea (o que BC cargó a la obra en el mismo registro).
const noSubeStock = (c: ConsumoObra) => !c.alAlmacen || c.estadoLiq === "liquidado" || c.estadoLiq === "cargado";
const aObraDe = (consumo: ConsumoObra[], itemNo: string) =>
  consumo.filter((c) => c.itemNo === itemNo && noSubeStock(c)).reduce((s, c) => s + c.cantidad, 0);
// Lo que se factura AHORA, línea por línea, con la obra de cada una. Alimenta las
// líneas que viajan a BC y el resumen final (inventario vs. consumo).
type DetalleLinea = { l: OrdenLinea; qty: number; obra: { codigo: string; nombre?: string } | null };
// Por qué dijo NO Business Central, tal como lo diagnostica /api/bc/registrar.
// "reintentable" es el caso de siempre; "factura-duplicada" y "pedido-no-existe"
// pueden significar que BC YA tiene el movimiento (yaEnBc) y que reintentar no va a
// servir nunca (ver diagnosticarFalloBc). "factura-ya-usada" es lo contrario: el
// N.º de factura ya lo usó en BC OTRO pedido (o una factura anulada), esta
// recepción NO se registró y no hay nada que conciliar — hay que registrarla con
// otro N.º (ver lib/factura-ajena.ts).
type DiagBc = {
  motivo?: "factura-duplicada" | "pedido-no-existe" | "reintentable" | "factura-ya-usada";
  yaEnBc?: boolean;
  pedido?: "existe" | "no-existe" | "sin-respuesta" | null;
  facturaBc?: { numero: string; vendorNo: string; fecha: string; total: number; estado: string; pedido?: string | null; anuladaCon?: string } | null;
};

// Cuántas fotos de la factura se pueden adjuntar (igual que el límite de la API).
const MAX_FOTOS = 4;

export default function RegistrarFacturaPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  // volver = pantalla anterior, con su filtro (el rótulo se ajusta solo)
  const { volver, etiqueta: volverTexto } = useVolver("/facturacion", "Volver a órdenes por recibir");
  const toast = useToast();
  const { pedidos, proveedores, recepciones, registrarRecepcion, guardarFotosRecepcion, marcarNotasCredito, role, cargando, modoApi, recargar } = useStore();
  // La vista se elige por ROL, no por ancho de pantalla: Contabilidad usa la TABLA
  // (escritorio) y Bodega (Pedro) usa siempre las TARJETAS. La excepción es Amazon:
  // ahí Contabilidad también usa las tarjetas (ver vistaSimple, más abajo), para que
  // el pago con tarjeta vaya en esa misma pantalla.
  const esContabilidad = role === "contabilidad";

  // La orden se pide SOLA si la carga grande todavía no llegó: abrir una orden no
  // espera a que bajen las otras 449 (ver lib/use-orden.ts).
  const orden = useOrden(id);

  // Lo que Bodega recibe y factura en esta pantalla: material, y también RECURSO y
  // ACTIVO FIJO, que se liquidan de una vez acá igual que el material (una compra
  // directa puede ser un servicio o un activo, y también llevan cantidad y precio).
  // El CARGO queda aparte: no se recibe, BC lo reparte entre las demás al registrar.
  const recibibles = (orden?.lineas ?? []).filter(esLineaRecibible);
  const cargo = (orden?.lineas ?? []).find(esLineaCargo);
  // Para MOSTRAR: solo las líneas que todavía tienen pendiente (lo ya recibido
  // completo no aparece) y SIEMPRE en orden alfabético. Los cálculos usan `recibibles`.
  const recibiblesVisibles = recibibles
    .filter((l) => ordenLineaPendiente(l) > 1e-9)
    .sort((a, b) => a.descripcion.localeCompare(b.descripcion, "es"));

  const [recibir, setRecibir] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    (orden?.lineas ?? []).filter(esLineaRecibible).forEach((l) => {
      init[l.id] = String(ordenLineaPendiente(l));
    });
    return init;
  });
  // El estado de arriba se calcula UNA vez; si la orden llegó después del primer
  // render (modo API: el bootstrap tarda), el mapa quedaba vacío y todas las
  // cantidades salían en blanco. Esto completa SOLO las líneas que falten — nunca
  // pisa lo que Bodega ya escribió — y también cubre una línea agregada después.
  useEffect(() => {
    if (!orden) return;
    setRecibir((r) => {
      let falta = false;
      const next = { ...r };
      for (const l of orden.lineas) {
        if (!esLineaRecibible(l) || next[l.id] !== undefined) continue;
        next[l.id] = String(ordenLineaPendiente(l));
        falta = true;
      }
      return falta ? next : r;
    });
  }, [orden]);

  const [numeroFactura, setNumeroFactura] = useState("");
  // CONFIRMACIÓN de "Recibir sin factura": antes era un clic y el material quedaba
  // recibido en BC sin decir por qué. Ahora se ve qué entra, se anota el N.º de la
  // factura (si vino) y el motivo, y recién ahí se recibe. Lo escrito se conserva si
  // BC frena el registro: al volver a abrir no hay que escribirlo otra vez.
  const [revision, setRevision] = useState<{ abierta: boolean; factura: string; motivo: MotivoRevision | ""; detalle: string }>(
    { abierta: false, factura: "", motivo: "", detalle: "" });
  // Bodega no ve "Recibir sin factura" de entrada: primero abre esta pregunta.
  const [sinFacturaAbierto, setSinFacturaAbierto] = useState(false);
  const [fechaFactura, setFechaFactura] = useState(todayISO());
  const [fechaRegistro, setFechaRegistro] = useState(todayISO());
  const [fechaRecepcion, setFechaRecepcion] = useState(todayISO());
  // Las tres fechas se mueven juntas cuando cambia la de la factura (Contabilidad
  // después puede separar recepción y registro).
  const ponerFechaFactura = (v: string) => { setFechaFactura(v); setFechaRegistro(v); setFechaRecepcion(v); };

  // EL COMPROBANTE QUE EL PROVEEDOR MANDÓ AL CORREO, si ya llegó: de ahí sale la fecha
  // de emisión REAL. Antes el "coincide ✓" solo comparaba dos fechas que la persona
  // misma tecleó — Contabilidad, nov 2026: con una fecha que no era la de la factura, la
  // pantalla igual decía que coincidía. Se busca un rato después de dejar de escribir,
  // no en cada tecla; si no aparece (o aparecen dos), no se dice nada.
  const [comprobante, setComprobante] = useComprobanteDeFactura(numeroFactura,
    orden ? { nombre: orden.proveedorNombre ?? "", codigo: orden.proveedorNo || orden.proveedorId || "" } : null);
  // El motivo que dio quien registra cuando el total no cuadra con ese comprobante
  // (ver components/contra-comprobante.tsx). Viaja al servidor, que lo vuelve a revisar.
  const [descuadreAceptado, setDescuadreAceptado] = useState<DescuadreAceptado | null>(null);
  const [preview, setPreview] = useState(false);
  const [guardando, setGuardando] = useState(false);
  // Confirmación de lo que pasó en BC: stock antes → después (inventario) y el
  // material que se consumió directo en una obra.
  // despues: number = stock BC verificado · null = BC no devolvió · undefined = verificando.
  const [confirmInv, setConfirmInv] = useState<null | { items: InvItem[]; consumo: ConsumoObra[]; bcFacturaNo?: string; liq?: LiquidacionVista | null }>(null);
  const [reintentandoLiq, setReintentandoLiq] = useState(false);
  // BC rechazó el registro porque YA lo tiene (factura ya registrada allá, o pedido
  // ya completado y por eso borrado). Reintentar no sirve: lo que falta es guardar la
  // recepción en la app, y eso lo decide Bodega acá. Guarda todo lo necesario para
  // terminar el registro sin volver a pasar por BC.
  const [conciliar, setConciliar] = useState<null | {
    diag: DiagBc; error: string; lineas: { ordenLineaId: string; cantidadRecibida: number }[];
    items: string[]; antes: Record<string, number | null>; detalle: DetalleLinea[];
    // El registro en BC salió BIEN recién, en esta misma pantalla, y lo que falló fue
    // el guardado de acá. No es "BC ya lo tenía de antes": es una factura que se
    // acaba de postear y que hay que terminar de guardar, y decirlo distinto importa
    // porque acá no hay ninguna duda de que el movimiento existe.
    soloGuardado?: boolean;
  }>(null);
  // El pedido de la orden NO está en BC (sondeado al abrir la pantalla). No es lo
  // mismo que "BC no contesta": con esto, registrar va a fallar seguro, así que se
  // avisa ANTES de que Bodega llene todo. false mientras no se sepa.
  const [bcSinPedido, setBcSinPedido] = useState(false);
  // El pedido no está en BC porque YA se registró allá (factura(s) y montos). Es el
  // caso bueno de los dos, y el que le dice a Bodega exactamente qué número escribir
  // para que la app le ofrezca conciliar en vez de mandarla a reintentar a ciegas.
  const [bcYaRegistrado, setBcYaRegistrado] = useState<null | { total: number; currencyCode: string; facturas: { numero: string; fecha: string }[] }>(null);
  // El servidor comprobó contra BC que una o más líneas de esta factura NO se
  // pueden registrar allá (el pedido no las tiene, la variante no calza, o no
  // queda saldo). Es un aviso que se QUEDA: el codeunit de BC se salta esas líneas
  // sin decir nada, y así se registró CP-005172 con ₡22.820 de menos.
  // Los frenos que el servidor comprueba contra BC antes de mover un peso:
  // "lineas" (no están en el pedido o no hay saldo), "proveedor" (el pedido de allá
  // es de otro proveedor), "no-lanzado" (en BC sigue Abierto), "dimensiones" (el CC
  // de la línea choca con el que su almacén amarra en BC) y "config" (la combinación
  // almacén × grupo de registro no está dada de alta en BC, CP-005759). Todos se
  // muestran en el MISMO aviso que se queda en pantalla: ninguno se arregla
  // reintentando, y cada uno dice a quién avisarle. "ficha" es una ficha maestra de
  // BC a medio llenar (PROV-000477 sin grupo registro negocio).
  const [frenoBc, setFrenoBc] = useState<null | { error: string; problemas: string[]; tipo: "lineas" | "proveedor" | "no-lanzado" | "dimensiones" | "config" | "ficha" | "fecha" | "precio" | "tarjeta" }>(null);
  // Sonda al ABRIR: ¿está el pedido en BC? Si BC contesta que no lo tiene, registrar
  // va a fallar seguro — y es mejor decirlo antes de que Bodega cuente el camión
  // entero. "BC no contesta" NO cuenta como ausencia (eso se arregla solo), por eso
  // se mira `motivo` y no la falta de totales.
  useEffect(() => {
    const bcNo = orden?.bcNumber;
    if (!bcNo) { setBcSinPedido(false); return; }
    let vivo = true;
    fetch(`/api/bc/orden-totales?orderNo=${encodeURIComponent(bcNo)}`)
      .then((r) => r.json())
      .then((d) => {
        if (!vivo) return;
        // "registrado" cuenta como ausencia para el aviso —registrar va a fallar
        // igual—, pero se dice distinto: ahí el material YA entró en BC.
        setBcSinPedido(d?.motivo === "no-existe" || d?.motivo === "registrado");
        setBcYaRegistrado(d?.motivo === "registrado" ? (d.registrado ?? null) : null);
      })
      .catch(() => { /* BC no contesta: no se avisa nada */ });
    return () => { vivo = false; };
  }, [orden?.bcNumber]);

  // Líneas marcadas para NOTA DE CRÉDITO (dañado / menos cantidad / precio distinto).
  // Cantidad y precio se toman por defecto de la línea; Bodega elige el tipo y deja
  // un comentario (nota) de qué pasó con esa línea.
  const [marcadas, setMarcadas] = useState<Record<string, { motivo: MotivoNC; cantidad: string; precio: string; nota: string }>>({});
  const marcarLinea = (l: { id: string; cantidad: number; precioUnitario: number }) =>
    setMarcadas((m) => ({ ...m, [l.id]: { motivo: "precio_distinto", cantidad: String(recibir[l.id] || l.cantidad), precio: l.precioUnitario != null ? String(Math.round(l.precioUnitario * 100) / 100) : "", nota: "" } }));
  const quitarMarca = (id: string) => setMarcadas((m) => { const n = { ...m }; delete n[id]; return n; });
  const setMarca = (id: string, patch: Partial<{ motivo: MotivoNC; cantidad: string; precio: string; nota: string }>) =>
    setMarcadas((m) => ({ ...m, [id]: { ...m[id], ...patch } }));
  // Menú kebab (⋮) abierto por línea (id de la línea, o null).
  const [menuOpen, setMenuOpen] = useState<string | null>(null);
  // Cerrar el menú kebab con la tecla Escape (a11y).
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuOpen(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menuOpen]);
  // Popup de nota de crédito (borrador): se edita acá y se confirma con "Guardar".
  // No expande la línea; es un modal aparte (tipo + comentario).
  const [ncModal, setNcModal] = useState<null | { lineId: string; descripcion: string; motivo: MotivoNC; cantidad: string; precio: string; nota: string }>(null);
  // Aviso a Contabilidad: esta factura trae un cargo de producto adicional (flete
  // u otro) que Kattya debe agregar. Bodega recibe y registra la factura igual.
  const [avisarCargo, setAvisarCargo] = useState(false);
  const [cargoAvisoDesc, setCargoAvisoDesc] = useState("");
  const [cargoAvisoMonto, setCargoAvisoMonto] = useState("");
  const cargoAvisoPayload = () => avisarCargo && cargoAvisoDesc.trim()
    ? { nota: cargoAvisoDesc.trim(), monto: Number(cargoAvisoMonto) || undefined }
    : undefined;
  // Foto de la factura física: se comprime en el navegador (lib/foto.ts) y se
  // guarda con la recepción. Es respaldo para Contabilidad, no bloquea nada.
  const [fotos, setFotos] = useState<FotoComprimida[]>([]);
  const [fotoOcupado, setFotoOcupado] = useState(false);

  // PAGO CON TARJETA (SOLO Contabilidad, TODAS las órdenes). Antes de registrar, la app le pone al pedido en BC
  // la forma de pago (la tarjeta) y una dimensión en el encabezado. Las opciones salen
  // de /api/bc/tarjeta-opciones; el write lo hace el codeunit al registrar. Antes era
  // solo Amazon; se abrió a todas porque hay otros proveedores (p. ej. Easy Box) que
  // también se pagan con tarjeta con el mismo TM / Gasto de Tarjeta (decisión de David).
  const esAmazon = useMemo(() => {
    const cod = (orden?.proveedorNo || orden?.proveedorId || "").toUpperCase();
    const nom = (orden?.proveedorNombre || "").toUpperCase();
    return cod === "PROV-000121" || nom.includes("AMAZON");
  }, [orden?.proveedorNo, orden?.proveedorId, orden?.proveedorNombre]);
  // Vista simplificada estilo Bodega (TARJETAS + una sola fecha): Bodega siempre, y
  // Contabilidad (Kattya) también cuando la orden es de Amazon, para que el pago con
  // tarjeta vaya en la misma pantalla. En las demás órdenes, Contabilidad sigue con la
  // tabla de escritorio y las 3 fechas. "Ahorita solo Amazon" (decisión de David).
  const vistaSimple = !esContabilidad || esAmazon;
  const [tarjetaOn, setTarjetaOn] = useState(false);
  const [tarjeta, setTarjeta] = useState("");
  const [dimCode, setDimCode] = useState("TM");
  const [dimValue, setDimValue] = useState("");
  const [tOpc, setTOpc] = useState<null | { formas: OpcionBc[]; dimensiones: OpcionBc[] }>(null);
  const [tValores, setTValores] = useState<Record<string, OpcionBc[]>>({});

  // Carga inicial de opciones: tarjetas, las 3 dimensiones y los valores de la
  // dimensión por defecto (TM). De una vez deja escogido el valor de gasto de tarjetas.
  useEffect(() => {
    if (!esContabilidad) return;
    let vivo = true;
    fetch("/api/bc/tarjeta-opciones")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("opciones"))))
      .then((d) => {
        if (!vivo) return;
        setTOpc({ formas: d.formas ?? [], dimensiones: d.dimensiones ?? [] });
        const def = String(d.dimDefault ?? "TM");
        setDimCode(def);
        setTValores((m) => ({ ...m, [def]: d.valores ?? [] }));
        const gasto = (d.valores ?? []).find((v: OpcionBc) => v.code === "G-GASTOS TARJETAS" || /tarjeta/i.test(v.name));
        if (gasto) setDimValue(gasto.code);
      })
      .catch(() => { /* sin opciones: los selects quedan vacíos y el registro los exige */ });
    return () => { vivo = false; };
  }, [esContabilidad]);

  // Valores de la dimensión escogida (cascada): se traen cuando cambia y no están aún.
  useEffect(() => {
    if (!esContabilidad || !tarjetaOn || !dimCode || tValores[dimCode]) return;
    let vivo = true;
    fetch(`/api/bc/tarjeta-opciones?dim=${encodeURIComponent(dimCode)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("valores"))))
      .then((d) => { if (vivo) setTValores((m) => ({ ...m, [dimCode]: d.valores ?? [] })); })
      .catch(() => { /* queda vacío */ });
    return () => { vivo = false; };
  }, [esContabilidad, tarjetaOn, dimCode, tValores]);
  const fileRef = useRef<HTMLInputElement>(null);
  async function elegirFotos(files: FileList | null) {
    if (!files?.length) return;
    const libres = MAX_FOTOS - fotos.length;
    if (libres <= 0) { toast(`Ya adjuntaste el máximo de ${MAX_FOTOS} fotos.`, "error"); return; }
    setFotoOcupado(true);
    try {
      const nuevas: FotoComprimida[] = [];
      for (const f of Array.from(files).slice(0, libres)) nuevas.push(await comprimirFoto(f));
      setFotos((p) => [...p, ...nuevas]);
    } catch (e: any) {
      toast(String(e?.message ?? e), "error");
    } finally {
      setFotoOcupado(false);
      if (fileRef.current) fileRef.current.value = "";   // permite volver a elegir el mismo archivo
    }
  }
  // Sube las fotos de una recepción ya registrada. Nunca lanza: devuelve el
  // texto que se le agrega al toast (la recepción ya quedó hecha).
  async function subirFotos(recepcionId: string): Promise<string> {
    if (!fotos.length) return "";
    try {
      const n = await guardarFotosRecepcion(recepcionId, fotos);
      return n ? ` · ${cuenta(n, "foto de la factura guardada", "fotos de la factura guardadas")}` : "";
    } catch (e: any) {
      return ` · OJO: la foto de la factura NO se guardó (${String(e?.message ?? e)})`;
    }
  }

  // ¿esta recepción completa toda la orden?
  const completaOrden = useMemo(() => {
    if (!orden) return false;
    return recibibles.every((l) => {
      const rec = Number(recibir[l.id] || 0);
      return l.cantidadRecibida + rec >= l.cantidad - 1e-9;
    });
  }, [orden, recibibles, recibir]);

  // El precio proviene de la orden (BC). Bodega NO lo edita: la factura usa ese precio.
  const importeRecibir = (l: { id: string; precioUnitario: number; descuentoPct?: number }) =>
    Number(recibir[l.id] || 0) * l.precioUnitario * (1 - (l.descuentoPct ?? 0) / 100);
  const subtotalRecibido = useMemo(
    () => recibibles.reduce((s, l) => s + importeRecibir(l), 0),
    [recibibles, recibir]
  );
  // El flete ORIGINAL de la orden (el que puso proveeduría) va en la PRIMERA
  // factura, repartido entre los materiales que se reciben en esa entrega — no
  // espera a completar. En entregas siguientes ya está facturado: no se re-cobra.
  // Bodega NO agrega fletes: eso lo maneja Proveeduría (Angie) o Contabilidad.
  const nadaRecibidoAun = useMemo(
    () => recibibles.every((l) => (l.cantidadRecibida ?? 0) <= 1e-9),
    [recibibles]
  );
  // El importe del cargo es CANTIDAD × PRECIO, no el precio unitario. Un cargo
  // no siempre viene como 1 × monto: el "Servicio de corte" de CP-005449 son
  // 17 × ₡1 121,00 = ₡19 057,00 (así lo arma la pantalla de compra directa y
  // así viaja a BC). Leerlo como precio unitario dejaba esa factura ₡17 936
  // por debajo del papel del proveedor — y el total con IVA, ₡20 267 abajo.
  const fleteAplicado = nadaRecibidoAun && cargo ? ordenLineaImporte(cargo) : 0;
  const totalFactura = subtotalRecibido + fleteAplicado;
  // IVA de la factura: por línea según su ivaPct + IVA del flete (BC aplica IVA
  // también al cargo). Así la app muestra el mismo total con IVA que BC.
  const ivaFactura = useMemo(
    () => recibibles.reduce((s, l) => s + importeRecibir(l) * ((l.ivaPct ?? 0) / 100), 0)
      + fleteAplicado * ((cargo?.ivaPct ?? 0) / 100),
    [recibibles, recibir, fleteAplicado, cargo] // eslint-disable-line react-hooks/exhaustive-deps
  );
  const totalConIva = totalFactura + ivaFactura;
  const algoRecibido = recibibles.some((l) => Number(recibir[l.id] || 0) > 0);
  // EL TOTAL CONTRA EL PAPEL: lo que va a quedar en BC contra el XML que mandó el
  // proveedor al correo. Si no cuadra, el botón se apaga hasta que alguien que pueda
  // diga por qué (lib/contra-comprobante.ts); el servidor lo vuelve a revisar igual.
  const contraXml = algoRecibido ? contraComprobante(comprobante, totalConIva, orden?.currencyCode) : null;
  const contraCorreo = !contraXml || contraXml.cuadra ? null
    : !puedeAceptar(contraXml.diferencia, role) ? "no_cuadra" as const
    : descuadreAceptado ? null : "falta_motivo" as const;
  // Lo que le falta a la factura para poder registrarla. Apaga el botón Y se muestra
  // debajo: antes el botón se ponía gris sin decir por qué (Bodega, nov 2026, con el
  // N.º de factura vacío arriba de todo, fuera de la pantalla).
  const falta = faltaParaRegistrar({ algoRecibido, numeroFactura, tarjetaOn, tarjeta, dimCode, dimValue, contraCorreo });
  const irANumeroFactura = () => {
    const el = document.getElementById("numero-factura-proveedor") as HTMLInputElement | null;
    if (!el) return;
    const quieto = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ behavior: quieto ? "auto" : "smooth", block: "center" });
    el.focus({ preventScroll: true });
  };
  const fechasCoinciden = fechaFactura === fechaRegistro;

  if (!orden) {
    // Durante la carga inicial (SQL) el store todavía está vacío: skeleton en vez
    // de decirle a Bodega "Orden no encontrada" (se veía al abrir el link directo
    // o al recargar con red lenta).
    if (cargando) {
      return <main className="page"><div className="col gap-4" aria-busy="true">
        <Skeleton style={{ display: "block", width: 260, height: 30, borderRadius: 8 }} />
        <Skeleton style={{ display: "block", width: 340, height: 16, borderRadius: 6 }} />
        <Skeleton style={{ display: "block", width: "100%", height: 180, borderRadius: 16, marginTop: 8 }} />
        <Skeleton style={{ display: "block", width: "100%", height: 260, borderRadius: 16 }} />
      </div></main>;
    }
    return <><main className="page"><EmptyState icon={<IconWarning size={24} />} title="Orden no encontrada." /></main></>;
  }
  const prov = proveedores.find((p) => p.id === orden.proveedorId);
  // Cuando la orden reparte el material entre varios almacenes, el dato del
  // encabezado no alcanza: cada tarjeta de línea dice el suyo. Con un solo almacén
  // (el caso normal) el encabezado ya lo cubre y no se repite en cada línea.
  const variosAlmacenes = ordenAlmacenes(orden).length > 1;

  // distribución del flete sobre lo recibido (informativo)
  const distrib = fleteAplicado
    ? distribuirCargo(fleteAplicado, recibibles.map((l) => ({ ...l, cantidad: Number(recibir[l.id] || 0) })))
    : {};

  // Setear "a recibir" acotado a [0, pendiente] (lo usa el selector − valor + móvil).
  const setQty = (l: { id: string }, n: number, pend: number) =>
    setRecibir((r) => ({ ...r, [l.id]: String(Math.max(0, Math.min(n, pend))) }));
  const recibirTodoPend = () => setRecibir(Object.fromEntries(recibibles.map((l) => [l.id, String(ordenLineaPendiente(l))])));
  const limpiarCant = () => setRecibir(Object.fromEntries(recibibles.map((l) => [l.id, "0"])));

  // Bloque "marcar para nota de crédito" (compartido tabla desktop + tarjeta móvil):
  // tipo de nota + comentario por línea. Cantidad y precio se toman de la línea.
  const ncMark = (l: { id: string }) => (
    <div className="nc-mark nc-mark--stack">
      <div className="nc-mark__row">
        <span className="nc-mark__label">Nota de crédito</span>
        <Select value={marcadas[l.id].motivo} onChange={(e) => setMarca(l.id, { motivo: e.target.value as MotivoNC })} style={{ minWidth: 168 }}>
          {MOTIVOS_NC.map((mo) => <option key={mo.v} value={mo.v}>{mo.label}</option>)}
        </Select>
        <button type="button" className="link-btn nc-mark__quitar" onClick={() => quitarMarca(l.id)}>Quitar</button>
      </div>
      <div className="nc-mark__row">
        <Textarea rows={2} style={{ width: "100%" }} aria-label="Comentario de la nota de crédito"
          placeholder="Comentario: qué pasó con esta línea (opcional)…"
          value={marcadas[l.id].nota} onChange={(e) => setMarca(l.id, { nota: e.target.value })} />
      </div>
    </div>
  );

  // Abrir el popup de nota de crédito para una línea (borrador desde lo ya marcado).
  // La cantidad arranca en lo que se recibe y el precio en el de la orden; según el
  // tipo el popup pide el precio de la factura (precio distinto) o la cantidad.
  const abrirNc = (l: { id: string; descripcion: string; cantidad?: number; precioUnitario?: number }) => {
    const ex = marcadas[l.id];
    setNcModal({
      lineId: l.id, descripcion: l.descripcion,
      motivo: ex?.motivo ?? "precio_distinto",
      cantidad: ex?.cantidad ?? String(recibir[l.id] || l.cantidad || ""),
      precio: ex?.precio ?? (l.precioUnitario != null ? String(Math.round(l.precioUnitario * 100) / 100) : ""),
      nota: ex?.nota ?? "",
    });
    setMenuOpen(null);
  };
  // Confirmar el popup: guarda tipo + cantidad + precio + comentario en la línea.
  const guardarNc = () => {
    if (!ncModal) return;
    setMarcadas((m) => ({
      ...m,
      [ncModal.lineId]: { motivo: ncModal.motivo, cantidad: ncModal.cantidad, precio: ncModal.precio, nota: ncModal.nota },
    }));
    setNcModal(null);
  };

  // Obra de una línea = su Job No., y NADA MÁS. Es lo único que hace que BC cargue el
  // material como CONSUMO de la obra en lugar de meterlo al inventario.
  //
  // Antes, si la línea no traía Job No. se caía al destino de la solicitud. Pero ese
  // destino es el ALMACÉN / centro de costo (INF-HDAII, F-MAD-NUE): con eso, una
  // compra para stock salía en el resumen como "consumido en obra" y encima se
  // saltaba la verificación de existencias, que es justo la línea que hay que
  // verificar. Desde que la orden distingue almacén de obra, no hay nada que adivinar.
  const obraDeLinea = (l: OrdenLinea): { codigo: string; nombre?: string } | null => {
    const codigo = (l.proyecto ?? "").trim();
    if (!codigo) return null;
    const ped = pedidos.find((p) =>
      (l.pedidoLineaId && p.lineas.some((pl) => pl.id === l.pedidoLineaId)) ||
      (!!l.pedidoNumero && p.numero === l.pedidoNumero));
    // El nombre de obra suele venir "POR DEFINIR" de BC: en ese caso no se muestra.
    const nombre = ped && (ped.obraCodigo ?? "").trim() === codigo && !esNombreObraVacio(ped.obraNombre)
      ? ped.obraNombre?.trim() : undefined;
    return { codigo, nombre };
  };

  // Item.Type de BC por artículo ("Inventory", "Service"…), leído junto con el stock
  // de ANTES. Decide si una línea de obra entró al almacén de la obra (artículo) o se
  // cargó directo a la tarea (servicio). Sin dato = artículo de inventario, que es lo
  // que la app manda sin Proyecto (y el 97 % del catálogo).
  const tiposItem = useRef<Record<string, string | null>>({});
  const esServicio = (itemNo?: string) => {
    const t = itemNo ? tiposItem.current[itemNo] : null;
    return !!t && t !== "Inventory";
  };

  // Stock total (todas las ubicaciones) por artículo, desde BC — para confirmar
  // el "antes → después" al registrar. null = BC no devolvió stock.
  async function stockDeItems(items: string[], conTipo = false): Promise<Record<string, number | null>> {
    const pares = await Promise.all(items.map(async (it) => {
      try {
        const r = await fetch(`/api/bc/existencias?itemNo=${encodeURIComponent(it)}${conTipo ? "&conTipo=1" : ""}`);
        const d = await r.json().catch(() => ({}));
        if (r.ok && d.tipo !== undefined) tiposItem.current[it] = d.tipo ?? null;
        if (!r.ok || !Array.isArray(d.existencias)) return [it, null] as const;
        return [it, d.existencias.reduce((s: number, e: any) => s + (Number(e.cantidad) || 0), 0)] as const;
      } catch { return [it, null] as const; }
    }));
    return Object.fromEntries(pares);
  }

  // La recepción, lista para que la GUARDE EL SERVIDOR en la misma llamada que
  // postea a BC (ver lib/guardado-tras-bc.ts). Solo en modo API: en mock los datos
  // viven en el navegador y los ids no son numéricos, así que ahí se sigue guardando
  // como siempre, después y del lado del cliente.
  function recepcionParaServidor(
    lineas: { ordenLineaId: string; cantidadRecibida: number }[],
    p: { numeroFactura: string; total: number; nota?: string },
  ) {
    if (!modoApi || !orden) return undefined;
    return {
      idOrdenCompra: Number(orden.id),
      numeroFactura: p.numeroFactura,
      fechaFactura, fechaRecepcion, fechaRegistro,
      total: p.total,
      nota: p.nota || undefined,
      lineas: lineas.map((l) => ({ idOrdenCompraDet: Number(l.ordenLineaId), cantidadRecibida: l.cantidadRecibida })),
    };
  }

  async function registrar() {
    if (!numeroFactura.trim()) { toast("Ingresá el número de factura.", "error"); return; }
    if (!algoRecibido) { toast("Indicá al menos una cantidad a recibir.", "error"); return; }
    if (avisarCargo && !cargoAvisoDesc.trim()) { toast("Escribí qué cargo de producto trae la factura para avisarle a Contabilidad (o desmarcá la casilla).", "error"); return; }
    const excede = recibibles.find((l) => Number(recibir[l.id] || 0) > ordenLineaPendiente(l) + 1e-9);
    if (excede) { toast(`No podés recibir más de lo pendiente en "${excede.descripcion}".`, "error"); return; }
    // Factura repetida en la misma orden: casi siempre es un doble registro o un
    // error de dedo, y en contabilidad se termina pagando dos veces.
    const yaRegistrada = recepciones.some(
      (r) => r.ordenId === orden!.id && (r.numeroFactura ?? "").trim().toLowerCase() === numeroFactura.trim().toLowerCase()
    );
    if (yaRegistrada) {
      toast(`La factura ${numeroFactura.trim()} ya está registrada en esta orden. Revisá "Facturas digitadas".`, "error");
      return;
    }
    // Pago con tarjeta: si está marcado, los tres datos son obligatorios (van al pedido
    // de BC antes de postear). Sin ellos no se puede, mejor avisar que mandar a medias.
    if (tarjetaOn && (!tarjeta || !dimCode || !dimValue)) {
      toast("Completá la tarjeta, la dimensión y el valor del pago con tarjeta (o desmarcá la casilla).", "error");
      return;
    }
    const lineas = recibibles
      .filter((l) => Number(recibir[l.id] || 0) > 0)
      .map((l) => ({ ordenLineaId: l.id, cantidadRecibida: Number(recibir[l.id]) }));
    if (nadaRecibidoAun && cargo) lineas.push({ ordenLineaId: cargo.id, cantidadRecibida: cargo.cantidad });
    // Detalle de lo que se factura ahora, con la obra de cada línea: alimenta tanto
    // las líneas que viajan a BC como el resumen final (inventario vs. consumo).
    const detalle = recibibles
      .filter((l) => Number(recibir[l.id] || 0) > 0 && l.articuloId)
      .map((l) => ({ l, qty: Number(recibir[l.id]), obra: obraDeLinea(l) }));
    // Líneas para BC: cantidad recibida en esta factura por línea. El TIPO viaja
    // con cada una: el codeunit busca la línea del pedido por N.º y por tipo, y sin
    // eso una línea de recurso o de activo fijo no calza con ninguna línea de
    // artículo y el registro se aborta ("el pedido no tiene esta línea").
    const bcLineas = detalle.map((d) => ({ itemNo: d.l.articuloId as string, qty: d.qty, variantCode: d.l.variantCode, tipo: d.l.tipo }));

    setGuardando(true);
    const items = [...new Set(bcLineas.map((l) => l.itemNo))];
    // ¿Esta orden va a BC? (tiene N.º allá y hay artículos que mandar). Si no va, se
    // guarda solo acá, como siempre.
    if (!orden!.bcNumber || !bcLineas.length) {
      await guardarLocal({
        // Los dos casos se ven MUY distinto y antes salían iguales: sin N.º de BC la
        // orden no va a BC y punto; CON N.º de BC y sin líneas que mandar, lo que pasó
        // es que ninguna línea recibida tiene artículo — y eso hay que decirlo, porque
        // el registro queda solo acá y BC no se entera de nada.
        aviso: orden!.bcNumber
          ? " · OJO: NO se registró nada en BC (ninguna línea recibida tiene artículo). Quedó guardado solo en la app."
          : " · (la orden no tiene N.º de BC, no se registró en BC)",
        bcOk: false, lineas, items, antes: {}, detalle,
      });
      return;
    }
    let aviso = ""; let bcOk = false; let diag: DiagBc | null = null; let bcFacturaNo = "";
    // Id de la recepción que el SERVIDOR ya guardó (modo API), y el motivo si no pudo.
    let recepcionYa: string | undefined; let errorLocal = "";
    // Lo que pasó con la liquidación a la obra (consumo directo), si la orden lo tiene.
    let liquidacion: LiquidacionVista | undefined;
    const antes = await stockDeItems(items, true); // stock ANTES de registrar (y el tipo de cada artículo)
    try {
      // Registrar (Recibir + Facturar) en BC con todos sus movimientos contables.
      const r = await fetch("/api/bc/registrar", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderNo: orden!.bcNumber, vendorInvoiceNo: numeroFactura.trim(), lineas: bcLineas, postingDate: fechaRegistro,
          // Solo para poder BUSCAR en BC la factura ya registrada si BC dice que
          // existe, y mostrarle a Bodega cuál es. No cambia lo que se postea.
          vendorNo: orden!.proveedorNo || orden!.proveedorId,
          // Para el freno de proveedor: el servidor lee la orden y coteja contra el
          // encabezado del pedido en BC. Va el id, no el proveedor, porque el freno
          // no puede depender de lo que mande el navegador.
          ordenId: orden!.id,
          // Y la recepción, para que el servidor la guarde apenas BC confirme, sin
          // depender de que este navegador llegue a hacer un segundo viaje.
          recepcion: recepcionParaServidor(lineas, { numeroFactura: numeroFactura.trim(), total: totalFactura }),
          // Pago con tarjeta (Contabilidad, cualquier orden): forma de pago + dimensión que
          // el servidor le pone al pedido ANTES de postear (ver /api/bc/registrar). Solo si está marcado.
          tarjeta: tarjetaOn && esContabilidad ? { paymentMethodCode: tarjeta, dimCode, dimValueCode: dimValue } : undefined,
          // Para el freno contra el comprobante del correo: el total que se ve en
          // pantalla y, si no cuadra, por qué (ver lib/freno-comprobante.ts).
          totalConIva: Math.round(totalConIva * 100) / 100,
          descuadreAceptado: descuadreAceptado ?? undefined,
        }),
      });
      const d = await r.json().catch(() => ({} as any));
      if (r.ok) {
        // BC devuelve el N.º del documento que quedó registrado allá. Cuando el
        // codeunit no lo dice, la ruta cae a "Registrado", que no es un número:
        // eso no se guarda ni se muestra como si lo fuera.
        const posted = String(d.postedNo ?? "").trim();
        bcFacturaNo = posted && !/^(registrado|ok)$/i.test(posted) ? posted : "";
        aviso = ` · registrada en BC (${posted || "OK"})`; bcOk = true;
        if (d.recepcionId) recepcionYa = String(d.recepcionId);
        errorLocal = String(d.errorLocal ?? "");
        if (d.liquidacion) liquidacion = d.liquidacion as LiquidacionVista;
      }
      else if (d?.frenoComprobante) {
        // El total no cuadra con la factura del correo y la pantalla no lo había visto
        // (la búsqueda no llegó a tiempo): se pone el comprobante que encontró el
        // servidor y el aviso aparece solo, con lo que hay que hacer.
        if (d.comprobante) setComprobante(d.comprobante);
        toast(String(d.error ?? "El total no cuadra con la factura que llegó al correo.").split("\n")[0], "error");
        setTimeout(() => document.getElementById("contra-correo")?.scrollIntoView({ block: "center" }), 50);
        setGuardando(false);
        return;
      }
      else if (d?.frenoLineas || d?.frenoEncabezado || d?.frenoDimensiones || d?.frenoConfigBc || d?.frenoFichaBc || d?.frenoFechaBc || d?.frenoPrecio || d?.frenoTarjeta) {
        // El servidor comprobó contra BC que esto NO se puede registrar: las líneas
        // no están en el pedido / no queda saldo, el pedido de allá es de OTRO
        // proveedor, o todavía no está lanzado en BC. Ninguno se concilia ni se
        // reintenta a ciegas. Va a un aviso que se queda en pantalla, porque es
        // exactamente el error que se perdía en un toast de 3 segundos.
        setFrenoBc({
          error: String(d.error ?? ""), problemas: (d.problemas ?? []) as string[],
          tipo: d?.frenoTarjeta ? "tarjeta" : d?.frenoPrecio ? "precio" : d?.frenoFechaBc ? "fecha" : d?.frenoFichaBc ? "ficha" : d?.frenoConfigBc ? "config" : d?.frenoDimensiones ? "dimensiones" : d?.frenoNoLanzado ? "no-lanzado" : d?.frenoProveedor ? "proveedor" : "lineas",
        });
        setGuardando(false);
        return;
      }
      else { aviso = ` · NO se pudo registrar en BC: ${d.error ?? r.status}`; diag = d as DiagBc; }
    } catch (e: any) { aviso = ` · BC no disponible: ${String(e?.message ?? e)}`; }
    if (!bcOk) {
      // BC no confirmó: NO se registra localmente ni se mueve la orden, queda "por
      // recibir". PERO hay dos "no" contra los que reintentar no sirve NUNCA: BC ya
      // tiene la factura, o el pedido ya no existe allá porque se completó (al
      // completarlo, BC borra el pedido). Ahí lo que falta es guardar la recepción
      // acá, y eso se decide en el diálogo de conciliación — no reintentando.
      if (diag?.motivo && diag.motivo !== "reintentable") {
        setConciliar({ diag, error: aviso.replace(/^ · NO se pudo registrar en BC: /, ""), lineas, items, antes, detalle });
        setGuardando(false);
        return;
      }
      toast(`No se registró: ${aviso.replace(/^ · /, "") || "BC no confirmó el movimiento"}. La orden queda por recibir para reintentar.`, "error");
      setGuardando(false);
      return;
    }
    if (errorLocal && !recepcionYa) {
      // Lo peor que podía pasar antes —BC registrado y la app en cero, sin que nadie
      // se enterara— ahora llega acá con nombre y apellido: el N.º del documento que
      // BC registró y el motivo por el que no se guardó. El diálogo lo termina de
      // guardar SIN volver a postear.
      setConciliar({
        diag: { motivo: "factura-duplicada", yaEnBc: true, pedido: "no-existe",
          facturaBc: bcFacturaNo ? { numero: bcFacturaNo, vendorNo: orden!.proveedorNo || orden!.proveedorId || "", fecha: fechaRegistro, total: totalFactura, estado: "Registrada" } : null },
        error: errorLocal, lineas, items, antes, detalle, soloGuardado: true,
      });
      setGuardando(false);
      return;
    }
    await guardarLocal({ aviso, bcOk: true, lineas, items, antes, detalle, bcFacturaNo, recepcionYa, liquidacion });
  }

  // La parte LOCAL del registro: la recepción en la app, la foto de la factura y las
  // líneas marcadas para nota de crédito. Se llama con lo de BC YA resuelto —
  // registrado ahora, conciliado porque BC ya lo tenía, o una orden que no va a BC—,
  // así que acá no se vuelve a hablar con BC. `nota` queda en la bitácora.
  async function guardarLocal(p: {
    aviso: string; bcOk: boolean; nota?: string; bcFacturaNo?: string;
    lineas: { ordenLineaId: string; cantidadRecibida: number }[];
    items: string[]; antes: Record<string, number | null>; detalle: DetalleLinea[];
    // La recepción que el servidor YA guardó junto con el posteo a BC. Cuando viene,
    // acá no se vuelve a crear nada: solo se releen los datos y se sigue con lo que
    // va después (foto, notas de crédito, el resumen de inventario).
    recepcionYa?: string;
    liquidacion?: LiquidacionVista;
  }) {
    const { aviso, bcOk, items, antes, detalle } = p;
    setGuardando(true);
    try {
      const rec = p.recepcionYa
        ? { id: p.recepcionYa }
        : await registrarRecepcion({
            ordenId: orden!.id, numeroFactura: numeroFactura.trim(),
            fechaFactura, fechaRecepcion, fechaRegistro, total: totalFactura, lineas: p.lineas,
            cargoAviso: cargoAvisoPayload(), nota: p.nota, bcFacturaNo: p.bcFacturaNo,
          });
      // El store no se enteró (la recepción la creó el servidor): sin esto la pantalla
      // seguiría mostrando la orden como estaba antes de recibir.
      if (p.recepcionYa) await recargar().catch(() => { /* el toast igual dice que se guardó */ });
      // Foto de la factura: va aparte y después (la recepción ya está hecha).
      const avisoFoto = await subirFotos(rec.id);
      // Líneas marcadas → notas de crédito (no bloquea el registro).
      const nc = recibibles.filter((l) => marcadas[l.id]).map((l) => ({ ordenLineaId: l.id, articuloNo: l.articuloId, descripcion: l.descripcion, motivo: marcadas[l.id].motivo, cantidad: Number(marcadas[l.id].cantidad) || 0, precioUnitario: Number(marcadas[l.id].precio) || 0, nota: marcadas[l.id].nota || undefined }));
      // No debe tumbar el registro (la factura ya viajó a BC), pero SÍ hay que
      // avisar: si esto falla en silencio, Bodega marcó líneas para nota de crédito
      // y Contabilidad nunca las ve.
      let avisoNc = "";
      if (nc.length) {
        try { await marcarNotasCredito(orden!.id, numeroOrden(orden!), orden!.proveedorNombre ?? prov?.nombre, nc); }
        catch (e: any) { avisoNc = ` · OJO: no se pudieron guardar las ${cuenta(nc.length, "línea marcada", "líneas marcadas")} para nota de crédito (${String(e?.message ?? e)}). Avisale a Contabilidad.`; }
      }
      const falloBc = aviso.includes("NO se pudo") || aviso.includes("no disponible") || aviso.includes("conciliada");
      toast(`Factura ${numeroFactura} registrada${completaOrden ? " — orden completada" : " (parcial)"}${aviso}${cargoAvisoPayload() ? " · se avisó a Contabilidad del cargo adicional" : ""}${avisoNc}${avisoFoto}`, falloBc || avisoNc || avisoFoto.includes("OJO") ? "info" : "success");
      if (bcOk) {
        // Lo comprado PARA una obra, por línea (un item puede ir a dos obras): el
        // artículo de consumo directo entró al almacén de la obra y se liquidó a su
        // tarea; el servicio, cargado a la obra y su tarea.
        const consumo: ConsumoObra[] = detalle.filter((d) => d.obra).map((d) => {
          const liq = estadoDeLiquidacion({ tipo: d.l.tipo, itemNo: d.l.articuloId, variantCode: d.l.variantCode, obra: d.l.proyecto, taskNo: d.l.taskNo, maquinaNo: d.l.maquinaNo }, p.liquidacion);
          return {
            obra: d.obra!.codigo, obraNombre: d.obra!.nombre, taskNo: d.l.taskNo,
            itemNo: d.l.articuloId, desc: d.l.descripcion, unidad: d.l.unidad, cantidad: d.qty,
            importe: importeRecibir(d.l) + (distrib[d.l.id] ?? 0),
            alAlmacen: !esServicio(d.l.articuloId),
            tipo: d.l.tipo, variantCode: d.l.variantCode, jobNo: d.l.proyecto,
            estadoLiq: liq.estado, motivoLiq: liq.motivo,
          };
        });
        // Mostramos el modal de inmediato (antes + facturado) y desbloqueamos; la
        // verificación del stock "después" en BC se consulta en segundo plano (no
        // re-bloquea el POST ya lento). despues=undefined → "verificando…".
        setConfirmInv({
          bcFacturaNo: p.bcFacturaNo,
          liq: p.liquidacion ?? null,
          items: items.map((it) => {
            const dels = detalle.filter((d) => d.l.articuloId === it);
            const qty = dels.reduce((s, d) => s + d.qty, 0);
            const aObra = aObraDe(consumo, it);
            const l0 = dels[0]?.l;
            return {
              itemNo: it, desc: l0?.descripcion ?? it, antes: antes[it] ?? null,
              recibido: qty, aObra, aInventario: qty - aObra, despues: undefined,
              unidad: l0?.unidad, unidadBase: l0?.unidadBase, factor: l0?.factorCompra,
            };
          }),
          consumo,
        });
        setGuardando(false);
        stockDeItems(items)
          .then((despues) => setConfirmInv((prev) => prev && { ...prev, items: prev.items.map((x) => ({ ...x, despues: despues[x.itemNo] ?? null })) }))
          .catch(() => setConfirmInv((prev) => prev && { ...prev, items: prev.items.map((x) => ({ ...x, despues: null })) }));
      } else {
        router.push(`/facturacion`);
      }
    } catch (e: any) {
      toast(String(e?.message ?? e), "error");
      setGuardando(false);
    }
  }

  // Reintenta la liquidación a la obra de lo que quedó en su almacén (BC no contestó,
  // el proyecto estaba bloqueado…). No vuelve a registrar nada: solo consume lo que
  // sigue abierto de esa recepción, así que darle dos veces no consume doble.
  async function reintentarLiquidacion() {
    const recepcionNo = confirmInv?.liq?.recepcion;
    if (!recepcionNo || reintentandoLiq) return;
    setReintentandoLiq(true);
    try {
      const r = await fetch("/api/bc/liquidar-obra", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ordenId: orden!.id, recepcionNo, postingDate: fechaRegistro }),
      });
      const d = await r.json().catch(() => ({} as any));
      if (!d?.liquidacion) { toast(String(d?.error ?? `No se pudo liquidar (BC respondió ${r.status}). Probá de nuevo en un rato.`), "error"); return; }
      const liq = d.liquidacion as LiquidacionVista;
      // Se calcula FUERA del setState: el updater de React no corre en el momento, y
      // el aviso de abajo necesita saber ya cuántas quedaron.
      const consumo: ConsumoObra[] = (confirmInv?.consumo ?? []).map((c) => {
        if (c.estadoLiq !== "pendiente") return c;
        const e = estadoDeLiquidacion({ tipo: c.tipo, itemNo: c.itemNo, variantCode: c.variantCode, obra: c.jobNo, taskNo: c.taskNo }, liq, true);
        return { ...c, estadoLiq: e.estado, motivoLiq: e.motivo };
      });
      setConfirmInv((prev) => prev && {
        ...prev, liq: { ...liq, recepcion: liq.recepcion || recepcionNo }, consumo,
        items: prev.items.map((x) => {
          const aObra = aObraDe(consumo, x.itemNo);
          return { ...x, aObra, aInventario: x.recibido - aObra, despues: undefined };
        }),
      });
      const quedan = consumo.filter((c) => c.estadoLiq === "pendiente").length;
      toast(quedan ? `Todavía ${quedan === 1 ? "queda 1 línea" : `quedan ${quedan} líneas`} sin liquidar: ${liq.error ?? liq.pendientes[0]?.motivo ?? "BC no confirmó"}.` : "Listo: liquidado a la obra y su tarea.", quedan ? "error" : "success");
      // El stock cambió (lo liquidado sale del almacén de la obra): se vuelve a leer.
      const its = confirmInv?.items.map((x) => x.itemNo) ?? [];
      stockDeItems(its)
        .then((despues) => setConfirmInv((prev) => prev && { ...prev, items: prev.items.map((x) => ({ ...x, despues: despues[x.itemNo] ?? null })) }))
        .catch(() => setConfirmInv((prev) => prev && { ...prev, items: prev.items.map((x) => ({ ...x, despues: null })) }));
    } catch (e: any) {
      toast(`No se pudo liquidar: ${String(e?.message ?? e)}`, "error");
    } finally {
      setReintentandoLiq(false);
    }
  }

  // Lo mismo que se revisa antes de recibir, sea con factura o a revisión. Se corre
  // ANTES de abrir la confirmación: no tiene sentido escribir el motivo de algo que
  // igual no se va a poder recibir.
  function puedeRecibirEnRevision(): boolean {
    if (!algoRecibido) { toast("Indicá al menos una cantidad a recibir.", "error"); return false; }
    if (avisarCargo && !cargoAvisoDesc.trim()) { toast("Escribí qué cargo de producto trae la factura para avisarle a Contabilidad (o desmarcá la casilla).", "error"); return false; }
    const excede = recibibles.find((l) => Number(recibir[l.id] || 0) > ordenLineaPendiente(l) + 1e-9);
    if (excede) { toast(`No podés recibir más de lo pendiente en "${excede.descripcion}".`, "error"); return false; }
    return true;
  }

  function abrirRevision() {
    if (!puedeRecibirEnRevision()) return;
    // El N.º que ya estaba escrito arriba es casi siempre el de esta factura.
    setRevision((r) => ({ ...r, abierta: true, factura: r.factura || numeroFactura.trim() }));
  }

  function confirmarRevision() {
    if (!revision.motivo || (revision.motivo === "otro" && !revision.detalle.trim())) return;
    const nota = componerNotaRevision(revision.factura, revision.motivo, revision.detalle);
    setRevision((r) => ({ ...r, abierta: false }));
    void recibirEnRevision(nota);
  }

  // MODO 2: el material llegó bien pero la factura viene con problemas. Se recibe
  // el material (BC: solo recepción) y la factura queda EN REVISIÓN para Kattya.
  // `nota` = N.º de factura y motivo de la confirmación (ver componerNotaRevision):
  // va a la bitácora de la recepción, de donde lo lee Archivo.
  async function recibirEnRevision(nota: string) {
    if (!puedeRecibirEnRevision()) return;
    const lineas = recibibles
      .filter((l) => Number(recibir[l.id] || 0) > 0)
      .map((l) => ({ ordenLineaId: l.id, cantidadRecibida: Number(recibir[l.id]) }));
    const bcLineas = recibibles
      .filter((l) => Number(recibir[l.id] || 0) > 0 && l.articuloId)
      .map((l) => ({ itemNo: l.articuloId as string, qty: Number(recibir[l.id]), variantCode: l.variantCode, tipo: l.tipo }));

    setGuardando(true);
    let aviso = ""; let bcOk = false; let diag: DiagBc | null = null;
    // Lo que el servidor ya guardó (y su N.º de recepción en BC, para poder nombrarlo
    // si el guardado de acá falla: ese material YA entró y no se recibe dos veces).
    let recepcionYa: string | undefined; let errorLocal = ""; let receiptNo = "";
    try {
      if (orden!.bcNumber && bcLineas.length) {
        try {
          const r = await fetch("/api/bc/recibir", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              orderNo: orden!.bcNumber, lineas: bcLineas, postingDate: fechaRecepcion, ordenId: orden!.id,
              vendorNo: orden!.proveedorNo || orden!.proveedorId,
              // Igual que al registrar: la recepción la guarda el servidor apenas BC
              // confirme. Acá el hueco era peor —sin N.º de factura no hay cómo
              // preguntarle después a BC si esto entró—, así que este es justo el
              // movimiento que no se puede perder entre dos viajes.
              recepcion: recepcionParaServidor(lineas, { numeroFactura: "", total: subtotalRecibido, nota }),
            }),
          });
          const d = await r.json().catch(() => ({}));
          if (r.ok) {
            aviso = ` · recibido en BC (${d.receiptNo ?? "OK"})`; bcOk = true;
            if (d.recepcionId) recepcionYa = String(d.recepcionId);
            errorLocal = String(d.errorLocal ?? "");
            receiptNo = String(d.receiptNo ?? "");
            // Lo de consumo directo se liquida a su obra y tarea apenas entra.
            aviso += avisoDeLiquidacion((d as any).liquidacion as LiquidacionVista | undefined);
          }
          else if ((d as any)?.frenoLineas || (d as any)?.frenoEncabezado || (d as any)?.frenoDimensiones || (d as any)?.frenoConfigBc || (d as any)?.frenoFichaBc || (d as any)?.frenoPrecio) {
            // Mismo tratamiento que al registrar: esto no se reintenta, se corrige.
            // Va al aviso que se queda en pantalla y no se guarda nada.
            setFrenoBc({
              error: String((d as any).error ?? ""), problemas: ((d as any).problemas ?? []) as string[],
              tipo: (d as any).frenoPrecio ? "precio" : (d as any).frenoFichaBc ? "ficha" : (d as any).frenoConfigBc ? "config" : (d as any).frenoDimensiones ? "dimensiones" : (d as any).frenoNoLanzado ? "no-lanzado" : (d as any).frenoProveedor ? "proveedor" : "lineas",
            });
            setGuardando(false);
            return;
          }
          else { aviso = ` · NO se pudo recibir en BC: ${d.error ?? r.status}`; diag = d as DiagBc; }
        } catch (e: any) { aviso = ` · BC no disponible: ${String(e?.message ?? e)}`; }
      } else if (!orden!.bcNumber) {
        aviso = " · (sin N.º de BC, no se recibió en BC)";
      }
      // Si va a BC pero BC no confirmó, no recibimos localmente: queda por recibir.
      // Salvo que BC ya no tenga el pedido: ahí reintentar no va a servir nunca y
      // mandar a reintentar es mentirle a Bodega (acá no hay N.º de factura, así que
      // no se puede confirmar si ya se recibió allá — eso lo dice el mensaje).
      if (orden!.bcNumber && bcLineas.length && !bcOk) {
        toast(diag?.motivo === "pedido-no-existe"
          ? `No se recibió: Business Central ya no tiene el pedido ${orden!.bcNumber}. Puede que la recepción ya esté registrada allá (al completarse, BC borra el pedido). Revisalo en BC antes de volver a intentar, y avisale a Proveeduría.`
          : `No se recibió: ${aviso.replace(/^ · /, "") || "BC no confirmó el movimiento"}. La orden queda por recibir para reintentar.`, "error");
        setGuardando(false);
        return;
      }
      // Si el servidor ya la guardó (lo normal en modo API), acá no se crea nada. Si
      // no pudo, se intenta desde el navegador: es otra ruta y otra conexión, así que
      // un bache de un lado no tiene por qué serlo del otro.
      let rec: { id: string };
      if (recepcionYa) {
        rec = { id: recepcionYa };
        await recargar().catch(() => { /* el toast igual dice que se recibió */ });
      } else {
        try {
          rec = await registrarRecepcion({
            ordenId: orden!.id, numeroFactura: "", fechaFactura, fechaRecepcion, fechaRegistro,
            total: subtotalRecibido, lineas, facturaEnRevision: true, nota,
            cargoAviso: cargoAvisoPayload(),
          });
        } catch (e: any) {
          // El material YA entró en BC. Lo que falta es solo el guardado de acá, y hay
          // que decirlo con esas palabras: volver a darle "recibir" lo metería DOS
          // VECES al inventario de BC.
          if (bcOk) {
            throw new Error(
              `El material YA se recibió en Business Central${receiptNo ? ` (recepción ${receiptNo})` : ""}, pero NO se pudo guardar acá: `
              + `${String(e?.message ?? e)}${errorLocal && errorLocal !== String(e?.message ?? e) ? ` (el servidor ya lo había intentado: ${errorLocal})` : ""}. `
              + `NO le des recibir de nuevo —lo recibiría dos veces en BC—: `
              + `volvé a entrar en un momento y guardalo, o avisale a Proveeduría.`
            );
          }
          throw e;
        }
      }
      const avisoFoto = await subirFotos(rec.id);
      const nc = recibibles.filter((l) => marcadas[l.id]).map((l) => ({ ordenLineaId: l.id, articuloNo: l.articuloId, descripcion: l.descripcion, motivo: marcadas[l.id].motivo, cantidad: Number(marcadas[l.id].cantidad) || 0, precioUnitario: Number(marcadas[l.id].precio) || 0, nota: marcadas[l.id].nota || undefined }));
      // No debe tumbar el registro (la factura ya viajó a BC), pero SÍ hay que
      // avisar: si esto falla en silencio, Bodega marcó líneas para nota de crédito
      // y Contabilidad nunca las ve.
      let avisoNc = "";
      if (nc.length) {
        try { await marcarNotasCredito(orden!.id, numeroOrden(orden!), orden!.proveedorNombre ?? prov?.nombre, nc); }
        catch (e: any) { avisoNc = ` · OJO: no se pudieron guardar las ${cuenta(nc.length, "línea marcada", "líneas marcadas")} para nota de crédito (${String(e?.message ?? e)}). Avisale a Contabilidad.`; }
      }
      const falloBc = aviso.includes("NO se pudo") || aviso.includes("no disponible") || aviso.includes("OJO");
      toast(`Material recibido — factura EN REVISIÓN${aviso}${cargoAvisoPayload() ? " · se avisó a Contabilidad del cargo adicional" : ""}${avisoNc}${avisoFoto}`, falloBc || avisoNc || avisoFoto.includes("OJO") ? "info" : "success");
      router.push(`/facturacion`);
    } catch (e: any) {
      toast(String(e?.message ?? e), "error");
      setGuardando(false);
    }
  }

  return (
    <>
      <main className={vistaSimple ? "page" : "page page--wide"} style={vistaSimple ? { maxWidth: 760 } : undefined}>
        <button type="button" className="back-link" onClick={volver}>{volverTexto}</button>
        <div className="page__head">
          <div className="page__title">
            <div className="row gap-3">
              <h1 className="ds-heading">Registrar factura · {numeroOrden(orden)}</h1>
              <Badge tone={ordenBadge(orden.estado).tone}>{ordenBadge(orden.estado).label}</Badge>
            </div>
            <p className="ds-muted">{orden.proveedorNombre ?? prov?.nombre} · recibido {ordenRecibidoPct(orden)}%</p>
            {/* A qué almacén entra lo que se recibe: la razón del reclamo de Bodega —
                el proveedor no trae la OC y el material se descarga donde no toca.
                En la tabla de escritorio hay columna "Almacén", pero es hide-mobile y
                Bodega recibe desde el celular, así que acá va fijo y a la vista. */}
            <DestinoOrden orden={orden} className="mt-2" />
            {/* Quién armó la orden. Acá es donde se decide si la factura que se tiene
                en la mano calza o hay que ir a preguntarle a alguien: antes había que
                salirse a "Todas las órdenes" o abrir el Historial de la otra pantalla
                de detalle, porque esta no lo pinta. */}
            <Persona rotulo="Creada por" nombre={orden.creadoPor} />
          </div>
        </div>

        {/* BC contestó y NO tiene el pedido de esta orden. Registrar va a fallar
            seguro, así que se dice acá arriba y no después de llenar todo. El botón
            NO se desactiva a propósito: si lo que pasó es que ya se registró allá,
            el intento es justo lo que abre el diálogo para conciliarlo. */}
        {frenoBc && (
          <div className="ds-callout ds-callout--red mb-4" role="alert">
            <span className="ds-callout__icon"><IconWarning /></span>
            <div>
              <div className="ds-callout__title">
                {frenoBc.tipo === "proveedor"
                  ? <>El pedido {orden.bcNumber} en Business Central es de OTRO proveedor</>
                  : frenoBc.tipo === "no-lanzado"
                  ? <>El pedido {orden.bcNumber} todavía no está lanzado en Business Central</>
                  : frenoBc.tipo === "dimensiones"
                  ? <>Business Central rechazó las dimensiones del pedido {orden.bcNumber}</>
                  : frenoBc.tipo === "config"
                  ? <>A Business Central le falta una cuenta para registrar el pedido {orden.bcNumber}</>
                  : frenoBc.tipo === "ficha"
                  ? <>Una ficha de Business Central está incompleta</>
                  : frenoBc.tipo === "fecha"
                  ? <>Business Central tiene cerrado el periodo de esa fecha</>
                  : frenoBc.tipo === "precio"
                  ? <>NO se registró: en Business Central el pedido {orden.bcNumber} no tiene los montos de la orden</>
                  : <>NO se registró: Business Central no tiene estas líneas en el pedido {orden.bcNumber}</>}
              </div>
              <div className="ds-callout__body">
                {frenoBc.tipo === "proveedor" ? (
                  <>
                    <div style={{ margin: "6px 0 8px" }}>{frenoBc.error}</div>
                    Registrarlo así le cargaría esta compra a la <span className="ds-strong">cuenta por pagar de otro proveedor</span>,
                    y eso después solo se deshace con una nota de crédito. Avisale a Proveeduría: hay que ver
                    si al pedido le cambiaron el proveedor en BC o si la orden quedó apuntando al pedido
                    equivocado. Nada se guardó.
                  </>
                ) : frenoBc.tipo === "tarjeta" ? (
                  <>
                    <div style={{ margin: "6px 0 8px", whiteSpace: "pre-line" }}>{frenoBc.error}</div>
                    No se pudo preparar el <span className="ds-strong">pago con tarjeta</span> en Business Central: la
                    forma de pago o el valor de dimensión que escogiste no calzan (o el valor está bloqueado). BC no
                    registró nada — corregí la selección y volvé a intentar.
                  </>
                ) : frenoBc.tipo === "dimensiones" ? (
                  <>
                    <div style={{ margin: "6px 0 8px", whiteSpace: "pre-line" }}>{frenoBc.error}</div>
                    El centro de costo que lleva la línea y el que su almacén exige en BC no pueden convivir, y eso
                    BC lo revisa <span className="ds-strong">solo al registrar</span>: por eso el pedido se creó y se
                    lanzó sin chistar, y el “no” aparece recién acá. Reintentar va a dar exactamente el mismo error —
                    esto se corrige en Business Central. Nada se guardó.
                  </>
                ) : frenoBc.tipo === "config" ? (
                  <>
                    <div style={{ margin: "6px 0 8px", whiteSpace: "pre-line" }}>{frenoBc.error}</div>
                    Es la primera vez que esta combinación pasa por acá, y en Business Central nadie le
                    definió todavía la <span className="ds-strong">cuenta contable</span> donde cae el
                    movimiento. No es un error tuyo, no es la orden y no es la factura: reintentar va a dar
                    exactamente el mismo error hasta que Contabilidad agregue esa cuenta en BC. Nada se guardó.
                  </>
                ) : frenoBc.tipo === "ficha" ? (
                  <>
                    <div style={{ margin: "6px 0 8px", whiteSpace: "pre-line" }}>{frenoBc.error}</div>
                    La ficha se creó en Business Central sin uno de los campos que BC exige para mover
                    plata, y eso <span className="ds-strong">no se ve hasta que se usa</span>. No es un error
                    tuyo ni de la orden: reintentar va a dar exactamente el mismo error hasta que
                    completen la ficha allá. Nada se guardó.
                  </>
                ) : frenoBc.tipo === "fecha" ? (
                  <>
                    <div style={{ margin: "6px 0 8px", whiteSpace: "pre-line" }}>{frenoBc.error}</div>
                    Business Central solo deja registrar dentro de un <span className="ds-strong">rango de fechas
                    abierto</span>, y el de esta fecha está cerrado — pasa sobre todo al cambiar de mes. No es un
                    error tuyo ni de la orden: cambiá la fecha de registro por una del periodo abierto, o esperá a
                    que Contabilidad abra el rango. Nada se guardó.
                  </>
                ) : frenoBc.tipo === "precio" ? (
                  <>
                    <ul style={{ margin: "6px 0 8px 18px" }}>
                      {frenoBc.problemas.map((p, i) => <li key={i}>{p}</li>)}
                    </ul>
                    Al registrar, la app le manda a BC el artículo y la cantidad: el <span className="ds-strong">precio y el
                    IVA los pone la línea del pedido en BC</span>. Si no son los de la orden, la factura de compra queda
                    por un monto que acá nadie dijo y eso después solo se arregla con una nota de crédito. Avisale a
                    Proveeduría: si el precio bueno es el de la orden, lo repone en BC con <span className="ds-strong">«Reponer
                    precio en BC»</span>, en la orden; si el bueno es el de BC, corrige la orden. Después volvé a intentar. Nada se guardó.
                  </>
                ) : frenoBc.tipo === "no-lanzado" ? (
                  <>
                    <div style={{ margin: "6px 0 8px" }}>{frenoBc.error}</div>
                    La orden figura aprobada acá, pero el <span className="ds-strong">lanzamiento en Business Central
                    todavía no entró</span>, y BC no deja recibir contra un pedido sin lanzar. No es un error tuyo
                    y no hace falta reintentar a ciegas: avisale a Aprobación para que lance el pedido, y volvé
                    a intentar cuando esté Lanzado. Nada se guardó.
                  </>
                ) : (
                  <>
                    <ul style={{ margin: "6px 0 8px 18px" }}>
                      {frenoBc.problemas.map((p, i) => <li key={i}>{p}</li>)}
                    </ul>
                    Si se registrara igual, BC saltaría esas líneas <span className="ds-strong">sin avisar</span>: la app diría
                    “recibido” y el material nunca entraría al inventario ni a la factura de compra. Corregí el
                    pedido en BC (o la orden con Proveeduría) y volvé a intentar. Nada se guardó.
                  </>
                )}
                <div className="mt-2">
                  <Button variant="outline" size="sm" onClick={() => setFrenoBc(null)}>Entendido</Button>
                </div>
              </div>
            </div>
          </div>
        )}

        {bcSinPedido && (
          <div className={`ds-callout mb-4 ${bcYaRegistrado ? "ds-callout--yellow" : "ds-callout--red"}`} role="status">
            <span className="ds-callout__icon"><IconWarning /></span>
            <div>
              <div className="ds-callout__title">
                {bcYaRegistrado
                  ? <>Esta compra YA se registró en Business Central</>
                  : <>Business Central ya no tiene el pedido {orden.bcNumber}</>}
              </div>
              <div className="ds-callout__body">
                {bcYaRegistrado ? (
                  <>
                    BC tiene {bcYaRegistrado.facturas.map((f) => f.numero).join(", ")}
                    {bcYaRegistrado.facturas[0]?.fecha ? ` del ${formatDate(bcYaRegistrado.facturas[0].fecha)}` : ""} contra el pedido {orden.bcNumber},
                    por <span className="ds-strong">{money(bcYaRegistrado.total, bcYaRegistrado.currencyCode || orden.currencyCode)}</span> con IVA:
                    el material ya entró y la contabilidad ya está hecha. Lo único que falta es guardarlo acá.
                    Escribí el N.º de factura del proveedor, poné las cantidades que llegaron y dale{" "}
                    <span className="ds-strong">Registrar factura</span>: la app lo detecta y te ofrece guardar la recepción
                    sin volver a registrarla en BC.
                  </>
                ) : (
                  <>
                    Puede ser que <span className="ds-strong">esta recepción ya se registró allá</span> (cuando un pedido se recibe y
                    factura completo, BC lo borra), o que el número que guardó la app no llegó a existir.
                    Si la factura ya está en BC, escribí su número y dale <span className="ds-strong">Registrar factura</span>: la app lo
                    detecta y te ofrece guardar la recepción acá sin volver a registrarla. Si no, avisale a Proveeduría.
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        <Card>
          <h3 className="ds-subtitle" style={{ marginBottom: 16 }}>Datos de la factura</h3>
          <div className="grid-2">
            <Field label="N.º de factura del proveedor">
              <Input id="numero-factura-proveedor" value={numeroFactura} onChange={(e) => setNumeroFactura(e.target.value)} placeholder="Ej. F-0099281" />
            </Field>
            <Field label="Fecha de la factura"
              warning={!!comprobante && comprobante.fechaEmision !== fechaFactura}
              help={!comprobante ? undefined
                : comprobante.fechaEmision === fechaFactura
                  ? `Coincide con el comprobante que llegó al correo (${money(comprobante.total, comprobante.moneda)}) ✓`
                  : <>
                      El comprobante que llegó al correo es del {formatDate(comprobante.fechaEmision)}
                      {" "}({money(comprobante.total, comprobante.moneda)}).{" "}
                      <button type="button" className="link-btn link-btn--sm"
                        onClick={() => ponerFechaFactura(comprobante.fechaEmision)}>
                        Usar esa fecha
                      </button>
                    </>}>
              <DateField value={fechaFactura} onChange={ponerFechaFactura} />
            </Field>
            {/* Una sola fecha (recepción y registro se llevan por detrás igual a la
                factura) en Bodega, y también en Contabilidad cuando la orden es de
                Amazon. En las demás órdenes de Contabilidad se editan las tres. */}
            {vistaSimple && (
              <div className="ds-body-sm ds-muted" style={{ gridColumn: "1 / -1", marginTop: -6 }}>
                Se usa también como fecha de recepción en bodega y de registro contable.
              </div>
            )}
            {!vistaSimple && <>
              <Field label="Fecha de recepción en bodega">
                <DateField value={fechaRecepcion} onChange={setFechaRecepcion} />
              </Field>
              <Field label="Fecha de registro (contable)"
                warning={!fechasCoinciden}
                help={fechasCoinciden ? "Coincide con la fecha de factura ✓" : "Debe coincidir con la fecha de factura para que cuadre con el estado de cuenta del proveedor."}>
                <DateField value={fechaRegistro} onChange={setFechaRegistro} />
              </Field>
            </>}
          </div>
        </Card>

        {/* PAGO CON TARJETA — SOLO CONTABILIDAD (Kattya), en cualquier orden. Marca la
            compra como pagada con tarjeta y habilita los tres datos que van al pedido de BC
            antes de registrar: la tarjeta (forma de pago) y la dimensión del encabezado con
            su valor. Bodega no lo ve: este paso es clasificación contable. */}
        {esContabilidad && (
          <Card className="mt-4">
            <Checkbox checked={tarjetaOn} onChange={(e) => setTarjetaOn(e.target.checked)}
              label={<span className="ds-strong">Pago con tarjeta de crédito</span>} />
            <p className="ds-label ds-muted" style={{ margin: "6px 0 0" }}>
              Para las compras pagadas con tarjeta: antes de registrar, la app le pone al pedido en Business
              Central la forma de pago (la tarjeta) y la dimensión del encabezado.
            </p>
            {tarjetaOn && (
              <div className="grid-2 mt-3">
                <div style={{ gridColumn: "1 / -1" }}>
                  <Field label="Tarjeta (forma de pago)">
                    <Select value={tarjeta} onChange={(e) => setTarjeta(e.target.value)}
                      placeholder={tOpc ? "Elegí la tarjeta…" : "Cargando…"}>
                      {(tOpc?.formas ?? []).map((f) => <option key={f.code} value={f.code}>{f.name}</option>)}
                    </Select>
                  </Field>
                </div>
                <Field label="Dimensión">
                  <Select value={dimCode} onChange={(e) => { setDimCode(e.target.value); setDimValue(""); }}
                    placeholder="Dimensión…">
                    {(tOpc?.dimensiones ?? []).map((d) => <option key={d.code} value={d.code}>{d.code} — {d.name}</option>)}
                  </Select>
                </Field>
                <Field label="Valor de la dimensión">
                  <Select value={dimValue} onChange={(e) => setDimValue(e.target.value)}
                    placeholder={tValores[dimCode]?.length ? "Elegí el valor…" : "Cargando…"}>
                    {(tValores[dimCode] ?? []).map((v) => <option key={v.code} value={v.code}>{v.name}</option>)}
                  </Select>
                </Field>
              </div>
            )}
          </Card>
        )}

        {!vistaSimple && (
        <Card className="mt-4" style={{ padding: 0, overflow: "hidden" }}>
          <div className="row row--between" style={{ padding: "12px 16px", borderBottom: "1.5px solid var(--ds-color-gray-100)" }}>
            <span className="ds-label ds-muted">{cuenta(recibiblesVisibles.length, "línea de artículo", "líneas de artículo")}</span>
            <div className="row gap-3">
              <button className="link-btn" title="Poner en 'a recibir' toda la cantidad pendiente de cada línea" onClick={recibirTodoPend}>Recibir todo lo pendiente</button>
              <button className="link-btn" title="Dejar en 0 las cantidades a recibir" onClick={limpiarCant}>Limpiar cantidades</button>
            </div>
          </div>
          <div className="ds-table-wrap" style={{ boxShadow: "none" }}>
            <table className="ds-table">
              <thead>
                <tr>
                  <th style={{ width: 32 }}></th><th>Artículo</th><th className="hide-mobile">Destino</th>
                  <th className="ds-num hide-mobile">Ordenado</th><th className="ds-num hide-mobile">Ya recib.</th>
                  <th className="ds-num">Pend.</th><th className="ds-num">A recibir</th>
                  <th className="ds-num hide-mobile">Precio</th>
                  <th className="ds-num hide-mobile">A facturar</th>
                </tr>
              </thead>
              <tbody>
                {recibiblesVisibles.map((l) => {
                  const pend = ordenLineaPendiente(l);
                  const val = Number(recibir[l.id] || 0);
                  const importe = importeRecibir(l);
                  return (
                    <tr key={l.id} className={pend > 0 && val < pend ? "row-pending" : ""}>
                      <td className="ds-num"><input type="checkbox" className="ds-cbx" checked={pend > 0 && val >= pend} disabled={pend <= 0} title="Marcar recibido completo" onChange={(e) => setRecibir((r) => ({ ...r, [l.id]: e.target.checked ? String(pend) : "0" }))} /></td>
                      <td>
                        <div className="row row--between" style={{ alignItems: "flex-start", gap: 8 }}>
                          <div style={{ minWidth: 0 }}>
                            {l.descripcion}
                            <div className="ds-body-sm ds-muted">
                              {[codigoDeItem(l.articuloId ?? ""), l.pedidoNumero, l.descuentoPct ? `−${l.descuentoPct}%` : null].filter(Boolean).join(" · ")}
                            </div>
                            {/* En móvil la columna Destino se oculta: se repite acá en
                                una línea, igual que en el detalle de la orden. */}
                            <div className="ds-body-sm ds-muted only-mobile-cols">
                              <DestinoLinea inline almacen={l.almacen} obra={l.proyecto} obraInformativa={l.obraSolicitud} tarea={l.taskNo}
                                maquina={l.maquinaNo} maquinaNombre={l.maquinaNombre} avisarSinTarea={false} />
                            </div>
                          </div>
                          {!marcadas[l.id] && (
                            <button type="button" className="nc-flag" onClick={() => marcarLinea(l)}
                              title="Marcar para nota de crédito" aria-label={`Marcar "${l.descripcion}" para nota de crédito`}>
                              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" /></svg>
                            </button>
                          )}
                        </div>
                        {marcadas[l.id] && <div style={{ marginTop: 8 }}>{ncMark(l)}</div>}
                      </td>
                      {/* Destino completo de la línea, no solo el almacén: en una compra
                          de maquinaria Contabilidad tiene que ver obra, tarea y N.º de
                          máquina antes de registrar (es lo que BC lleva en la línea). */}
                      <td className="hide-mobile">
                        <DestinoLinea almacen={l.almacen} obra={l.proyecto} obraInformativa={l.obraSolicitud} tarea={l.taskNo}
                          maquina={l.maquinaNo} maquinaNombre={l.maquinaNombre} avisarSinTarea={false} />
                      </td>
                      <td className="ds-num hide-mobile">{num.format(l.cantidad)} {l.unidad}</td>
                      <td className="ds-num hide-mobile">{num.format(l.cantidadRecibida)}</td>
                      <td className="ds-num">{pend > 0 ? <span className="ds-pending-text">{num.format(pend)}</span> : "0"}</td>
                      <td className="ds-num">
                        <input className="ds-cell-input" type="number" min={0} max={pend} value={recibir[l.id] ?? ""} disabled={pend <= 0}
                          title={pend <= 0 ? "Esta línea ya se recibió completa" : undefined}
                          onChange={(e) => { const v = e.target.value; if (v === "") return setRecibir((r) => ({ ...r, [l.id]: "" })); const n = Math.max(0, Math.min(Number(v) || 0, pend)); setRecibir((r) => ({ ...r, [l.id]: String(n) })); }} />
                      </td>
                      <td className="ds-num ds-muted hide-mobile">{money(l.precioUnitario, orden.currencyCode)}</td>
                      <td className="ds-num ds-strong hide-mobile">{money(importe || 0, orden.currencyCode)}</td>
                    </tr>
                  );
                })}
                {cargo && (
                  <tr style={{ opacity: completaOrden ? 1 : 0.5 }}>
                    <td></td>
                    <td><Badge tone="yellow">Cargo</Badge> {cargo.descripcion}</td>
                    <td className="ds-muted hide-mobile">{cargo.almacen}</td>
                    <td className="ds-num hide-mobile">{num.format(cargo.cantidad)}</td>
                    <td className="ds-num hide-mobile">{num.format(cargo.cantidadRecibida)}</td>
                    <td className="ds-num">—</td>
                    <td className="ds-num">{nadaRecibidoAun ? num.format(cargo.cantidad) : "—"}</td>
                    <td className="ds-num ds-muted hide-mobile">{money(cargo.precioUnitario, orden.currencyCode)}</td>
                    <td className="ds-num ds-strong hide-mobile">{money(fleteAplicado, orden.currencyCode)}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
        )}

        {/* Vista BODEGA (Pedro): cada línea es una tarjeta con campo de cantidad.
            Es la vista por defecto salvo Contabilidad (que ve la tabla de arriba). */}
        {vistaSimple && (
        <Card className="mt-4">
          <div className="recv-head">
            <span className="ds-label ds-muted">{cuenta(recibiblesVisibles.length, "artículo", "artículos")} a recibir</span>
          </div>
          {recibiblesVisibles.length > 0 && (
            <div className="recv-head__actions">
              <Button variant="green" size="sm" onClick={recibirTodoPend}>Recibir todo</Button>
              <Button variant="outline" size="sm" onClick={limpiarCant}>Limpiar</Button>
            </div>
          )}
          <div className="recv-list">
            {recibiblesVisibles.length === 0 && (
              <div className="ds-body-sm ds-muted" style={{ padding: "6px 2px" }}>
                Ya recibiste todos los artículos de esta orden.
              </div>
            )}
            {recibiblesVisibles.map((l) => {
              const pend = ordenLineaPendiente(l);
              const val = Number(recibir[l.id] || 0);
              const full = pend > 0 && val >= pend;
              const zero = pend > 0 && val <= 0;
              const marcada = !!marcadas[l.id];
              // Progreso de la línea (entregas parciales): lo ya recibido antes,
              // lo que se recibe ahora y lo que quedaría pendiente.
              const total = l.cantidad;
              const recibidoAntes = l.cantidadRecibida ?? 0;
              const pctDone = total > 0 ? (recibidoAntes / total) * 100 : 0;
              const pctNow = total > 0 ? (Math.min(val, pend) / total) * 100 : 0;
              const faltanDespues = Math.max(0, pend - val);
              const importeLinea = importeRecibir(l);
              return (
                <div key={l.id} className={`recv-card ${marcada ? "is-nc" : full ? "is-full" : zero ? "is-zero" : ""}`}>
                  <div className="recv-card__row">
                    <div className="recv-card__name">
                      {l.descripcion}
                      {/* El código del material, debajo del nombre: es con lo que
                          Bodega confirma contra la factura del proveedor que llegó
                          justo ese material, y con lo que se busca en BC. Va pelado
                          (el guardado puede traer la variante pegada). */}
                      {codigoDeItem(l.articuloId ?? "") && (
                        <div className="recv-card__code">{codigoDeItem(l.articuloId ?? "")}</div>
                      )}
                      {/* Esta orden reparte entre varios almacenes: cada línea dice a
                          dónde entra, para no descargarla donde no corresponde. */}
                      {variosAlmacenes && l.almacen && (
                        <div className="ds-body-sm ds-muted" style={{ marginTop: 2 }}>
                          Entra en <span className="ds-strong">{l.almacen}</span>
                        </div>
                      )}
                    </div>
                    <button type="button" className={`kebab ${marcada ? "is-marked" : ""}`}
                      aria-label="Más opciones" aria-haspopup="menu" aria-expanded={menuOpen === l.id}
                      onClick={() => setMenuOpen(menuOpen === l.id ? null : l.id)}>
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden><circle cx="12" cy="5" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="12" cy="19" r="1.7" /></svg>
                    </button>
                    {menuOpen === l.id && (
                      <>
                        <div className="kebab__overlay" onClick={() => setMenuOpen(null)} />
                        <div className="kebab-menu" role="menu">
                          {pend > 0 && val < pend && (
                            <button type="button" className="kebab-menu__item" role="menuitem" onClick={() => { setQty(l, pend, pend); setMenuOpen(null); }}>
                              Recibir todo ({num.format(pend)})
                            </button>
                          )}
                          {!marcada
                            ? <button type="button" className="kebab-menu__item kebab-menu__item--nc" role="menuitem" onClick={() => abrirNc(l)}>Marcar nota de crédito</button>
                            : <>
                                <button type="button" className="kebab-menu__item" role="menuitem" onClick={() => abrirNc(l)}>Editar nota de crédito</button>
                                <button type="button" className="kebab-menu__item kebab-menu__item--nc" role="menuitem" onClick={() => { quitarMarca(l.id); setMenuOpen(null); }}>Quitar nota de crédito</button>
                              </>}
                        </div>
                      </>
                    )}
                  </div>
                  {marcada && (
                    <button type="button" className="recv-nc-chip" onClick={() => abrirNc(l)}
                      title="Editar nota de crédito">
                      Nota de crédito · {MOTIVOS_NC.find((mo) => mo.v === marcadas[l.id].motivo)?.label}
                    </button>
                  )}
                  <div className="recv-card__row2">
                    {/* Importe de la línea: se recalcula con la cantidad que
                        escribe Bodega (cantidad × precio, menos el descuento de
                        la línea) — la misma cuenta que arma el subtotal de abajo.
                        Antes solo se veía el precio unitario y había que hacer la
                        multiplicación a mano contra la factura del proveedor. */}
                    <div className="recv-card__money">
                      <span className={`recv-card__linetot ${val > 0 ? "" : "is-zero"}`}
                        title="Cantidad a recibir × precio (sin IVA)">
                        {money(importeLinea, orden.currencyCode)}
                      </span>
                      <span className="recv-card__price">
                        {num.format(val)}{l.unidad ? ` ${l.unidad}` : ""} × <b>{money(l.precioUnitario, orden.currencyCode)}</b> c/u
                        {l.descuentoPct ? ` · −${l.descuentoPct}%` : ""}
                      </span>
                    </div>
                    <div className="qty-field">
                      <input className={`qty-input ${val > 0 && pend > 0 ? "is-active" : ""}`} type="number" inputMode="numeric" min={0} max={pend} value={recibir[l.id] ?? ""} disabled={pend <= 0}
                        aria-label={`Cantidad a recibir de ${l.descripcion}`}
                        onChange={(e) => { const v = e.target.value; if (v === "") return setRecibir((r) => ({ ...r, [l.id]: "" })); setQty(l, Number(v) || 0, pend); }}
                        onBlur={(e) => { if (e.target.value === "") setRecibir((r) => ({ ...r, [l.id]: "0" })); }} />
                      {l.unidad && <span className="qty-field__unit">{l.unidad}</span>}
                    </div>
                  </div>
                  {/* Progreso de la orden para esta línea (entregas parciales). */}
                  <div className="recv-prog">
                    <div className="recv-prog__bar" role="img"
                      aria-label={`Recibido ${num.format(recibidoAntes)} de ${num.format(total)}${l.unidad ? " " + l.unidad : ""}`}>
                      <span className="recv-prog__seg recv-prog__seg--done" style={{ width: `${pctDone}%` }} />
                      <span className="recv-prog__seg recv-prog__seg--now" style={{ width: `${pctNow}%` }} />
                    </div>
                    <span className="recv-prog__lbl">
                      {recibidoAntes > 0
                        ? `Ya recibiste ${num.format(recibidoAntes)} de ${num.format(total)} ${l.unidad ?? ""}`.trim()
                        : `Pedido ${num.format(total)} ${l.unidad ?? ""}`.trim()} ·{" "}
                      {faltanDespues > 0
                        ? <span className="recv-prog__falta">faltan {num.format(faltanDespues)} por recibir</span>
                        : <span className="recv-prog__done">se completa ✓</span>}
                    </span>
                  </div>
                </div>
              );
            })}
            {cargo && (
              <div className="recv-cargo" style={{ opacity: nadaRecibidoAun ? 1 : 0.6 }}>
                <Badge tone="yellow">Cargo</Badge>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="ds-strong">{cargo.descripcion}</div>
                  <div className="ds-body-sm ds-muted">
                    {nadaRecibidoAun
                      ? `Se factura en esta entrega · ${money(fleteAplicado, orden.currencyCode)}`
                        + (cargo.cantidad > 1 ? ` (${num.format(cargo.cantidad)}${cargo.unidad ? ` ${cargo.unidad}` : ""} × ${money(cargo.precioUnitario, orden.currencyCode)})` : "")
                      : "Ya se facturó en la primera entrega"}
                  </div>
                </div>
              </div>
            )}
          </div>
        </Card>
        )}

        {cargo && nadaRecibidoAun && !completaOrden && (
          <Card flat className="mt-4 ds-form-field--advertencia">
            <div className="row gap-3">
              <span style={{ color: "var(--ds-text-danger)" }}><IconWarning /></span>
              <div>
                <div className="ds-strong">El flete de la orden se factura en esta entrega</div>
                <p className="ds-label ds-muted">
                  Como es la primera recepción, el flete (cargo de producto) de la orden se reparte entre los materiales
                  que estás recibiendo ahora. Las líneas faltantes quedan pendientes.
                </p>
              </div>
            </div>
          </Card>
        )}

        {/* Aviso a Contabilidad: la factura trae un cargo de producto adicional
            (flete u otro) que Kattya debe agregar. Solo Bodega (Contabilidad es
            quien lo agrega, no se avisa a sí misma). */}
        {!esContabilidad && (
        <Card className="mt-4">
          <Checkbox checked={avisarCargo} onChange={(e) => setAvisarCargo(e.target.checked)}
            label={<span className="ds-strong">Esta factura trae un cargo de producto adicional</span>} />
          <p className="ds-label ds-muted" style={{ margin: "6px 0 0" }}>
            Si viene un flete u otro cargo de producto extra, marcalo: le avisamos a Contabilidad (Kattya) para que lo agregue. Vos recibís y registrás la factura igual.
          </p>
          {avisarCargo && (
            <div className="grid-2 mt-3">
              <Field label="¿Qué cargo trae?">
                <Input value={cargoAvisoDesc} onChange={(e) => setCargoAvisoDesc(e.target.value)} placeholder="Ej. Flete / transporte" />
              </Field>
              <Field label="Monto aprox. (opcional)">
                <Input type="number" inputMode="decimal" min={0} value={cargoAvisoMonto} onChange={(e) => setCargoAvisoMonto(e.target.value)} placeholder="0" />
              </Field>
            </div>
          )}
        </Card>
        )}

        {/* Foto de la factura física. Va al final, antes de registrar: Bodega
            recibe, le saca la foto a la factura y queda pegada a la recepción
            (se ve después en "Facturas digitadas" junto con las líneas). Sin `capture`
            a propósito: así el celular ofrece cámara O galería, porque muchas
            veces la foto ya se tomó antes de llegar a la pantalla. */}
        <Card className="mt-4">
          <div className="row row--between wrap gap-3" style={{ alignItems: "flex-start" }}>
            <div style={{ minWidth: 0 }}>
              <div className="ds-strong">Foto de la factura <span className="ds-muted ds-body-sm">(opcional)</span></div>
              <p className="ds-label ds-muted" style={{ margin: "4px 0 0", maxWidth: 480 }}>
                Sacale una foto a la factura del proveedor: queda guardada con esta recepción y la ves después en <strong>Facturas digitadas</strong>.
                Se comprime antes de subirla, así que no pesa.
              </p>
            </div>
            <Button variant="outline" size="sm" disabled={fotoOcupado || fotos.length >= MAX_FOTOS}
              onClick={() => fileRef.current?.click()}>
              {fotoOcupado ? "Procesando…" : fotos.length ? "Agregar otra" : "Agregar foto"}
            </Button>
          </div>
          <input ref={fileRef} type="file" accept="image/*" multiple hidden
            aria-label="Foto de la factura" onChange={(e) => elegirFotos(e.target.files)} />
          {fotos.length > 0 && (
            <>
              <div className="foto-strip mt-3">
                {fotos.map((f, i) => (
                  <div className="foto-pick" key={`${f.nombre}-${i}`}>
                    <div className="foto-thumb" style={{ cursor: "default" }}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={f.dataUrl} alt={`Foto ${i + 1} de la factura`} />
                    </div>
                    <button type="button" className="foto-pick__del" onClick={() => setFotos((p) => p.filter((_, j) => j !== i))}
                      aria-label={`Quitar la foto ${i + 1}`} title="Quitar esta foto">×</button>
                  </div>
                ))}
              </div>
              <p className="ds-body-sm ds-muted" style={{ margin: "8px 0 0" }}>
                {cuenta(fotos.length, "foto", "fotos")} · {pesoLegible(fotos.reduce((s2, f) => s2 + f.tamano, 0))} en total
              </p>
            </>
          )}
        </Card>

        {contraXml && (
          <div className="mt-6">
            <AvisoContraComprobante id="contra-correo" c={contraXml} rol={role} onAceptado={setDescuadreAceptado} />
          </div>
        )}

        <div className="row row--between wrap gap-4 mt-6" style={{ alignItems: "flex-end" }}>
          <div className="totals" style={{ minWidth: 320 }}>
            <div className="totals__row"><span>Subtotal recibido</span><span>{money(subtotalRecibido, orden.currencyCode)}</span></div>
            {fleteAplicado > 0 && <div className="totals__row"><span>Flete (orden)</span><span>{money(fleteAplicado, orden.currencyCode)}</span></div>}
            <div className="totals__row"><span>IVA</span><span>{money(ivaFactura, orden.currencyCode)}</span></div>
            <div className="totals__row totals__row--grand" style={{ gridColumn: "1 / -1" }}>
              <span>Total factura (con IVA)</span><span>{money(totalConIva, orden.currencyCode)}</span>
            </div>
            <div style={{ gridColumn: "1 / -1" }}>
              {completaOrden ? <Badge tone="green">Recepción completa</Badge> : <Badge tone="yellow">Recepción parcial — la orden queda abierta</Badge>}
            </div>
          </div>
          <div className="row gap-3 wrap recv-actions">
            <Button variant="outline" onClick={() => setPreview(true)} disabled={!algoRecibido}>Vista previa</Button>
            {/* Contabilidad es la dueña de la revisión: a ella el botón le queda a mano.
                A Bodega no (ver "¿Llegó el material pero no la factura?", abajo). */}
            {esContabilidad && (
              <Button variant="ghost" onClick={abrirRevision} disabled={!algoRecibido || guardando} title="El material llegó pero la factura no se puede registrar todavía: recibí el material y mandá la factura a revisión (te pide el motivo).">Recibir sin factura (a revisión)</Button>
            )}
            <Button variant="green" onClick={registrar} disabled={falta.length > 0} loading={guardando}>{guardando ? "Registrando…" : "Registrar factura"}</Button>
            {falta.length > 0 && !guardando && (
              <p className="ds-body-sm ds-muted recv-actions__falta" aria-live="polite">
                Para registrar falta {unirConY(falta)}.
                {!numeroFactura.trim() && (
                  <> <button type="button" className="link-btn link-btn--sm" onClick={irANumeroFactura}>Escribir el N.º</button></>
                )}
              </p>
            )}
          </div>
          {guardando && (
            <p className="ds-body-sm ds-muted" role="status" style={{ marginTop: 10, display: "flex", alignItems: "center", gap: 8 }}>
              <span className="ds-spinner" aria-hidden />
              Registrando en Business Central (recibo + factura + movimientos de inventario). Puede tardar hasta ~1&nbsp;min; no cierres esta pantalla.
            </p>
          )}
        </div>

        {/* RECIBIR SIN FACTURA, PARA BODEGA: un paso más, no a primera vista. Estaba
            al lado de "Registrar factura" y se usaba de más (nov 2026: recepciones
            que quedaban en revisión sin motivo y le tocaba a Contabilidad desenredarlas).
            Ahora primero hay que abrir la pregunta, leer cuándo corresponde y recién ahí
            aparece el botón, que igual pide N.º y motivo antes de recibir. */}
        {!esContabilidad && (
          <div className="mt-6">
            <button type="button" className="rec-card__toggle" aria-expanded={sinFacturaAbierto} aria-controls="recibir-sin-factura"
              onClick={() => setSinFacturaAbierto((v) => !v)}>
              <IconChevronDown size={16} className={`rec-card__chev${sinFacturaAbierto ? " is-open" : ""}`} />
              ¿Llegó el material pero no la factura?
            </button>
            {sinFacturaAbierto && (
              <div id="recibir-sin-factura" className="ds-callout ds-callout--yellow mt-2">
                <span className="ds-callout__icon"><IconWarning size={18} /></span>
                <div>
                  <div className="ds-callout__title">Solo si el material no puede esperar la factura</div>
                  <div className="ds-callout__body">
                    Lo normal es esperar la factura y registrarla acá con su número. Si el material ya se tiene que usar,
                    se puede recibir sin factura: entra al inventario y la factura queda pendiente para que Contabilidad la registre.
                  </div>
                  <Button variant="outline" size="sm" className="mt-3" onClick={abrirRevision} disabled={!algoRecibido || guardando}>
                    Recibir sin factura…
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {ncModal && (
          <Modal
            title="Nota de crédito"
            onClose={() => setNcModal(null)}
            footer={<>
              {marcadas[ncModal.lineId] && <Button variant="ghost" onClick={() => { quitarMarca(ncModal.lineId); setNcModal(null); }}>Quitar</Button>}
              <Button variant="outline" onClick={() => setNcModal(null)}>Cancelar</Button>
              <Button variant="green" onClick={guardarNc}>Guardar</Button>
            </>}
          >
            <p className="ds-label ds-muted" style={{ margin: "0 0 4px" }}>Material</p>
            <p className="ds-strong" style={{ margin: "0 0 16px" }}>{ncModal.descripcion}</p>
            <Field label="Tipo de nota de crédito">
              <Select value={ncModal.motivo} onChange={(e) => setNcModal((m) => m && { ...m, motivo: e.target.value as MotivoNC })}>
                {MOTIVOS_NC.map((mo) => <option key={mo.v} value={mo.v}>{mo.label}</option>)}
              </Select>
            </Field>
            {ncModal.motivo === "precio_distinto" && (
              <Field label="Precio con el que viene la factura (por unidad)">
                <Input type="number" inputMode="decimal" min={0} value={ncModal.precio} placeholder="0"
                  onChange={(e) => setNcModal((m) => m && { ...m, precio: e.target.value })} />
              </Field>
            )}
            {ncModal.motivo === "menos_cantidad" && (
              <Field label="Cantidad que realmente llegó">
                <Input type="number" inputMode="numeric" min={0} value={ncModal.cantidad} placeholder="0"
                  onChange={(e) => setNcModal((m) => m && { ...m, cantidad: e.target.value })} />
              </Field>
            )}
            {/* Llegó otro artículo: a Contabilidad le sirve saber CUÁNTO vino
                mal y QUÉ vino en su lugar (eso va en el comentario). */}
            {ncModal.motivo === "material_distinto" && (
              <Field label="Cantidad que llegó equivocada"
                help="Anotá en el comentario qué material llegó en su lugar.">
                <Input type="number" inputMode="numeric" min={0} value={ncModal.cantidad} placeholder="0"
                  onChange={(e) => setNcModal((m) => m && { ...m, cantidad: e.target.value })} />
              </Field>
            )}
            <Field label={ncModal.motivo === "material_distinto" ? "¿Qué llegó en su lugar?" : "Comentario (opcional)"}>
              <Textarea rows={3} value={ncModal.nota}
                placeholder={ncModal.motivo === "material_distinto" ? "Ej. llegó disco de 7\" en vez de 9\"…" : "Qué pasó con esta línea…"}
                onChange={(e) => setNcModal((m) => m && { ...m, nota: e.target.value })} />
            </Field>
          </Modal>
        )}

        {revision.abierta && (() => {
          const aRecibir = recibibles.filter((l) => Number(recibir[l.id] || 0) > 0)
            .sort((a, b) => a.descripcion.localeCompare(b.descripcion, "es"));
          const faltaDetalle = revision.motivo === "otro" && !revision.detalle.trim();
          const cerrar = () => setRevision((r) => ({ ...r, abierta: false }));
          return (
            <Modal
              title="Recibir sin factura"
              onClose={cerrar}
              footer={<>
                <Button variant="outline" onClick={cerrar}>Cancelar</Button>
                <Button variant="green" onClick={confirmarRevision} disabled={!revision.motivo || faltaDetalle || guardando}>Recibir y dejar en revisión</Button>
              </>}
            >
              <p className="ds-body-sm" style={{ marginTop: 0 }}>
                El material <span className="ds-strong">entra al inventario en Business Central</span> y la factura queda{" "}
                <span className="ds-strong">pendiente</span>: Contabilidad la registra después, desde Archivo.
              </p>
              <p className="ds-label ds-muted" style={{ margin: "16px 0 8px" }}>
                Vas a recibir {cuenta(aRecibir.length, "material", "materiales")}
              </p>
              <div className="col gap-3" style={{ borderTop: "1.5px solid var(--ds-color-gray-100)", paddingTop: 12 }}>
                {aRecibir.map((l) => (
                  <div key={l.id} className="row row--between gap-4" style={{ alignItems: "baseline" }}>
                    <div style={{ minWidth: 0 }}>
                      <div className="ds-clamp-2" title={l.descripcion}>{l.descripcion}</div>
                      <div className="ds-body-sm ds-muted">{num.format(Number(recibir[l.id]))} {l.unidad}</div>
                    </div>
                    <span className="ds-strong" style={{ whiteSpace: "nowrap" }}>{money(importeRecibir(l), orden.currencyCode)}</span>
                  </div>
                ))}
                <div className="row row--between gap-4" style={{ borderTop: "1.5px solid var(--ds-color-gray-100)", paddingTop: 10 }}>
                  <span className="ds-body-sm ds-muted">Subtotal sin IVA</span>
                  <span className="ds-strong" style={{ whiteSpace: "nowrap" }}>{money(subtotalRecibido, orden.currencyCode)}</span>
                </div>
              </div>
              <div className="mt-4">
                <Field label="N.º de factura del proveedor" help="Si el proveedor no mandó factura, dejalo vacío.">
                  <Input value={revision.factura} placeholder="Ej. 8600"
                    onChange={(e) => setRevision((r) => ({ ...r, factura: e.target.value }))} />
                </Field>
                <Field label="¿Por qué queda en revisión?">
                  <Select value={revision.motivo} placeholder="Elegí el motivo…"
                    onChange={(e) => setRevision((r) => ({ ...r, motivo: e.target.value as MotivoRevision }))}>
                    {MOTIVOS_REVISION.map((m) => <option key={m.v} value={m.v}>{m.label}</option>)}
                  </Select>
                </Field>
                <Field label={revision.motivo === "otro" ? "¿Qué pasó?" : "Detalle para Contabilidad (opcional)"}
                  warning={faltaDetalle} help={faltaDetalle ? "Con «Otro motivo» hay que contar qué pasó." : undefined}>
                  <Textarea rows={2} value={revision.detalle}
                    placeholder={revision.motivo === "precio" ? "Ej. el cemento viene a ₡7 400 y la orden dice ₡7 100" : "Lo que Contabilidad tiene que saber para registrarla…"}
                    onChange={(e) => setRevision((r) => ({ ...r, detalle: e.target.value }))} />
                </Field>
              </div>
            </Modal>
          );
        })()}

        {preview && (
          <Modal
            title="Vista previa del registro"
            onClose={() => setPreview(false)}
            footer={<>
              <Button variant="outline" onClick={() => setPreview(false)}>Cerrar</Button>
              <Button variant="green" onClick={() => { setPreview(false); registrar(); }} disabled={falta.length > 0 || guardando}>Confirmar y registrar</Button>
            </>}
          >
            <p className="ds-label">Factura del proveedor <span className="ds-strong">{orden.proveedorNombre ?? prov?.nombre}</span> por:</p>
            <h2 className="ds-heading" style={{ margin: "8px 0 4px" }}>{money(totalConIva, orden.currencyCode)}</h2>
            <p className="ds-body-sm ds-muted" style={{ margin: "0 0 16px" }}>Subtotal {money(totalFactura, orden.currencyCode)} + IVA {money(ivaFactura, orden.currencyCode)}</p>
            {contraXml && !contraXml.cuadra && (
              <p className="ds-body-sm bz-nocuadra" style={{ margin: "-8px 0 16px" }}>
                No cuadra con la factura del correo ({money(contraXml.comprobante.total, orden.currencyCode)}): {textoDiferencia(contraXml)} en BC.
              </p>
            )}
            <div className="col gap-3" style={{ borderTop: "1.5px solid var(--ds-color-gray-100)", paddingTop: 12 }}>
              {recibibles.filter((l) => Number(recibir[l.id] || 0) > 0).sort((a, b) => a.descripcion.localeCompare(b.descripcion, "es")).map((l) => (
                <div key={l.id} className="row row--between gap-4" style={{ alignItems: "baseline" }}>
                  <div style={{ minWidth: 0 }}>
                    <div className="ds-clamp-2" title={l.descripcion}>{l.descripcion}</div>
                    <div className="ds-body-sm ds-muted">
                      {num.format(Number(recibir[l.id]))} {l.unidad}
                      {distrib[l.id] ? ` · + flete ${money(distrib[l.id], orden.currencyCode)}` : ""}
                    </div>
                  </div>
                  <span className="ds-strong" style={{ whiteSpace: "nowrap" }}>{money(importeRecibir(l), orden.currencyCode)}</span>
                </div>
              ))}
              {fleteAplicado > 0 && (
                <div className="row row--between gap-4" style={{ alignItems: "baseline" }}>
                  <div style={{ minWidth: 0 }}>
                    <div className="ds-clamp-2">{cargo?.descripcion}</div>
                    <div className="ds-body-sm ds-muted">cargo de producto</div>
                  </div>
                  <span className="ds-strong" style={{ whiteSpace: "nowrap" }}>{money(fleteAplicado, orden.currencyCode)}</span>
                </div>
              )}
            </div>
            <p className="ds-body-sm ds-muted mt-4">
              Verificá que el total físico de la factura coincida. Fecha de registro: {fechaRegistro}
              {!fechasCoinciden && " — no coincide con la fecha de factura"}.
            </p>
          </Modal>
        )}

        {/* BC rechazó el registro porque YA lo tiene. Este diálogo es la salida:
            conciliar = guardar la recepción SOLO en la app, sin volver a postear.
            Antes acá salía "la orden queda por recibir para reintentar", y esas
            órdenes se quedaban trabadas para siempre (el material ya había entrado
            en BC y ningún reintento iba a pasar). */}
        {conciliar && (() => {
          const { diag } = conciliar;
          const fBc = diag.facturaBc;
          // El N.º de factura ya lo usó en BC OTRO pedido, o una factura anulada
          // (CP-006578 / CFR-012069, 10 nov 2026). Esta recepción NO quedó
          // registrada, así que conciliar sería mentir: no se ofrece. Lo único que
          // sirve es registrar con otro N.º.
          if (diag.motivo === "factura-ya-usada") {
            const ajena = {
              facturaProveedor: numeroFactura.trim(),
              factura: fBc?.numero ?? "",
              pedidoDeLaFactura: fBc?.pedido ?? "",
              anuladaCon: fBc?.anuladaCon,
              orderNo: orden.bcNumber ?? "",
            };
            const cambiarNumero = () => {
              setConciliar(null);
              // El Modal le devuelve el foco a quien lo abrió al cerrarse: se espera
              // un tick para que el foco quede en el campo del número.
              setTimeout(() => {
                const campo = document.getElementById("numero-factura-proveedor") as HTMLInputElement | null;
                campo?.focus();
                campo?.select();
              }, 0);
            };
            return (
              <Modal
                title={tituloFacturaYaUsada(ajena)}
                onClose={() => setConciliar(null)}
                footer={<Button variant="green" onClick={cambiarNumero}>Cambiar el N.º de factura</Button>}
              >
                <p className="ds-label">{explicarFacturaYaUsada(ajena)}</p>
                {fBc && (
                  <Card flat className="mt-4">
                    <div className="ds-label ds-muted">La factura que ya tiene ese número en BC</div>
                    <div className="row row--between wrap gap-2 mt-2" style={{ alignItems: "baseline" }}>
                      <span className="ds-strong">{fBc.numero}</span>
                      <span className="ds-body-sm ds-muted">
                        {[
                          ajena.pedidoDeLaFactura ? `pedido ${ajena.pedidoDeLaFactura}` : "sin pedido",
                          fBc.fecha ? fBc.fecha.slice(0, 10) : "",
                          fBc.anuladaCon ? `anulada con ${fBc.anuladaCon}` : fBc.estado,
                          fBc.total ? money(fBc.total, orden.currencyCode) : "",
                        ].filter(Boolean).join(" · ")}
                      </span>
                    </div>
                  </Card>
                )}
                <Card flat className="mt-4 ds-form-field--advertencia">
                  <div className="row gap-3">
                    <span style={{ color: "var(--ds-text-danger)" }}><IconWarning /></span>
                    <div>
                      <div className="ds-strong">No se registró nada: ni la recepción acá ni el movimiento en BC</div>
                      <p className="ds-label ds-muted">{queHacerConFacturaYaUsada(ajena)}</p>
                    </div>
                  </div>
                </Card>
                <p className="ds-body-sm ds-muted mt-4">Lo que contestó BC: {conciliar.error}</p>
              </Modal>
            );
          }
          const sinPedido = diag.motivo === "pedido-no-existe";
          // yaEnBc = hay prueba de que BC ya tiene el movimiento (lo dijo BC o se
          // encontró la factura registrada). Sin prueba no se pinta como seguro.
          const seguro = !!diag.yaEnBc;
          // El registro en BC lo acabamos de hacer NOSOTROS y lo que falló fue la
          // base de acá. Es el único caso donde no hay nada que averiguar: sabemos
          // con certeza qué se registró y con qué número.
          const soloGuardado = !!conciliar.soloGuardado;
          const titulo = soloGuardado
            ? "Se registró en Business Central, pero no se pudo guardar acá"
            : seguro
            ? (sinPedido ? "Esta recepción ya está registrada en BC" : "Business Central ya tiene esta factura")
            : sinPedido
            ? `Business Central ya no tiene el pedido ${orden.bcNumber}`
            : `BC dice que la factura ${numeroFactura.trim()} ya existe`;
          const conciliarAhora = async () => {
            const c = conciliar;
            setConciliar(null);
            await guardarLocal({
              aviso: soloGuardado
                ? ` · guardada acá (en BC ya estaba registrada${fBc?.numero ? `: ${fBc.numero}` : ""})`
                : ` · conciliada: BC ya tenía el movimiento, no se volvió a registrar allá${fBc?.numero ? ` (factura ${fBc.numero} en BC)` : ""}`,
              // El N.º del documento de BC se guarda EN LA RECEPCIÓN, no solo en la
              // bitácora: es lo que después le pone el link "ver la factura en BC" y
              // lo que deja que el barrido (lib/barrido-bc.ts) la reconozca como ya
              // registrada. Sin esto, una orden conciliada a mano volvía a aparecer.
              bcFacturaNo: fBc?.numero || undefined,
              bcOk: false, nota: [
                soloGuardado
                  ? "El registro en BC salió bien y el guardado en la app falló; se guardó después, sin volver a registrar en BC."
                  : "Conciliada con BC: la recepción se guardó en la app SIN volver a registrarla en BC.",
                soloGuardado ? `Falló con: ${c.error}` : sinPedido ? `BC ya no tenía el pedido ${orden.bcNumber}.` : "BC ya tenía esta factura del proveedor.",
                fBc?.numero ? `Factura en BC: ${fBc.numero}${fBc.fecha ? ` del ${fBc.fecha.slice(0, 10)}` : ""}.` : "",
              ].filter(Boolean).join(" "),
              lineas: c.lineas, items: c.items, antes: c.antes, detalle: c.detalle,
            });
          };
          return (
          <Modal
            title={titulo}
            onClose={() => setConciliar(null)}
            footer={<>
              <Button variant="white" onClick={() => setConciliar(null)}>Cancelar</Button>
              <Button variant={seguro ? "green" : "red"} onClick={conciliarAhora} disabled={guardando}>
                {seguro ? "Guardar la recepción acá" : "Conciliar de todos modos"}
              </Button>
            </>}
          >
            <p className="ds-label">
              {soloGuardado
                ? <>La factura {numeroFactura.trim()} <span className="ds-strong">quedó registrada en Business Central</span> con todos sus movimientos: el material entró y la contabilidad está hecha. Lo que falló fue guardarla en la app. Dale a “Guardar la recepción acá” para terminar — <span className="ds-strong">no se vuelve a registrar en BC</span>.</>
                : seguro
                ? <>El material <span className="ds-strong">ya entró en Business Central</span>: volver a intentarlo no va a servir nunca. Lo único que falta es guardar esta recepción en la app.</>
                : sinPedido
                ? <>BC contestó que no tiene ningún pedido con ese número, así que no se puede registrar desde acá. Puede que ya se haya registrado allá (al completarse, BC borra el pedido) — pero <span className="ds-strong">no encontramos la factura {numeroFactura.trim()} de este pedido en BC para confirmarlo</span>.</>
                : <>BC contestó que la factura {numeroFactura.trim()} ya existe para este proveedor, pero <span className="ds-strong">no se pudo confirmar que la haya registrado este pedido ({orden.bcNumber})</span>. Si la registró otro pedido, este NO está registrado y hay que registrarlo con otro N.º de factura.</>}
            </p>

            {soloGuardado && (
              <Card flat className="mt-4 ds-form-field--advertencia">
                <div className="ds-label ds-muted">Por qué no se guardó</div>
                <div className="ds-body-sm mt-1" style={{ whiteSpace: "pre-wrap" }}>{conciliar.error}</div>
              </Card>
            )}

            {fBc && (
              <Card flat className="mt-4">
                <div className="ds-label ds-muted">{soloGuardado ? "Lo que quedó registrado en BC" : "Factura que BC ya tiene"}</div>
                <div className="row row--between wrap gap-2 mt-2" style={{ alignItems: "baseline" }}>
                  <span className="ds-strong">{fBc.numero}</span>
                  <span className="ds-body-sm ds-muted">
                    {[fBc.fecha ? fBc.fecha.slice(0, 10) : "", fBc.estado, fBc.total ? money(fBc.total, orden.currencyCode) : ""].filter(Boolean).join(" · ")}
                  </span>
                </div>
              </Card>
            )}

            <Card flat className="mt-4">
              <div className="ds-label ds-muted">Al conciliar</div>
              <ul className="ds-body-sm mt-2" style={{ paddingLeft: 18, display: "grid", gap: 4 }}>
                <li>Se guarda la recepción en la app con las cantidades de esta pantalla y la factura {numeroFactura.trim()}.</li>
                <li>La orden deja de estar "por recibir"{completaOrden ? " y queda completada" : " (queda parcial)"}.</li>
                <li><span className="ds-strong">No se toca Business Central</span>: no se registra nada allá, no se mueve inventario ni contabilidad.</li>
                <li>Queda anotado en la bitácora de la recepción, para que después se entienda por qué las fechas no calzan.</li>
              </ul>
            </Card>

            {!seguro && (
              <Card flat className="mt-4 ds-form-field--advertencia">
                <div className="row gap-3">
                  <span style={{ color: "var(--ds-text-danger)" }}><IconWarning /></span>
                  <div>
                    <div className="ds-strong">Verificá en BC antes de conciliar</div>
                    <p className="ds-label ds-muted">
                      Si la recepción NO está registrada en BC, conciliar deja la app diciendo que el material entró cuando en BC no entró.{" "}
                      {sinPedido
                        ? <>Buscá la factura {numeroFactura.trim()} del proveedor en BC; si no está, cancelá y avisale a Proveeduría —
                          esta orden necesita que le arreglen el pedido allá.</>
                        : <>Buscá la factura {numeroFactura.trim()} del proveedor en BC y fijate de qué pedido es. Si no es de {orden.bcNumber},
                          cancelá: {queHacerConFacturaYaUsada({ facturaProveedor: numeroFactura.trim() })}</>}
                    </p>
                  </div>
                </div>
              </Card>
            )}

            <p className="ds-body-sm ds-muted mt-4">Lo que contestó BC: {conciliar.error}</p>
          </Modal>
          );
        })()}

        {confirmInv && (() => {
          const cerrar = () => { setConfirmInv(null); router.push("/facturacion"); };
          // Consumo directo agrupado POR OBRA: "tales materiales, tales cantidades,
          // en tal obra". Un mismo item puede ir a dos obras en la misma factura.
          const porObra = confirmInv.consumo.reduce<{ obra: string; nombre?: string; filas: ConsumoObra[]; total: number }[]>((acc, c) => {
            let g = acc.find((x) => x.obra === c.obra);
            if (!g) { g = { obra: c.obra, nombre: c.obraNombre, filas: [], total: 0 }; acc.push(g); }
            g.filas.push(c); g.total += c.importe;
            return acc;
          }, []);
          // Solo se verifica el stock de lo que DEBÍA entrar a inventario. Lo de obra
          // ya no sale con ⚠️ por no subir el stock: es justo lo que se espera.
          const inv = confirmInv.items.filter((x) => x.aInventario > 1e-9);
          // Si el stock subió TAMBIÉN lo que iba a la obra, BC no lo cargó como
          // consumo: quedó en inventario y hay que decirlo (no darlo por bueno).
          // Todo lo que se compara con el stock de BC va convertido a unidad base.
          const enBase = (x: InvItem, qty: number) => qty * (x.factor && x.factor > 0 ? x.factor : 1);
          const quedoEnStock = confirmInv.items.filter((x) => x.aObra > 1e-9 && x.antes != null && x.despues != null
            && Math.abs((x.despues as number) - ((x.antes as number) + enBase(x, x.recibido))) < 1e-6);
          return (
          <Modal
            title={porObra.length ? (inv.length ? "Así quedó en Business Central" : "Cargado a la obra") : "Inventario actualizado en BC"}
            onClose={cerrar}
            footer={<Button onClick={cerrar}>Listo</Button>}
          >
            {/* N.º de la factura REGISTRADA en BC. Va acá arriba y no en el aviso
                de abajo porque el aviso se va solo en segundos: este cartel se
                queda hasta que le den Listo, así se puede anotar. Y de todas
                formas queda guardado con la recepción, visible en "Facturas digitadas". */}
            {confirmInv.bcFacturaNo && (
              <div className="bc-doc">
                <span className="ds-label ds-muted">Factura registrada en Business Central</span>
                <span className="bc-doc__no">{confirmInv.bcFacturaNo}</span>
                <span className="ds-body-sm ds-muted">Con este N.º se encuentra el movimiento en BC. Queda guardado en <span className="ds-strong">Facturas digitadas</span>.</span>
              </div>
            )}
            {porObra.length > 0 && (
              <>
                {confirmInv.consumo.some((c) => c.estadoLiq === "liquidado") && (
                  <p className="ds-label">
                    Material para obra: entró al almacén de la obra y <span className="ds-strong">se liquidó a su tarea</span>, igual que una boleta.
                  </p>
                )}
                {confirmInv.consumo.some((c) => c.alAlmacen && !c.estadoLiq) && (
                  <p className="ds-label">
                    Material para obra: <span className="ds-strong">entró al almacén de la obra</span> y queda ahí hasta que se liquide a la tarea con boleta.
                  </p>
                )}
                {confirmInv.consumo.some((c) => !c.alAlmacen || c.estadoLiq === "cargado") && (
                  <p className="ds-label">
                    {confirmInv.consumo.some((c) => c.alAlmacen && c.estadoLiq === "cargado") ? "Cargado a la obra" : "Servicio para obra"}: BC lo <span className="ds-strong">cargó a la obra y su tarea</span> al registrar la factura.
                  </p>
                )}
                {(() => {
                  const pendientes = confirmInv.consumo.filter((c) => c.estadoLiq === "pendiente");
                  if (!pendientes.length) return null;
                  const motivos = [...new Set(pendientes.map((c) => c.motivoLiq).filter(Boolean))];
                  return (
                    <Card flat className="mt-4 ds-form-field--advertencia">
                      <div className="row gap-3">
                        <span style={{ color: "var(--ds-text-danger)" }}><IconWarning /></span>
                        <div>
                          <div className="ds-strong">
                            {pendientes.length === 1 ? "1 línea no se liquidó a la obra" : `${pendientes.length} líneas no se liquidaron a la obra`}
                          </div>
                          <p className="ds-label ds-muted">
                            {motivos.length ? `${motivos.join(" · ")}. ` : ""}El material quedó en el almacén de la obra. Reintentá; si sigue igual, se liquida con boleta.
                          </p>
                          {confirmInv.liq?.recepcion && (
                            <Button variant="outline" size="sm" className="mt-2" loading={reintentandoLiq} disabled={reintentandoLiq} onClick={reintentarLiquidacion}>
                              Reintentar liquidación
                            </Button>
                          )}
                        </div>
                      </div>
                    </Card>
                  );
                })()}
                {porObra.map((g) => (
                  <div key={g.obra} className="mt-4">
                    <div className="row row--between wrap gap-2" style={{ alignItems: "baseline" }}>
                      <span className="ds-strong">{g.obra}{g.nombre ? <span className="ds-muted"> · {g.nombre}</span> : null}</span>
                      <span className="ds-body-sm ds-muted">Para la obra {money(g.total, orden.currencyCode)} (sin IVA)</span>
                    </div>
                    <div className="ds-table-wrap" style={{ boxShadow: "none", border: "1.5px solid var(--ds-color-gray-100)", marginTop: "var(--ds-space-2)" }}>
                      <table className="ds-table">
                        <thead><tr><th>Material</th><th className="ds-num">Cantidad</th><th className="ds-num">Importe</th></tr></thead>
                        <tbody>
                          {g.filas.map((c, i) => (
                            <tr key={`${c.itemNo ?? "s/item"}-${i}`}>
                              <td>
                                {c.desc}
                                <div className="ds-body-sm ds-muted">
                                  {[
                                    c.itemNo,
                                    c.estadoLiq === "liquidado" ? "Liquidado a la obra"
                                      : c.estadoLiq === "pendiente" ? `En almacén ${c.obra}, sin liquidar`
                                      : noSubeStock(c) ? "Cargado a la obra"
                                      : `En almacén ${c.obra}, por liquidar`,
                                    c.taskNo && (c.alAlmacen && !c.estadoLiq ? `Tarea ${c.taskNo} (para la boleta)` : `Tarea ${c.taskNo}`),
                                  ].filter(Boolean).join(" · ")}
                                </div>
                              </td>
                              <td className="ds-num ds-strong">{num.format(c.cantidad)}{c.unidad ? ` ${c.unidad}` : ""}</td>
                              <td className="ds-num">{money(c.importe, orden.currencyCode)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
                {quedoEnStock.length > 0 && (
                  <Card flat className="mt-4 ds-form-field--advertencia">
                    <div className="row gap-3">
                      <span style={{ color: "var(--ds-text-danger)" }}><IconWarning /></span>
                      <div>
                        <div className="ds-strong">En BC quedó en inventario, no como consumo de la obra</div>
                        <p className="ds-label ds-muted">
                          El stock de {quedoEnStock.map((x) => x.itemNo).join(", ")} subió todo lo facturado. Revisá en BC el consumo de la obra (Movs. proyecto de la recepción).
                        </p>
                      </div>
                    </div>
                  </Card>
                )}
              </>
            )}
            {inv.length > 0 && (
              <>
                <p className={`ds-label${porObra.length ? " mt-4" : ""}`}>Stock en Business Central <span className="ds-strong">antes → después</span> de registrar esta factura:</p>
                <div className="ds-table-wrap" style={{ boxShadow: "none", border: "1.5px solid var(--ds-color-gray-100)", marginTop: 8 }}>
                  <table className="ds-table">
                    <thead><tr><th>Artículo</th><th className="ds-num">Antes</th><th className="ds-num">{porObra.length ? "A inventario" : "Facturado"}</th><th className="ds-num">Después</th><th></th></tr></thead>
                    <tbody>
                      {inv.map((x) => {
                        const verificando = x.despues === undefined;
                        const sd = !verificando && (x.antes == null || x.despues == null);
                        const ok = !verificando && !sd && Math.abs((x.despues as number) - ((x.antes as number) + enBase(x, x.aInventario))) < 1e-6;
                        return (
                          <tr key={x.itemNo}>
                            <td>
                              {x.desc}
                              <div className="ds-body-sm ds-muted">{x.itemNo}</div>
                              {x.aObra > 1e-9 && <div className="ds-body-sm ds-muted">Otras {num.format(x.aObra)} {x.unidad ?? ""} se cargaron a la obra</div>}
                            </td>
                            <td className="ds-num">{x.antes == null ? "—" : num.format(x.antes)}</td>
                            <td className="ds-num ds-strong" style={{ color: "var(--ds-color-green-300)" }}>
                              +{num.format(enBase(x, x.aInventario))}{x.unidadBase ? ` ${x.unidadBase}` : ""}
                              {/* Si se compró en otra unidad, se dice de dónde salen esos
                                  gramos: "= 1 EST". Antes el número no cuadraba con nada. */}
                              {enBase(x, x.aInventario) !== x.aInventario && (
                                <div className="ds-body-sm ds-muted" style={{ fontWeight: 400 }}>= {num.format(x.aInventario)} {x.unidad ?? ""}</div>
                              )}
                            </td>
                            <td className="ds-num ds-strong">{verificando ? <Skeleton style={{ display: "inline-block", width: 48, height: 14, borderRadius: 6 }} /> : x.despues == null ? "—" : num.format(x.despues)}</td>
                            <td className="ds-num">{verificando ? <span className="ds-muted" title="Verificando en BC…">…</span> : sd ? <span className="ds-muted" title="BC no devolvió stock">s/d</span> : ok ? "✅" : <span title="El cambio no coincide con lo que debía entrar a inventario" style={{ color: "var(--ds-text-danger)" }}>⚠️</span>}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <p className="ds-body-sm ds-muted mt-4">
                  El material entró al almacén de recepción{orden.almacenRecepcion ? <> <span className="ds-strong">{orden.almacenRecepcion}</span></> : ""}{confirmInv.consumo.some((c) => c.alAlmacen && !noSubeStock(c)) ? ", y el de obra al almacén de su obra" : ""}. El stock es el total del artículo en todos los almacenes; un ✅ confirma que subió justo lo que debía entrar.
                </p>
              </>
            )}
          </Modal>
          );
        })()}
      </main>
    </>
  );
}
