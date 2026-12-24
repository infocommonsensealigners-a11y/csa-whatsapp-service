/**
 * Bootstrap del sidecar WhatsApp: carpetas → SQLite → conexión Baileys → HTTP.
 * Arranque: `npm run dev` (tsx watch) o `npm start`. Puerto: ver .env (WA_PORT).
 */
// PRIMERO: calla los volcados de libsignal (llevan claves privadas). Ver el fichero.
import "./wa/silenciarSignal";
import { config, ensureDataDirs } from "./config";
import { openDb } from "./db/db";
import { fusionInicial } from "./db/fusion";
import { startHttpServer } from "./http/server";
import { emitSse } from "./http/sse";
import { registerIngest } from "./wa/ingest";
import { reintentarIngestaFallida } from "./wa/ingestCore";
import { seedHistoricalRead } from "./wa/readState";
import { startWhatsapp, stopWhatsapp, onStateChange, esperarGuardadoCreds } from "./wa/socket";
import { ensureClaudeAuth } from "./brain/secrets";
import { startLeadLinkingScheduler } from "./brain/linkLeadsScheduler";
import { runSidecarBackup, startBackupScheduler } from "./brain/backup";
import { startLearningScheduler } from "./brain/learning";
import { startPlanHoyScheduler } from "./brain/planHoy";
import { arrancarWorkerCampanas } from "./campanas/worker";
import { repasarTomasManuales } from "./campanas/manual";

async function main(): Promise<void> {
  ensureDataDirs();
  openDb();

  /**
   * FUSIÓN DE CHATS GEMELOS (decisión del usuario 2026-09-11: «haz la fusión»).
   * Una persona = una fila: los chats `@lid` con teléfono conocido se funden en
   * el chat del teléfono ANTES de arrancar Baileys, con copia consistente de la
   * base en el volumen. Idempotente: en arranques siguientes el plan sale a 0.
   * `FUSION_GEMELOS=off` deja solo el informe en el log, sin tocar nada.
   */
  try {
    const aplicar = (process.env.FUSION_GEMELOS ?? "on").trim().toLowerCase() !== "off";
    await fusionInicial({ aplicar, copiaExtra: () => runSidecarBackup(true) });
  } catch (e) {
    console.error("[fusion] falló al arrancar (el servicio sigue):", (e as Error).message);
  }

  registerIngest();
  // Mensajes que no se pudieron guardar (ver `reintentarIngestaFallida`): al arrancar y cada hora.
  reintentarIngestaFallida();
  setInterval(() => reintentarIngestaFallida(), 60 * 60_000).unref?.();

  // Línea base ÚNICA del estado de lectura: pone a cero los globos de no leídos
  // (contaban años de historial porque nadie había abierto esos chats AQUÍ) para
  // que a partir de este momento reflejen el WhatsApp real, que es lo único que
  // los hace fiables (ver src/wa/readState.ts).
  seedHistoricalRead();

  // Credencial de Claude para Fransua: si no hay token/API key en el entorno,
  // intenta cargar el token de SUSCRIPCIÓN desde Supabase (gratis, sin coste de
  // API). Así el sidecar de Railway interpreta sin tocar sus variables a mano.
  try {
    const aiReady = await ensureClaudeAuth();
    console.log(
      aiReady
        ? "[ai] Credencial de Claude lista → Fransua interpreta notas."
        : "[ai] Sin credencial de Claude → Fransua guarda notas pero NO interpreta (pon el token de suscripción: scripts/set-oauth-token.ts)."
    );
  } catch (e) {
    console.error("[ai] Error comprobando credencial de Claude:", (e as Error).message);
  }

  onStateChange((state) => {
    emitSse({ type: "connection", state });
    if (state === "needs_qr") {
      console.log(
        `[wa] Emparejamiento pendiente: abre http://${config.host}:${config.port}/status ` +
          "y escanea el qrDataUrl con WhatsApp Business (Dispositivos vinculados)."
      );
    }
  });

  // WA_CONNECT=off → modo solo-lectura: sirve intel/agenda/histórico desde
  // Supabase/SQLite SIN abrir Baileys (deploy sin tocar el emparejamiento en uso).
  // Tolerante a mayúsculas/espacios para que un valor tipo "Off " no lo active.
  const wantConnect = (process.env.WA_CONNECT ?? "").trim().toLowerCase() !== "off";
  if (wantConnect) {
    // BLINDAJE: si Baileys peta al arrancar (red, auth corrupta…) NO debe abortar
    // el bootstrap — el servidor HTTP tiene que arrancar igual para seguir sirviendo
    // intel/agenda/histórico. El fallo se registra y la reconexión con backoff (en
    // socket.ts) lo reintenta sola. Nunca tumba el proceso.
    startWhatsapp().catch((err) => {
      console.error("[wa] startWhatsapp falló al arrancar (se reintentará solo):", (err as Error).message);
    });
  } else {
    console.log("[wa] WA_CONNECT=off → Baileys NO se conecta (modo solo lectura).");
  }
  await startHttpServer();

  // Matching WhatsApp↔CRM periódico (ver src/brain/linkLeadsScheduler.ts) — no
  // debe poder tumbar el arranque si el dashboard no responde todavía.
  try {
    startLeadLinkingScheduler();
  } catch (e) {
    console.error("[link-leads] no se pudo arrancar el matching automático:", (e as Error).message);
  }

  // Bucle de aprendizaje (idea 5): re-analiza resultados y refresca las propuestas
  // de ajuste de estrategia solo (semanal). Best-effort — nunca tumba el arranque.
  try {
    startLearningScheduler();
    startPlanHoyScheduler();
  } catch (e) {
    console.error("[learn] no se pudo arrancar el aprendizaje automático:", (e as Error).message);
  }

  // Backup diario de wa.sqlite3 a Supabase Storage (60k+ mensajes que solo
  // vivían en el volumen). Best-effort — nunca tumba el arranque.
  try {
    startBackupScheduler();
  } catch (e) {
    console.error("[backup-sidecar] no se pudo arrancar el backup automático:", (e as Error).message);
  }

  // Worker de CAMPAÑAS comerciales. Apagado salvo CAMPANAS_WORKER=on, así que
  // desplegar esto no empieza a enviar nada por sí solo.
  try {
    arrancarWorkerCampanas();
  } catch (e) {
    console.error("[campanas] no se pudo arrancar el worker:", (e as Error).message);
  }

  /**
   * Repaso de TOMAS MANUALES anteriores a este arranque: chats de campaña en los
   * que el último mensaje que salió lo escribió una persona. Ver
   * `campanas/manual.ts`. No envía nada a nadie: solo para la automatización.
   */
  try {
    repasarTomasManuales();
  } catch (e) {
    console.error("[campanas] no se pudo repasar las tomas manuales:", (e as Error).message);
  }

  console.log(`[http] Sidecar WhatsApp escuchando en http://${config.host}:${config.port}`);
  // Publicar está acotado a src/wa/send.ts (envío manual desde el teléfono
  // flotante y, si CAMPANAS_WORKER=on, el worker de campañas). Todo lo demás
  // —incluido Fransua— sigue sin poder ni nombrar la API de publicación.
  console.log("[info] Publicación acotada a src/wa/send.ts (check:nosend).");
}

/**
 * Cierre ORDENADO (cada despliegue manda SIGTERM): antes salía al instante y
 * podía cortar a medias el guardado de las credenciales de Baileys (riesgo de
 * tener que re-escanear el QR). Ahora espera a que termine (tope 4 s), cierra el
 * socket y sale. Railway da ~10 s antes de matar el contenedor.
 */
let cerrando = false;
function shutdown(): void {
  if (cerrando) return;
  cerrando = true;
  console.log("[info] Cerrando sidecar WhatsApp…");
  void esperarGuardadoCreds()
    .catch(() => {})
    .finally(() => {
      stopWhatsapp();
      setTimeout(() => process.exit(0), 300).unref?.();
    });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Resiliencia en producción: un error async suelto (Baileys, tarea de fondo…) NO
// debe tumbar el proceso — el servidor HTTP sigue sirviendo intel/agenda/calendar.
process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[uncaughtException]", err);
});

main().catch((err) => {
  console.error("[fatal] El sidecar no pudo arrancar:", err);
  process.exit(1);
});
