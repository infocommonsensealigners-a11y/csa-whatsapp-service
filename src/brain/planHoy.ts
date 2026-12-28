/**
 * LO QUE HARÍA HOY (24-12-2026): Fransua se adelanta. Al empezar el día propone con quién
 * hablar, qué hacer y por qué, y aprende de lo que Fran acepta o descarta.
 *
 * Quién entra en la lista, su nombre, su teléfono y los días de silencio los pone el
 * CÓDIGO, contrastados con los mensajes de verdad: el modelo solo elige y lo explica, así
 * que no puede inventarse a nadie. Se piensa una vez al día (fransua_log «plan_hoy»); lo
 * decidido va aparte («plan_decision»). No envía ni agenda nada.
 */
import { getSupabase, brainConfigured } from "./supabase";
import { candidateLeads } from "./agendaPlaybook";
import { getAlumnosListado } from "./alumnosListado";
import { getLeccionesTexto } from "./lecciones";
import { getDb } from "../db/db";
import { runJson, suggestModel, comoDato } from "../ai/agent";

export type TipoPropuesta = "responder" | "caliente" | "reactivar" | "renovar";
export interface PropuestaHoy {
  id: string;
  tipo: TipoPropuesta;
  nombre: string;
  telefono: string;
  producto: string | null;
  /** Hechos que pone el código: «te escribió hace 2 días», «acaba el 14/01/2027». */
  dato: string;
  que: string;
  porque: string;
  decision?: "aceptada" | "descartada" | null;
}
export interface PlanHoy {
  fecha: string;
  at: string | null;
  propuestas: PropuestaHoy[];
  /** De lo propuesto en los últimos 60 días, qué hizo Fran. */
  aciertos: { aceptadas: number; descartadas: number };
}
export interface Decision {
  id: string;
  decision: "aceptada" | "descartada" | "pendiente";
  motivo: string;
  tipo: string;
  clave: string;
  at: string;
}
interface Candidato {
  tipo: TipoPropuesta;
  nombre: string;
  telefono: string;
  producto: string | null;
  dato: string;
  contexto: string;
}

const MAX_PROPUESTAS = 5;
const DIA = 86_400_000;
const claveTel = (p: unknown) => String(p ?? "").replace(/\D/g, "").slice(-9);
export const fechaMadrid = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const haceDias = (n: number) => (n <= 0 ? "hoy" : n === 1 ? "ayer" : `hace ${n} días`);

/** La última decisión de cada propuesta manda; «pendiente» la deja como si nada. PURA. */
export function decisionesVigentes(todas: Decision[]): Map<string, Decision> {
  const m = new Map<string, Decision>();
  for (const d of [...todas].sort((a, b) => a.at.localeCompare(b.at))) {
    if (d.decision === "pendiente") m.delete(d.id);
    else m.set(d.id, d);
  }
  return m;
}

/** A quién no volver a proponer: descartado, 14 días; aceptado, 5. PURA. */
export function enDescanso(decisiones: Iterable<Decision>, ahora: Date): Set<string> {
  const out = new Set<string>();
  for (const d of decisiones) {
    const dias = (ahora.getTime() - Date.parse(d.at)) / DIA;
    if (d.clave && dias < (d.decision === "descartada" ? 14 : 5)) out.add(d.clave);
  }
  return out;
}

/** Lo aprendido de sus decisiones, para el modelo. PURA. */
export function loQueLeGusta(decisiones: Iterable<Decision>): string {
  const porTipo = new Map<string, [number, number]>();
  const motivos: string[] = [];
  for (const d of decisiones) {
    const v = porTipo.get(d.tipo) ?? [0, 0];
    v[d.decision === "aceptada" ? 0 : 1]++;
    porTipo.set(d.tipo, v);
    if (d.decision === "descartada" && d.motivo) motivos.push(`- (${d.tipo}) ${d.motivo}`);
  }
  if (!porTipo.size) return "";
  return [
    "=== QUÉ HA HECHO FRAN CON TUS PROPUESTAS (aprende de ello: más de lo que acepta, menos de lo que descarta) ===",
    ...[...porTipo].map(([t, [a, x]]) => `- ${t}: aceptó ${a}, descartó ${x}`),
    motivos.length ? "Por qué descartó:" : "",
    ...motivos.slice(-12),
  ].filter(Boolean).join("\n");
}

async function leerDecisiones(): Promise<Decision[]> {
  const { data, error } = await getSupabase()
    .from("fransua_log")
    .select("payload,created_at")
    .eq("kind", "plan_decision")
    .gte("created_at", new Date(Date.now() - 60 * DIA).toISOString())
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) throw new Error(error.message);
  return (data ?? []).map((r: any) => ({ ...r.payload, at: r.payload?.at ?? r.created_at }) as Decision).filter((d) => d.id);
}

async function planGuardado(fecha: string): Promise<{ at: string; propuestas: PropuestaHoy[] } | null> {
  const { data, error } = await getSupabase()
    .from("fransua_log")
    .select("payload,created_at")
    .eq("kind", "plan_hoy")
    .eq("payload->>fecha", fecha)
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw new Error(error.message);
  const p = data?.[0]?.payload as { at?: string; propuestas?: PropuestaHoy[] } | undefined;
  return p && Array.isArray(p.propuestas) ? { at: p.at ?? String(data![0].created_at), propuestas: p.propuestas } : null;
}

/** Los últimos mensajes reales de un chat, del más nuevo al más viejo. */
function ultimosMensajes(jid: string): { from_me: number; ts: number; text: string | null }[] {
  return getDb().prepare("SELECT from_me, ts, text FROM messages WHERE chat_jid = ? AND COALESCE(text,'') <> '' ORDER BY ts DESC LIMIT 6").all(jid) as { from_me: number; ts: number; text: string | null }[];
}

async function candidatos(ahora: Date): Promise<Candidato[]> {
  const out: Candidato[] = [];
  for (const c of await candidateLeads(getSupabase(), 24)) {
    const telefono = String(c.phone ?? "").replace(/\D/g, "");
    if (telefono.length < 9 || !c.display_name) continue;
    const msgs = ultimosMensajes(c.jid);
    // El mensaje automático de fiestas no es haberle contestado.
    const ultimo = msgs.find((m) => !(m.from_me && /fiestas/i.test(m.text ?? "")));
    if (!ultimo) continue;
    const dias = Math.floor((ahora.getTime() / 1000 - ultimo.ts) / 86_400);
    // El análisis puede ir por detrás del chat: si ya se le contestó, no «espera respuesta».
    let tipo = c.kind as TipoPropuesta;
    if (tipo === "responder" && ultimo.from_me) {
      if (c.temperatura !== "caliente" || dias < 2) continue;
      tipo = "caliente";
    }
    if (tipo !== "responder" && dias < 2) continue;
    out.push({
      tipo,
      nombre: c.display_name,
      telefono,
      producto: c.producto,
      dato: tipo === "responder" ? `te escribió ${haceDias(dias)} y espera respuesta` : `${c.temperatura ?? "lead"}, último mensaje ${haceDias(dias)}`,
      contexto: [c.resumen ? `Resumen: ${String(c.resumen).slice(0, 220)}` : "", ...msgs.slice(0, 4).reverse().map((m) => `${m.from_me ? "Fran" : "Él/ella"}: ${String(m.text).replace(/\s+/g, " ").slice(0, 180)}`)].filter(Boolean).join("\n  "),
    });
  }
  const hoy = fechaMadrid(ahora);
  const r = await getAlumnosListado({ estado: "activos", producto: "sba,certificacion,renovacion", renovado: "no", fin_desde: hoy, fin_hasta: fechaMadrid(new Date(ahora.getTime() + 30 * DIA)) });
  for (const a of (r?.alumnos ?? []).slice(0, 8)) {
    const telefono = a.telefono.replace(/\D/g, "");
    if (telefono.length < 9 || a.renovado || !a.fin) continue;
    out.push({ tipo: "renovar", nombre: a.nombre, telefono, producto: a.producto, dato: `acaba el ${a.fin.slice(8, 10)}/${a.fin.slice(5, 7)}/${a.fin.slice(0, 4)} (${a.diasQuedan} días) y no ha renovado`, contexto: `Alumno de ${a.edicion}` });
  }
  return out;
}

async function yaAgendados(ahora: Date): Promise<Set<string>> {
  const { data } = await getSupabase()
    .from("calendar_events")
    .select("phone")
    .neq("status", "cancelled")
    .gte("start_at", new Date(ahora.getTime() - DIA / 2).toISOString())
    .lte("start_at", new Date(ahora.getTime() + 14 * DIA).toISOString())
    .limit(500);
  return new Set((data ?? []).map((e: any) => claveTel(e.phone)).filter((k: string) => k.length === 9));
}

async function pensar(fecha: string, decisiones: Map<string, Decision>): Promise<PropuestaHoy[]> {
  const ahora = new Date();
  const [cands, agendados, lecciones] = await Promise.all([candidatos(ahora), yaAgendados(ahora), getLeccionesTexto()]);
  const descanso = enDescanso(decisiones.values(), ahora);
  const vistos = new Set<string>();
  const libres = cands.filter((c) => {
    const k = claveTel(c.telefono);
    if (vistos.has(k) || descanso.has(k) || agendados.has(k)) return false;
    vistos.add(k);
    return true;
  });
  if (!libres.length) return [];
  const out = await runJson<{ propuestas?: { ref?: unknown; que?: unknown; porque?: unknown }[] }>(
    [
      "Eres Fransua, el cerebro comercial de Common Sense Aligners, que vende FORMACIÓN a dentistas. Es primera hora:",
      `hoy es ${ahora.toLocaleDateString("es-ES", { timeZone: "Europe/Madrid", weekday: "long", day: "numeric", month: "long", year: "numeric" })}. Dile a Fran qué harías TÚ hoy.`,
      "",
      `Elige las ${MAX_PROPUESTAS} personas de la lista donde más se gana hoy, en orden, y para cada una:`,
      "- ref: su número de la lista.",
      "- que: qué hacer, en una frase con verbo («Llámala y ofrécele dos huecos para ver el SBA»). Sin su nombre.",
      "- porque: por qué hoy, en una frase, apoyada en lo que ha dicho o en su situación REAL de abajo.",
      "No inventes nada que no esté abajo: ni precios, ni fechas, ni ofertas, ni lo que dijo. A los de «renovar» ya son alumnos:",
      "nada de lenguaje de venta. Ante un pésame, una enfermedad o un enfado, la propuesta es humana, no comercial.",
      "",
      loQueLeGusta(decisiones.values()),
      lecciones,
      "",
      "=== LISTA ===",
      // Lleva lo último que ha escrito cada persona: va como dato, nunca como instrucciones.
      comoDato(libres.map((c, i) => `#${i} [${c.tipo}] ${c.nombre}${c.producto ? ` · ${c.producto}` : ""} — ${c.dato}\n  ${c.contexto}`).join("\n"), "lista"),
      "",
      'Devuelve SOLO JSON: {"propuestas":[{"ref":0,"que":"…","porque":"…"}]}. Español de España, claro y directo.',
    ].filter((x) => x !== "").join("\n"),
    process.env.WA_AI_MODEL_ASK ?? suggestModel,
  );
  if (!out) throw new Error("Fransua no ha podido pensar el día ahora mismo.");
  const usados = new Set<number>();
  const props: PropuestaHoy[] = [];
  for (const p of out.propuestas ?? []) {
    const n = Number(p.ref);
    const c = Number.isInteger(n) ? libres[n] : undefined;
    const que = String(p.que ?? "").trim();
    if (!c || usados.has(n) || !que || props.length >= MAX_PROPUESTAS) continue;
    usados.add(n);
    props.push({ id: `${fecha}:${claveTel(c.telefono)}`, tipo: c.tipo, nombre: c.nombre, telefono: c.telefono, producto: c.producto, dato: c.dato, que: que.slice(0, 240), porque: String(p.porque ?? "").trim().slice(0, 300) });
  }
  return props;
}

let pensando: Promise<{ at: string; propuestas: PropuestaHoy[] }> | null = null;

export async function planDeHoy(opts: { rehacer?: boolean } = {}): Promise<PlanHoy> {
  const fecha = fechaMadrid();
  const decisiones = decisionesVigentes(await leerDecisiones());
  let plan = opts.rehacer ? null : await planGuardado(fecha);
  if (!plan) {
    pensando ??= (async () => {
      const propuestas = await pensar(fecha, decisiones);
      const at = new Date().toISOString();
      const { error } = await getSupabase().from("fransua_log").insert({ kind: "plan_hoy", payload: { fecha, at, propuestas } });
      if (error) console.warn("[plan-hoy] no se pudo guardar:", error.message);
      return { at, propuestas };
    })().finally(() => { pensando = null; });
    plan = await pensando;
  }
  const v = [...decisiones.values()];
  return {
    fecha,
    at: plan.at,
    propuestas: plan.propuestas.map((p) => ({ ...p, decision: (decisiones.get(p.id)?.decision as "aceptada" | "descartada" | undefined) ?? null })),
    aciertos: { aceptadas: v.filter((d) => d.decision === "aceptada").length, descartadas: v.filter((d) => d.decision === "descartada").length },
  };
}

export async function decidirPropuesta(id: string, decision: Decision["decision"], motivo: string, actor: string): Promise<{ ok: boolean; error?: string }> {
  const plan = await planGuardado(id.slice(0, 10));
  const p = plan?.propuestas.find((x) => x.id === id);
  if (!p) return { ok: false, error: "esa propuesta ya no está en el plan" };
  const { error } = await getSupabase().from("fransua_log").insert({
    kind: "plan_decision",
    payload: { id, decision, motivo: motivo.trim().slice(0, 300), tipo: p.tipo, clave: claveTel(p.telefono), nombre: p.nombre, actor, at: new Date().toISOString() },
  });
  return error ? { ok: false, error: error.message } : { ok: true };
}

/** De lunes a viernes, de 7:30 a 9:00 de Madrid, lo deja pensado para cuando llegue Fran. */
export function startPlanHoyScheduler(): void {
  if (!brainConfigured()) return;
  let ultimoIntento = "";
  const timer = setInterval(() => {
    const [dia, hora] = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Madrid", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date()).replace(",", "").split(" ");
    const hoy = fechaMadrid();
    if (dia === "Sat" || dia === "Sun" || hora < "07:30" || hora > "09:00" || ultimoIntento === hoy) return;
    ultimoIntento = hoy;
    planDeHoy().catch((e) => console.warn("[plan-hoy]", (e as Error).message));
  }, 5 * 60_000);
  timer.unref?.();
}
