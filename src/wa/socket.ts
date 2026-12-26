/**
 * Fachada READ-ONLY sobre Baileys. Este módulo es el ÚNICO que toca el
 * WASocket, y lo mantiene privado: hacia fuera solo expone lectura
 * (estado, QR, registro de listeners, foto de perfil, descarga de media).
 *
 * GARANTÍA DE PRODUCTO: este servicio jamás publica nada hacia WhatsApp.
 * No existe ninguna superficie para hacerlo — y `scripts/check-nosend.ts`
 * verifica que los tokens de la API de publicación de Baileys no aparezcan
 * en ningún fichero de `src/`.
 *
 * Ciclo de vida de la conexión (la decisión vive en ./reconexion.ts):
 *  - QR nuevo → estado "needs_qr" + dataURL disponible para la UI.
 *  - restartRequired (515, justo después de escanear) → socket nuevo AL
 *    MOMENTO, tras terminar de guardar las credenciales. Con espera, el móvil
 *    da la vinculación por fallida (incidente 11-09-2026).
 *  - QR caducado sin escanear (408 en "needs_qr") → QR nuevo a los 3 s.
 *  - Otro cierre recuperable (red, 428, 500…) → backoff exponencial 1 s → 60 s.
 *  - loggedOut (desvinculado desde el móvil) → se limpia data/auth y se
 *    arranca de cero, lo que produce un QR fresco.
 *  - Al cerrarse, el QR se retira: la UI nunca enseña uno caducado.
 */
import makeWASocket, {
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  Browsers,
  downloadMediaMessage,
  ALL_WA_PATCH_NAMES,
  type BaileysEventMap,
  type WAMessage,
  type WASocket,
} from "baileys";
import pino from "pino";
import QRCode from "qrcode";
import fs from "node:fs";
import { config } from "../config";
import { getMeta, setMeta } from "../db/db";
import { isGroupJid, isNewsletterJid } from "./jidPhone";
import type { WaConnectionState } from "../shared/whatsapp-contracts";
import type { GroupMetadata } from "baileys";
import { TOPE_BACKOFF_MS, caidaVisible, decidirCierre, inicioCaida } from "./reconexion";

const log = pino({ level: "info", base: undefined });
/**
 * Baileys es muy verboso. Se enseñan sus warnings/errores y, de nivel info,
 * SOLO lo que cuenta del historial y de la sincronización inicial: el 11-09-2026
 * el volcado del móvil no llegó a la base y no había forma de saber en qué paso
 * se había quedado, porque Baileys lo narra a nivel info.
 */
const INFO_INTERESANTE = /histor|sync|Syncing|Online|Awaiting|buffer|offline|dropping|logging in|opened connection/i;
const baileysLog = pino({
  level: "info",
  base: undefined,
  hooks: {
    logMethod(args, method, level) {
      if (level < 40) {
        const msg = typeof args[0] === "string" ? args[0] : typeof args[1] === "string" ? args[1] : "";
        if (!INFO_INTERESANTE.test(msg)) return;
      }
      method.apply(this, args as Parameters<typeof method>);
    },
  },
});

/* ----------------------- estado privado del módulo ----------------------- */

let sock: WASocket | null = null;
let state: WaConnectionState = "connecting";
let qrDataUrl: string | null = null;
let me: { jid: string; name: string; lid: string | null } | null = null;

let reconnectDelayMs = 1_000;
let reconnectTimer: NodeJS.Timeout | null = null;
let starting = false;
let shuttingDown = false;
/** Cola de guardados de credenciales (ver creds.update en startWhatsapp). */
let guardadoCreds: Promise<void> = Promise.resolve();
/** Última reconexión inmediata por 515 (ver ./reconexion.ts). */
let ultimoReinicioYaMs = 0;
/** Desde cuándo falta la sesión (epoch s). undefined = aún sin leer de la base. */
let caidaDesde: number | null | undefined;

type EventRegistration = {
  event: keyof BaileysEventMap;
  handler: (payload: never) => void;
};
/** Listeners externos (ingesta, avatares…), re-adjuntados en cada socket nuevo. */
const registrations: EventRegistration[] = [];

type StateListener = (s: WaConnectionState) => void;
const stateListeners: StateListener[] = [];

/** Se guarda en la base para que un reinicio en plena caída no la ponga a cero. Nunca lanza. */
function anotarCaida(estado: WaConnectionState): void {
  try {
    if (caidaDesde === undefined) caidaDesde = Number(getMeta("wa_caido_desde")) || null;
    const sig = inicioCaida(caidaDesde, estado, Math.floor(Date.now() / 1000));
    if (sig === caidaDesde) return;
    caidaDesde = sig;
    setMeta("wa_caido_desde", sig === null ? "" : String(sig));
  } catch (err) {
    log.warn({ err: (err as Error).message }, "wa: no se pudo anotar desde cuándo falta la sesión");
  }
}

function setState(next: WaConnectionState): void {
  anotarCaida(next); // antes del corte de abajo: se arranca ya en «connecting»
  if (state === next) return;
  state = next;
  log.info({ state: next }, "wa: cambio de estado");
  for (const fn of stateListeners) fn(next);
}

/* ------------------------------ API pública ------------------------------ */

export function getWaState(): WaConnectionState {
  return state;
}

export function getQrDataUrl(): string | null {
  return qrDataUrl;
}

/** Desde cuándo (epoch s) no hay sesión, o null si la hay o el corte no llega a 3 minutos. */
export function getCaidoDesde(): number | null {
  return caidaVisible(caidaDesde ?? null, Math.floor(Date.now() / 1000));
}

/** Nuestra cuenta: jid con teléfono, nombre y, si WhatsApp lo dio al abrir, nuestro @lid. */
export function getMe(): { jid: string; name: string; lid: string | null } | null {
  return me;
}

/** Suscripción a cambios de estado (banner de conexión, SSE en Fase 1). */
export function onStateChange(fn: StateListener): void {
  stateListeners.push(fn);
}

/**
 * Registra un listener de eventos Baileys. Sobrevive a reconexiones:
 * la fachada lo re-adjunta a cada socket nuevo.
 */
export function onWaEvent<K extends keyof BaileysEventMap>(
  event: K,
  handler: (payload: BaileysEventMap[K]) => void
): void {
  registrations.push({ event, handler: handler as (payload: never) => void });
  if (sock) sock.ev.on(event, handler);
}

/**
 * Socket activo, SOLO para el módulo de envío manual (src/wa/send.ts — el único
 * fichero donde el guardián check:nosend permite la API de publicación).
 * Devuelve null si no hay conexión abierta.
 */
export function getActiveSocket(): WASocket | null {
  return state === "open" ? sock : null;
}

/** URL de la foto de perfil de un JID, o null (sin foto / oculta / sin conexión). */
export async function fetchProfilePicture(jid: string): Promise<string | null> {
  if (!sock || state !== "open") return null;
  try {
    return (await sock.profilePictureUrl(jid, "image")) ?? null;
  } catch {
    return null; // 404 típico: el contacto no tiene foto o la restringe.
  }
}

/**
 * Pregunta a WhatsApp el LID (identificador oculto) de unos teléfonos.
 *
 * Es una consulta USync de SOLO LECTURA — la misma que hace la app al abrir un
 * contacto para saber si está en WhatsApp: NO escribe, NO notifica al contacto y
 * no aparece en su móvil. Sirve para cerrar el círculo de los chats `@lid` cuyo
 * número no pudimos rescatar de `senderPn` (ver wa/lidMap.ts): sabiendo el LID
 * de un teléfono del CRM, se identifica su conversación oculta.
 *
 * Devuelve [] si no hay conexión. Nunca lanza.
 */
export async function lookupLids(
  jids: string[]
): Promise<Array<{ jid: string; exists: boolean; lid: string | null }>> {
  if (!sock || state !== "open" || jids.length === 0) return [];
  try {
    const res = await sock.onWhatsApp(...jids);
    return (res ?? []).map((r) => ({
      jid: String((r as { jid?: unknown }).jid ?? ""),
      exists: Boolean((r as { exists?: unknown }).exists),
      lid: (r as { lid?: unknown }).lid ? String((r as { lid?: unknown }).lid) : null,
    }));
  } catch {
    return [];
  }
}

/**
 * Pide a WhatsApp un tramo de historial ANTERIOR a un mensaje dado (on-demand).
 * NO envía nada a ningún contacto: es una petición de datos al servidor de
 * WhatsApp; la respuesta llega de forma asíncrona como `messaging-history.set`
 * (syncType ON_DEMAND) y la ingiere el handler normal. Devuelve false si no hay
 * conexión o la petición falla.
 */
export async function requestOlderHistory(
  key: { remoteJid: string; id: string; fromMe: boolean },
  oldestTsSeconds: number,
  count = 50
): Promise<boolean> {
  if (!sock || state !== "open") return false;
  try {
    // El proto espera milisegundos (oldestMsgTimestampMs).
    await sock.fetchMessageHistory(count, key, oldestTsSeconds * 1000);
    return true;
  } catch (err) {
    log.warn({ err: (err as Error).message }, "wa: fetchMessageHistory falló");
    return false;
  }
}

/**
 * Pide a WhatsApp que nos avise de la PRESENCIA de un contacto («en línea»,
 * «escribiendo…», «grabando audio…»). Es lo que hace WhatsApp Web al abrir un
 * chat: una suscripción de lectura, no publica nada nuestro (nuestra propia
 * presencia sigue sin enviarse nunca, ver markOnlineOnConnect). Nunca lanza.
 */
export async function suscribirPresencia(jid: string): Promise<boolean> {
  if (!sock || state !== "open" || !jid || isGroupJid(jid)) return false;
  try {
    await sock.presenceSubscribe(jid);
    return true;
  } catch {
    return false;
  }
}

/** Metadatos de un grupo (asunto, participantes). Solo lectura; null sin conexión o si falla. */
export async function metadatosDeGrupo(jid: string): Promise<GroupMetadata | null> {
  if (!sock || state !== "open" || !isGroupJid(jid)) return null;
  try {
    return await sock.groupMetadata(jid);
  } catch {
    return null;
  }
}

/** Descarga el contenido multimedia de un mensaje (imágenes en Fase 1). */
export async function downloadMedia(msg: WAMessage): Promise<Buffer> {
  const result = await downloadMediaMessage(
    msg,
    "buffer",
    {},
    { logger: baileysLog, reuploadRequest: requireSock().updateMediaMessage }
  );
  return result as Buffer;
}

/** Arranca (o re-arranca) la conexión. Idempotente frente a llamadas solapadas. */
export async function startWhatsapp(): Promise<void> {
  if (starting || shuttingDown) return;
  starting = true;
  try {
    setState("connecting");
    const { state: authState, saveCreds } = await useMultiFileAuthState(config.authDir);

    let version: [number, number, number] | undefined;
    try {
      // Con tope: si esta consulta se colgaba, `starting` quedaba encendido y no se reconectaba nunca.
      version = (
        await Promise.race([
          fetchLatestBaileysVersion(),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 5_000)),
        ])
      ).version;
    } catch {
      version = undefined; // sin red: Baileys usa su versión embebida
    }

    const s = makeWASocket({
      version,
      auth: {
        creds: authState.creds,
        keys: makeCacheableSignalKeyStore(authState.keys, baileysLog),
      },
      logger: baileysLog,
      // Nunca aparecemos "en línea": el móvil sigue recibiendo notificaciones
      // y no delatamos presencia del sidecar.
      markOnlineOnConnect: false,
      // OJO: NO activar syncFullHistory — con Baileys 6.7.x los servidores de
      // WhatsApp cortan el registro con 428 "Precondition Required" (verificado
      // 2026-07-16 con scripts/debug-wa.ts). Sin él, el emparejamiento entrega
      // igualmente el volcado de historial reciente; si algún día hace falta
      // más profundidad, existe fetchMessageHistory bajo demanda.
      //
      // Solo ignoramos NEWSLETTERS a nivel de socket. Los GRUPOS entran desde el
      // 2026-09-11 (decisión del usuario: que se parezca a WhatsApp Web). NO
      // ignoramos "todo lo que no sea @s.whatsapp.net": eso tiraba el push del
      // history-sync (que puede enrutarse por el propio JID/broadcast) y los
      // mensajes 1-a-1 con direccionamiento nuevo @lid. El filtrado fino (qué se
      // GUARDA) vive en ingestCore.ts (isStorableChatJid), no aquí.
      shouldIgnoreJid: (jid: string) => isNewsletterJid(jid),
      /**
       * ⚠️ CAUSA RAÍZ del historial que nunca llegaba (11-09-2026): en baileys
       * 6.7.23, si no se pasa esta función, `lib/Socket/index.js` la deduce como
       * `() => !!syncFullHistory`. Con `syncFullHistory` a false (obligado por el
       * 428 de arriba) Baileys DESCARTABA todos los avisos de historial del móvil
       * («History sync is disabled by config») y `messaging-history.set` no se
       * emitió jamás en esta base. Se procesan todos: reciente, inicial, a
       * demanda y nombres; el volcado completo no llega porque no se pide.
       */
      shouldSyncHistoryMessage: () => true,
      browser: Browsers.windows("Dashboard CSA"),
      generateHighQualityLinkPreview: false,
    });
    sock = s;

    // Guardados en fila: el reinicio del 515 espera a que el último termine,
    // para abrir el socket nuevo con las credenciales recién emparejadas.
    s.ev.on("creds.update", () => {
      guardadoCreds = guardadoCreds
        .then(() => saveCreds())
        .catch((err) => log.error({ err: (err as Error).message }, "wa: no se pudieron guardar las credenciales"));
    });
    s.ev.on("connection.update", (update) => {
      void handleConnectionUpdate(s, update);
    });
    for (const { event, handler } of registrations) {
      s.ev.on(event, handler as never);
    }
  } catch (err) {
    // Fallo al iniciar (red caída, auth corrupta, versión…): NO propagamos —
    // dejamos el estado en "close" y reintentamos solos con backoff. Así el
    // sidecar nunca se queda sin Baileys por un tropiezo de arranque.
    log.error({ err: (err as Error).message }, "wa: fallo al iniciar; reintento con backoff");
    setState("close");
    scheduleReconnect();
  } finally {
    starting = false;
  }
}

/**
 * Programa una reconexión. Por defecto, backoff exponencial (1 s → 60 s);
 * handleConnectionUpdate pasa lo que decida ./reconexion.ts.
 */
function scheduleReconnect(
  ms: number = reconnectDelayMs,
  siguienteMs: number = Math.min(reconnectDelayMs * 2, TOPE_BACKOFF_MS)
): void {
  if (shuttingDown) return;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void startWhatsapp();
  }, ms);
  reconnectDelayMs = siguienteMs;
}

/**
 * Borra la sesión (data/auth) y re-arranca para forzar un QR nuevo.
 * Usado por POST /session/reset y automáticamente tras un loggedOut.
 */
export async function resetSession(): Promise<void> {
  // Una reconexión en espera abriría un segundo socket encima del nuevo.
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  teardownSocket();
  fs.rmSync(config.authDir, { recursive: true, force: true });
  fs.mkdirSync(config.authDir, { recursive: true });
  me = null;
  qrDataUrl = null;
  reconnectDelayMs = 1_000;
  await startWhatsapp();
}

/** Cierre ordenado del proceso (Ctrl+C / shutdown del .bat). */
/**
 * SINCRONIZA EL ESTADO DE LOS CHATS (leído, archivado, fijado, silenciado,
 * etiquetas) desde WhatsApp. Solo PIDE datos: no envía nada.
 *
 * ⚠️ Por qué hace falta (09-10-2026): Baileys solo hace esta sincronización
 * inicial si le llega el aviso de historial en los 20 s siguientes a conectar.
 * Tras re-vincular el 05-10 no llegó («Timeout in AwaitingInitialSync») y no lo
 * volvió a intentar: en `/data/auth` no había ni una versión guardada del
 * estado, así que lo que Fran leía en el móvil NUNCA llegaba al teléfono
 * flotante y los globos de no leídos se quedaban congelados. Con versiones ya
 * guardadas, esto solo trae lo que falte; después, WhatsApp avisa de cada
 * cambio y Baileys lo aplica solo.
 */
export async function sincronizarEstadoChats(): Promise<boolean> {
  if (!sock || state !== "open") return false;
  try {
    await sock.resyncAppState(ALL_WA_PATCH_NAMES, false);
    return true;
  } catch (err) {
    log.warn({ err: (err as Error).message }, "wa: no se pudo sincronizar el estado de los chats");
    return false;
  }
}

/** Espera a que terminen de guardarse las credenciales (cierre ordenado). */
export async function esperarGuardadoCreds(maxMs = 4_000): Promise<void> {
  await Promise.race([guardadoCreds, new Promise<void>((r) => setTimeout(r, maxMs))]);
}

export function stopWhatsapp(): void {
  shuttingDown = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  teardownSocket();
  setState("close");
}

/* ------------------------------ internos --------------------------------- */

function requireSock(): WASocket {
  if (!sock) throw new Error("Socket WhatsApp no iniciado.");
  return sock;
}

function teardownSocket(): void {
  if (!sock) return;
  try {
    sock.ev.removeAllListeners("connection.update");
    sock.end(undefined);
  } catch {
    // el socket puede estar ya cerrado; irrelevante
  }
  sock = null;
}

async function handleConnectionUpdate(
  s: WASocket,
  update: Partial<BaileysEventMap["connection.update"]>
): Promise<void> {
  // Un socket ya sustituido no decide nada: su QR o su cierre tumbarían al bueno.
  // (Solo la conexión: sus mensajes y credenciales sí se guardan, WhatsApp no los repite.)
  if (s !== sock) return;
  const { connection, lastDisconnect, qr } = update;

  if (qr) {
    let png: string | null = null;
    try {
      png = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
    } catch (err) {
      log.error({ err }, "wa: error generando dataURL del QR");
    }
    if (s !== sock) return; // se cerró mientras se pintaba
    qrDataUrl = png;
    setState("needs_qr");
  }

  if (connection === "open") {
    qrDataUrl = null;
    reconnectDelayMs = 1_000;
    const user = sock?.user;
    me = user ? { jid: user.id, name: user.name ?? "", lid: user.lid ?? null } : null;
    setState("open");
    log.info({ me }, "wa: sesión abierta");
  }

  if (connection === "close") {
    const statusCode = (
      lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
    )?.output?.statusCode;

    if (shuttingDown) return;

    const estadoPrevio = state;
    // Un QR de un socket cerrado ya no sirve: que la UI no lo enseñe.
    qrDataUrl = null;

    const decision = decidirCierre({
      statusCode,
      estadoPrevio,
      retrasoMs: reconnectDelayMs,
      ahoraMs: Date.now(),
      ultimoReinicioYaMs,
    });

    if (decision.accion === "reset") {
      // Desvinculado desde el móvil: las credenciales ya no valen.
      log.warn("wa: sesión desvinculada remotamente — limpiando auth y pidiendo QR nuevo");
      await resetSession();
      return;
    }

    if (decision.accion === "ya") {
      log.info({ statusCode, estadoPrevio }, "wa: WhatsApp pide reiniciar la conexión — reconecto al momento");
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      teardownSocket();
      ultimoReinicioYaMs = Date.now();
      await guardadoCreds;
      void startWhatsapp();
      return;
    }

    setState("close");
    log.warn({ statusCode, estadoPrevio, retryInMs: decision.ms }, "wa: conexión cerrada, reintentando");
    teardownSocket();
    scheduleReconnect(decision.ms, decision.siguienteMs);
  }
}
