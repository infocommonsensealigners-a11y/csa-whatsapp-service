/**
 * LECTURA GENERAL y FÁBRICA DE ARCHIVOS de Fransua (17-12-2026).
 *
 * Miguel Ángel: «todo lo que te pida, absolutamente todo, ha de dar solución
 * como si fueras Claude… si te pide un .csv como si te pide una imagen». Con
 * esto Fransua deja de depender de una herramienta por pregunta:
 *  - `consultar_datos` lee cualquier pestaña de las hojas del dashboard o
 *    cualquier vista que el dashboard ya calcula (GET /api/fransua/datos).
 *  - `generar_archivo` fabrica CSV, Excel, gráficos (SVG/PNG) y documentos
 *    (POST /api/fransua/archivo) y devuelve el enlace de descarga.
 * Todo con el token interno; aquí no se calcula nada. Ninguna de las dos
 * escribe en el CRM ni envía nada a nadie.
 */

import { config } from "../config";

export interface DatosParams {
  vista?: string;
  /** Cualquier pantalla del dashboard por su ruta («estrategias», «sequra/disbursements»…). */
  api?: string;
  /** Email de quien pregunta: el dashboard aplica sus permisos. */
  actor?: string;
  libro?: string;
  hoja?: string;
  rango?: string;
  cabecera?: string;
  ruta?: string;
  filtro?: string;
  columnas?: string;
  orden?: string;
  limite?: string;
  desde?: string;
  agrupar?: string;
  params?: string;
}

type Registro = Record<string, unknown>;

export type DatosRespuesta =
  | { ok: false; error: string }
  | {
      ok: true;
      tipo: "catalogo";
      libros: { clave: string; descripcion: string; pestanas: { titulo: string; filas: number; columnas: number }[] }[];
      vistas: { clave: string; descripcion: string; params?: string }[];
      rutas?: { ruta: string; pantalla: string; descripcion: string }[];
      uso: string;
    }
  | {
      ok: true;
      tipo: "tabla";
      fuente: string;
      total: number;
      devueltas: number;
      columnas: string[];
      filas: Registro[];
      recortado: boolean;
      filaCabecera?: number;
      sumas?: Record<string, { suma: number; n: number; min: number; max: number }>;
      grupos?: { grupo: string; filas: number; sumas: Record<string, number> }[];
      agrupadoPor?: string;
    }
  | { ok: true; tipo: "json"; fuente: string; forma: string[]; json: string; recortado: boolean };

const token = () => process.env.FRANSUA_INTERNAL_TOKEN;

export async function getDatos(p: DatosParams): Promise<DatosRespuesta | null> {
  const t = token();
  if (!t) return null;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v != null && String(v).trim()) qs.set(k, String(v).trim());
  try {
    const res = await fetch(`${config.dashboardUrl}/api/fransua/datos?${qs.toString()}`, {
      headers: { "x-fransua-token": t },
      signal: AbortSignal.timeout(45_000),
    });
    const j = (await res.json()) as DatosRespuesta;
    return j && typeof j.ok === "boolean" ? j : null;
  } catch {
    return null;
  }
}

export interface ArchivoFabricado {
  id: string;
  url: string;
  nombre: string;
  formato: string;
  bytes: number;
  filas?: number;
  aviso?: string;
}

export async function postArchivo(encargo: Record<string, unknown>): Promise<({ ok: true } & ArchivoFabricado) | { ok: false; error: string } | null> {
  const t = token();
  if (!t) return null;
  try {
    const res = await fetch(`${config.dashboardUrl}/api/fransua/archivo`, {
      method: "POST",
      headers: { "x-fransua-token": t, "Content-Type": "application/json" },
      body: JSON.stringify(encargo),
      signal: AbortSignal.timeout(60_000),
    });
    const j = (await res.json()) as ({ ok: true } & ArchivoFabricado) | { ok: false; error: string };
    return j && typeof j.ok === "boolean" ? j : null;
  } catch {
    return null;
  }
}

/** Cuánto texto de datos se le pasa al modelo por llamada. */
export const MAX_CHARS_DATOS = 24_000;

const celda = (v: unknown): string => {
  const s = v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.replace(/[\t\r\n]+/g, " ").slice(0, 300);
};

/** Rutas por pantalla, una línea por pantalla: «Pantalla: ruta (qué es) · ruta…». PURO. */
export function agruparRutas(rutas: { ruta: string; pantalla: string; descripcion: string }[]): string[] {
  const grupos = new Map<string, string[]>();
  for (const r of rutas) {
    const corta = r.descripcion
      .replace(/^(GET|POST)?\s*\/api\/\S+\s*[—–-]*\s*/i, "")
      .split(/(?<=[.:;])\s/)[0]
      .slice(0, 90);
    const k = r.pantalla || "Otras";
    if (!grupos.has(k)) grupos.set(k, []);
    grupos.get(k)!.push(corta ? `${r.ruta} (${corta})` : r.ruta);
  }
  return [...grupos].map(([k, v]) => `- ${k}: ${v.join(" · ")}`);
}

/** El texto que recibe Fransua de `consultar_datos`. PURO (lo prueba scripts/test-fransua-general.ts). */
export function textoDatos(r: DatosRespuesta): string {
  if (!r.ok) return `No he podido leerlo: ${r.error}`;
  if (r.tipo === "catalogo") {
    return [
      "CATÁLOGO DE DATOS DEL DASHBOARD (todo de solo lectura):",
      "",
      "LIBROS de Google (libro + hoja → la pestaña como tabla):",
      ...r.libros.map((l) => `- libro=${l.clave}: ${l.descripcion}\n  Pestañas: ${l.pestanas.map((p) => `${p.titulo} (${p.filas} filas)`).join(" · ") || "—"}`),
      "",
      "VISTAS que ya calcula el dashboard (vista=<clave>; los parámetros propios van en params='a=1&b=2'):",
      ...r.vistas.map((v) => `- ${v.clave}: ${v.descripcion}${v.params ? ` [params: ${v.params}]` : ""}`),
      "",
      ...(r.rutas?.length
        ? [
            `RUTAS — TODAS las pantallas del dashboard (${r.rutas.length}), api=<ruta>; [x] = pon el valor; agrupadas por pantalla:`,
            ...agruparRutas(r.rutas),
            "",
          ]
        : []),
      `CÓMO: ${r.uso}`,
    ].join("\n");
  }
  if (r.tipo === "json") {
    return [
      `${r.fuente} — no es una lista; esta es su FORMA (pide ruta=<lista> para tenerla como tabla):`,
      ...r.forma.slice(0, 80),
      "",
      `Contenido${r.recortado ? " (recortado; usa ruta para ir a la parte que necesitas)" : ""}:`,
      r.json,
    ].join("\n");
  }
  const cab = r.columnas.join("\t");
  const lineas: string[] = [];
  let usados = cab.length;
  let mostradas = 0;
  for (const f of r.filas) {
    const l = r.columnas.map((c) => celda(f[c])).join("\t") + ("_fila" in f && !r.columnas.includes("_fila") ? `\t(fila ${f._fila})` : "");
    if (usados + l.length > MAX_CHARS_DATOS) break;
    lineas.push(l);
    usados += l.length + 1;
    mostradas++;
  }
  const faltan = r.total - mostradas;
  const num = (x: number) => x.toLocaleString("es-ES", { maximumFractionDigits: 2 });
  const sumas = r.sumas && Object.keys(r.sumas).length
    ? `SUMAS de las ${r.total} filas que cumplen (calculadas por el dashboard; úsalas tal cual, no sumes a mano): ` +
      Object.entries(r.sumas).map(([c, v]) => `${c} = ${num(v.suma)} (${v.n} valores, mín. ${num(v.min)}, máx. ${num(v.max)})`).join(" · ")
    : "";
  const grupos = r.grupos?.length
    ? [`AGRUPADO por ${r.agrupadoPor} (${r.grupos.length} grupos; filas y sumas de cada grupo):`, ...r.grupos.slice(0, 120).map((g) => `- ${g.grupo}: ${g.filas} fila(s)${Object.keys(g.sumas).length ? " · " + Object.entries(g.sumas).map(([c, v]) => `${c} ${num(v)}`).join(" · ") : ""}`)].join("\n")
    : "";
  return [
    `${r.fuente}: ${r.total} fila(s) cumplen${r.filaCabecera ? ` (cabecera en la fila ${r.filaCabecera})` : ""}. Muestro ${mostradas}.`,
    sumas,
    grupos,
    faltan > 0
      ? `⚠️ Faltan ${faltan}: para el listado COMPLETO no copies filas a mano — usa generar_archivo con fuente={…los mismos parámetros…}, que lee TODAS; o afina con filtro/columnas, o pagina con desde (filas que saltar).`
      : "",
    "Columnas separadas por tabulador:",
    cab,
    ...lineas,
  ]
    .filter(Boolean)
    .join("\n");
}
