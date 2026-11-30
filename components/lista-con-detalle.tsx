"use client";

import { useEffect, useRef, useState } from "react";
import { EmptyState, Modal } from "@/components/ui";
import { Icon } from "@/components/ds-icon";
import { IconReceipt } from "@/components/icons";

// LISTA CON EL DETALLE AL LADO — el armazón de las pestañas Solicitudes y Órdenes de
// Compras. Tocar una fila no saca de la pantalla: abre lo elegido en un panel pegado a
// la derecha, y así se recorre la cola de a una sin ir y volver del detalle.
//
// Sin ancho para el panel (pantalla angosta, o el riel fijado abierto), el detalle
// sale encima de la lista como `Modal lado`, el mismo de Facturas en revisión.
//
// El contenido lo pone cada pestaña: `cuerpo` recibe si va al lado, porque encima el
// N.º ya es el título del Modal y repetirlo en el cuerpo se lee dos veces.

// Desde cuánto ancho de la zona el panel va AL LADO. Con menos, la tabla quedaba en
// ~600 px y sus cinco columnas no cabían sin cortarse.
const ANCHO_PANEL_AL_LADO = 1080;

export function ListaConDetalle({ children, abierto, rotulo, tituloModal, vacio, cuerpo, pie, onCerrar }: {
  children: React.ReactNode;
  abierto: boolean;
  // "Detalle de solicitud": el rótulo chico arriba del panel.
  rotulo: string;
  // El N.º de lo elegido, que es el título cuando el detalle sale encima.
  tituloModal: string;
  vacio: { titulo: string; hint: string };
  cuerpo: (alLado: boolean) => React.ReactNode;
  pie: React.ReactNode;
  onCerrar: () => void;
}) {
  // ¿Cabe el panel al lado? Se mide la zona y no la ventana: con el riel fijado
  // abierto la misma ventana deja 200 px menos.
  const zonaRef = useRef<HTMLDivElement>(null);
  const [alLado, setAlLado] = useState(true);
  useEffect(() => {
    const el = zonaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setAlLado(e.contentRect.width >= ANCHO_PANEL_AL_LADO));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // EL PIE DEL PANEL SIEMPRE A LA VISTA. El panel arranca debajo del encabezado y
  // solo se pega arriba al bajar; con un tope fijo en CSS (alto de la ventana) su pie
  // quedaba debajo del borde hasta hacer scroll. Se mide el espacio que queda de
  // verdad desde donde está, y se recalcula al bajar. Va directo al estilo del
  // elemento y no a un estado: así el scroll no repinta la tabla.
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    let raf = 0;
    // Abajo a la derecha flota "Compra directa" (components/shell.tsx): el pie del
    // panel termina arriba de él, con el mismo margen que `.app-content.has-fab`.
    const abajo = el.closest(".has-fab") ? 92 : 24;
    const medir = () => {
      raf = 0;
      const arriba = Math.max(el.getBoundingClientRect().top, 0);
      el.style.maxHeight = `${Math.max(320, window.innerHeight - arriba - abajo)}px`;
    };
    const pedir = () => { if (!raf) raf = requestAnimationFrame(medir); };
    medir();
    // En captura: el que scrollea puede ser la ventana o un contenedor del shell.
    document.addEventListener("scroll", pedir, { passive: true, capture: true });
    window.addEventListener("resize", pedir);
    return () => {
      document.removeEventListener("scroll", pedir, { capture: true });
      window.removeEventListener("resize", pedir);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [alLado, abierto]);

  return (
    <>
      <div ref={zonaRef} className={`ld ${alLado ? "ld--al-lado" : ""}`}>
        <div className="ld__lista">{children}</div>

        {alLado && (
          abierto ? (
            <aside ref={panelRef} className="ld-panel" aria-label={`${rotulo} ${tituloModal}`}>
              <div className="ld-panel__top">
                <span className="ds-label ds-muted">{rotulo}</span>
                {/* La X del DS es "delete"; su "close" es un chevron hacia abajo. */}
                <button type="button" className="icon-btn" aria-label="Cerrar el detalle" title="Cerrar" onClick={onCerrar}><Icon name="delete" /></button>
              </div>
              <div className="ld-panel__cuerpo">{cuerpo(true)}</div>
              <div className="ld-panel__pie">{pie}</div>
            </aside>
          ) : (
            <aside className="ld-panel ld-panel--vacio" aria-label={rotulo}>
              <EmptyState icon={<IconReceipt />} title={vacio.titulo} hint={vacio.hint} />
            </aside>
          )
        )}
      </div>

      {!alLado && abierto && (
        <Modal lado title={tituloModal} onClose={onCerrar} footer={pie}>
          <div className="modal__cuerpo">{cuerpo(false)}</div>
        </Modal>
      )}
    </>
  );
}
