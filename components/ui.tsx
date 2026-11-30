"use client";

import React, { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconClose, IconChevronDown, IconUser } from "@/components/icons";
import { haptic } from "@/lib/haptic";

// ---------------------------------------------------------------- Button
// Variantes del Adelante DS: green (primaria) · red (destructiva) · white/black ·
// ghost (blanco secundario) · outline (baja énfasis) · yellow. gray = deshabilitado.
type BtnVariant = "green" | "red" | "white" | "black" | "yellow" | "ghost" | "outline" | "gray";
// `xs` (36 px): el botón de BARRA DE HERRAMIENTAS de las pantallas densas (Compras):
// buscador, Columnas, Exportar, el pie del panel lateral. No es el botón de acción
// de una pantalla, que sigue siendo `md`.
type BtnSize = "xs" | "sm" | "md" | "lg";

export function Button({
  variant = "green", size = "md", block, icon, loading, className = "", children, ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: BtnVariant; size?: BtnSize; block?: boolean; icon?: boolean; loading?: boolean;
}) {
  // El DS solo tiene variantes green/red/white/black/gray. ghost/outline/yellow son
  // aliases de la app que se RENDERIZAN como clases reales del DS (secundario = white).
  const DS_VARIANT: Record<string, string> = { ghost: "white", outline: "white", yellow: "green" };
  const dsVariant = DS_VARIANT[variant] ?? variant;
  const cls = [
    "ds-btn", `ds-btn--${dsVariant}`,
    size !== "md" ? `ds-btn--${size}` : "",
    block ? "ds-btn--full" : "",
    icon ? "ds-btn--layout-icon" : "", className,
  ].filter(Boolean).join(" ");
  // Haptic del DS: vibración semántica al presionar (delete para destructiva).
  // El anillo de "pressed" lo maneja el CSS vía :active. onClick nativo se mantiene
  // para preservar activación por teclado.
  // `loading` = la acción ya salió y viaja. El botón queda inerte SOLO (no depende de
  // que la pantalla se acuerde de pasar disabled) y muestra el giro. Acá cada acción
  // escribe en Business Central: un segundo clic crea un segundo pedido de verdad.
  // aria-busy se lo dice al lector de pantalla, que no ve el spinner.
  const inerte = rest.disabled || loading;
  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!inerte) (variant === "red" ? haptic.delete : haptic.select)();
    rest.onPointerDown?.(e);
  };
  return (
    <button className={cls} {...rest} disabled={inerte} aria-busy={loading || undefined} onPointerDown={onPointerDown}>
      {loading ? <span className="ds-btn__spin" aria-hidden /> : null}
      {children}
    </button>
  );
}

// ---------------------------------------------------------------- Field
export function Field({
  label, help, warning, className = "", children,
}: {
  label: string;
  /** Texto bajo el campo. Puede llevar un enlace de acción ("Usar esa fecha"). */
  help?: React.ReactNode;
  warning?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  // Asocia el label con el input (a11y): si el hijo es un elemento simple, le
  // inyecta un id y apunta el htmlFor ahí. Si ya trae id, se respeta. Si el hijo
  // no es un elemento único (fragmento/varios), cae a no asociar (sin romper).
  const autoId = useId();
  const isEl = React.isValidElement(children);
  const childId = isEl ? ((children as React.ReactElement).props.id ?? autoId) : undefined;
  const child = isEl && !(children as React.ReactElement).props.id
    ? React.cloneElement(children as React.ReactElement, { id: autoId })
    : children;
  return (
    <div className={`ds-form-field ${warning ? "ds-form-field--advertencia" : ""} ${className}`.trim()}>
      <label className="ds-form-field__label" htmlFor={childId}>{label}</label>
      <div className="ds-form-field__input-wrap">{child}</div>
      {help && <span className="ds-form-field__help">{help}</span>}
    </div>
  );
}

export const Input = (p: React.InputHTMLAttributes<HTMLInputElement>) => (
  <input className="ds-form-field__input" {...p} />
);

// Dropdown propio (reemplaza al <select> nativo) para que el menú abierto siga
// el design system: menú redondeado, hover y opción activa. API compatible con
// el uso previo: value + onChange(e.target.value) + <option> hijos.
const textOf = (n: React.ReactNode): string => {
  if (n == null || n === false || n === true) return "";
  if (typeof n === "string" || typeof n === "number") return String(n);
  if (Array.isArray(n)) return n.map(textOf).join("");
  if (React.isValidElement(n)) return textOf((n.props as any).children);
  return "";
};
export function Select({
  value, onChange, children, disabled, className = "", style, placeholder = "Seleccioná…", id, ariaLabel,
}: {
  value?: string | number;
  onChange?: (e: { target: { value: string } }) => void;
  children?: React.ReactNode;
  disabled?: boolean;
  className?: string;
  style?: React.CSSProperties;
  placeholder?: string;
  id?: string;
  // Nombre accesible cuando el Select NO va dentro de un <Field> (que ya asocia
  // un <label>). Para Selects "sueltos" (p. ej. filtros) da contexto al lector.
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const options = React.Children.toArray(children).flatMap((c) =>
    React.isValidElement(c) && c.type === "option"
      ? [{ value: String((c.props as any).value ?? ""), label: textOf((c.props as any).children) }]
      : []
  );
  const cur = String(value ?? "");
  const sel = options.find((o) => o.value === cur);
  // Dropdowns con varias opciones: buscador para escribir y filtrar (los muy cortos
  // no lo necesitan). Con buscador, el foco de apertura va al input.
  const searchable = options.length > 4;
  const visibles = searchable && q.trim() ? options.filter((o) => o.label.toLowerCase().includes(q.trim().toLowerCase())) : options;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // El menú va en un PORTAL con posición fija, igual que el del Combobox: dentro de
  // una tabla (que scrollea en X) o de cualquier contenedor con overflow, un menú
  // absoluto queda recortado. Por eso una celda tenía que usar un <select> nativo,
  // que abre el desplegable feo del sistema en vez del del DS.
  const [pos, setPos] = useState<{ left: number; top: number; bottom: number; width: number; avail: number; up: boolean } | null>(null);
  function reposition() {
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - r.bottom;
    const up = spaceBelow < 260 && r.top > spaceBelow;
    // avail = lo que queda hasta el borde derecho de la ventana. El menú puede ser
    // más ancho que el campo, y con position: fixed lo que se sale no genera scroll:
    // simplemente se corta y no hay forma de leerlo.
    setPos({ left: r.left, top: r.bottom, bottom: window.innerHeight - r.top, width: r.width, avail: window.innerWidth - r.left - 8, up });
  }
  useLayoutEffect(() => { if (open) reposition(); /* eslint-disable-next-line */ }, [open]);
  useEffect(() => {
    if (!open) return;
    const h = () => reposition();
    window.addEventListener("scroll", h, true);
    window.addEventListener("resize", h);
    return () => { window.removeEventListener("scroll", h, true); window.removeEventListener("resize", h); };
  }, [open]);
  const pick = (v: string) => { onChange?.({ target: { value: v } }); setOpen(false); setQ(""); triggerRef.current?.focus(); };
  const closeAndFocus = () => { setOpen(false); setQ(""); triggerRef.current?.focus(); };
  // Al abrir, llevar el foco a la opción seleccionada (o la primera) para navegar
  // con teclado. Con buscador, se deja el foco en el input (autoFocus).
  // Depende de `pos` a propósito: el menú no se dibuja en el mismo commit en que
  // se abre (primero hay que medir el campo), así que en ese primer pase el menú
  // todavía no existe y el foco se quedaba en el campo — con el menú abierto y
  // las flechas y Escape muertos. El ref evita que un scroll, que recalcula pos,
  // vuelva a robar el foco a media navegación.
  const yaEnfocado = useRef(false);
  useEffect(() => {
    if (!open) { setQ(""); yaEnfocado.current = false; return; }
    if (searchable || yaEnfocado.current) return;
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []);
    if (!items.length) return;
    yaEnfocado.current = true;
    (items.find((b) => b.getAttribute("aria-selected") === "true") ?? items[0]).focus();
  }, [open, searchable, pos]);
  const onMenuKey = (e: React.KeyboardEvent) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []);
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") { e.preventDefault(); closeAndFocus(); }
    // Tab cierra y devuelve el foco al campo, SIN preventDefault: así el salto sigue
    // desde el campo al siguiente de la fila. Sin esto el menú quedaba abierto (vive
    // en un portal al final del <body>, no al lado del campo) y adentro de un modal
    // la trampa de foco veía el foco "afuera" del diálogo y lo tironeaba al principio.
    else if (e.key === "Tab") { closeAndFocus(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); (items[idx + 1] ?? items[0])?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); (items[idx - 1] ?? items[items.length - 1])?.focus(); }
  };
  return (
    <div className={`combo ds-select ${className}`} style={style}>
      <button ref={triggerRef} type="button" id={id} className="ds-form-field__input ds-select__trigger" disabled={disabled}
        aria-label={ariaLabel} aria-haspopup="listbox" aria-expanded={open}
        onClick={() => { if (!disabled) setOpen((o) => !o); }}
        onKeyDown={(e) => { if (!disabled && !open && (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ")) { e.preventDefault(); setOpen(true); } }}>
        <span className={sel ? "" : "ds-select__ph"}>{sel ? sel.label : placeholder}</span>
        <IconChevronDown size={20} className="ds-select__chev" />
      </button>
      {open && !disabled && pos && createPortal(
        <>
          <div className="ds-select__overlay" onClick={() => setOpen(false)} />
          <div ref={menuRef} className="combo__menu" role="listbox" onKeyDown={onMenuKey}
            style={{
              position: "fixed", left: pos.left,
              // Nunca más angosto que el campo, pero puede crecer si la opción no
              // cabe: en una celda de tabla el campo mide 110px y "TANQUETA ·
              // TANQUETA" quedaba partido en tres renglones.
              minWidth: pos.width, width: "max-content",
              maxWidth: `min(90vw, 420px, ${Math.max(pos.width, pos.avail)}px)`,
              // El borde que NO se usa va en auto a propósito: la clase .combo__menu
              // trae `top: calc(100% + 6px)` y `right: 0` de cuando el menú vivía
              // dentro del campo. Con position: fixed ese top vale la ALTURA DE LA
              // VENTANA, así que al abrir hacia arriba quedaban puestos top y bottom
              // a la vez: el menú se aplastaba a 11px y se iba abajo del todo.
              right: "auto",
              ...(pos.up ? { bottom: pos.bottom + 6, top: "auto" } : { top: pos.top + 6, bottom: "auto" }),
            }}>
            {searchable && (
              <div style={{ padding: 8, borderBottom: "1.5px solid var(--ds-color-gray-100)", position: "sticky", top: 0, background: "var(--ds-surface)", zIndex: 1 }}>
                <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} className="ds-cell-input" style={{ width: "100%" }}
                  aria-label="Buscar opción" placeholder="Buscar…"
                  onKeyDown={(e) => {
                    if (e.key === "ArrowDown") { e.preventDefault(); menuRef.current?.querySelector<HTMLButtonElement>('[role="option"]')?.focus(); }
                    // Enter en el buscador elige la primera coincidencia (antes no
                    // hacía nada: había que bajar con la flecha aunque quedara una).
                    else if (e.key === "Enter" && visibles.length) { e.preventDefault(); pick(visibles[0].value); }
                  }} />
              </div>
            )}
            {visibles.length === 0 && <div className="combo__empty">{options.length === 0 ? "Sin opciones." : "Sin coincidencias."}</div>}
            {visibles.map((o) => (
              <button key={o.value} type="button" role="option" aria-selected={o.value === cur}
                className={`combo__item ${o.value === cur ? "is-active" : ""}`} onClick={() => pick(o.value)}>
                {o.label}
              </button>
            ))}
          </div>
        </>,
        document.body
      )}
    </div>
  );
}

export const Textarea = ({ className = "", ...p }: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
  <textarea className={`ds-form-field__textarea ${className}`.trim()} {...p} />
);

// ---------------------------------------------------------------- Checkbox
// Casilla del DS (.ds-cbx) + etiqueta, envueltas en un <label> accesible.
// Unifica el patrón repetido `<label><input className="ds-cbx"/> …</label>`.
export function Checkbox({
  checked, onChange, label, disabled, className = "", ...rest
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, "type" | "onChange"> & {
  checked?: boolean;
  onChange?: (e: React.ChangeEvent<HTMLInputElement>) => void;
  label?: React.ReactNode;
  disabled?: boolean;
  className?: string;
}) {
  const cls = ["ds-cbx-field", disabled ? "ds-cbx-field--disabled" : "", className].filter(Boolean).join(" ");
  return (
    <label className={cls}>
      <input type="checkbox" className="ds-cbx" checked={checked} disabled={disabled} onChange={onChange} {...rest} />
      {label != null && <span>{label}</span>}
    </label>
  );
}

// ---------------------------------------------------------------- Badge
export function Badge({ tone = "gray", children }: { tone?: string; children: React.ReactNode }) {
  return <span className={`ds-badge ds-badge--${tone}`}>{children}</span>;
}

// ---------------------------------------------------------------- Persona
// QUIÉN hizo algo —creó la orden, la recibió— para leerlo sin abrir el detalle.
// Va como pieza propia y no como un "· Fulano" más dentro de la línea gris: ahí
// el nombre se perdía entre el proveedor y la fecha, que es justo la pregunta
// que Contabilidad hacía parada frente a la lista. El ícono ancla el dato y el
// nombre va en `--ds-text`, no en gris, porque es lo que se viene buscando.
export function Persona({ rotulo, nombre, className = "" }: {
  rotulo?: string; nombre?: string | null; className?: string;
}) {
  // Órdenes viejas, de antes de que se guardara quién las creó, no tienen nombre:
  // no se pinta un "—" que no dice nada. Ahí la respuesta está en el Historial.
  if (!nombre) return null;
  return (
    <span className={`ds-persona ${className}`.trim()} title={rotulo ? `${rotulo} ${nombre}` : nombre}>
      <IconUser size={13} />
      {rotulo && <span className="ds-persona__rot">{rotulo}</span>}
      <span className="ds-persona__nombre">{nombre}</span>
    </span>
  );
}

// ---------------------------------------------------------------- Card
export function Card({
  className = "", interactive, flat, children, ...rest
}: React.HTMLAttributes<HTMLDivElement> & { interactive?: boolean; flat?: boolean }) {
  const cls = ["ds-card", flat ? "ds-card--outlined" : "", interactive ? "ds-card--interactive" : "", className]
    .filter(Boolean).join(" ");
  return <div className={cls} {...rest}>{children}</div>;
}

// ---------------------------------------------------------------- Tile
export function Tile({
  value,
  label,
  accent = "var(--ds-color-green-100)",
  onClick,
  active,
  className = "",
  style,
}: {
  value: React.ReactNode;
  label: string;
  accent?: string;
  onClick?: () => void;
  active?: boolean;
  className?: string;
  style?: React.CSSProperties;
}) {
  if (onClick) {
    const cls = ["tile", "tile--clickable", active ? "is-active" : "", className].filter(Boolean).join(" ");
    return (
      <button type="button" className={cls} style={{ "--tile-accent": accent, ...style } as React.CSSProperties} onClick={onClick} aria-pressed={active}>
        <div className="tile__accent" style={{ background: accent }} />
        <div className="tile__value">{value}</div>
        <div className="tile__label">{label}</div>
      </button>
    );
  }
  return (
    <div className={["tile", className].filter(Boolean).join(" ")} style={style}>
      <div className="tile__accent" style={{ background: accent }} />
      <div className="tile__value">{value}</div>
      <div className="tile__label">{label}</div>
    </div>
  );
}

// ---------------------------------------------------------------- FiltroChip
// El `Tile` cuando su único trabajo es FILTRAR una tabla, no ser marcador.
// Mismo contrato (número + rótulo + acento del estado + `active` con anillo), pero en
// una línea de 40 px en vez de una tarjeta de 120. Se usa donde el conteo grande ya
// vive en otro lado —las pestañas de Compras lo llevan— y los recuadros solo empujaban
// la tabla fuera de la pantalla. Donde el número SÍ es el mensaje, sigue yendo `Tile`.
export function FiltroChip({
  value,
  label,
  accent = "var(--ds-color-green-100)",
  onClick,
  active,
  title,
}: {
  value: React.ReactNode;
  label: string;
  accent?: string;
  onClick: () => void;
  active?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      className={["filtro-chip", active ? "is-active" : ""].filter(Boolean).join(" ")}
      style={{ "--filtro-accent": accent } as React.CSSProperties}
      onClick={onClick}
      aria-pressed={active}
      title={title}
    >
      <span className="ds-punto filtro-chip__dot" aria-hidden />
      <span className="filtro-chip__n">{value}</span>
      {/* El rótulo va en su propio span y no suelto: suelto queda como texto anónimo
          y el lector de pantalla lee "3Todas" de corrido. */}
      <span>{label}</span>
    </button>
  );
}

// ---------------------------------------------------------------- FiltroPastilla
// El filtro de las pantallas densas (Solicitudes y Órdenes de Compras): una pastilla
// de 32 px con el rótulo y su conteo a la derecha. Es el `FiltroChip` cuando hay que
// ganar alto: cinco o seis en una sola línea, sin sombra ni tarjeta. `punto` marca
// las que piden atención (Urgentes) o las que esperan a otra persona. `suave` es el
// segundo renglón: sin caja, para lo que se consulta de vez en cuando.
export function FiltroPastilla({ label, value, active, onClick, punto, suave, title }: {
  label: string;
  value?: React.ReactNode;
  active?: boolean;
  onClick: () => void;
  punto?: string;
  suave?: boolean;
  title?: string;
}) {
  return (
    <button type="button" className={["pastilla", suave ? "pastilla--suave" : "", active ? "is-active" : ""].filter(Boolean).join(" ")}
      onClick={onClick} aria-pressed={!!active} title={title}>
      {punto && <span className="ds-punto pastilla__punto" style={{ background: punto }} aria-hidden />}
      <span>{label}</span>
      {value !== undefined && <span className="pastilla__n">{value}</span>}
    </button>
  );
}

// ---------------------------------------------------------------- Skeleton
// Barra "fantasma" con shimmer del DS para estados de carga. Pasá width/height
// (px o cualquier unidad CSS). aria-hidden: es puramente visual.
export function Skeleton({
  width, height, radius, pill, className = "", style,
}: {
  width?: number | string; height?: number | string; radius?: number | string; pill?: boolean; className?: string; style?: React.CSSProperties;
}) {
  const cls = ["ds-skeleton", pill ? "ds-skeleton--pill" : "", className].filter(Boolean).join(" ");
  return <span aria-hidden className={cls} style={{ width, height, borderRadius: radius, ...style }} />;
}

// ---------------------------------------------------------------- QtyRing
export function QtyRing({ recibida, total }: { recibida: number; total: number }) {
  const pct = total > 0 ? Math.min(1, recibida / total) : 0;
  const complete = pct >= 1 - 1e-9;
  const some = recibida > 0;
  const color = complete ? "var(--ds-color-green-100)" : some ? "var(--ds-color-yellow)" : "var(--ds-color-gray-200)";
  return (
    <span className="ds-qty-selector" title={`${recibida} de ${total}`}>
      <span className="ds-qty-selector__outer" />
      <span
        className="ds-qty-selector__ring"
        style={{ background: `conic-gradient(${color} ${pct * 360}deg, transparent 0deg)` }}
      />
      <span className="ds-qty-selector__inner" style={{ background: "var(--ds-surface)", width: 34, height: 34, borderRadius: "50%", display: "grid", placeItems: "center" }}>
        {Math.round(pct * 100)}%
      </span>
    </span>
  );
}

// ---------------------------------------------------------------- ProgressBar
// Variante lineal para progreso (evita el "anillo" cuando ocupa demasiado foco).
export function ProgressBar({
  value,
  total,
  compact,
}: {
  value: number;
  total: number;
  compact?: boolean;
}) {
  const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((value / total) * 100))) : 0;
  const tone = pct >= 100 ? "var(--ds-color-green-100)" : pct > 0 ? "var(--ds-color-yellow)" : "var(--ds-color-gray-300)";
  return (
    <span
      className={`ds-progress ${compact ? "ds-progress--compact" : ""}`}
      title={`${value} de ${total}`}
      style={{ "--ds-progress": `${pct}%`, "--ds-progress-tone": tone } as React.CSSProperties}
    >
      <span className="ds-progress__track"><span className="ds-progress__fill" /></span>
      <span className="ds-progress__pct">{pct}%</span>
    </span>
  );
}

// ---------------------------------------------------------------- EmptyState
// Estado vacío unificado del DS: ícono opcional en círculo + título + pista.
export function EmptyState({ icon, title, hint }: {
  icon?: React.ReactNode; title: React.ReactNode; hint?: React.ReactNode;
}) {
  return (
    <div className="ds-empty">
      {icon && <span className="ds-empty__icon">{icon}</span>}
      <p className="ds-empty__title">{title}</p>
      {hint && <p className="ds-empty__hint">{hint}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- Modal
// `conLista`: el diálogo trae UNA lista larga (un hijo con la clase `modal__lista`).
// Esa lista toma el alto que sobra y scrollea sola, y el resto —título, campos,
// resumen, botones— queda siempre a la vista. Sin esto había que adivinar en CSS
// cuánto mide lo de alrededor (ver `.addl-scroll`) y, si crecía, salían dos scrolls.
// `lado`: PANEL AL COSTADO en vez de diálogo al centro. Para mirar algo completo (una
// orden con sus líneas, versiones e historial) sin salir de la lista de donde se abrió.
// El contenido que scrollea va en un hijo con la clase `modal__cuerpo`: así el título
// y los botones del pie quedan siempre a la vista. Mismo foco, Escape y portal.
export function Modal({ title, onClose, children, footer, wide, conLista, lado }: {
  title: string; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode; wide?: boolean; conLista?: boolean; lado?: boolean;
}) {
  const titleId = useId();
  const modalRef = useRef<HTMLDivElement>(null);
  const prevFocus = useRef<HTMLElement | null>(null);
  // El diálogo se monta en <body> por PORTAL, no donde lo escribió la pantalla.
  // Un overlay `position: fixed` se posiciona contra el viewport SOLO si ningún
  // ancestro tiene transform/filter; con uno, se posiciona contra ese ancestro y el
  // diálogo deja de cubrir la pantalla (aparece arriba del todo y sale cortado). Eso
  // pasaba con los diálogos escritos dentro de <main class="page">, que arrastra un
  // transform de su animación de entrada. En el body no hay de qué depender.
  const [montado, setMontado] = useState(false);
  useEffect(() => setMontado(true), []);
  // onClose vía ref para que el efecto corra UNA sola vez (montar/desmontar) y no
  // se re-ejecute robando el foco cuando el padre re-renderiza (p.ej. al tipear).
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Diálogo accesible: cerrar con Escape, llevar el foco adentro al abrir,
  // atraparlo (Tab cicla dentro) y restaurarlo al disparador al cerrar.
  useEffect(() => {
    if (!montado) return;
    prevFocus.current = document.activeElement as HTMLElement | null;
    // Bloquear el scroll del fondo mientras el diálogo está abierto (evita el
    // "scroll detrás" del overlay). Se restaura al cerrar.
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const el = modalRef.current;
    const focusables = () => Array.from(
      el?.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])') ?? []
    );
    (focusables()[0] ?? el)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { onCloseRef.current(); return; }
      if (e.key === "Tab" && el) {
        const items = focusables();
        if (items.length === 0) { e.preventDefault(); el.focus(); return; }
        const first = items[0], last = items[items.length - 1], active = document.activeElement;
        if (e.shiftKey && (active === first || !el.contains(active))) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (active === last || !el.contains(active))) { e.preventDefault(); first.focus(); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prevOverflow; prevFocus.current?.focus?.(); };
  }, [montado]);
  if (!montado) return null;   // en el servidor no hay <body> al que portar
  return createPortal(
    <div className={`modal-overlay ${lado ? "modal-overlay--lado" : ""}`} onClick={onClose}>
      <div ref={modalRef} tabIndex={-1} className={`modal ${wide ? "modal--wide" : ""} ${conLista ? "modal--lista" : ""} ${lado ? "modal--lado" : ""}`} role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}>
        <div className="row row--between" style={{ marginBottom: 16 }}>
          <h3 className="ds-subtitle-lg" id={titleId}>{title}</h3>
          <button className="modal-close" onClick={onClose} aria-label="Cerrar"><IconClose size={18} /></button>
        </div>
        {children}
        {footer && <div className="row gap-3 mt-6" style={{ justifyContent: "flex-end" }}>{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------- ConfirmDialog
// Overlay de confirmación (reemplaza window.confirm) para acciones destructivas.
// Evita eliminaciones accidentales con un paso explícito.
export function ConfirmDialog({
  title = "¿Confirmar?", message, confirmLabel = "Eliminar", cancelLabel = "Cancelar",
  tone = "red", onConfirm, onCancel,
}: {
  title?: string; message: React.ReactNode; confirmLabel?: string; cancelLabel?: string;
  tone?: "red" | "green"; onConfirm: () => void; onCancel: () => void;
}) {
  return (
    <Modal title={title} onClose={onCancel}
      footer={<>
        <Button variant="outline" onClick={onCancel}>{cancelLabel}</Button>
        <Button variant={tone} onClick={onConfirm}>{confirmLabel}</Button>
      </>}>
      <p className="ds-body" style={{ lineHeight: 1.5 }}>{message}</p>
    </Modal>
  );
}

// ---------------------------------------------------------------- Toast
type Toast = { id: number; text: string; tone: "success" | "error" | "info" };
const ToastCtx = createContext<(text: string, tone?: Toast["tone"]) => void>(() => {});

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((text: string, tone: Toast["tone"] = "info") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, text, tone }]);
    // El aviso vive según lo que hay que LEER, no un tiempo fijo. Con 3,2 s para
    // todos, los avisos largos —el de "factura registrada", que trae el N.º con
    // que quedó en BC— se iban antes de poder anotarlos. ~45 ms por carácter
    // sobre los 3,2 s de piso, con techo de 12 s para no dejarlo clavado.
    const vida = Math.min(12000, 3200 + text.length * 45);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), vida);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toast-wrap">
        {toasts.map((t) => (
          <div key={t.id}
            role={t.tone === "error" ? "alert" : "status"}
            aria-live={t.tone === "error" ? "assertive" : "polite"}
            className={`toast ${t.tone === "success" ? "toast--success" : t.tone === "error" ? "toast--error" : ""}`}>
            {t.text}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export const useToast = () => useContext(ToastCtx);
