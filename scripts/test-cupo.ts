/**
 * «Fransua nunca gasta crédito de API» (13-10-2026): prueba, SIN llamar a
 * Claude, las tres piezas que lo garantizan.
 *  · cupo.ts — el cortacircuitos: corta si la cuenta pasa a «uso extra» de pago
 *    y para las llamadas hasta la renovación si el cupo está agotado.
 *  · claudeEnv (vía opcionesBlindadas) — el subproceso nunca recibe
 *    ANTHROPIC_API_KEY ni otras vías de pago, y sí el token de la suscripción.
 *  · ensureClaudeAuth — una ANTHROPIC_API_KEY ya no cuenta como credencial.
 *  · avisoDelCli — «límite alcanzado» es un error, no texto del modelo.
 *
 *   npx tsx scripts/test-cupo.ts   (sin claves: no toca Supabase; va en `npm run probar`)
 */
import { comprobarCupo, vigilarCupo, reiniciarCupoParaPruebas } from "../src/ai/cupo";
import { opcionesBlindadas, avisoDelCli } from "../src/ai/agent";
import { ensureClaudeAuth } from "../src/brain/secrets";

if (process.env.SUPABASE_URL || process.env.SUPABASE_SECRET_KEY) {
  console.error("✗ Hay Supabase en el entorno: esta prueba se lanza sin claves.");
  process.exit(1);
}

let fallos = 0;
function esperar(caso: string, real: unknown, esperado: unknown): void {
  const a = JSON.stringify(real);
  const b = JSON.stringify(esperado);
  const ok = a === b;
  if (!ok) fallos++;
  console.log(`${ok ? "✓" : "✗"} ${caso}`);
  if (!ok) console.log(`    esperado: ${b}\n    real:     ${a}`);
}
const enPausa = (ahora: number) => {
  try {
    comprobarCupo(ahora);
    return false;
  } catch {
    return true;
  }
};

// Los avisos del cortacircuitos van a console.error: aquí sobran.
console.error = () => {};

const T0 = Date.UTC(2026, 9, 13, 10, 0, 0);
const MIN = 60_000;

/* ── cortacircuitos ────────────────────────────────────────────────────────── */
console.log("── cortacircuitos ──");
reiniciarCupoParaPruebas();
esperar("sin avisos, se llama", enPausa(T0), false);
esperar("«allowed» sigue", vigilarCupo({ status: "allowed" }, T0), "seguir");
esperar("«allowed_warning» sigue y no pausa", [vigilarCupo({ status: "allowed_warning", utilization: 0.9 }, T0), enPausa(T0)], ["seguir", false]);
esperar("evento sin info no rompe", vigilarCupo(undefined, T0), "seguir");

reiniciarCupoParaPruebas();
const reset = (T0 + 90 * MIN) / 1000; // resetsAt llega en SEGUNDOS
esperar("cupo agotado: deja terminar esa llamada…", vigilarCupo({ status: "rejected", resetsAt: reset }, T0), "seguir");
esperar("…y pausa las siguientes hasta la renovación", [enPausa(T0 + MIN), enPausa(T0 + 89 * MIN), enPausa(T0 + 91 * MIN)], [true, true, false]);

reiniciarCupoParaPruebas();
esperar("uso extra (isUsingOverage) → cortar", vigilarCupo({ status: "allowed", isUsingOverage: true, resetsAt: reset }, T0), "cortar");
esperar("…y pausa hasta la renovación", [enPausa(T0 + MIN), enPausa(T0 + 91 * MIN)], [true, false]);

reiniciarCupoParaPruebas();
esperar("uso extra (overageInUse) → cortar", vigilarCupo({ status: "allowed", overageInUse: true }, T0), "cortar");
esperar("sin hora de renovación: pausa 30 min", [enPausa(T0 + 29 * MIN), enPausa(T0 + 31 * MIN)], [true, false]);

reiniciarCupoParaPruebas();
esperar("uso extra (rateLimitType «overage») → cortar", vigilarCupo({ status: "allowed", rateLimitType: "overage" }, T0), "cortar");

reiniciarCupoParaPruebas();
vigilarCupo({ status: "rejected", rateLimitType: "seven_day_sonnet", resetsAt: (T0 + 3 * 24 * 60 * MIN) / 1000 }, T0);
esperar("agotado el semanal de UN modelo: el resto sigue", enPausa(T0 + MIN), false);
vigilarCupo({ status: "rejected", rateLimitType: "five_hour", resetsAt: reset }, T0);
esperar("agotada la ventana de la cuenta: pausa", enPausa(T0 + MIN), true);

reiniciarCupoParaPruebas();
esperar("uso extra ACTIVADO pero sin usar: sigue", [vigilarCupo({ status: "allowed", overageEnabled: true }, T0), enPausa(T0)], ["seguir", false]);

reiniciarCupoParaPruebas();
vigilarCupo({ status: "rejected", resetsAt: (T0 - 10 * MIN) / 1000 }, T0);
esperar("renovación ya pasada: pausa 30 min igualmente", [enPausa(T0 + MIN), enPausa(T0 + 31 * MIN)], [true, false]);

reiniciarCupoParaPruebas();
vigilarCupo({ status: "rejected", resetsAt: T0 + 120 * MIN }, T0); // en ms
esperar("resetsAt en milisegundos también vale", [enPausa(T0 + 119 * MIN), enPausa(T0 + 121 * MIN)], [true, false]);

reiniciarCupoParaPruebas();
vigilarCupo({ status: "rejected", resetsAt: (T0 + 120 * MIN) / 1000 }, T0);
vigilarCupo({ status: "rejected", resetsAt: (T0 + 60 * MIN) / 1000 }, T0);
esperar("un aviso más corto no acorta la pausa", enPausa(T0 + 90 * MIN), true);

let mensaje = "";
reiniciarCupoParaPruebas();
vigilarCupo({ status: "rejected", resetsAt: reset }, T0);
try {
  comprobarCupo(T0 + MIN);
} catch (e) {
  mensaje = (e as Error).message;
}
esperar("el error dice hasta cuándo", /Claude en pausa hasta .+ \(límite de la suscripción\)/.test(mensaje), true);
reiniciarCupoParaPruebas();

/* ── entorno del subproceso ────────────────────────────────────────────────── */
console.log("\n── entorno del subproceso ──");
Object.assign(process.env, {
  ANTHROPIC_API_KEY: "sk-ant-api-FALSA-DE-PRUEBA",
  ANTHROPIC_AUTH_TOKEN: "falso",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
  CLAUDE_CODE_USE_BEDROCK: "1",
  CLAUDE_CODE_USE_VERTEX: "1",
  CLAUDE_CODE_SIMPLE: "1",
  CLAUDE_CONFIG_DIR: "C:/config-de-prueba",
});
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
esperar("con solo una API key ya NO hay credencial", await ensureClaudeAuth(), false);

process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat-FALSO-DE-PRUEBA";
esperar("con el token de la suscripción, sí", await ensureClaudeAuth(), true);

const env = opcionesBlindadas().env;
esperar("no pasa ninguna variable ANTHROPIC_*", Object.keys(env).filter((k) => /^ANTHROPIC_/.test(k)), []);
esperar("no pasa Bedrock, Vertex ni el modo simple", ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_SIMPLE"].filter((k) => k in env), []);
esperar("pasa el token de la suscripción", env.CLAUDE_CODE_OAUTH_TOKEN, "sk-ant-oat-FALSO-DE-PRUEBA");
esperar("pasa CLAUDE_CONFIG_DIR", env.CLAUDE_CONFIG_DIR, "C:/config-de-prueba");
esperar("apaga memoria y CLAUDE.md", [env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, env.CLAUDE_CODE_DISABLE_CLAUDE_MDS], ["1", "1"]);
esperar("conserva el resto (PATH)", !!(env.PATH || env.Path), true);
esperar("no toca process.env del servicio", process.env.ANTHROPIC_API_KEY, "sk-ant-api-FALSA-DE-PRUEBA");

/* ── avisos del CLI ────────────────────────────────────────────────────────── */
console.log("\n── avisos del CLI ──");
esperar("«límite alcanzado» es error", avisoDelCli({ subtype: "success", is_error: true, result: "You've hit your limit · resets 3pm" })?.message, "Claude no respondió: You've hit your limit · resets 3pm");
esperar("una respuesta normal no", avisoDelCli({ subtype: "success", is_error: false, result: "Hola" }), null);
esperar("agotar los turnos de Fransua no (devuelve lo que haya)", avisoDelCli({ subtype: "error_max_turns", is_error: true }), null);

console.log(`\n${fallos === 0 ? "✓ TODO OK" : `✗ ${fallos} FALLOS`}`);
process.exit(fallos === 0 ? 0 : 1);
