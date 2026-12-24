/**
 * Pruebas PURAS del cerebro de Fransua (24-12-2026): qué lecciones aplica, qué aprende de lo
 * que Fran acepta o descarta, y que nada se crea en la agenda sin el visto bueno.
 */
import assert from "node:assert/strict";
import { leccionesQueSeAplican, type LeccionGuardada } from "../src/brain/lecciones";
import { decisionesVigentes, enDescanso, loQueLeGusta, type Decision } from "../src/brain/planHoy";
import { ejecutarAccion } from "../src/ai/agentTools";

const L = (id: string, at: string, origen: string, leccion: string): LeccionGuardada => ({ id, at: at + "T10:00:00Z", origen, leccion, contexto: null, actor: "x" });

const examen = Array.from({ length: 80 }, (_, i) => L("e" + i, "2026-12-21", "auto", `Lección de examen número ${i} con texto`));
const apl = leccionesQueSeAplican([...examen, L("fran", "2026-11-24", "tool", "Pop Up Publi SBA es siempre SBA"), L("auto", "2026-10-27", "auto", "Pregunta qué hacer con un copy"), L("woo", "2026-12-21", "auto", "WooCommerce no está conectado (faltan claves)")]);
assert.equal(apl[0].id, "fran", "lo que Fran enseñó va primero");
assert.equal(apl[1].id, "auto", "después lo de las conversaciones");
assert.ok(apl.length <= 60 && apl.every((l) => l.id !== "woo"), "tope, y sin las superadas");
assert.equal(leccionesQueSeAplican([L("a", "2026-12-01", "tool", "Misma regla"), L("b", "2026-12-02", "auto", "misma  REGLA")]).length, 1, "sin repetidas");
console.log("✓ lecciones: manda lo que enseña Fran");

const D = (id: string, decision: Decision["decision"], at: string, motivo = "", tipo = "caliente"): Decision => ({ id, decision, at, motivo, tipo, clave: id.slice(-9) });
const ahora = new Date("2026-12-24T10:00:00Z");
const v = decisionesVigentes([D("2026-12-23:600000001", "descartada", "2026-12-23T09:00:00Z", "ya hablé con ella"), D("2026-12-23:600000002", "aceptada", "2026-12-23T09:00:00Z"), D("2026-12-23:600000002", "pendiente", "2026-12-23T09:05:00Z"), D("2026-12-10:600000003", "aceptada", "2026-12-10T09:00:00Z")]);
assert.equal(v.size, 2, "«pendiente» deshace");
const d = enDescanso(v.values(), ahora);
assert.ok(d.has("600000001") && !d.has("600000002") && !d.has("600000003"));
assert.ok(loQueLeGusta(v.values()).includes("aceptó 1, descartó 1") && loQueLeGusta(v.values()).includes("ya hablé con ella"));
assert.equal(loQueLeGusta([]), "");
console.log("✓ plan de hoy: aprende de lo aceptado y lo descartado");

async function main() {
  for (const h of ["aprender", "generar_archivo", "", "sendMessage"]) assert.equal((await ejecutarAccion(h, {}, "x")).ok, false, h);
  assert.equal((await ejecutarAccion("crear_evento_agenda", { titulo: "sin fecha" }, "x")).ok, false, "faltan datos");
  console.log("✓ solo se confirman las tres acciones de agenda");
}
main().catch((e) => { console.error(e); process.exit(1); });
