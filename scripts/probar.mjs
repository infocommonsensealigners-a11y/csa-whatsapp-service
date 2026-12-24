/**
 * TODAS LAS PRUEBAS SEGURAS, EN PARALELO (24-12-2026).
 *
 *   npm run probar              todas
 *   npm run probar -- fiestas   solo las que lleven «fiestas» en el nombre
 *
 * Seguras por construcción: cada prueba corre sin claves (se quitan del entorno), con
 * WhatsApp apagado, con su propia carpeta de datos vacía y sin red salvo esta máquina
 * (`sin-red.cjs`). Las que necesitan `.env` o un servicio de fuera no se lanzan aquí:
 * se nombran al final para hacerlo a mano. Gemelo del `probar` del dashboard.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync, statSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";

const RAIZ = path.resolve(import.meta.dirname, "..");
const LIMITE_MS = 240_000; // la más larga tarda ~90 s sola; con el ordenador cargado, el doble
const filtro = process.argv.slice(2).filter((a) => !a.startsWith("--"));

const enScripts = readdirSync(path.join(RAIZ, "scripts")).filter((f) => /^test-.*\.tsx?$/.test(f)).map((f) => `scripts/${f}`);
const todas = enScripts.filter((f) => !filtro.length || filtro.some((x) => f.includes(x)));

const deVerdad = [], lista = [];
for (const f of todas) {
  const texto = readFileSync(path.join(RAIZ, f), "utf8");
  if (/env-file|loadEnvFile\(|googleapis|claude-agent-sdk|createClient/.test(texto)) deVerdad.push(f);
  else lista.push({ f, servidor: /--conditions[= ]react-server/.test(texto) && !/from "react-dom\/server"/.test(texto), suite: f.endsWith(".test.ts") || f.endsWith(".test.tsx") });
}

const SECRETO = /TOKEN|SECRE|PASSWORD|CLAVE|API_KEY|_KEY$|KEY_PATH|SUPABASE|WHATSAPP_SERVICE_URL|SHEET_ID|AUTH_USERS|DATABASE/i;
const entorno = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRETO.test(k)));

function lanzar({ f, servidor, suite }) {
  return new Promise((resolve) => {
    const datos = mkdtempSync(path.join(tmpdir(), "csa-prueba-wa-"));
    const tsx = path.join(RAIZ, "node_modules/tsx/dist/cli.mjs");
    const args = [tsx, ...(servidor ? ["--conditions=react-server"] : []), "--require", path.join(RAIZ, "scripts/sin-red.cjs"), ...(suite ? ["--test"] : []), f];
    const t0 = Date.now();
    const p = spawn(process.execPath, args, { cwd: RAIZ, env: { ...entorno, WA_DATA_DIR: datos, WA_CONNECT: "off", FORCE_COLOR: "0" } });
    let salida = "";
    p.stdout.on("data", (d) => (salida += d));
    p.stderr.on("data", (d) => (salida += d));
    const reloj = setTimeout(() => { salida += "\n[probar] se pasó de tiempo"; p.kill(); }, LIMITE_MS);
    p.on("close", (codigo) => {
      clearTimeout(reloj);
      try { rmSync(datos, { recursive: true, force: true }); } catch { /* Windows suelta tarde algún fichero */ }
      resolve({ f, codigo, ms: Date.now() - t0, salida });
    });
  });
}

// Las más grandes primero: suelen ser las lentas, y dejarlas para el final alarga el total.
const cola = [...lista].sort((a, b) => statSync(path.join(RAIZ, b.f)).size - statSync(path.join(RAIZ, a.f)).size), hechos = [];
const t0 = Date.now();
await Promise.all(Array.from({ length: Math.max(2, Math.min(10, availableParallelism() - 4)) }, async () => {
  for (let x = cola.shift(); x; x = cola.shift()) hechos.push(await lanzar(x));
}));

const mal = hechos.filter((h) => h.codigo !== 0).sort((a, b) => a.f.localeCompare(b.f));
for (const h of mal) console.log(`\n✗ ${h.f} (salida ${h.codigo})\n${h.salida.trim().split("\n").slice(-14).map((l) => "    " + l.slice(0, 220)).join("\n")}`);
console.log(`\n${mal.length ? "✗" : "✓"} ${hechos.length - mal.length} de ${hechos.length} pruebas bien, en ${Math.round((Date.now() - t0) / 1000)} s`);
if (deVerdad.length && existsSync(RAIZ)) console.log(`Sin lanzar, porque hablan con servicios de verdad (${deVerdad.length}): ${deVerdad.map((f) => path.basename(f).replace(/\.tsx?$/, "")).join(", ")}`);
process.exit(mal.length ? 1 : 0);
