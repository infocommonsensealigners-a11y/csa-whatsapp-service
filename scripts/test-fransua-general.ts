/**
 * Pruebas de la LECTURA GENERAL y la FÁBRICA DE ARCHIVOS de Fransua
 * (17-12-2026): que tenga `consultar_datos` y `generar_archivo`, que el prompt le
 * prohíba negarse, que la respuesta devuelva los archivos fabricados, que el
 * banco de preguntas marque como NO resuelta una negativa como la de hoy, y el
 * caso con la FRASE EXACTA de Fran.
 *
 * Sin red: no llama al dashboard, ni a Supabase, ni al modelo.
 * Uso (desde la raíz del sidecar): npx tsx scripts/test-fransua-general.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { textoDatos, MAX_CHARS_DATOS } from "../src/brain/datosDashboard";
import { parecerNoResuelta } from "../src/brain/preguntas";

let fallos = 0;
const check = (n: string, ok: boolean, d = "") => {
  console.log(`${ok ? "OK  " : "FALLO"} · ${n}${d ? ` → ${d}` : ""}`);
  if (!ok) fallos++;
};
const leer = (f: string) => readFileSync(path.resolve(process.cwd(), f), "utf8");

// ── 1) Herramientas registradas ──
const tools = leer("src/ai/agentTools.ts");
check("consultar_datos definida", /tool\(\s*"consultar_datos"/.test(tools));
check("consultar_datos es de LECTURA", /READ_TOOL_NAMES = \[[^\]]*"mcp__fransua__consultar_datos"/.test(tools));
check("generar_archivo definida", /tool\(\s*"generar_archivo"/.test(tools));
check("generar_archivo permitida (lista propia, no de escritura en CRM)", /ARCHIVO_TOOL_NAMES = \["mcp__fransua__generar_archivo"\]/.test(tools) && !/WRITE_TOOL_NAMES = \[[^\]]*generar_archivo/.test(tools));
check("las dos montadas en el servidor MCP", /tools: \[[^\]]*\bconsultarDatos\b[^\]]*\.\.\.archivoTools\]/.test(tools));
check("allowedTools incluye la fábrica", tools.includes("allowedTools: [...READ_TOOL_NAMES, ...ARCHIVO_TOOL_NAMES, ...WRITE_TOOL_NAMES]"));
check("runAgent devuelve los archivos fabricados", /archivos: archivos\.map\(/.test(tools));
check("ninguna herramienta nueva nombra envíos", !/sendMessage|sendText|enviar_whatsapp|sendMail/i.test(tools.slice(tools.indexOf('const consultarDatos'), tools.indexOf('const dormidosReactivables'))) && !/sendMessage|sendText/.test(leer("src/brain/datosDashboard.ts")));

// ── 2) Prompt ──
const notes = leer("src/http/routes/notes.ts");
check("prompt presenta consultar_datos y generar_archivo", notes.includes("- consultar_datos(") && notes.includes("- generar_archivo("));
check("REGLA DE ORO: nunca «no tengo herramienta» / «no puedo»", notes.includes("NUNCA respondas «no tengo herramienta», «no puedo»"));
check("si falta un dato: cuál y de dónde, con aproximación", notes.includes("di exactamente cuál falta y de dónde se sacaría"));
check("límites: no enviar ni escribir fuera de las vías", notes.includes("ENVIAR WhatsApp o") && notes.includes("escribir en el CRM o en la hoja fuera de las herramientas"));
check("/intel/agent devuelve archivos", notes.includes("toolsUsed: r.toolsUsed, archivos: r.archivos"));

// ── 3) LA FRASE EXACTA DE FRAN ──
const FRAN_1 = "sácame un listado de todos los alumnos en activo de sba y certificación";
const FRAN_2 = "pues coge el apartado de alumnos y repasalo, quién este sin renovar no lo cuentes, solo haz la excepción con gente a la que se le termine en diciembre de 2026 y no renueve, le enviamos regalo para rescatar";
const RESPUESTA_DE_HOY = "No puedo construirte esa lista: no tengo una herramienta que lea la pantalla **Alumnos** (matrícula por edición, fecha de fin de los 10 meses, estado renovado/no renovado persona a persona) — esa pantalla no cruza con las herramientas de CRM que manejo.";
check("la negativa de hoy ya cuenta como NO resuelta (banco de preguntas)", parecerNoResuelta(RESPUESTA_DE_HOY, 0) && parecerNoResuelta(RESPUESTA_DE_HOY, 2));
check("una respuesta buena no se marca", !parecerNoResuelta("Tienes 104 alumnos: 92 activos y 12 de rescate (acabaron el 1 de diciembre sin renovar). Te dejo el CSV.", 1));
// Lo que el prompt y la herramienta le dicen que haga con ESA frase:
const descAlumnos = tools.slice(tools.indexOf('"alumnos_listado",'), tools.indexOf("async (args", tools.indexOf('"alumnos_listado",')));
check(`«${FRAN_1.slice(0, 40)}…» → alumnos activos de SBA+Cert`, notes.includes("«Alumnos ACTIVOS» = estado='activos'; «de SBA y Certificación» =") && notes.includes("producto='sba,certificacion,renovacion'"));
check(`«${FRAN_2.slice(0, 40)}…» → activos + rescate de diciembre`, notes.includes("«Sin renovar no, salvo los que acaban en diciembre» = estado='activos' +") && /rescate_desde\/rescate_hasta/.test(notes));
check("la herramienta se anuncia para «apartado de alumnos», renovaciones y listas", /alumnos, matriculados, ediciones, quién está activo, a quién se le acaba el curso, renovaciones/.test(descAlumnos) && /lista\/CSV\/Excel de alumnos/.test(descAlumnos));
check("y no hay en el prompt ninguna orden de mandar a Fran a mirarlo a mano", !/necesitas abrir tú esa pantalla/.test(notes) && notes.includes("no mandes a Fran a mirarlos a mano"));

// ── 4) Texto de consultar_datos ──
const cat = textoDatos({
  ok: true,
  tipo: "catalogo",
  libros: [{ clave: "crm", descripcion: "El CRM", pestanas: [{ titulo: "CSA", filas: 2500, columnas: 36 }] }],
  vistas: [{ clave: "alumnos", descripcion: "Alumnos", params: "estado" }],
  uso: "así",
});
check("catálogo legible", cat.includes("libro=crm") && cat.includes("CSA (2500 filas)") && cat.includes("- alumnos: Alumnos [params: estado]"));
const filas = Array.from({ length: 3000 }, (_, i) => ({ _fila: i + 6, Nombre: `Persona ${i}`, Estado: "Compra", Notas: "x".repeat(40) }));
const tab = textoDatos({ ok: true, tipo: "tabla", fuente: "crm › CSA", total: 3000, devueltas: 3000, columnas: ["Nombre", "Estado", "Notas"], filas, recortado: false, filaCabecera: 5 });
check("tabla: cabe en el presupuesto y avisa de lo que falta", tab.length <= MAX_CHARS_DATOS + 1500 && tab.includes("⚠️ Faltan") && tab.includes("generar_archivo con fuente"), `${tab.length} caracteres`);
check("tabla: cita la fila real", tab.includes("Persona 0\tCompra") && tab.includes("(fila 6)"));
const js = textoDatos({ ok: true, tipo: "json", fuente: "vista objetivos", forma: ["avance: lista(4) de objetos con: producto, meta, hecho"], json: "{}", recortado: true });
check("json: enseña la forma y cómo seguir", js.includes("pide ruta=<lista>") && js.includes("avance: lista(4)"));
check("error: se dice tal cual", textoDatos({ ok: false, error: "no hay ninguna vista «x»" }) === "No he podido leerlo: no hay ninguna vista «x»");

console.log(fallos ? `\n${fallos} FALLO(S)` : "\nTodo OK");
process.exit(fallos ? 1 : 0);
