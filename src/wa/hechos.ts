/**
 * HECHOS DE CADA CONVERSACIÓN (28-12-2026), sin IA: quién habló el último y qué dijo. SOLO LECTURA.
 *
 * La Cola del día del dashboard decía «esperan tu respuesta» según el último análisis de la IA, que
 * puede ir días por detrás del chat. Aquí salen los últimos mensajes tal como están guardados y el
 * dashboard decide con ellos. Con `seq` devuelve solo lo que ha cambiado, así que se puede pedir a cada momento.
 */
import { getDb } from "../db/db";
import { canonicoDe } from "./canonico";
import { esEquipo } from "./equipo";
import { digitosDeJid, esLid } from "./identidad";

const DE_PERSONA = "(c.jid LIKE '%@s.whatsapp.net' OR c.jid LIKE '%@lid')";
const ES_MENSAJE = "(m.stub IS NULL OR m.stub = 'CIPHERTEXT') AND m.revoked = 0 AND m.deleted_for_me = 0";
const DIA_S = 86_400;
export const DIAS_HECHOS = 60;
const POR_CHAT = 14;
const TEXTO_MAX = 320;
/** La marca de «esto lo mandó un robot» se pone justo después de guardar el mensaje: lo reciente se repite. */
const REPASO_S = 180;

export interface MensajeHecho { ts: number; mio: boolean; auto: boolean; tipo: string; texto: string | null }
export interface HechoChat {
  jid: string;
  /** Con «+» y prefijo. null = número oculto. */
  tel: string | null;
  nombre: string | null;
  /** Fila del CRM con la que está enlazado, por si el número está oculto. */
  fila: number | null;
  equipo: boolean;
  /** Del más antiguo al más nuevo. */
  mensajes: MensajeHecho[];
}
export interface HechosWa { seq: number; todo: boolean; chats: HechoChat[] }

export function hechosDeChats(desdeSeq: number | null, ahora = Math.floor(Date.now() / 1000)): HechosWa {
  const db = getDb(), limite = ahora - DIAS_HECHOS * DIA_S;
  const seq = Number(db.prepare("SELECT COALESCE(MAX(rowid), 0) FROM messages").pluck().get());
  const todo = desdeSeq === null || desdeSeq > seq;

  // Una persona puede tener chat `@lid` y chat de teléfono: se juntan por su jid canónico.
  const jidsDe = new Map<string, string[]>(), activos = new Set<string>();
  for (const c of db.prepare(`SELECT c.jid, c.last_message_at AS ult FROM chats c WHERE ${DE_PERSONA} AND c.ignored = 0`).all() as { jid: string; ult: number | null }[]) {
    const canon = canonicoDe(c.jid) || c.jid;
    jidsDe.set(canon, [...(jidsDe.get(canon) ?? []), c.jid]);
    if (todo && (c.ult ?? 0) >= limite) activos.add(canon);
  }
  if (!todo) {
    const tocados = db.prepare("SELECT DISTINCT chat_jid FROM messages WHERE rowid > ?").pluck().all(desdeSeq) as string[];
    const recientes = db.prepare("SELECT jid FROM chats WHERE last_message_at >= ?").pluck().all(ahora - REPASO_S) as string[];
    for (const jid of [...tocados, ...recientes]) { const canon = canonicoDe(jid) || jid; if (jidsDe.has(canon)) activos.add(canon); }
  }

  const hayMarcas = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'campana_marcas'").get();
  const auto = hayMarcas ? "EXISTS (SELECT 1 FROM campana_marcas cm WHERE cm.wa_msg_id = m.id)" : "0";
  const ultimos = db.prepare(
    `SELECT m.id, m.ts, m.from_me AS mio, m.type AS tipo, m.text AS texto, m.stub, ${auto} AS auto
       FROM messages m WHERE m.chat_jid = ? AND m.ts >= ? AND ${ES_MENSAJE} ORDER BY m.ts DESC, m.rowid DESC LIMIT ${POR_CHAT}`
  );
  const nombreDe = db.prepare("SELECT display_name FROM chats WHERE jid = ?").pluck();
  const filaDe = db.prepare("SELECT source_row FROM chat_lead_links WHERE chat_jid = ? AND status = 'active' ORDER BY method = 'manual' DESC, updated_at DESC LIMIT 1").pluck();

  type F = { id: string; ts: number; mio: number; tipo: string; texto: string | null; stub: string | null; auto: number };
  const chats: HechoChat[] = [];
  for (const canon of activos) {
    const digitos = digitosDeJid(canon);
    if (!digitos && !esLid(canon)) continue; // cuentas de sistema de WhatsApp
    const jids = jidsDe.get(canon) ?? [canon], porId = new Map<string, F>();
    for (const j of jids) for (const m of ultimos.all(j, limite) as F[]) if (!porId.has(m.id) || porId.get(m.id)!.stub) porId.set(m.id, m);
    if (!porId.size) continue;
    const primero = <T>(f: (j: string) => T | undefined): T | null => jids.map(f).find((x) => x !== undefined && x !== null && x !== "") ?? null;
    chats.push({
      jid: canon, tel: digitos ? `+${digitos}` : null, nombre: primero((j) => nombreDe.get(j) as string | undefined), fila: primero((j) => filaDe.get(j) as number | undefined), equipo: esEquipo(canon),
      // Vienen del más nuevo al más viejo: se les da la vuelta antes, o los del mismo segundo saldrían al revés.
      mensajes: [...porId.values()].reverse().sort((a, b) => a.ts - b.ts).slice(-POR_CHAT).map((m) => ({ ts: m.ts, mio: m.mio === 1, auto: !!m.auto, tipo: m.stub ? "ilegible" : m.tipo, texto: m.stub ? null : m.texto?.trim().slice(0, TEXTO_MAX) || null })),
    });
  }
  return { seq, todo, chats };
}
