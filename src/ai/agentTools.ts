/**
 * IDEA 2b — Fransua AGÉNTICO: en vez de recibir todo el contexto pre-inyectado,
 * DECIDE sobre la marcha qué consultar mediante HERRAMIENTAS y responde en bucle
 * multi-turno. Las tools de LECTURA reutilizan los endpoints ya montados
 * (contexto-360 del lead, retrato del negocio, búsqueda de leads).
 *
 * FRANSUA EJECUTOR: además de leer, ahora PUEDE CREAR cosas para Fran —
 * eventos de agenda, recordatorios y avisos/notificaciones. Todo aterriza en
 * `calendar_events` (la agenda que se ve en el dashboard Y se espeja a Google
 * Calendar → notificación en el iPhone de Fran). Cada creación se AUDITA con el
 * actor real (idea 4). Si a Fransua le falta un dato obligatorio (título, fecha…)
 * NO inventa: el prompt le obliga a preguntar antes de llamar a la herramienta.
 *
 * maxTurns acotado para topar coste/latencia. Registra consumo igual que runText.
 *
 * BLINDAJE (13-10-2026): mismas opciones que runText (opcionesBlindadas en
 * agent.ts: verbatimPrompts, cwd vacío, sin memoria ni conectores) MÁS el MCP
 * propio «fransua», que strictMcpConfig respeta porque llega en mcpServers. No
 * se le quitan las herramientas integradas (tools: []) como en runText: con el
 * SDK 0.3.296 Fransua carga las suyas a través de ToolSearch (visto en el banco
 * scripts/test-canario-verbatim.ts), y sin ella se quedaría sin herramientas.
 */
import { query, createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { ensureClaudeAuth } from "../brain/secrets";
import { logUsage } from "../brain/usage";
import { suggestModel, opcionesBlindadas, comoDato, avisoDelCli } from "./agent";
import { comprobarCupo, vigilarCupo, ERROR_USO_EXTRA } from "./cupo";
import { getLeadContext360 } from "../brain/leadContext";
import { getBusinessSnapshot } from "../brain/businessSnapshot";
import { getObjeciones } from "../brain/objeciones";
import { getOrigenCampana } from "../brain/origenCampana";
import { getLeadsFiltrados } from "../brain/leadsFiltro";
import { getAlumnosListado, textoAlumnosListado } from "../brain/alumnosListado";
import { getDatos, postArchivo, textoDatos, type ArchivoFabricado } from "../brain/datosDashboard";
import { listPreguntas } from "../brain/preguntas";
import { getObjecionesClinicas } from "../brain/objecionesClinicas";
import { getIntelSnapshot } from "../brain/intelCache";
import { getSupabase, brainConfigured } from "../brain/supabase";
import { createAgendaEvent } from "../brain/agenda";
import { insertConPhone } from "../brain/phoneColumn";
import { logActionAudit } from "../brain/audit";
import { storeLeccion } from "../brain/lecciones";
import { getDb } from "../db/db";
import { getWaState } from "../wa/socket";
import { getDireccionesRecogidas } from "../brain/direcciones";
import { buscarConocimiento, temasConocimiento } from "../brain/conocimientoFuente";
import {
  avisoConexion,
  direccionesEnChats,
  fmtInstante,
  mensajesDelPeriodo,
  rangoMadrid,
  ultimoMensajeTs,
  type DireccionEnChat,
} from "../brain/mensajesPeriodo";

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** Tope de 45.000 caracteres: por encima de 50.000 el SDK guarda la salida en un fichero y pide `Read`, que Fransua no tiene. */
const TOPE_SALIDA = 45_000;
const txt = (text: string) => ({
  content: [{
    type: "text" as const,
    text: text.length > TOPE_SALIDA
      ? `${text.slice(0, TOPE_SALIDA)}\n…[recortado: ${text.length - TOPE_SALIDA} caracteres más. Afina con filtro/columnas/limite o agrupar, o pide el archivo con generar_archivo, que lleva TODAS las filas.]`
      : text,
  }],
});
const canonPhone = (p?: string) => (p ? String(p).replace(/\D/g, "").slice(-9) : "");

/** Fecha legible en zona Europe/Madrid para las confirmaciones. */
function fmtMadrid(d: Date): string {
  try {
    return d.toLocaleString("es-ES", {
      timeZone: "Europe/Madrid",
      weekday: "short",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return d.toISOString();
  }
}

type LeadRef = { source_row: number | null; jid: string | null; phone: string | null; display_name: string | null };

/**
 * Resuelve el lead de una acción de Fransua (evento, recordatorio, aviso).
 *
 * ⚠️ IDENTIDAD = TELÉFONO (regla del usuario, 27-07-2026). La fila del Sheet es
 * posicional y se desplaza al borrar filas por encima (10-09-2026: un evento con
 * Marta Cuadra acabó enseñando a Nerea Lobe). Por eso:
 *  1. Si viene el teléfono, manda él.
 *  2. Si solo viene la fila, se traduce a teléfono con `lead_directory`: la MISMA
 *     foto del CRM de la que `buscar_leads` sacó esa fila, así que fila y
 *     teléfono son de la misma persona.
 *     Antes se buscaba el CHAT por `chat_intel.source_row`, que es el enlace
 *     chat↔fila y puede ir desfasado tras borrar filas: el evento heredaba el
 *     teléfono del chat de OTRA persona.
 *  3. El chat (jid) se localiza por ese teléfono.
 * Si no hay forma de saber el teléfono, se guarda sin él y el dashboard lo
 * enseña como vínculo dudoso: nunca se inventa.
 */
async function resolveLeadRef(
  sb: ReturnType<typeof getSupabase>,
  opts: { sourceRow?: number | null; telefono?: string | null }
): Promise<LeadRef> {
  const cols = "jid,phone,display_name,source_row";
  const n = Number(opts.sourceRow);
  const sr = opts.sourceRow != null && Number.isInteger(n) && n > 0 ? n : null;
  let phone = canonPhone(opts.telefono ?? undefined);
  let nombre: string | null = null;
  if (!phone && sr != null) {
    try {
      const d = getDb().prepare("SELECT phone, name FROM lead_directory WHERE source_row = ?").get(sr) as { phone: string | null; name: string | null } | undefined;
      phone = canonPhone(d?.phone ?? undefined);
      nombre = d?.name ?? null;
    } catch {
      /* sin directorio: se guarda sin teléfono (vínculo dudoso, nunca inventado) */
    }
  }
  if (phone.length >= 9) {
    const { data } = await sb.from("chat_intel").select(cols).eq("phone", phone).order("last_ts", { ascending: false }).limit(1);
    const r = (data?.[0] ?? null) as { jid?: string | null; display_name?: string | null; source_row?: number | null } | null;
    return { source_row: sr ?? r?.source_row ?? null, jid: r?.jid ?? null, phone, display_name: r?.display_name ?? nombre };
  }
  return { source_row: sr, jid: null, phone: null, display_name: nombre };
}

/* -------------------------------------------------------------------------- */
/* Herramientas de LECTURA (estáticas)                                        */
/* -------------------------------------------------------------------------- */

const fichaLead = tool(
  "ficha_lead",
  "Ficha 360 de UN lead por su teléfono: estado en el CRM, producto, fechas, propuesta/venta y si es alumno. Úsala cuando la pregunta trate de una persona concreta.",
  { telefono: z.string().describe("teléfono del lead (9 dígitos, o con prefijo)") },
  async (args: { telefono: string }) => {
    const texto = await getLeadContext360(args.telefono);
    return txt(texto ?? "No hay ficha en el CRM para ese teléfono.");
  }
);

const fotoNegocio = tool(
  "foto_negocio",
  "Retrato del negocio HOY: embudo, cola activa por nivel, base a reactivar, renovaciones, ingresos del mes y alumnos. Úsala para preguntas sobre el estado global de la cartera.",
  {},
  async () => {
    const texto = await getBusinessSnapshot();
    return txt(texto ?? "No disponible ahora mismo.");
  }
);

const buscarLeads = tool(
  "buscar_leads",
  "Busca leads en la inteligencia de conversaciones por un TEXTO (tema, interés, producto, campaña…). Devuelve, por cada coincidencia, su NOMBRE, su sourceRow (nº de fila en el CRM) y su teléfono. Úsalo para armar un conjunto de leads — p.ej. para luego abrir una vista filtrada en el CRM: necesitas sus sourceRow.",
  { texto: z.string().describe("qué buscar, p.ej. 'Black Friday', 'financiación', 'certificación'") },
  async (args: { texto: string }) => {
    if (!brainConfigured()) return txt("Inteligencia no disponible.");
    const q = (args.texto ?? "").toLowerCase().trim();
    // Desde la foto compartida (ver brain/intelCache.ts): antes cada pregunta a
    // Fransua que usaba esta tool bajaba 2.000 filas de Supabase.
    const data = await getIntelSnapshot<any>();
    const rows = (data ?? []).filter((r: any) => {
      const ets = Array.isArray(r.etiquetas) ? r.etiquetas.join(" ") : "";
      return `${r.display_name ?? ""} ${r.resumen ?? ""} ${r.producto ?? ""} ${ets}`.toLowerCase().includes(q);
    });
    const lineas = rows.slice(0, 60).map((r: any) => {
      const cliente = Array.isArray(r.etiquetas) && r.etiquetas.some((e: any) => String(e).toLowerCase() === "cliente") ? " · CLIENTE" : "";
      const fila = r.source_row != null ? ` (fila ${r.source_row})` : " (sin fila CRM)";
      const tel = r.phone ? ` · tel ${r.phone}` : "";
      return `- ${r.display_name ?? "?"}${fila}${tel} · ${r.temperatura ?? "?"}${r.producto ? ` · ${r.producto}` : ""}${cliente}`;
    });
    const out = rows.length
      ? `${rows.length} leads coinciden con "${args.texto}" (máx 60 listados; para vistas del CRM usa el TELÉFONO como identidad, la fila solo como apoyo):\n${lineas.join("\n")}`
      : `Ningún lead coincide con "${args.texto}".`;
    return txt(out);
  }
);

/** Fecha corta dd/MM/yyyy en Madrid a partir de epoch SEGUNDOS. */
function fmtDay(tsSec: number | null | undefined): string {
  if (!tsSec) return "?";
  try {
    return new Date(tsSec * 1000).toLocaleDateString("es-ES", { timeZone: "Europe/Madrid", day: "2-digit", month: "2-digit", year: "numeric" });
  } catch {
    return "?";
  }
}

/**
 * conversacion_lead — cuenta los mensajes de WhatsApp intercambiados con UN
 * lead (fuente autoritativa: la BD local de mensajes, 60k+). Resuelve el chat
 * por teléfono (9 díg) o por nombre; si el nombre casa con varios, los lista
 * para que Fransua repregunte en vez de adivinar.
 */
const conversacionLead = tool(
  "conversacion_lead",
  "Cuenta los mensajes de WhatsApp intercambiados con UN lead (por su NOMBRE o su TELÉFONO): total de mensajes, cuántos enviaste tú (Fran) y cuántos te escribió, primer y último contacto, y en cuántos días distintos hubo conversación. Úsala para preguntas como «¿cuántas conversaciones/mensajes he tenido con X?». Si el nombre coincide con varias personas, te devuelve la lista para que preguntes cuál.",
  { lead: z.string().describe("nombre (aunque sea parcial) o teléfono del lead") },
  async (args: { lead: string }) => {
    const raw = String(args.lead ?? "").trim();
    if (!raw) return txt("Dime el nombre o el teléfono del lead.");
    let db: ReturnType<typeof getDb>;
    try { db = getDb(); } catch { return txt("La base de datos de conversaciones no está disponible ahora mismo."); }
    const phone = canonPhone(raw);
    let chats: Array<{ jid: string; display_name: string | null; phone: string | null }> = [];
    if (phone.length >= 9) {
      chats = db.prepare("SELECT jid, display_name, phone FROM chats WHERE phone = ? AND alias_of IS NULL").all(phone) as typeof chats;
    }
    if (chats.length === 0) {
      // Búsqueda por nombre (case-insensitive, contiene).
      chats = db
        .prepare("SELECT jid, display_name, phone FROM chats WHERE alias_of IS NULL AND display_name IS NOT NULL AND lower(display_name) LIKE ? ORDER BY last_message_at DESC LIMIT 12")
        .all(`%${raw.toLowerCase()}%`) as typeof chats;
    }
    if (chats.length === 0) return txt(`No encuentro ninguna conversación de WhatsApp con «${raw}». Puede que no esté en el histórico o que el nombre/teléfono no coincida.`);
    if (chats.length > 1) {
      const lista = chats.map((c) => `- ${c.display_name ?? "(sin nombre)"}${c.phone ? ` · ${c.phone}` : ""}`).join("\n");
      return txt(`«${raw}» coincide con ${chats.length} conversaciones. ¿Cuál de estas?\n${lista}\n(Dímelo por teléfono para que no haya duda.)`);
    }
    const c = chats[0];
    const row = db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(from_me),0) AS fm, MIN(ts) AS first, MAX(ts) AS last, COUNT(DISTINCT date(ts,'unixepoch')) AS dias FROM messages WHERE chat_jid = ?")
      .get(c.jid) as { n: number; fm: number; first: number | null; last: number | null; dias: number };
    const total = row.n;
    if (total === 0) return txt(`Con ${c.display_name ?? raw} hay una ficha de chat pero 0 mensajes en el histórico.`);
    const tuyos = row.fm;
    const suyos = total - tuyos;
    return txt(
      `Conversación con ${c.display_name ?? raw}${c.phone ? ` (${c.phone})` : ""}:\n` +
        `- ${total} mensajes en total: ${tuyos} los enviaste tú, ${suyos} te los escribió.\n` +
        `- Repartidos en ${row.dias} día(s) distintos con actividad.\n` +
        `- Primer mensaje: ${fmtDay(row.first)} · último: ${fmtDay(row.last)}.`
    );
  }
);

/** Temperaturas que indican que un dormido AÚN se puede reactivar. */
const REACTIVABLES = new Set(["caliente", "templado"]);

/**
 * dormidos_reactivables — leads dormidos (≥N días sin hablar) cuya última
 * conversación fue en el año pedido y que, según su conversación (temperatura +
 * resumen), tienen capacidad de reactivarse. Excluye clientes/alumnos. Fuente:
 * chat_intel (Supabase). "de 2025" = su última conversación cae en 2025 (=
 * dormido desde 2025); se explicita para no inducir a error.
 */
/**
 * LEADS DEL CRM por estado del embudo / temperatura / recencia (ultra-
 * omnipresencia 2026-07-30): la carencia nº1 medida en la batería de 100
 * preguntas — "ábreme los de Propuesta enviada", "los calientes del pipeline",
 * "los que escribieron esta semana" — era imposible: buscar_leads solo ve el
 * TEXTO de las conversaciones. Cruza `lead_directory` (estado EXACTO del Sheet,
 * sincronizado cada 20 min por el matching) con `chat_intel` (temperatura y
 * último mensaje) por sourceRow/teléfono.
 */
const leadsDelCrm = tool(
  "leads_del_crm",
  "Filtra los leads del CRM por ESTADO del embudo (Sin contactar, Contactado, En conversación, Propuesta enviada, Futuro, Compra, No cualifica), por TEMPERATURA de la conversación (caliente/templado/frio) y/o por RECENCIA (silencio_max_dias = solo los que escribieron hace ≤N días). Devuelve nombre, fila (sourceRow), teléfono, estado y temperatura — justo lo que necesitas para abrir una vista del CRM con [[VISTA_CRM]]. Combina filtros libremente. Para filtrar por ORIGEN o por FECHA DE ENTRADA, o para sacar un CSV, usa leads_filtrados.",
  {
    estado: z.string().optional().describe("estado del embudo tal cual el CRM, p.ej. 'Propuesta enviada' (contiene, sin acentos)"),
    temperatura: z.enum(["caliente", "templado", "frio"]).optional().describe("temperatura de la conversación (intel de Fransua)"),
    silencio_max_dias: z.number().optional().describe("solo leads cuyo ÚLTIMO mensaje sea de hace ≤N días (p.ej. 7 = esta semana)"),
    limit: z.number().optional().describe("máx resultados (por defecto 60)"),
  },
  async (args: { estado?: string; temperatura?: "caliente" | "templado" | "frio"; silencio_max_dias?: number; limit?: number }) => {
    const norm = (s: unknown) =>
      String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
    const db = getDb();
    const dir = db.prepare("SELECT source_row, phone, name, estado FROM lead_directory").all() as {
      source_row: number; phone: string | null; name: string | null; estado: string | null;
    }[];
    if (dir.length === 0) return txt("El directorio del CRM aún no está sincronizado (espera unos minutos).");

    // Intel por teléfono/fila para temperatura y recencia (best-effort).
    const intel = new Map<string, { temperatura: string | null; last_ts: number | null }>();
    if (brainConfigured()) {
      try {
        const data = await getIntelSnapshot<any>(); // foto compartida, ver brain/intelCache.ts
        // ⚠️ GANA LA FILA MÁS RECIENTE. Hay 6 teléfonos y 13 source_row con más
        // de una fila en chat_intel (chats gemelos @lid + <tel>@s.whatsapp.net).
        // La foto viene ordenada por last_ts DESC, así que la primera que se ve
        // de cada clave es la buena: si se sobrescribiera, mandaría la MÁS VIEJA
        // y Fransua vería "frío" de hace un año en un lead que hoy está templado.
        for (const r of (data ?? []) as { source_row: number | null; phone: string | null; temperatura: string | null; last_ts: number | null }[]) {
          const v = { temperatura: r.temperatura, last_ts: r.last_ts };
          if (r.phone && !intel.has(String(r.phone))) intel.set(String(r.phone), v);
          if (r.source_row != null && !intel.has(`row:${r.source_row}`)) intel.set(`row:${r.source_row}`, v);
        }
      } catch { /* sin intel: el filtro de estado sigue funcionando */ }
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const qEstado = norm(args.estado);
    const out: string[] = [];
    const porEstado = new Map<string, number>();
    let total = 0;
    const limit = Math.min(Math.max(args.limit ?? 60, 1), 100);
    for (const l of dir) {
      if (qEstado && !norm(l.estado).includes(qEstado)) continue;
      const it = (l.phone && intel.get(l.phone)) || intel.get(`row:${l.source_row}`) || null;
      const temp = norm(it?.temperatura);
      if (args.temperatura && temp !== args.temperatura) continue;
      if (args.silencio_max_dias != null) {
        if (!it?.last_ts) continue;
        if ((nowSec - Number(it.last_ts)) / 86400 > args.silencio_max_dias) continue;
      }
      total++;
      porEstado.set(l.estado ?? "?", (porEstado.get(l.estado ?? "?") ?? 0) + 1);
      if (out.length < limit) {
        const silencio = it?.last_ts ? `${Math.round((nowSec - Number(it.last_ts)) / 86400)}d` : "sin conversación";
        out.push(`- ${l.name ?? "?"} (fila ${l.source_row})${l.phone ? ` · tel ${l.phone}` : ""} · ${l.estado ?? "?"} · ${it?.temperatura ?? "sin intel"} · últ. msg ${silencio}`);
      }
    }
    if (total === 0) return txt("Ningún lead del CRM cumple esos filtros.");
    return txt(
      `${total} leads del CRM cumplen (muestro ${out.length}; para [[VISTA_CRM]] usa sus teléfonos, la fila como apoyo).\nPor estado (ya contado, no lo sumes tú): ${[...porEstado].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(" · ")}\n` +
        out.join("\n")
    );
  }
);

/**
 * LEADS FILTRADOS (27-10-2026) — Fran pedía «los de CRM GESTIÓN JAVI de octubre»
 * y Fransua contestaba que solo podía filtrar por estado: `leads_del_crm` lee el
 * directorio del sidecar, que no tiene origen ni fecha. Esta la sirve el
 * dashboard con el mismo motor que la tabla del CRM, y trae el enlace del CSV.
 */
const leadsFiltrados = tool(
  "leads_filtrados",
  "Filtra el CRM ENTERO por ORIGEN (p. ej. 'CRM GESTIÓN JAVI', 'PUBLI SBA', 'gestion'), ESTADO, PRODUCTO y/o FECHA DE ENTRADA (desde/hasta), con el MISMO motor que la tabla del CRM: cuenta también a quien volvió a entrar por ese origen, y fecha+origen los tiene que cumplir la misma entrada. Devuelve el TOTAL, el reparto por origen y por estado, una muestra con nombre/teléfono/fila y el ENLACE DEL CSV con todos. Úsala SIEMPRE que pidan leads por origen, por fechas, «los que entraron en octubre», «todos menos los del taller», cuántos leads hay de algo, o una lista/CSV/Excel de leads. Varios valores separados por comas.",
  {
    origen: z.string().optional().describe("origen(es) a incluir; casa por «contiene» sin acentos: 'gestion' = CRM GESTIÓN JAVI. Varios: 'publi sba, publi estan'"),
    excluir_origen: z.string().optional().describe("origen(es) a quitar, p. ej. 'gestion, tads' para «todos menos los talleres»"),
    estado: z.string().optional().describe("estado(s) del embudo a incluir, p. ej. 'Sin contactar' o 'propuesta'"),
    excluir_estado: z.string().optional().describe("estado(s) a quitar, p. ej. 'Compra, No cualifica'"),
    producto: z.string().optional().describe("producto(s): 'SBA', 'Certificación', 'Estancia'"),
    desde: z.string().optional().describe("fecha de entrada desde, AAAA-MM-DD, incluida"),
    hasta: z.string().optional().describe("fecha de entrada hasta, AAAA-MM-DD, incluida"),
    texto: z.string().optional().describe("búsqueda por nombre, email o teléfono"),
  },
  async (args: Record<string, string | undefined>) => {
    const r = await getLeadsFiltrados(args);
    if (!r) return txt("No he podido consultar el CRM ahora mismo. No me lo invento: vuelve a preguntarme en un momento.");
    if (!r.ok) return txt("No he podido filtrar: " + (r.error || "error") + ".");
    const ap = r.aplicado;
    const partes: string[] = [];
    if (ap?.origenes.length) partes.push(`origen ∈ {${ap.origenes.join(", ")}}`);
    if (ap?.estados.length) partes.push(`estado ∈ {${ap.estados.join(", ")}}`);
    if (ap?.productos.length) partes.push(`producto ∈ {${ap.productos.join(", ")}}`);
    if (ap?.fecha) partes.push(`entrada ${ap.fecha.from || "…"} → ${ap.fecha.to || "…"}`);
    if (ap?.texto) partes.push(`texto «${ap.texto}»`);
    const reparto = (o: Record<string, number> | undefined) =>
      Object.entries(o ?? {}).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}: ${n}`).join(" · ");
    const muestra = (r.muestra ?? []).map(
      (m) => `- ${m.nombre || "?"} (fila ${m.fila})${m.telefono ? ` · tel ${m.telefono}` : ""} · ${m.estado} · ${m.origen}${m.fecha ? ` (${m.fecha})` : ""}${m.reentrada ? " · reentrada" : ""}`,
    );
    return txt(
      [
        `${r.total} leads cumplen el filtro (el CRM entero, de todos los orígenes y estados, son ${r.totalCrm}) [${partes.join(" · ") || "sin filtros"}].`,
        r.sinCoincidencia?.length ? `⚠️ Sin coincidencia en el CRM: ${r.sinCoincidencia.join(", ")} (revisa cómo se escribe).` : "",
        r.reentradas ? `De ellos, ${r.nuevos} NUEVOS (primera vez; es lo que el dashboard llama «Leads nuevos») y ${r.reentradas} reentradas (ya estaban en el CRM).` : "",
        `Por origen PRINCIPAL (el PRIMERO por el que entró cada persona, como en los informes; la columna Origen de la pantalla enseña el ÚLTIMO, así que puede no coincidir. Úsalo para «qué origen trae más»): ${reparto(r.porOrigenPrincipal) || "—"}`,
        `Por origen de ESTA entrada (cuenta las reentradas): ${reparto(r.porOrigen) || "—"}`,
        `Por estado: ${reparto(r.porEstado) || "—"}`,
        muestra.length ? `Muestra (${muestra.length}${(r.total ?? 0) > muestra.length ? ` de ${r.total}` : ""}):\n${muestra.join("\n")}` : "",
        r.csvUrl
          ? `CSV con TODOS (abre con la sesión de Fran): ${r.csvUrl}\nPara que salga como botón, termina tu respuesta con la línea: [[INFORME]]{"titulo":"Descargar CSV (${r.total} leads)","url":"${r.csvUrl}"}`
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
);

/**
 * ALUMNOS (17-12-2026) — Fran pidió «los alumnos en activo de SBA y
 * Certificación; los sin renovar no, salvo a quien se le acabe en diciembre de
 * 2026 y no renueve» y Fransua contestó que no podía leer la pantalla Alumnos.
 * Esta la sirve el dashboard con la MISMA lógica que esa pantalla. Solo lectura.
 */
const alumnosListado = tool(
  "alumnos_listado",
  "Lee la pantalla ALUMNOS del dashboard (hoja EDICIONES) persona a persona, con la MISMA lógica que esa pantalla: edición, producto, fecha de INICIO, FIN de los 10 meses (con extensiones y pausas), días que quedan, si ha RENOVADO y cuántas veces, estado (en curso, en pausa, por empezar, terminado), teléfono y email. Ordenado por fin más próximo, con el ENLACE DEL CSV. Úsala SIEMPRE que pregunten por alumnos, matriculados, ediciones, quién está activo, a quién se le acaba el curso, renovaciones pendientes o hechas, alumnos en pausa, o pidan una lista/CSV/Excel de alumnos. Por defecto da UNA fila por persona (su matrícula vigente) y excluye a quien solo compró la estancia clínica. «En activo», «activos» o «matriculados ahora» = estado='activos' (en curso + en pausa, como la pantalla), nunca en_curso a secas: la cifra principal los incluye y los que están en pausa se dicen aparte («77, de ellos 4 en pausa»). Para «activos pero además los que acaban en X sin renovar» usa estado='activos' + rescate_desde/rescate_hasta (salen marcados como RESCATE).",
  {
    estado: z.string().optional().describe("activos (= en curso + en pausa + por empezar) · en_curso · pausa · por_empezar · terminados · todos (por defecto)"),
    producto: z.string().optional().describe("producto(s) separados por comas, sin tildes: 'sba', 'certificacion', 'renovacion', 'grupales'. «SBA y Certificación» = 'sba,certificacion,renovacion' (la renovación es del programa)"),
    edicion: z.string().optional().describe("edición(es): 'CSA XXII', 'CSA 26·12', 'PEI VI'; exacta si existe, si no por trozo"),
    fin_desde: z.string().optional().describe("fin del curso desde, AAAA-MM-DD, incluido"),
    fin_hasta: z.string().optional().describe("fin del curso hasta, AAAA-MM-DD, incluido"),
    renovado: z.string().optional().describe("'si' = ya confirmó la siguiente matrícula (mira todo el historial) · 'no' = todavía no"),
    por_persona: z.string().optional().describe("'no' para ver TODAS las matrículas (historial de cada persona); por defecto una por persona"),
    texto: z.string().optional().describe("nombre, email o teléfono de un alumno"),
    rescate_desde: z.string().optional().describe("EXCEPCIÓN: además, quien termina (o terminó) desde esta fecha AAAA-MM-DD sin renovar"),
    rescate_hasta: z.string().optional().describe("EXCEPCIÓN: hasta esta fecha AAAA-MM-DD, incluida"),
  },
  async (args: Record<string, string | undefined>) => {
    const r = await getAlumnosListado(args);
    if (!r) return txt("No he podido consultar la pantalla Alumnos ahora mismo. No me lo invento: vuelve a preguntarme en un momento.");
    if (!r.ok) return txt("No he podido filtrar los alumnos: " + (r.error || "error") + ".");
    return txt(textoAlumnosListado(r, args));
  }
);

/**
 * LECTURA GENERAL (17-12-2026). «Todo lo que te pida ha de dar solución»
 * (Miguel Ángel): con esta Fransua lee CUALQUIER pestaña de las hojas del
 * dashboard o cualquier vista ya calculada, sin necesitar una herramienta por
 * pregunta. Solo lectura (GET /api/fransua/datos).
 */
function buildConsultarDatos(actor: string) {
  return tool(
  "consultar_datos",
  "LECTURA GENERAL de TODO el dashboard, de solo lectura — es tu BÓVEDA: cualquier pantalla y cualquier pestaña. Úsala cuando ninguna herramienta específica cubra la pregunta, y SIEMPRE antes de decir que no tienes un dato. ⚠️ A QUIÉN ATENDER HOY, qué toca hoy o por quién empezar: api='fransua/cola' (ruta='lista'). Es la Cola del día que Fran tiene en pantalla, con el hecho y la fecha de cada persona: da ESA lista y en ese orden, sin añadir a nadie ni inventar motivos. Sin parámetros devuelve el CATÁLOGO: los libros de Google (crm: CSA, EDICIONES, MANYCHAT…; facturacion: facturas por año) con sus pestañas, las VISTAS curadas (alumnos, leads, negocio, objetivos, facturas, pedidos_sin_factura, sequra, gastos, campanas, catalogo, propuestas, llamadas, estancias, certificaciones, publicidad, funnel…) y las RUTAS: más de cien pantallas del dashboard que se leen con api=<ruta> (estrategias = Planificación › Estrategias, sequra/disbursements = liquidaciones de seQura, fransua/pantalla-principal = cifras de la pantalla principal y la cadena Hammer de emails, email-marketing/*, consumo/*, reportes, casos/alumnos, talleres, tripwire, superagente, agenda/*, estancias/*, conectores/*, renovacion/triage…). Con libro+hoja lee esa pestaña como tabla; con vista o api lee lo calculado (si no es una lista te da su FORMA; pide ruta=<lista> para tenerla como tabla). En tablas: filtro, columnas, orden, limite y agrupar ('fecha:mes', 'origen'…); cada tabla trae las SUMAS de sus columnas numéricas sobre TODAS las filas que cumplen: da esas cifras, NUNCA sumes tú filas a mano. Para un listado completo en archivo, pasa los mismos parámetros como `fuente` a generar_archivo.",
  {
    vista: z.string().optional().describe("clave de una vista curada (ver catálogo): 'alumnos', 'objetivos', 'facturas', 'campanas'…"),
    api: z.string().optional().describe("CUALQUIER pantalla del dashboard por su ruta (ver RUTAS del catálogo): 'estrategias', 'sequra/disbursements', 'fransua/pantalla-principal', 'conectores/propuestas/<id>'…"),
    libro: z.string().optional().describe("'crm' (por defecto) o 'facturacion'"),
    hoja: z.string().optional().describe("pestaña del libro: 'CSA', 'EDICIONES', 'MANYCHAT SBA', '2026'…"),
    rango: z.string().optional().describe("rango dentro de la pestaña, 'A1:H200' (opcional)"),
    cabecera: z.string().optional().describe("fila de la cabecera si la detección falla"),
    ruta: z.string().optional().describe("en una vista o api: ruta a la parte que quieres, 'alumnos', 'registro.estrategias', 'stats.porMes'…"),
    filtro: z.string().optional().describe("condiciones separadas por ';': 'Estado~propuesta; Producto=SBA; Total>=1000; Fecha>=2026-12-01; Email:vacio'"),
    columnas: z.string().optional().describe("columnas a devolver, separadas por comas"),
    orden: z.string().optional().describe("columna para ordenar; '-columna' = descendente"),
    limite: z.string().optional().describe("máximo de filas (por defecto 200, máx. 5000)"),
    desde: z.string().optional().describe("filas a saltar (paginar)"),
    agrupar: z.string().optional().describe("agrupa y cuenta: 'origen', 'estado', 'producto' o por fecha 'fecha:mes' / 'fecha:anio' / 'fecha:dia' (filas y sumas por grupo)"),
    params: z.string().optional().describe("parámetros propios de la vista o pantalla, 'estado=activos&producto=sba' o 'desde=2026-12-01&hasta=2026-12-31'"),
  },
  async (args: Record<string, string | undefined>) => {
    const r = await getDatos({ ...args, actor });
    if (!r) return txt("No he podido consultar los datos del dashboard ahora mismo (sin conexión con el dashboard). No me lo invento: vuelve a preguntarme en un momento.");
    return txt(textoDatos(r));
  }
  );
}

/**
 * BANCO DE PREGUNTAS (21-12-2026): «¿qué preguntas no supiste responder?» se
 * contestaba «no tengo memoria de conversaciones anteriores» con el banco lleno
 * en Supabase. Solo lectura de fransua_log kind='pregunta'.
 */
const preguntasSinResolver = tool(
  "preguntas_sin_resolver",
  "El BANCO DE PREGUNTAS que te han hecho en el chat (Supabase, desde jul-2026): las más recientes, cuántas veces se repitieron y si quedaron SIN RESOLVER (respuesta con negativa). Úsala para «¿qué no supiste responder?», «¿qué te han preguntado últimamente?» o para no repetir un fallo.",
  {
    solo_sin_resolver: z.boolean().optional().describe("true (por defecto) = solo las que no resolviste"),
    limite: z.number().optional().describe("cuántas (por defecto 20, máx. 100)"),
  },
  async (args: { solo_sin_resolver?: boolean; limite?: number }) => {
    if (!brainConfigured()) return txt("El banco de preguntas no está disponible ahora mismo.");
    const solo = args.solo_sin_resolver !== false;
    const items = await listPreguntas({ limit: Math.min(Math.max(Number(args.limite) || 20, 1), 100), soloSinResolver: solo });
    if (!items.length) return txt(solo ? "No hay preguntas marcadas como sin resolver." : "El banco está vacío.");
    return txt(
      [
        `${items.length} pregunta(s)${solo ? " SIN RESOLVER" : ""}, de la más reciente a la más antigua:`,
        ...items.map((p) => `- ${p.at.slice(0, 10)} · ${p.actor} · ${p.veces > 1 ? `×${p.veces} · ` : ""}${p.resuelta ? "resuelta" : "SIN RESOLVER"}: «${p.pregunta.slice(0, 200)}» → ${p.respuesta.replace(/\s+/g, " ").slice(0, 220)}`),
      ].join("\n"),
    );
  }
);

const dormidosReactivables = tool(
  "dormidos_reactivables",
  "Lista los leads DORMIDOS (por defecto ≥30 días sin hablar) cuya ÚLTIMA conversación cae en el año indicado y que, SEGÚN SU CONVERSACIÓN (temperatura caliente/templado + resumen), tienen capacidad de reactivarse. Excluye clientes/alumnos. Úsala para «¿qué dormidos de {año} son reactivables?». OJO: filtra por el AÑO de la última conversación (dormido desde ese año), no por la fecha de alta.",
  {
    anio: z.number().optional().describe("año de la última conversación, p.ej. 2025 (por defecto: no filtra por año)"),
    dias_min: z.number().optional().describe("días mínimos de silencio para considerarlo dormido (por defecto 30)"),
  },
  async (args: { anio?: number; dias_min?: number }) => {
    if (!brainConfigured()) return txt("Inteligencia no disponible.");
    const diasMin = Number.isFinite(args.dias_min) && Number(args.dias_min) > 0 ? Number(args.dias_min) : 30;
    const nowSec = Date.now() / 1000;
    const data = await getIntelSnapshot<any>(); // foto compartida, ver brain/intelCache.ts
    const rows = (data ?? []).filter((r: any) => {
      if (!REACTIVABLES.has(String(r.temperatura))) return false; // reactivable según conversación
      const esCliente = Array.isArray(r.etiquetas) && r.etiquetas.some((e: any) => String(e).toLowerCase() === "cliente");
      if (esCliente) return false; // clientes/alumnos fuera (postventa, no reactivación de venta)
      if (!r.last_ts) return false;
      const silencio = (nowSec - Number(r.last_ts)) / 86400;
      if (silencio < diasMin) return false; // dormido
      if (args.anio) {
        const y = new Date(Number(r.last_ts) * 1000).getFullYear();
        if (y !== Number(args.anio)) return false;
      }
      return true;
    });
    if (rows.length === 0) {
      return txt(`No hay leads dormidos${args.anio ? ` con última conversación en ${args.anio}` : ""} con capacidad clara de reactivarse (temperatura caliente/templado) por ahora.`);
    }
    const rank = (t: string) => (t === "caliente" ? 2 : t === "templado" ? 1 : 0);
    rows.sort((a: any, b: any) => rank(b.temperatura) - rank(a.temperatura) || Number(b.last_ts) - Number(a.last_ts));
    const lineas = rows.slice(0, 40).map((r: any) => {
      const silencio = Math.round((nowSec - Number(r.last_ts)) / 86400);
      const fila = r.source_row != null ? ` (fila ${r.source_row})` : "";
      const resumen = r.resumen ? ` — ${String(r.resumen).slice(0, 90)}` : "";
      return `- ${r.display_name ?? r.phone ?? "?"}${fila} · ${r.temperatura} · ${silencio}d en silencio (últ. ${fmtDay(r.last_ts)})${r.producto ? ` · ${r.producto}` : ""}${resumen}`;
    });
    return txt(
      `${rows.length} leads dormidos${args.anio ? ` (última conversación en ${args.anio})` : ""} reactivables según su conversación ` +
        `(≥${diasMin}d en silencio, temperatura caliente/templado, sin clientes). ${rows.length > 40 ? "Muestro los 40 más calientes:" : ""}\n` +
        lineas.join("\n")
    );
  }
);

/** LECTURA de la agenda (auditoría 2026-07-28): Fransua CREABA eventos pero no
 *  podía consultarlos — respondía a "¿qué tengo mañana?" a ciegas, o proponía
 *  citas encima de otras. Lee calendar_events (la misma fuente que la app). */
const consultarAgenda = tool(
  "consultar_agenda",
  "Consulta la AGENDA de Fran: eventos, recordatorios y avisos ya programados. Úsala SIEMPRE antes de responder qué tiene Fran un día, o antes de proponer/crear una cita (para no solapar). Devuelve los eventos del rango pedido (por defecto, próximos 7 días).",
  {
    dias: z.number().optional().describe("cuántos días hacia delante mirar desde hoy (por defecto 7, máx 60)"),
    desde: z.string().optional().describe("inicio del rango en ISO 8601 (por defecto hoy a las 00:00, Europe/Madrid)"),
  },
  async (args: { dias?: number; desde?: string }) => {
    if (!brainConfigured()) return txt("Agenda no disponible.");
    const sb = getSupabase();
    const now = new Date();
    const desde = args.desde && !Number.isNaN(new Date(args.desde).getTime())
      ? new Date(args.desde)
      : new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const dias = Math.min(Math.max(Number(args.dias) || 7, 1), 60);
    const hasta = new Date(desde.getTime() + dias * 86400_000);
    const { data, error } = await sb
      .from("calendar_events")
      .select("id,titulo,descripcion,start_at,end_at,all_day,tipo,origen,phone,source_row")
      .neq("status", "cancelled")
      .gte("start_at", desde.toISOString())
      .lte("start_at", hasta.toISOString())
      .order("start_at", { ascending: true })
      .limit(120);
    if (error) return txt("Error leyendo la agenda: " + error.message);
    const rows = data ?? [];
    if (rows.length === 0) return txt(`La agenda está VACÍA entre ${fmtMadrid(desde)} y ${fmtMadrid(hasta)}.`);
    const lineas = rows.map((e: any) => {
      const cuando = e.all_day ? `${fmtDay(Math.floor(new Date(e.start_at).getTime() / 1000))} (todo el día)` : fmtMadrid(new Date(e.start_at));
      return `- ${cuando} · [${e.tipo}] ${e.titulo}${e.origen === "fransua" ? " (creado por ti)" : ""}${e.phone ? ` · tel ${e.phone}` : ""}`;
    });
    return txt(`${rows.length} elementos en la agenda (${fmtMadrid(desde)} → ${fmtMadrid(hasta)}):\n${lineas.join("\n")}`);
  }
);

/**
 * CAMPAÑA DE ORIGEN (19-10-2026) — «¿de qué campaña de Meta viene el origen X del CRM?».
 * Lo sirve el dashboard desde el funnel de Marketing (Meta Ads cruzado con el CRM):
 * la misma cifra que ve Fran en «Inversión en publicidad». Aquí no se calcula nada.
 */
const campanaDeOrigen = tool(
  "campana_de_origen",
  "De qué CAMPAÑA DE META ADS viene un ORIGEN del CRM (p. ej. 'PUBLI ESTAN', 'PUBLI SBA', 'CRM GESTIÓN JAVI') y los datos agregados de esa campaña en el periodo: inversión, impresiones, clics, llegadas a la landing, leads según Meta, leads en el CRM (y cuántos con ese origen), contactados, propuestas, compras, CPL real y coste por compra. Úsala SIEMPRE que pregunten de qué campaña o anuncio viene un origen, cuánto se ha invertido en una campaña, qué está dando una campaña de Meta o cómo va la publicidad de Meta. Sin origen devuelve el mapa completo origen ↔ campaña.",
  {
    origen: z.string().optional().describe("el origen tal y como aparece en el CRM (p. ej. 'PUBLI ESTAN'). Vacío = mapa completo."),
    periodo: z.string().optional().describe("30d (por defecto), 90d, mes, mesant, anio, 2025, 2024, o un mes concreto YYYY-MM"),
  },
  async (args: { origen?: string; periodo?: string }) => {
    const per = (args.periodo || "30d").trim();
    const esMes = /^\d{4}-\d{2}$/.test(per);
    const r = await getOrigenCampana(args.origen ?? "", esMes ? "mes" : per, esMes ? per : undefined);
    if (!r) return txt("No he podido consultar el funnel de Meta Ads ahora mismo. No me lo invento: vuelve a preguntarme en un momento.");
    if (!r.ok) return txt("No he podido leer Meta Ads: " + (r.error || "error") + ".");
    if (r.texto) return txt(r.texto + "\n\nLa ventana con el embudo completo está en Marketing → Inversión en publicidad → «Funnel Meta».");
    const mapa = (r.mapa || []) as Array<Record<string, unknown>>;
    const etiqueta = (r.periodo && r.periodo.etiqueta) || "el periodo";
    if (!mapa.length) return txt("Ninguna campaña de Meta tiene orígenes del CRM ligados en " + etiqueta + ".");
    const lineas = mapa.map((c) => {
      const origs = (c.origenesCrm as Array<Record<string, unknown>>).map((o) => `${o.origen} (${o.leads} en el periodo, ${o.hist} en el histórico)`).join(", ");
      return `• «${c.campana}» (${c.estado}) ← ${origs} · ${c.gasto} € · ${c.leadsCrm} leads en el CRM · ${c.compras} compras`;
    });
    return txt(`Mapa origen del CRM ↔ campaña de Meta (${etiqueta}):\n${lineas.join("\n")}`);
  }
);

/**
 * OBJECIONES DE LOS DOCTORES — lo que dicen de verdad en WhatsApp y en las
 * llamadas, agrupado por la resistencia de fondo y con citas literales.
 *
 * El análisis del histórico completo (719 conversaciones + 20 transcripciones)
 * se hizo FUERA del chat: no cabe en un turno. Esta tool sirve esa foto ya
 * destilada, así que responde en un segundo y siempre con cifras reales.
 */
const objecionesDoctores = tool(
  "objeciones_doctores",
  "Las objeciones REALES de los doctores extraídas de TODO el histórico: 719 conversaciones de WhatsApp y 20 transcripciones de llamadas de venta. Trae el ranking por frecuencia, cuántos doctores distintas la ponen, las formas distintas de decir la misma objeción, citas literales verificadas, cuántas quedaron sin resolver, y qué respuesta funciona. Úsala SIEMPRE que pregunten por objeciones, pegas, dudas, frenos, excusas o motivos de rechazo de los doctores — y también si preguntan qué se dice en las conversaciones o en las llamadas sobre por qué no compran.",
  {
    sobre: z
      .string()
      .optional()
      .describe(
        "opcional: el tema concreto por el que preguntan (p.ej. 'precio', 'falta de tiempo', 'desplazamiento a Murcia'). Déjalo vacío para traer las 14 objeciones completas."
      ),
  },
  async (args: { sobre?: string }) => {
    const r = await getObjeciones(args.sobre ?? "");
    if (!r) {
      return txt(
        "No he podido acceder al análisis de objeciones ahora mismo. No me lo invento: vuelve a preguntarme en un momento."
      );
    }
    return txt(
      `${r.texto}\n\nHay un INFORME COMPLETO en HTML (con todas las citas, el playbook por objeción y descarga en PDF) en ${r.informeUrl} — ofrécelo si la pregunta es amplia o si te piden algo presentable.`
    );
  }
);

/**
 * OBJECIONES CLÍNICAS DE LOS DOCTORES — hermana de la anterior, pero para las
 * dudas de TÉCNICA/INDICACIÓN/CAPACIDAD PROPIA/MATERIAL, no las comerciales.
 * Nace de que un comercial (Fran) no puede cerrar solo "no me atrevo con un
 * Marpe" o "¿esto sirve con mi marca de alineadores?" — hace falta la autoridad
 * clínica del Dr. Lozano, y este análisis recoge también qué le tocaría validar
 * a él y qué respuestas ya funcionan porque Fran las ha dado y han servido.
 */
const objecionesClinicas = tool(
  "objeciones_clinicas",
  "Las objeciones y dudas CLÍNICAS de los doctores (técnica, indicación de casos, capacidad propia, compatibilidad con su material/marca de alineadores, resultado/recidiva, protocolo) extraídas de TODO el histórico de WhatsApp y llamadas — distinto de 'objeciones_doctores', que es lo COMERCIAL (precio, tiempo, aplazamientos). Trae el ranking por frecuencia, citas literales verificadas, la respuesta que ya funciona (construida a partir de lo que Fran realmente contesta) y qué haría falta preguntarle al Dr. Lozano para cerrar las más difíciles. Úsala cuando pregunten por dudas clínicas, técnicas, de indicación, de material o de si 'se atreve' con algo — y para el top de objeciones clínicas.",
  {
    sobre: z
      .string()
      .optional()
      .describe(
        "opcional: el tema concreto (p.ej. 'Marpe', 'compatibilidad con Spark', 'no se atreve con clase III'). Déjalo vacío para traer el listado completo."
      ),
  },
  async (args: { sobre?: string }) => {
    const r = await getObjecionesClinicas(args.sobre ?? "");
    if (!r) {
      return txt(
        "No he podido acceder al análisis de objeciones clínicas ahora mismo. No me lo invento: vuelve a preguntarme en un momento."
      );
    }
    return txt(
      `${r.texto}\n\nHay un INFORME COMPLETO en HTML (con todas las citas, la respuesta desarrollada por objeción, y las preguntas listas para que las conteste el Dr. Lozano) en ${r.informeUrl} — ofrécelo si la pregunta es amplia o si te piden algo presentable.`
    );
  }
);

/**
 * CONOCIMIENTO DE VENTAS (07-10-2026): el playbook de ventas B2B y marca
 * personal (método Haynes) vive en `conocimiento/*.md` y se sirve por secciones,
 * no entero en el prompt. Ver `src/brain/conocimiento.ts`.
 *
 * Decisión del usuario (07-10-2026): lo que entra aquí COMPLEMENTA a Fransua, no
 * se corrige contra la estrategia. Lo que manda es lo que CSA ya hace; esto es
 * otra forma de hacerlo y Fransua la ofrece citando su fuente (el título de cada
 * documento la nombra). Vale para cualquier conocimiento que se añada después.
 */
const consultarConocimiento = tool(
  "consultar_conocimiento",
  "CONOCIMIENTO DE APOYO: otras formas de vender, hoy el método de Jeremy Haynes aplicado a CSA (la marca personal es la del Dr. Javier Lozano): marca y autoridad, contenido, guion de la llamada por pasos de acuerdo, formulario y agenda, primer contacto (fase 0), qué mandar entre la reserva y la llamada, vídeo selfie de Fran, secuencia antes de la llamada, cómo abrir la llamada, la 1.ª llamada de cualificación, preguntas cuando el doctor duda, objeciones por tipo («es mucho dinero», presupuesto, casos) y concretas (Dr. Lozano, socio, asesor, congreso, «más adelante»), masterclass del Dr. Lozano, doctor tipo 1/tipo 2, «No cualifica» frente a «interés bajo», urgencia honesta, seguimiento tras la llamada, equipo comercial, cumplimiento de la publicidad y lo que CSA no hace. Úsala cuando Fran pregunte CÓMO vender o tratar a un doctor en una situación así, o te pida un borrador de mensaje previo o de seguimiento. Complementa lo que CSA ya hace, no lo sustituye: cuando lo ofrezcas, di de dónde viene («según Haynes…»). Es guía para Fran, no texto para mandar tal cual a un doctor.",
  {
    consulta: z
      .string()
      .describe("la situación o el tema con las palabras de Fran, p.ej. 'doctor que no vio los vídeos', 'qué mando antes de la llamada', 'urgencia'"),
  },
  async (args: { consulta: string }) => {
    const r = buscarConocimiento(args.consulta, 3);
    if (!r.length) {
      const t = temasConocimiento();
      return txt(t ? `No encuentro nada sobre eso en el playbook. Temas que cubre: ${t}` : "El playbook de ventas no está disponible ahora mismo. No me lo invento.");
    }
    return txt(
      r.map((s) => `### ${s.titulo}\n${s.texto}`).join("\n\n") +
        "\n\nRecuerda: esto COMPLEMENTA lo que CSA ya hace. Lo que manda es la ESTRATEGIA COMERCIAL de CSA; si aquí se propone otra cosa, ofrécela como otra forma de hacerlo y cita SIEMPRE la fuente que nombra el título («según Haynes…»), sin presentarla como lo que CSA hace hoy. Lo marcado PENDIENTE (de dirección o de la asesoría) no lo propongas: dilo como pendiente. Aquí no hay precios ni financiación (solo del CATÁLOGO del prompt). Tú sugieres y redactas borradores; Fran revisa y envía."
    );
  }
);

/**
 * LEER WHATSAPP POR FECHAS (10-09-2026). Fran preguntó «¿las direcciones
 * postales que hemos recogido por WhatsApp desde ayer?» y Fransua contestó que
 * no tenía forma de saberlo: solo veía resúmenes por lead y búsqueda por tema.
 * Dos herramientas:
 *  · direcciones_postales — el dato ESTRUCTURADO que ya guarda el dashboard
 *    (campañas + fichas), con CP y origen.
 *  · mensajes_whatsapp — los mensajes LITERALES de un periodo, filtrables, para
 *    cualquier pregunta que exija leer lo que se dijo en unas fechas.
 * Las dos avisan si WhatsApp está desconectado: sin eso, «no hay nada desde
 * ayer» sería mentira por omisión.
 */
const FECHA_DESDE = z
  .string()
  .describe("inicio: 'AAAA-MM-DD' (día en Madrid, desde las 00:00) o ISO. Resuélvelo con el HOY del prompt: «desde ayer» = la fecha de ayer; «esta semana» = el lunes.");
const FECHA_HASTA = z
  .string()
  .optional()
  .describe("fin: 'AAAA-MM-DD' (incluye ese día ENTERO) o ISO. Por defecto, ahora.");

function avisoWhatsapp(): string | null {
  try {
    return avisoConexion(getWaState(), ultimoMensajeTs(getDb()));
  } catch {
    return null;
  }
}

const direccionesPostales = tool(
  "direcciones_postales",
  "TODAS las DIRECCIONES POSTALES de un periodo, en dos listas: (1) las REGISTRADAS en el dashboard (campañas de WhatsApp y fichas de los leads) y (2) las que aparecen en los CHATS de esas fechas y NO están registradas (lo que el doctor escribió con pinta de dirección o lo que contestó cuando se le pidió). Trae nombre, teléfono, la dirección y el código postal (avisa si falta: sin CP el envío no llega). Úsala SIEMPRE para «¿qué direcciones hemos recogido desde ayer / esta semana?» o para preparar envíos (libros, kits), y da el TOTAL de las dos listas.",
  { desde: FECHA_DESDE, hasta: FECHA_HASTA },
  async (args: { desde: string; hasta?: string }) => {
    const r = rangoMadrid(args.desde, args.hasta);
    if ("error" in r) return txt(r.error);
    const d = await getDireccionesRecogidas(r.desde, r.hasta);
    /**
     * (2) LO QUE HAY EN LOS CHATS Y NO ESTÁ REGISTRADO. Fallo medido el
     * 11-09-2026: solo con lo registrado, Fransua dijo 8 direcciones desde el
     * lunes y en los chats había 18 (50 desde el viernes): Fran las pedía a mano
     * y nadie las apuntaba. Leer los chats es la única forma de no quedarse corto.
     */
    let enChats: DireccionEnChat[] = [];
    try {
      enChats = direccionesEnChats(getDb(), r.desde, r.hasta, new Set(d?.telefonos ?? []));
    } catch {
      /* sin BD de mensajes: queda solo lo registrado */
    }
    const aviso = avisoWhatsapp();
    const partes: string[] = [];
    if (aviso) partes.push(aviso);
    partes.push(
      d
        ? `(1) REGISTRADAS EN EL DASHBOARD:\n${d.texto}`
        : "(1) No he podido leer las direcciones REGISTRADAS del dashboard ahora mismo (lo de abajo sí sale de los chats)."
    );
    partes.push(
      enChats.length
        ? `(2) EN LOS CHATS Y SIN REGISTRAR: ${enChats.length} persona(s). Texto literal: revísalo (puede faltar el CP o haber un mensaje de más):\n` +
            comoDato(
              enChats
                .slice(0, 80)
                .map((e) => `- ${fmtInstante(e.ts)} · ${e.nombre}${e.telefono ? ` (tel ${e.telefono})` : ""}: «${e.texto}»`)
                .join("\n"),
              "mensajes"
            ) +
            (enChats.length > 80 ? `\n(y ${enChats.length - 80} más: acorta el rango)` : "")
        : "(2) En los chats de esas fechas no hay ninguna otra dirección sin registrar."
    );
    partes.push(
      `Responde con el TOTAL: ${d?.n ?? "?"} registradas + ${enChats.length} encontradas en los chats. ` +
        "Si Fran quiere guardar las de la lista (2) en las fichas, dile que se puede hacer desde la ficha de cada lead."
    );
    return txt(partes.join("\n\n"));
  }
);

const mensajesWhatsapp = tool(
  "mensajes_whatsapp",
  "LEE los mensajes de WhatsApp de un PERIODO — de todas las conversaciones o de un lead — con filtros: palabras que contengan, tipo de dato (direccion | email | codigo_postal) y quién escribe (ellos = los doctores, nosotros = CSA). Devuelve los mensajes LITERALES agrupados por conversación, con nombre, teléfono y hora. Úsala para cualquier pregunta que exija LEER lo que se dijo en unas fechas: «¿quién preguntó por el precio hoy?», «¿qué emails nos han pasado esta semana?», «¿alguien ha mandado su dirección desde ayer?», «¿qué me escribió X el lunes?». TÚ extraes y resumes el dato a partir de los mensajes; si no aparece, dilo.",
  {
    desde: FECHA_DESDE,
    hasta: FECHA_HASTA,
    contiene: z.string().optional().describe("palabras a buscar (sin distinguir mayúsculas ni acentos); alternativas separadas por '|', p.ej. 'precio|cuanto cuesta|financiacion'"),
    dato: z.enum(["direccion", "email", "codigo_postal"]).optional().describe("solo mensajes que parezcan traer ese dato"),
    quien: z.enum(["ellos", "nosotros", "todos"]).optional().describe("por defecto 'ellos' (lo que escriben los doctores)"),
    lead: z.string().optional().describe("teléfono o nombre, para limitarlo a UNA conversación"),
  },
  async (args: { desde: string; hasta?: string; contiene?: string; dato?: "direccion" | "email" | "codigo_postal"; quien?: "ellos" | "nosotros" | "todos"; lead?: string }) => {
    const r = rangoMadrid(args.desde, args.hasta);
    if ("error" in r) return txt(r.error);
    let db: ReturnType<typeof getDb>;
    try {
      db = getDb();
    } catch {
      return txt("La base de datos de conversaciones no está disponible ahora mismo.");
    }
    // Mensajes LITERALES de los doctores: texto de terceros, va como dato.
    const texto = comoDato(
      mensajesDelPeriodo(db, { desde: r.desde, hasta: r.hasta, contiene: args.contiene, dato: args.dato, quien: args.quien, lead: args.lead }),
      "mensajes"
    );
    const aviso = avisoWhatsapp();
    return txt(aviso ? `${aviso}\n\n${texto}` : texto);
  }
);

/* -------------------------------------------------------------------------- */
/* Herramientas de ESCRITURA (por petición: cierran sobre el ACTOR real)      */
/* -------------------------------------------------------------------------- */

/**
 * Construye las tools de escritura ligadas al `actor` (email de sesión) para
 * poder AUDITAR quién crea cada cosa. Se reconstruyen en cada llamada a runAgent.
 */
/** Algo que Fransua quiere apuntar en la agenda y que espera el visto bueno de una persona. */
export interface AccionPreparada {
  herramienta: "crear_evento_agenda" | "crear_recordatorio" | "crear_aviso";
  args: Record<string, unknown>;
  titulo: string;
  cuando: string;
  lead: string | null;
}

/**
 * ENSEÑAR ANTES DE CAMBIAR (24-12-2026): con `preparadas`, las tres herramientas de agenda
 * no escriben: dejan la acción lista y el chat la enseña con «Crear» y «Descartar». Lo
 * garantiza el código, no el prompt. Sin `preparadas` (al confirmar) escriben de verdad.
 */
function buildWriteTools(actor: string, preparadas?: AccionPreparada[]) {
  const preparar = (herramienta: AccionPreparada["herramienta"], args: Record<string, unknown>, cuando: string, lead: string | null) => {
    preparadas!.push({ herramienta, args, titulo: String(args.titulo), cuando, lead });
    return txt(`PREPARADO, todavía SIN crear: «${args.titulo}» — ${cuando}${lead ? ` · lead: ${lead}` : ""}. A Fran le sale debajo de tu respuesta con el botón «Crear». Dile en una frase qué le has preparado; no digas que ya está hecho ni añadas [[AGENDA_ACTUALIZADA]].`);
  };
  const audit = (action_type: string, params: Record<string, unknown>, result: string, ref: LeadRef) =>
    void logActionAudit({
      actor,
      action_type,
      params,
      result,
      sourceRow: ref.source_row,
      jid: ref.jid,
      phone: ref.phone,
      name: ref.display_name,
    });

  const crearEvento = tool(
    "crear_evento_agenda",
    "Crea un EVENTO en la agenda de Fran (cita, llamada, formación, reunión…) con fecha y hora concretas. Aparece en la agenda del dashboard y en el Google Calendar 'CSA · Fransua' (le llega la notificación al iPhone). REQUIERE título y fecha/hora de inicio: si Fran no los ha dado, NO llames a esta herramienta — pregúntale primero.",
    {
      titulo: z.string().describe("título del evento, p.ej. 'Llamada con Gemma López'"),
      cuando: z.string().describe("fecha y hora de INICIO en ISO 8601 con zona horaria, p.ej. '2026-07-25T10:00:00+02:00'. Resuélvela tú a partir del 'HOY' que te doy en el prompt (zona Europe/Madrid)."),
      duracion_min: z.number().optional().describe("duración en minutos (por defecto 30)"),
      tipo: z.enum(["cita", "llamada", "formacion", "otro"]).optional().describe("tipo de evento (por defecto 'cita')"),
      telefono: z.string().optional().describe("teléfono del lead si el evento es sobre un lead concreto — PÁSALO SIEMPRE que lo tengas (buscar_leads y ficha_lead lo dan): es su identidad estable"),
      lead_fila: z.number().optional().describe("nº de fila del lead en el CRM (sourceRow), SOLO si no tienes su teléfono: la fila se mueve cuando se borran filas del Sheet"),
      descripcion: z.string().optional().describe("notas/detalle del evento"),
    },
    async (args: { titulo: string; cuando: string; duracion_min?: number; tipo?: "cita" | "llamada" | "formacion" | "otro"; lead_fila?: number; telefono?: string; descripcion?: string }) => {
      const sb = getSupabase();
      const ref = await resolveLeadRef(sb, { sourceRow: args.lead_fila, telefono: args.telefono });
      const start = new Date(args.cuando);
      if (Number.isNaN(start.getTime())) return txt("No entendí la fecha/hora. Pídele a Fran el día y la hora exactos (o dámelo como '2026-07-25 10:00').");
      const dur = Number.isFinite(args.duracion_min) && Number(args.duracion_min) > 0 ? Number(args.duracion_min) : 30;
      if (preparadas) return preparar("crear_evento_agenda", args, `${fmtMadrid(start)} · ${dur} min`, ref.display_name);
      const r = await createAgendaEvent({
        titulo: args.titulo,
        start_at: start.toISOString(),
        end_at: new Date(start.getTime() + dur * 60_000).toISOString(),
        tipo: args.tipo ?? "cita",
        descripcion: args.descripcion ?? null,
        source_row: ref.source_row,
        jid: ref.jid,
        phone: ref.phone, // identidad estable (ver phoneColumn.ts)
        origen: "fransua",
      });
      if (!r.ok) {
        audit("crear_evento", { titulo: args.titulo, cuando: start.toISOString() }, "error: " + r.error, ref);
        return txt("No se pudo crear el evento: " + r.error);
      }
      audit("crear_evento", { titulo: args.titulo, cuando: start.toISOString(), tipo: args.tipo ?? "cita", duracion_min: dur }, "ok", ref);
      return txt(
        `HECHO. Evento creado: «${args.titulo}» — ${fmtMadrid(start)}${ref.display_name ? ` · lead: ${ref.display_name}` : ""}` +
          `${r.syncedToGoogle ? " · sincronizado con Google Calendar (te llegará al iPhone)" : ""}.`
      );
    }
  );

  const crearRecordatorio = tool(
    "crear_recordatorio",
    "Crea un RECORDATORIO de seguimiento (p.ej. 'volver a llamar a X'). Se agenda como seguimiento — visible en la agenda del dashboard y en Google/iPhone. REQUIERE título y cuándo: si Fran no los ha dado, pregúntale antes.",
    {
      titulo: z.string().describe("qué hay que recordar, p.ej. 'Llamar a Gemma para cerrar la matrícula'"),
      cuando: z.string().describe("fecha (y hora si la hay) en ISO 8601, resuelta a partir del HOY del prompt. Si Fran solo dijo un día sin hora, usa las 09:00."),
      telefono: z.string().optional().describe("teléfono del lead, si aplica — PÁSALO SIEMPRE que lo tengas: es su identidad estable"),
      lead_fila: z.number().optional().describe("nº de fila del lead (sourceRow), SOLO si no tienes su teléfono: la fila se mueve al borrar filas del Sheet"),
      detalle: z.string().optional().describe("detalle adicional"),
    },
    async (args: { titulo: string; cuando: string; lead_fila?: number; telefono?: string; detalle?: string }) => {
      const sb = getSupabase();
      const ref = await resolveLeadRef(sb, { sourceRow: args.lead_fila, telefono: args.telefono });
      const due = new Date(args.cuando);
      if (Number.isNaN(due.getTime())) return txt("No entendí la fecha. Pídele a Fran para cuándo es el recordatorio.");
      if (preparadas) return preparar("crear_recordatorio", args, fmtMadrid(due), ref.display_name);
      // 1) Recordatorio (tabla reminders — paridad con el flujo de notas).
      await insertConPhone(
        sb,
        "reminders",
        {
          source_row: ref.source_row,
          jid: ref.jid,
          titulo: args.titulo,
          detalle: args.detalle ?? null,
          due_at: due.toISOString(),
          origen: "fransua",
        },
        ref.phone
      );
      // 2) Agendar de verdad (visible + Google/iPhone).
      const r = await createAgendaEvent({
        titulo: `Seguimiento: ${args.titulo}`,
        start_at: due.toISOString(),
        all_day: false,
        tipo: "seguimiento",
        descripcion: args.detalle ?? null,
        source_row: ref.source_row,
        jid: ref.jid,
        phone: ref.phone, // identidad estable (ver phoneColumn.ts)
        origen: "fransua",
      });
      audit("crear_recordatorio", { titulo: args.titulo, cuando: due.toISOString() }, r.ok ? "ok" : "error: " + r.error, ref);
      return txt(
        `HECHO. Recordatorio: «${args.titulo}» — ${fmtMadrid(due)}${ref.display_name ? ` · lead: ${ref.display_name}` : ""}` +
          `${r.ok && r.syncedToGoogle ? " · en tu Google Calendar" : ""}.`
      );
    }
  );

  const crearAviso = tool(
    "crear_aviso",
    "Crea un AVISO / NOTIFICACIÓN para Fran (algo que no debe olvidar, una alerta puntual). Aparece en la agenda del dashboard y en su Google Calendar/iPhone. Si Fran no dice cuándo, se pone para HOY. Basta con un título.",
    {
      titulo: z.string().describe("el aviso, p.ej. 'Revisar la propuesta de la Dra. Ruiz'"),
      cuando: z.string().optional().describe("fecha/hora ISO opcional (a partir del HOY del prompt); si no la das, es un aviso para HOY"),
      detalle: z.string().optional().describe("detalle del aviso"),
      telefono: z.string().optional().describe("teléfono del lead, si aplica — PÁSALO SIEMPRE que lo tengas: es su identidad estable"),
      lead_fila: z.number().optional().describe("nº de fila del lead (sourceRow), SOLO si no tienes su teléfono: la fila se mueve al borrar filas del Sheet"),
    },
    async (args: { titulo: string; cuando?: string; detalle?: string; lead_fila?: number; telefono?: string }) => {
      const sb = getSupabase();
      const ref = await resolveLeadRef(sb, { sourceRow: args.lead_fila, telefono: args.telefono });
      let start = new Date();
      let allDay = true;
      if (args.cuando) {
        const d = new Date(args.cuando);
        if (!Number.isNaN(d.getTime())) {
          start = d;
          allDay = false;
        }
      }
      if (preparadas) return preparar("crear_aviso", args, allDay ? "hoy" : fmtMadrid(start), ref.display_name);
      const r = await createAgendaEvent({
        titulo: args.titulo,
        start_at: start.toISOString(),
        all_day: allDay,
        tipo: "otro",
        descripcion: args.detalle ?? null,
        source_row: ref.source_row,
        jid: ref.jid,
        phone: ref.phone, // identidad estable (ver phoneColumn.ts)
        origen: "fransua",
      });
      if (!r.ok) {
        audit("crear_aviso", { titulo: args.titulo }, "error: " + r.error, ref);
        return txt("No se pudo crear el aviso: " + r.error);
      }
      audit("crear_aviso", { titulo: args.titulo, cuando: start.toISOString(), all_day: allDay }, "ok", ref);
      return txt(
        `HECHO. Aviso creado: «${args.titulo}»${allDay ? " (para hoy)" : ` — ${fmtMadrid(start)}`}` +
          `${ref.display_name ? ` · lead: ${ref.display_name}` : ""}${r.syncedToGoogle ? " · en tu Google Calendar" : ""}.`
      );
    }
  );

  const aprender = tool(
    "aprender",
    "Guarda una LECCIÓN duradera para no repetir un fallo o servir mejor a Fran. Úsala cuando: Fran te CORRIGE o te dice que te equivocaste; Fran te ENSEÑA un dato/regla del negocio o una preferencia suya; o reconoces un fallo propio. NO la uses para charla normal ni datos efímeros de un lead. Escribe la lección como una REGLA para el futuro (p.ej. 'Verifica con las herramientas antes de afirmar que un lead está en una lista').",
    {
      leccion: z.string().describe("la lección, concisa y en imperativo (regla para el futuro)"),
      contexto: z.string().optional().describe("de qué venía (opcional, 1 frase)"),
    },
    async (args: { leccion: string; contexto?: string }) => {
      const r = await storeLeccion({ leccion: args.leccion, contexto: args.contexto ?? null, actor, origen: "tool" });
      if (!r.ok) return txt("No pude guardar la lección: " + (r.error ?? "error"));
      void logActionAudit({ actor, action_type: "aprender", params: { leccion: args.leccion }, result: "ok" });
      return txt(`Aprendido. Lo tendré en cuenta a partir de ahora: «${args.leccion}».`);
    }
  );

  return [crearEvento, crearRecordatorio, crearAviso, aprender];
}

const ACCIONES_CONFIRMABLES = new Set(["crear_evento_agenda", "crear_recordatorio", "crear_aviso"]);

/** Ejecuta una acción que una persona acaba de aprobar en el chat. */
export async function ejecutarAccion(herramienta: string, args: Record<string, unknown>, actor: string): Promise<{ ok: boolean; texto: string }> {
  const h = ACCIONES_CONFIRMABLES.has(herramienta) ? buildWriteTools(actor).find((t) => t.name === herramienta) : undefined;
  if (!h) return { ok: false, texto: "Esa acción no está permitida." };
  const leidos = z.object(h.inputSchema as Record<string, z.ZodTypeAny>).safeParse(args);
  if (!leidos.success) return { ok: false, texto: "Faltan datos para crearlo." };
  const res = (await (h.handler as (a: unknown, e: unknown) => Promise<{ content: { text?: string }[] }>)(leidos.data, {})) ?? { content: [] };
  const texto = res.content.map((x) => x.text ?? "").join(" ").trim();
  return { ok: texto.startsWith("HECHO"), texto: texto.replace(/^HECHO\.\s*/, "") };
}

/**
 * FÁBRICA DE ARCHIVOS (17-12-2026): «si te pide un .csv como si te pide una
 * imagen, le das lo que te pida» (Miguel Ángel). Fransua compone y el dashboard
 * fabrica (POST /api/fransua/archivo): CSV, Excel, gráfico SVG/PNG, documento
 * HTML (imprimible a PDF), Markdown, texto o JSON. Se crea por conversación para
 * apuntar lo fabricado en `archivos`: la respuesta los devuelve al dashboard
 * como HECHO, y los botones de descarga no dependen de que el modelo se acuerde
 * del trailer. No escribe en el CRM ni envía nada.
 */
const celdaZ = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const tablaZ = z.object({
  columnas: z.array(z.string()).describe("nombres de las columnas"),
  filas: z.array(z.array(celdaZ)).describe("filas, cada una con un valor por columna"),
});
const fuenteZ = z
  .object({
    vista: z.string().optional(),
    api: z.string().optional(),
    libro: z.string().optional(),
    hoja: z.string().optional(),
    rango: z.string().optional(),
    ruta: z.string().optional(),
    filtro: z.string().optional(),
    columnas: z.string().optional(),
    orden: z.string().optional(),
    limite: z.string().optional(),
    agrupar: z.string().optional(),
    params: z.string().optional(),
  })
  .describe("los mismos parámetros de consultar_datos: el dashboard lee TODAS las filas (hasta 5000) sin pasarlas por ti");

/** Añade quién pregunta a cada `fuente` del encargo (para que el dashboard aplique sus permisos). */
function conActor(encargo: Record<string, unknown>, actor: string): Record<string, unknown> {
  if (!/@/.test(actor)) return encargo;
  const fuente = (f: unknown) => (f && typeof f === "object" ? { ...(f as Record<string, unknown>), actor } : f);
  const hojas = Array.isArray(encargo.hojas) ? encargo.hojas.map((h) => (h && typeof h === "object" ? { ...(h as Record<string, unknown>), fuente: fuente((h as Record<string, unknown>).fuente) } : h)) : encargo.hojas;
  return { ...encargo, ...(encargo.fuente ? { fuente: fuente(encargo.fuente) } : {}), ...(hojas ? { hojas } : {}) };
}

function buildArchivoTools(archivos: ArchivoFabricado[], actor: string) {
  const generarArchivo = tool(
    "generar_archivo",
    "FABRICA un archivo para que Fran lo descargue desde el chat: csv, xlsx (Excel, varias pestañas con `hojas`), png o svg (gráfico de barras, barras_h, lineas o tarta), html (documento o informe con texto en markdown + gráfico + tabla; se imprime a PDF desde el navegador), md, txt o json. Los datos: `tabla` que compones tú, o `fuente` (parámetros de consultar_datos; para listados largos usa SIEMPRE fuente, no copies filas; p. ej. alumnos activos por edición = fuente {vista:'alumnos', params:'estado=activos', ruta:'alumnos', columnas:'nombre,edicion,producto,inicio,fin,diasQuedan,estado,telefono,email'} + dividirPor:'edicion'). El gráfico: `etiquetas`+`series`, o `x`+`y` con columnas de la tabla. Devuelve el enlace; el botón de descarga le aparece a Fran solo. Úsala SIEMPRE que pidan un CSV, Excel, listado para descargar, gráfico, imagen, informe, documento o resumen para guardar/imprimir.",
    {
      formato: z.enum(["csv", "xlsx", "png", "svg", "html", "md", "txt", "json"]),
      titulo: z.string().describe("título del archivo (también su nombre)"),
      texto: z.string().optional().describe("cuerpo del documento en markdown (html/md/txt)"),
      tabla: tablaZ.optional(),
      fuente: fuenteZ.optional(),
      hojas: z
        .array(z.object({ nombre: z.string(), tabla: tablaZ.optional(), fuente: fuenteZ.optional() }))
        .optional()
        .describe("solo xlsx: varias pestañas"),
      dividirPor: z
        .string()
        .optional()
        .describe("solo xlsx: UNA pestaña por cada valor de esta columna de la tabla/fuente (p. ej. 'edicion'), más «Resumen». Para «separado por edición/producto/estado» usa fuente + dividirPor: nunca copies filas ni montes las pestañas a mano"),
      grafico: z
        .object({
          tipo: z.enum(["barras", "barras_h", "lineas", "tarta"]),
          titulo: z.string().optional(),
          unidad: z.string().optional().describe("unidad del eje: '€', 'leads'…"),
          etiquetas: z.array(z.string()).optional(),
          series: z.array(z.object({ nombre: z.string(), valores: z.array(z.number()) })).optional(),
          x: z.string().optional().describe("columna de la tabla para las etiquetas"),
          y: z.array(z.string()).optional().describe("columna(s) numéricas de la tabla"),
        })
        .optional(),
    },
    async (args: Record<string, unknown>) => {
      const r = await postArchivo(conActor(args, actor));
      if (!r) return txt("No he podido fabricar el archivo ahora mismo (sin conexión con el dashboard). Dilo tal cual y ofrece reintentarlo.");
      if (!r.ok) return txt(`No he podido fabricar el archivo: ${r.error}. Corrige lo que dice y vuelve a llamar a generar_archivo.`);
      archivos.push(r);
      return txt(
        [
          `HECHO: ${r.nombre} (${r.formato.toUpperCase()}, ${(r.bytes / 1024).toFixed(0)} KB${r.filas != null ? `, ${r.filas} filas` : ""}).`,
          r.aviso ? `Aviso: ${r.aviso}.` : "",
          `Enlace (con la sesión de Fran): ${r.url}. El botón de descarga le aparece debajo de tu respuesta; no hace falta que pegues el enlace.`,
        ]
          .filter(Boolean)
          .join(" "),
      );
    }
  );
  return [generarArchivo];
}

const READ_TOOL_NAMES = [
  "mcp__fransua__ficha_lead",
  "mcp__fransua__foto_negocio",
  "mcp__fransua__buscar_leads",
  "mcp__fransua__leads_del_crm",
  "mcp__fransua__leads_filtrados",
  "mcp__fransua__alumnos_listado",
  "mcp__fransua__consultar_datos",
  "mcp__fransua__conversacion_lead",
  "mcp__fransua__dormidos_reactivables",
  "mcp__fransua__consultar_agenda",
  "mcp__fransua__objeciones_doctores",
  "mcp__fransua__objeciones_clinicas",
  "mcp__fransua__campana_de_origen",
  "mcp__fransua__direcciones_postales",
  "mcp__fransua__mensajes_whatsapp",
  "mcp__fransua__consultar_conocimiento",
  "mcp__fransua__preguntas_sin_resolver",
];
/** Fabrica un archivo en la carpeta de Fransua del dashboard: no toca el CRM ni envía nada. */
const ARCHIVO_TOOL_NAMES = ["mcp__fransua__generar_archivo"];
const WRITE_TOOL_NAMES = [
  "mcp__fransua__crear_evento_agenda",
  "mcp__fransua__crear_recordatorio",
  "mcp__fransua__crear_aviso",
  "mcp__fransua__aprender",
];

export interface AgentRun {
  text: string;
  toolsUsed: string[];
  /** Archivos fabricados en esta respuesta (enlaces de descarga). */
  archivos: { titulo: string; url: string; formato: string }[];
  /** Lo que propone apuntar en la agenda, pendiente del visto bueno de una persona. */
  acciones: AccionPreparada[];
}

/** Lo que va pasando mientras contesta, para enseñarlo en el chat. */
export type AvanceAgente = { tipo: "texto"; texto: string } | { tipo: "consulta"; herramienta: string };

/**
 * Ejecuta a Fransua en modo AGENTE (con herramientas, multi-turno acotado).
 * `actor` = email de sesión (x-csa-user) para auditar las acciones de escritura.
 */
export async function runAgent(
  prompt: string,
  model?: string,
  actor?: string,
  opts: { avance?: (a: AvanceAgente) => void; senal?: AbortSignal; prueba?: boolean } = {},
): Promise<AgentRun> {
  comprobarCupo();
  await ensureClaudeAuth();
  const who = (actor && String(actor).trim()) || "Fran";
  const acciones: AccionPreparada[] = [];
  // En un examen no se le enseña nada: sus lecciones echaban fuera las de Fran.
  const writeTools = buildWriteTools(who, acciones).filter((t) => !(opts.prueba && t.name === "aprender"));
  const parar = new AbortController();
  opts.senal?.addEventListener("abort", () => parar.abort(), { once: true });
  const archivos: ArchivoFabricado[] = [];
  const archivoTools = buildArchivoTools(archivos, who);
  const consultarDatos = buildConsultarDatos(who);
  const fransuaMcpServer = createSdkMcpServer({
    name: "fransua",
    version: "1.0.0",
    // Siempre en el prompt: sin «tool search» ni ToolSearch (un turno menos por respuesta).
    alwaysLoad: true,
    tools: [fichaLead, fotoNegocio, buscarLeads, leadsDelCrm, leadsFiltrados, alumnosListado, consultarDatos, conversacionLead, dormidosReactivables, consultarAgenda, objecionesDoctores, objecionesClinicas, campanaDeOrigen, direccionesPostales, mensajesWhatsapp, consultarConocimiento, preguntasSinResolver, ...writeTools, ...archivoTools],
  });

  const q = query({
    prompt,
    options: {
      ...opcionesBlindadas(),
      mcpServers: { fransua: fransuaMcpServer },
      allowedTools: [...READ_TOOL_NAMES, ...ARCHIVO_TOOL_NAMES, ...WRITE_TOOL_NAMES],
      // SOLO sus herramientas (21-12-2026). `allowedTools` pre-aprueba pero NO
      // restringe: en prod Fransua usó Read (ficheros del contenedor), Agent y
      // Skill. `tools: []` quita TODAS las integradas; la lista negra es la
      // segunda llave por si una versión del SDK cambia el sentido de [].
      tools: [],
      disallowedTools: [
        "Bash", "PowerShell", "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "LS",
        "WebFetch", "WebSearch", "Agent", "Task", "Skill", "ToolSearch", "TodoWrite", "Monitor", "Workflow",
        "SendMessage", "LSP", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "EnterWorktree",
        "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "ListMcpResourcesTool", "ReadMcpResourceTool",
        "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "TaskStop", "TaskOutput", "BashOutput", "KillShell",
      ],
      // 8 → 14 (17-12-2026): con la lectura general, una respuesta puede ser
      // catálogo → datos → archivo; con 8 se quedaba a medias.
      maxTurns: 14,
      abortController: parar,
      includePartialMessages: Boolean(opts.avance),
      ...(model ? { model } : {}),
    },
  });

  let resultText = "";
  let assistantText = "";
  const toolsUsed: string[] = [];
  for await (const msg of q as AsyncIterable<any>) {
    // Uso extra de pago: se corta YA, aunque queden turnos (ver cupo.ts).
    if (msg.type === "rate_limit_event" && vigilarCupo(msg.rate_limit_info) === "cortar") {
      parar.abort();
      throw new Error(ERROR_USO_EXTRA);
    }
    if (msg.type === "stream_event") {
      const d = msg.event?.type === "content_block_delta" ? msg.event.delta : null;
      if (d?.type === "text_delta" && d.text) opts.avance?.({ tipo: "texto", texto: d.text });
    } else if (msg.type === "assistant") {
      for (const block of msg.message?.content ?? []) {
        if (block.type === "tool_use") opts.avance?.({ tipo: "consulta", herramienta: String(block.name).replace(/^mcp__fransua__/, "") });
        if (block.type === "text") assistantText += block.text;
        else if (block.type === "tool_use") toolsUsed.push(String(block.name).replace(/^mcp__fransua__/, ""));
      }
    } else if (msg.type === "result") {
      resultText = msg.result ?? "";
      const u = msg.usage;
      if (u) {
        void logUsage({
          at: new Date().toISOString(),
          model: model ?? null,
          inputTokens: u.input_tokens ?? 0,
          outputTokens: u.output_tokens ?? 0,
          cacheCreationTokens: u.cache_creation_input_tokens ?? 0,
          cacheReadTokens: u.cache_read_input_tokens ?? 0,
          costUsd: typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : 0,
        });
      }
      // Solo el aviso del CLI (subtipo success): agotar los turnos sigue
      // devolviendo lo que Fransua llegó a escribir, como antes.
      const aviso = avisoDelCli(msg);
      if (aviso) throw aviso;
    }
  }
  return {
    text: (resultText || assistantText).trim(),
    toolsUsed,
    archivos: archivos.map((a) => ({ titulo: a.nombre, url: a.url, formato: a.formato })),
    acciones,
  };
}

export const agentModel = suggestModel;
