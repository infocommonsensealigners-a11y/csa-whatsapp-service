/** HECHOS DE CADA CHAT para la Cola del día (src/wa/hechos.ts), sobre SQLite en memoria. `npm run probar -- hechos` */
import { openDbAt } from "../src/db/db";
openDbAt(":memory:");
import { getDb } from "../src/db/db";
import { hechosDeChats } from "../src/wa/hechos";
import { leerPeticion } from "../src/brain/colaFransua";
import { registrarAutomatico } from "../src/campanas/marcas";

let ko = 0, ok = 0;
const eq = (n: string, a: unknown, b: unknown) => { if (JSON.stringify(a) === JSON.stringify(b)) ok++; else { ko++; console.error(`✗ ${n}: esperado ${JSON.stringify(b)}, real ${JSON.stringify(a)}`); } };
const db = getDb(), T = Math.floor(Date.now() / 1000), DIA = 86_400;
const chat = (jid: string, ult: number, ignorado = 0) => db.prepare("INSERT INTO chats (jid, phone, display_name, last_message_at, ignored, created_at, updated_at) VALUES (?, NULL, 'Ana', ?, ?, ?, ?)").run(jid, ult, ignorado, T, T);
const pon = (jid: string, id: string, mio: number, ts: number, texto: string | null, stub: string | null = null, extra = "") => { db.prepare("INSERT INTO messages (chat_jid, id, from_me, ts, type, text, stub) VALUES (?, ?, ?, ?, 'text', ?, ?)").run(jid, id, mio, ts, texto, stub); if (extra) db.prepare(`UPDATE messages SET ${extra} = 1 WHERE id = ?`).run(id); };
const A = "34611222333@s.whatsapp.net", B = "34622333444@s.whatsapp.net";

chat(A, T - 1000); pon(A, "a1", 1, T - 2000, "Hola"); pon(A, "a2", 0, T - 1000, "¿Cuánto cuesta?");
chat(B, T - 90 * DIA); pon(B, "b1", 0, T - 90 * DIA, "viejo");
chat("34633444555@s.whatsapp.net", T, 1); pon("34633444555@s.whatsapp.net", "c1", 0, T, "ignorado");
chat("120363000000000000@g.us", T); pon("120363000000000000@g.us", "g1", 0, T, "grupo");
const uno = hechosDeChats(null);
eq("solo el chat vivo, de persona y no ignorado", uno.chats.map((c) => c.tel), ["+34611222333"]);
eq("de antiguo a nuevo, con quién habla", uno.chats[0].mensajes.map((m) => [m.mio, m.texto]), [[true, "Hola"], [false, "¿Cuánto cuesta?"]]);
eq("entero la primera vez", uno.todo, true);
eq("sin cambios no devuelve a nadie", hechosDeChats(uno.seq).chats.length, 0);

pon(A, "a3", 1, T, "Un mensaje de robot"); db.prepare("UPDATE chats SET last_message_at = ? WHERE jid = ?").run(T, A); registrarAutomatico(A, "a3", "x", "x");
const dos = hechosDeChats(uno.seq);
eq("solo el que ha cambiado", dos.chats.map((c) => c.tel), ["+34611222333"]);
eq("lo del robot va marcado", dos.chats[0].mensajes.at(-1)?.auto, true);
eq("no es la lista entera", dos.todo, false);
pon(A, "a4", 0, T, null, "CIPHERTEXT"); pon(A, "a5", 0, T, "borrado", null, "revoked"); pon(A, "a6", 0, T, "x".repeat(900));
const tres = hechosDeChats(null).chats[0].mensajes;
eq("el que no se puede leer cuenta, sin texto", tres.some((m) => m.tipo === "ilegible" && m.texto === null), true);
eq("los borrados no", tres.some((m) => m.texto === "borrado"), false);
eq("los largos se recortan", tres.at(-1)?.texto?.length, 320);
eq("si la base es otra, entera", hechosDeChats(999_999).todo, true);
eq("sin gente no se redacta", leerPeticion({ personas: [] }), null);
eq("como mucho ocho", leerPeticion({ personas: Array.from({ length: 20 }, (_, i) => ({ ref: `${i}`, nombre: "Ana", que: "algo" })) })?.personas.length, 8);
console.log(`${ok} bien, ${ko} mal`);
process.exit(ko ? 1 : 0);
