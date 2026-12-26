/**
 * Test de la decisión de reconexión y de desde cuándo falta la sesión
 * (src/wa/reconexion.ts). Sin red ni socket.
 *   npx tsx scripts/test-reconexion.ts
 */
import { DisconnectReason } from "baileys";
import type { WaConnectionState } from "../src/shared/whatsapp-contracts";
import {
  COD_LOGGED_OUT,
  COD_RESTART_REQUIRED,
  COD_TIMED_OUT,
  MARGEN_CAIDA_S,
  PAUSA_QR_MS,
  TOPE_BACKOFF_MS,
  caidaVisible,
  decidirCierre,
  inicioCaida,
} from "../src/wa/reconexion";

let ok = 0;
let fallos = 0;
function igual(nombre: string, real: unknown, esperado: unknown): void {
  const a = JSON.stringify(real);
  const b = JSON.stringify(esperado);
  if (a === b) {
    ok++;
    console.log(`OK   ${nombre}`);
  } else {
    fallos++;
    console.log(`FALLO ${nombre}\n     real:     ${a}\n     esperado: ${b}`);
  }
}

const AHORA = 1_789_131_754_437;

// Los códigos que usamos coinciden con los de la versión instalada de Baileys.
igual("401 = DisconnectReason.loggedOut", COD_LOGGED_OUT, DisconnectReason.loggedOut);
igual("408 = DisconnectReason.timedOut", COD_TIMED_OUT, DisconnectReason.timedOut);
igual("515 = DisconnectReason.restartRequired", COD_RESTART_REQUIRED, DisconnectReason.restartRequired);

// Desvinculado: limpiar y QR nuevo, esté como esté.
igual(
  "401 → reset",
  decidirCierre({ statusCode: 401, estadoPrevio: "open", retrasoMs: 8_000, ahoraMs: AHORA, ultimoReinicioYaMs: 0 }),
  { accion: "reset" }
);

// El caso del incidente: backoff ya en 60 s y llega el 515 tras escanear.
igual(
  "515 tras escanear con backoff en 60 s → reconectar YA",
  decidirCierre({ statusCode: 515, estadoPrevio: "needs_qr", retrasoMs: 60_000, ahoraMs: AHORA, ultimoReinicioYaMs: 0 }),
  { accion: "ya" }
);
igual(
  "515 con la sesión abierta → también YA",
  decidirCierre({ statusCode: 515, estadoPrevio: "open", retrasoMs: 1_000, ahoraMs: AHORA, ultimoReinicioYaMs: AHORA - 3_600_000 }),
  { accion: "ya" }
);

// Sin bucles: un segundo 515 dentro de 30 s vuelve al backoff.
igual(
  "515 repetido a los 5 s → backoff normal",
  decidirCierre({ statusCode: 515, estadoPrevio: "connecting", retrasoMs: 1_000, ahoraMs: AHORA, ultimoReinicioYaMs: AHORA - 5_000 }),
  { accion: "esperar", ms: 1_000, siguienteMs: 2_000 }
);
igual(
  "515 pasados 30 s → otra vez YA",
  decidirCierre({ statusCode: 515, estadoPrevio: "connecting", retrasoMs: 1_000, ahoraMs: AHORA, ultimoReinicioYaMs: AHORA - 30_000 }),
  { accion: "ya" }
);

// QR caducado: pausa corta y el backoff NO crece.
igual(
  "408 con QR en pantalla → pausa corta sin inflar",
  decidirCierre({ statusCode: 408, estadoPrevio: "needs_qr", retrasoMs: 16_000, ahoraMs: AHORA, ultimoReinicioYaMs: 0 }),
  { accion: "esperar", ms: PAUSA_QR_MS, siguienteMs: 16_000 }
);

// 408 con la sesión abierta o conectando = red: backoff normal.
igual(
  "408 con sesión abierta → backoff",
  decidirCierre({ statusCode: 408, estadoPrevio: "open", retrasoMs: 4_000, ahoraMs: AHORA, ultimoReinicioYaMs: 0 }),
  { accion: "esperar", ms: 4_000, siguienteMs: 8_000 }
);
igual(
  "408 mientras conecta → backoff",
  decidirCierre({ statusCode: 408, estadoPrevio: "connecting", retrasoMs: 2_000, ahoraMs: AHORA, ultimoReinicioYaMs: 0 }),
  { accion: "esperar", ms: 2_000, siguienteMs: 4_000 }
);

// Otros cierres (428, 500, sin código) y tope de 60 s.
igual(
  "428 → backoff",
  decidirCierre({ statusCode: 428, estadoPrevio: "open", retrasoMs: 1_000, ahoraMs: AHORA, ultimoReinicioYaMs: 0 }),
  { accion: "esperar", ms: 1_000, siguienteMs: 2_000 }
);
igual(
  "sin código → backoff",
  decidirCierre({ statusCode: undefined, estadoPrevio: "connecting", retrasoMs: 32_000, ahoraMs: AHORA, ultimoReinicioYaMs: 0 }),
  { accion: "esperar", ms: 32_000, siguienteMs: TOPE_BACKOFF_MS }
);
igual(
  "tope de 60 s",
  decidirCierre({ statusCode: 500, estadoPrevio: "open", retrasoMs: 60_000, ahoraMs: AHORA, ultimoReinicioYaMs: 0 }),
  { accion: "esperar", ms: 60_000, siguienteMs: 60_000 }
);

// DESDE CUÁNDO FALTA LA SESIÓN. Se pasa la película de estados con su hora.
const T = 1_797_440_000;
const pelicula = (desde: number | null, pasos: Array<[WaConnectionState, number]>): number | null =>
  pasos.reduce<number | null>((d, [estado, t]) => inicioCaida(d, estado, T + t), desde);

igual("abierta → sin caída", pelicula(null, [["open", 0]]), null);
igual("deja de estar abierta → esa hora", pelicula(null, [["open", 0], ["close", 100]]), T + 100);
igual(
  "sin móvil vinculado el estado da vueltas y la hora no se mueve",
  pelicula(null, [["open", 0], ["close", 100], ["connecting", 103], ["needs_qr", 105], ["close", 265], ["connecting", 268], ["needs_qr", 270], ["close", 9_000]]),
  T + 100
);
igual("vuelve a abrir → se borra", pelicula(T + 100, [["connecting", 200], ["needs_qr", 201], ["open", 400]]), null);
igual("y la siguiente caída lleva su propia hora", pelicula(T + 100, [["open", 400], ["close", 500]]), T + 500);
igual("reinicio en plena caída: sigue la hora guardada", pelicula(T + 100, [["connecting", 5_000], ["needs_qr", 5_002]]), T + 100);
igual("arranque sin nada guardado y sin sesión → desde el arranque", pelicula(null, [["connecting", 0], ["needs_qr", 2]]), T);

igual("sin caída no se enseña nada", caidaVisible(null, T), null);
igual("un despliegue (90 s) no se enseña", caidaVisible(T, T + 90), null);
igual("a un segundo de los 3 min, tampoco", caidaVisible(T, T + MARGEN_CAIDA_S - 1), null);
igual("a los 3 min sí, con la hora en que empezó", caidaVisible(T, T + MARGEN_CAIDA_S), T);

console.log(`\n${ok} OK, ${fallos} fallos`);
if (fallos > 0) process.exit(1);
