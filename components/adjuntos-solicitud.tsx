"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Button, Card, ConfirmDialog, EmptyState, Select, useToast } from "@/components/ui";
import { useStore } from "@/lib/store";
import { IconFolder } from "@/components/icons";
import { formatDate } from "@/lib/helpers";
import {
  ACEPTA_ADJUNTO, etiquetaTipoAdjunto, MAX_ADJUNTO_BYTES, pesoLegible, TIPOS_ADJUNTO, validarAdjunto,
  type Adjunto, type TipoAdjunto,
} from "@/lib/adjuntos";

// ADJUNTOS DE LA SOLICITUD (IT-8920): la cotización del proveedor, la aprobación de
// quien autorizó y lo que haga falta para explicar después por qué se compró así.
// Se piden aparte (no van en el bootstrap): solo pesan cuando se abre la solicitud.
export function AdjuntosSolicitud({ pedidoId }: { pedidoId: string }) {
  const toast = useToast();
  const { role, modoApi } = useStore();
  // Ver los adjuntos lo puede cualquiera; subir y quitar es de Proveeduría (el
  // servidor igual lo frena por rol).
  const puedeEditar = role === "proveeduria";
  const [adjuntos, setAdjuntos] = useState<Adjunto[] | null>(null);
  const [sinTabla, setSinTabla] = useState(false);
  const [error, setError] = useState("");
  const [tipo, setTipo] = useState<TipoAdjunto>("cotizacion");
  const [subiendo, setSubiendo] = useState(false);
  const [quitar, setQuitar] = useState<Adjunto | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const base = `/api/pedidos/${encodeURIComponent(pedidoId)}/adjuntos`;

  const cargar = useCallback(async () => {
    try {
      const r = await fetch(base, { cache: "no-store" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d?.error || `El servidor contestó ${r.status}.`);
      setAdjuntos(Array.isArray(d.adjuntos) ? d.adjuntos : []);
      setSinTabla(!!d.sinTabla);
      setError("");
    } catch (e: any) {
      setAdjuntos([]);
      setError(String(e?.message ?? e));
    }
  }, [base]);
  useEffect(() => { if (modoApi) void cargar(); }, [cargar, modoApi]);

  async function subir(archivos: FileList | null) {
    const lista = Array.from(archivos ?? []);
    if (input.current) input.current.value = "";
    if (!lista.length) return;
    setSubiendo(true);
    let ok = 0;
    for (const f of lista) {
      // Lo mismo que revisa el servidor (peso, formato y primeros bytes), antes de
      // mandar 10 MB para nada.
      if (f.size > MAX_ADJUNTO_BYTES) {
        toast(`«${f.name}» pesa ${pesoLegible(f.size)}; el máximo es ${pesoLegible(MAX_ADJUNTO_BYTES)}. Si es una foto o un escaneo, bajale la resolución.`, "error");
        continue;
      }
      const v = validarAdjunto(f.name, new Uint8Array(await f.slice(0, 16).arrayBuffer()));
      if (!v.ok) { toast(v.error, "error"); continue; }
      const form = new FormData();
      form.append("archivo", f);
      form.append("tipo", tipo);
      try {
        const r = await fetch(base, { method: "POST", body: form });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d?.error || `El servidor contestó ${r.status}.`);
        ok++;
      } catch (e: any) {
        toast(`No se pudo adjuntar «${f.name}»: ${String(e?.message ?? e)}`, "error");
      }
    }
    setSubiendo(false);
    if (ok) toast(ok === 1 ? `${etiquetaTipoAdjunto(tipo)} adjuntada.` : `${ok} archivos adjuntados como ${etiquetaTipoAdjunto(tipo).toLowerCase()}.`, "success");
    await cargar();
  }

  async function confirmarQuitar() {
    const a = quitar;
    setQuitar(null);
    if (!a) return;
    try {
      const r = await fetch(`${base}?adjunto=${encodeURIComponent(a.id)}`, { method: "DELETE" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d?.error || `El servidor contestó ${r.status}.`);
      toast(`Se quitó «${a.nombre}».`, "success");
    } catch (e: any) {
      toast(`No se pudo quitar «${a.nombre}»: ${String(e?.message ?? e)}`, "error");
    }
    await cargar();
  }

  const puedeSubir = puedeEditar && modoApi && !sinTabla;

  return (
    <>
      <div className="row row--between wrap gap-2 mt-6" style={{ alignItems: "center", marginBottom: 12 }}>
        <h3 className="ds-subtitle" style={{ margin: 0 }}>Adjuntos</h3>
        {puedeSubir && (
          <div className="row gap-2" style={{ alignItems: "center" }}>
            <Select value={tipo} onChange={(e) => setTipo(e.target.value as TipoAdjunto)} ariaLabel="Qué es el archivo" style={{ minWidth: 160 }}>
              {TIPOS_ADJUNTO.map((t) => <option key={t.valor} value={t.valor}>{t.etiqueta}</option>)}
            </Select>
            <Button variant="outline" disabled={subiendo} onClick={() => input.current?.click()}
              title={`PDF, fotos, Excel, Word o correos (.msg, .eml), hasta ${pesoLegible(MAX_ADJUNTO_BYTES)} cada uno`}>
              {subiendo ? "Adjuntando…" : "Adjuntar archivo"}
            </Button>
            <input ref={input} type="file" accept={ACEPTA_ADJUNTO} multiple hidden onChange={(e) => void subir(e.target.files)} />
          </div>
        )}
      </div>
      <Card>
        {!modoApi ? (
          <EmptyState icon={<IconFolder size={22} />} title="Los adjuntos se guardan en la base"
            hint="En el modo de prueba (sin base) no hay dónde guardarlos." />
        ) : adjuntos === null ? (
          <p className="ds-muted ds-body-sm">Cargando adjuntos…</p>
        ) : sinTabla ? (
          <EmptyState icon={<IconFolder size={22} />} title="Todavía no se pueden adjuntar archivos"
            hint="Falta correr sql/pedido_adjunto.sql en la base de la app. Avisale a TI." />
        ) : error ? (
          <p className="ds-body-sm" style={{ color: "var(--ds-text-danger)" }}>No se pudieron leer los adjuntos: {error}</p>
        ) : adjuntos.length === 0 ? (
          <EmptyState icon={<IconFolder size={22} />} title="Sin adjuntos"
            hint={puedeEditar ? "Pegale la cotización del proveedor o la aprobación, para que quien pregunte después sepa por qué se compró así." : undefined} />
        ) : (
          <ul className="adj-lista">
            {adjuntos.map((a) => (
              <li key={a.id} className="adj-item">
                <Badge tone={a.tipo === "aprobacion" ? "green" : a.tipo === "cotizacion" ? "yellow" : "gray"}>{etiquetaTipoAdjunto(a.tipo)}</Badge>
                <span className="adj-item__main">
                  <a className="linklike adj-item__nombre" href={`${base}?adjunto=${encodeURIComponent(a.id)}`} target="_blank" rel="noopener">{a.nombre}</a>
                  <span className="ds-body-sm ds-muted">
                    {pesoLegible(a.tamano)} · {formatDate(a.fecha)}{a.creadoPor ? ` · ${a.creadoPor}` : ""}{a.nota ? ` · ${a.nota}` : ""}
                  </span>
                </span>
                {puedeEditar ? (
                  <button type="button" className="link-btn adj-item__quitar" onClick={() => setQuitar(a)} aria-label={`Quitar ${a.nombre}`}>Quitar</button>
                ) : <span />}
              </li>
            ))}
          </ul>
        )}
      </Card>
      {quitar && (
        <ConfirmDialog title="¿Quitar el adjunto?" confirmLabel="Quitar"
          message={<>Se quita «{quitar.nombre}» de la solicitud. Queda anotado en el historial quién lo quitó.</>}
          onConfirm={() => void confirmarQuitar()} onCancel={() => setQuitar(null)} />
      )}
    </>
  );
}
