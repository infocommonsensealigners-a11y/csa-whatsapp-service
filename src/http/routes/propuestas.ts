/**
 * GET /propuestas-enviadas?desde=<epoch s> — SOLO LECTURA: qué documentos «Propuesta…» se han
 * mandado, a qué teléfono y cuándo. Es el día cero del seguimiento de propuestas del dashboard.
 *
 * El nombre y el teléfono salen de los mismos sitios que en `programa.ts` (raw_json y @lid).
 * Fuera las de renovación y las de colaboración: no son una propuesta de compra a un lead.
 */
import type { FastifyInstance } from "fastify";
import { getDb } from "../../db/db";

const llano = (t: string): string => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

export function esPropuesta(nombre: string): boolean {
  const t = llano(nombre).trim();
  return t.startsWith("propuesta") && !/renovaci|colaboraci|reserva|factura/.test(t);
}

export function registerPropuestasRoutes(app: FastifyInstance): void {
  app.get("/propuestas-enviadas", async (req, reply) => {
    const espera = (process.env.FRANSUA_INTERNAL_TOKEN ?? "").trim(), llega = String((req.headers["x-fransua-token"] as string | undefined) ?? "").trim();
    if (!espera || llega !== espera) return reply.code(401).send({ ok: false, error: "token inválido" });
    const desde = Math.max(0, Math.floor(Number((req.query as { desde?: string }).desde) || 0));
    const filas = getDb()
      .prepare(
        `SELECT COALESCE(NULLIF(c.phone,''), lm.phone, l.phone_snapshot, ld.phone) AS phone,
                COALESCE(
                  NULLIF(TRIM(m.text), ''),
                  NULLIF(TRIM(json_extract(m.raw_json, '$.message.documentMessage.fileName')), ''),
                  NULLIF(TRIM(json_extract(m.raw_json, '$.message.documentMessage.title')), ''),
                  NULLIF(TRIM(json_extract(m.raw_json, '$.message.documentWithCaptionMessage.message.documentMessage.fileName')), ''),
                  NULLIF(TRIM(json_extract(m.raw_json, '$.message.ephemeralMessage.message.documentMessage.fileName')), '')
                ) AS nombre,
                json_extract(m.raw_json, '$.message.documentWithCaptionMessage.message.documentMessage.fileName') AS fichero,
                m.ts
           FROM messages m
           JOIN chats c ON c.jid = m.chat_jid
           LEFT JOIN chat_lead_links l ON l.chat_jid = m.chat_jid AND l.status = 'active'
           LEFT JOIN wa_lid_map lm ON lm.lid = c.jid
           LEFT JOIN lead_directory ld ON ld.source_row = l.source_row
          WHERE m.type = 'document' AND m.from_me = 1 AND m.ts >= ?
          ORDER BY m.ts ASC`
      )
      .all(desde) as { phone: string | null; nombre: string | null; fichero: string | null; ts: number }[];
    const items = filas.flatMap((f) => {
      // Con un texto debajo del documento, `text` es ese texto: el nombre está en el fichero.
      const nombre = [f.nombre, f.fichero].find((n) => !!n && esPropuesta(n));
      return nombre && f.phone ? [{ phone: f.phone, nombre: nombre.trim().slice(0, 160), ts: f.ts }] : [];
    });
    return { ok: true, items };
  });
}
