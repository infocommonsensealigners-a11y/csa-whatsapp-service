/**
 * Pruebas PURAS de la bóveda de Fransua (21-12-2026): memoria de la conversación
 * y texto del catálogo. Sin red ni base de datos. `npx tsx scripts/test-fransua-boveda.ts`
 * Con DASHBOARD_URL + FRANSUA_INTERNAL_TOKEN en el entorno, además pide el
 * catálogo real y mide cuánto ocupa su texto (nunca imprime el token).
 */
import assert from "node:assert/strict";
import { historialParaPrompt } from "../src/http/routes/notes";
import { agruparRutas, getDatos, textoDatos } from "../src/brain/datosDashboard";

// 1) Memoria: el último mensaje de Fransua llega casi entero; se respeta el presupuesto.
const largo = "x".repeat(3500);
const h = historialParaPrompt([
  ...Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `mensaje ${i} ` + "y".repeat(2000) })),
  { role: "user", content: "alumnos activos de SBA y Cert" },
  { role: "assistant", content: "Hay 92 activos. " + largo },
]);
assert.ok(h.includes("Hay 92 activos."), "el último de Fransua tiene que estar");
assert.ok(h.includes(largo), "y entero (3.500 caracteres < tope de 4.000)");
assert.ok(h.length <= 16_000 + 32, `presupuesto: ${h.length}`);
assert.ok(!h.includes("mensaje 0 "), "lo más viejo cae primero");
assert.equal(historialParaPrompt(undefined), "");
assert.equal(historialParaPrompt([{ role: "user", content: "   " }]), "");
console.log("✓ memoria:", h.split("\n").length, "mensajes,", h.length, "caracteres");

// 2) Catálogo agrupado por pantalla.
const g = agruparRutas([
  { ruta: "estrategias", pantalla: "Planificación › Estrategias", descripcion: "GET /api/estrategias — el registro de estrategias comerciales. Solo lectura." },
  { ruta: "sequra/disbursements", pantalla: "Financiero › Tesorería (seQura)", descripcion: "" },
  { ruta: "sequra/orders", pantalla: "Financiero › Tesorería (seQura)", descripcion: "Pedidos financiados." },
]);
assert.equal(g.length, 2);
assert.ok(g[0].startsWith("- Planificación › Estrategias: estrategias (el registro de estrategias comerciales.)"), g[0]);
assert.ok(g[1].includes("sequra/disbursements · sequra/orders (Pedidos financiados.)"), g[1]);
console.log("✓ catálogo agrupado");

// 3) Contra el dashboard (opcional).
if (process.env.FRANSUA_INTERNAL_TOKEN && process.env.DASHBOARD_URL) {
  const r = await getDatos({});
  assert.ok(r && r.ok && r.tipo === "catalogo", "catálogo real");
  const t = textoDatos(r!);
  console.log(`✓ catálogo real: ${r!.ok && r!.tipo === "catalogo" ? r!.rutas?.length : 0} rutas, texto de ${t.length} caracteres`);
  for (const q of [{ api: "estrategias", ruta: "registro.estrategias", columnas: "id,titulo,estado" }, { api: "fransua/pantalla-principal", ruta: "palancas.hammer" }]) {
    const x = await getDatos(q);
    console.log(`  ${JSON.stringify(q)} →\n  ${x ? textoDatos(x).split("\n").slice(0, 9).join("\n  ") : "sin respuesta"}`);
  }
}
console.log("OK");
