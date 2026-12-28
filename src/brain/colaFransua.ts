/**
 * FRANSUA EN LA COLA DEL DÍA (28-12-2026). La lista, el orden y los hechos los pone el dashboard;
 * aquí solo se redactan. El dashboard comprueba después que no haya nombres, fechas ni cifras que no
 * estén en los hechos, y tira lo que no pase. Sin herramientas y sin leer nada más.
 */
import { comoDato, runJson, suggestModel } from "../ai/agent";

export interface PersonaCola { ref: string; nombre: string; quien: string; que: string; hechos: string[] }
export interface PeticionCola { ahora: string; situacion: string; personas: PersonaCola[]; motivos: string[] }
export interface RedaccionCola { apertura: string; consejos: { ref: string; texto: string }[] }

const TOPE_MS = 90_000;
const corto = (x: unknown, n: number) => String(x ?? "").replace(/\s+/g, " ").trim().slice(0, n);

export function leerPeticion(b: any): PeticionCola | null {
  const personas = (Array.isArray(b?.personas) ? b.personas : []).slice(0, 8).map((p: any): PersonaCola => ({
    ref: corto(p?.ref, 8), nombre: corto(p?.nombre, 60), quien: corto(p?.quien, 80), que: corto(p?.que, 200), hechos: (Array.isArray(p?.hechos) ? p.hechos : []).slice(0, 8).map((h: unknown) => corto(h, 400)),
  })).filter((p: PersonaCola) => p.ref && p.nombre && p.que);
  return personas.length ? { ahora: corto(b?.ahora, 80), situacion: corto(b?.situacion, 300), personas, motivos: (Array.isArray(b?.motivos) ? b.motivos : []).slice(0, 12).map((m: unknown) => corto(m, 160)) } : null;
}

export async function redactarCola(p: PeticionCola): Promise<RedaccionCola> {
  const prompt = [
    "Eres Fransua, el compañero de Fran, comercial de Common Sense Aligners, que vende FORMACIÓN a dentistas.",
    `Ahora es ${p.ahora}. Abajo tienes a quién le toca atender, YA ORDENADO, y lo que consta de cada persona.`,
    "",
    "Escribe:",
    "1. apertura: por quién empezar y por qué, y quién va después. Dos o tres frases, 45 palabras como mucho, sin saludo.",
    "   Nombra solo a las dos primeras personas de la lista, en ese orden. Tutea a Fran.",
    "2. consejos: para cada persona, UNA frase de 25 palabras como mucho que le ayude a hacerlo bien: qué resolver, qué preguntar o qué tono usar,",
    "   sacado de lo que esa persona ha dicho. Si los hechos no dan para un consejo útil, no la incluyas.",
    "",
    "Reglas:",
    "- Usa SOLO lo que pone abajo. Ni un nombre, fecha, hora, día, precio, plazo o cifra que no esté escrito ahí. Si no lo sabes, no lo digas.",
    "- «hoy», «mañana» o un día de la semana dentro de un mensaje se refieren al día en que se escribió, no a hoy: no los repitas.",
    "- No digas cuántas personas hay ni cuántas cosas quedan.",
    "- A quien ya es alumno no se le vende: se le atiende.",
    "- No escribas el mensaje por él ni digas que has hecho nada.",
    "- Ante un enfado, una enfermedad o un pésame, primero la persona.",
    "- Español de España, claro y corriente, sin negritas ni listas.",
    "",
    p.situacion,
    p.motivos.length ? comoDato(`Por qué ha quitado Fran a otras personas de la lista:\n- ${p.motivos.join("\n- ")}`, "motivos") : "",
    comoDato(p.personas.map((x) => `[${x.ref}] ${x.nombre} · ${x.quien}\n  Qué toca: ${x.que}\n  Consta: ${x.hechos.join(" | ")}`).join("\n"), "lista"),
    "",
    'Devuelve SOLO JSON: {"apertura":"…","consejos":[{"ref":"1","texto":"…"}]}',
  ].filter(Boolean).join("\n");
  let reloj: NodeJS.Timeout | undefined;
  const tarde = new Promise<never>((_, no) => { reloj = setTimeout(() => no(new Error("Fransua ha tardado demasiado")), TOPE_MS); });
  try {
    const r = await Promise.race([runJson<{ apertura?: unknown; consejos?: { ref?: unknown; texto?: unknown }[] }>(prompt, process.env.WA_AI_MODEL_ASK ?? suggestModel), tarde]);
    if (!r?.apertura) throw new Error("Fransua no ha devuelto nada que se pueda leer");
    return { apertura: corto(r.apertura, 600), consejos: (Array.isArray(r.consejos) ? r.consejos : []).slice(0, 8).map((c) => ({ ref: corto(c?.ref, 8), texto: corto(c?.texto, 300) })).filter((c) => c.ref && c.texto) };
  } finally {
    clearTimeout(reloj);
  }
}
