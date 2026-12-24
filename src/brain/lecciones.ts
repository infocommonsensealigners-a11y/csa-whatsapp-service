/**
 * LECCIONES DE FRANSUA — aprendizaje POR INTERACCIÓN (distinto del aprendizaje
 * semanal de métricas, kind='learning'). Cuando Fran corrige a Fransua, le enseña
 * algo, o Fransua admite un fallo, se guarda una LECCIÓN duradera en fransua_log
 * kind='leccion'. Esas lecciones se INYECTAN en el prompt de Fransua para que no
 * repita el error la próxima vez → aprendizaje que de verdad cambia su conducta.
 *
 * Dos vías de captura, complementarias:
 *  1) EXPLÍCITA: Fransua llama a la herramienta `aprender` (agentTools) cuando
 *     reconoce que ha aprendido algo (o Fran le dice "recuerda que…").
 *  2) AUTOMÁTICA: tras cada turno del chat, `extractAndStoreLessons` mira el
 *     intercambio y, SOLO si hubo corrección/enseñanza/fallo admitido, extrae la
 *     lección (best-effort, async, no bloquea la respuesta).
 */
import { getSupabase, brainConfigured } from "./supabase";
import { runJson, suggestModel } from "../ai/agent";

const askModel = process.env.WA_AI_MODEL_ASK ?? suggestModel;

export interface LeccionEntry {
  leccion: string;
  contexto?: string | null;
  actor?: string | null;
  origen?: "tool" | "auto";
  sourceRow?: number | null;
}

/** Guarda una lección. Fire-and-forget friendly (devuelve ok/err, no lanza). */
export async function storeLeccion(entry: LeccionEntry): Promise<{ ok: boolean; error?: string }> {
  const leccion = String(entry.leccion ?? "").trim();
  if (!leccion) return { ok: false, error: "lección vacía" };
  if (!brainConfigured()) return { ok: false, error: "brain-not-configured" };
  try {
    const sb = getSupabase();
    const { error } = await sb.from("fransua_log").insert({
      kind: "leccion",
      source_row: entry.sourceRow ?? null,
      payload: {
        at: new Date().toISOString(),
        leccion: leccion.slice(0, 500),
        contexto: entry.contexto ? String(entry.contexto).slice(0, 500) : null,
        actor: entry.actor ?? "Fran",
        origen: entry.origen ?? "tool",
      },
    });
    if (error) return { ok: false, error: error.message };
    leccionesCache = null; // invalida la caché para que la lección surta efecto ya
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

let leccionesCache: { texto: string; at: number } | null = null;
const TTL_MS = 90_000;
const MAX_LECCIONES = 60;
const MAX_CARACTERES = 14_000;

/**
 * Días en que se examinó a Fransua con baterías de preguntas (30-07 y 21-12-2026):
 * sus lecciones automáticas salen del examen, no de Fran, y van las últimas. Con el
 * tope anterior de 20 habían dejado fuera TODAS las correcciones de Fran (24-12-2026).
 * Desde entonces una batería se manda con `prueba: true` y no enseña nada.
 */
const DIAS_DE_EXAMEN = new Set(["2026-07-30", "2026-12-21"]);

/**
 * Lecciones que NEGABAN una capacidad que Fransua ya TIENE. Se quedan en
 * Supabase (son histórico: no se borra nada), pero no se inyectan, porque una
 * lección pesa más que la descripción de la herramienta y Fransua volvería a
 * negarse. Caso que lo origina (17-12-2026): tras decirle a Fran que no podía
 * leer la pantalla Alumnos, el extractor guardó «No afirmes ni infieras datos de
 * la pantalla Alumnos… llévalo a esa pantalla». Desde ese día la lee
 * `alumnos_listado`. Se casa por texto normalizado (sin tildes ni mayúsculas).
 */
const LECCIONES_SUPERADAS: RegExp[] = [
  // alumnos_listado (17-12-2026): la pantalla Alumnos sí se lee, con fin de edición y renovado.
  /no afirmes ni infieras datos de la pantalla alumnos/,
  /fin de edicion.{0,40}vive solo en alumnos/,
  /cruces de datos que el crm no soporta \(p\.ej\. alumno/,
  /no existe herramienta para leer la pantalla alumnos/,
  // Conectados después (24-12-2026): WooCommerce, GA4 y consumos se leen con consultar_datos.
  /woocommerce.{0,60}no esta(n)? conectad/,
  /si woocommerce no esta conectado/,
  // La lectura general (17-12-2026) da el desglose que foto_negocio no traía.
  /foto_negocio solo/,
  /no hay herramienta para desglose/,
  /falte una capacidad \(p\.ej\. desglose de pagos/,
  // Las sumas las hace el servidor, nunca el modelo.
  /sumalas manualmente/,
  // Las cuotas las manda el catálogo.
  /cuotas de 325/,
];

const normLeccion = (s: string): string =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ");

/** ¿Esta lección niega algo que Fransua ya puede hacer? (ver LECCIONES_SUPERADAS) */
export function leccionSuperada(leccion: string): boolean {
  const t = normLeccion(leccion);
  return LECCIONES_SUPERADAS.some((re) => re.test(t));
}

/** Bloque de lecciones aprendidas para inyectar en el prompt (cacheado ~90s).
 *  Devuelve "" si no hay lecciones. Dedupe por texto (última gana). */
export async function getLeccionesTexto(): Promise<string> {
  if (leccionesCache && Date.now() - leccionesCache.at < TTL_MS) return leccionesCache.texto;
  if (!brainConfigured()) return "";
  try {
    const lineas = leccionesQueSeAplican(await leerLecciones(400)).map((l) => `- ${l.leccion}`);
    const texto = lineas.length
      ? "=== LECCIONES QUE HAS APRENDIDO (respétalas SIEMPRE; son correcciones de Fran, no las repitas) ===\n" +
        lineas.join("\n")
      : "";
    leccionesCache = { texto, at: Date.now() };
    return texto;
  } catch {
    return "";
  }
}

export interface LeccionGuardada {
  id: string;
  at: string;
  leccion: string;
  contexto: string | null;
  actor: string;
  origen: string;
}

async function leerLecciones(limit: number): Promise<LeccionGuardada[]> {
  const { data, error } = await getSupabase()
    .from("fransua_log")
    .select("id,payload,created_at")
    .eq("kind", "leccion")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? [])
    .filter((r: any) => !r.payload?.borrada && String(r.payload?.leccion ?? "").trim())
    .map((r: any) => ({
      id: String(r.id),
      at: r.payload?.at ?? r.created_at,
      leccion: String(r.payload.leccion).trim(),
      contexto: r.payload?.contexto ?? null,
      actor: r.payload?.actor ?? "Fran",
      origen: r.payload?.origen ?? "auto",
    }));
}

/**
 * Las que Fransua tiene delante al contestar: primero lo que se le enseñó a propósito,
 * después lo deducido de una conversación y al final lo de los exámenes. PURA.
 */
export function leccionesQueSeAplican(todas: LeccionGuardada[]): LeccionGuardada[] {
  const orden = (l: LeccionGuardada) => (l.origen === "tool" ? 0 : DIAS_DE_EXAMEN.has(l.at.slice(0, 10)) ? 2 : 1);
  const vistas = new Set<string>();
  const out: LeccionGuardada[] = [];
  let caracteres = 0;
  for (const l of [...todas].sort((x, y) => orden(x) - orden(y) || y.at.localeCompare(x.at))) {
    const clave = normLeccion(l.leccion);
    if (leccionSuperada(l.leccion) || vistas.has(clave)) continue;
    if (out.length >= MAX_LECCIONES || caracteres + l.leccion.length > MAX_CARACTERES) break;
    vistas.add(clave);
    caracteres += l.leccion.length;
    out.push(l);
  }
  return out;
}

/** Lo aprendido, para verlo y borrarlo. `seAplica` = Fransua la tiene delante al contestar. */
export async function listLecciones(limit = 200): Promise<Array<LeccionGuardada & { seAplica: boolean }>> {
  if (!brainConfigured()) return [];
  const todas = await leerLecciones(400);
  const usadas = new Set(leccionesQueSeAplican(todas).map((l) => l.id));
  return todas.slice(0, limit).map((l) => ({ ...l, seAplica: usadas.has(l.id) }));
}

/** Olvida una lección (o la recupera). La fila se queda marcada: se puede deshacer. */
export async function olvidarLeccion(id: string, actor: string, borrada = true): Promise<{ ok: boolean; error?: string }> {
  const sb = getSupabase();
  const { data, error } = await sb.from("fransua_log").select("payload").eq("kind", "leccion").eq("id", id).maybeSingle();
  if (error) return { ok: false, error: error.message };
  if (!data) return { ok: false, error: "esa lección ya no existe" };
  const { borrada: _b, borradaPor: _p, ...payload } = (data.payload ?? {}) as Record<string, unknown>;
  const nuevo = borrada ? { ...payload, borrada: new Date().toISOString(), borradaPor: actor } : payload;
  const { error: e2 } = await sb.from("fransua_log").update({ payload: nuevo }).eq("kind", "leccion").eq("id", id);
  if (e2) return { ok: false, error: e2.message };
  leccionesCache = null;
  return { ok: true };
}

/**
 * Extrae (y guarda) lecciones de UN intercambio del chat — SOLO si hubo una
 * corrección de Fran, una enseñanza, o Fransua admitió un error. Best-effort:
 * async, cualquier fallo se traga (no debe afectar a la conversación).
 */
export async function extractAndStoreLessons(franMsg: string, fransuaAnswer: string, actor: string): Promise<void> {
  if (!brainConfigured()) return;
  const fran = String(franMsg ?? "").trim();
  const fransua = String(fransuaAnswer ?? "").trim();
  if (!fran || !fransua) return;
  const prompt = [
    "Analiza este intercambio entre Fran (comercial de CSA) y Fransua (su asistente IA).",
    "Extrae SOLO lecciones DURADERAS que Fransua deba recordar para no repetir un fallo o para",
    "servir mejor a Fran. Cuenta como lección SOLO si sale de lo que escribe FRAN: (a) corrige a Fransua",
    "o le dice que se equivocó, (b) le enseña un dato o una regla del negocio, o una preferencia suya.",
    "NO es lección: una pregunta normal, lo que Fransua dice de sí mismo o de sus límites, respuestas",
    "correctas, datos efímeros de un lead concreto, o cosas que ya son obvias. Lo normal es que no haya ninguna.",
    "",
    `FRAN: ${fran.slice(0, 1500)}`,
    `FRANSUA: ${fransua.slice(0, 1500)}`,
    "",
    "Devuelve SOLO un objeto JSON: {\"lecciones\": [\"lección concisa en imperativo, máx 1 frase\", …]}.",
    "Máximo 2 lecciones. Si no hay ninguna lección duradera, devuelve {\"lecciones\": []}.",
    "Escribe cada lección como una REGLA para el futuro (p.ej. \"Verifica con las herramientas antes de",
    "afirmar que un lead está en una lista; no des por buenos cruces de datos sin comprobar\").",
  ].join("\n");
  try {
    const out = await runJson<{ lecciones?: unknown }>(prompt, askModel);
    const lecciones = Array.isArray(out?.lecciones) ? out!.lecciones : [];
    for (const l of lecciones.slice(0, 2)) {
      const txt = String(l ?? "").trim();
      if (txt.length >= 8) await storeLeccion({ leccion: txt, contexto: fran.slice(0, 200), actor, origen: "auto" });
    }
  } catch {
    /* best-effort: si la IA falla, no pasa nada */
  }
}
