// LA FICHA DEL PROVEEDOR (pantalla Proveedores, nov 2026).
//
// Pedido de quien da seguimiento a las notas de crédito: tener a mano los datos de
// cada proveedor —código, cédula, teléfono, correo, condiciones de pago— para
// llamarle o escribirle por una NC, sin abrir Business Central. Se lee de la ficha
// de BC tal cual (web service OData `Ficha_proveedor_Excel`, la tabla 23 casi
// completa): la app no guarda proveedores ni los corrige, solo los muestra.
//
// Ojo con lo que hay: al 26 nov 2026, de 852 fichas solo 62 tienen teléfono, 15
// celular y 31 correo. Lo que falta se completa en BC, no acá.
import type { NotaCreditoLinea, Orden } from "./types.ts";
import { soloDigitos } from "./vigilancia-facturas.ts";

export type ProveedorFicha = {
  codigo: string;          // PROV-… (No.)
  nombre: string;
  tipoId: string;          // Cédula Jurídica / Física / DIMEX… ("" si no está)
  cedula: string;
  telefono: string;
  celular: string;
  correo: string;
  direccion: string;
  ciudad: string;
  provincia: string;       // County en BC
  pais: string;
  codPostal: string;
  moneda: string;          // "" en BC = colones
  terminosPago: string;    // CONTADO, 30D…
  formaPago: string;
  grupoNegocio: string;    // Gen. Bus. Posting Group
  grupoIva: string;        // VAT Bus. Posting Group
  grupoProveedor: string;  // Vendor Posting Group
  saldo: number;           // Balance (LCY): lo que se le debe, en colones
  vencido: number;         // Balance Due (LCY)
  bloqueado: string;       // "" = activo; "All" / "Payment" = bloqueado en BC
  modificado: string;      // último cambio de la ficha (YYYY-MM-DD)
};

/** Los campos que se piden a BC. Un nombre que no exista da 400 con el nombre adentro. */
export const CAMPOS_FICHA = [
  "No", "Name", "GJW_Tipo_Identificacion", "GJW_No_Identificacion", "VAT_Registration_No",
  "Phone_No", "MobilePhoneNo", "E_Mail", "Address", "Address_2", "City", "County",
  "Country_Region_Code", "Post_Code", "Currency_Code", "Payment_Terms_Code", "Payment_Method_Code",
  "Gen_Bus_Posting_Group", "VAT_Bus_Posting_Group", "Vendor_Posting_Group",
  "Balance_LCY", "Balance_Due_LCY", "Blocked", "Last_Date_Modified",
].join(",");

/** Los enums de BC en OData pueden venir con los espacios escapados ("_x0020_"). */
export function enumBc(v: unknown): string {
  return String(v ?? "").replace(/_x0020_/g, " ").trim();
}

const txt = (v: unknown) => String(v ?? "").trim();
const numero = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const dia = (v: unknown) => {
  const d = txt(v).slice(0, 10);
  return d && d !== "0001-01-01" ? d : "";
};

export function fichaDeOdata(r: Record<string, unknown>): ProveedorFicha {
  return {
    codigo: txt(r.No),
    nombre: txt(r.Name) || txt(r.No),
    tipoId: enumBc(r.GJW_Tipo_Identificacion),
    // La cédula vive en dos campos: el de la localización CR y el VAT de BC. Casi
    // siempre son el mismo número; si el primero está vacío se usa el segundo.
    cedula: txt(r.GJW_No_Identificacion) || txt(r.VAT_Registration_No),
    telefono: txt(r.Phone_No),
    celular: txt(r.MobilePhoneNo),
    correo: txt(r.E_Mail),
    direccion: [txt(r.Address), txt(r.Address_2)].filter(Boolean).join(", "),
    ciudad: txt(r.City),
    provincia: txt(r.County),
    pais: txt(r.Country_Region_Code),
    codPostal: txt(r.Post_Code),
    moneda: txt(r.Currency_Code),
    terminosPago: txt(r.Payment_Terms_Code),
    formaPago: txt(r.Payment_Method_Code),
    grupoNegocio: txt(r.Gen_Bus_Posting_Group),
    grupoIva: txt(r.VAT_Bus_Posting_Group),
    grupoProveedor: txt(r.Vendor_Posting_Group),
    saldo: numero(r.Balance_LCY),
    vencido: numero(r.Balance_Due_LCY),
    bloqueado: enumBc(r.Blocked),
    modificado: dia(r.Last_Date_Modified),
  };
}

/** Rótulo del bloqueo de BC: "" = activo. */
export function etiquetaBloqueo(b: string): string {
  const v = enumBc(b).toLowerCase();
  if (!v) return "";
  if (v === "all") return "Bloqueado";
  if (v === "payment") return "Pagos bloqueados";
  if (v === "invoice") return "Facturas bloqueadas";
  return enumBc(b);
}

/** ¿Hay por dónde contactarlo? Teléfono, celular o correo. */
export function tieneContacto(f: Pick<ProveedorFicha, "telefono" | "celular" | "correo">): boolean {
  return !!(f.telefono || f.celular || f.correo);
}

// Para cruzar por nombre cuando la NC no trae la orden: sin tildes, sin puntuación,
// sin espacios de más. "Ferretería X, S.A." y "FERRETERIA X SA" son el mismo.
export function claveNombre(s: string): string {
  return String(s ?? "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    // El punto se quita sin dejar espacio: "S.A." tiene que dar "sa", igual que "SA".
    .toLowerCase().replace(/\./g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

export type NcDeProveedor = {
  lineas: NotaCreditoLinea[];
  /** Monto estimado (precio × cantidad, sin IVA) por moneda de la orden. */
  porMoneda: [string, number][];
  /** N.º de las órdenes con NC pendiente (CP-…), sin repetir. */
  ordenes: string[];
};

/**
 * Las NC PENDIENTES agrupadas por código de proveedor. El código sale de la orden
 * (`Orden.proveedorId` es el código PROV-…, no el GUID); si la orden no está o su
 * código no es una ficha conocida, se cruza por nombre. Lo que no calza con
 * ninguna ficha queda fuera: no hay a quién atribuírselo.
 */
export function ncPendientesPorProveedor(
  ncs: NotaCreditoLinea[],
  ordenes: Pick<Orden, "id" | "proveedorId" | "proveedorNombre" | "currencyCode">[],
  fichas: Pick<ProveedorFicha, "codigo" | "nombre">[],
): Map<string, NcDeProveedor> {
  const porId = new Map(ordenes.map((o) => [String(o.id), o]));
  const codigos = new Set(fichas.map((f) => f.codigo));
  const porNombre = new Map<string, string>();
  for (const f of fichas) {
    const k = claveNombre(f.nombre);
    if (k && !porNombre.has(k)) porNombre.set(k, f.codigo);
  }
  type Grupo = { lineas: NotaCreditoLinea[]; montos: Map<string, number>; ordenes: Set<string> };
  const acc = new Map<string, Grupo>();
  for (const nc of ncs) {
    if (nc.estado === "resuelta") continue;
    const o = porId.get(String(nc.ordenId));
    let codigo = String(o?.proveedorId ?? "").trim();
    if (!codigos.has(codigo)) codigo = porNombre.get(claveNombre(nc.proveedor || o?.proveedorNombre || "")) ?? "";
    if (!codigo) continue;
    const g: Grupo = acc.get(codigo) ?? { lineas: [], montos: new Map(), ordenes: new Set() };
    g.lineas.push(nc);
    const moneda = (o?.currencyCode || "CRC").trim() || "CRC";
    g.montos.set(moneda, (g.montos.get(moneda) ?? 0) + (nc.precioUnitario ?? 0) * (Number(nc.cantidad) || 0));
    if (nc.ordenNumero) g.ordenes.add(nc.ordenNumero);
    acc.set(codigo, g);
  }
  const out = new Map<string, NcDeProveedor>();
  for (const [codigo, g] of acc) {
    out.set(codigo, { lineas: g.lineas, porMoneda: [...g.montos], ordenes: [...g.ordenes] });
  }
  return out;
}

// ─── FICHAS POR CORREGIR (IT-2755, dic 2026) ────────────────────────────────────
//
// La app no crea ni corrige proveedores: eso lo hace Contabilidad en BC. Pero ve dos
// cosas que BC no avisa: la forma de la cédula, y la cédula con la que el proveedor
// FACTURA (viene en la clave de cada comprobante del buzón). Medido el 8 dic 2026
// sobre 851 fichas activas: 4 sin grupos contables (BC no deja hacerles pedido),
// 13 cédulas repetidas en dos fichas, 4 con forma rara, 281 sin cédula (124 con la
// cédula conocida por sus facturas) y 9 donde la de BC no es la de sus facturas.
// Esto solo SEÑALA: la corrección se hace en BC.

export type ProblemaFicha = {
  clave: "sinGrupos" | "cedulaFacturas" | "cedulaRepetida" | "cedulaRara" | "tipoNoCalza" | "nombreCedula" | "sinCedula";
  /** "corregir" = un dato está mal o falta algo que frena el trabajo; "completar" = falta un dato. */
  nivel: "corregir" | "completar";
  texto: string;
  /** El valor que debería tener, cuando se sabe (la cédula de sus facturas). */
  sugerencia?: string;
};

/** Cuántos comprobantes del buzón, ya enlazados a ese proveedor de BC, traen esa cédula. */
export type CedulaDeFacturas = { proveedor: string; cedula: string; facturas: number };

type FormaCedula = "fisica" | "juridica" | "dimex" | "";

/**
 * La forma de una cédula de Costa Rica por sus dígitos: física 9, jurídica 10 (empieza
 * con 3, o 4 las instituciones; 5 es NITE), DIMEX 11 o 12. "" = no tiene forma de cédula.
 */
export function formaCedula(cedula: string): FormaCedula {
  const c = soloDigitos(cedula);
  if (/^[1-9]\d{8}$/.test(c)) return "fisica";
  if (/^[345]\d{9}$/.test(c)) return "juridica";
  if (/^\d{11,12}$/.test(c)) return "dimex";
  return "";
}

const NOMBRE_FORMA: Record<Exclude<FormaCedula, "">, string> = {
  fisica: "física", juridica: "jurídica", dimex: "DIMEX",
};

/** Qué forma pide el tipo de identificación de la ficha ("" = el tipo no dice nada). */
function formaDelTipo(tipoId: string): FormaCedula {
  const t = claveNombre(tipoId);
  if (t.includes("juridica")) return "juridica";
  if (t.includes("fisica")) return "fisica";
  if (t.includes("dimex")) return "dimex";
  return "";
}

const esExtranjero = (tipoId: string) => claveNombre(tipoId).includes("extranjero");

/** 3101123456 → 3-101-123456; 112340567 → 1-1234-0567. Lo demás, tal cual. */
export function cedulaLegible(cedula: string): string {
  const c = soloDigitos(cedula);
  if (/^\d{10}$/.test(c)) return `${c[0]}-${c.slice(1, 4)}-${c.slice(4)}`;
  if (/^\d{9}$/.test(c)) return `${c[0]}-${c.slice(1, 5)}-${c.slice(5)}`;
  return cedula;
}

/**
 * Los problemas de cada ficha ACTIVA (las bloqueadas no se usan), por código. Una
 * ficha sin problemas no aparece en el mapa.
 *
 * La cédula de las facturas solo se usa cuando todas las de ese proveedor traen la
 * MISMA: hay fichas comodín ("varios") a las que se les cargan facturas de muchos
 * emisores, y ahí no hay una cédula que sugerir.
 */
export function problemasDeFichas(
  fichas: ProveedorFicha[],
  deFacturas: CedulaDeFacturas[] = [],
): Map<string, ProblemaFicha[]> {
  const activas = fichas.filter((f) => !enumBc(f.bloqueado));

  const cedulasFactura = new Map<string, Map<string, number>>();
  for (const x of deFacturas) {
    const c = soloDigitos(x.cedula);
    if (!x.proveedor || !c) continue;
    const m = cedulasFactura.get(x.proveedor) ?? new Map<string, number>();
    m.set(c, (m.get(c) ?? 0) + (Number(x.facturas) || 0));
    cedulasFactura.set(x.proveedor, m);
  }
  const unicaDeFacturas = (codigo: string): { cedula: string; facturas: number } | null => {
    const m = cedulasFactura.get(codigo);
    if (!m || m.size !== 1) return null;
    const [[cedula, facturas]] = [...m];
    return { cedula, facturas };
  };

  const porCedula = new Map<string, string[]>();
  for (const f of activas) {
    const c = soloDigitos(f.cedula);
    if (c) porCedula.set(c, [...(porCedula.get(c) ?? []), f.codigo]);
  }

  const out = new Map<string, ProblemaFicha[]>();
  for (const f of activas) {
    const p: ProblemaFicha[] = [];
    const c = soloDigitos(f.cedula);
    const forma = formaCedula(c);
    const fact = unicaDeFacturas(f.codigo);
    // "Su factura del correo viene" / "Sus 20 facturas del correo vienen".
    const susFacturas = (n: number) => (n === 1 ? "Su factura del correo viene" : `Sus ${n} facturas del correo vienen`);

    const faltan = [
      !f.grupoNegocio && "negocio", !f.grupoIva && "IVA negocio", !f.grupoProveedor && "proveedor",
    ].filter(Boolean) as string[];
    if (faltan.length) {
      p.push({
        clave: "sinGrupos", nivel: "corregir",
        texto: `${faltan.length === 1 ? `Le falta el grupo contable de ${faltan[0]}` : `Le faltan los grupos contables de ${faltan.slice(0, -1).join(", ")} y ${faltan[faltan.length - 1]}`}: BC no deja hacerle pedidos ni registrarle facturas.`,
      });
    }

    if (!c) {
      p.push(fact
        ? { clave: "sinCedula", nivel: "completar", texto: `No tiene cédula. ${susFacturas(fact.facturas)} con la ${cedulaLegible(fact.cedula)}.`, sugerencia: fact.cedula }
        : { clave: "sinCedula", nivel: "completar", texto: "No tiene cédula." });
    } else {
      if (fact && fact.cedula !== c) {
        p.push({
          clave: "cedulaFacturas", nivel: "corregir",
          texto: `La cédula de BC (${cedulaLegible(c)}) no es la de sus facturas. ${susFacturas(fact.facturas)} con la ${cedulaLegible(fact.cedula)}.`,
          sugerencia: fact.cedula,
        });
      }
      const otras = (porCedula.get(c) ?? []).filter((x) => x !== f.codigo);
      if (otras.length) {
        p.push({
          clave: "cedulaRepetida", nivel: "corregir",
          texto: `${otras.length === 1 ? "Otra ficha activa tiene" : "Otras fichas activas tienen"} la misma cédula: ${otras.join(", ")}. O es el mismo proveedor dos veces, o una de las fichas tiene la cédula mal.`,
        });
      }
      if (!forma && !esExtranjero(f.tipoId)) {
        p.push({
          clave: "cedulaRara", nivel: "corregir",
          texto: `«${f.cedula}» no tiene forma de cédula de Costa Rica (física 9 dígitos, jurídica 10, DIMEX 11 o 12). Si es extranjero, el tipo de identificación lo tiene que decir.`,
        });
      }
      const pide = formaDelTipo(f.tipoId);
      if (forma && pide && forma !== pide) {
        p.push({
          clave: "tipoNoCalza", nivel: "corregir",
          texto: `Dice «${f.tipoId}», pero la cédula tiene forma de ${NOMBRE_FORMA[forma]}.`,
        });
      }
    }

    // Hay fichas con la cédula escrita en el nombre ("PROVEEDOR X 3-101-123456").
    const enNombre = f.nombre.match(/\b(\d)[- ]?(\d{3})[- ]?(\d{6})\b/);
    if (enNombre && c && enNombre.slice(1).join("") !== c) {
      p.push({
        clave: "nombreCedula", nivel: "corregir",
        texto: `El nombre trae la cédula ${enNombre[0]}, que no es la de la ficha (${cedulaLegible(c)}).`,
      });
    }

    if (p.length) out.set(f.codigo, p);
  }
  return out;
}

/** ¿Hay algo que hacer en esta ficha? Lo que está mal, o lo que falta y ya se sabe cuál es. */
export const porCorregir = (ps: ProblemaFicha[] | undefined): boolean =>
  !!ps?.some((p) => p.nivel === "corregir" || !!p.sugerencia);

/** Rótulo corto de cada problema, para la columna y la búsqueda de la tabla. */
export const ETIQUETA_PROBLEMA: Record<ProblemaFicha["clave"], string> = {
  sinGrupos: "Sin grupos contables",
  cedulaFacturas: "Cédula distinta a sus facturas",
  cedulaRepetida: "Cédula repetida",
  cedulaRara: "Cédula sin forma",
  tipoNoCalza: "Tipo de identificación no calza",
  nombreCedula: "Cédula en el nombre",
  sinCedula: "Sin cédula",
};
