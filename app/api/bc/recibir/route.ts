import { NextResponse } from "next/server";
import { bcRecibir, reponerLanzamientoTrasFallo, type EstadoBcPedido, diagnosticarFalloBc, verificarLineasPosteables, frenoRegistroActivo, conflictoDeDimensiones, explicarConflictoDimensiones, faltaConfigContable, explicarFaltaConfigContable, campoVacioEnBc, explicarCampoVacioEnBc, fechaFueraDeRangoBc, explicarFechaFueraDeRangoBc, itemsBloqueadosDeLineas } from "@/lib/bc";
import { frenarPorEncabezado } from "@/lib/freno-encabezado";
import { frenarPorPrecio } from "@/lib/freno-precio";
import { articuloBloqueadoEnBc, explicarArticuloBloqueado, lineasParaFrenoBloqueo } from "@/lib/freno-bloqueado";
import { actor, exigirSesion } from "@/lib/actor";
import type { Role } from "@/lib/types";
import { guardarRecepcionTrasBc } from "@/lib/guardado-tras-bc";
import { anotarFalloDeBc } from "@/lib/fallo-posteo";
import { faltaMotivoRevision } from "@/lib/helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// MODO 2 — Solo recepción en BC (material bien, factura en revisión) Y guardada acá
// en la misma llamada.
// body: { orderNo, lineas: [{itemNo, qty}], postingDate?, recepcion? }
//
// El `recepcion` es lo mismo que en /api/bc/registrar y por el mismo motivo: acá el
// hueco era peor todavía, porque sin N.º de factura no hay cómo preguntarle a BC
// después si esa recepción entró o no. Ver lib/guardado-tras-bc.ts.
//
// Mismo diagnóstico que /api/bc/registrar: acá no hay N.º de factura, así que lo
// único que se puede separar es "reintentá" de "BC no tiene el pedido" — pero esa
// sola ya evita mandar a Bodega a reintentar contra una pared.
export async function POST(req: Request) {
  const sinSesion = await exigirSesion();
  if (sinSesion) return sinSesion;
  const cuerpo = await req.json().catch(() => ({} as any));
  const { orderNo, lineas, postingDate, ordenId, vendorNo } = cuerpo ?? {};
  // Se declara ACÁ y no dentro del try porque el catch también lo necesita: el
  // intento fallido se anota a nombre de quien lo hizo (ver lib/fallo-posteo.ts).
  let quien: { usuario: string; rol: Role } | null = null;
  // Cómo estaba el pedido en BC al EMPEZAR, según el freno de encabezado. Es lo
  // único que después permite saber si el posteo lo des-lanzó (ver abajo).
  let estadoBc: EstadoBcPedido | undefined;
  // FRENO 0 — el MOTIVO de la revisión, ANTES de tocar BC: rechazarlo después de
  // recibir allá dejaría el material adentro de BC y sin recepción acá. Sin
  // `recepcion` es el modo mock, que no guarda nada en el servidor.
  const sinMotivo = cuerpo?.recepcion ? faltaMotivoRevision(cuerpo.recepcion) : null;
  if (sinMotivo) return NextResponse.json({ ok: false, error: sinMotivo, frenoMotivo: true }, { status: 400 });
  try {
    // FRENO 1 — el ENCABEZADO del pedido en BC: mismo proveedor y LANZADO allá
    // (ver lib/freno-encabezado.ts). Recibir contra el pedido de otro le mete el
    // material al inventario a nombre equivocado; y contra uno sin lanzar, BC
    // rechaza con un error crudo que Bodega no puede interpretar.
    const frenoProv = await frenarPorEncabezado(orderNo, ordenId, vendorNo, "recibir");
    estadoBc = frenoProv.estadoBc;
    if (frenoProv.freno) return NextResponse.json(frenoProv.freno, { status: 409 });
    // Mismo freno que en /api/bc/registrar: el codeunit ignora sin avisar la línea
    // que no encuentra en el pedido, y la app la marcaría recibida igual.
    // BC_FRENO_REGISTRO=0 lo apaga desde Azure: si el chequeo diera un falso
    // positivo, Bodega no podría recibir un camión y no se puede esperar un despliegue.
    const freno = frenoRegistroActivo()
      ? await verificarLineasPosteables(String(orderNo ?? ""), lineas ?? [], "recibir")
      : { ok: true, problemas: [] as string[], verificado: false, bc: undefined };
    if (!freno.ok) {
      return NextResponse.json({
        ok: false,
        error: `NO se recibió: Business Central no puede recibir ${freno.problemas.length} línea(s).\n\n`
          + freno.problemas.map((p) => `• ${p}`).join("\n")
          + `\n\nCorregí el pedido ${orderNo} en BC (o la orden acá) y volvé a intentar.`,
        frenoLineas: true,
        problemas: freno.problemas,
      }, { status: 409 });
    }
    // FRENO 3 — EL MONTO: que lo que BC va a facturar sea lo que la orden dice.
    // La app no le manda precios al registrar (solo N.º y cantidad), así que BC
    // factura con lo que tenga la línea del pedido: un precio, un IVA o una unidad
    // distintos allá se convierten en plata mal puesta sin que nadie lo vea. Reusa
    // las líneas que el freno anterior ya leyó. BC_FRENO_PRECIO=0 lo apaga desde
    // Azure. Ver lib/freno-precio.ts.
    const frenoMonto = await frenarPorPrecio({
      orden: frenoProv.orden, orderNo: String(orderNo ?? ""), pedidas: lineas ?? [],
      accion: "recibir", bcYaLeido: freno.bc,
    }).catch(() => null);   // el freno nunca puede tumbar un registro por su cuenta
    if (frenoMonto) return NextResponse.json(frenoMonto, { status: 409 });
    // FRENO 4 — ARTÍCULO BLOQUEADO en BC. El catálogo y Enviar a aprobación ya los
    // frenan, pero un artículo bloqueado DESPUÉS de lanzado el pedido llegaba hasta acá
    // y BC contestaba con el JSON crudo. Una lectura chica; si BC no
    // contesta devuelve vacío y sigue. Ver lib/freno-bloqueado.ts.
    const bloqueados = await itemsBloqueadosDeLineas(lineasParaFrenoBloqueo(lineas));
    if (bloqueados.length) {
      return NextResponse.json({
        ok: false, error: `NO se recibió: ${explicarArticuloBloqueado(bloqueados, String(orderNo ?? ""))}`,
        frenoBloqueado: true, bloqueados,
      }, { status: 409 });
    }
    // Quién recibe, de la cookie firmada (ver lib/actor.ts): queda sellado en el
    // pedido de BC y firma el movimiento de la obra si la factura se registra después.
    quien = await actor(cuerpo);
    const receiptNo = await bcRecibir(orderNo, lineas ?? [], postingDate ?? "", quien.usuario);
    // El material ya entró en BC: la recepción se guarda acá en esta misma llamada.
    const guardado = await guardarRecepcionTrasBc(cuerpo?.recepcion, "", quien, ordenId);
    return NextResponse.json({ ok: true, receiptNo, ...guardado });
  } catch (e: any) {
    const error = String(e?.message ?? e);
    // RED DE ATRÁS — el posteo pudo des-lanzar el pedido en BC sin que la app se
    // enterara: el codeunit lo reabre solo para poder moverle la fecha de registro a
    // un pedido en moneda extranjera. Si al empezar constaba LANZADO y ahora está
    // Abierto, se lo devuelve así. Ver reponerLanzamientoTrasFallo en lib/bc.ts.
    const vuelta = await reponerLanzamientoTrasFallo(String(orderNo ?? ""), estadoBc);
    const avisoVuelta = vuelta ? ` · ${vuelta.texto}` : "";
    // El intento que no entró queda escrito en la orden, y si el pedido quedó ABIERTO
    // en Business Central la orden lo dice sola (aviso rojo del detalle). Nunca tumba
    // la respuesta del error real: ver lib/fallo-posteo.ts.
    await anotarFalloDeBc({
      error: error + avisoVuelta, ordenId, orderNo, accion: "recibir", quien, causa: e,
      pedidoAbierto: vuelta?.quedoAbierto ? String(orderNo ?? "") : undefined,
    });
    // Choque de DIMENSIONES (el CC que el almacén amarra en BC): no se reintenta y
    // no hay nada que conciliar —BC no registró nada—, así que no se le vuelve a
    // preguntar a BC: se explica y se corta. Ver conflictoDeDimensiones en lib/bc.ts.
    // PERIODO CONTABLE CERRADO en BC: la fecha de registro cae fuera del rango
    // permitido. No es la orden ni la factura, y reintentar con LA MISMA FECHA da
    // siempre lo mismo, así que va al aviso que se queda en pantalla en vez de al
    // toast de "queda para reintentar". Ver fechaFueraDeRangoBc en lib/bc.ts.
    if (fechaFueraDeRangoBc(error)) {
      return NextResponse.json({
        ok: false, error: `NO se recibió: ${explicarFechaFueraDeRangoBc(String(postingDate ?? ""))}${avisoVuelta}`,
        frenoFechaBc: true,
      }, { status: 409 });
    }
    const dim = conflictoDeDimensiones(error);
    if (dim) {
      return NextResponse.json({
        ok: false, error: `NO se recibió: ${explicarConflictoDimensiones(dim, String(orderNo ?? ""))}${avisoVuelta}`,
        frenoDimensiones: true, dimensiones: dim,
      }, { status: 409 });
    }
    // FALTA CONFIGURACIÓN CONTABLE en BC (la combinación almacén × grupo de registro
    // que nunca se dio de alta): mismo trato que el choque de dimensiones —no se
    // reintenta, BC no registró nada y no hay qué conciliar—, pero lo arregla
    // Contabilidad y no Proveeduría. Ver faltaConfigContable en lib/bc.ts.
    const cfg = faltaConfigContable(error);
    if (cfg) {
      return NextResponse.json({
        ok: false, error: `NO se recibió: ${explicarFaltaConfigContable(cfg, String(orderNo ?? ""))}${avisoVuelta}`,
        frenoConfigBc: true, configFaltante: cfg,
      }, { status: 409 });
    }
    // ARTÍCULO BLOQUEADO que el freno no vio (BC no contestó la lectura, o lo
    // bloquearon en el medio): se cuenta qué es en vez del JSON crudo.
    const bloqueado = articuloBloqueadoEnBc(error);
    if (bloqueado) {
      return NextResponse.json({
        ok: false, error: `NO se recibió: ${explicarArticuloBloqueado([bloqueado], String(orderNo ?? ""))}${avisoVuelta}`,
        frenoBloqueado: true, bloqueados: [bloqueado],
      }, { status: 409 });
    }
    // Y una FICHA maestra de BC a medio llenar: mismo desenlace, pero lo completa
    // quien mantiene esa ficha. Ver campoVacioEnBc en lib/bc.ts.
    const ficha = campoVacioEnBc(error);
    if (ficha) {
      return NextResponse.json({
        ok: false, error: `NO se recibió: ${explicarCampoVacioEnBc(ficha)}${avisoVuelta}`,
        frenoFichaBc: true, fichaIncompleta: ficha,
      }, { status: 409 });
    }
    const diag = await diagnosticarFalloBc(error, String(orderNo ?? "")).catch(() => null);
    return NextResponse.json({ ok: false, error: error + avisoVuelta, ...(diag ?? {}) }, { status: 502 });
  }
}
