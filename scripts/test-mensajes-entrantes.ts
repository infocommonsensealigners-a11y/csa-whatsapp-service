/**
 * GET /mensajes-entrantes, contra la base REAL del servicio en una carpeta temporal.
 *
 *   npx tsx scripts/test-mensajes-entrantes.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import type { ChatEntrante } from "../src/http/routes/mensajesEntrantes";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "entrantes-"));
process.env.WA_DATA_DIR = dir;

let fallos = 0;
let oks = 0;
function ok(cond: unknown, que: string): void {
  if (cond) oks++;
  else {
    fallos++;
    console.error("✗", que);
  }
}
function igual(real: unknown, esperado: unknown, que: string): void {
  const a = JSON.stringify(real);
  const b = JSON.stringify(esperado);
  ok(a === b, `${que}\n    real:     ${a}\n    esperado: ${b}`);
}

const PN = "@s.whatsapp.net";

async function main(): Promise<void> {
  const { openDb, getDb } = await import("../src/db/db");
  openDb();
  const { ingestMessages, applyContactNames } = await import("../src/wa/ingestCore");
  const { ingestarDesdeMeta } = await import("../src/wa/metaIngest");
  const { marcarEquipo } = await import("../src/wa/equipo");
  const { registerMensajesEntrantesRoutes } = await import("../src/http/routes/mensajesEntrantes");
  const db = getDb();
  const app = Fastify();
  registerMensajesEntrantesRoutes(app);

  const ahora = Math.floor(Date.now() / 1000);
  const DIA = 86_400;
  const desde = ahora - 2 * DIA;

  const chat = (jid: string, nombre: string | null = null) =>
    db.prepare(`INSERT OR IGNORE INTO chats(jid, phone, display_name, created_at, updated_at) VALUES (?,NULL,?,?,?)`).run(jid, nombre, ahora, ahora);
  /** Fila a pelo, para lo que la ingesta ya no deja crear (gemelos sin fundir). */
  const fila = (jid: string, id: string, ts: number, x: { mio?: boolean; texto?: string; tipo?: string; stub?: string; revoked?: number; borrado?: number } = {}) => {
    chat(jid);
    db.prepare(
      `INSERT INTO messages(chat_jid,id,from_me,ts,type,text,raw_json,stub,revoked,deleted_for_me) VALUES (?,?,?,?,?,?,'{}',?,?,?)`
    ).run(jid, id, x.mio ? 1 : 0, ts, x.tipo ?? (x.stub ? "other" : "text"), x.texto ?? null, x.stub ?? null, x.revoked ?? 0, x.borrado ?? 0);
  };
  const baileys = (remoteJid: string, id: string, ts: number, texto: string, x: { fromMe?: boolean; pushName?: string } = {}) =>
    ingestMessages(
      [{ key: { remoteJid, fromMe: x.fromMe ?? false, id }, messageTimestamp: ts, pushName: x.pushName, message: { conversation: texto } } as never],
      { modo: "notify", now: ahora }
    );

  // 1) Una persona normal: lo de antes no sale como mensaje, pero dice cuándo escribió la última vez.
  baileys(`34600111222${PN}`, "A0", ahora - 40 * DIA, "hola", { pushName: "Lucía" });
  baileys(`34600111222${PN}`, "A1", ahora - 30 * DIA, "te cuento", { fromMe: true });
  baileys(`34600111222${PN}`, "A3", ahora - 100, "¿seguís ahí?", { pushName: "Lucía Ortega" });
  baileys(`34600111222${PN}`, "A2", ahora - 200, "Hola (Ref. B2604375)", { pushName: "Lucía Ortega" });
  baileys(`34600111222${PN}`, "A4", ahora - 50, "Sí, dime", { fromMe: true });
  // Fran la tiene guardada con otro nombre: no es el que tiene que salir.
  applyContactNames([{ id: `34600111222${PN}`, name: "Lucía NO LLAMAR" }], true);
  // Y su ficha del CRM, enlazada por nombre, con otro teléfono: tampoco.
  db.prepare(
    `INSERT INTO chat_lead_links(chat_jid,source_row,phone_snapshot,lead_name_snapshot,method,status,created_at,updated_at) VALUES (?,?,?,?,'auto','active',?,?)`
  ).run(`34600111222${PN}`, 10, "699999999", "Lucía", ahora, ahora);

  // 2) Gemelos SIN fundir: el mismo mensaje en los dos chats, uno sin descifrar.
  fila("88000000000001@lid", "G1", ahora - 300, { stub: "CIPHERTEXT" });
  fila(`34600222333${PN}`, "G1", ahora - 300, { texto: "Quiero información" });
  fila("88000000000001@lid", "G2", ahora - 250, { texto: "de la estancia" });
  fila(`34600222333${PN}`, "G3", ahora - 240, { mio: true, texto: "Claro" });
  fila("88000000000001@lid", "G3", ahora - 240, { mio: true, texto: "Claro" });
  fila("88000000000001@lid", "G0", ahora - 20 * DIA, { texto: "viejo por el oculto" });
  db.prepare(`INSERT INTO wa_lid_map(lid,pn,phone,created_at) VALUES (?,?,?,?)`).run("88000000000001@lid", `34600222333${PN}`, "600222333", ahora);

  // 3) @lid sin teléfono conocido, y sin nombre de perfil: solo el que le puso Fran.
  fila("88000000000002@lid", "L1", ahora - 400, { texto: "buenas" });
  applyContactNames([{ id: "88000000000002@lid", name: "Doctor de Murcia" }], true);

  // 4) Extranjero, que entra solo por Meta.
  ingestarDesdeMeta([{ wamid: "M1", telefono: "5215512345678", fromMe: false, ts: ahora - 350, tipo: "text", texto: "Info MARPE", nombre: "Dr. Ruiz" }], ahora);

  // 5) Sin descifrar, y un audio.
  fila(`34600333444${PN}`, "C1", ahora - 500, { stub: "CIPHERTEXT" });
  fila(`34600333444${PN}`, "C2", ahora - 490, { tipo: "audio" });

  // 6) Lo que NO sale: grupo, estado, importado, solo nuestros, borrados, de sistema y la cuenta de WhatsApp.
  baileys("120363000000000001@g.us", "X1", ahora - 60, "hola grupo", { pushName: "Uno" });
  fila("status@broadcast", "X2", ahora - 60, { texto: "estado" });
  fila("import:ana-perez", "X3", ahora - 60, { texto: "importado" });
  baileys(`34600444555${PN}`, "X4", ahora - 60, "campaña", { fromMe: true });
  fila(`34600555666${PN}`, "X5", ahora - 60, { texto: "me arrepentí", revoked: 1 });
  fila(`34600555666${PN}`, "X6", ahora - 60, { texto: "borrado en el móvil", borrado: 1 });
  fila(`34600555666${PN}`, "X7", ahora - 60, { stub: "CALL_MISSED_VOICE" });
  fila(`0${PN}`, "X8", ahora - 60, { texto: "novedades de WhatsApp" });

  // 7) Del equipo; con el chat vaciado en el móvil lo de antes sigue contando.
  fila(`34600666777${PN}`, "E0", ahora - 10 * DIA, { texto: "antes", borrado: 1 });
  fila(`34600666777${PN}`, "E1", ahora - 30, { texto: "prueba" });
  marcarEquipo(`34600666777${PN}`, true, "test");

  // 8) Más viejo que el tope de 45 días.
  fila(`34600777888${PN}`, "V1", ahora - 50 * DIA, { texto: "de hace mucho" });

  // --- token: sin configurar no se abre a nadie ---
  const pedir = (d: string | number, token?: string) =>
    app.inject({ url: `/mensajes-entrantes?desde=${d}`, headers: token === undefined ? {} : { "x-fransua-token": token } });
  delete process.env.FRANSUA_INTERNAL_TOKEN;
  ok((await pedir(desde)).statusCode === 401, "sin token configurado → 401");
  ok((await pedir(desde, "")).statusCode === 401, "sin token configurado y cabecera vacía → 401");
  process.env.FRANSUA_INTERNAL_TOKEN = "prueba";
  ok((await pedir(desde)).statusCode === 401, "sin cabecera → 401");
  ok((await pedir(desde, "otro")).statusCode === 401, "token equivocado → 401");
  ok((await pedir("", "prueba")).statusCode === 400, "sin «desde» → 400");
  ok((await pedir(desde * 1000, "prueba")).statusCode === 400, "«desde» en milisegundos → 400");

  const res = await pedir(desde, "prueba");
  ok(res.statusCode === 200, "con token → 200");
  const j = res.json() as { ok: boolean; estado: string; movil: string | null; chats: ChatEntrante[] };
  igual(Object.keys(j), ["ok", "estado", "movil", "chats"], "forma de la respuesta");
  ok(j.ok && j.estado === "connecting" && j.movil === null, "sin sesión: estado y móvil nulo");
  const de = (jid: string) => j.chats.filter((c) => c.jid === jid);

  igual(
    de(`34600111222${PN}`),
    [{
      jid: `34600111222${PN}`, telefono: "+34600111222", nombre: "Lucía Ortega", equipo: false,
      previoEntrante: ahora - 40 * DIA, previoSaliente: ahora - 30 * DIA,
      entrantes: [
        { id: "A2", ts: ahora - 200, tipo: "text", texto: "Hola (Ref. B2604375)" },
        { id: "A3", ts: ahora - 100, tipo: "text", texto: "¿seguís ahí?" },
      ],
      salientes: [ahora - 50],
      sobrePaciente: [],
    }],
    "persona normal: por hora, con su nombre de perfil y su teléfono"
  );
  igual(
    de(`34600222333${PN}`),
    [{
      jid: `34600222333${PN}`, telefono: "+34600222333", nombre: null, equipo: false,
      previoEntrante: ahora - 20 * DIA, previoSaliente: null,
      entrantes: [
        { id: "G1", ts: ahora - 300, tipo: "text", texto: "Quiero información" },
        { id: "G2", ts: ahora - 250, tipo: "text", texto: "de la estancia" },
      ],
      salientes: [ahora - 240],
      sobrePaciente: [],
    }],
    "gemelos: una entrada, sin repetir y con el que se pudo leer"
  );
  ok(de("88000000000001@lid").length === 0, "el @lid del gemelo no sale aparte");
  const lid = de("88000000000002@lid")[0];
  ok(lid && lid.telefono === null && lid.nombre === null, "@lid sin teléfono: null, y sin el nombre de la agenda");
  const mx = de(`5215512345678${PN}`)[0];
  ok(mx?.telefono === "+5215512345678" && mx.nombre === "Dr. Ruiz", "extranjero por Meta, con prefijo y nombre de perfil");
  igual(
    de(`34600333444${PN}`)[0]?.entrantes,
    [{ id: "C1", ts: ahora - 500, tipo: "CIPHERTEXT", texto: null }, { id: "C2", ts: ahora - 490, tipo: "audio", texto: null }],
    "sin descifrar: sin texto y se distingue"
  );
  ok(!j.chats.some((c) => /@g\.us|broadcast|^import:|^0@/.test(c.jid)), "ni grupos, ni estados, ni importados, ni WhatsApp");
  ok(de(`34600444555${PN}`).length === 0, "si solo hemos escrito nosotros, no sale");
  ok(de(`34600555666${PN}`).length === 0, "borrados y de sistema no cuentan");
  const eq = de(`34600666777${PN}`)[0];
  ok(eq?.equipo === true && eq.previoEntrante === ahora - 10 * DIA, "equipo marcado, y vaciar el chat no lo hace nuevo");
  ok(j.chats.length === 6, `seis personas (salen ${j.chats.length})`);

  // Tope de 45 días: pedir desde el principio de los tiempos no lo salta.
  const todo = ((await pedir(1, "prueba")).json() as { chats: ChatEntrante[] }).chats;
  ok(!todo.some((c) => c.jid === `34600777888${PN}`), "lo de hace 50 días no sale ni pidiéndolo");
  const lucia = todo.find((c) => c.jid === `34600111222${PN}`);
  ok(lucia?.entrantes.length === 3 && lucia.previoEntrante === null, "con 45 días, lo de hace 40 entra en la lista");

  // Lo hablado sobre si es paciente, aunque sea de hace meses y la respuesta no lleve la palabra.
  const P = `34600999111${PN}`;
  fila(P, "P1", ahora - 130 * DIA, { mio: true, texto: "Eres Doctor o paciente?" });
  fila(P, "P2", ahora - 130 * DIA + 5, { texto: "Buenas" });
  fila(P, "P3", ahora - 130 * DIA + 9, { texto: "Soy ortodoncista" });
  fila(P, "P4", ahora - 100 * DIA, { texto: "de otra cosa" });
  fila(P, "P5", ahora - 15, { texto: "Hola, quiero información" });
  const pac = ((await pedir(desde, "prueba")).json() as { chats: ChatEntrante[] }).chats.find((c) => c.jid === P);
  igual(pac?.sobrePaciente, [
    { ts: ahora - 130 * DIA, mio: true, texto: "Eres Doctor o paciente?" },
    { ts: ahora - 130 * DIA + 5, mio: false, texto: "Buenas" },
    { ts: ahora - 130 * DIA + 9, mio: false, texto: "Soy ortodoncista" },
  ], "la pregunta de hace meses, con lo que contestó y nada más");

  // El nombre de quien solo tiene mensajes del volcado (sin nombre dentro) sale de la agenda, si es el suyo.
  fila(`34600888999${PN}`, "N1", ahora - 20, { texto: "hola" });
  applyContactNames([{ id: "88000000000009@lid", notify: "Marta V.", phoneNumber: `34600888999${PN}` } as never], false);
  const marta = ((await pedir(desde, "prueba")).json() as { chats: ChatEntrante[] }).chats.find((c) => c.jid === `34600888999${PN}`);
  ok(marta?.nombre === "Marta V.", "nombre de perfil desde la agenda, aunque venga por su @lid");

  await app.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(fallos ? `✗ ${fallos} fallos, ${oks} OK` : `✓ mensajes-entrantes: ${oks} OK`);
  process.exit(fallos ? 1 : 0);
}
void main();
