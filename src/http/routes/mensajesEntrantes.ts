/**
 * GET /mensajes-entrantes?desde=<epoch s> — quién ha escrito al WhatsApp desde
 * esa hora y qué ha puesto. SOLO LECTURA: ni envía ni guarda nada.
 *
 * Para qué (pedido de Fafi, 16 y 22-12-2026): el dashboard lo lee cada pocos
 * minutos y apunta en el CRM las entradas que llegan por los botones de las
 * landings. Se lee la TABLA y no los eventos en vivo porque los eventos dejan
 * fuera los números extranjeros, lo que solo entra por Meta y lo que el móvil
 * trae después de volver a vincular.
 *
 * Token OBLIGATORIO, también si falta en el entorno: el proxy del dashboard
 * (/api/whatsapp/*) reenvía cualquier ruta, y sin esto la vería cualquier
 * navegador con sesión. Ese proxy no reenvía `x-fransua-token`, así que solo
 * llega el servidor.
 */
import type { FastifyInstance } from "fastify";
import { getDb } from "../../db/db";
import { canonicoDe } from "../../wa/canonico";
import { esEquipo } from "../../wa/equipo";
import { digitosDeJid, esLid } from "../../wa/identidad";
import { noVacio } from "../../wa/ingestCore";
import { getMe, getWaState } from "../../wa/socket";

/** Tope hacia atrás: pasados 45 días tampoco se rescata ya un «esperando el mensaje…». */
const TOPE_S = 45 * 86_400;

/** Solo conversaciones de persona a persona: deja fuera grupos, estados, difusión e `import:`. */
const DE_PERSONA = "(c.jid LIKE '%@s.whatsapp.net' OR c.jid LIKE '%@lid')";
/** Fuera los de sistema (llamadas perdidas, avisos); un «esperando…» sí es un mensaje suyo. */
const ES_MENSAJE = "(m.stub IS NULL OR m.stub = 'CIPHERTEXT')";

export interface ChatEntrante {
  jid: string;
  /** Con «+» y prefijo. El del propio chat, nunca el de la ficha del CRM enlazada. null = número oculto. */
  telefono: string | null;
  /** El que la persona se puso en WhatsApp; no el de la agenda de Fran. */
  nombre: string | null;
  equipo: boolean;
  /** Último mensaje suyo / nuestro ANTES de «desde» (epoch s). */
  previoEntrante: number | null;
  previoSaliente: number | null;
  entrantes: Array<{ id: string; ts: number; tipo: string; texto: string | null }>;
  /** Horas (epoch s) de los nuestros desde «desde». */
  salientes: number[];
  /**
   * Lo hablado sobre si es paciente, de CUALQUIER fecha y por orden: los mensajes con esa palabra y,
   * tras uno nuestro («¿eres doctor o paciente?»), lo que contestó. «Sii» no dice nada sin la pregunta.
   */
  sobrePaciente: Array<{ ts: number; mio: boolean; texto: string }>;
}

interface FilaMensaje { jid: string; id: string; mio: number; ts: number; tipo: string; texto: string | null; stub: string | null }

/**
 * Nombre de perfil: el que viaja en sus propios mensajes y, si no lo llevan (los
 * del volcado del móvil), el `notify` de la agenda. `display_name` no vale: ahí
 * manda el nombre con el que Fran lo tiene guardado.
 */
function nombreDePerfil(canon: string, jids: string[]): string | null {
  const db = getDb();
  const ultimos = db.prepare(
    "SELECT raw_json FROM messages WHERE chat_jid = ? AND from_me = 0 AND raw_json IS NOT NULL ORDER BY ts DESC LIMIT 5"
  );
  for (const jid of jids) {
    for (const f of ultimos.all(jid) as Array<{ raw_json: string }>) {
      try {
        const m = JSON.parse(f.raw_json) as { pushName?: string | null; nombre?: string | null };
        const n = noVacio(m.pushName) ?? noVacio(m.nombre); // `nombre`: los que guardó la vía de Meta
        if (n) return n;
      } catch {
        /* una fila rara no deja a nadie sin salir */
      }
    }
  }
  const lids = db.prepare("SELECT lid FROM wa_lid_map WHERE pn = ?").pluck().all(canon) as string[];
  const todos = [...new Set([canon, ...jids, ...lids])];
  const agenda = db
    .prepare(`SELECT name, notify FROM wa_contacts WHERE jid IN (${todos.map(() => "?").join(",")})`)
    .all(...todos) as Array<{ name: string | null; notify: string | null }>;
  // Al fundir dos chats, `notify` pudo quedarse con el nombre de la agenda: ese no cuenta.
  const deFran = new Set(agenda.map((a) => noVacio(a.name)));
  return agenda.map((a) => noVacio(a.notify)).find((n) => n && !deFran.has(n)) ?? null;
}

/** Cuánto se espera la respuesta a un mensaje nuestro, y cuántos suyos se miran («Buenas» · «Soy ortodoncista»). */
const RESPUESTA_S = 3 * 86_400;
const RESPUESTAS = 3;

function sobrePaciente(jids: string[]): ChatEntrante["sobrePaciente"] {
  const db = getDb();
  const de = jids.map(() => "?").join(",");
  const vivo = `m.chat_jid IN (${de}) AND ${ES_MENSAJE} AND m.stub IS NULL AND m.revoked = 0 AND m.deleted_for_me = 0 AND m.text IS NOT NULL`;
  type F = { id: string; mio: number; ts: number; texto: string };
  const hallados = db.prepare(`SELECT m.id, m.from_me AS mio, m.ts, m.text AS texto FROM messages m WHERE ${vivo} AND m.text LIKE '%paciente%' ORDER BY m.ts DESC LIMIT 12`).all(...jids) as F[];
  const respuesta = db.prepare(`SELECT m.id, m.from_me AS mio, m.ts, m.text AS texto FROM messages m WHERE ${vivo} AND m.from_me = 0 AND m.ts >= ? AND m.ts <= ? ORDER BY m.ts LIMIT ${RESPUESTAS}`);
  const todos = new Map(hallados.map((f) => [f.id, f]));
  for (const f of hallados) if (f.mio) for (const r of respuesta.all(...jids, f.ts, f.ts + RESPUESTA_S) as F[]) todos.set(r.id, r);
  // En el mismo segundo, primero la pregunta.
  return [...todos.values()].sort((a, b) => a.ts - b.ts || b.mio - a.mio).map((f) => ({ ts: f.ts, mio: f.mio === 1, texto: f.texto.slice(0, 400) }));
}

/** Personas con algún mensaje suyo desde `desde`, una entrada por persona. */
export function chatsConEntrantes(desdePedido: number, ahora = Math.floor(Date.now() / 1000)): ChatEntrante[] {
  const db = getDb();
  const desde = Math.max(Math.floor(desdePedido), ahora - TOPE_S);

  // Una persona puede tener chat `@lid` y chat de teléfono: se juntan por su jid canónico.
  const jidsDe = new Map<string, string[]>();
  const canonDe = new Map<string, string>();
  for (const jid of db.prepare(`SELECT c.jid FROM chats c WHERE ${DE_PERSONA}`).pluck().all() as string[]) {
    const canon = canonicoDe(jid) || jid;
    canonDe.set(jid, canon);
    jidsDe.set(canon, [...(jidsDe.get(canon) ?? []), jid]);
  }

  // CROSS JOIN fija el orden: chat a chat por `idx_messages_chat_ts`. Por fecha a secas recorrería toda la tabla.
  const filas = db
    .prepare(
      `SELECT m.chat_jid AS jid, m.id, m.from_me AS mio, m.ts, m.type AS tipo, m.text AS texto, m.stub
         FROM chats c CROSS JOIN messages m ON m.chat_jid = c.jid AND m.ts >= ?
        WHERE ${DE_PERSONA} AND ${ES_MENSAJE} AND m.revoked = 0 AND m.deleted_for_me = 0`
    )
    .all(desde) as FilaMensaje[];

  const personas = new Map<string, { suyos: Map<string, FilaMensaje>; nuestros: Map<string, number> }>();
  for (const f of filas) {
    const canon = canonDe.get(f.jid) ?? f.jid;
    let p = personas.get(canon);
    if (!p) personas.set(canon, (p = { suyos: new Map(), nuestros: new Map() }));
    if (f.mio) p.nuestros.set(f.id, f.ts);
    // El mismo mensaje en los dos chats: se queda el que se pudo leer.
    else if (!p.suyos.has(f.id) || p.suyos.get(f.id)?.stub) p.suyos.set(f.id, f);
  }

  // Aquí SÍ cuentan los borrados: vaciar el chat en el móvil no convierte a nadie en nuevo.
  const anterior = db
    .prepare(`SELECT m.ts FROM messages m WHERE m.chat_jid = ? AND m.from_me = ? AND m.ts < ? AND ${ES_MENSAJE} ORDER BY m.ts DESC LIMIT 1`)
    .pluck();
  const previo = (jids: string[], mio: 0 | 1): number | null =>
    Math.max(0, ...jids.map((j) => (anterior.get(j, mio, desde) as number | undefined) ?? 0)) || null;

  const out: ChatEntrante[] = [];
  for (const [canon, p] of personas) {
    if (p.suyos.size === 0) continue;
    const digitos = digitosDeJid(canon);
    if (!digitos && !esLid(canon)) continue; // cuentas de sistema de WhatsApp (0@s.whatsapp.net)
    const jids = jidsDe.get(canon) ?? [canon];
    const equipo = esEquipo(canon);
    out.push({
      jid: canon,
      telefono: digitos ? `+${digitos}` : null,
      nombre: nombreDePerfil(canon, jids),
      equipo,
      previoEntrante: previo(jids, 0),
      previoSaliente: previo(jids, 1),
      entrantes: [...p.suyos.values()]
        .sort((a, b) => a.ts - b.ts)
        // En la base un «esperando…» es «other», igual que un sticker: se dice cuál es, porque su texto puede llegar después.
        .map((m) => ({ id: m.id, ts: m.ts, tipo: m.stub ?? m.tipo, texto: m.stub ? null : noVacio(m.texto) })),
      salientes: [...p.nuestros.values()].sort((a, b) => a - b),
      sobrePaciente: equipo ? [] : sobrePaciente(jids),
    });
  }
  return out.sort((a, b) => a.entrantes[0].ts - b.entrantes[0].ts);
}

export function registerMensajesEntrantesRoutes(app: FastifyInstance): void {
  app.get("/mensajes-entrantes", async (req, reply) => {
    const esperado = (process.env.FRANSUA_INTERNAL_TOKEN ?? "").trim();
    const llega = String((req.headers["x-fransua-token"] as string | undefined) ?? "").trim();
    if (!esperado || llega !== esperado) return reply.status(401).send({ ok: false, error: "token inválido" });

    const desde = Number((req.query as { desde?: string }).desde);
    // En milisegundos caería en el futuro y saldría una lista vacía que parece buena.
    if (!(desde > 0) || desde > Date.now() / 1000 + 86_400) {
      return reply.status(400).send({ ok: false, error: "falta «desde», en segundos" });
    }
    return {
      ok: true,
      estado: getWaState(),
      movil: digitosDeJid(getMe()?.jid),
      chats: chatsConEntrantes(desde),
    };
  });
}
