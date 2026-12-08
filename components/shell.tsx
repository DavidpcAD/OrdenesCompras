"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "@/lib/store";
import { Button, ConfirmDialog, Modal, Skeleton } from "@/components/ui";
import type { Role, Notificacion } from "@/lib/types";
import { devolucionesPendientes, formatDate, num } from "@/lib/helpers";
import { helpForPath } from "@/lib/help";
import { calce, marcarNavegacion, moduloDeRuta } from "@/lib/navegacion";
import { borrarCacheBootstrap } from "@/lib/cache-bootstrap";
import {
  IconBell, IconList, IconReceipt, IconCheck, IconDelivery, IconFolder,
  IconPlus, IconLogout, IconBox, IconWarning, IconEdit, IconMatrix, IconUser,
  AdelanteMark,
} from "@/components/icons";

const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

// "hace 40 s" / "hace 3 min" / "hace 2 h" — para el indicador de frescura.
function haceCuanto(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `hace ${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `hace ${m} min`;
  return `hace ${Math.round(m / 60)} h`;
}

// Íconos de tema (sol/luna). SVG inline como la hamburguesa/cerrar del riel.
const IconMoon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
  </svg>
);
const IconSun = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
  </svg>
);

// Ícono por tipo de notificación (el color lo da la clase notif-item__icon--<tipo>).
const NOTIF_ICON: Record<Notificacion["tipo"], React.ReactNode> = {
  pedido: <IconList size={18} />,
  orden: <IconBox size={18} />,
  factura: <IconReceipt size={18} />,
  devuelto: <IconWarning size={18} />,
};

type IconCmp = React.ComponentType<{ size?: number }>;
// alt: rutas extra que activan esta pestaña. Prefijo por defecto; sufijo "$" = ruta exacta.
type NavItem = { href: string; label: string; icon: IconCmp; alt?: string[] };
type RoleAction = { href: string; label: string };

const ROLE_META: Record<Role, { label: string; persona: string; home: string; nav: NavItem[]; action?: RoleAction; color: string; icon: IconCmp }> = {
  proveeduria: {
    label: "Proveeduría", persona: "Angie", home: "/proveeduria/compras?vista=resumen", color: "var(--ds-color-yellow)", icon: IconReceipt,
    action: { href: "/proveeduria/directa", label: "Compra directa" },
    nav: [
      // Dashboard, Solicitudes y Órdenes eran tres entradas y son vistas de la misma
      // tubería: se fusionaron en Órdenes de compra, con pestañas adentro (?vista=). Las
      // rutas viejas redirigen, y las que cuelgan de ellas —los detalles, armar la
      // orden, la vista por línea— entran por `alt` para que el riel siga encendido.
      {
        href: "/proveeduria/compras", label: "Órdenes de compra", icon: IconReceipt,
        alt: ["/proveeduria$", "/proveeduria/dashboard", "/proveeduria/solicitudes", "/proveeduria/ordenes", "/proveeduria/pedidas", "/proveeduria/nueva", "/proveeduria/directa"],
      },
      { href: "/proveeduria/devoluciones", label: "Devoluciones", icon: IconWarning },
      { href: "/proveeduria/inventarios", label: "Inventarios", icon: IconBox },
      { href: "/proveeduria/reportes", label: "Reportes", icon: IconMatrix },
      // Cotejo contra Business Central: encuentra el material que está en una orden
      // y no llegó a BC (CP-005172 llegó a la factura del proveedor con una línea
      // de menos y nadie se enteró hasta ver el papel).
      { href: "/proveeduria/conciliacion-bc", label: "Conciliación BC", icon: IconCheck },
      // Auditoría de facturas es de Contabilidad, no de acá: Conciliación BC mira una
      // ORDEN contra su pedido en BC, la auditoría mira el buzón contra lo registrado.
    ],
  },
  facturacion: {
    // Bodega (ej. Pedro): recibe el material. Interfaz mínima — solo lo por recibir.
    label: "Bodega", persona: "Pedro", home: "/facturacion", color: "var(--ds-color-red-100)", icon: IconDelivery,
    nav: [
      { href: "/facturacion", label: "Órdenes por recibir", icon: IconDelivery },
      { href: "/facturacion/recibidas", label: "Facturas digitadas", icon: IconCheck },
      // La ficha de BC de cada proveedor (teléfono, correo, cédula) con sus NC
      // pendientes. Va también acá porque Jessie y Jerson entran con este rol.
      { href: "/facturacion/proveedores", label: "Proveedores", icon: IconUser },
    ],
  },
  contabilidad: {
    // Contabilidad (ej. Kattya): recibir y facturar, notas de crédito, cargos de
    // tercero, consulta, archivo y la auditoría del buzón contra Business Central.
    label: "Contabilidad", persona: "Kattya", home: "/facturacion/notas-credito", color: "var(--ds-color-gray-300)", icon: IconFolder,
    nav: [
      // Recibir también es de ella. La pantalla de Bodega ya tenía lista la variante
      // de Contabilidad (tabla de escritorio, las tres fechas editables) y la API ya
      // la dejaba registrar; lo único que faltaba era la entrada en el menú.
      { href: "/facturacion", label: "Órdenes por recibir", icon: IconDelivery },
      { href: "/facturacion/notas-credito", label: "Notas de crédito", icon: IconEdit },
      // Con quién hablar por cada NC: la ficha de BC del proveedor y lo que tiene pendiente.
      { href: "/facturacion/proveedores", label: "Proveedores", icon: IconUser },
      { href: "/facturacion/cargo", label: "Cargo sobre factura", icon: IconPlus },
      // Los detalles que cuelgan de estas dos entran por `alt`: sin eso, ahora que
      // "/facturacion" está en el menú, el riel saltaba a Órdenes por recibir al abrir
      // una orden desde Todas o una factura desde Archivo.
      { href: "/facturacion/todas", label: "Todas las órdenes", icon: IconReceipt, alt: ["/facturacion/ver/"] },
      { href: "/facturacion/archivo", label: "Archivo", icon: IconFolder, alt: ["/facturacion/recepcion/"] },
      // Auditoría de facturas: lee el buzón de facturación y dice, de cada comprobante
      // que llegó, si ya se registró en BC y cuánto tardó. Más las señales que BC
      // delata solo: borradores, dobles registros, proveedores que se callaron. Va con
      // Kattya, que es quien registra las facturas y responde por lo que falta.
      { href: "/facturacion/vigilancia", label: "Auditoría de facturas", icon: IconWarning },
    ],
  },
};

// UN SOLO MODELO DE VISIBILIDAD (IT-6039, dic 2026). Cualquiera con sesión puede VER
// cualquier pantalla; lo que cada rol puede HACER lo frena el servidor
// (lib/autorizacion.ts), que ya dejaba leer todo. Antes el shell devolvía a cada quien
// a su módulo, así que Bodega no podía mirar una orden de Proveeduría aunque la API se
// la contestara. El menú propio queda igual que siempre; debajo, "Consultar" lleva a
// los otros módulos, y estando en uno ajeno se ven sus pantallas con su nombre arriba.
const ROLES: Role[] = ["proveeduria", "facturacion", "contabilidad"];
const MENUS = Object.fromEntries(ROLES.map((r) => [r, ROLE_META[r].nav])) as Record<Role, NavItem[]>;
/** Las entradas de un módulo que el rol propio no tiene ya en su menú. */
const soloDe = (r: Role, propio: Role) => ROLE_META[r].nav.filter((n) => !ROLE_META[propio].nav.some((m) => m.href === n.href));

// LO PRIMERO QUE SE VE AL ABRIR LA APP. Mientras se decide quién entra —leer el rol
// guardado y, si la pantalla no es la de su rol, mandarlo a la suya— todavía no hay
// nada que mostrar. Y como el shell se pinta en el navegador, este es además el HTML
// que sirve el servidor: es lo que queda en pantalla hasta que baja el JS, que con
// datos móviles no es un parpadeo.
//
// Por eso no dice "Cargando…" sobre una página en blanco (David, viendo una orden que
// tardaba: "ese cargando que aparece quítelo de todas las pantallas"). Se pinta el
// CHASIS —el riel y, en celular, la barra de arriba, en su lugar de siempre— con el
// contenido en skeleton: la pantalla que llega no aterriza sobre el vacío, solo se
// rellena.
function ChasisCargando() {
  return (
    <div className="app-shell" aria-busy="true">
      <header className="topbar topbar--solo-movil"><div className="topbar__spacer" /></header>
      <nav className="app-nav" aria-hidden />
      <div className="app-content">
        <main className="page">
          <div className="col gap-4">
            <Skeleton width={240} height={30} radius={8} style={{ display: "block" }} />
            <Skeleton width={360} height={16} radius={6} style={{ display: "block" }} />
            <Skeleton width="100%" height={340} radius={16} style={{ display: "block", marginTop: 8 }} />
          </div>
        </main>
      </div>
    </div>
  );
}

export function AppShell({ role, children }: { role: Role; children: React.ReactNode }) {
  const { role: current, setRole, usuario, setUsuario, pedidos, ordenes, notificaciones, marcarNotifsLeidas, marcarNotifLeida, hydrated, errorCarga, cargando, recargar, ultimaSync, datosDeCache, progresoCarga, modoApi, sesionExpirada } = useStore();
  const router = useRouter();
  const pathname = usePathname();
  const [notifOpen, setNotifOpen] = useState(false);
  // Desktop: RIEL de íconos. Colapsado por defecto; se expande al pasar el mouse
  // (preview) y el toggle lo FIJA (pinned) empujando el contenido. Se recuerda.
  const [pinned, setPinned] = useState(false);
  // Móvil: DRAWER que abre el FAB de menú (overlay temporal).
  const [navOpen, setNavOpen] = useState(false);
  const [ready, setReady] = useState(false); // evita animar el riel al cargar
  const [logoutOpen, setLogoutOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false); // panel ⓘ "qué es esta pantalla"
  // Tema (claro/oscuro). El valor real vive en <html data-theme>; el script
  // no-flash del layout lo fija antes de pintar. Aquí solo lo reflejamos/alternamos.
  const [theme, setTheme] = useState<"light" | "dark">("light");
  // Reloj lento, solo para que el indicador de frescura envejezca a la vista
  // ("hace 2 min" tiene que subir a 3 sin tocar nada). 15 s es suficiente.
  const [ahora, setAhora] = useState(0);
  useEffect(() => {
    if (!modoApi) return;
    // También al sincronizar (no solo cada 15 s): si no, apenas después de un
    // refresco el rótulo seguiría diciendo "hace 40 s" hasta el próximo tic.
    setAhora(Date.now());
    const id = setInterval(() => setAhora(Date.now()), 15000);
    return () => clearInterval(id);
  }, [modoApi, ultimaSync]);
  const isMobile = () => typeof window !== "undefined" && window.matchMedia("(max-width: 760px)").matches;
  const closeNavOnMobile = () => { if (isMobile()) setNavOpen(false); };
  useEffect(() => {
    setPinned(localStorage.getItem("adelante_oc_navpin") === "1");
    const t = (document.documentElement.getAttribute("data-theme") as "light" | "dark") || "light";
    setTheme(t);
    setReady(true);
  }, []);
  function toggleTheme() {
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      try { localStorage.setItem("adelante_oc_theme", next); } catch {}
      return next;
    });
  }
  useEffect(() => { if (ready) try { localStorage.setItem("adelante_oc_navpin", pinned ? "1" : "0"); } catch {} }, [pinned, ready]);
  // Cerrar el drawer móvil al navegar.
  useEffect(() => { if (isMobile()) setNavOpen(false); }, [pathname]);
  // Anotar el cambio de pantalla en el registro de navegación de la pestaña. De ahí
  // salen dos cosas: que "volver" pueda usar el historial (y devolver la pantalla
  // anterior tal como estaba) sin riesgo de sacar al usuario del sistema, y que las
  // tablas distingan una VUELTA de una entrada nueva. La primera pintada no cuenta.
  // Se anota en un efecto a propósito: durante el render, un `router.replace` (guardar
  // una compra directa, por ejemplo) subiría el contador sin que el historial crezca, y
  // "Volver" creería que hay a dónde volver. Las tablas, que se pintan antes de esto,
  // preguntan aparte con `visitaDe(pathname)`.
  useEffect(() => { marcarNavegacion(pathname); }, [pathname]);
  // Cerrar con Escape el drawer móvil y el panel de notificaciones.
  useEffect(() => {
    if (!navOpen && !notifOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setNavOpen(false); setNotifOpen(false); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen, notifOpen]);
  function cerrarSesion() {
    setLogoutOpen(false);
    // Borra la cookie de sesión del server además del estado local, y la última carga
    // guardada en el navegador: el que abra después no tiene por qué ver las órdenes
    // de quien acaba de salir (ver lib/cache-bootstrap.ts).
    borrarCacheBootstrap();
    fetch("/api/logout", { method: "POST" }).catch(() => {}).finally(() => {
      setRole(null); setUsuario(null); router.replace("/");
    });
  }
  // Notificaciones relevantes para el rol de quien entró (o sin rol específico): no
  // cambian por estar consultando la pantalla de otro módulo.
  const notifsRol = notificaciones.filter((n) => !n.rol || n.rol === (current ?? role));
  const noLeidas = notifsRol.filter((n) => !n.leida).length;
  // Punto rojo del menú: avisos que salen del DATO, no de que el usuario los "lea"
  // (al revés de la campanita). Hoy solo Devoluciones: cuenta lo ACCIONABLE — las
  // solicitudes que el ingeniero ya corrigió (hay que ordenarlas) y las órdenes que
  // Aprobación rechazó. Lo que sigue esperando al ingeniero no cuenta: no hay nada
  // que hacer con eso y el número no se podía bajar nunca.
  const avisos = useMemo<Record<string, number>>(() => ({
    "/proveeduria/devoluciones": devolucionesPendientes(current ?? role, pedidos, ordenes),
  }), [current, role, pedidos, ordenes]);
  function toggleNotif() {
    // Abrir el panel NO marca leídas: cada notificación queda resaltada (no leída)
    // hasta que el usuario la abre (clic) o usa "Marcar todas como leídas".
    setNotifOpen((o) => !o);
  }

  // guard: esperar a que el store lea el rol de localStorage (hydrated) para no
  // rebotar al login al recargar la página. Solo entonces se decide redirigir. Ya no
  // se rebota a quien abre la pantalla de otro módulo (ver "UN SOLO MODELO" arriba).
  useEffect(() => {
    if (!hydrated) return;
    if (current === null) router.replace("/");
  }, [current, router, hydrated]);

  if (!hydrated || current === null) {
    return <ChasisCargando />;
  }

  const propio: Role = current;
  const meta = ROLE_META[propio];
  // De qué módulo es la pantalla abierta. Sin entrada que calce, el del layout.
  const modulo: Role = moduloDeRuta(pathname, propio, MENUS) ?? role;
  const ajeno = modulo !== propio;
  const navAjeno = ajeno ? soloDe(modulo, propio) : [];
  // "Consultar": los otros módulos, menos el que ya se está viendo.
  const otros = ROLES.filter((r) => r !== propio && r !== modulo);
  const hasNav = meta.nav.length > 1;
  // Total para el FAB de móvil: SOLO de las secciones que este rol tiene en el menú
  // (si no, Bodega vería un punto rojo que no lleva a ninguna parte).
  const avisosTotal = meta.nav.reduce((n, item) => n + (avisos[item.href] ?? 0), 0);
  // FAB de acción visible → el contenido necesita espacio inferior para no quedar tapado.
  // No en su propia pantalla, ni en flujos de creación/edición, ni en la vista de
  // impresión (ahí el FAB verde se monta encima del documento del proveedor).
  const showActionFab = !!meta.action && pathname !== meta.action.href
    && !pathname.includes("/nueva") && !pathname.endsWith("/imprimir") && !pathname.endsWith("/editar");
  // Cuál item del nav está activo (match más largo por href/alt). En un módulo ajeno
  // se busca entre SUS entradas: "/facturacion" del menú propio calza con el Archivo
  // de Contabilidad, y no tiene que quedar encendido.
  const activeHref = (ajeno ? navAjeno : meta.nav)
    .map((n) => ({ href: n.href, len: calce(pathname, n) }))
    .filter((x) => x.len > 0)
    .sort((a, b) => b.len - a.len)[0]?.href ?? "";  // sin match → no se marca ninguna (no cae al home)

  const itemDeMenu = (n: NavItem) => {
    const Icon = n.icon;
    const active = activeHref === n.href;
    const aviso = avisos[n.href] ?? 0;
    // Con aviso, el nombre accesible/tooltip dice cuántas hay: el punto
    // solo no le sirve a quien usa lector de pantalla.
    const rotulo = aviso > 0 ? `${n.label} · ${aviso} por atender` : n.label;
    return (
      <button key={n.href} className={`app-nav__item${active ? " is-active" : ""}`}
        title={rotulo} aria-label={aviso > 0 ? rotulo : undefined}
        onClick={() => { router.push(n.href); closeNavOnMobile(); }} aria-current={active ? "page" : undefined}>
        <span className="app-nav__ic"><Icon size={20} />{aviso > 0 && <span className="app-nav__dot" aria-hidden />}</span>
        <span className="app-nav__label">{n.label}</span>
      </button>
    );
  };

  // Frescura de los datos. La app se refresca sola cada 45 s (y al volver a la
  // pestaña), pero eso el usuario no lo puede ver: sin este indicador, "estar al
  // día" era un acto de fe y la única forma de asegurarse era recargar a mano.
  // De cuándo es lo que se está viendo: lo confirmado con el servidor o, mientras
  // todavía no contesta, lo que se pintó de la caché del navegador. Las dos cosas son
  // "la última vez que esto vino de la base", que es lo que la barra promete.
  const sincronizado = ultimaSync ?? datosDeCache;
  const edadMs = sincronizado ? Math.max(0, ahora - sincronizado) : null;
  const sesionVencida = sesionExpirada;
  // La carga inicial viene por tandas (ver `cargarPorLotes` en lib/store.tsx) y eso
  // se DICE: lo que está en pantalla ya se puede usar, pero todavía no es toda la
  // historia, así que decir "Al día" en ese rato sería mentira.
  const pct = progresoCarga && progresoCarga.total > 0
    ? Math.min(99, Math.round((progresoCarga.hechos / progresoCarga.total) * 100))
    : null;
  const sync = errorCarga
    ? { clase: " is-error", texto: sesionVencida ? "Sesión vencida" : "Sin conexión",
        tip: sesionVencida ? "Tu sesión venció: iniciá sesión otra vez" : `No se pudo confirmar con el servidor · ${errorCarga}` }
    : pct !== null
      ? { clase: " is-stale", texto: `Cargando ${pct} %`,
          tip: `Trayendo la historia por tandas: ${num.format(progresoCarga!.hechos)} de ${num.format(progresoCarga!.total)} documentos. Lo que ya está en pantalla se puede usar; lo viejo sigue entrando.` }
    : edadMs === null
      ? { clase: "", texto: "Conectando…", tip: "Trayendo los datos del servidor" }
      : edadMs < 90_000
        ? { clase: " is-ok", texto: "Al día", tip: `Confirmado con el servidor ${haceCuanto(edadMs)} · se actualiza solo` }
        : { clase: " is-stale", texto: haceCuanto(edadMs), tip: `Última confirmación con el servidor ${haceCuanto(edadMs)}` };
  const syncTexto = cargando && !progresoCarga ? "Actualizando…" : sync.texto;
  const onSync = () => { if (sesionVencida) window.location.assign("/?motivo=sesion"); else void recargar(); };
  const contNoLeidas = noLeidas > 9 ? "9+" : String(noLeidas);
  const iconoAyuda = <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="12" cy="12" r="9" /><path d="M12 16v-4" /><path d="M12 8h.01" /></svg>;
  // El panel de notificaciones sale de DOS lugares: en escritorio de la campana del
  // riel (a la par del menú), en celular de la de la barra de arriba. Cada uno se
  // esconde por CSS en la otra pantalla, así que nunca se ven los dos.
  const panelNotif = (clase: string) => (
    <>
      <div className="notif-overlay" onClick={() => setNotifOpen(false)} />
      <div className={clase}>
        <div className="notif-panel__head">
          <span className="notif-panel__title">Notificaciones</span>
          {noLeidas > 0 && (
            <button type="button" className="notif-panel__mark" onClick={() => marcarNotifsLeidas()}>
              {noLeidas} sin leer · Marcar todas
            </button>
          )}
        </div>
        {notifsRol.length === 0 ? (
          <div className="notif-empty">
            <span className="notif-empty__icon"><IconBell size={22} /></span>
            Sin notificaciones
          </div>
        ) : (
          <div className="notif-list">
            {notifsRol.slice(0, 30).map((n) => (
              <button key={n.id} className={`notif-item ${n.leida ? "" : "is-unread"}`}
                onClick={() => { marcarNotifLeida(n.id); setNotifOpen(false); if (n.href) router.push(n.href); }}>
                <span className={`notif-item__icon notif-item__icon--${n.tipo}`}>{NOTIF_ICON[n.tipo]}</span>
                <span className="notif-item__body">
                  <span className="notif-item__msg">{n.mensaje}</span>
                  <span className="notif-item__date">{formatDate(n.fecha)}</span>
                </span>
                {!n.leida && <span className="notif-item__dot" aria-hidden />}
              </button>
            ))}
          </div>
        )}
      </div>
    </>
  );

  return (
    <div className={`app-shell${pinned ? " pinned" : ""}${navOpen ? " nav-open" : ""}${ready ? " is-ready" : ""}`}>
      {/* Skip link (a11y, WCAG 2.4.1): primer foco de teclado; salta el nav. */}
      <a href="#contenido-principal" className="skip-link">Saltar al contenido</a>
      {/* La barra de arriba es SOLO de celular. En escritorio se comía 64 px de alto en
          todas las pantallas para cuatro cosas que caben en el pie del riel —frescura,
          ayuda, campana— y una identidad que la tarjeta del riel ya decía (David: "en
          escritorio el espacio vertical es lo más importante, siempre"). En celular se
          queda: el riel es un cajón cerrado y ahí la campana no se vería nunca. Sin riel
          (un rol de una sola pantalla) tampoco hay a dónde mudarla, así que se queda. */}
      <header className={`topbar${hasNav ? " topbar--solo-movil" : ""}`}>
        <div className="topbar__spacer" />
        <div className="topbar__user">
          {/* Frescura de los datos: verde = confirmado con el servidor hace poco.
              Clickeable para forzar la sincronización sin recargar la página. */}
          {modoApi && (
            <button type="button" className={`sync-chip ds-tip${sync.clase}`} data-tip={sync.tip} title={sync.tip}
              onClick={onSync} disabled={cargando} aria-label={sync.tip}>
              <span className="sync-chip__dot" aria-hidden />
              <span className="sync-chip__txt">{syncTexto}</span>
            </button>
          )}
          {/* Ayuda de la pantalla (qué es / para qué sirve) */}
          <button type="button" className="notif-bell ds-tip" data-tip="Qué es esta pantalla" title="Qué es esta pantalla"
            onClick={() => setHelpOpen(true)} aria-label="Ayuda de esta pantalla" aria-haspopup="dialog">
            {iconoAyuda}
          </button>
          {/* Campanita de notificaciones */}
          <div style={{ position: "relative" }}>
            <button className="notif-bell ds-tip" data-tip="Notificaciones" title="Notificaciones" onClick={toggleNotif} aria-label="Notificaciones" aria-haspopup="menu" aria-expanded={notifOpen}>
              <IconBell size={20} />{noLeidas > 0 && <span className="notif-bell__dot">{contNoLeidas}</span>}
            </button>
            {notifOpen && panelNotif("notif-panel")}
          </div>
          <div className="topbar__identity" style={{ background: "var(--ds-color-black)", color: "var(--ds-color-white)" }}>
            <span className="topbar__avatar">{(usuario ?? meta.persona).slice(0, 2).toUpperCase()}</span>
            <span>{cap(usuario ?? meta.persona)} · {meta.label}</span>
          </div>
        </div>
      </header>
      {hasNav && (
        <>
          {/* Fondo oscuro detrás del drawer (solo visible en móvil). */}
          {navOpen && <div className="app-nav-overlay" onClick={() => setNavOpen(false)} aria-hidden />}
          {/* En móvil abierto actúa como drawer modal → role=dialog/aria-modal
              (solo con navOpen; en desktop el mismo <aside> es el rail, no modal). */}
          <nav className={`app-nav${navOpen ? " is-open" : ""}`} aria-label="Secciones"
            role={navOpen ? "dialog" : undefined} aria-modal={navOpen ? true : undefined}>
            <div className="app-nav__head">
              {/* Desktop: hamburguesa que abre/cierra el riel (binario). Siempre visible. */}
              <button type="button" className="app-nav__burger"
                onClick={() => setPinned((p) => !p)}
                aria-label={pinned ? "Encoger menú" : "Expandir menú"} title={pinned ? "Encoger menú" : "Expandir menú"} aria-pressed={pinned}>
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M3 6h18M3 12h18M3 18h18" /></svg>
              </button>
              <Link href={meta.home} className="app-nav__brand" title="Compras Adelante" onClick={closeNavOnMobile}>
                <span className="topbar__logo"><AdelanteMark width={19} /></span>
                <span className="app-nav__brand-name">Compras Adelante</span>
              </Link>
              {/* Móvil: cerrar el drawer. */}
              <button type="button" className="app-nav__close" onClick={() => setNavOpen(false)} aria-label="Cerrar menú">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
              </button>
            </div>
            <span className="app-nav__section app-nav__label">Menú</span>
            {meta.nav.map(itemDeMenu)}
            {ajeno && (
              <>
                <span className="app-nav__section app-nav__label">{ROLE_META[modulo].label}</span>
                {navAjeno.map(itemDeMenu)}
              </>
            )}
            <span className="app-nav__section app-nav__label">Consultar</span>
            {otros.map((r) => {
              const Icon = ROLE_META[r].icon;
              // Se entra por la primera pantalla que el rol propio no tiene: a Contabilidad,
              // "Bodega" la lleva a Facturas digitadas y no a Órdenes por recibir, que ya es suya.
              const destino = soloDe(r, propio)[0]?.href ?? ROLE_META[r].home;
              return (
                <button key={r} type="button" className="app-nav__item" title={`Ver ${ROLE_META[r].label}`}
                  onClick={() => { router.push(destino); closeNavOnMobile(); }}>
                  <span className="app-nav__ic"><Icon size={20} /></span>
                  <span className="app-nav__label">{ROLE_META[r].label}</span>
                </button>
              );
            })}

            {/* Pie del sidebar: lo que era la barra de arriba (solo escritorio) + cambio
                de tema + tarjeta de usuario + salir. */}
            <div className="app-nav__foot">
              {/* Lo que vivía en la barra de arriba. Mismo ítem que el resto del riel:
                  colapsado es el ícono (con `title` nativo, que el riel recorta el
                  tooltip propio) y fijado lleva el rótulo. En celular no sale: ahí la
                  barra de arriba sigue existiendo y ya los tiene. */}
              <div className="app-nav__barra">
                {modoApi && (
                  <button type="button" className={`app-nav__item app-nav__sync${sync.clase}`} title={sync.tip}
                    onClick={onSync} disabled={cargando} aria-label={sync.tip}>
                    <span className="app-nav__ic"><span className="app-nav__sync-dot" aria-hidden /></span>
                    <span className="app-nav__label">{syncTexto}</span>
                  </button>
                )}
                <button type="button" className="app-nav__item" title="Qué es esta pantalla"
                  onClick={() => setHelpOpen(true)} aria-label="Ayuda de esta pantalla" aria-haspopup="dialog">
                  <span className="app-nav__ic">{iconoAyuda}</span>
                  <span className="app-nav__label">Ayuda de esta pantalla</span>
                </button>
                <button type="button" className={`app-nav__item${notifOpen ? " is-open" : ""}`}
                  title={noLeidas > 0 ? `Notificaciones · ${noLeidas} sin leer` : "Notificaciones"}
                  aria-label={noLeidas > 0 ? `Notificaciones · ${noLeidas} sin leer` : "Notificaciones"}
                  onClick={toggleNotif} aria-haspopup="menu" aria-expanded={notifOpen}>
                  <span className="app-nav__ic"><IconBell size={20} />{noLeidas > 0 && <span className="app-nav__count" aria-hidden>{contNoLeidas}</span>}</span>
                  <span className="app-nav__label">Notificaciones</span>
                </button>
                {notifOpen && panelNotif("notif-panel notif-panel--riel")}
              </div>
              <button type="button" className="app-nav__item app-nav__theme" onClick={toggleTheme}
                title={theme === "dark" ? "Cambiar a modo claro" : "Cambiar a modo oscuro"}
                aria-pressed={theme === "dark"}>
                <span className="app-nav__ic">{theme === "dark" ? <IconSun /> : <IconMoon />}</span>
                <span className="app-nav__label">{theme === "dark" ? "Modo claro" : "Modo oscuro"}</span>
                <span className={`app-nav__switch${theme === "dark" ? " is-on" : ""} app-nav__label`} aria-hidden><i /></span>
              </button>

              <div className="app-nav__user">
                <span className="app-nav__avatar">{(usuario ?? meta.persona).slice(0, 2).toUpperCase()}</span>
                <span className="app-nav__user-meta app-nav__label">
                  <span className="app-nav__user-name">{cap(usuario ?? meta.persona)}</span>
                  <span className="app-nav__user-role">{meta.label}</span>
                </span>
                <button type="button" className="app-nav__logout app-nav__label" title="Salir"
                  onClick={() => { setNavOpen(false); setLogoutOpen(true); }} aria-label="Cerrar sesión">
                  <IconLogout size={20} />
                </button>
              </div>
            </div>
          </nav>
        </>
      )}

      <div className="app-body">
        <div id="contenido-principal" tabIndex={-1} className={`app-content${showActionFab ? " has-fab" : ""}`}>
          {/* En la pantalla de otro módulo se puede mirar todo; las acciones las frena
              el servidor con un "es de Proveeduría". Esto lo dice ANTES de que alguien
              lo descubra a medio llenar un formulario. */}
          {ajeno && (
            <div className="modulo-ajeno" role="note">
              <div className="modulo-ajeno__in">
                <span>Estás consultando una pantalla de <strong>{ROLE_META[modulo].label}</strong>. Si algo no te deja hacerlo, es porque le toca a {ROLE_META[modulo].label}.</span>
                <Link href={meta.home} className="linklike ds-nowrap">Volver a {meta.label}</Link>
              </div>
            </div>
          )}
          {/* Si no se pudieron traer los datos, avisarlo: si no, la app se ve vacía
              y parece que no hay pedidos/órdenes (era solo un console.error). */}
          {errorCarga && (
            <div className={`ds-callout ${sesionVencida ? "ds-callout--yellow" : "ds-callout--red"} carga-error`} role="alert">
              <span className="ds-callout__icon"><IconWarning size={18} /></span>
              <div style={{ flex: 1 }}>
                <div className="ds-callout__title">
                  {sesionVencida ? "Tu sesión venció" : "No se pudo confirmar con el servidor"}
                </div>
                {/* Decir QUÉ se está viendo, no un "puede estar incompleto" genérico:
                    en modo base ya no hay datos de relleno, así que o es lo último
                    que cargó bien (y se dice de cuándo), o no hay nada. */}
                <div className="ds-callout__body">
                  {sesionVencida
                    ? "Se cierra sola si pasan 30 días sin usar la app en este equipo, o si cambió tu contraseña o tus permisos. Iniciá sesión otra vez para seguir."
                    : sincronizado
                      ? `Estás viendo lo último que cargó bien (${haceCuanto(edadMs ?? 0)}). Puede haber cambios más nuevos.`
                      : "Todavía no se pudieron traer los datos, así que esta pantalla está vacía: no es que no haya nada."}
                </div>
                {!sesionVencida && <div className="ds-label ds-muted" style={{ marginTop: 2 }}>{errorCarga}</div>}
              </div>
              {sesionVencida ? (
                <Button size="sm" onClick={() => window.location.assign("/?motivo=sesion")}>Iniciar sesión</Button>
              ) : (
                <Button variant="outline" size="sm" disabled={cargando} onClick={() => { void recargar(); }}>
                  {cargando ? "Reintentando…" : "Reintentar"}
                </Button>
              )}
            </div>
          )}
          {children}
        </div>
      </div>

      {/* FAB menú (arriba-izquierda) — solo cuando el drawer está cerrado. Lleva el
          mismo punto rojo que el ítem del menú: con el drawer cerrado el ítem no se ve. */}
      {hasNav && !navOpen && (
        <button type="button" className="ds-btn ds-btn--black ds-btn--layout-icon fab fab--menu" onClick={() => setNavOpen(true)}
          aria-label={avisosTotal > 0 ? `Abrir menú · ${avisosTotal} por atender` : "Abrir menú"}>
          {avisosTotal > 0 && <span className="app-nav__dot" aria-hidden />}
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 6h18M3 12h18M3 18h18" /></svg>
        </button>
      )}

      {/* FAB de la acción principal del rol (abajo-derecha). No en su propia
          pantalla ni en flujos de creación (ahí ya hay barra de acciones). */}
      {showActionFab && meta.action && (
        <button type="button" className="ds-btn ds-btn--green fab fab--action" onClick={() => router.push(meta.action!.href)}>
          <IconPlus size={20} /><span>{meta.action.label}</span>
        </button>
      )}

      {/* Ayuda contextual: qué es la pantalla actual y para qué sirve. */}
      {helpOpen && (() => {
        // La pestaña de Compras va en la query, y el shell no la mira con
        // `useSearchParams` a propósito: eso obliga a un Suspense alrededor del riel
        // entero para algo que solo importa acá. Se lee de `window` en el momento de
        // abrir el panel, que es siempre en el navegador y siempre con la URL al día.
        const vista = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("vista");
        const h = helpForPath(pathname, vista);
        return (
          <Modal title={h.titulo} onClose={() => setHelpOpen(false)} wide>
            <p className="ds-muted" style={{ lineHeight: 1.5, marginBottom: "var(--ds-space-5)" }}>{h.resumen}</p>
            <div className="help-sec">
              <h4 className="help-sec__h">Para qué sirve</h4>
              <ul className="help-list">
                {h.detalle.map((d, i) => <li key={i}>{d}</li>)}
              </ul>
            </div>
            {h.pasos && h.pasos.length > 0 && (
              <div className="help-sec">
                <h4 className="help-sec__h">Paso a paso</h4>
                <ol className="help-steps">
                  {h.pasos.map((p, i) => <li key={i}>{p}</li>)}
                </ol>
              </div>
            )}
            {h.tips && h.tips.length > 0 && (
              <div className="help-sec">
                <h4 className="help-sec__h">Tips</h4>
                <ul className="help-list help-list--tips">
                  {h.tips.map((t, i) => <li key={i}>{t}</li>)}
                </ul>
              </div>
            )}
          </Modal>
        );
      })()}

      {/* Confirmar cierre de sesión (DS ConfirmDialog). */}
      {logoutOpen && (
        <ConfirmDialog title="Cerrar sesión" message="¿Seguro que querés salir de tu sesión?"
          confirmLabel="Salir" cancelLabel="Quedarme" tone="red"
          onConfirm={cerrarSesion} onCancel={() => setLogoutOpen(false)} />
      )}
    </div>
  );
}

export { ROLE_META };
