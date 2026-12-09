import { NextResponse } from "next/server";
import { bcEnMantenimiento, explicarBcEnMantenimiento, bcRecibir, reponerLanzamientoTrasFallo, type EstadoBcPedido, diagnosticarFalloBc, verificarLineasPosteables, frenoRegistroActivo, conflictoDeDimensiones, explicarConflictoDimensiones, faltaConfigContable, explicarFaltaConfigContable, campoVacioEnBc, explicarCampoVacioEnBc, fechaFueraDeRangoBc, explicarFechaFueraDeRangoBc } from "@/lib/bc";
import { frenarPorEncabezado } from "@/lib/freno-encabezado";
import { frenarPorPrecio } from "@/lib/freno-precio";
import { actor, exigirSesion } from "@/lib/actor";
import type { Role } from "@/lib/types";
import { guardarRecepcionTrasBc } from "@/lib/guardado-tras-bc";
import { anotarFalloDeBc } from "@/lib/fallo-posteo";
import { liquidarTrasRecepcion } from "@/lib/liquidar-obra-tras-bc";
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
    // Quién recibe, de la cookie firmada (ver lib/actor.ts): queda sellado en el
    // pedido de BC y firma el movimiento de la obra si la factura se registra después.
    quien = await actor(cuerpo);
    const receiptNo = await bcRecibir(orderNo, lineas ?? [], postingDate ?? "", quien.usuario);
    // El material ya entró en BC: la recepción se guarda acá en esta misma llamada.
    const guardado = await guardarRecepcionTrasBc(cuerpo?.recepcion, "", quien, ordenId);
    // CONSUMO DIRECTO: lo que entró al almacén de la obra se liquida a su tarea apenas
    // llega, aunque la factura quede en revisión (BC ajusta el costo al facturarla).
    // Nunca tumba la recepción. Ver lib/liquidar-obra.ts.
    const liquidacion = await liquidarTrasRecepcion({
      orden: frenoProv.orden, orderNo: String(orderNo ?? ""), recepcionNo: receiptNo,
      postingDate: String(postingDate ?? ""), quien,
    });
    return NextResponse.json({ ok: true, receiptNo, ...guardado, ...(liquidacion ? { liquidacion } : {}) });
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
    // Y una FICHA maestra de BC a medio llenar: mismo desenlace, pero lo completa
    // quien mantiene esa ficha. Ver campoVacioEnBc en lib/bc.ts.
    const ficha = campoVacioEnBc(error);
    if (ficha) {
      return NextResponse.json({
        ok: false, error: `NO se recibió: ${explicarCampoVacioEnBc(ficha)}${avisoVuelta}`,
        frenoFichaBc: true, fichaIncompleta: ficha,
      }, { status: 409 });
    }
    // BC EN MANTENIMIENTO (503 de Microsoft): BC no procesó nada y reintentar sí
    // sirve, pero en un rato. Se explica y no se le vuelve a preguntar a BC para el
    // diagnóstico, que con el tenant caído solo sumaría espera. Ver bcEnMantenimiento.
    if (bcEnMantenimiento(error)) {
      return NextResponse.json({ ok: false, error: explicarBcEnMantenimiento("recibir") + avisoVuelta, bcEnMantenimiento: true }, { status: 503 });
    }
    const diag = await diagnosticarFalloBc(error, String(orderNo ?? "")).catch(() => null);
    return NextResponse.json({ ok: false, error: error + avisoVuelta, ...(diag ?? {}) }, { status: 502 });
  }
}
