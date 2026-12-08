"use client";

import { useEffect, useState } from "react";
import { Field, Input, Select } from "@/components/ui";
import { IconCheck, IconWarning } from "@/components/icons";
import { formatDate, money } from "@/lib/helpers";
import {
  motivosPara, puedeAceptar, queHacer, tituloContraComprobante,
  type ComprobanteCorreo, type ContraComprobante, type DescuadreAceptado, type MotivoDescuadre,
} from "@/lib/contra-comprobante";

// EL TOTAL CONTRA EL PAPEL, en las dos pantallas que registran una factura en BC
// (Registrar factura y Facturas en revisión). La regla está en lib/contra-comprobante.ts;
// el servidor la vuelve a aplicar, así que esto es para que la persona lo vea ANTES de
// darle al botón, no la pared.

/**
 * El comprobante del correo que corresponde al N.º que se está escribiendo. Se busca un
 * rato después de dejar de teclear, no en cada tecla. Si no aparece, o aparecen dos,
 * queda en `null` y no se dice nada: adivinar es peor que callar.
 *
 * El setter se devuelve para que la pantalla pueda poner el que le contestó el
 * servidor cuando la búsqueda de acá no llegó a tiempo.
 */
export function useComprobanteDeFactura(
  numero: string,
  prov: { nombre?: string | null; codigo?: string | null } | null,
) {
  const [comprobante, setComprobante] = useState<ComprobanteCorreo | null>(null);
  const nombre = prov?.nombre ?? "";
  const codigo = prov?.codigo ?? "";
  useEffect(() => {
    setComprobante(null);
    const n = numero.trim();
    if (n.replace(/\D/g, "").replace(/^0+/, "").length < 4 || !prov) return;
    const ctl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const q = new URLSearchParams({ numero: n, proveedor: nombre, proveedorNo: codigo });
        const r = await fetch(`/api/vigilancia/comprobante?${q}`, { cache: "no-store", signal: ctl.signal });
        if (!r.ok) return;
        const j = await r.json();
        setComprobante(j?.comprobante ?? null);
      } catch { /* es una ayuda: si falla, la pantalla sigue igual */ }
    }, 450);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [numero, nombre, codigo, !prov]); // eslint-disable-line react-hooks/exhaustive-deps
  return [comprobante, setComprobante] as const;
}

/**
 * Verde si cuadra; rojo con qué hacer si no. Cuando la persona puede seguir, pide el
 * motivo ahí mismo y avisa por `onAceptado`. Si la diferencia cambia (otra cantidad),
 * el motivo se borra: lo que se aceptó era otra cosa.
 */
export function AvisoContraComprobante({
  c, rol, onAceptado, id, accion = "registrar",
}: {
  c: ContraComprobante | null;
  rol: string | null | undefined;
  onAceptado: (a: DescuadreAceptado | null) => void;
  id?: string;
  /** "facturar" = Facturas en revisión: el material ya está recibido. */
  accion?: "registrar" | "facturar";
}) {
  const [motivo, setMotivo] = useState<MotivoDescuadre | "">("");
  const [detalle, setDetalle] = useState("");
  const dif = c && !c.cuadra ? c.diferencia : null;
  const [difVista, setDifVista] = useState(dif);
  if (difVista !== dif) { setDifVista(dif); setMotivo(""); setDetalle(""); }

  useEffect(() => {
    if (dif == null || !motivo || (motivo === "otro" && detalle.trim().length < 5)) { onAceptado(null); return; }
    onAceptado({ motivo, detalle: detalle.trim() || undefined, diferencia: dif });
  }, [dif, motivo, detalle]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!c) return null;

  if (c.cuadra) {
    return (
      <div id={id} className="ds-callout ds-callout--green" role="status">
        <span className="ds-callout__icon"><IconCheck size={18} /></span>
        <div>
          <div className="ds-callout__title">El total cuadra con la factura que llegó al correo</div>
          <div className="ds-callout__body">
            Comprobante {c.comprobante.consecutivo} · {money(c.comprobante.total, c.moneda)}
          </div>
        </div>
      </div>
    );
  }

  const sigue = puedeAceptar(c.diferencia, rol);
  return (
    <div id={id} className="ds-callout ds-callout--red" role="alert">
      <span className="ds-callout__icon"><IconWarning size={18} /></span>
      <div className="contra-xml">
        <div className="ds-callout__title">{tituloContraComprobante(c)}</div>
        <div className="ds-callout__body">
          <p className="contra-xml__p">{queHacer(c, rol, accion)}</p>
          <p className="contra-xml__p ds-muted">Comprobante {c.comprobante.consecutivo} del {formatDate(c.comprobante.fechaEmision)}.</p>
        </div>
        {sigue && (
          <div className="contra-xml__campos">
            <Field label="¿Por qué no cuadra?">
              <Select value={motivo} placeholder="Elegí el motivo…" onChange={(e) => setMotivo(e.target.value as MotivoDescuadre)}>
                {motivosPara(c.diferencia).map((m) => <option key={m.v} value={m.v}>{m.label}</option>)}
              </Select>
            </Field>
            <Field label={motivo === "otro" ? "¿Cuál?" : "Detalle (opcional)"}
              warning={motivo === "otro" && detalle.trim().length < 5}
              help={motivo === "otro" && detalle.trim().length < 5 ? "Con «Otro motivo» hay que escribir cuál." : "Queda en la bitácora de la orden."}>
              <Input value={detalle} maxLength={300} onChange={(e) => setDetalle(e.target.value)}
                placeholder={c.diferencia > 0
                  ? "Ej. el comprobante del correo es de otra entrega"
                  : "Ej. la otra parte va en el pedido de la semana pasada"} />
            </Field>
          </div>
        )}
      </div>
    </div>
  );
}
