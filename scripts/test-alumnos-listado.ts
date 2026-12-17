/**
 * Pruebas de `alumnos_listado` (17-12-2026): que Fransua TENGA la herramienta,
 * que el prompt le prohíba negarse, que las lecciones que le hacían negarse no se
 * inyecten, y que el texto que recibe diga lo que Fran pidió.
 *
 * Datos FICTICIOS; no llama al dashboard ni a Supabase.
 * Uso (desde la raíz del sidecar): npx tsx scripts/test-alumnos-listado.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { leccionSuperada } from "../src/brain/lecciones";
import { textoAlumnosListado, type AlumnosRespuesta } from "../src/brain/alumnosListado";

let fallos = 0;
const check = (n: string, ok: boolean, d = "") => {
  console.log(`${ok ? "OK  " : "FALLO"} · ${n}${d ? ` → ${d}` : ""}`);
  if (!ok) fallos++;
};

// ── 1) La herramienta está registrada y es de LECTURA ──
const tools = readFileSync(path.resolve(process.cwd(), "src/ai/agentTools.ts"), "utf8");
check("tool alumnos_listado definida", /tool\(\s*"alumnos_listado"/.test(tools));
check("en la lista de herramientas de LECTURA", /READ_TOOL_NAMES = \[[^\]]*"mcp__fransua__alumnos_listado"/.test(tools));
check("montada en el servidor MCP de Fransua", /tools: \[[^\]]*\balumnosListado\b/.test(tools));
check("no está entre las de escritura", !/WRITE_TOOL_NAMES = \[[^\]]*alumnos_listado/.test(tools));

// ── 2) El prompt le prohíbe negarse ──
const notes = readFileSync(path.resolve(process.cwd(), "src/http/routes/notes.ts"), "utf8");
check("prompt presenta alumnos_listado", notes.includes("- alumnos_listado("));
check("prompt prohíbe decir que no puede leer Alumnos", /NUNCA digas que no puedes leer la pantalla Alumnos/.test(notes));
check("prompt traduce la petición de Fran (activos + rescate)", /estado='activos' \+",\s*"\s*rescate_desde/.test(notes));

// ── 3) Lecciones que le hacían negarse: fuera; las buenas: dentro ──
const reales = [
  "No afirmes ni infieras datos de la pantalla Alumnos (edición, fecha fin, estado renovado); esa fuente no cruza con el CRM de leads, pide al usuario los nombres/teléfonos o llévalo a esa pantalla.",
  "El dato de fin de edición/matrícula vive solo en Alumnos; usa Renovación del CRM únicamente como estado de producto comprado, no como sustituto de la fecha de fin de edición.",
  "No inventes cruces de datos que el CRM no soporta (p.ej. alumno x últimas 3 ediciones x renovación); dilo explícitamente y ofrece la fuente/pantalla real donde se puede armar manualmente.",
];
for (const l of reales) check(`superada: «${l.slice(0, 50)}…»`, leccionSuperada(l));
const buenas = [
  "No afirmes que un número de compras equivale a 'alumnos activos'; distingue explícitamente entre CRM (compras) y la pantalla Alumnos (matrícula/estado) antes de dar la cifra como buena.",
  "Cuando no puedas entregar un listado o cruce de datos que Fran pidió, dilo de forma inequívoca.",
  "Al ofrecer llamada, propone dos franjas concretas.",
];
for (const l of buenas) check(`se mantiene: «${l.slice(0, 50)}…»`, !leccionSuperada(l));

// ── 4) El texto que recibe Fransua ──
const r: AlumnosRespuesta = {
  ok: true,
  total: 3,
  totalAlumnos: 154,
  totalMatriculas: 176,
  edicionesQueCasan: [],
  porEstado: { en_curso: 2, terminado: 1 },
  porProducto: { SBA: 2, "Certificación": 1 },
  porEdicion: { "CSA XII": 1, "CSA XXII": 2 },
  rescate: 1,
  alumnos: [
    { fila: 10, nombre: "Bea Diciembre", telefono: "600000002", email: "", edicion: "CSA XII", producto: "SBA", familia: "SBA", inicio: "2026-02-01", fin: "2026-12-01", diasQuedan: -16, duracionMeses: 10, estado: "terminado", pausaDesde: null, renovado: false, renovacionNumero: 0, renovacionesPersona: 0, vigente: true, motivo: "rescate" },
    { fila: 11, nombre: "Fito Parado", telefono: "600000006", email: "", edicion: "CSA XXII", producto: "Certificación", familia: "Certificación", inicio: "2026-06-01", fin: "2027-05-01", diasQuedan: 135, duracionMeses: 10, estado: "en_pausa", pausaDesde: "2026-10-10", renovado: false, renovacionNumero: 0, renovacionesPersona: 2, vigente: true, motivo: "filtro" },
    { fila: 12, nombre: "Eva En Curso", telefono: "", email: "eva@ejemplo.test", edicion: "CSA XXII", producto: "SBA", familia: "SBA", inicio: "2026-09-01", fin: "2027-07-01", diasQuedan: 196, duracionMeses: 10, estado: "en_curso", pausaDesde: null, renovado: false, renovacionNumero: 1, renovacionesPersona: 1, vigente: true, motivo: "filtro" },
  ],
  csvUrl: "/api/informes/alumnos-csv?producto=sba&estado=activos",
};
const t = textoAlumnosListado(r, { estado: "activos", producto: "sba,certificacion,renovacion", rescate_desde: "2026-12-01", rescate_hasta: "2026-12-31" });
check("cabecera con total y filtros", t.startsWith("3 matrícula(s) cumplen [estado=activos · producto=sba,certificacion,renovacion"), t.split("\n")[0]);
check("aviso de rescate", t.includes("🎁 1 entran por la excepción de RESCATE"));
check("fila de rescate con fechas y días", t.includes("- 🎁 RESCATE · Bea Diciembre · CSA XII · SBA · inicio 01/02/2026 · fin 01/12/2026 (terminó hace 16 d) · terminado"), t.split("\n").find((l) => l.includes("Bea")) ?? "");
check("pausa con fecha y renovaciones", t.includes("EN PAUSA desde 10/10/2026 · 2 renovaciones"));
check("contacto: email si no hay teléfono", t.includes("Eva En Curso") && t.includes("eva@ejemplo.test"));
check("trailer del CSV", t.includes('[[INFORME]]{"titulo":"Descargar CSV (3 alumnos)","url":"/api/informes/alumnos-csv?producto=sba&estado=activos"}'));
const t2 = textoAlumnosListado({ ok: true, total: 0, alumnos: [], edicionesQueCasan: [] }, { edicion: "CSA XCIX" });
check("edición que no casa → lo dice", t2.includes("⚠️ Ninguna edición casa con «CSA XCIX»"));

console.log(fallos ? `\n${fallos} FALLO(S)` : "\nTodo OK");
process.exit(fallos ? 1 : 0);
