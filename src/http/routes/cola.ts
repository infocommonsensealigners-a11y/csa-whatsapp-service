/**
 * COLA DEL DÍA: los hechos de cada chat (GET /chats-hechos) y la redacción de Fransua (POST /cola-redaccion).
 * Token OBLIGATORIO en las dos: solo llega el servidor del dashboard. Ni envían ni guardan nada.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { leerPeticion, redactarCola } from "../../brain/colaFransua";
import { hechosDeChats } from "../../wa/hechos";
import { digitosDeJid } from "../../wa/identidad";
import { getMe, getWaState } from "../../wa/socket";

const esperado = () => (process.env.FRANSUA_INTERNAL_TOKEN ?? "").trim();
const vale = (req: FastifyRequest) => !!esperado() && String(req.headers["x-fransua-token"] ?? "").trim() === esperado();

export function registerColaRoutes(app: FastifyInstance): void {
  app.get("/chats-hechos", async (req, reply) => {
    if (!vale(req)) return reply.status(401).send({ ok: false, error: "token inválido" });
    const seq = Number((req.query as { seq?: string }).seq);
    return { ok: true, estado: getWaState(), movil: digitosDeJid(getMe()?.jid), ...hechosDeChats(seq > 0 ? Math.floor(seq) : null) };
  });

  app.post("/cola-redaccion", async (req, reply) => {
    if (!vale(req)) return reply.status(401).send({ ok: false, error: "token inválido" });
    const p = leerPeticion(req.body);
    if (!p) return reply.status(400).send({ ok: false, error: "falta la lista" });
    try {
      return { ok: true, ...(await redactarCola(p)) };
    } catch (e) {
      console.warn("[cola] sin la redacción de Fransua:", (e as Error).message);
      return reply.status(502).send({ ok: false, error: (e as Error).message });
    }
  });
}
