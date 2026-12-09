import { NextResponse } from "next/server";
import { bcEnMantenimiento, explicarBcEnMantenimiento, bcRegistrarFactura, bcSetTarjetaYDimension, reponerLanzamientoTrasFallo, type EstadoBcPedido, diagnosticarFalloBc, verificarLineasPosteables, frenoRegistroActivo, conflictoDeDimensiones, explicarConflictoDimensiones, faltaConfigContable, explicarFaltaConfigContable, campoVacioEnBc, explicarCampoVacioEnBc, fechaFueraDeRangoBc, explicarFechaFueraDeRangoBc } from "@/lib/bc";
import { frenarPorEncabezado } from "@/lib/freno-encabezado";
import { frenarPorPrecio } from "@/lib/freno-precio";
import { anotarAceptado, frenarPorComprobante } from "@/lib/freno-comprobante";
import { actor, exigirSesion } from "@/lib/actor";
import type { Role } from "@/lib/types";
import { guardarRecepcionTrasBc } from "@/lib/guardado-tras-bc";
import { anotarFalloDeBc } from "@/lib/fallo-posteo";
import { liquidarTrasRecepcion } from "@/lib/liquidar-obra-tras-bc";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Registra (Recibir + Facturar) una factura parcial del pedido en Business Central
// Y LA GUARDA ACÁ, en la misma llamada.
// body: { orderNo, vendorInvoiceNo, vendorNo?, lineas: [{itemNo, qty}], postingDate?,
//         cargo?: { itemChargeNo, descripcion?, monto, metodo? },  ← flete del viaje
//         recepcion?: { idOrdenCompra, numeroFactura, fechas…, total, lineas[] } }
//
// Ese `recepcion` es el arreglo de fondo del hueco que dejó CP-005394: antes el
// guardado local era un SEGUNDO viaje que hacía el navegador después de este, y todo
// lo que pasara en el medio (pestaña cerrada, sesión vencida, red caída) dejaba la
// factura registrada en BC y la app en cero. Ver lib/guardado-tras-bc.ts.
//
// Cuando BC dice NO, la respuesta no se queda en el texto crudo: se DIAGNOSTICA
// (ver diagnosticarFalloBc). La diferencia importa porque la pantalla mandaba a
// reintentar siempre, y hay dos "no" contra los que reintentar no sirve nunca —
// la factura ya registrada en BC y el pedido que ya no existe allá porque se
// completó. `vendorNo` es opcional: solo sirve para ENCONTRAR esa factura en BC
// y mostrarle a Bodega cuál es.
export async function POST(req: Request) {
  const sinSesion = await exigirSesion();
  if (sinSesion) return sinSesion;
  const cuerpo = await req.json().catch(() => ({} as any));
  const { orderNo, vendorInvoiceNo, vendorNo, ordenId, lineas, postingDate, cargo, tarjeta, totalConIva, descuadreAceptado } = cuerpo ?? {};
  // Se declara ACÁ y no dentro del try porque el catch también lo necesita: el
  // intento fallido se anota a nombre de quien lo hizo (ver lib/fallo-posteo.ts).
  let quien: { usuario: string; rol: Role } | null = null;
  // Cómo estaba el pedido en BC al EMPEZAR, según el freno de encabezado. Es lo
  // único que después permite saber si el posteo lo des-lanzó (ver abajo).
  let estadoBc: EstadoBcPedido | undefined;
  try {
    // FRENO 1 — el ENCABEZADO del pedido en BC: que siga siendo del mismo proveedor
    // y que esté LANZADO allá. Va ANTES que el de líneas porque es lo más caro de
    // deshacer: una línea mal registrada se corrige, una factura cargada al proveedor
    // equivocado hay que anularla con nota de crédito. Ver lib/freno-encabezado.ts.
    const frenoProv = await frenarPorEncabezado(orderNo, ordenId, vendorNo, "registrar");
    estadoBc = frenoProv.estadoBc;
    if (frenoProv.freno) return NextResponse.json(frenoProv.freno, { status: 409 });
    // FRENO: antes de mover un peso, se comprueba que cada línea exista en el pedido
    // de BC con saldo suficiente. Los procedures del codeunit se saltan en silencio
    // la línea que no calzan (FindFirst sin else) y devuelven el N.º de la factura
    // igual, así que sin esto la app da por recibido lo que BC nunca registró.
    // BC_FRENO_REGISTRO=0 lo apaga desde Azure: si el chequeo diera un falso
    // positivo, Bodega no podría recibir un camión y no se puede esperar un despliegue.
    const freno = frenoRegistroActivo()
      ? await verificarLineasPosteables(String(orderNo ?? ""), lineas ?? [], "recibir")
      : { ok: true, problemas: [] as string[], verificado: false, bc: undefined };
    if (!freno.ok) {
      return NextResponse.json({
        ok: false,
        error: `NO se registró: Business Central no puede recibir ${freno.problemas.length} de las líneas de esta factura.\n\n`
          + freno.problemas.map((p) => `• ${p}`).join("\n")
          + `\n\nCorregí el pedido ${orderNo} en BC (o la orden acá) y volvé a intentar. La orden queda por recibir.`,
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
      accion: "registrar", bcYaLeido: freno.bc,
    }).catch(() => null);   // el freno nunca puede tumbar un registro por su cuenta
    if (frenoMonto) return NextResponse.json(frenoMonto, { status: 409 });
    const cargoValido = cargo && cargo.itemChargeNo && Number(cargo.monto) > 0
      ? { itemChargeNo: String(cargo.itemChargeNo), descripcion: cargo.descripcion ? String(cargo.descripcion) : undefined, monto: Number(cargo.monto), metodo: cargo.metodo ? String(cargo.metodo) : undefined }
      : undefined;
    // Quién registra: sale de la COOKIE FIRMADA, no del body (mismo criterio que la
    // bitácora — ver lib/actor.ts). Va a BC para que el consumo directo de la obra
    // quede firmado en los Movs. proyecto ("Realizado por"), que hasta ahora salía
    // en blanco porque el usuario de BC es siempre la cuenta de servicio.
    quien = await actor(cuerpo);
    // FRENO 4 — EL PAPEL: que el total que va a quedar en BC sea el que cobró el
    // proveedor, según el XML que mandó al buzón. Va después de saber QUIÉN registra
    // (BC de más solo lo deja pasar Contabilidad) y antes de tocar BC (la tarjeta ya
    // escribe en el pedido). Ver lib/contra-comprobante.ts.
    const frenoXml = await frenarPorComprobante({
      orden: frenoProv.orden, numeroFactura: vendorInvoiceNo, totalConIva,
      aceptado: descuadreAceptado, rol: quien.rol, accion: "registrar",
    }).catch(() => null);   // el freno nunca puede tumbar un registro por su cuenta
    if (frenoXml && "freno" in frenoXml) return NextResponse.json(frenoXml.freno, { status: 409 });
    // PAGO CON TARJETA — SOLO CONTABILIDAD (cualquier orden). Antes de postear, ponerle al pedido la
    // forma de pago (la tarjeta) y la dimensión del encabezado. Lo hace el codeunit, que
    // reabre y relanza sin re-disparar la aprobación (AdelanteAPI 1.2.22.0). Va DESPUÉS
    // de los frenos (lectura) y ANTES de postear. El gate por rol es la pared de verdad:
    // la UI solo le muestra el paso de tarjeta a Contabilidad, y acá se exige igual, por
    // si llega un request armado a mano. Si no calza (tarjeta o valor), BC no registra
    // nada y la orden queda por recibir con el motivo del codeunit en pantalla.
    if (tarjeta?.paymentMethodCode && quien.rol === "contabilidad") {
      try {
        await bcSetTarjetaYDimension(
          String(orderNo ?? ""), String(tarjeta.paymentMethodCode),
          String(tarjeta.dimCode ?? ""), String(tarjeta.dimValueCode ?? ""),
        );
      } catch (e: any) {
        return NextResponse.json({
          ok: false, error: `NO se registró: ${String(e?.message ?? e)}`, frenoTarjeta: true,
        }, { status: 409 });
      }
    }
    const postedNo = await bcRegistrarFactura(orderNo, vendorInvoiceNo, lineas ?? [], postingDate ?? "", cargoValido, quien.usuario);
    // BC ya registró. De acá en adelante NADA puede hacer que la respuesta diga que
    // no se registró: lo único que queda por saber es si además se pudo guardar acá.
    const guardado = await guardarRecepcionTrasBc(cuerpo?.recepcion, postedNo, quien, ordenId);
    await anotarAceptado(frenoXml, ordenId, quien);
    // CONSUMO DIRECTO: el artículo de obra entró al almacén de la obra (sin Proyecto en
    // la línea, regla de Contabilidad) y acá se liquida a su obra y tarea con la misma
    // operación de Boletas. Nunca tumba el registro. Ver lib/liquidar-obra.ts.
    const liquidacion = await liquidarTrasRecepcion({
      orden: frenoProv.orden, orderNo: String(orderNo ?? ""), postingDate: String(postingDate ?? ""), quien,
    });
    return NextResponse.json({ ok: true, postedNo, ...guardado, ...(liquidacion ? { liquidacion } : {}) });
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
      error: error + avisoVuelta, ordenId, orderNo, accion: "registrar", quien, causa: e,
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
        ok: false, error: `NO se registró: ${explicarFechaFueraDeRangoBc(String(postingDate ?? ""))}${avisoVuelta}`,
        frenoFechaBc: true,
      }, { status: 409 });
    }
    const dim = conflictoDeDimensiones(error);
    if (dim) {
      return NextResponse.json({
        ok: false, error: `NO se registró: ${explicarConflictoDimensiones(dim, String(orderNo ?? ""))}${avisoVuelta}`,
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
        ok: false, error: `NO se registró: ${explicarFaltaConfigContable(cfg, String(orderNo ?? ""))}${avisoVuelta}`,
        frenoConfigBc: true, configFaltante: cfg,
      }, { status: 409 });
    }
    // Y una FICHA maestra de BC a medio llenar: mismo desenlace, pero lo completa
    // quien mantiene esa ficha. Ver campoVacioEnBc en lib/bc.ts.
    const ficha = campoVacioEnBc(error);
    if (ficha) {
      return NextResponse.json({
        ok: false, error: `NO se registró: ${explicarCampoVacioEnBc(ficha)}${avisoVuelta}`,
        frenoFichaBc: true, fichaIncompleta: ficha,
      }, { status: 409 });
    }
    // BC EN MANTENIMIENTO (503 de Microsoft): BC no procesó nada y reintentar sí
    // sirve, pero en un rato. Se explica y no se le vuelve a preguntar a BC para el
    // diagnóstico, que con el tenant caído solo sumaría espera. Ver bcEnMantenimiento.
    if (bcEnMantenimiento(error)) {
      return NextResponse.json({ ok: false, error: explicarBcEnMantenimiento("registrar") + avisoVuelta, bcEnMantenimiento: true }, { status: 503 });
    }
    // El diagnóstico habla con BC otra vez: si eso también falla, se responde el
    // error de siempre (nunca se pierde el motivo original por sondear).
    const diag = await diagnosticarFalloBc(error, String(orderNo ?? ""), String(vendorInvoiceNo ?? ""), String(vendorNo ?? ""))
      .catch(() => null);
    return NextResponse.json({ ok: false, error: error + avisoVuelta, ...(diag ?? {}) }, { status: 502 });
  }
}
