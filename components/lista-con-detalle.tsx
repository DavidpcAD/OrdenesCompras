"use client";

import { useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { EmptyState, Modal } from "@/components/ui";
import { Icon } from "@/components/ds-icon";
import { IconReceipt } from "@/components/icons";

// LISTA CON EL DETALLE AL LADO — el armazón de las pestañas Solicitudes y Órdenes de
// Compras. Tocar una fila no saca de la pantalla: abre lo elegido en un panel pegado
// al borde derecho, de arriba abajo, y la lista le deja su ancho. Así se recorre la
// cola de a una sin ir y volver del detalle.
//
// Sin ancho para los dos (pantalla angosta, o el riel fijado abierto en una ventana
// chica), el detalle sale encima de la lista como `Modal lado`, el mismo de Facturas
// en revisión. El contenido lo pone cada pestaña: `cuerpo` recibe si va al lado,
// porque encima el N.º ya es el título del Modal y repetirlo se lee dos veces.

// Desde cuánto ancho del área de contenido el panel va AL LADO: 400 del panel más
// ~760 para que la tabla de cinco columnas no se corte.
const ANCHO_MINIMO = 1160;

// useLayoutEffect en el navegador (medir antes de pintar: sin esto la lista se pinta
// a todo el ancho y un instante después se encoge), useEffect en el servidor.
const useMedirAntes = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export function ListaConDetalle({ children, abierto, titulo, tituloModal, vacio, cuerpo, pie, onCerrar, onAbrir }: {
  children: React.ReactNode;
  abierto: boolean;
  // "Solicitud" / "Orden de compra": el rótulo de arriba del panel.
  titulo: string;
  // El N.º de lo elegido, que es el título cuando el detalle sale encima.
  tituloModal: string;
  vacio: { titulo: string; hint: string };
  cuerpo: (alLado: boolean) => React.ReactNode;
  pie: React.ReactNode;
  onCerrar: () => void;
  // Abrir lo elegido en su pantalla completa (el ↗ de arriba del panel).
  onAbrir?: () => void;
}) {
  const [alLado, setAlLado] = useState(false);
  // Se mide el área de contenido (sin el riel) y no la ventana: con el riel fijado
  // abierto la misma ventana deja 200 px menos. Se mide su caja de BORDE, que no
  // cambia cuando el panel le reserva su ancho con padding (si se midiera el
  // contenido, reservar el espacio encogería la medida y el panel se iría y volvería).
  useMedirAntes(() => {
    const cont = document.getElementById("contenido-principal");
    if (!cont) return;
    const medir = () => setAlLado(cont.getBoundingClientRect().width >= ANCHO_MINIMO);
    medir();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(medir);
    ro.observe(cont, { box: "border-box" });
    return () => ro.disconnect();
  }, []);

  // El espacio del panel lo reserva el área de contenido, para que la lista se acomode
  // a su lado y nada quede tapado. Se suelta al salir de la pestaña.
  useMedirAntes(() => {
    const cont = document.getElementById("contenido-principal");
    if (!cont || !alLado) return;
    cont.classList.add("has-panel-lado");
    return () => cont.classList.remove("has-panel-lado");
  }, [alLado]);

  // Escape cierra el panel, como el Modal (salvo que haya otro diálogo abierto encima).
  useEffect(() => {
    if (!alLado || !abierto) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector(".modal-overlay, .dt-filter-pop")) onCerrar();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [alLado, abierto, onCerrar]);

  return (
    <>
      {children}

      {/* Por portal a <body>: `.page` lleva un transform de su animación de entrada y
          un `position: fixed` adentro se pegaría a ella y no a la ventana. */}
      {alLado && createPortal(
        abierto ? (
          <aside className="lado" aria-label={`${titulo} ${tituloModal}`}>
            <div className="lado__top">
              <span className="lado__titulo">{titulo}</span>
              <span className="lado__iconos">
                {onAbrir && (
                  <button type="button" className="icon-btn" aria-label="Abrir en pantalla completa" title="Abrir en pantalla completa" onClick={onAbrir}>↗</button>
                )}
                {/* La X del DS es "delete"; su "close" es un chevron hacia abajo. */}
                <button type="button" className="icon-btn" aria-label="Cerrar el detalle" title="Cerrar" onClick={onCerrar}><Icon name="delete" /></button>
              </span>
            </div>
            <div className="lado__cuerpo">{cuerpo(true)}</div>
            <div className="lado__pie">{pie}</div>
          </aside>
        ) : (
          <aside className="lado lado--vacio" aria-label={titulo}>
            <EmptyState icon={<IconReceipt />} title={vacio.titulo} hint={vacio.hint} />
          </aside>
        ),
        document.body,
      )}

      {!alLado && abierto && (
        <Modal lado title={tituloModal} onClose={onCerrar} footer={pie}>
          <div className="modal__cuerpo">{cuerpo(false)}</div>
        </Modal>
      )}
    </>
  );
}
