/**
 * CORTACIRCUITOS DEL CUPO (13-10-2026). Decisión de Miguel Ángel: la IA de
 * Fransua consume SOLO el cupo de la suscripción de Claude, nunca crédito de
 * pago. Calco del de OrthoCEO (ORTHOCEO/AGENTE/src/agent.js, runClaude).
 *
 * Claude Code avisa del estado del cupo con `rate_limit_event`:
 *  · USO EXTRA (si la organización lo tuviera activado, el CLI pasa SOLO a
 *    facturar aparte cuando se agota el cupo): se corta la llamada en curso y no
 *    se vuelve a llamar hasta que se renueve la ventana de la suscripción.
 *  · RECHAZO (cupo de la cuenta agotado, sin uso extra): esa llamada ya falla
 *    sola; las siguientes se paran aquí sin arrancar el CLI hasta la renovación.
 *    Si lo agotado es el semanal de UN modelo, no se para nada (los demás siguen).
 * Lo usan runText (agent.ts) y runAgent (agentTools.ts); el estado es común.
 * La solución de raíz es desactivar el uso extra en la administración de la
 * organización en claude.ai: esto es la red por si no lo está.
 * Pruebas: scripts/test-cupo.ts.
 */
import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";

/** Pausa cuando el aviso no trae hora de renovación (o la trae ya pasada). */
const PAUSA_SIN_FECHA_MS = 30 * 60_000;

/**
 * Límites de UN modelo: si se agota el semanal de Sonnet, Haiku sigue
 * disponible. Esas llamadas fallan solas y sin coste, así que no se pausa todo.
 */
const LIMITE_DE_UN_MODELO = new Set(["seven_day_opus", "seven_day_sonnet"]);

let avisadoUsoExtraActivado = false;

export const ERROR_USO_EXTRA =
  'Claude pasó a "uso extra" de pago: llamadas bloqueadas hasta que se renueve el cupo de la suscripción';

let bloqueadoHasta = 0;

/** resetsAt llega en segundos (a veces en ms): siempre a ms. */
const aMs = (t?: number) => (t ? (t < 1e12 ? t * 1000 : t) : 0);

function bloquearHasta(resetsAt: number | undefined, ahora: number): void {
  const hasta = aMs(resetsAt);
  bloqueadoHasta = Math.max(bloqueadoHasta, hasta > ahora ? hasta : ahora + PAUSA_SIN_FECHA_MS);
}

const fecha = (ms: number) => new Date(ms).toLocaleString("es-ES", { timeZone: "Europe/Madrid" });

/** Antes de cada llamada: lanza si el cupo está en pausa (no se arranca el CLI). */
export function comprobarCupo(ahora = Date.now()): void {
  if (ahora < bloqueadoHasta) {
    throw new Error(`Claude en pausa hasta ${fecha(bloqueadoHasta)} (límite de la suscripción)`);
  }
}

/**
 * Con cada `rate_limit_event` de la llamada en curso. Devuelve "cortar" si ha
 * entrado el uso extra de pago: quien llama aborta y lanza ERROR_USO_EXTRA.
 */
export function vigilarCupo(info: Partial<SDKRateLimitInfo> | undefined, ahora = Date.now()): "seguir" | "cortar" {
  if (!info) return "seguir";
  if (info.overageEnabled && !avisadoUsoExtraActivado) {
    avisadoUsoExtraActivado = true;
    console.error("[ai] La organización de Claude tiene ACTIVADO el uso extra de pago: conviene desactivarlo en claude.ai (administración de la organización). El cortacircuitos lo cubre mientras tanto.");
  }
  if (info.isUsingOverage || info.overageInUse || info.rateLimitType === "overage") {
    bloquearHasta(info.resetsAt, ahora);
    console.error(`[ai] ${ERROR_USO_EXTRA} (hasta ${fecha(bloqueadoHasta)}).`);
    return "cortar";
  }
  if (info.status === "rejected" && !LIMITE_DE_UN_MODELO.has(info.rateLimitType ?? "")) {
    bloquearHasta(info.resetsAt, ahora);
    console.error(`[ai] Cupo de la suscripción agotado: Claude en pausa hasta ${fecha(bloqueadoHasta)}.`);
  }
  return "seguir";
}

/** Solo para las pruebas. */
export function reiniciarCupoParaPruebas(): void {
  bloqueadoHasta = 0;
  avisadoUsoExtraActivado = false;
}
