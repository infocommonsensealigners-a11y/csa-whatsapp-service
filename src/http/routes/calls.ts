/**
 * ANÁLISIS DE LLAMADAS — 2ª pata de la sección "Análisis de llamadas" (ex
 * Conectores). Mientras `/proposals/extract` saca la PROPUESTA (marketing), esto
 * EVALÚA la llamada de venta: cómo lo hizo el comercial y por qué convierte o no.
 *
 * Diseño: 01 DOCUMENTACIÓN/ANALISIS-LLAMADAS-DISENO.md. Anclado al Playbook real de CSA
 * (CEREBRO-ESTRATEGICO-FRANSUA.md): argumentos de peso (mentoría Dr. Lozano,
 * sesiones en directo, estancia clínica, biomecánica), objeciones típicas
 * (precio, sistema propio, tiempo) y sus técnicas (el aplazado, hoy hasta 9 cuotas),
 * y señales de compra reales. NO es coaching genérico.
 *
 * Claude vía la SUSCRIPCIÓN (ai/agent runJson), sin API key nueva, sin Supabase.
 * El cruce con el RESULTADO del lead (¿convirtió?) lo hace el dashboard con la
 * identidad-teléfono; aquí solo se analiza el texto.
 */
import type { FastifyInstance } from "fastify";
import { runJson, suggestModel, comoDato } from "../../ai/agent";

const MAX_TRANSCRIPT_CHARS = 100_000;

export interface CallScores {
  cualificacion: number; // 0-100
  argumentacion: number;
  objeciones: number;
  cierre: number;
  rapport: number;
}
export interface CallObjecion {
  objecion: string;
  resuelta: boolean;
  tecnica: string | null; // cómo la resolvió (o intentó), si aplica
  cita: string | null;
}
export interface CallPunto {
  texto: string;
  cita: string | null; // evidencia textual de la transcripción
}
export type CallSentiment = "entusiasmo" | "interes" | "escepticismo" | "rechazo" | "neutro";

export interface CallAnalysis {
  resumen: string;
  producto: string | null;
  diarizado: boolean; // ¿la transcripción distingue quién habla?
  talkRatioComercial: number | null; // % del tiempo/turnos que habla el comercial (null si no diarizado)
  cualifico: boolean | null;
  dolorPrincipal: string | null;
  argumentosUsados: string[]; // del Playbook: mentoría Lozano, sesiones directo, estancia, biomecánica, prueba social…
  senalesCompra: string[];
  objeciones: CallObjecion[];
  objecionPrincipalAbierta: string | null; // la que más pesa sin resolver → alimenta leadOutcome.objecionPrincipal
  pidioCierre: boolean | null;
  proximoPaso: string | null; // compromiso concreto obtenido, o null
  sentimentLead: CallSentiment;
  scores: CallScores;
  scoreGlobal: number; // 0-100
  fortalezas: CallPunto[];
  debilidades: CallPunto[];
  recomendaciones: string[]; // 1-3 acciones para la próxima llamada
  confianza: "alta" | "media" | "baja";
}

const SCHEMA_KEYS = [
  "resumen", "producto", "diarizado", "talkRatioComercial", "cualifico", "dolorPrincipal",
  "argumentosUsados", "senalesCompra", "objeciones", "objecionPrincipalAbierta", "pidioCierre",
  "proximoPaso", "sentimentLead", "scores", "scoreGlobal", "fortalezas", "debilidades",
  "recomendaciones", "confianza",
] as const;

/** Ejemplos de calibración que manda el dashboard (lo que Fran etiquetó como score mal puesto). */
interface CalibracionHint {
  cerro?: boolean;
  score?: number;
  veredictoHumano?: "mejor" | "peor";
  debilidades?: string[];
  hint?: string;
  nota?: string | null;
}

/**
 * Bloque de RECALIBRACIÓN: casos pasados donde el comercial (Fran) dijo que el
 * score no encajaba con la realidad. Se inyecta en el prompt para que Fransua
 * ajuste su rubric (aprende de sus propios errores de puntuación).
 */
function buildCalibracionBlock(cals: CalibracionHint[]): string {
  const clean = cals.filter((c) => typeof c.hint === "string" && c.hint.trim()).slice(0, 8);
  if (clean.length === 0) return "";
  const lines = clean.map((c, i) => {
    const cerro = c.cerro === true ? "CERRÓ (compró)" : c.cerro === false ? "NO cerró" : "resultado desconocido";
    const score = Number.isFinite(Number(c.score)) ? `tú la puntuaste ${Math.round(Number(c.score))}` : "";
    const deb = Array.isArray(c.debilidades) && c.debilidades.length ? ` Debilidades que marcaste: ${c.debilidades.slice(0, 3).map((d) => `«${d}»`).join("; ")}.` : "";
    const nota = c.nota ? ` Nota de Fran: «${String(c.nota).slice(0, 300)}».` : "";
    return `${i + 1}. Una llamada que ${cerro}${score ? `, ${score}` : ""}. El comercial dice que en realidad fue ${c.veredictoHumano === "peor" ? "PEOR" : "MEJOR"} de lo que refleja ese score.${deb} Ajuste: ${String(c.hint).trim()}${nota}`;
  });
  return `\n\nRECALIBRACIÓN (aprende de tus errores de puntuación anteriores — el comercial ya te corrigió en estos casos; aplica el criterio, NO los copies):\n${lines.join("\n")}\n`;
}

/** Programa de la llamada (auditoría 2026-07-28): antes el prompt SIEMPRE
 *  hablaba de SBA y sus precios → en llamadas de la Certificación Invisalign el
 *  análisis evaluaba con la oferta equivocada (2.900€) y el sesgo entraba además en la recalibración. Mismos datos que
 *  dashboard/lib/domain/conectoresProgramas.ts. */
type ProgramaKey = "sba" | "cert" | "estancia" | "marpe" | "pack3";
const PROGRAMA_BRIEF: Record<ProgramaKey, { nombre: string; oferta: string }> = {
  sba: {
    nombre: "SBA (Sistema de Biomecánica Avanzada)",
    oferta: "PRECIO (aplazado 433,33€×9 cuotas —el máximo bajó de 12 a 9 en septiembre de 2026—, 5.900→3.900, 10% dto. por pago único, ROI), estancia clínica incluida",
  },
  cert: {
    nombre: "Certificación en Ortodoncia Plástica (para doctores que ya usan Invisalign/Spark)",
    oferta: "PRECIO (aplazado 322,22€×9 cuotas, total 2.900€; 10% dto. por pago único: 2.610€, ROI)",
  },
  estancia: {
    nombre: "Estancia clínica SUELTA en Ortodoncia Lozano (UN DÍA presencial, sin el programa de 10 meses)",
    oferta: "PRECIO (1.000 € el día, aplazable hasta en 9 cuotas), lo que se lleva (5 vídeos editados, manual de +300 páginas, 2 reuniones de seguimiento)",
  },
  // INMERSIÓN EN MARPE (03-11-2026, producto nuevo; mismos datos que
  // dashboard/lib/domain/inmersionMarpe.ts y el catálogo de productos).
  marpe: {
    nombre: "Inmersión en MARPE (DOS DÍAS presenciales en la clínica de Murcia, 6 doctores por edición, colocan su primer MARPE en paciente real; 1ª edición 25 y 26 de febrero de 2027, 2ª 20 y 21 de mayo de 2027)",
    oferta: "PRECIO (2.000 € hasta el viernes 27-11-2026 —Black Friday—, 3.000 € desde el sábado 28; se reserva plaza con 400 € por transferencia y la factura va por el total), comidas de los dos días incluidas y hotel no, sin requisito de experiencia previa, cambio de edición hasta 30 días antes y devolución solo por causa mayor",
  },
  // PACK 3 ESTANCIAS (04-11-2026, producto nuevo; mismos datos que
  // dashboard/lib/domain/pack3Estancias.ts y el catálogo de productos).
  pack3: {
    nombre: "Pack 3 Estancias (TRES DÍAS separados en Ortodoncia Lozano, lo normal un lunes al mes: Día 1 publicidad y marketing, Día 2 MARPE y microtornillos, Día 3 gestión clínica; cada día con una persona del equipo del doctor)",
    oferta: "PRECIO (4.000 € en pago único por transferencia o 9 cuotas de 444,44 € sin intereses; por separado cada estancia acompañada vale 2.000 €, las tres 6.000 €), lo que se lleva (los 5 vídeos editados, el manual de protocolos de +200 páginas y las plantillas de la clínica), fechas a elegir con 2-3 alternativas por día",
  },
};
function normPrograma(v: unknown): ProgramaKey | null {
  const s = String(v ?? "").toLowerCase();
  // El PACK antes que nada: «Pack 3 estancias» nombra la estancia y su Día 2 es de MARPE.
  if (/\bpack/.test(s)) return "pack3";
  // La Inmersión va antes que el resto: «Inmersión Clínica MARPE» no es una estancia.
  if (/marpe|inmersi/.test(s)) return "marpe";
  // La estancia va PRIMERO: su propio nombre contiene "clinic"/"estancia" y una
  // llamada de estancia suelta no se evalúa con el baremo del programa de 10 meses.
  if (/estancia/.test(s)) return "estancia";
  if (/cert|invisalign|plastic/.test(s)) return "cert";
  if (/sba|biomec/.test(s)) return "sba";
  return null;
}

/**
 * EL PLAYBOOK con el que se juzga la llamada. La estancia clínica SUELTA tiene
 * el suyo (petición del usuario, septiembre de 2026: «para estancias clínicas
 * hay que crear un sistema de valoración… ligeramente distinto y adaptado a
 * este producto»): ahí no se vende un programa de 10 meses, se vende UN DÍA, y
 * medirlo con el baremo del SBA penalizaba lo que en la estancia no existe
 * —sesiones en directo, talleres, revisión diaria— y no miraba lo único que de
 * verdad decide: a qué viene, qué se lleva y con qué fecha se queda.
 */
function playbookDe(programa: ProgramaKey | null, objecionPrecio: string): string {
  if (programa === "pack3") {
    return `Ánclate en lo que es ESTE producto (no en el programa de 10 meses, ni en una estancia suelta de un día, ni en la Inmersión en MARPE):
- Lo que se vende son TRES DÍAS separados en la clínica con el Dr. Lozano (lo normal, un lunes al mes, de 9:30 a 19:00), cada uno con una persona distinta del equipo del doctor: Día 1 publicidad y marketing (campañas de pago, seguimiento de contactos, se le graban 5 vídeos), Día 2 MARPE y microtornillos (teoría y gabinete, puede colocarlos él/ella), Día 3 gestión clínica (protocolos, higienistas, primeras visitas, presupuestos, seguimiento virtual).
- Argumentos de peso AQUÍ: ver una clínica real funcionando en las tres áreas, el tiempo entre un día y otro para aplicar lo aprendido, que el equipo lo vea con él/ella (menos barreras al cambio en la consulta) y lo que se lleva (vídeos editados, manual de +200 páginas, plantillas).
- ⛔ Lo que NO se vende en este producto: teoría de 10 meses, revisión diaria de casos ni sesiones en directo del SBA; tampoco las plazas/ediciones de la Inmersión. Si Fran prometió algo de eso, ES UN FALLO y hay que decirlo.
- Qué conviene averiguar: qué quiere resolver en cada área (captación, clínica, gestión), quién de su equipo vendría cada día, qué época le cuadra y desde dónde viaja.
- Objeciones típicas y sus técnicas: ${objecionPrecio}; cuadrar tres días de agenda, el viaje, «¿y si no puedo una de las fechas?», qué pasa si solo le interesa un área (entonces es una estancia suelta, no el pack).
- Cómo se cierra AQUÍ: con la decisión de pago (único o 9 cuotas) y 2-3 fechas candidatas para el primer día. El pack sin fechas se enfría.
- Señales de compra: pregunta por fechas, por quién puede acompañarle, por cómo se paga o por el material que se lleva.`;
  }
  if (programa === "marpe") {
    return `Ánclate en lo que es ESTE producto (no en el programa de 10 meses ni en la estancia de un día):
- Lo que se vende son DOS DÍAS en la clínica de Murcia con el Dr. Javier Lozano y su equipo, en grupos de 6 doctores, en los que cada uno COLOCA SU PRIMER MARPE en un paciente real (el paciente lo pone la clínica). El procedimiento es el de CSA; del Prof. Kee-Joon Lee (Seúl, creador del MARPE) se toman las bases biológicas.
- Argumentos de peso AQUÍ: hacerlo con las manos y no solo verlo, grupo pequeño (6 plazas), el MARPE en adultos como tratamiento que la clínica ya hace a diario, y que Javi y Enrique, siendo ya profesionales del MARPE, siguen formándose en vanguardia (curso de Seúl).
- ⛔ Lo que NO se vende en este producto: teoría de 10 meses, revisión diaria de casos, sesiones en directo ni comunidad del SBA; tampoco es la estancia clínica de un día. Si Fran prometió algo de eso, ES UN FALLO y hay que decirlo.
- Qué conviene averiguar: si ya coloca miniimplantes o algún MARPE, qué casos de adultos le llegan y deriva, qué edición le cuadra y desde dónde viaja.
- Objeciones típicas y sus técnicas: ${objecionPrecio}; «no tengo experiencia con miniimplantes» (no hace falta), el viaje y cuadrar dos días de agenda, «¿y si no puedo ir a esa fecha?» (cambio de edición hasta 30 días antes), el miedo a la primera colocación.
- Cómo se cierra AQUÍ: con la RESERVA de plaza (400 € por transferencia) en una edición concreta. Las plazas son pocas y el precio sube el 28-11: la urgencia es real y Fran puede usarla, sin inventarse otra.
- Señales de compra: pregunta por fechas, por cómo se paga la reserva, por qué tiene que traer o por el paciente, cuenta qué caso querría tratar.`;
  }
  if (programa === "estancia") {
    return `Ánclate en lo que es ESTE producto (no en el programa de 10 meses, y no en coaching genérico):
- Lo que se vende es UN DÍA: el doctor/a viene a la clínica (9:30-19:00) con el Dr. Lozano, ve pacientes y decisiones reales, ELIGE el enfoque del día (casos y técnicas auxiliares, marketing, gestión de la consulta o mixto) y se lleva 5 vídeos editados, un manual de +300 páginas y 2 reuniones de seguimiento.
- Argumentos de peso AQUÍ: ver trabajar de verdad (no teoría), un día a medida de lo que él/ella quiere resolver, lo que se lleva para después y el seguimiento posterior.
- ⛔ Lo que NO se vende en este producto: teoría, revisión diaria de casos, sesiones en directo, talleres mensuales ni comunidad — eso es el programa completo. Si Fran prometió algo de eso en esta llamada, ES UN FALLO y hay que decirlo: se está vendiendo algo distinto de lo que se va a entregar.
- Qué conviene averiguar (para PREPARAR el día, no como lista que haya que completar): a qué viene exactamente, qué casos trae o qué se le atasca, si le tira más la parte clínica o la de gestión/marketing, desde dónde viaja y qué fechas le cuadran.
- Objeciones típicas de la estancia y sus técnicas: ${objecionPrecio}; "un solo día se me queda corto", el viaje y cuadrar la agenda, "¿podré preguntar mis casos?", "¿qué me llevo para después?", y si el importe se descuenta luego si entra en el programa (esa condición la decide Fran con dirección: no se promete a la ligera).
- Cómo se cierra AQUÍ: no hace falta cerrar en la llamada, pero sí salir con FECHAS candidatas para el día y con el enfoque apuntado. Una estancia sin fecha se enfría sola, porque no hay edición ni plazo que empuje.
- Señales de compra: pregunta por fechas o por cómo llegar, pregunta qué tiene que traer, cuenta qué casos quiere enseñar, pregunta por el material que se lleva.`;
  }
  return `${
    programa === null
      ? "⚠️ No consta qué producto es. Si por lo que se habla resulta que se está vendiendo la ESTANCIA CLÍNICA SUELTA (un día presencial, sin el programa de 10 meses), NO la juzgues con el playbook de abajo —que es el del programa—: evalúa si Fran averiguó a qué viene, si le contó el día y lo que se lleva, y si la llamada acabó con una fecha encima de la mesa; y dilo en el resumen.\n\n"
      : ""
  }Ánclate en el PLAYBOOK REAL de CSA (no coaching genérico):
- Argumentos de peso: la mentoría/revisión de casos con el Dr. Lozano, las SESIONES EN DIRECTO (martes/jueves), la estancia clínica, la biomecánica avanzada (curva de Spee, refinamientos, previsibilidad), casos reales, prueba social (testimonios de compañeros).
- Qué conviene averiguar (para ADAPTAR la explicación, no como lista que haya que completar): qué sistema/marca usa, qué casos le llegan y cuáles deriva, qué quiere conseguir. Si el doctor/a ya venía decidido y no hizo falta indagar, eso NO es un fallo de Fran.
- Objeciones típicas y sus técnicas: ${objecionPrecio}; "me lo pienso", falta de tiempo/agenda, "ya hago Invisalign", sistema propio, desconfianza del método.
- Cómo se cierra AQUÍ (medido en las llamadas reales de CSA, no en manuales de venta): la llamada termina acordando la PROPUESTA y un seguimiento; la decisión se toma después. En las llamadas que acabaron en COMPRA no se pidió el cierre en la llamada, así que no lo exijas: lo que sí suma es que el doctor/a cuelgue sabiendo qué va a recibir, cuándo y qué tiene que decidir.
- Señales de compra: pregunta por pago/fechas, preguntas operativas, proyecta usarlo con un caso concreto, pide detalles del acceso.`;
}

/** Las cinco dimensiones, con las anclas de conducta de CADA producto. Las
 *  CLAVES son las mismas (cualificacion/argumentacion/objeciones/cierre/rapport)
 *  a propósito: así la nota de Fransua, la autoevaluación de Fran y todas las
 *  medias del dashboard siguen siendo comparables entre productos. */
function baremoDe(programa: ProgramaKey | null): string {
  if (programa === "pack3") {
    return `BAREMO. Puntúas la EJECUCIÓN DE FRAN, no lo caliente que viniera el doctor/a: lo que dependa del lead es CONTEXTO y NO sube ni baja la nota.
Ojo con la escala: es un producto NUEVO (noviembre de 2026) y AÚN NO hay muestra medida — no te inventes tasas ni las tomes del programa de 10 meses. Una llamada bien llevada normal está en 65-80; reserva 85-100 para lo excepcional y baja de 50 solo si hubo fallos claros. NO penalices que Fran hable mucho.
- CUALIFICACIÓN = saber qué quiere resolver en cada área · 0 no preguntó nada | 40 por encima | 65 sabe qué le preocupa en captación, clínica y gestión | 85 + quién de su equipo vendría cada día y qué época le cuadra | 100 + lo confirmó con sus palabras y ordenó los tres días alrededor de eso.
- ARGUMENTACIÓN = contar LOS TRES DÍAS ligados a lo suyo · 0 recitó lo que incluye | 40 ventajas genéricas | 65 le contó qué verá cada día | 85 + conectó cada día con una necesidad suya y con lo que se lleva | 100 + un caso real parecido que le hizo proyectarse. ⛔ Si prometió cosas del programa de 10 meses o de la Inmersión, baja la nota y ponlo en "debilidades".
- OBJECIONES = la agenda de tres días, el viaje, las fechas, el precio · 0 las esquivó | 40 de pasada | 65 bien contestadas | 85 + con concreción y comprobando que quedaba conforme | 100 + destapó la que no decía. Si apenas hubo pegas, deja 65 y dilo en el resumen.
- CIERRE = pago decidido y fechas en camino · 0 quedó en el aire | 40 «te paso la información» | 65 acordaron la propuesta y volver a hablar | 85 + forma de pago elegida y fechas candidatas del primer día | 100 + salió con el pack apalabrado y la primera fecha propuesta.
- RAPPORT = claridad y trato · 0 confuso o cortante | 40 correcto pero plano | 65 se entiende y el trato es cómodo | 85 + explica los tres días con claridad y responde a lo que pregunta | 100 + conversación de tú a tú.
`;
  }
  if (programa === "marpe") {
    return `BAREMO. Puntúas la EJECUCIÓN DE FRAN, no lo caliente que viniera el doctor/a: lo que dependa del lead (si ya venía decidido, su presupuesto, sus pegas) es CONTEXTO y NO sube ni baja la nota.
Ojo con la escala: es un producto NUEVO (noviembre de 2026) y AÚN NO hay muestra medida de cuántas llamadas acaban en reserva — no te inventes tasas ni las tomes del programa de 10 meses. Una llamada bien llevada normal está en 65-80; reserva 85-100 para lo excepcional y baja de 50 solo si hubo fallos claros de ejecución. NO penalices que Fran hable mucho.
- CUALIFICACIÓN = saber de dónde parte · 0 no preguntó nada | 40 por encima | 65 sabe si coloca miniimplantes o MARPE y qué casos de adultos le llegan | 85 + qué quiere conseguir con el MARPE en su consulta y qué edición le cuadra | 100 + lo confirmó con sus palabras y ordenó la llamada alrededor de eso.
- ARGUMENTACIÓN = contar los DOS DÍAS ligados a lo suyo · 0 recitó lo que incluye | 40 ventajas genéricas | 65 le contó qué hará esos dos días y que colocará su primer MARPE | 85 + concretó el grupo de 6, el paciente real y lo que se lleva para empezar en su consulta | 100 + un caso real parecido al suyo que le hizo proyectarse. ⛔ Si prometió cosas del programa de 10 meses o de la estancia de un día, baja la nota y ponlo en "debilidades".
- OBJECIONES = resolver lo que frena aquí: la experiencia previa, el viaje, la fecha, el precio · 0 las esquivó | 40 de pasada | 65 bien contestadas | 85 + con concreción y comprobando que quedaba conforme | 100 + destapó la que no decía. Si apenas hubo pegas, deja 65 y dilo en el resumen.
- CIERRE = que la plaza quede reservada o en camino · 0 quedó en el aire | 40 «te paso la información» | 65 acordaron la reserva y volver a hablar | 85 + con edición concreta y sabiendo el doctor/a cómo y hasta cuándo reservar (400 €, precio hasta el 27-11) | 100 + salió con la reserva hecha o la transferencia comprometida con fecha.
- RAPPORT = claridad y trato · 0 confuso o cortante | 40 correcto pero plano | 65 se entiende y el trato es cómodo | 85 + explica lo técnico con claridad y responde a lo que pregunta | 100 + conversación de tú a tú: el doctor/a cuenta lo que le preocupa de verdad.
`;
  }
  if (programa === "estancia") {
    return `BAREMO. Puntúas la EJECUCIÓN DE FRAN, no lo caliente que viniera el doctor/a: todo lo que dependa del lead (cuántas pegas trae, si ya venía decidido, su presupuesto, su entusiasmo) es CONTEXTO y NO sube ni baja la nota.
Ojo con la escala: esto es una venta CORTA (1.000 €, un día) y de estancias sueltas AÚN NO hay muestra medida en CSA — no te inventes tasas de conversión ni las tomes prestadas del programa de 10 meses. Una llamada bien llevada normal está en 65-80; reserva 85-100 para lo excepcional y baja de 50 solo si hubo fallos claros de ejecución. NO penalices que Fran hable mucho ni el reparto del turno de palabra.
- CUALIFICACIÓN = saber A QUÉ VIENE, para poder prepararle el día · 0 no preguntó nada, soltó lo que incluye | 40 preguntó por encima | 65 sabe qué quiere ver y qué se le atasca | 85 + sabe qué casos trae, cómo es su consulta y qué espera llevarse | 100 + dejó PACTADO el enfoque del día con las palabras del propio doctor/a.
- ARGUMENTACIÓN = contarle EL DÍA, no un temario · 0 recitó lo que incluye | 40 ventajas genéricas | 65 le contó cómo es el día conectándolo con lo suyo | 85 + concretó qué vería en SU enfoque y qué se lleva (los 5 vídeos, el manual, las 2 reuniones) | 100 + le puso un ejemplo real de alguien que vino con su mismo problema y con qué se fue. ⛔ Si prometió cosas del programa de 10 meses (teoría, revisión diaria de casos, sesiones en directo, talleres), baja la nota y ponlo en "debilidades": se estaría vendiendo otro producto.
- OBJECIONES = resolver lo que de verdad frena aquí: el viaje, la fecha, "un día es poco", el precio · 0 las esquivó o las cortó | 40 respondió de pasada | 65 las contestó bien | 85 + con concreción (qué pasa exactamente ese día, cómo se cuadra la fecha) y comprobando que quedaba conforme | 100 + destapó la que no estaba diciendo. Si apenas puso pegas, eso NO es mérito ni demérito: deja 65 y dilo en el resumen.
- CIERRE = que el día quede EN FIRME o en camino · 0 quedó en el aire | 40 "te paso la información y ya me dices" | 65 acordaron la propuesta y volver a hablar | 85 + con fechas concretas candidatas para la estancia y sabiendo el doctor/a qué tiene que decidir | 100 + salió con el día apalabrado, a falta de confirmar el pago o de cuadrar la agenda de la clínica.
- RAPPORT = claridad y trato · 0 confuso o cortante | 40 correcto pero plano | 65 se entiende bien y el trato es cómodo | 85 + explica con claridad cómo es el día y responde a lo que pregunta | 100 + conversación de tú a tú: el doctor/a se abre y cuenta qué le preocupa de verdad.
`;
  }
  return `BAREMO. Puntúas la EJECUCIÓN DE FRAN, no lo caliente que viniera el doctor/a. Todo lo que dependa del lead (cuántas objeciones trae, si ya estaba decidido, si viene recomendado, su presupuesto, su entusiasmo) es CONTEXTO y NO baja ni sube la nota: solo se evalúa lo que Fran controla.
Calibrado con las llamadas REALES de CSA: aquí el 100% llega a propuesta y ~1 de cada 3 compra a 3.900 €, así que una llamada bien llevada NORMAL está en 65-80. Reserva 85-100 para lo excepcional y baja de 50 solo si hubo fallos claros de ejecución. NO penalices que Fran hable mucho: en la venta de una formación de 10 meses hay que EXPLICAR, y en estas llamadas quien compra y quien no compra hablan por igual (medido: 76% en ambos casos). Ni el tiempo ni el reparto del turno de palabra son criterio.
- CUALIFICACIÓN = entender SU caso para poder adaptar la explicación · 0 no preguntó nada, soltó el programa igual para todos | 40 preguntó lo justo (qué sistema usa) | 65 sabe su situación y qué necesita | 85 + qué casos le llegan, qué deriva y qué quiere conseguir | 100 + lo confirmó con él/ella y ordenó la llamada alrededor de eso.
- ARGUMENTACIÓN = explicar el programa ligado a lo suyo y con CONCRECIÓN · 0 recitó el temario | 40 ventajas genéricas | 65 conectó las partes con su situación | 85 + argumentos concretos del playbook (casos reales resueltos en vídeo, mentoría del Dr. Lozano, sesiones en directo, biomecánica) | 100 + un caso parecido al suyo que le hizo proyectarse. Los argumentos CONCRETOS son los que aparecen en las llamadas de CSA que acaban en compra.
- OBJECIONES = resolver con evidencia lo que preocupa · 0 las esquivó o las cortó | 40 respondió de pasada | 65 las contestó bien | 85 + con datos/casos y comprobando que quedaba conforme | 100 + destapó la que no estaba diciendo. Si el doctor/a apenas puso pegas, eso NO es mérito ni demérito de Fran: puntúa cómo trató las que hubo (y si no hubo ninguna, deja 65 y dilo en el resumen).
- CIERRE = que la llamada acabe con el siguiente paso CLARO · 0 quedó en el aire | 40 "te mando algo y ya hablamos" | 65 acordaron propuesta y quedaron en volver a hablar | 85 + con fecha concreta de seguimiento y sabiendo el doctor/a qué decidir | 100 + resolvió en la llamada lo que faltaba para decidir. OJO: en CSA se vende llamada -> propuesta -> decisión; NO exijas cerrar en la llamada ni pedir cita con dos franjas, y no penalices no haber "pedido el cierre" (en las llamadas que acabaron en COMPRA no se pidió).
- RAPPORT = claridad y trato · 0 confuso o cortante | 40 correcto pero plano | 65 se entiende bien y el trato es cómodo | 85 + explica lo técnico de forma que se entiende, recoge lo que el otro dice y responde a lo que pregunta | 100 + conversación de tú a tú, el doctor/a se abre. En una formación, EXPLICAR BIEN es parte de vender: la didáctica suma, no resta.
`;
}

function buildPrompt(transcript: string, cals: CalibracionHint[] = [], programa: ProgramaKey | null = null): string {
  const prog = programa ? PROGRAMA_BRIEF[programa] : null;
  const contextoPrograma = prog
    ? `Esta llamada es del programa ${prog.nombre} — evalúa contra ESA oferta, no contra otro programa.`
    : `CSA vende CUATRO cosas distintas: ${PROGRAMA_BRIEF.sba.nombre}, ${PROGRAMA_BRIEF.cert.nombre}, ${PROGRAMA_BRIEF.estancia.nombre} y ${PROGRAMA_BRIEF.marpe.nombre}. Deduce cuál se está vendiendo y evalúa contra la oferta de ESE producto (no los mezcles); si lo que se vende es la estancia suelta, no la juzgues como si fuera el programa de 10 meses.`;
  const objecionPrecio = prog
    ? prog.oferta
    : `según el producto — SBA: ${PROGRAMA_BRIEF.sba.oferta}; Certificación: ${PROGRAMA_BRIEF.cert.oferta}; Estancia suelta: ${PROGRAMA_BRIEF.estancia.oferta}; Inmersión en MARPE: ${PROGRAMA_BRIEF.marpe.oferta}`;
  return `Eres analista comercial senior de Common Sense Aligners (CSA), que forma a dentistas con los programas del Dr. Javier Lozano. Fran es el comercial. ${contextoPrograma} Analiza esta transcripción de una LLAMADA DE VENTA (Plaud) y evalúa CÓMO condujo Fran la llamada: qué hizo bien, qué falló y por qué esa llamada acabaría (o no) convirtiendo. NO redactes propuesta; ESTO ES EVALUACIÓN.${buildCalibracionBlock(cals)}

${playbookDe(programa, objecionPrecio)}

REGLAS de salida:
- "resumen": 1-2 frases de qué pasó en la llamada y cómo quedó.
- "producto": SBA / Certificación / Estancia / Inmersión en MARPE si se deduce, si no null.
- "diarizado": true SOLO si la transcripción distingue quién habla (hay marcas de interlocutor). Si es una masa de texto sin distinguir, false.
- "talkRatioComercial": si "diarizado" es true, % aproximado (0-100) del tiempo que habla FRAN (el comercial); si false, null. Es un DATO DESCRIPTIVO, no una nota: en estas llamadas de formación quien compra y quien no compra hablan lo mismo, así que no lo uses para puntuar ni lo cites como debilidad por sí solo.
- "cualifico": true/false/null — ¿cualificó de verdad al doctor/a (sistema, volumen, decisor, dolor)?
- "dolorPrincipal": el dolor/necesidad central detectado, o null.
- "argumentosUsados": array de los argumentos del Playbook que Fran usó (usa términos como "mentoría Dr. Lozano", "sesiones en directo", "estancia clínica", "biomecánica", "prueba social").
- "senalesCompra": array de señales de compra observadas (vacío si ninguna).
- "objeciones": array de {objecion, resuelta (bool), tecnica (cómo la manejó o null), cita (textual «…» o null)} con TODAS las objeciones/dudas que surgieron.
- "objecionPrincipalAbierta": la objeción sin resolver que más pesa para el no-cierre, o null si no quedó ninguna.
- "pidioCierre": true/false/null — ¿pidió explícitamente el siguiente paso/cierre?
- "proximoPaso": el compromiso concreto que quedó (con fecha si la hay), o null si la llamada quedó en el aire.
- "sentimentLead": uno de "entusiasmo", "interes", "escepticismo", "rechazo", "neutro".
- "scores": objeto {cualificacion, argumentacion, objeciones, cierre, rapport}, cada uno 0-100. NO puntúes "a ojo": usa el BAREMO de abajo y elige el tramo cuya conducta describa lo que pasó de verdad.
- "scoreGlobal": 0-100, valoración global. Debe quedar cerca de la media de las cinco dimensiones (±10): si te sale muy lejos, revisa las dimensiones.

${baremoDe(programa)}
- "fortalezas"/"debilidades": arrays de {texto (qué hizo bien / qué falló, 1 frase), cita (evidencia textual «…» o null)}. 2 a 4 de cada, las más relevantes.
- "recomendaciones": 1 a 3 acciones concretas para que Fran mejore la PRÓXIMA llamada de este tipo.
- "confianza": "alta" si la transcripción da material claro; "media" si falta contexto; "baja" si es pobre/corta o no se distingue bien la conversación.
- Español de España. NO inventes: si algo no está en la transcripción, dilo en la dimensión correspondiente (score bajo / campo null), no lo rellenes a ojo.

TRANSCRIPCIÓN (Plaud):
${comoDato(transcript, "transcripcion")}

Responde ÚNICAMENTE con un objeto JSON con EXACTAMENTE estas claves: ${SCHEMA_KEYS.join(", ")}.`;
}

const SENTIMENTS: CallSentiment[] = ["entusiasmo", "interes", "escepticismo", "rechazo", "neutro"];
const clamp100 = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 0;
};
const strOrNull = (v: unknown): string | null => {
  const s = typeof v === "string" ? v.trim() : "";
  return s ? s.slice(0, 500) : null;
};
const strArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 12) : [];
const boolOrNull = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

function parsePuntos(raw: unknown): CallPunto[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((p): CallPunto | null => {
      if (typeof p === "string") return p.trim() ? { texto: p.trim().slice(0, 400), cita: null } : null;
      if (p && typeof p === "object") {
        const o = p as Record<string, unknown>;
        const texto = String(o.texto ?? "").trim();
        return texto ? { texto: texto.slice(0, 400), cita: strOrNull(o.cita) } : null;
      }
      return null;
    })
    .filter((p): p is CallPunto => p !== null)
    .slice(0, 5);
}

function parseObjeciones(raw: unknown): CallObjecion[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((r): CallObjecion | null => {
      if (!r || typeof r !== "object") return null;
      const o = r as Record<string, unknown>;
      const objecion = String(o.objecion ?? "").trim();
      if (!objecion) return null;
      return {
        objecion: objecion.slice(0, 300),
        resuelta: o.resuelta === true,
        tecnica: strOrNull(o.tecnica),
        cita: strOrNull(o.cita),
      };
    })
    .filter((r): r is CallObjecion => r !== null)
    .slice(0, 12);
}

function validate(obj: unknown): CallAnalysis | null {
  if (!obj || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;
  if (typeof o.resumen !== "string" || !o.resumen.trim()) return null;
  const s = (o.scores && typeof o.scores === "object" ? o.scores : {}) as Record<string, unknown>;
  const diarizado = o.diarizado === true;
  return {
    resumen: o.resumen.trim().slice(0, 800),
    producto: strOrNull(o.producto),
    diarizado,
    talkRatioComercial: diarizado && Number.isFinite(Number(o.talkRatioComercial)) ? clamp100(o.talkRatioComercial) : null,
    cualifico: boolOrNull(o.cualifico),
    dolorPrincipal: strOrNull(o.dolorPrincipal),
    argumentosUsados: strArr(o.argumentosUsados),
    senalesCompra: strArr(o.senalesCompra),
    objeciones: parseObjeciones(o.objeciones),
    objecionPrincipalAbierta: strOrNull(o.objecionPrincipalAbierta),
    pidioCierre: boolOrNull(o.pidioCierre),
    proximoPaso: strOrNull(o.proximoPaso),
    sentimentLead: SENTIMENTS.includes(o.sentimentLead as CallSentiment) ? (o.sentimentLead as CallSentiment) : "neutro",
    scores: {
      cualificacion: clamp100(s.cualificacion),
      argumentacion: clamp100(s.argumentacion),
      objeciones: clamp100(s.objeciones),
      cierre: clamp100(s.cierre),
      rapport: clamp100(s.rapport),
    },
    scoreGlobal: clamp100(o.scoreGlobal),
    fortalezas: parsePuntos(o.fortalezas),
    debilidades: parsePuntos(o.debilidades),
    recomendaciones: strArr(o.recomendaciones).slice(0, 3),
    confianza: o.confianza === "alta" || o.confianza === "media" || o.confianza === "baja" ? o.confianza : "media",
  };
}

/**
 * Evalúa una transcripción con el baremo y devuelve el análisis validado (o null
 * si la IA no dio un JSON usable).
 *
 * Está fuera de la ruta a propósito: así se puede probar el BAREMO contra una
 * transcripción real sin levantar el servidor ni pasar por HTTP
 * (`npx tsx --env-file=.env scripts/diag-rubric.ts <fichero.txt>`), que es como
 * se comprobó el efecto del cambio de rubric antes de desplegarlo.
 */
export async function analyzeCallTranscript(
  transcript: string,
  programa: ProgramaKey | null = null,
  calibraciones: CalibracionHint[] = [],
): Promise<CallAnalysis | null> {
  const clipped = transcript.length > MAX_TRANSCRIPT_CHARS ? transcript.slice(0, MAX_TRANSCRIPT_CHARS) : transcript;
  const raw = await runJson<Record<string, unknown>>(buildPrompt(clipped, calibraciones, programa), suggestModel);
  return raw ? validate(raw) : null;
}

export function registerCallRoutes(app: FastifyInstance): void {
  // POST /calls/analyze { transcript } → evaluación de rendimiento de la llamada.
  app.post("/calls/analyze", async (req, reply) => {
    const body = (req.body ?? {}) as { transcript?: unknown; calibraciones?: unknown; programa?: unknown };
    const transcript = typeof body.transcript === "string" ? body.transcript.trim() : "";
    if (!transcript) return reply.status(400).send({ ok: false, error: 'Falta "transcript".' });
    if (transcript.length < 200) {
      return reply.status(422).send({ ok: false, error: "La transcripción es demasiado corta para analizar la llamada con rigor." });
    }
    const calibraciones: CalibracionHint[] = Array.isArray(body.calibraciones) ? (body.calibraciones as CalibracionHint[]) : [];
    try {
      const analysis = await analyzeCallTranscript(transcript, normPrograma(body.programa), calibraciones);
      if (!analysis) return reply.status(503).send({ ok: false, error: "La IA no pudo analizar la llamada. Reintenta." });
      return { ok: true, analysis };
    } catch (e) {
      return reply.status(503).send({ ok: false, error: "IA no disponible: " + (e as Error).message });
    }
  });
}
