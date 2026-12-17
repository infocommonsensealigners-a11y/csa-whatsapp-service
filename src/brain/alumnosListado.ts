/**
 * ALUMNOS DE LA PANTALLA ALUMNOS, PERSONA A PERSONA (17-12-2026).
 *
 * Fran le pidió a Fransua «todos los alumnos en activo de SBA y Certificación;
 * los que estén sin renovar no, salvo a quien se le acabe en diciembre de 2026 y
 * no renueve (le mandamos un regalo para rescatarlo)», y Fransua contestó que no
 * tenía herramienta para leer la pantalla Alumnos. Mismo patrón que
 * `leadsFiltro.ts`: el dato vive en el dashboard, que lo calcula con la MISMA
 * lógica que esa pantalla (10 meses + extensiones + pausas, renovación por orden
 * de aparición) y aquí solo se pide con el token interno y se sirve. SOLO LECTURA.
 */

import { config } from "../config";

export interface AlumnosParams {
  edicion?: string;
  producto?: string;
  estado?: string;
  fin_desde?: string;
  fin_hasta?: string;
  renovado?: string;
  por_persona?: string;
  texto?: string;
  rescate_desde?: string;
  rescate_hasta?: string;
}

export interface AlumnoFila {
  fila: number;
  nombre: string;
  telefono: string;
  email: string;
  edicion: string;
  producto: string;
  familia: string;
  inicio: string | null;
  fin: string | null;
  diasQuedan: number | null;
  duracionMeses: number;
  estado: "en_curso" | "por_empezar" | "en_pausa" | "terminado" | "sin_fecha";
  pausaDesde: string | null;
  renovado: boolean;
  renovacionNumero: number;
  renovacionesPersona: number;
  vigente: boolean;
  motivo: "filtro" | "rescate";
}

export interface AlumnosRespuesta {
  ok: boolean;
  error?: string;
  total?: number;
  totalAlumnos?: number;
  totalMatriculas?: number;
  edicionesQueCasan?: string[];
  porEstado?: Record<string, number>;
  porProducto?: Record<string, number>;
  porEdicion?: Record<string, number>;
  rescate?: number;
  alumnos?: AlumnoFila[];
  recortado?: boolean;
  csvUrl?: string;
}

export async function getAlumnosListado(p: AlumnosParams): Promise<AlumnosRespuesta | null> {
  const token = process.env.FRANSUA_INTERNAL_TOKEN;
  if (!token) return null;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (typeof v === "string" && v.trim()) qs.set(k, v.trim());
  try {
    const res = await fetch(`${config.dashboardUrl}/api/fransua/alumnos?${qs.toString()}`, {
      headers: { "x-fransua-token": token },
      signal: AbortSignal.timeout(25_000),
    });
    const j = (await res.json()) as AlumnosRespuesta;
    return j && typeof j.ok === "boolean" ? j : null;
  } catch {
    return null;
  }
}

const ESTADO: Record<AlumnoFila["estado"], string> = {
  en_curso: "en curso",
  por_empezar: "por empezar",
  en_pausa: "EN PAUSA",
  terminado: "terminado",
  sin_fecha: "sin fecha de inicio",
};

const dmy = (iso: string | null): string => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "—");

/** Cuántas filas se le pasan al modelo en el texto (el CSV lleva todas). */
export const MAX_FILAS_TEXTO = 150;

/** El texto que recibe Fransua. PURO (lo prueba scripts/test-alumnos-listado.ts). */
export function textoAlumnosListado(r: AlumnosRespuesta, p: AlumnosParams): string {
  const reparto = (o: Record<string, number> | undefined) =>
    Object.entries(o ?? {})
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${k}: ${n}`)
      .join(" · ");
  const filtros = Object.entries(p)
    .filter(([, v]) => typeof v === "string" && v.trim())
    .map(([k, v]) => `${k}=${v}`)
    .join(" · ");
  const filas = (r.alumnos ?? []).slice(0, MAX_FILAS_TEXTO);
  const lineas = filas.map((a) => {
    const dias = a.diasQuedan == null ? "" : a.diasQuedan >= 0 ? ` (quedan ${a.diasQuedan} d)` : ` (terminó hace ${-a.diasQuedan} d)`;
    const renov = a.renovacionesPersona ? ` · ${a.renovacionesPersona} ${a.renovacionesPersona > 1 ? "renovaciones" : "renovación"}` : "";
    const pausa = a.pausaDesde ? ` desde ${dmy(a.pausaDesde)}` : "";
    return (
      `- ${a.motivo === "rescate" ? "🎁 RESCATE · " : ""}${a.nombre || "?"} · ${a.edicion} · ${a.producto || "?"} · ` +
      `inicio ${dmy(a.inicio)} · fin ${dmy(a.fin)}${dias} · ${ESTADO[a.estado]}${pausa}${renov}` +
      `${a.renovado ? " · YA RENOVÓ la siguiente" : ""}${a.telefono ? ` · tel ${a.telefono}` : ""}${a.email ? ` · ${a.email}` : ""}`
    );
  });
  const total = r.total ?? 0;
  return [
    `${total} matrícula(s) cumplen [${filtros || "sin filtros: todos los alumnos, una fila por persona"}] — de ${r.totalAlumnos ?? "?"} alumnos (${r.totalMatriculas ?? "?"} matrículas en EDICIONES).`,
    r.edicionesQueCasan?.length ? `Ediciones que casan: ${r.edicionesQueCasan.join(", ")}.` : p.edicion ? `⚠️ Ninguna edición casa con «${p.edicion}».` : "",
    r.rescate ? `🎁 ${r.rescate} entran por la excepción de RESCATE (acaban en la ventana pedida y NO han renovado).` : "",
    `Por estado: ${reparto(r.porEstado) || "—"}`,
    `Por producto: ${reparto(r.porProducto) || "—"}`,
    `Por edición: ${reparto(r.porEdicion) || "—"}`,
    lineas.length ? `Ordenados por fin más próximo${total > lineas.length ? ` (muestro ${lineas.length} de ${total}; el CSV lleva todos)` : ""}:\n${lineas.join("\n")}` : "",
    r.csvUrl
      ? `CSV con TODOS (abre con la sesión de Fran): ${r.csvUrl}\nPara que salga como botón, termina tu respuesta con la línea: [[INFORME]]{"titulo":"Descargar CSV (${total} alumnos)","url":"${r.csvUrl}"}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}
