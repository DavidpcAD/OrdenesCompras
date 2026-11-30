"use client";

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { createPortal } from "react-dom";
import {
  useReactTable, getCoreRowModel, getSortedRowModel, getFilteredRowModel, getPaginationRowModel,
  getFacetedRowModel, getFacetedUniqueValues, flexRender,
  type Column, type ColumnDef, type FilterFn, type OnChangeFn, type SortingState, type ColumnFiltersState, type VisibilityState, type ColumnOrderState, type PaginationState,
} from "@tanstack/react-table";
import { Button, Card, Checkbox, ConfirmDialog, EmptyState, Field, Input, Modal, Select, Skeleton, useToast } from "@/components/ui";
import { IconChevronDown, IconTable } from "@/components/icons";
import { Icon } from "@/components/ds-icon";
import { cuenta, num } from "@/lib/helpers";
import { useStore } from "@/lib/store";
import { visitaDe } from "@/lib/navegacion";
import { conservaBusqueda, escribirMarcaFila, leerMarcaFila, type MarcaFila } from "@/lib/memoria-tabla";
import { CalendarioRango } from "@/components/calendario-rango";

// Texto plano de un valor de celda (para opciones y comparación de filtro).
const asText = (v: unknown): string => v == null ? "" : String(v);

// Ícono por defecto para el estado vacío de las tablas (documento con líneas).
const EMPTY_ICON = (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8M8 12h8M8 16h5" />
  </svg>
);

// Filtro multi-selección: el valor del filtro es un arreglo de valores permitidos.
// Vacío/undefined = sin filtro (todas). Coincide si el texto de la celda está en el set.
const multiFilter: FilterFn<any> = (row, colId, value) => {
  if (!value || (Array.isArray(value) && value.length === 0)) return true;
  return (value as string[]).includes(asText(row.getValue(colId)));
};

// Filtro de fecha por RANGO: el valor es { from?, to? } en ISO (YYYY-MM-DD).
// Compara la parte de fecha del valor de la celda (funciona día/mes/año/rango).
type DateRange = { from?: string; to?: string };
const dateRangeFilter: FilterFn<any> = (row, colId, value) => {
  const r = value as DateRange | undefined;
  if (!r || (!r.from && !r.to)) return true;
  const v = asText(row.getValue(colId)).slice(0, 10);
  if (!v) return false;
  if (r.from && v < r.from) return false;
  if (r.to && v > r.to) return false;
  return true;
};
const isDateCol = (c: { meta?: unknown }) => !!(c.meta as { date?: boolean } | undefined)?.date;

// Motor de tabla reutilizable (TanStack, headless) con el design system de la app.
// Vista Tabla o Grid, ordenar, filtro por columna, búsqueda global, mostrar/ocultar
// y reordenar columnas, paginación, y VISTAS guardadas por usuario en SQL (/api/vistas).
// Cada columna debe tener `id`; opcional meta.label (nombre legible) y meta.num (derecha).

// "Todas": una sola página con todo adentro, que se recorre bajando (como la lista
// de Business Central). No es un modo aparte —sigue siendo la paginación de
// TanStack— sino un tamaño de página tan grande que nunca hay página 2; así el
// estado guardado, las vistas y el export siguen funcionando igual.
export const TODAS_LAS_FILAS = 100000;

type ColMeta = { label?: string; num?: boolean; date?: boolean };
type VistaCfg = {
  columnOrder?: ColumnOrderState; columnVisibility?: VisibilityState; sorting?: SortingState;
  columnFilters?: ColumnFiltersState; globalFilter?: string; pageSize?: number; modo?: "tabla" | "grid";
};
type Vista = { id: number; nombre: string; config: VistaCfg; esPredeterminada: boolean };

// El botón ⇕ y el panel que despliega, sueltos para las tablas que NO son una
// DataTable (p. ej. "Facturas en revisión" en Archivo, que es una lista corta
// sin buscador). Son los mismos que usa la DataTable por dentro: así una fila que
// se abre se ve y se mueve igual en toda la app.
export function BotonLineas({ abierto, onClick }: { abierto: boolean; onClick: () => void }) {
  return (
    <button type="button" className={`dt-exp-btn${abierto ? " is-open" : ""}`} aria-expanded={abierto}
      title={abierto ? "Ocultar líneas" : "Ver líneas"} onClick={onClick}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9l6 6 6-6" /></svg>
    </button>
  );
}

// La fila que va debajo de la que se abrió. `children` llega en null mientras está
// cerrada, para no armar el panel de cada fila de la tabla sin que nadie lo vea.
// `plano`: la tabla ya vive dentro de una tarjeta, así que el panel no lleva la suya.
export function FilaExpandida({ abierta, colSpan, children, plano = false }: { abierta: boolean; colSpan: number; children: ReactNode; plano?: boolean }) {
  return (
    <tr className="dt-exp-row">
      <td colSpan={colSpan} style={{ padding: 0, border: 0 }}>
        <div className={`dt-exp-wrap${abierta ? " is-open" : ""}`}>
          <div className="dt-exp-clip">
            {/* `.dt-exp-card`: el detalle va contenido en una tarjeta
                pegada a la izquierda, no estirado a lo ancho de la
                tabla (ver el bloque en globals.css). */}
            <div className="dt-exp-body"><div className={`dt-exp-card${plano ? " dt-exp-card--plano" : ""}`}>{children}</div></div>
          </div>
        </div>
      </td>
    </tr>
  );
}

export function DataTable<T>({
  data, columns, tablaKey, getRowId, onRowClick, rowClassName, vacio = "No hay registros.", modoInicial = "tabla", renderExpanded,
  titulo = "Reporte", buscarPlaceholder = "Buscar en la tabla…", loading = false, columnVisibilityInicial, paginacion = true,
  pageSizeInicial, resumen, claveMemoria, densa = false, filtrosRapidos = [], nombreFilas,
}: {
  data: T[];
  columns: ColumnDef<T, any>[];
  tablaKey: string;
  // Llave de la memoria de sesión (columnas, orden, búsqueda), si tiene que ser otra
  // que `tablaKey`. Para cuando la MISMA tabla se arma distinto en dos pantallas: la
  // lista de órdenes compacta de Compras y la completa de Bodega comparten las Vistas
  // guardadas (`tablaKey`), pero no pueden pisarse las columnas a la vista.
  claveMemoria?: string;
  // MODO DENSO (Solicitudes y Órdenes de Compras): barra de herramientas de 36 px con
  // el buscador, los filtros de `filtrosRapidos` como desplegables y un embudo para
  // filtrar por cualquier otra columna; encabezado claro en vez del negro, filas más
  // bajas y un pie con "1–50 de 62 solicitudes" y las páginas numeradas. Los filtros
  // salen del encabezado (ahí solo se ve el embudo de la columna que tiene uno puesto).
  // Las demás tablas de la app no lo usan y quedan como estaban.
  densa?: boolean;
  filtrosRapidos?: string[];
  // Cómo se llaman las filas en el pie: ["solicitud", "solicitudes"].
  nombreFilas?: [string, string];
  getRowId?: (row: T) => string;
  onRowClick?: (row: T) => void;
  rowClassName?: (row: T) => string;
  vacio?: string;
  modoInicial?: "tabla" | "grid";
  // Si se pasa, cada fila gana un botón ⇕ que despliega este contenido (p.ej. las líneas).
  renderExpanded?: (row: T) => ReactNode;
  // Título del reporte al exportar (CSV/PDF). El export usa las filas FILTRADAS
  // y las columnas visibles, así que "filtrás en la app y descargás eso".
  titulo?: string;
  // Placeholder de la barra de búsqueda: ideal pasar un ejemplo de lo que se busca.
  buscarPlaceholder?: string;
  // Si true y aún no hay datos, muestra filas/tarjetas skeleton (carga de SQL/BC).
  loading?: boolean;
  // Columnas que arrancan ocultas ({ interno: false }). Es la BASE: lo que el
  // usuario haya elegido después en "Columnas" pisa esto, porque su elección viaja
  // en el estado guardado. Sirve para columnas que existen para BUSCAR y no para
  // leerse — el buscador global mira todas las columnas, visibles o no, y el
  // export solo se lleva las visibles.
  columnVisibilityInicial?: VisibilityState;
  // `false` = esta tabla NO se pagina NUNCA: se ven todas las filas y se recorren
  // bajando, y no se muestra la barra de páginas. No es un default que el estado
  // guardado pueda pisar — es la pantalla la que decide, porque hay listas (las
  // líneas pendientes de Proveeduría) donde partir en páginas es el problema.
  paginacion?: boolean;
  // Cuántas filas por página arranca mostrando esta pantalla (por defecto 50).
  // `TODAS_LAS_FILAS` = de corrido, sin páginas, pero conservando el selector para
  // poder acotarlo si la lista se pone muy larga.
  pageSizeInicial?: number;
  // Una línea de resumen sobre lo que se está VIENDO (las filas ya filtradas), al
  // lado de la búsqueda. Existe porque un contador que no respeta el filtro no
  // contesta nada: lo que se quiere saber es "de estas, cuántas…".
  resumen?: (filas: T[]) => ReactNode;
}) {
  const { usuario, cargando, errorCarga, ultimaSync, modoApi } = useStore();
  // Inyecta el filtro multi-selección a las columnas que no traigan uno propio.
  const cols = useMemo(() => columns.map((c) => (c.filterFn ? c : { ...c, filterFn: isDateCol(c) ? dateRangeFilter : multiFilter })), [columns]);

  // COLUMNAS QUE NO SE PUEDEN ESCONDER. Las que su definición marca con
  // `enableHiding: false` son columnas de ACCIÓN (p.ej. "Al proveedor" en Proveeduría:
  // bajar el PDF y marcar que ya salió). Ni "Columnas", ni el estado guardado del
  // navegador, ni una Vista vieja pueden dejarlas apagadas: se perdía la única forma de
  // hacer el trabajo y no era obvio cómo recuperarla. `podarFijas` les saca su marca del
  // mapa de visibilidad —ausente = visible—, así que cualquier `{envio:false}` heredado
  // se ignora. Se aplica en TODO punto donde se escribe la visibilidad (arranque,
  // toggle, aplicar/restablecer Vista), de modo que el estado nunca llega a guardar una
  // fija en false.
  const fijasVisibles = useMemo(
    () => new Set(columns.filter((c) => c.enableHiding === false).map((c) => c.id).filter(Boolean) as string[]),
    [columns],
  );
  const podarFijas = (v: VisibilityState): VisibilityState => {
    if (!fijasVisibles.size) return v;
    const out: VisibilityState = {};
    for (const k in v) if (!fijasVisibles.has(k)) out[k] = v[k];
    return out;
  };
  // Estado de la tabla RECORDADO por pantalla, en sessionStorage: si filtro, entro a
  // un detalle y vuelvo, la tabla tiene que estar como la dejé. Es por pestaña y por
  // sesión a propósito: no se arrastra a mañana ni a otra pestaña. Es distinto de las
  // "Vistas" (esas se guardan a mano y viven en la base).
  const claveEstado = `adelante_oc_tabla_${claveMemoria ?? tablaKey}`;
  // En qué visita a la pantalla estamos. Se pregunta por ruta y no con `visitaActual()`
  // porque el AppShell anota el cambio de pantalla en un efecto, o sea DESPUÉS de que
  // esta tabla se pintó: el contador todavía trae la pantalla anterior.
  const ruta = usePathname();
  const visita = useMemo(() => visitaDe(ruta), [ruta]);
  // La marca de la fila que se abrió DESDE esta tabla (ver "VOLVER A LA FILA" abajo).
  // Acá arriba se lee sin consumirla: su presencia dice que venimos de vuelta y su hora,
  // si esa vuelta fue hace un rato o quedó de otro día.
  const claveFila = `${claveEstado}_fila`;
  const guardado = useMemo<Partial<VistaCfg & { sorting: SortingState; pageIndex: number; pageSizeElegido: boolean; visita: number; t: number; vistaAplicada: number }>>(() => {
    if (typeof window === "undefined") return {};
    try { return JSON.parse(sessionStorage.getItem(claveEstado) ?? "{}") ?? {}; } catch { return {}; }
  }, [claveEstado]);
  const marca = useMemo<MarcaFila | null>(() => {
    if (typeof window === "undefined") return null;
    try { return leerMarcaFila(sessionStorage.getItem(claveFila)); } catch { return null; }
  }, [claveFila]);

  // QUÉ SE RECUERDA Y QUÉ NO. Cómo está ARMADA la tabla —columnas visibles y su orden,
  // Tabla/Grid, orden de las filas, cuántas por página— se recuerda toda la sesión: es
  // la forma de trabajar de cada quien. Lo que se está BUSCANDO en este momento —la
  // barra de búsqueda, los filtros de columna y en qué página voy— NO: una búsqueda de
  // hace horas esconde la lista entera sin que se note (Angie abría Órdenes y veía 5 de
  // 450: eran las del proveedor que había buscado en la mañana).
  //
  // Se conserva solo cuando uno está VOLVIENDO a la pantalla —y hace un rato, no el
  // viernes pasado (ver `lib/memoria-tabla.ts`)—, que es el caso para el que se hizo:
  //   · volver de un detalle abierto desde esta misma tabla (la marca de fila la dejó
  //     `abrirFila` justo antes de navegar), o
  //   · seguir en la misma visita, cuando la tabla se desmonta y se vuelve a montar sin
  //     salir de la pantalla (alternar Lista / Por proveedor, tocar un panel de arriba,
  //     recargar con F5).
  // Entrar desde el menú es entrar de nuevo: la lista se abre completa. Para guardar
  // una búsqueda a propósito están las Vistas, que viven en la base.
  const conservarBusqueda = useMemo(() => {
    if (typeof window === "undefined") return false;
    return conservaBusqueda({ guardado, marca, visita, ahora: Date.now() });
  }, [guardado, marca, visita]);
  const siVolvemos = <V,>(v: V | undefined): V | undefined => (conservarBusqueda ? v : undefined);

  const [sorting, setSorting] = useState<SortingState>(guardado.sorting ?? []);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggleExpanded = (id: string) => setExpanded((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const [filterCol, setFilterCol] = useState<string | null>(null);
  const [filterAnchor, setFilterAnchor] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const filterBtnRef = useRef<HTMLElement | null>(null);   // disparador del popover, para devolverle el foco al cerrar
  const cerrarFiltro = () => { setFilterCol(null); filterBtnRef.current?.focus(); };
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>(siVolvemos(guardado.columnFilters) ?? []);
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>(podarFijas({ ...(columnVisibilityInicial ?? {}), ...(guardado.columnVisibility ?? {}) }));
  // El orden de las columnas se recuerda como el resto de la armazón. Antes no se
  // guardaba y lo único que lo reponía era la vista predeterminada, que se aplicaba en
  // cada montaje; con el candado por visita eso ya no pasa y el orden se habría ido al
  // de fábrica con solo tocar un panel. Se reconcilia contra las columnas de HOY: una
  // columna nueva de un despliegue no puede quedar fuera por un orden viejo.
  const [columnOrder, setColumnOrder] = useState<ColumnOrderState>(() => {
    const ids = columns.map((c) => c.id!).filter(Boolean);
    const guardadas = (guardado.columnOrder ?? []).filter((id) => ids.includes(id));
    return [...guardadas, ...ids.filter((id) => !guardadas.includes(id))];
  });
  const [globalFilter, setGlobalFilter] = useState(siVolvemos(guardado.globalFilter) ?? "");
  // El tamaño de página que ELIGIÓ la persona manda sobre el de la pantalla. Sin
  // esta distinción, subirle el default a una lista no se notaba: el 50 que había
  // quedado guardado de antes (aunque nadie lo hubiera pedido) le seguía ganando.
  const [pageSizeElegido, setPageSizeElegido] = useState(!!guardado.pageSizeElegido);
  const [pagination, setPagination] = useState<PaginationState>(
    paginacion
      ? {
          pageIndex: siVolvemos(guardado.pageIndex) ?? 0,
          pageSize: (guardado.pageSizeElegido ? guardado.pageSize : undefined) ?? pageSizeInicial ?? guardado.pageSize ?? 50,
        }
      : { pageIndex: 0, pageSize: TODAS_LAS_FILAS },
  );
  const sinPaginar = pagination.pageSize >= TODAS_LAS_FILAS;
  const [panel, setPanel] = useState<null | "cols" | "vistas" | "export" | "filtros">(null);
  // Cerrar el panel (Columnas/Vistas/Exportar) con Escape, como el resto de popovers.
  useEffect(() => {
    if (!panel) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setPanel(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panel]);
  const [modo, setModo] = useState<"tabla" | "grid">(guardado.modo ?? modoInicial);

  // ANCHO VISIBLE del scroll de la tabla, en un custom property.
  //
  // El panel de la fila expandida se pega a la izquierda (`position: sticky` en
  // `.dt-exp-card`) y vive dentro de una celda tan ancha como TODA la tabla. En
  // una tabla más ancha que la pantalla —la de órdenes lo es— eso dejaba el panel
  // más ancho que lo que se alcanza a ver, y su lado derecho (el Importe) no había
  // forma de llegar a verlo: al scrollear, el sticky lo vuelve a traer.
  //
  // No se puede resolver en CSS: `100%` mide la CELDA, y `container-type` haría de
  // la tabla bloque contenedor y rompería los popovers `position: fixed` de los
  // filtros (es el mismo pozo del comentario de `ds-reveal-in` en globals.css).
  const wrapRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const medir = () => el.style.setProperty("--dt-vis-w", `${el.clientWidth}px`);
    medir();
    const ro = new ResizeObserver(medir);
    ro.observe(el);
    return () => ro.disconnect();
  }, [modo]);

  const [vistaABorrar, setVistaABorrar] = useState<Vista | null>(null);
  // Alta de vista con diálogo del DS (reemplaza window.prompt/confirm).
  const [guardarVistaOpen, setGuardarVistaOpen] = useState(false);
  const [nombreVista, setNombreVista] = useState("");
  const [predVista, setPredVista] = useState(false);
  // En qué visita a la pantalla ya se aplicó la vista predeterminada. Va al lado del
  // resto del estado (sessionStorage) porque la lista REMONTA sin que uno salga de la
  // pantalla: al tocar un panel de arriba, por ejemplo. Sin esto, uno borraba la
  // búsqueda, tocaba un panel y la vista se la volvía a poner encima — "cada
  // movimiento que hago me devuelve al filtro".
  const [vistaAplicada, setVistaAplicada] = useState<number | undefined>(guardado.vistaAplicada);
  // Qué vista está puesta, para decirlo en la barra: una vista con búsqueda adentro
  // esconde filas, y sin nombre a la vista uno no sabe ni qué quitar.
  const [vistaEnUso, setVistaEnUso] = useState<string | null>(null);
  const toast = useToast();

  // Guardar el estado en cada cambio (barato: es un JSON chico por tabla).
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      sessionStorage.setItem(claveEstado, JSON.stringify({
        sorting, columnFilters, columnVisibility, columnOrder, globalFilter, modo,
        pageSize: pagination.pageSize, pageIndex: pagination.pageIndex, pageSizeElegido,
        // En qué visita a la pantalla se escribió esto y a qué hora: es lo que después
        // distingue "sigo acá" de "volví a entrar", y "hace un rato" de "el viernes"
        // (ver `conservarBusqueda`).
        visita, t: Date.now(), vistaAplicada,
      }));
    } catch { /* sessionStorage lleno o bloqueado: no es crítico */ }
  }, [claveEstado, visita, sorting, columnFilters, columnVisibility, columnOrder, globalFilter, modo, pagination, pageSizeElegido, vistaAplicada]);

  // Filtrar o buscar SÍ devuelve a la página 1 (cambia cuántas filas hay, y quedarse
  // en la 3 de una lista que ahora tiene 2 es caer en el vacío). Lo hace la app, no
  // la tabla: `autoResetPageIndex` de TanStack se dispara cada vez que cambia el
  // ARREGLO de datos, y este se renueva en cada refresco del bootstrap (45 s) y en
  // cada vuelta de un detalle. Por eso Angie descargaba un PDF, daba atrás y
  // aparecía en la página 1: no se perdía la página, se la reseteaban los datos.
  const aLaPrimera = () => setPagination((p) => (p.pageIndex === 0 ? p : { ...p, pageIndex: 0 }));
  // Quitar de un solo clic todo lo que esconde filas: la barra de búsqueda, los filtros
  // de columna y la vista que los haya puesto.
  const quitarFiltros = () => { setVistaEnUso(null); setGlobalFilter(""); setColumnFilters([]); aLaPrimera(); };
  const cambiarFiltros: OnChangeFn<ColumnFiltersState> = (u) => { setColumnFilters(u); aLaPrimera(); };
  const cambiarBusqueda: OnChangeFn<any> = (u) => { setGlobalFilter(u); aLaPrimera(); };
  // Toda escritura de visibilidad pasa por acá: una fija nunca queda en false (por si
  // el toggle llegara igual, aunque `enableHiding:false` ya lo vuelve no-op).
  const cambiarVisibilidad: OnChangeFn<VisibilityState> = (u) =>
    setColumnVisibility((prev) => podarFijas(typeof u === "function" ? u(prev) : u));

  const table = useReactTable({
    data, columns: cols,
    state: { sorting, columnFilters, columnVisibility, columnOrder, globalFilter, pagination },
    autoResetPageIndex: false,
    onSortingChange: setSorting, onColumnFiltersChange: cambiarFiltros, onColumnVisibilityChange: cambiarVisibilidad,
    onColumnOrderChange: setColumnOrder, onGlobalFilterChange: cambiarBusqueda, onPaginationChange: setPagination,
    globalFilterFn: "includesString",
    getRowId: getRowId ? (row) => getRowId(row) : undefined,
    getCoreRowModel: getCoreRowModel(), getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(), getPaginationRowModel: getPaginationRowModel(),
    getFacetedRowModel: getFacetedRowModel(), getFacetedUniqueValues: getFacetedUniqueValues(),
  });

  // Abre el popover de filtro anclado bajo el botón de la columna.
  function abrirFiltro(colId: string, btn: HTMLElement) {
    if (filterCol === colId) { setFilterCol(null); return; }
    const r = btn.getBoundingClientRect();
    const W = 300;   // debe coincidir con `.dt-filter-pop { width }` en globals.css
    const M = 12;    // margen mínimo contra el borde del viewport
    // Por defecto alinea el borde izquierdo del popover con el del botón. Si se
    // saldría por la derecha (columnas del extremo derecho, p.ej. Estado), lo
    // alinea por el borde derecho del botón → abre hacia la izquierda y queda
    // pegado a su columna en vez de "flotar" desalineado tras el clamp.
    let left = r.left;
    if (left + W > window.innerWidth - M) left = r.right - W;
    left = Math.max(M, Math.min(left, window.innerWidth - W - M));
    setFilterAnchor({ left, top: r.bottom + 6 });
    filterBtnRef.current = btn;
    setFilterCol(colId);
  }

  // ---- Vistas guardadas (SQL) ----
  const [vistas, setVistas] = useState<Vista[]>([]);
  const aplicadaDefault = useRef(false);
  async function cargarVistas() {
    // Las vistas viven en SQL: en modo mock no hay nada que traer. Sin este freno
    // /api/vistas contestaba 500 en cada carga (no hay base) y la consola quedaba
    // llena de errores falsos que tapan los de verdad.
    if (!usuario || !modoApi) return;
    try {
      const r = await fetch(`/api/vistas?usuario=${encodeURIComponent(usuario)}&tabla=${encodeURIComponent(tablaKey)}`);
      const d = await r.json(); if (r.ok) setVistas(d.vistas ?? []);
    } catch { /* sin BD */ }
  }
  useEffect(() => { cargarVistas(); }, [usuario, tablaKey, modoApi]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (aplicadaDefault.current || vistas.length === 0) return;
    aplicadaDefault.current = true;
    const def = vistas.find((v) => v.esPredeterminada);
    if (!def || vistaAplicada === visita) return;
    aplicarVista(def);
    setVistaAplicada(visita);
  }, [vistas]); // eslint-disable-line react-hooks/exhaustive-deps

  function aplicarVista(v: Vista) {
    setVistaEnUso(v.nombre);
    const c = v.config ?? {};
    if (c.columnOrder) setColumnOrder(c.columnOrder);
    // Una Vista guardada antes del candado puede traer una fija en false: se poda al
    // aplicarla, así la columna de acción no se pierde aunque la vista siga vieja en SQL.
    setColumnVisibility(podarFijas(c.columnVisibility ?? {})); setSorting(c.sorting ?? []); setColumnFilters(c.columnFilters ?? []);
    setGlobalFilter(c.globalFilter ?? ""); setModo(c.modo ?? "tabla");
    if (c.pageSize) setPageSizeElegido(true);   // la vista guardada TAMBIÉN es una elección
    setPagination((p) => ({ ...p, pageSize: paginacion ? (c.pageSize ?? p.pageSize) : TODAS_LAS_FILAS, pageIndex: 0 })); setPanel(null);
  }
  function guardarVista() {
    setNombreVista(""); setPredVista(false); setGuardarVistaOpen(true);
  }
  async function confirmarGuardarVista() {
    const nombre = nombreVista.trim(); if (!nombre) return;
    const config: VistaCfg = { columnOrder, columnVisibility, sorting, columnFilters, globalFilter, pageSize: pagination.pageSize, modo };
    try {
      const r = await fetch("/api/vistas", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ usuario, tabla: tablaKey, nombre, config, esPredeterminada: predVista }) });
      // El servidor SÍ dice qué pasó ("Faltan usuario, tabla o nombre", o que la base
      // no contestó) y acá se tiraba a la basura con un throw pelado: quedaba un
      // "No se pudo guardar la vista." sin nada que hacer con él. El mensaje viene
      // armado de allá —con el "No se pudo guardar la vista" adelante— así que se
      // muestra tal cual en vez de volver a ponerle el prefijo.
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `No se pudo guardar la vista (HTTP ${r.status})`);
      setGuardarVistaOpen(false);
      await cargarVistas();
      toast("Vista guardada.", "success");
    } catch (e: any) { toast(String(e?.message ?? e) || "No se pudo guardar la vista.", "error"); }
  }
  async function borrarVista(v: Vista) {
    // Antes fallaba en silencio: la vista seguía ahí y parecía que el botón no hizo
    // nada (guardar sí avisaba, borrar no).
    try {
      const r = await fetch(`/api/vistas/${v.id}?usuario=${encodeURIComponent(usuario ?? "")}`, { method: "DELETE" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await cargarVistas();
      toast("Vista borrada.", "success");
    } catch (e: any) {
      toast(`No se pudo borrar la vista: ${String(e?.message ?? e)}`, "error");
    } finally { setVistaABorrar(null); }
  }
  function resetVista() {
    setVistaEnUso(null);
    // Vuelve a lo de FÁBRICA de esta pantalla, no a "todo visible": con `{}` aparecía
    // la columna que la pantalla esconde a propósito (el N.º interno de la app, que
    // solo sirve para soporte) y parecía que Restablecer había roto algo.
    setColumnOrder(columns.map((c) => c.id!).filter(Boolean)); setColumnVisibility(podarFijas({ ...(columnVisibilityInicial ?? {}) })); setSorting([]);
    setColumnFilters([]); setGlobalFilter(""); setPageSizeElegido(false);
    setPagination((p) => ({ ...p, pageSize: paginacion ? (pageSizeInicial ?? 50) : TODAS_LAS_FILAS, pageIndex: 0 })); setPanel(null);
  }

  const leaf = table.getAllLeafColumns();
  const moveCol = (id: string, dir: -1 | 1) => setColumnOrder((prev) => {
    const order = prev.length ? [...prev] : leaf.map((c) => c.id);
    const i = order.indexOf(id), j = i + dir;
    if (i < 0 || j < 0 || j >= order.length) return order;
    [order[i], order[j]] = [order[j], order[i]]; return order;
  });
  // Reordenar arrastrando el encabezado: mueve `from` a la posición de `to`.
  const [dragCol, setDragCol] = useState<string | null>(null);
  const reorderCol = (from: string, to: string) => setColumnOrder((prev) => {
    const order = prev.length ? [...prev] : leaf.map((c) => c.id);
    const fi = order.indexOf(from), ti = order.indexOf(to);
    if (fi < 0 || ti < 0 || fi === ti) return order;
    order.splice(fi, 1); order.splice(ti, 0, from); return order;
  });
  const labelDe = (colId: string) => (leaf.find((x) => x.id === colId)?.columnDef.meta as ColMeta | undefined)?.label ?? colId;
  const rows = table.getRowModel().rows;
  const filasFiltradas = table.getFilteredRowModel().rows;
  const escondidas = data.length - filasFiltradas.length;
  const pageCount = table.getPageCount();
  // Con el reseteo automático apagado, la página guardada puede quedar fuera de
  // rango (se recibieron órdenes, alguien borró un borrador, la lista encogió).
  // En vez de una página en blanco, se baja a la última que sí existe.
  useEffect(() => {
    if (sinPaginar || pagination.pageIndex === 0 || pageCount === 0) return;
    if (pagination.pageIndex >= pageCount) setPagination((p) => ({ ...p, pageIndex: pageCount - 1 }));
  }, [pageCount, pagination.pageIndex, sinPaginar]);

  // VOLVER A LA FILA. Con la página ya respetada faltaba lo otro que se pierde al
  // volver de un detalle: dónde estaba uno en la lista. Se recuerda la última fila
  // abierta y, cuando la tabla vuelve a tener datos, se trae a la vista y se
  // resalta un segundo. Es de UN SOLO uso —se consume al volver— para que entrar a
  // la pantalla desde el menú no salte al medio de la lista sin razón.
  const [filaVuelta, setFilaVuelta] = useState<string | null>(null);
  const yaVolvio = useRef(false);
  useEffect(() => {
    if (yaVolvio.current || rows.length === 0) return;
    yaVolvio.current = true;
    let id: string | null = null;
    try { id = leerMarcaFila(sessionStorage.getItem(claveFila))?.id ?? null; sessionStorage.removeItem(claveFila); } catch { /* sin sessionStorage */ }
    if (!id || !rows.some((r) => r.id === id)) return;
    setFilaVuelta(id);
    // Al final del pintado, si no el elemento todavía no tiene posición. El selector
    // lleva la tabla además de la fila: puede haber dos tablas en la misma pantalla.
    requestAnimationFrame(() => {
      document.querySelector(`[data-tabla="${CSS.escape(tablaKey)}"][data-fila="${CSS.escape(id!)}"]`)
        ?.scrollIntoView({ block: "center", behavior: "auto" });
    });
  }, [rows, claveFila, tablaKey]);
  // El resaltado se apaga solo. Va en su propio efecto: si el timer viviera en el de
  // arriba, el primer refresco de datos lo cancelaría (React corre el cleanup) y la
  // fila se quedaba pintada para siempre.
  useEffect(() => {
    if (!filaVuelta) return;
    const t = setTimeout(() => setFilaVuelta(null), 2200);
    return () => clearTimeout(t);
  }, [filaVuelta]);
  const abrirFila = (row: { id: string; original: T }) => {
    // Con la hora: es la que después dice si la vuelta fue de hace un rato —y entonces
    // se conserva lo que se estaba buscando— o si esta marca quedó de otro día.
    try { sessionStorage.setItem(claveFila, escribirMarcaFila(row.id, Date.now())); } catch { /* sin sessionStorage */ }
    onRowClick?.(row.original);
  };
  // Mostrar skeletons mientras carga y todavía no hay datos (evita "salto" de vacío→datos).
  // Toma el `loading` explícito o el `cargando` global del store (carga inicial SQL/BC).
  const showSkeleton = (loading || cargando) && rows.length === 0;
  const skeletonRows = Array.from({ length: 6 });
  // ¿La tabla está vacía por un filtro/búsqueda activos? Cambia el mensaje del vacío.
  const filtrando = globalFilter.trim() !== "" || columnFilters.length > 0;
  // ¿O está vacía porque los datos NUNCA llegaron? Entonces no se puede decir
  // "todavía no hay órdenes": eso afirma algo sobre la base que no sabemos. Es el
  // mismo criterio del aviso de arriba, aplicado a todas las tablas de la app.
  const vacioPorFalla = modoApi && !!errorCarga && !ultimaSync;
  const emptyTitle = filtrando ? "Sin resultados" : vacioPorFalla ? "No se pudieron cargar los datos" : vacio;
  const emptyHint = filtrando
    ? "Probá ajustar la búsqueda o quitar los filtros."
    : vacioPorFalla ? "La tabla está vacía porque no se pudo consultar el servidor, no porque no haya registros." : undefined;

  // --- Exportar (CSV / PDF) — usa las filas FILTRADAS y las columnas visibles ---
  const valCelda = (row: any, colId: string): string => {
    try { const v = row.getValue(colId); if (v == null) return ""; return typeof v === "number" ? String(v) : String(v); }
    catch { return ""; }
  };
  const colsExport = () => table.getVisibleLeafColumns().map((c) => c.id).filter(Boolean) as string[];
  const filasExport = () => table.getFilteredRowModel().rows;

  const exportCSV = () => {
    const cols = colsExport();
    const esc = (s: string) => (/[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
    const lineas = [cols.map((c) => esc(labelDe(c))).join(",")];
    for (const r of filasExport()) lineas.push(cols.map((c) => esc(valCelda(r, c))).join(","));
    const csv = "﻿" + lineas.join("\r\n"); // BOM: Excel respeta acentos
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `${tablaKey || "reporte"}.csv`;
    // El link va al DOM y el URL se libera DESPUÉS del clic: revocarlo en la misma
    // vuelta cancelaba la descarga en algunos navegadores (Safari/Firefox).
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 0);
  };

  const exportPDF = () => {
    const cols = colsExport();
    const escH = (s: string) => s.replace(/[&<>]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[m] as string));
    const filas = filasExport();
    const ths = cols.map((c) => `<th>${escH(labelDe(c))}</th>`).join("");
    const trs = filas.map((r) => `<tr>${cols.map((c) => `<td>${escH(valCelda(r, c))}</td>`).join("")}</tr>`).join("");
    const w = window.open("", "_blank");
    if (!w) return;
    const fecha = new Intl.DateTimeFormat("es-CR", { dateStyle: "long", timeStyle: "short" }).format(new Date());
    // LOS COLORES DE MARCA SALEN DEL DS, NO DE UNA COPIA.
    // Esto se escribe en una ventana APARTE, donde las variables --ds-* no existen, así
    // que el verde de Adelante estaba clavado como #add010 en dos lugares: el día que el
    // DS cambie el verde, la pantalla cambia y el reporte impreso se queda con el viejo
    // sin que nadie se entere. Se leen de la hoja viva y se escriben en el documento nuevo.
    // Son los tres tokens que NO se remapean en oscuro (el DS los deja fijos por ser
    // marca), así que da igual con qué tema esté abierta la app: el reporte sale igual.
    const dsTok = (n: string) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
    const verde = dsTok("--ds-color-green-100") || "#add010";
    const negro = dsTok("--ds-color-black") || "#000";
    const blanco = dsTok("--ds-color-white") || "#fff";
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${escH(titulo)}</title>
      <style>
        /* Los grises de acá abajo son TINTA SOBRE PAPEL, no color de interfaz: por eso
           no salen de los tokens semánticos del DS, que se remapean en oscuro —con el
           tema oscuro puesto, un informe impreso saldría con el fondo negro—. */
        *{font-family:-apple-system,Segoe UI,Roboto,Helvetica,sans-serif;box-sizing:border-box}
        body{margin:34px;color:#1a1a1a}
        .brand{display:flex;align-items:center;gap:10px;margin-bottom:18px}
        .brand .mark{display:grid;place-items:center;width:38px;height:38px;border-radius:10px;background:${verde};color:${negro};font-weight:800;font-size:22px;line-height:1}
        .brand .name{font-weight:700;font-size:16px}
        .head{display:flex;align-items:flex-end;justify-content:space-between;border-bottom:3px solid ${verde};padding-bottom:12px;margin-bottom:16px}
        h1{font-size:22px;margin:0}
        .meta{color:#888;font-size:12px;text-align:right;line-height:1.5}
        table{border-collapse:collapse;width:100%;font-size:12px}
        thead th{background:${negro};color:${blanco};text-align:left;padding:9px 10px;font-weight:600}
        thead th:first-child{border-top-left-radius:8px}
        thead th:last-child{border-top-right-radius:8px}
        tbody td{padding:7px 10px;border-bottom:1px solid #eee}
        tbody tr:nth-child(even){background:#fafafa}
        .foot{margin-top:16px;color:#aaa;font-size:10px;text-align:center}
        @media print{@page{margin:14mm}}
      </style></head><body>
      <div class="brand"><span class="mark">A</span><span class="name">Compras Adelante</span></div>
      <div class="head">
        <h1>${escH(titulo)}</h1>
        <div class="meta">${escH(fecha)}<br>${cuenta(filas.length, "registro", "registros")}</div>
      </div>
      <table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>
      <div class="foot">Generado desde Compras Adelante</div>
      <script>window.onload=function(){window.print();}</script>
      </body></html>`);
    w.document.close();
  };

  // ---- Modo denso: barra, menú de filtros y pie (ver la prop `densa`) ----
  const filtrosBtnRef = useRef<HTMLButtonElement>(null);
  const cuantosFiltros = (colId: string) => {
    const col = table.getColumn(colId);
    if (!col) return 0;
    const fv = col.getFilterValue();
    return isDateCol(col.columnDef)
      ? ((fv as DateRange | undefined)?.from || (fv as DateRange | undefined)?.to ? 1 : 0)
      : ((fv as string[] | undefined) ?? []).length;
  };
  const filtrables = table.getVisibleLeafColumns().filter((c) => c.getCanFilter());
  const rapidos = filtrosRapidos.filter((id) => !!table.getColumn(id));
  const otrosActivos = filtrables.filter((c) => !rapidos.includes(c.id)).reduce((n, c) => n + cuantosFiltros(c.id), 0);
  const barraDensa = (
    <>
      <div className="dt-barra__izq">
        {/* `cambiarBusqueda`: buscar también vuelve a la página 1. */}
        <label className="dt-buscar-chico">
          <Icon name="search" size="sm" />
          <input value={globalFilter} onChange={(e) => cambiarBusqueda(e.target.value)} aria-label={buscarPlaceholder} placeholder={buscarPlaceholder} />
        </label>
        {rapidos.map((id) => {
          const n = cuantosFiltros(id);
          return (
            <button key={id} type="button" className={`dt-desplegable${n ? " is-active" : ""}`}
              aria-haspopup="dialog" aria-expanded={filterCol === id}
              onClick={(e) => abrirFiltro(id, e.currentTarget)}>
              {labelDe(id)}{n > 0 && <span className="dt-desplegable__n">{n}</span>}
              <IconChevronDown size={16} />
            </button>
          );
        })}
        <button ref={filtrosBtnRef} type="button" className={`dt-desplegable dt-desplegable--icono${otrosActivos ? " is-active" : ""}`}
          title="Filtrar por otra columna" aria-label="Filtrar por otra columna" aria-haspopup="menu" aria-expanded={panel === "filtros"}
          onClick={() => setPanel(panel === "filtros" ? null : "filtros")}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M3 5h18l-7 8v6l-4 2v-8z" /></svg>
          {otrosActivos > 0 && <span className="dt-desplegable__n">{otrosActivos}</span>}
        </button>
        {/* Lo que esconde filas se dice y se quita de un clic (ver la barra normal). */}
        {escondidas > 0 && (
          <span className="dt-resumen">
            <span>{vistaEnUso ? `Vista «${vistaEnUso}»: ` : ""}viendo <span className="ds-strong">{num.format(filasFiltradas.length)}</span> de {num.format(data.length)}</span>
            <button type="button" className="link-btn" onClick={quitarFiltros} title="Quitar la búsqueda y los filtros de columna">Quitar</button>
          </span>
        )}
      </div>
      <div className="dt-barra__der">
        {/* Vistas solo si hay guardadas: se guardan desde "Columnas". */}
        {vistas.length > 0 && (
          <Button variant="white" size="xs" aria-haspopup="menu" aria-expanded={panel === "vistas"} onClick={() => setPanel(panel === "vistas" ? null : "vistas")}>Vistas</Button>
        )}
        <Button variant="white" size="xs" aria-haspopup="menu" aria-expanded={panel === "cols"} onClick={() => setPanel(panel === "cols" ? null : "cols")}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16M15 4v16" /></svg>
          Columnas
        </Button>
        <Button variant="white" size="xs" aria-haspopup="menu" aria-expanded={panel === "export"} onClick={() => setPanel(panel === "export" ? null : "export")} title="Exportar (CSV / PDF)">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 3v12" /><path d="M7 10l5 5 5-5" /><path d="M5 21h14" /></svg>
          Exportar
        </Button>
      </div>
    </>
  );
  const totalFilas = filasFiltradas.length;
  const [filaSing, filaPlur] = nombreFilas ?? ["fila", "filas"];
  const pIdx = table.getState().pagination.pageIndex;
  const desde = totalFilas === 0 ? 0 : pIdx * pagination.pageSize + 1;
  const hasta = Math.min(totalFilas, (pIdx + 1) * pagination.pageSize);
  const pieDenso = (
    <div className="dt-pie">
      <span className="dt-pie__cuenta">
        <span>{sinPaginar || pageCount <= 1
          ? `${num.format(totalFilas)} ${totalFilas === 1 ? filaSing : filaPlur}`
          : `${num.format(desde)}–${num.format(hasta)} de ${num.format(totalFilas)} ${filaPlur}`}</span>
        {resumen ? resumen(filasFiltradas.map((r) => r.original)) : null}
      </span>
      {!sinPaginar && pageCount > 1 && (
        <nav className="dt-paginas" aria-label="Páginas">
          <button type="button" className="dt-pagina dt-pagina--flecha" aria-label="Página anterior" onClick={() => table.previousPage()} disabled={!table.getCanPreviousPage()}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M15 6l-6 6 6 6" /></svg>
          </button>
          {paginasVisibles(pIdx, pageCount).map((p, i) => p === null
            ? <span key={`gap${i}`} className="dt-paginas__gap" aria-hidden>…</span>
            : <button key={p} type="button" className={`dt-pagina${p === pIdx ? " is-active" : ""}`} aria-current={p === pIdx ? "page" : undefined}
                aria-label={`Página ${p + 1}`} onClick={() => table.setPageIndex(p)}>{p + 1}</button>)}
          <button type="button" className="dt-pagina dt-pagina--flecha" aria-label="Página siguiente" onClick={() => table.nextPage()} disabled={!table.getCanNextPage()}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M9 6l6 6-6 6" /></svg>
          </button>
        </nav>
      )}
    </div>
  );

  const tabla = (
    <>
      {/* Toolbar */}
      <div className={densa ? "dt-barra" : "row row--between wrap gap-3 dt-toolbar"} style={densa ? undefined : { marginBottom: 14, alignItems: "center", position: "relative" }}>
        {densa ? barraDensa : (<>
        <div className="row gap-3 wrap dt-buscar" style={{ flex: "1 1 340px", alignItems: "center" }}>
          {/* `cambiarBusqueda` y no `setGlobalFilter`: buscar también vuelve a la
              página 1 (el buscador es un filtro más). */}
          <Input value={globalFilter} onChange={(e) => cambiarBusqueda(e.target.value)} aria-label={buscarPlaceholder} placeholder={buscarPlaceholder} style={{ flex: "1 1 260px", minWidth: 200, maxWidth: 560 }} />
          {/* LO QUE ESCONDE FILAS SE DICE Y SE QUITA DE UN CLIC. La barra con texto ya
              se veía, pero "465 órdenes" en los paneles de arriba y 5 filas abajo no se
              leen juntas: faltaba decir la resta y poner la salida en el mismo lugar.
              Vale para la búsqueda, para los filtros de columna y para la vista
              predeterminada, que trae lo suyo puesto sin que uno lo haya escrito. */}
          {escondidas > 0 && (
            <div className="dt-resumen">
              <span>{vistaEnUso ? `Vista «${vistaEnUso}»: ` : ""}viendo <span className="ds-strong">{num.format(filasFiltradas.length)}</span> de {num.format(data.length)}</span>
              <button type="button" className="link-btn" onClick={quitarFiltros}
                title="Quitar la búsqueda y los filtros de columna">Quitar</button>
            </div>
          )}
          {resumen ? resumen(filasFiltradas.map((r) => r.original)) : null}
        </div>
        <div className="row gap-2" style={{ alignItems: "center" }}>
          <div className="segmented" role="group" aria-label="Vista de la tabla">
            <button type="button" aria-pressed={modo === "tabla"} className={`segmented__btn ${modo === "tabla" ? "is-active" : ""}`} onClick={() => setModo("tabla")}><IconTable size={15} />Tabla</button>
            <button type="button" aria-pressed={modo === "grid"} className={`segmented__btn ${modo === "grid" ? "is-active" : ""}`} onClick={() => setModo("grid")}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden><rect x="3" y="3" width="8" height="8" rx="1.5" /><rect x="13" y="3" width="8" height="8" rx="1.5" /><rect x="3" y="13" width="8" height="8" rx="1.5" /><rect x="13" y="13" width="8" height="8" rx="1.5" /></svg>
              Grid
            </button>
          </div>
          <Button variant="ghost" size="sm" aria-haspopup="menu" aria-expanded={panel === "cols"} onClick={() => setPanel(panel === "cols" ? null : "cols")}>Columnas</Button>
          <Button variant="ghost" size="sm" aria-haspopup="menu" aria-expanded={panel === "vistas"} onClick={() => setPanel(panel === "vistas" ? null : "vistas")}>Vistas</Button>
          <Button variant="ghost" size="sm" className={panel === "export" ? "is-active" : ""} aria-haspopup="menu" aria-expanded={panel === "export"} onClick={() => setPanel(panel === "export" ? null : "export")} title="Exportar (CSV / PDF)">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ marginRight: 6 }}><path d="M12 3v12" /><path d="M7 10l5 5 5-5" /><path d="M5 21h14" /></svg>
            Exportar
          </Button>
        </div>

        </>)}

        {panel && <div onClick={() => setPanel(null)} style={{ position: "fixed", inset: 0, zIndex: 30 }} />}
        {panel === "filtros" && (
          <Card flat style={{ position: "absolute", left: filtrosBtnRef.current?.offsetLeft ?? 0, top: "calc(100% + 8px)", zIndex: 31, width: 240, maxHeight: 380, overflowY: "auto", padding: 8 }}>
            <div className="ds-label ds-muted" style={{ padding: "4px 8px 8px" }}>Filtrar por</div>
            {filtrables.map((c) => {
              const n = cuantosFiltros(c.id);
              return (
                <button key={c.id} type="button" className="dt-filter-row"
                  onClick={() => { setPanel(null); if (filtrosBtnRef.current) abrirFiltro(c.id, filtrosBtnRef.current); }}>
                  <span>{labelDe(c.id)}</span>
                  {n > 0 && <span className="dt-desplegable__n">{n}</span>}
                </button>
              );
            })}
          </Card>
        )}
        {panel === "cols" && (
          <Card flat style={{ position: "absolute", right: 0, top: "calc(100% + 8px)", zIndex: 31, width: 280, maxHeight: 380, overflowY: "auto", padding: 8 }}>
            <div className="ds-label ds-muted" style={{ padding: "4px 8px 8px" }}>Columnas — mostrar y ordenar</div>
            {(columnOrder.length ? columnOrder : leaf.map((c) => c.id)).map((cid) => {
              const col = leaf.find((c) => c.id === cid); if (!col) return null;
              const fija = fijasVisibles.has(cid);
              return (
                <div key={cid} className="row row--between gap-2" style={{ alignItems: "center", padding: "5px 8px", borderRadius: 8 }}>
                  <Checkbox className="ds-body-sm" checked={col.getIsVisible()} disabled={fija}
                    onChange={col.getToggleVisibilityHandler()} label={labelDe(cid)}
                    title={fija ? "Esta columna no se puede esconder." : undefined} />
                  <span className="row gap-1">
                    <button type="button" className="icon-btn" title="Subir" aria-label="Subir columna" onClick={() => moveCol(cid, -1)}>↑</button>
                    <button type="button" className="icon-btn" title="Bajar" aria-label="Bajar columna" onClick={() => moveCol(cid, 1)}>↓</button>
                  </span>
                </div>
              );
            })}
            {densa && (
              <div className="dt-panel-pie">
                <button type="button" className="link-btn" onClick={guardarVista}>Guardar como vista</button>
                <button type="button" className="link-btn" onClick={resetVista}>Restablecer</button>
              </div>
            )}
          </Card>
        )}
        {panel === "vistas" && (
          <Card flat style={{ position: "absolute", right: 0, top: "calc(100% + 8px)", zIndex: 31, width: 300, maxHeight: 380, overflowY: "auto", padding: 8 }}>
            <div className="row row--between" style={{ alignItems: "center", padding: "4px 8px 8px" }}>
              <span className="ds-label ds-muted">Mis vistas</span>
              <button type="button" className="link-btn" onClick={resetVista}>Restablecer</button>
            </div>
            {vistas.length === 0 && <div className="ds-body-sm ds-muted" style={{ padding: "6px 8px" }}>Sin vistas guardadas.</div>}
            {vistas.map((v) => (
              <div key={v.id} className="row row--between gap-2" style={{ alignItems: "center", padding: "5px 8px" }}>
                <button type="button" className="link-btn" onClick={() => aplicarVista(v)} style={{ textAlign: "left" }}>{v.nombre}{v.esPredeterminada ? " ★" : ""}</button>
                <button type="button" className="icon-btn" title="Borrar" aria-label="Borrar vista" onClick={() => setVistaABorrar(v)}>×</button>
              </div>
            ))}
            <div style={{ borderTop: "1.5px solid var(--ds-color-gray-100)", marginTop: 6, paddingTop: 8 }}>
              <Button variant="outline" size="sm" block onClick={guardarVista}>Guardar vista actual</Button>
            </div>
          </Card>
        )}
        {panel === "export" && (
          <Card flat style={{ position: "absolute", right: 0, top: "calc(100% + 8px)", zIndex: 31, width: 260, padding: 8 }}>
            <div className="ds-label ds-muted" style={{ padding: "4px 8px 8px" }}>Descargar {cuenta(table.getFilteredRowModel().rows.length, "fila filtrada", "filas filtradas")}</div>
            <button type="button" className="dt-filter-row" onClick={() => { exportCSV(); setPanel(null); }}>
              <span className="dt-export-ic" aria-hidden>CSV</span>
              <span>Excel / CSV</span>
            </button>
            <button type="button" className="dt-filter-row" onClick={() => { exportPDF(); setPanel(null); }}>
              <span className="dt-export-ic" aria-hidden>PDF</span>
              <span>Reporte PDF</span>
            </button>
          </Card>
        )}
      </div>

      {vistaABorrar && (
        <ConfirmDialog
          title="Borrar vista"
          message={<>¿Borrar la vista <strong>{vistaABorrar.nombre}</strong>?</>}
          confirmLabel="Sí, borrar"
          onConfirm={() => borrarVista(vistaABorrar)}
          onCancel={() => setVistaABorrar(null)}
        />
      )}

      {guardarVistaOpen && (
        <Modal
          title="Guardar vista"
          onClose={() => setGuardarVistaOpen(false)}
          footer={<>
            <Button variant="outline" onClick={() => setGuardarVistaOpen(false)}>Cancelar</Button>
            <Button variant="green" disabled={!nombreVista.trim()} onClick={confirmarGuardarVista}>Guardar</Button>
          </>}
        >
          <Field label="Nombre de la vista" help="Con la configuración actual de columnas, orden y filtros.">
            <Input value={nombreVista} autoFocus placeholder="Ej. Pendientes por proveedor"
              onChange={(e) => setNombreVista(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && nombreVista.trim()) confirmarGuardarVista(); }} />
          </Field>
          <Checkbox className="mt-4" checked={predVista} onChange={(e) => setPredVista(e.target.checked)}
            label={<>Marcar como predeterminada <span className="ds-muted ds-body-sm">(se aplica al abrir)</span></>} />
        </Modal>
      )}

      {/* Vista Grid (tarjetas) */}
      {modo === "grid" && !densa ? (
        showSkeleton ? (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 12 }}>
            {skeletonRows.map((_, i) => (
              <Card key={`sk-${i}`} style={{ minWidth: 0 }}>
                {Array.from({ length: 4 }).map((__, j) => (
                  <div key={j} style={{ display: "grid", gridTemplateColumns: "minmax(64px, 38%) 1fr", gap: 8, padding: "4px 0" }}>
                    <Skeleton className="ds-skeleton--text" style={{ display: "block", width: "70%" }} />
                    <Skeleton className="ds-skeleton--text" style={{ display: "block", width: "50%", marginLeft: "auto" }} />
                  </div>
                ))}
              </Card>
            ))}
          </div>
        ) : rows.length === 0 ? <EmptyState icon={EMPTY_ICON} title={emptyTitle} hint={emptyHint} /> : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 12 }}>
            {rows.map((row) => (
              <Card key={row.id} data-fila={row.id} data-tabla={tablaKey} className={[rowClassName?.(row.original) ?? "", filaVuelta === row.id ? "is-vuelta" : ""].filter(Boolean).join(" ")} interactive={!!onRowClick} onClick={onRowClick ? () => abrirFila(row) : undefined} style={{ minWidth: 0 }}>
                {row.getVisibleCells().map((cell) => (
                  <div key={cell.id} style={{ display: "grid", gridTemplateColumns: "minmax(64px, 38%) 1fr", gap: 8, alignItems: "start", padding: "4px 0" }}>
                    <span className="ds-muted ds-body-sm" style={{ overflowWrap: "anywhere" }}>{(cell.column.columnDef.meta as ColMeta | undefined)?.label ?? cell.column.id}</span>
                    <span className="ds-body-sm" style={{ textAlign: "right", minWidth: 0, overflowWrap: "anywhere" }}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</span>
                  </div>
                ))}
              </Card>
            ))}
          </div>
        )
      ) : (
        /* Vista Tabla */
        <Card style={{ padding: 0, overflow: "hidden" }}>
          <div ref={wrapRef} className="ds-table-wrap" style={{ boxShadow: "none", overflowX: "auto" }}>
            <table className={densa ? "ds-table dt-claro" : "ds-table dt-dark"}>
              <thead>
                {table.getHeaderGroups().map((hg) => (
                  <tr key={hg.id} className="dt-headrow">
                    {renderExpanded && <th className="dt-hx" aria-hidden />}
                    {hg.headers.map((h) => {
                      const meta = h.column.columnDef.meta as ColMeta | undefined;
                      const sorted = h.column.getIsSorted(); const canSort = h.column.getCanSort();
                      const canFilter = h.column.getCanFilter();
                      const fv = h.column.getFilterValue();
                      const esFecha = isDateCol(h.column.columnDef);
                      const activos = esFecha
                        ? ((fv as DateRange | undefined)?.from || (fv as DateRange | undefined)?.to ? 1 : 0)
                        : ((fv as string[] | undefined) ?? []).length;
                      const isDragging = dragCol === h.column.id;
                      const isTarget = dragCol && dragCol !== h.column.id;
                      return (
                        <th
                          key={h.id}
                          className={meta?.num ? "ds-num" : ""}
                          aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
                          draggable
                          onDragStart={(e) => { setDragCol(h.column.id); e.dataTransfer.effectAllowed = "move"; }}
                          onDragOver={(e) => { if (isTarget) e.preventDefault(); }}
                          onDrop={(e) => { e.preventDefault(); if (dragCol) reorderCol(dragCol, h.column.id); setDragCol(null); }}
                          onDragEnd={() => setDragCol(null)}
                          style={{ opacity: isDragging ? 0.4 : 1, boxShadow: isTarget ? "inset 2px 0 0 var(--ds-color-green-100)" : undefined }}
                        >
                          <div className="dt-hpill">
                            <button type="button" className="dt-hpill__label" title="Ordenar · arrastrá para mover"
                              onClick={canSort ? h.column.getToggleSortingHandler() : undefined}>
                              {h.isPlaceholder ? null : flexRender(h.column.columnDef.header, h.getContext())}
                              {canSort && <span className="dt-hpill__sort" aria-hidden>{sorted === "asc" ? "▲" : sorted === "desc" ? "▼" : "↕"}</span>}
                            </button>
                            {canFilter && (
                              <button type="button" className={`dt-hpill__filter${activos ? " is-active" : ""}${filterCol === h.column.id ? " is-open" : ""}`}
                                title={activos ? cuenta(activos, "filtro", "filtros") : "Filtrar"}
                                aria-label={`Filtrar ${labelDe(h.column.id)}${activos ? ` (${activos} activo${activos > 1 ? "s" : ""})` : ""}`}
                                aria-haspopup="dialog" aria-expanded={filterCol === h.column.id}
                                onClick={(e) => { e.stopPropagation(); abrirFiltro(h.column.id, e.currentTarget); }}>
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 5h18l-7 8v6l-4 2v-8z" /></svg>
                                {activos > 0 && <span className="dt-hpill__badge">{activos}</span>}
                              </button>
                            )}
                          </div>
                        </th>
                      );
                    })}
                  </tr>
                ))}
              </thead>
              <tbody>
                {showSkeleton && skeletonRows.map((_, i) => (
                  <tr key={`sk-${i}`} className="dt-skeleton-row" aria-hidden>
                    {renderExpanded && <td className="dt-xcell" />}
                    {table.getVisibleLeafColumns().map((col) => {
                      const meta = col.columnDef.meta as ColMeta | undefined;
                      return <td key={col.id} className={meta?.num ? "ds-num" : ""}><Skeleton className="ds-skeleton--text" style={{ display: "block", width: meta?.num ? "60%" : "80%", marginLeft: meta?.num ? "auto" : undefined }} /></td>;
                    })}
                  </tr>
                ))}
                {!showSkeleton && rows.length === 0 && <tr><td colSpan={table.getVisibleLeafColumns().length + (renderExpanded ? 1 : 0)}><EmptyState icon={EMPTY_ICON} title={emptyTitle} hint={emptyHint} /></td></tr>}
                {rows.map((row) => {
                  const open = expanded.has(row.id);
                  return (
                    <Fragment key={row.id}>
                      <tr data-fila={row.id} data-tabla={tablaKey}
                        className={[onRowClick ? "is-clickable" : "", filaVuelta === row.id ? "is-vuelta" : "", rowClassName?.(row.original) ?? ""].filter(Boolean).join(" ")}
                        onClick={onRowClick ? () => abrirFila(row) : undefined}
                        tabIndex={onRowClick ? 0 : undefined}
                        onKeyDown={onRowClick ? (e) => { if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) { e.preventDefault(); abrirFila(row); } } : undefined}>
                        {renderExpanded && (
                          <td className="dt-xcell" onClick={(e) => e.stopPropagation()}>
                            <BotonLineas abierto={open} onClick={() => toggleExpanded(row.id)} />
                          </td>
                        )}
                        {row.getVisibleCells().map((cell) => {
                          const meta = cell.column.columnDef.meta as ColMeta | undefined;
                          return <td key={cell.id} className={meta?.num ? "ds-num" : ""}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>;
                        })}
                      </tr>
                      {renderExpanded && (
                        <FilaExpandida abierta={open} colSpan={table.getVisibleLeafColumns().length + 1}>
                          {open ? renderExpanded(row.original) : null}
                        </FilaExpandida>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Paginación. Con "Todas" no hay páginas que pasar: se dice cuántas filas
          hay a la vista y se esconden las flechas, que no llevarían a ningún lado.
          Y si la pantalla pidió que esta tabla no se pagine, la barra ni aparece. */}
      {paginacion && densa && pieDenso}
      {paginacion && !densa && (
      <div className="row row--between wrap gap-3 mt-4 dt-pagination" style={{ alignItems: "center" }}>
        <span className="ds-body-sm ds-muted">
          {sinPaginar
            ? `${num.format(table.getFilteredRowModel().rows.length)} ${table.getFilteredRowModel().rows.length === 1 ? "fila" : "filas"}, todas a la vista`
            : `Página ${table.getState().pagination.pageIndex + 1} de ${Math.max(1, table.getPageCount())}`}
        </span>
        <div className="row gap-2" style={{ alignItems: "center" }}>
          <Select ariaLabel="Filas por página" value={String(pagination.pageSize)} onChange={(e) => { setPageSizeElegido(true); setPagination((p) => ({ ...p, pageSize: Number(e.target.value), pageIndex: 0 })); }} style={{ width: "auto", minWidth: 120 }}>
            {[25, 50, 100, 200].map((n) => <option key={n} value={n}>{n} / pág.</option>)}
            <option value={TODAS_LAS_FILAS}>Todas</option>
          </Select>
          {!sinPaginar && (<>
            <button type="button" className="ds-navctrl" title="Anterior" aria-label="Página anterior"
              onClick={() => table.previousPage()} disabled={!table.getCanPreviousPage()}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M15 6l-6 6 6 6" /></svg>
            </button>
            <button type="button" className="ds-navctrl" title="Siguiente" aria-label="Página siguiente"
              onClick={() => table.nextPage()} disabled={!table.getCanNextPage()}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6" /></svg>
            </button>
          </>)}
        </div>
      </div>
      )}

      {/* Popover de filtro por columna (buscador + checkboxes) */}
      {filterCol && (() => {
        const col = table.getColumn(filterCol);
        if (!col) return null;
        return <ColumnFilterPopover col={col} label={labelDe(filterCol)} anchor={filterAnchor} onClose={cerrarFiltro} />;
      })()}
    </>
  );
  return densa ? <div className="dt-densa">{tabla}</div> : tabla;
}

// Las páginas que se numeran en el pie denso: la primera, la última y las vecinas de
// la actual, con "…" donde se salta. `null` es el salto.
function paginasVisibles(actual: number, total: number): (number | null)[] {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i);
  const orden = [...new Set([0, total - 1, actual - 1, actual, actual + 1])].filter((p) => p >= 0 && p < total).sort((a, b) => a - b);
  const out: (number | null)[] = [];
  orden.forEach((p, i) => { if (i > 0 && p - orden[i - 1] > 1) out.push(null); out.push(p); });
  return out;
}

// El número que hay dentro de un texto formateado ("₡54 540,00" → 54540), para poder
// ordenar de mayor a menor una columna de montos. Si no hay número, va al final.
function numeroDe(s: string): number {
  const m = s.replace(/[^\d,.-]/g, "").replace(/\.(?=\d{3}\b)/g, "").replace(",", ".");
  const n = Number(m);
  return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
}

// El orden se llama distinto según lo que haya en la columna: nadie dice "de la A a
// la Z" de una lista de montos.
const etiquetaOrden = (esNum: boolean) =>
  esNum ? { asc: "De menor a mayor", desc: "De mayor a menor" }
        : { asc: "De la A a la Z", desc: "De la Z a la A" };

// Popover de filtro estilo Adelante: cajita blanca flotante con buscador y lista
// de opciones (valores distintos de la columna) como checkboxes multi-selección.
// "Todos" limpia el filtro. Posición fija (evita recortes por el scroll horizontal).
function ColumnFilterPopover<T>({ col, label, anchor, onClose }: {
  col: Column<T, unknown>; label: string; anchor: { left: number; top: number }; onClose: () => void;
}) {
  // Hooks primero (siempre), luego la rama de fecha retorna antes de tocar `sel`
  // (para fecha el filtro es un objeto {from,to}, no un arreglo).
  const [q, setQ] = useState("");
  const [mounted, setMounted] = useState(false);
  // Cómo se ordena la LISTA DE OPCIONES del filtro. Antes era siempre ascendente y no
  // había forma de darle vuelta: con 300 proveedores, encontrar los del final de la
  // lista obligaba a bajar todo. En una columna de números o de fechas el orden que
  // uno quiere suele ser el otro —lo más caro o lo más reciente primero—, así que el
  // botón dice lo que corresponde según el tipo de columna.
  const [desc, setDesc] = useState(false);
  useEffect(() => setMounted(true), []);

  const esNum = !!(col.columnDef.meta as { num?: boolean } | undefined)?.num;
  const opciones = useMemo(() => {
    if (isDateCol(col.columnDef)) return [] as string[];
    const set = new Set<string>();
    for (const k of col.getFacetedUniqueValues().keys()) { const s = asText(k); if (s !== "") set.add(s); }
    // `numeric` hace que "10" vaya después de "9" y no antes, que es lo que uno espera
    // en consecutivos y números de factura.
    const asc = Array.from(set).sort((a, b) =>
      esNum ? (numeroDe(a) - numeroDe(b)) || a.localeCompare(b, "es", { numeric: true })
            : a.localeCompare(b, "es", { numeric: true }));
    return desc ? asc.reverse() : asc;
  }, [col, desc, esNum]);

  // Clamp vertical: tras montar medimos la altura real y, si el popover se
  // saldría por debajo del viewport (encabezado bajo en la página), lo subimos
  // para que siempre quede visible. `left` ya viene acotado desde abrirFiltro.
  const popRef = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(anchor.top);
  useEffect(() => {
    const el = popRef.current; if (!el) return;
    const M = 12;
    setTop(Math.max(M, Math.min(anchor.top, window.innerHeight - el.offsetHeight - M)));
  }, [mounted, anchor.top]);

  // Cerrar con Escape (consistente con el Modal accesible del proyecto).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Se portaliza a <body> para que el `position: fixed` quede anclado al
  // viewport (no a un ancestro con transform, que lo hacía flotar fuera de la
  // tabla). Requiere estar montado en cliente.
  if (!mounted) return null;

  // Columna de fecha: filtro por RANGO, con el mismo calendario que el resto de la app
  // (components/calendario-rango.tsx). Antes eran dos <input type="date"> sueltos: se
  // veía un mes a la vez, no se veía el rango y elegir "del viernes al lunes" era
  // adivinar. Acá el rango se pinta mientras se elige. Un mes solo, porque el popover
  // de la columna es angosto; los atajos de arriba resuelven lo de todos los días.
  if (isDateCol(col.columnDef)) {
    const range = (col.getFilterValue() as DateRange | undefined) ?? {};
    const setRange = (r: DateRange) => col.setFilterValue(r.from || r.to ? r : undefined);
    return createPortal(
      <>
        <div className="dt-filter-scrim" onClick={onClose} />
        <div ref={popRef} className="dt-filter-pop" style={{ left: anchor.left, top }} onClick={(e) => e.stopPropagation()}>
          <div className="dt-filter-pop__list" style={{ padding: 14, gap: 12, display: "flex", flexDirection: "column", maxHeight: "none" }}>
            <CalendarioRango valor={range} meses={1} onCambio={setRange} />
          </div>
        </div>
      </>,
      document.body,
    );
  }

  // Columna normal: multi-selección por checkboxes.
  const sel = new Set((col.getFilterValue() as string[] | undefined) ?? []);
  const visibles = opciones.filter((o) => o.toLowerCase().includes(q.toLowerCase()));
  const todos = sel.size === 0;
  const toggle = (val: string) => {
    const next = new Set(sel);
    next.has(val) ? next.delete(val) : next.add(val);
    col.setFilterValue(next.size ? Array.from(next) : undefined);
  };

  return createPortal(
    <>
      <div className="dt-filter-scrim" onClick={onClose} />
      <div ref={popRef} className="dt-filter-pop" style={{ left: anchor.left, top }} onClick={(e) => e.stopPropagation()}>
        <div className="dt-filter-pop__search">
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)}
            aria-label={`Buscar en ${label}`} placeholder={`Buscar en ${label}…`} />
        </div>
        <button type="button" className="dt-filter-orden" aria-pressed={desc}
          onClick={() => setDesc((d) => !d)}
          title={`Tocá para ordenar ${desc ? etiquetaOrden(esNum).asc.toLowerCase() : etiquetaOrden(esNum).desc.toLowerCase()}`}>
          {desc ? etiquetaOrden(esNum).desc : etiquetaOrden(esNum).asc}
          <span aria-hidden>{desc ? " ↓" : " ↑"}</span>
        </button>
        <div className="dt-filter-pop__list" role="group" aria-label={`Filtrar por ${label}`}>
          <button type="button" role="checkbox" aria-checked={todos} className="dt-filter-row" onClick={() => col.setFilterValue(undefined)}>
            <span className={`dt-check${todos ? " is-checked" : ""}`} aria-hidden>{todos ? "✓" : ""}</span>
            <span className="dt-strong">Todos</span>
          </button>
          {visibles.length === 0 && <div className="dt-filter-empty">Sin coincidencias</div>}
          {visibles.map((opt) => {
            const on = sel.has(opt);
            return (
              <button key={opt} type="button" role="checkbox" aria-checked={on} className="dt-filter-row" onClick={() => toggle(opt)}>
                <span className={`dt-check${on ? " is-checked" : ""}`} aria-hidden>{on ? "✓" : ""}</span>
                <span>{opt}</span>
              </button>
            );
          })}
        </div>
      </div>
    </>,
    document.body,
  );
}


