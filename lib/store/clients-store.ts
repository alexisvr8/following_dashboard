import { isAILimitError } from "@/lib/llm/ai-limit";
import { randomUUID } from "crypto";
import { mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import path from "path";
import { DATA_DIR, getState, setState, usingSupabase } from "@/lib/store/backend";
import { supabaseAdmin } from "@/lib/supabase/admin";
import type { MeetingDecision } from "@/lib/utils/gemini-notes-parser";
import { applyCorrections, type TranscriptSuggestion } from "@/lib/utils/transcript";
import type { Correction } from "@/lib/store/settings-store";
import { answeredRequests, collectMailItems, mailTicketId, type MailItem } from "@/lib/utils/mail-items";
import type { AISide, AIStatus, PostMeetingOutput } from "@/lib/llm/postmeeting-schema";
import type { AccountAnalysisOutput, Level } from "@/lib/llm/account-analysis-schema";
import type { AccountAuditOutput } from "@/lib/llm/account-audit-schema";
import { keywordSimilarity } from "@/lib/utils/mail-classify";
import { accountActionables, stepTicketId } from "@/lib/utils/actionables";
import type { MinutaAction, MinutaItem } from "@/lib/utils/minuta-review";

export { mailTicketId };

// Clientes descubiertos desde Gemini Notes. Persistencia: ver "Persistencia" más abajo.

/** `closed` = cuenta cerrada (pasó a Soporte): sale de Capacidad, accionables, alertas, IA y sync; datos congelados. */
export type ClientStatus = "pending" | "assigned" | "unassigned" | "ignored" | "closed";

export interface MeetingAttendee {
  email: string;
  name: string | null;
}

export interface MeetingSpeaker {
  name: string;
  turns: number;
}

export interface DiscoveredMeeting {
  id: string; // id del mensaje de Gmail
  docId: string | null;
  title: string;
  date: string;
  summary: string | null;
  nextSteps: string[];
  durationMinutes?: number | null;
  /** Todos los asistentes del evento de Calendar (internos y externos, sin salas). */
  attendees?: MeetingAttendee[];
  /** Temas tratados, del Resumen de la minuta. `undefined` = minuta aún sin reprocesar. */
  milestones?: string[];
  decisions?: MeetingDecision[];
  /** Compromisos/pedidos de la transcripción. `undefined` = aún sin procesar. */
  transcript?: TranscriptSuggestion[];
  /** Quiénes hablaron en la transcripción (nombre tal como lo pone Gemini) y cuántos turnos. `undefined` = sin procesar. */
  speakers?: MeetingSpeaker[];
  /** Mail post-reunión generado por Claude (`lib/integrations/meeting-ai.ts`); sus accionables = `nextSteps`. */
  ai?: MeetingAI;
  /** Intentos fallidos de generación (se deja de intentar en `AI_MAX_ATTEMPTS`). */
  aiAttempts?: number;
  aiError?: string;
}

export interface MeetingAIStep {
  status: AIStatus | "Hecho";
  empresa: AISide;
  requiereRevision?: boolean;
  /** Versión corta para el mail ("Título: resumen"); la card usa el detalle completo de `nextSteps`. */
  mail?: string;
}

export interface MeetingAI {
  model: string;
  generatedAt: string;
  objetivo: string;
  /** Apertura y cierre redactados por la IA (reuniones procesadas antes no los tienen: van por reglas). */
  intro?: string;
  cierre?: string;
  puntos: string[];
  charlamos: string[];
  /** Por índice de `nextSteps` (accionables y, al final, lo ya avanzado). */
  steps: MeetingAIStep[];
  revision: string[];
  /** `nextSteps` originales de Gemini, antes de reemplazarlos por los de la IA. */
  geminiNextSteps: string[];
  /**
   * Solo contexto (objetivo / puntos / charlamos / revisión): la reunión ya tenía accionables tocados, así que
   * `nextSteps` no se reemplazó (los ids dependen del índice) y `steps` queda vacío (status/lado por reglas).
   */
  contextOnly?: true;
}

export interface CustomActionable {
  id: string;
  title: string;
  /** Reunión a la que queda asociado (para fechas y arrastre). */
  meetingId: string;
  createdAt: string;
  /** "ia" = lo agregó el análisis semanal (`setAccountAnalysis`); sin valor = a mano o sugerencia aceptada. */
  source?: "ia";
  /** De dónde lo sacó la IA ("Mail de Facundo 12/11: «Accesos»"). */
  evidence?: string;
}

export interface StatusAI {
  meetingId: string;
  /** Huella de la entrada (`statusKey`): si cambió lo tildado o llegó un mail, deja de aplicarse. */
  key: string;
  generatedAt: string;
  model: string;
  apertura: string;
  /** Ref del punto ("H1", "N2"…) → texto redactado. */
  items: Record<string, string>;
  cierre: string;
  revision: string[];
  error?: string;
}

/** Respuesta sugerida con IA a los mails del cliente sin contestar (`lib/integrations/reply-ai.ts`). */
export interface ReplyAI {
  /** Huella de la entrada (`replyKey`): si llegó otro mail o cambió lo tildado, deja de aplicarse. */
  key: string;
  generatedAt: string;
  model: string;
  /** Cuerpo sin saludo ni firma (los pone la app). */
  cuerpo: string;
  revision: string[];
  /** Accionables que el cliente dio por hechos en sus mails y la app tildó sola (para avisarlo en el borrador). */
  resolved?: { ticketId: string; text: string; motivo: string }[];
}

/** Análisis semanal de la cuenta con IA (`lib/integrations/account-analysis.ts`). */
export interface AccountAnalysis {
  /** Lunes de la semana analizada (AAAA-MM-DD). */
  week: string;
  generatedAt: string;
  model: string;
  basis: "reunion" | "mails";
  /** Desde cuándo se leyeron los mails (ISO). */
  since: string;
  threadsRead: number;
  mailsRead: number;
  /** Quedaron hilos afuera por el tope de texto. */
  truncated?: boolean;
  /** Ref del prompt ("A3") → id del ticket. */
  refs: Record<string, string>;
  output: AccountAnalysisOutput;
  /** Accionables nuevos que el análisis agregó al tablero. */
  addedTicketIds: string[];
  /** Texto de cada ref al analizar: una reescritura solo se ofrece si el accionable no cambió desde entonces. */
  refTexts?: Record<string, string>;
  /** Reescrituras ya resueltas en el modal "Mejoras IA" (por ref). */
  rewritesResolved?: Record<string, "accepted" | "dismissed">;
}

/** Auditoría única con IA (`scripts/audit-accounts.ts`): propuestas que el PM acepta o descarta en /accionables. */
export interface AccountAudit {
  generatedAt: string;
  model: string;
  /** Ref del prompt ("A3") → id del ticket. */
  refs: Record<string, string>;
  /** Texto de cada ref al auditar: si cambió, la propuesta deja de ofrecerse. */
  refTexts: Record<string, string>;
  output: AccountAuditOutput;
  /** Propuestas resueltas (clave `AuditProposal.key`). */
  resolved?: Record<string, { action: "applied" | "dismissed"; at: string }>;
  meetingsRead: number;
  threadsRead: number;
  partnerThreadsRead: number;
}

export interface ClientRecord {
  id: string; // dominio, o email si es freemail
  domain: string;
  name: string;
  status: ClientStatus;
  contactEmails: string[];
  meetings: DiscoveredMeeting[];
  /** @deprecated Legado del Tablero Seguimiento (eliminado): se conserva solo para no perder datos guardados. */
  trackingStatus: string | null;
  doneTicketIds?: string[];
  /** Fecha en que se marcó cada ticket como hecho (los previos a esta feature no tienen). */
  doneTicketAt?: Record<string, string>;
  /** Último cambio de cualquier ticket (invalida el borrador de seguimiento guardado). */
  ticketsUpdatedAt?: string;
  /** Último cambio en cómo se nombra a la cuenta o sus contactos (invalida el borrador guardado). */
  profileUpdatedAt?: string;
  /** Texto corregido a mano de un accionable: ticket → texto. */
  actionableEdits?: Record<string, string>;
  /** Accionables creados a mano; cuentan igual que los de la minuta (Cuentas, Capacidad y mails). */
  customActionables?: CustomActionable[];
  /** Fecha de entrega puesta a mano (AAAA-MM-DD): manda sobre la detectada en la minuta y la meta interna. */
  actionableDue?: Record<string, string>;
  /** Minutos estimados puestos a mano (si falta, `settings.hoursPerActionable`). */
  actionableEstimate?: Record<string, number>;
  /** Lado corregido a mano (manda sobre el detectado). */
  actionableSide?: Record<string, "debo" | "me_deben">;
  /** Sugerencias de la transcripción ya resueltas (aceptada → accionable propio; descartada → enseña). */
  suggestions?: Record<string, { state: "accepted" | "dismissed"; at: string; text: string; ticketId?: string }>;
  /** Accionables detectados que quité porque no correspondían. */
  removedTicketIds?: string[];
  /** Pedidos y compromisos detectados en mails: siguen aunque el mail salga de `activity.recentMails`. */
  mailActionables?: Record<string, MailItem>;
  /** @deprecated Legado del Tablero Seguimiento (eliminado): cards ubicadas a mano. Solo se conserva el dato. */
  boardOverrides?: Record<string, { status: string; at: string }>;
  profile?: ClientProfile;
  /** Snapshot de la última sincronización Gmail/Calendar (`POST /api/clients/sync-activity`). */
  activity?: ClientActivity;
  /** Follow-ups editados / enviados a Gmail, por id de meeting. */
  followups?: Record<string, FollowupDraft>;
  /** Último análisis semanal con IA. */
  analysis?: AccountAnalysis;
  /** Auditoría única con IA (cruce reuniones + mails + tablero). */
  audit?: AccountAudit;
  /** Diferencias entre el mail semanal generado y el enviado, para revisar una por una (id → ítem). */
  weeklyReview?: Record<string, WeeklyReviewItem>;
  /** Último error del análisis (se reintenta en la próxima corrida). */
  analysisError?: { at: string; message: string };
  /** Textos que la IA ya agregó alguna vez (aunque después se quitaron): no se vuelven a agregar. */
  aiLearned?: string[];
  /** Minutos estimados por la IA (minuta post-reunión o análisis semanal) por ticket; la estimación manual manda. */
  aiEstimate?: Record<string, number>;
  /** Redacción con IA del mail de seguimiento vigente (`lib/integrations/status-ai.ts`); vale mientras `key` coincida. */
  statusAI?: StatusAI;
  /** Respuesta sugerida con IA a lo que el cliente espera (botón Responder del Pulso de cuentas). */
  replyAI?: ReplyAI;
  /** "Pedir status" redactado con IA (mismo formato que `replyAI`). */
  reminderAI?: ReplyAI;
  /** Fallos seguidos al redactar el mail de seguimiento para la huella `key` (la sync corta tras `STATUS_AI_MAX_ATTEMPTS`). */
  statusAIError?: { key: string; attempts: number; at: string; message: string };
}

/** Mail real (no invitación, no auto-respuesta, no minuta) intercambiado con referentes. */
export interface MailRef {
  messageId: string;
  threadId: string;
  from: string;
  fromName: string | null;
  /** Destinatarios (To + Cc): a quién responder si el seguimiento parte de este mail. */
  recipients?: string[];
  subject: string;
  date: string;
  /** Texto propio del mail (sin citas), recortado. */
  excerpt: string;
  /** Tickets de la última reunión que este mail parece tratar (match por palabras clave). */
  relatedTicketIds: string[];
  /** Quién lo escribió: el cliente (referentes/invitados), un compañero del dominio propio, o yo. */
  direction?: MailDirection;
  /**
   * Del lado cliente pero escrito por un tercero (partner, desarrollador externo, proveedor del ERP): entra porque el
   * cliente está en el mail o en el hilo, o porque su dominio está vinculado a la cuenta (`profile.linkedContacts`).
   */
  thirdParty?: boolean;
  /** Pedidos/preguntas detectados en mails del cliente (→ accionables de mi lado). */
  requests?: string[];
  /** Compromisos detectados en mails míos (→ accionables de mi lado). */
  commitments?: string[];
}

export type MailDirection = "client" | "team" | "me";

export interface ThreadRef {
  threadId: string;
  subject: string;
  date: string;
  /** Hilo de seguimiento fijado de la cuenta (`profile.followupThread`). */
  pinned?: boolean;
}

/** Estado en Gmail del hilo fijado (lo revisa cada sync): si se borró o llegó al tope de Gmail, no se usa. */
export interface PinnedThreadStatus {
  threadId: string;
  /** Mensajes reales del hilo (Gmail no agrega más de 100 a un hilo). */
  messages: number;
  /** Fecha del último mensaje. */
  date: string | null;
  missing?: boolean;
}

export interface ClientActivity {
  syncedAt: string;
  /** Último mail real de cualquier participante (cliente, equipo o yo). */
  lastMail?: MailRef | null;
  /** Mails reales más recientes en cualquier dirección (trazabilidad). */
  recentMails?: MailRef[];
  /** Último mail real del lado del cliente. */
  lastInboundMail: MailRef | null;
  /** Mails reales del lado del cliente dentro de `recentMails`. */
  recentInbound: MailRef[];
  /** Hilos recientes con referentes (cualquier dirección): destino del follow-up. */
  threads: ThreadRef[];
  /** Estado del hilo fijado (`profile.followupThread`), si la cuenta tiene uno. */
  pinnedThread?: PinnedThreadStatus | null;
  /** Último evento de Calendar ya realizado con el cliente; `hasNotes` = tiene minuta. */
  lastCalendarMeeting: { title: string; date: string; hasNotes: boolean } | null;
  /** Mails descartados por tipo (invitaciones de Calendar, auto-respuestas, minutas). */
  skipped: { invitation: number; autoReply: number; minutes: number; automation?: number };
}

export interface FollowupDraft {
  meetingId: string;
  subject: string;
  body: string;
  to: string[];
  /** Referentes/equipo en copia: mail nuevo (todos) o resto del hilo al "Responder a todos". */
  cc?: string[];
  updatedAt: string;
  gmailDraftId?: string;
  gmailMessageId?: string;
  threadId?: string | null;
  draftCreatedAt?: string;
  /** Texto que quedó en el borrador de Gmail (para avisar cuando hay avances que todavía no tiene). */
  gmailBody?: string;
  /** Cuándo se envió desde la app; el próximo borrador se genera de cero con el estado actual. */
  sentAt?: string;
  /** Si lo generó el cron de seguimiento: fecha del último movimiento que lo disparó (dedupe). */
  autoFor?: string;
  /** Avisos para quien revisa el borrador: se muestran en la UI, nunca van en el mail. */
  reviewNotes?: string[];
  /** Por qué se eligió el hilo (`pickFollowupThread`): fijado / asunto estándar / último con el cliente / nuevo. */
  threadReason?: "pinned" | "standard" | "recent" | "new" | "anchor";
  /** Recordatorio de un solo punto: el accionable (me deben) por el que se pide status. */
  ticketId?: string;
  /** Respuesta (`reply`): "Responder" y pedidos por mail que contesta; al enviarla se dan por respondidos. */
  replyTicketIds?: string[];
  /** Respuesta (`reply`): el cuerpo lo redactó la IA (`client.replyAI` vigente). */
  ai?: boolean;
  /** Mail de los lunes redactado con IA: huella de la entrada (`weeklyKey`); igual = el borrador ya está al día. */
  aiKey?: string;
  /** Mail de los lunes: ticket de cada punto numerado, en orden (para comparar con lo que se envió). */
  weeklyItems?: string[];
  /** Mail de los lunes: qué hice con el borrador en Gmail (`captureWeeklyOutcomes`). */
  outcome?: WeeklyOutcome;
  /** Minuta post-reunión y resumen del viernes: cada línea de accionable con su ticket, para validar lo que se envía (`minutaChanges`). */
  minutaItems?: MinutaItem[];
  /** Mail de los lunes en versión recordatorio (el viernes ya salió el resumen): sin puntos que revisar. */
  mondayNudge?: boolean;
  /** Minuta con borrador en Gmail: ya se revisó qué pasó con él (enviada desde Gmail / borrada). */
  minutaChecked?: { state: "sent" | "deleted"; at: string };
  /** Minuta enviada desde la app: cambios que se aplicaron al tablero (para "Deshacer"). */
  minutaApplied?: MinutaApplied;
}

export interface MinutaApplied {
  at: string;
  entries: (
    | { op: "done" | "created"; ticketId: string }
    | { op: "removed"; ticketId: string; custom?: NonNullable<ClientRecord["customActionables"]>[number] }
  )[];
  undoneAt?: string;
}

/**
 * Qué pasó con el borrador semanal: enviado o programado (con el texto real, que pasa a ser la referencia de estilo),
 * reemplazado por otro mail mío en el hilo sin la lista de puntos, o borrado sin enviar nada.
 */
export interface WeeklyOutcome {
  state: "sent" | "scheduled" | "replaced" | "deleted";
  /** Cuándo se envió / para cuándo se programó / cuándo se detectó el borrado. */
  at: string;
  /** Texto propio del mail enviado (sin citas ni firma). */
  body?: string;
  checkedAt: string;
}

/**
 * Revisión del mail semanal (modal "Del mail semanal" en /accionables): diferencias entre el borrador y lo que envié.
 * removed = punto que saqué (¿hecho / no corresponde / sigue?); added = punto nuevo que escribí (¿crear card?);
 * skipped = cuenta sin mail esa semana (¿confirmás que no correspondía?).
 */
export interface WeeklyReviewItem {
  id: string;
  /** Lunes de la semana (AAAA-MM-DD). */
  week: string;
  /** marked_done = punto de la minuta que pasaste a "Hecho" al enviarla. */
  kind: "removed" | "added" | "skipped" | "marked_done";
  /** De qué mail sale: semanal (default), minuta post-reunión enviada desde Gmail (`week` = día de la reunión) o resumen del viernes (`week` = lunes de esa semana). */
  source?: "minuta" | "viernes";
  /** Minuta: reunión de la que salió (un punto agregado se crea como accionable de esa reunión). */
  meetingId?: string;
  ticketId?: string;
  title: string;
  detail?: string;
  owner?: string | null;
  /** skipped: "deleted" (borraste el borrador) o "replaced" (mandaste otro mail en el hilo). */
  how?: "deleted" | "replaced";
  createdAt: string;
  state?: "done" | "not_applicable" | "keep" | "created" | "ignored" | "ok";
  reason?: string;
  resolvedAt?: string;
  createdTicketId?: string;
}

/** meeting = minuta; status = avances + pendientes; reminder = recordatorio corto pidiendo status de lo que me deben. */
export type FollowupKind = "meeting" | "status" | "reminder" | "reply";
/**
 * Clave en `client.followups`: follow-up de reunión = id de meeting; seguimiento = `status:<id>`; recordatorio =
 * `reminder:<id>` (toda la cuenta) o `reminder:item:<ticketId>` (un solo punto, desde la card del accionable);
 * respuesta a los mails del cliente sin contestar = `reply:<id>`.
 */
export const followupKey = (kind: FollowupKind, meetingId: string, ticketId?: string | null) =>
  kind === "reply"
    ? `reply:${meetingId}`
    : kind === "status"
    ? `status:${meetingId}`
    : kind === "reminder"
      ? ticketId
        ? `reminder:item:${ticketId}`
        : `reminder:${meetingId}`
      : meetingId;

/** Ticket sintético "Enviar follow-up" de una reunión (se tilda como cualquier accionable). */
export const followupTicketId = (clientId: string, meetingId: string) =>
  `${clientId}:${meetingId}-followup`;

/** Duración asumida si la reunión no la trae (para no tomar como follow-up un mail mandado durante la llamada). */
const DEFAULT_MEETING_MINUTES = 30;
/** Fin de la reunión (ISO): inicio + duración. Lo que mando antes de esto no cuenta como follow-up. */
export const meetingEnd = (meeting: Pick<DiscoveredMeeting, "date" | "durationMinutes">) =>
  new Date(Date.parse(meeting.date) + (meeting.durationMinutes || DEFAULT_MEETING_MINUTES) * 60_000).toISOString();

/** Datos editables a mano, pensados como contexto para el futuro agente LLM. */
export interface ClientProfile {
  /** Cómo se llama la empresa en los correos (razón social / nombre comercial). */
  emailName?: string;
  erp?: string;
  /** Owner de Xtract de la cuenta; si falta se usa `ClientsFile.ownerEmail`. */
  ownerEmail?: string;
  notes?: string;
  /** Override manual de la heurística de referentes: email → es referente. */
  referentOverrides?: Record<string, boolean>;
  /** Cómo saludar a cada contacto en los mails: email → nombre (se usa tal cual). */
  contactNames?: Record<string, string>;
  /** Hilo de seguimiento fijado (⭐ en el composer): los borradores post-reunión van siempre acá. */
  followupThread?: { threadId: string; subject: string; pinnedAt: string };
  /** Prioridad marcada a mano (manda sobre la sugerida por la IA en `analysis.output.prioridad`). */
  priority?: Level;
  /**
   * "Más atención" (cliente exigente): sus accionables van siempre en prioridad alta y con meta interna de
   * `settings.attentionTargetDays` (1) día hábil, alerta de seguimiento al 1er día hábil sin novedades y la IA lo sabe.
   */
  attention?: boolean;
  /**
   * Pulso de cuentas (Dashboard) pospuesto: con `until` (ISO) no aparece hasta esa fecha; sin `until`, hasta que haya
   * una interacción posterior a `at`.
   */
  followupSnooze?: { at: string; until?: string };
  /**
   * Dominios o mails vinculados a la cuenta (partners, desarrolladores externos, otras razones sociales): `value` =
   * "dominio.com" o "persona@dominio.com". Exclusivo (`shared` false) = siempre es de esta cuenta (se busca en Gmail);
   * compartido = trabaja con varias cuentas: solo cuenta en hilos donde está el cliente.
   */
  linkedContacts?: LinkedContact[];
  /**
   * Hilos asignados a mano desde "Mails sin cuenta": la sync los lee siempre como de esta cuenta (aunque no aparezca
   * nadie del cliente), así cuentan como interacción, sus pedidos van a "Por responder" y entran en la trazabilidad.
   */
  linkedThreads?: { threadId: string; subject: string; at: string }[];
  /**
   * Quién desarrolla la integración (validado desde la auditoría): `pm` = yo; `equipo_xtract` = otro dev de Xtract
   * al que guío; `cliente` / `partner`; `mixto`. Informativo: el lado de cada accionable se corrige aparte.
   */
  developer?: { who: string; detail: string; at: string };
  /** Cierre de la cuenta (pase a Soporte, `status: "closed"`): cuándo, a quién y nota. Se borra al reabrir. */
  /** `hintDismissedAt`: "Seguir cerrada" en el aviso de reuniones posteriores; solo vuelve a avisar por reuniones más nuevas. */
  closure?: { at: string; handedTo: string; note?: string; hintDismissedAt?: string };
}

export interface LinkedContact {
  value: string;
  shared: boolean;
}

export interface ClientsFile {
  clients: ClientRecord[];
  unmatched: DiscoveredMeeting[];
  lastScanAt: string | null;
  /** Cuenta de Google que corrió el escaneo (= owner de Xtract por defecto). */
  ownerEmail?: string | null;
}

export interface DiscoveredClient {
  id: string;
  domain: string;
  name: string;
  contactEmails: string[];
  meetings: DiscoveredMeeting[];
}

export interface DiscoveryResult {
  clients: DiscoveredClient[];
  unmatched: DiscoveredMeeting[];
  /** Duración de cada evento con Doc adjunto, para backfill de meetings ya guardados. */
  durationsByDocId: Record<string, number>;
  /** Asistentes por Doc adjunto y por `título|fechaISO` del evento, para backfill. */
  attendeesByDocId: Record<string, MeetingAttendee[]>;
  attendeesByEventKey: Record<string, MeetingAttendee[]>;
  ownerEmail: string | null;
}

export const eventKey = (title: string, dateIso: string) => `${title}|${dateIso}`;

const CLIENTS_FILE = path.join(DATA_DIR, "clients.json");

const EMPTY: ClientsFile = { clients: [], unmatched: [], lastScanAt: null };

// Persistencia: Supabase (una fila por cliente en `clients`, más `app_state.clients_meta` y
// `clients_unmatched`) o, en modo local, `.data/clients.json`. Ver `lib/store/backend.ts`.

interface ClientsMeta {
  lastScanAt: string | null;
  ownerEmail?: string | null;
}

interface ClientRow {
  id: string;
  data: ClientRecord;
  version: number;
}

async function readLocalFile(): Promise<ClientsFile> {
  let raw: string;
  try {
    raw = await readFile(CLIENTS_FILE, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...EMPTY, clients: [], unmatched: [] };
    throw error;
  }
  // Un archivo corrupto NO equivale a vacío: tratarlo así haría que la próxima escritura borre los datos.
  try {
    return JSON.parse(raw) as ClientsFile;
  } catch (error) {
    throw new Error(`clients_file_corrupt: ${(error as Error).message}`);
  }
}

async function saveClientsFile(file: ClientsFile): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  // Escritura atómica: dos escrituras simultáneas no pueden mezclarse ni dejar el archivo a medias.
  const tmp = `${CLIENTS_FILE}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(file, null, 2), "utf-8");
    // Windows: si otro proceso (el server, OneDrive, el antivirus) tiene el archivo abierto, el rename falla con
    // EPERM/EBUSY un instante. Reintentar unas veces antes de rendirse.
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, CLIENTS_FILE);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= 8 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
        await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
      }
    }
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

/** Columnas de la fila (las sueltas son para filtrar/ver en el panel; la verdad es `data`). */
export function clientRow(c: ClientRecord) {
  return { id: c.id, status: c.status, name: c.name, domain: c.domain, data: c };
}

// Caché en memoria del proceso por `version` (egress del plan gratuito de Supabase): cada lectura baja solo
// `id, version` (bytes por fila) y el `data` completo únicamente de las filas que cambiaron desde la última vez
// (escritas por otro equipo o un script). Las escrituras propias actualizan el caché sin releer.
// Se entregan copias: los llamadores mutan los objetos.
type CachedRow = { version: number; data: ClientRecord };
const rowCache: Map<string, CachedRow> = ((globalThis as { __clientRowCache?: Map<string, CachedRow> }).__clientRowCache ??=
  new Map());

async function fetchRows(ids?: string[]): Promise<ClientRow[]> {
  let query = supabaseAdmin().from("clients").select("id, version").order("seq");
  if (ids) query = query.in("id", ids);
  const { data: heads, error } = await query;
  if (error) throw new Error(`clients_read: ${error.message}`);
  const list = (heads ?? []) as { id: string; version: number }[];
  const stale = list.filter((h) => rowCache.get(h.id)?.version !== h.version).map((h) => h.id);
  for (let i = 0; i < stale.length; i += 40) {
    const { data, error: dataError } = await supabaseAdmin()
      .from("clients")
      .select("id, data, version")
      .in("id", stale.slice(i, i + 40));
    if (dataError) throw new Error(`clients_read: ${dataError.message}`);
    for (const r of (data ?? []) as ClientRow[]) rowCache.set(r.id, { version: r.version, data: r.data });
  }
  if (!ids) {
    const alive = new Set(list.map((h) => h.id));
    for (const id of rowCache.keys()) if (!alive.has(id)) rowCache.delete(id);
  }
  return list.flatMap((h) => {
    const c = rowCache.get(h.id);
    return c ? [{ id: h.id, version: c.version, data: structuredClone(c.data) }] : [];
  });
}

export async function getClientsFile(): Promise<ClientsFile> {
  if (!usingSupabase()) return readLocalFile();
  const [rows, meta, unmatched] = await Promise.all([
    fetchRows(),
    getState<ClientsMeta>("clients_meta"),
    getState<DiscoveredMeeting[]>("clients_unmatched"),
  ]);
  return {
    clients: rows.map((r) => r.data),
    unmatched: unmatched ?? [],
    lastScanAt: meta?.lastScanAt ?? null,
    ownerEmail: meta?.ownerEmail ?? null,
  };
}

/** Una sola cuenta + `ownerEmail`, sin traer el resto de las filas (vista de detalle). */
export async function getClient(id: string): Promise<{ client: ClientRecord | null; ownerEmail: string | null }> {
  if (!usingSupabase()) {
    const file = await readLocalFile();
    return { client: file.clients.find((c) => c.id === id) ?? null, ownerEmail: file.ownerEmail ?? null };
  }
  const [rows, meta] = await Promise.all([fetchRows([id]), getState<ClientsMeta>("clients_meta")]);
  return { client: rows[0]?.data ?? null, ownerEmail: meta?.ownerEmail ?? null };
}

/** Devolverlo desde un mutador = no hubo cambios, no se escribe. */
const SKIP: unique symbol = Symbol("skip");
type Mutator<R> = (client: ClientRecord) => R | typeof SKIP;
type Mutated<R> = { client: ClientRecord; result: R };

/** Escribe una fila solo si nadie la cambió desde que se leyó; si no, relee y reaplica `fn`. */
async function applyToRow<R>(row: ClientRow, fn: Mutator<R>, attempt = 0): Promise<Mutated<R> | null> {
  const client = row.data;
  const result = fn(client);
  if (result === SKIP) return null;
  const { data, error } = await supabaseAdmin()
    .from("clients")
    .update({ ...clientRow(client), version: row.version + 1 })
    .eq("id", row.id)
    .eq("version", row.version)
    .select("id");
  if (error) throw new Error(`clients_write(${row.id}): ${error.message}`);
  if (data?.length) {
    rowCache.set(row.id, { version: row.version + 1, data: structuredClone(client) });
    return { client, result };
  }
  if (attempt >= 4) throw new Error(`clients_write_conflict(${row.id})`);
  const [fresh] = await fetchRows([row.id]);
  return fresh ? applyToRow(fresh, fn, attempt + 1) : null;
}

/** Aplica `fn` a los clientes `ids` (o a todos con `null`) y persiste solo los que cambiaron. */
async function mutateClients<R>(ids: string[] | null, fn: Mutator<R>): Promise<Map<string, Mutated<R>>> {
  const out = new Map<string, Mutated<R>>();
  if (!usingSupabase()) {
    const file = await readLocalFile();
    const wanted = ids && new Set(ids);
    for (const client of file.clients) {
      if (wanted && !wanted.has(client.id)) continue;
      const result = fn(client);
      if (result !== SKIP) out.set(client.id, { client, result });
    }
    if (out.size) await saveClientsFile(file);
    return out;
  }
  const rows = await fetchRows(ids ?? undefined);
  for (let i = 0; i < rows.length; i += 8) {
    const done = await Promise.all(rows.slice(i, i + 8).map((row) => applyToRow(row, fn)));
    for (const m of done) if (m) out.set(m.client.id, m);
  }
  return out;
}

async function mutateClient<R>(id: string, fn: Mutator<R>): Promise<Mutated<R> | null> {
  return (await mutateClients([id], fn)).get(id) ?? null;
}

/** Aplica `fn` a los campos de nivel archivo (clientes nuevos, sin cliente, meta), sin tocar los existentes. */
async function mutateFileLevel(fn: (state: { added: ClientRecord[]; unmatched: DiscoveredMeeting[]; meta: ClientsMeta }) => void): Promise<void> {
  if (!usingSupabase()) {
    const file = await readLocalFile();
    const known = new Set(file.clients.map((c) => c.id));
    const state = { added: [] as ClientRecord[], unmatched: file.unmatched, meta: { lastScanAt: file.lastScanAt, ownerEmail: file.ownerEmail } };
    fn(state);
    file.clients.push(...state.added.filter((c) => !known.has(c.id)));
    file.unmatched = state.unmatched;
    file.lastScanAt = state.meta.lastScanAt;
    file.ownerEmail = state.meta.ownerEmail;
    await saveClientsFile(file);
    return;
  }
  const [meta, unmatched] = await Promise.all([
    getState<ClientsMeta>("clients_meta"),
    getState<DiscoveredMeeting[]>("clients_unmatched"),
  ]);
  const state = { added: [] as ClientRecord[], unmatched: unmatched ?? [], meta: meta ?? { lastScanAt: null } };
  fn(state);
  if (state.added.length) {
    const { error } = await supabaseAdmin()
      .from("clients")
      .upsert(state.added.map(clientRow), { onConflict: "id", ignoreDuplicates: true });
    if (error) throw new Error(`clients_insert: ${error.message}`);
  }
  await Promise.all([setState("clients_unmatched", state.unmatched), setState("clients_meta", state.meta)]);
}

/** Ids de mensajes de Gmail ya procesados (para no re-exportar Docs al re-escanear). */
export function knownMeetingIds(file: ClientsFile): Set<string> {
  const ids = new Set<string>();
  for (const c of file.clients) for (const m of c.meetings) ids.add(m.id);
  for (const m of file.unmatched) ids.add(m.id);
  return ids;
}

function byDateDesc(a: DiscoveredMeeting, b: DiscoveredMeeting) {
  return b.date.localeCompare(a.date);
}

function backfillMeetings(meetings: DiscoveredMeeting[], result: DiscoveryResult): void {
  for (const m of meetings) {
    if (m.durationMinutes == null && m.docId && result.durationsByDocId[m.docId] != null) {
      m.durationMinutes = result.durationsByDocId[m.docId];
    }
    if (!m.attendees?.length) {
      const found =
        (m.docId && result.attendeesByDocId[m.docId]) ||
        result.attendeesByEventKey[eventKey(m.title, m.date)];
      if (found?.length) m.attendees = found;
    }
  }
}

/** Merge no destructivo: preserva status/name, agrega meetings nuevos por id. */
export async function mergeDiscovery(
  result: DiscoveryResult,
): Promise<{ file: ClientsFile; newClients: number }> {
  const before = await getClientsFile();
  const known = new Set(before.clients.map((c) => c.id));
  const foundById = new Map(result.clients.map((c) => [c.id, c]));

  // Clientes existentes: meetings nuevos, emails nuevos y backfill de duración/asistentes.
  await mutateClients(null, (existing) => {
    const snapshot = JSON.stringify(existing);
    const found = foundById.get(existing.id);
    if (found) {
      const ids = new Set(existing.meetings.map((m) => m.id));
      existing.meetings = [
        ...existing.meetings,
        ...found.meetings.filter((m) => !ids.has(m.id)),
      ].sort(byDateDesc);
      existing.contactEmails = [...new Set([...existing.contactEmails, ...found.contactEmails])];
    }
    backfillMeetings(existing.meetings, result);
    return JSON.stringify(existing) === snapshot ? SKIP : true;
  });

  const added: ClientRecord[] = result.clients
    .filter((found) => !known.has(found.id))
    .map((found) => ({
      ...found,
      status: "pending",
      trackingStatus: null,
      meetings: [...found.meetings].sort(byDateDesc),
    }));
  for (const c of added) backfillMeetings(c.meetings, result);

  const matchedIds = new Set([
    ...before.clients.flatMap((c) => c.meetings.map((m) => m.id)),
    ...result.clients.flatMap((c) => c.meetings.map((m) => m.id)),
  ]);
  await mutateFileLevel((state) => {
    state.added = added;
    const unmatchedIds = new Set(state.unmatched.map((m) => m.id));
    state.unmatched = [
      ...state.unmatched,
      ...result.unmatched.filter((m) => !unmatchedIds.has(m.id)),
    ]
      .filter((m) => !matchedIds.has(m.id))
      .sort(byDateDesc);
    backfillMeetings(state.unmatched, result);
    if (result.ownerEmail) state.meta.ownerEmail = result.ownerEmail;
    state.meta.lastScanAt = new Date().toISOString();
  });

  return { file: await getClientsFile(), newClients: added.length };
}

export async function updateClient(
  id: string,
  patch: Partial<Pick<ClientRecord, "status" | "name">>,
): Promise<ClientRecord | null> {
  const m = await mutateClient(id, (client) => {
    Object.assign(client, patch);
  });
  return m?.client ?? null;
}

export async function updateClientProfile(
  id: string,
  patch: Partial<ClientProfile>,
): Promise<ClientRecord | null> {
  const m = await mutateClient(id, (client) => {
    const profile = { ...client.profile };
    const naming = (p: ClientProfile) => JSON.stringify([p.emailName ?? "", p.contactNames ?? {}]);
    const namingBefore = naming(profile);
    for (const [k, v] of Object.entries(patch) as [keyof ClientProfile, unknown][]) {
      if (k === "referentOverrides") {
        profile.referentOverrides = { ...profile.referentOverrides, ...(v as Record<string, boolean>) };
      } else if (k === "contactNames") {
        const names = { ...profile.contactNames };
        for (const [email, name] of Object.entries(v as Record<string, string>)) {
          if (name.trim()) names[email] = name.trim();
          else delete names[email];
        }
        profile.contactNames = names;
      } else if (k === "attention") {
        if (v === true) profile.attention = true;
        else delete profile.attention;
      } else if (k === "linkedThreads") {
        const list = (v as ClientProfile["linkedThreads"] | null) ?? [];
        if (list.length) profile.linkedThreads = list.slice(-30);
        else delete profile.linkedThreads;
      } else if (k === "linkedContacts") {
        const list = (v as LinkedContact[] | null) ?? [];
        if (list.length) profile.linkedContacts = list;
        else delete profile.linkedContacts;
      } else if (k === "followupSnooze") {
        if (v && typeof v === "object") profile.followupSnooze = v as ClientProfile["followupSnooze"];
        else delete profile.followupSnooze;
      } else if (typeof v === "string") {
        if (v.trim()) (profile[k] as string) = v.trim();
        else delete profile[k];
      }
    }
    client.profile = profile;
    if (naming(profile) !== namingBefore) client.profileUpdatedAt = new Date().toISOString();
  });
  return m?.client ?? null;
}

/**
 * Cierra la cuenta (pase a Soporte): `status: "closed"` + `profile.closure`. Los accionables quedan congelados
 * tal cual (no se tildan ni se quitan); como todo filtra por `assigned`, libera Capacidad, alertas, IA y sync.
 */
export async function closeClient(id: string, opts: { note?: string; handedTo?: string } = {}): Promise<ClientRecord | null> {
  const m = await mutateClient(id, (client) => {
    if (client.status === "closed") return SKIP;
    const note = opts.note?.trim();
    client.profile = {
      ...client.profile,
      closure: { at: new Date().toISOString(), handedTo: opts.handedTo?.trim() || "Soporte", ...(note && { note: note.slice(0, 2000) }) },
    };
    client.status = "closed";
  });
  return m?.client ?? (await getClient(id)).client;
}

/** Descarta el aviso de reuniones posteriores al cierre (la cuenta sigue cerrada): avisa de nuevo solo ante una reunión más nueva. */
export async function dismissClosureHint(id: string): Promise<ClientRecord | null> {
  const m = await mutateClient(id, (client) => {
    const closure = client.profile?.closure;
    if (client.status !== "closed" || !closure) return SKIP;
    client.profile = { ...client.profile, closure: { ...closure, hintDismissedAt: new Date().toISOString() } };
  });
  return m?.client ?? (await getClient(id)).client;
}

/** Reabre una cuenta cerrada: vuelve a asignada y se borra `profile.closure`. */
export async function reopenClient(id: string): Promise<ClientRecord | null> {
  const m = await mutateClient(id, (client) => {
    if (client.status !== "closed") return SKIP;
    const profile = { ...client.profile };
    delete profile.closure;
    client.profile = profile;
    client.status = "assigned";
  });
  return m?.client ?? (await getClient(id)).client;
}

/**
 * Fija (o quita, con `null`) el hilo de seguimiento de la cuenta. `onlyIfEmpty`: no pisa uno ya fijado
 * (auto-fijado del primer mail nuevo). Toca `profileUpdatedAt` para que los borradores se regeneren.
 */
export async function setFollowupThread(
  id: string,
  thread: { threadId: string; subject: string } | null,
  opts: { onlyIfEmpty?: boolean } = {},
): Promise<ClientRecord | null> {
  const m = await mutateClient(id, (client) => {
    if (opts.onlyIfEmpty && client.profile?.followupThread) return SKIP;
    const profile = { ...client.profile };
    if (thread) {
      profile.followupThread = { threadId: thread.threadId, subject: thread.subject.slice(0, 300), pinnedAt: new Date().toISOString() };
    } else {
      delete profile.followupThread;
    }
    client.profile = profile;
    client.profileUpdatedAt = new Date().toISOString();
  });
  return m?.client ?? null;
}

export type ActionableChange =
  | { op: "add"; title: string }
  | { op: "edit"; id: string; title: string }
  | { op: "remove"; id: string };

/** Crear, corregir o quitar un accionable. Toca `ticketsUpdatedAt`: los borradores se regeneran con el cambio. */
export async function changeActionable(id: string, change: ActionableChange): Promise<{ client: ClientRecord; ticketId: string } | null> {
  const m = await mutateClient(id, (client): string | typeof SKIP => {
    const now = new Date().toISOString();
    let ticketId: string;
    if (change.op === "add") {
      const latest = client.meetings.reduce<DiscoveredMeeting | null>((max, m) => (!max || m.date > max.date ? m : max), null);
      if (!latest) return SKIP;
      ticketId = `${client.id}:custom-${randomUUID().slice(0, 8)}`;
      client.customActionables = [
        ...(client.customActionables ?? []),
        {
          id: ticketId,
          title: change.title,
          meetingId: latest.id,
          createdAt: now,
        },
      ];
    } else if (change.op === "edit") {
      ticketId = change.id;
      client.actionableEdits = { ...client.actionableEdits, [change.id]: change.title };
    } else {
      ticketId = change.id;
      if (client.customActionables?.some((c) => c.id === change.id)) {
        client.customActionables = client.customActionables.filter((c) => c.id !== change.id);
      } else {
        client.removedTicketIds = [...new Set([...(client.removedTicketIds ?? []), change.id])];
      }
      if (client.actionableEdits) delete client.actionableEdits[change.id];
      client.doneTicketIds = (client.doneTicketIds ?? []).filter((t) => t !== change.id);
      if (client.doneTicketAt) delete client.doneTicketAt[change.id];
    }
    client.ticketsUpdatedAt = now;
    return ticketId;
  });
  return m ? { client: m.client, ticketId: m.result } : null;
}

export interface ActionablePlanChange {
  ticketId: string;
  /** AAAA-MM-DD, o null para volver a la fecha detectada / meta interna. */
  due?: string | null;
  /** Minutos, o null para volver al default. */
  estimateMinutes?: number | null;
  /** Lado manual, o null para volver al detectado. */
  side?: "debo" | "me_deben" | null;
}

/** Fecha y estimación manuales de un accionable. La fecha toca `ticketsUpdatedAt` (aparece en los borradores). */
export async function setActionablePlan(id: string, change: ActionablePlanChange): Promise<ClientRecord | null> {
  const m = await mutateClient(id, (client) => {
    if (change.due !== undefined) {
      const due = { ...client.actionableDue };
      if (change.due) due[change.ticketId] = change.due;
      else delete due[change.ticketId];
      client.actionableDue = due;
      client.ticketsUpdatedAt = new Date().toISOString();
    }
    if (change.side !== undefined) {
      const side = { ...client.actionableSide };
      if (change.side) side[change.ticketId] = change.side;
      else delete side[change.ticketId];
      client.actionableSide = side;
      client.ticketsUpdatedAt = new Date().toISOString();
    }
    if (change.estimateMinutes !== undefined) {
      const est = { ...client.actionableEstimate };
      if (change.estimateMinutes) est[change.ticketId] = change.estimateMinutes;
      else delete est[change.ticketId];
      client.actionableEstimate = est;
    }
  });
  return m?.client ?? null;
}

export async function setTicketDone(
  id: string,
  ticketId: string,
  isDone: boolean,
): Promise<ClientRecord | null> {
  const m = await mutateClient(id, (client) => {
    const done = new Set(client.doneTicketIds ?? []);
    const at = { ...client.doneTicketAt };
    const now = new Date().toISOString();
    if (isDone) {
      done.add(ticketId);
      at[ticketId] ??= now;
    } else {
      done.delete(ticketId);
      delete at[ticketId];
    }
    client.doneTicketIds = [...done];
    client.doneTicketAt = at;
    client.ticketsUpdatedAt = now;
  });
  return m?.client ?? null;
}

export async function setClientActivity(
  updates: { id: string; activity: ClientActivity; autoDoneTicketIds: string[] }[],
): Promise<void> {
  const byId = new Map(updates.map((u) => [u.id, u]));
  await mutateClients([...byId.keys()], (client) => {
    const u = byId.get(client.id)!;
    const before = withoutSyncedAt(client);
    const lastSync = Date.parse(client.activity?.syncedAt ?? "");
    client.activity = u.activity;
    client.mailActionables = collectMailItems(client);
    const already = new Set(client.doneTicketIds ?? []);
    // Pedidos por mail contestados en su hilo (mío o del equipo) → respondidos.
    // Con la fecha del mail que los respondió (no la de la sync): así no parecen movimiento de hoy.
    const answered = answeredRequests(client, client.mailActionables);
    const answeredAt = new Map(answered.map((a) => [a.id, a.at]));
    const auto = [...u.autoDoneTicketIds, ...answered.map((a) => a.id)];
    const fresh = [...new Set(auto)].filter((t) => !already.has(t));
    if (fresh.length) {
      const now = new Date().toISOString();
      client.doneTicketIds = [...already, ...fresh];
      client.doneTicketAt = { ...client.doneTicketAt, ...Object.fromEntries(fresh.map((t) => [t, answeredAt.get(t) ?? now])) };
      client.ticketsUpdatedAt = now;
    }
    // Sin novedades no se reescribe la fila (cada escritura obliga a otro equipo a volver a bajarla entera):
    // solo se refresca la marca `syncedAt` cuando tiene más de una hora.
    if (withoutSyncedAt(client) === before && Date.now() - lastSync < SYNCED_AT_REFRESH_MS) return SKIP;
  });
}

const SYNCED_AT_REFRESH_MS = 60 * 60_000;
const withoutSyncedAt = (client: ClientRecord) => JSON.stringify(client, (k, v) => (k === "syncedAt" ? undefined : v));

/** Guarda hitos/decisiones de minutas reprocesadas (no toca `nextSteps`: los ids dependen del índice). */
export async function setMeetingNotes(
  updates: { meetingId: string; milestones: string[]; decisions: MeetingDecision[] }[],
): Promise<void> {
  if (!updates.length) return;
  const byId = new Map(updates.map((u) => [u.meetingId, u]));
  const apply = (meetings: DiscoveredMeeting[]): boolean => {
    let changed = false;
    for (const m of meetings) {
      const u = byId.get(m.id);
      if (!u) continue;
      m.milestones = u.milestones;
      m.decisions = u.decisions;
      changed = true;
    }
    return changed;
  };
  await mutateClients(null, (client) => (apply(client.meetings) ? true : SKIP));
  await mutateFileLevel((state) => void apply(state.unmatched));
}

/**
 * Guarda las sugerencias de transcripción y los hablantes de minutas procesadas (no toca nada más de la reunión).
 * Sin `transcript` solo completa `speakers` (reuniones procesadas antes de guardar hablantes).
 */
export async function setMeetingTranscripts(
  updates: { meetingId: string; transcript?: TranscriptSuggestion[]; speakers?: MeetingSpeaker[] }[],
): Promise<void> {
  if (!updates.length) return;
  const byId = new Map(updates.map((u) => [u.meetingId, u]));
  await mutateClients(null, (client) => {
    let changed = false;
    for (const m of client.meetings) {
      const u = byId.get(m.id);
      if (u) {
        if (u.transcript) m.transcript = u.transcript;
        if (u.speakers) m.speakers = u.speakers;
        changed = true;
      }
    }
    return changed ? true : SKIP;
  });
}

/** ¿Ya se tocó algún accionable de esta reunión (tildado, editado, quitado, con fecha/estimación/lado)? */
export function meetingHasTicketState(client: ClientRecord, meetingId: string): boolean {
  const prefix = `${client.id}:${meetingId}-`;
  const keys = [
    ...(client.doneTicketIds ?? []),
    ...(client.removedTicketIds ?? []),
    ...Object.keys(client.actionableEdits ?? {}),
    ...Object.keys(client.actionableDue ?? {}),
    ...Object.keys(client.actionableEstimate ?? {}),
    ...Object.keys(client.actionableSide ?? {}),
    // El análisis semanal nombra los pasos por ref → id por índice (y las reescrituras dependen de eso).
    ...Object.values(client.analysis?.refs ?? {}),
  ];
  // Solo los pasos por índice (`-0`, `-1`…): el follow-up sintético (`-followup`, auto-tildado) no cuenta.
  return keys.some((k) => k.startsWith(prefix) && /^\d+$/.test(k.slice(prefix.length)));
}

/** "[Facundo Miguel Zingone] Revisar endpoints: Analizar…" (formato de `nextSteps` que usa toda la app). */
export const aiStepText = (s: { responsable: string; titulo: string; descripcion: string }) =>
  `${s.responsable.trim() ? `[${s.responsable.trim()}] ` : ""}${s.titulo.trim()}: ${s.descripcion.trim()}`;

/** "Revisar endpoints: resumen corto" (lo que va en el mail). */
export const aiMailText = (s: { titulo: string; resumen_mail: string }) => `${s.titulo.trim()}: ${s.resumen_mail.trim()}`;

/** "14/11" contra la fecha de la reunión → "2026-11-14" (primera ocurrencia desde la reunión). */
export function ddmmToIso(ddmm: string | null, meetingDate: string): string | null {
  const m = ddmm?.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (!m) return null;
  const base = new Date(meetingDate);
  let d = new Date(base.getFullYear(), +m[2] - 1, +m[1]);
  if (d.getTime() < new Date(base.getFullYear(), base.getMonth(), base.getDate()).getTime()) {
    d = new Date(base.getFullYear() + 1, +m[2] - 1, +m[1]);
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Guarda el resultado de la IA en la reunión y reemplaza sus `nextSteps` por los accionables generados (más lo ya
 * avanzado, tildado con su fecha): mail y módulo de accionables usan la misma lista. No pisa reuniones cuyos
 * accionables ya se tocaron (los ids dependen del índice). Devuelve false si no aplicó.
 */
export async function setMeetingAI(
  clientId: string,
  meetingId: string,
  out: PostMeetingOutput,
  model: string,
): Promise<"full" | "context" | false> {
  const res = await mutateClient(clientId, (client) => applyMeetingAI(client, meetingId, out, model));
  return res?.result ?? false;
}

/** Lo que hace `setMeetingAI` sobre un `ClientRecord` en memoria (también lo usa la vista previa, sin guardar). */
export function applyMeetingAI(
  client: ClientRecord,
  meetingId: string,
  out: PostMeetingOutput,
  model: string,
): "full" | "context" | typeof SKIP {
  {
    const m = client.meetings.find((x) => x.id === meetingId);
    if (!m || m.ai) return SKIP;
    const now = new Date().toISOString();
    // Accionables ya tocados (tildados, editados, con fecha…): se guarda solo el contexto, sin cambiar los pasos.
    if (meetingHasTicketState(client, meetingId)) {
      m.ai = {
        model,
        generatedAt: now,
        objetivo: out.objetivo,
        intro: out.intro_mail,
        cierre: out.cierre_mail,
        puntos: out.puntos_importantes,
        charlamos: out.lo_que_charlamos,
        steps: [],
        revision: out.revision,
        geminiNextSteps: m.nextSteps,
        contextOnly: true,
      };
      delete m.aiError;
      // Sin `ticketsUpdatedAt`: no cambió ningún accionable y así no se regenera un borrador editado.
      return "context";
    }
    const open = out.accionables;
    m.ai = {
      model,
      generatedAt: now,
      objetivo: out.objetivo,
      intro: out.intro_mail,
      cierre: out.cierre_mail,
      puntos: out.puntos_importantes,
      charlamos: out.lo_que_charlamos,
      steps: [
        ...open.map((a) => ({
          status: a.status,
          empresa: a.empresa,
          mail: aiMailText(a),
          ...(a.requiere_revision ? { requiereRevision: true } : {}),
        })),
        ...out.ya_avanzamos.map((a) => ({ status: "Hecho" as const, empresa: a.empresa, mail: aiMailText(a) })),
      ],
      revision: out.revision,
      geminiNextSteps: m.nextSteps,
    };
    m.nextSteps = [...open, ...out.ya_avanzamos].map(aiStepText);
    delete m.aiError;

    const id = (i: number) => stepTicketId(client.id, m.id, i);
    const due = Object.fromEntries(
      open.flatMap((a, i) => {
        const iso = ddmmToIso(a.fecha, m.date);
        return iso ? [[id(i), iso]] : [];
      }),
    );
    if (Object.keys(due).length) client.actionableDue = { ...client.actionableDue, ...due };
    const estimates = Object.fromEntries(
      open.flatMap((a, i) => (a.minutos_estimados > 0 ? [[id(i), Math.min(480, Math.max(5, Math.round(a.minutos_estimados / 5) * 5))]] : [])),
    );
    if (Object.keys(estimates).length) client.aiEstimate = { ...client.aiEstimate, ...estimates };
    if (out.ya_avanzamos.length) {
      const doneAt = Object.fromEntries(
        out.ya_avanzamos.map((a, j) => {
          const iso = ddmmToIso(a.fecha, m.date);
          return [id(open.length + j), iso ? `${iso}T12:00:00.000Z` : m.date];
        }),
      );
      client.doneTicketIds = [...new Set([...(client.doneTicketIds ?? []), ...Object.keys(doneAt)])];
      client.doneTicketAt = { ...client.doneTicketAt, ...doneAt };
    }
    client.ticketsUpdatedAt = now;
    return "full";
  }
}

/** Registra un intento fallido de generación (se reintenta en la próxima sync hasta `AI_MAX_ATTEMPTS`). */
export async function markMeetingAIFailed(clientId: string, meetingId: string, error: string): Promise<void> {
  await mutateClient(clientId, (client) => {
    const m = client.meetings.find((x) => x.id === meetingId);
    if (!m) return SKIP;
    // Límite de gasto de la API: no es un intento fallido de esta reunión (se reintenta cuando vuelve el acceso).
    if (!isAILimitError(error)) m.aiAttempts = (m.aiAttempts ?? 0) + 1;
    m.aiError = error.slice(0, 200);
    return true;
  });
}

/**
 * Acepta (crea un accionable propio con el título elegido y, si se dijo, la fecha) o descarta una sugerencia
 * de la transcripción. Lo descartado queda guardado: frases parecidas no se vuelven a sugerir en la cuenta.
 */
export async function resolveSuggestion(
  id: string,
  input: { suggestionId: string; action: "accept" | "dismiss"; title?: string; due?: string | null },
): Promise<{ client: ClientRecord; ticketId: string | null } | null> {
  const m = await mutateClient(id, (client): string | null | typeof SKIP => {
    const meeting = client.meetings.find((x) => x.transcript?.some((s) => s.id === input.suggestionId));
    const sug = meeting?.transcript?.find((s) => s.id === input.suggestionId);
    if (!meeting || !sug || client.suggestions?.[sug.id]) return SKIP;
    const now = new Date().toISOString();
    let ticketId: string | null = null;
    if (input.action === "accept") {
      const title = (input.title?.trim() || sug.text).slice(0, 500);
      ticketId = `${client.id}:custom-${randomUUID().slice(0, 8)}`;
      client.customActionables = [...(client.customActionables ?? []), { id: ticketId, title, meetingId: meeting.id, createdAt: now }];
      if (input.due) client.actionableDue = { ...client.actionableDue, [ticketId]: input.due };
      client.ticketsUpdatedAt = now;
    }
    client.suggestions = {
      ...client.suggestions,
      [sug.id]: { state: input.action === "accept" ? "accepted" : "dismissed", at: now, text: sug.text, ...(ticketId && { ticketId }) },
    };
    return ticketId;
  });
  return m ? { client: m.client, ticketId: m.result } : null;
}

/** Aplica una corrección aprendida a todo lo guardado (minutas, transcripciones, ediciones, propios, mails). */
export async function applyCorrectionEverywhere(correction: Correction): Promise<number> {
  const fix = (s: string) => applyCorrections(s, [correction]);
  const fixMeetings = (meetings: DiscoveredMeeting[]) => {
    for (const m of meetings) {
      m.title = fix(m.title);
      if (m.summary) m.summary = fix(m.summary);
      m.nextSteps = m.nextSteps.map(fix);
      if (m.milestones) m.milestones = m.milestones.map(fix);
      if (m.decisions) m.decisions = m.decisions.map((d) => ({ ...d, text: fix(d.text) }));
      if (m.transcript) m.transcript = m.transcript.map((t) => ({ ...t, text: fix(t.text), context: fix(t.context) }));
    }
  };
  const changed = await mutateClients(null, (client) => {
    const before = JSON.stringify(client);
    fixMeetings(client.meetings);
    if (client.actionableEdits) {
      client.actionableEdits = Object.fromEntries(Object.entries(client.actionableEdits).map(([k, v]) => [k, fix(v)]));
    }
    client.customActionables = client.customActionables?.map((c) => ({ ...c, title: fix(c.title) }));
    if (client.mailActionables) {
      client.mailActionables = Object.fromEntries(
        Object.entries(client.mailActionables).map(([k, v]) => [k, { ...v, title: fix(v.title) }]),
      );
    }
    if (JSON.stringify(client) === before) return SKIP;
    client.ticketsUpdatedAt = new Date().toISOString();
    return true;
  });
  return changed.size;
}

export async function saveFollowup(
  id: string,
  key: string,
  draft: FollowupDraft,
): Promise<ClientRecord | null> {
  const m = await mutateClient(id, (client) => {
    client.followups = { ...client.followups, [key]: draft };
  });
  return m?.client ?? null;
}

/** Parecido mínimo para considerar que un accionable nuevo de la IA ya existe en el tablero. */
const AI_DUPLICATE = 0.5;
/** Parecido mínimo con algo que la IA ya agregó antes (aunque se haya quitado): no se repite. */
const AI_LEARNED = 0.6;

export interface AnalysisNewItem {
  /** "[Responsable] Título: descripción" (formato de `nextSteps`). */
  text: string;
  /** AAAA-MM-DD solo si la fecha se acordó. */
  due: string | null;
  /** Lado según la IA: se fija a mano solo si el texto no lo deduce igual. */
  side: "debo" | "me_deben";
  /** Lado que deduciría la app por el "[Dueño]" del texto (`isOwnActionable`). */
  detectedSide: "debo" | "me_deben";
  evidence: string;
  /** Minutos estimados por la IA (0 = sin estimación). */
  minutes?: number;
}

/**
 * Guarda el análisis semanal y agrega al tablero los accionables nuevos que detectó (como propios con origen
 * "ia", asociados a la última reunión). No duplica lo que ya está (parecido a un vigente) ni lo que la IA agregó
 * alguna vez (si lo quitaste, no vuelve). Nunca tilda ni modifica accionables existentes.
 */
export async function setAccountAnalysis(
  clientId: string,
  analysis: Omit<AccountAnalysis, "addedTicketIds" | "rewritesResolved">,
  items: AnalysisNewItem[],
  /** Textos de todo lo pendiente del tablero (`plannedItems`: minuta, propios y mails) para no duplicar. */
  existing: string[] = [],
  /** Minutos estimados por la IA para accionables existentes (ticketId → minutos). */
  estimates: Record<string, number> = {},
): Promise<string[] | null> {
  const res = await mutateClient(clientId, (client): string[] => {
    const now = new Date().toISOString();
    const latest = client.meetings.reduce<DiscoveredMeeting | null>((max, m) => (!max || m.date > max.date ? m : max), null);
    const current = accountActionables(client)
      .filter((a) => !a.done)
      .map((a) => a.step)
      .concat(existing);
    const learned = client.aiLearned ?? [];
    const added: string[] = [];
    if (latest) {
      for (const item of items) {
        const text = item.text.trim().slice(0, 500);
        if (!text) continue;
        if (current.some((c) => keywordSimilarity(c, text) >= AI_DUPLICATE)) continue;
        if (learned.some((l) => keywordSimilarity(l, text) >= AI_LEARNED)) continue;
        const id = `${client.id}:custom-ia-${randomUUID().slice(0, 8)}`;
        client.customActionables = [
          ...(client.customActionables ?? []),
          { id, title: text, meetingId: latest.id, createdAt: now, source: "ia", evidence: item.evidence.slice(0, 300) },
        ];
        if (item.due) client.actionableDue = { ...client.actionableDue, [id]: item.due };
        if (item.side !== item.detectedSide) client.actionableSide = { ...client.actionableSide, [id]: item.side };
        if (item.minutes) estimates[id] = item.minutes;
        learned.push(text);
        current.push(text);
        added.push(id);
      }
    }
    if (Object.keys(estimates).length) client.aiEstimate = { ...client.aiEstimate, ...estimates };
    client.aiLearned = learned.slice(-300);
    client.analysis = { ...analysis, addedTicketIds: added };
    delete client.analysisError;
    if (added.length) client.ticketsUpdatedAt = now;
    return added;
  });
  return res?.result ?? null;
}

/** Registra un análisis fallido (se reintenta en la próxima corrida). */
export async function markAnalysisFailed(clientId: string, message: string): Promise<void> {
  await mutateClient(clientId, (client) => {
    client.analysisError = { at: new Date().toISOString(), message: message.slice(0, 300) };
  });
}

/**
 * Reescritura propuesta por el análisis semanal (modal "Mejoras IA"): aceptar guarda el texto como edición del
 * accionable (`actionableEdits`, no cambia ids ni estado); descartar solo la marca como vista.
 */
export async function resolveRewrite(
  clientId: string,
  ref: string,
  action: "accept" | "dismiss",
  title?: string,
): Promise<ClientRecord | null> {
  const res = await mutateClient(clientId, (client) => {
    const analysis = client.analysis;
    const ticketId = analysis?.refs[ref];
    if (!analysis || !ticketId || analysis.rewritesResolved?.[ref]) return SKIP;
    const proposal = analysis.output.reescrituras?.find((r) => r.ref === ref);
    if (!proposal) return SKIP;
    if (action === "accept") {
      const text = title?.trim().slice(0, 500);
      if (!text) return SKIP;
      client.actionableEdits = { ...client.actionableEdits, [ticketId]: text };
      client.ticketsUpdatedAt = new Date().toISOString();
    }
    analysis.rewritesResolved = { ...analysis.rewritesResolved, [ref]: action === "accept" ? "accepted" : "dismissed" };
    return true;
  });
  return res?.client ?? null;
}

/** Guarda la auditoría de una cuenta (pisa la anterior). No toca accionables. */
export async function setAccountAudit(clientId: string, audit: AccountAudit): Promise<boolean> {
  const res = await mutateClient(clientId, (client) => {
    client.audit = audit;
  });
  return Boolean(res);
}

export interface AuditApply {
  key: string;
  kind: "done" | "remove" | "side" | "edit" | "due" | "add" | "profile" | "question";
  ticketId: string | null;
  side?: "debo" | "me_deben";
  title?: string;
  due?: string | null;
  doneAt?: string | null;
  developer?: { who: string; detail: string };
  erp?: string;
}

/**
 * Aplica o descarta una propuesta de la auditoría (modal "Auditoría" de /accionables). Usa los mismos campos que
 * la UI (tildado, quitado, lado, edición, fecha, propio nuevo, perfil), así que Capacidad, mails y alertas lo ven
 * igual que un cambio a mano.
 */
export async function resolveAudit(clientId: string, p: AuditApply, action: "apply" | "dismiss"): Promise<ClientRecord | null> {
  const res = await mutateClient(clientId, (client) => {
    const audit = client.audit;
    if (!audit || audit.resolved?.[p.key]) return SKIP;
    const now = new Date().toISOString();
    if (action === "apply") {
      const t = p.ticketId;
      switch (p.kind) {
        case "done": {
          if (!t) return SKIP;
          client.doneTicketIds = [...new Set([...(client.doneTicketIds ?? []), t])];
          const at = p.doneAt ? new Date(`${p.doneAt}T12:00:00`).toISOString() : now;
          client.doneTicketAt = { ...client.doneTicketAt, [t]: at };
          client.ticketsUpdatedAt = now;
          break;
        }
        case "remove": {
          if (!t) return SKIP;
          if (client.customActionables?.some((c) => c.id === t)) client.customActionables = client.customActionables.filter((c) => c.id !== t);
          else client.removedTicketIds = [...new Set([...(client.removedTicketIds ?? []), t])];
          client.ticketsUpdatedAt = now;
          break;
        }
        case "side":
          if (!t || !p.side) return SKIP;
          client.actionableSide = { ...client.actionableSide, [t]: p.side };
          client.ticketsUpdatedAt = now;
          break;
        case "edit": {
          const text = p.title?.trim().slice(0, 500);
          if (!t || !text) return SKIP;
          client.actionableEdits = { ...client.actionableEdits, [t]: text };
          client.ticketsUpdatedAt = now;
          break;
        }
        case "due":
          if (!t || !p.due) return SKIP;
          client.actionableDue = { ...client.actionableDue, [t]: p.due };
          client.ticketsUpdatedAt = now;
          break;
        case "add": {
          const text = p.title?.trim().slice(0, 500);
          const latest = client.meetings.reduce<DiscoveredMeeting | null>((max, m) => (!max || m.date > max.date ? m : max), null);
          if (!text || !latest) return SKIP;
          const id = `${client.id}:custom-audit-${randomUUID().slice(0, 8)}`;
          client.customActionables = [
            ...(client.customActionables ?? []),
            { id, title: text, meetingId: latest.id, createdAt: now, source: "ia", evidence: "Auditoría" },
          ];
          if (p.due) client.actionableDue = { ...client.actionableDue, [id]: p.due };
          if (p.side) client.actionableSide = { ...client.actionableSide, [id]: p.side };
          client.ticketsUpdatedAt = now;
          break;
        }
        case "profile": {
          const profile = { ...client.profile };
          if (p.developer) profile.developer = { ...p.developer, at: now };
          if (p.erp) profile.erp = p.erp;
          client.profile = profile;
          client.profileUpdatedAt = now;
          break;
        }
        case "question":
          break;
      }
    }
    audit.resolved = { ...audit.resolved, [p.key]: { action: action === "apply" ? "applied" : "dismissed", at: now } };
    return true;
  });
  return res?.client ?? null;
}

/** Guarda la redacción con IA del mail de seguimiento (solo si la huella sigue siendo la misma que se pidió). */
export async function setStatusAI(clientId: string, value: StatusAI): Promise<boolean> {
  const res = await mutateClient(clientId, (client) => {
    client.statusAI = value;
    delete client.statusAIError;
    return true;
  });
  return Boolean(res);
}

export async function setReplyAI(clientId: string, value: ReplyAI, mode: "reply" | "reminder" = "reply"): Promise<boolean> {
  const res = await mutateClient(clientId, (client) => {
    if (mode === "reminder") client.reminderAI = value;
    else client.replyAI = value;
    return true;
  });
  return Boolean(res);
}

/** Registra un fallo de redacción con IA; si la huella cambió, el contador vuelve a empezar. */
export async function markStatusAIFailed(clientId: string, key: string, error: string): Promise<void> {
  await mutateClient(clientId, (client) => {
    const prev = client.statusAIError?.key === key ? client.statusAIError.attempts : 0;
    client.statusAIError = { key, attempts: prev + 1, at: new Date().toISOString(), message: error.slice(0, 200) };
    return true;
  });
}

/**
 * Guarda qué pasó con el borrador semanal y suma los ítems de revisión nuevos (los ya existentes no se pisan).
 * Enviado = `sentAt`; así la sync no lo vuelve a crear.
 */
export async function setWeeklyOutcome(
  clientId: string,
  key: string,
  outcome: WeeklyOutcome,
  review: WeeklyReviewItem[],
): Promise<ClientRecord | null> {
  const m = await mutateClient(clientId, (client) => {
    const f = client.followups?.[key];
    if (!f || f.outcome) return SKIP;
    client.followups = {
      ...client.followups,
      [key]: { ...f, outcome, ...(outcome.state === "sent" || outcome.state === "scheduled" ? { sentAt: f.sentAt ?? outcome.at } : {}) },
    };
    const current = { ...client.weeklyReview };
    for (const item of review) current[item.id] ??= item;
    client.weeklyReview = current;
  });
  return m?.client ?? null;
}

export type WeeklyReviewAction = "done" | "not_applicable" | "keep" | "create" | "ignore" | "ok";

/** Tilda un accionable (conserva la fecha de cierre si ya la tenía). */
function markTicketDone(client: ClientRecord, t: string, now: string) {
  client.doneTicketIds = [...new Set([...(client.doneTicketIds ?? []), t])];
  client.doneTicketAt = { ...client.doneTicketAt, [t]: client.doneTicketAt?.[t] ?? now };
  client.ticketsUpdatedAt = now;
}

/** "No corresponde": borra un propio o lo marca quitado (reversible: queda en `removedTicketIds`). */
function removeTicket(client: ClientRecord, t: string, now: string) {
  if (client.customActionables?.some((c) => c.id === t)) {
    client.customActionables = client.customActionables.filter((c) => c.id !== t);
  } else {
    client.removedTicketIds = [...new Set([...(client.removedTicketIds ?? []), t])];
  }
  client.ticketsUpdatedAt = now;
}

/** Accionable propio nuevo (de `meetingId` si existe; si no, de la última reunión). Devuelve el id o null. */
function addCustomTicket(client: ClientRecord, title: string, now: string, meetingId?: string): string | null {
  const meeting =
    client.meetings.find((x) => x.id === meetingId) ??
    client.meetings.reduce<DiscoveredMeeting | null>((max, x) => (!max || x.date > max.date ? x : max), null);
  if (!meeting || !title.trim()) return null;
  const id = `${client.id}:custom-${randomUUID().slice(0, 8)}`;
  client.customActionables = [...(client.customActionables ?? []), { id, title: title.trim().slice(0, 500), meetingId: meeting.id, createdAt: now }];
  client.ticketsUpdatedAt = now;
  return id;
}

export interface MinutaDecision {
  action: MinutaAction;
  ticketId?: string;
  /** create: texto del accionable nuevo. */
  title?: string;
}

/**
 * Decisiones sobre los accionables al enviar la minuta desde la app: Hecho (tilda), No corresponde (quita), Crear
 * (propio de esa reunión). Solo toca tickets de la cuenta que siguen abiertos; keep/ignore no hacen nada.
 */
export async function applyMinutaDecisions(
  clientId: string,
  meetingId: string,
  decisions: MinutaDecision[],
): Promise<{ done: number; removed: number; created: number } | null> {
  const m = await mutateClient(clientId, (client) => {
    const now = new Date().toISOString();
    const open = new Set(accountActionables(client).filter((a) => !a.done).map((a) => a.id));
    const doneIds = new Set(client.doneTicketIds ?? []);
    const counts = { done: 0, removed: 0, created: 0 };
    const undo: MinutaApplied["entries"] = [];
    for (const d of decisions) {
      const t = d.ticketId;
      const mine = !!t && t.startsWith(`${client.id}:`) && !doneIds.has(t) && (open.has(t) || t.includes(":mail-"));
      if (d.action === "done" && mine) {
        markTicketDone(client, t!, now);
        undo.push({ op: "done", ticketId: t! });
        counts.done++;
      } else if (d.action === "not_applicable" && mine) {
        const custom = client.customActionables?.find((c) => c.id === t);
        removeTicket(client, t!, now);
        undo.push({ op: "removed", ticketId: t!, ...(custom && { custom }) });
        counts.removed++;
      } else if (d.action === "create" && d.title?.trim()) {
        const id = addCustomTicket(client, d.title, now, meetingId);
        if (id) {
          undo.push({ op: "created", ticketId: id });
          counts.created++;
        }
      }
    }
    if (!undo.length) return SKIP;
    const key = followupKey("meeting", meetingId);
    const f = client.followups?.[key];
    if (f) client.followups = { ...client.followups, [key]: { ...f, minutaApplied: { at: now, entries: undo } } };
    return counts;
  });
  return m?.result ?? null;
}

/** "Deshacer" del aviso de enviado: revierte lo que aplicó `applyMinutaDecisions` en esa minuta (una sola vez). */
export async function undoMinutaDecisions(clientId: string, meetingId: string): Promise<boolean> {
  const m = await mutateClient(clientId, (client) => {
    const key = followupKey("meeting", meetingId);
    const f = client.followups?.[key];
    const applied = f?.minutaApplied;
    if (!f || !applied || applied.undoneAt) return SKIP;
    const now = new Date().toISOString();
    for (const e of applied.entries) {
      if (e.op === "done") {
        client.doneTicketIds = (client.doneTicketIds ?? []).filter((t) => t !== e.ticketId);
        if (client.doneTicketAt) delete client.doneTicketAt[e.ticketId];
      } else if (e.op === "removed") {
        client.removedTicketIds = (client.removedTicketIds ?? []).filter((t) => t !== e.ticketId);
        if (e.custom && !client.customActionables?.some((c) => c.id === e.ticketId)) {
          client.customActionables = [...(client.customActionables ?? []), e.custom];
        }
      } else {
        client.customActionables = (client.customActionables ?? []).filter((c) => c.id !== e.ticketId);
      }
    }
    client.ticketsUpdatedAt = now;
    client.followups = { ...client.followups, [key]: { ...f, minutaApplied: { ...applied, undoneAt: now } } };
  });
  return !!m;
}

/** Minuta con borrador en Gmail: guarda qué pasó (enviada / borrada) y suma la revisión al modal de /accionables. */
export async function setMinutaOutcome(
  clientId: string,
  key: string,
  checked: { state: "sent" | "deleted"; at: string },
  review: WeeklyReviewItem[],
): Promise<boolean> {
  const m = await mutateClient(clientId, (client) => {
    const f = client.followups?.[key];
    if (!f || f.minutaChecked || f.sentAt) return SKIP;
    client.followups = { ...client.followups, [key]: { ...f, minutaChecked: checked, ...(checked.state === "sent" && { sentAt: checked.at }) } };
    if (review.length) {
      const current = { ...client.weeklyReview };
      for (const item of review) current[item.id] ??= item;
      client.weeklyReview = current;
    }
  });
  return !!m;
}

/**
 * Resuelve un ítem de la revisión semanal: punto quitado → Hecho (tilda) / No corresponde (lo quita) / Sigue (nada);
 * punto agregado → Crear card (accionable propio con el texto, y fecha si se eligió) / Ignorar; cuenta sin mail →
 * Confirmar (con motivo opcional).
 */
export async function resolveWeeklyReview(
  clientId: string,
  input: { id: string; action: WeeklyReviewAction; title?: string; due?: string | null; reason?: string },
): Promise<{ client: ClientRecord; ticketId: string | null } | null> {
  const m = await mutateClient(clientId, (client): string | null | typeof SKIP => {
    const item = client.weeklyReview?.[input.id];
    if (!item || item.state) return SKIP;
    const now = new Date().toISOString();
    const valid =
      item.kind === "removed" || item.kind === "marked_done"
        ? ["done", "not_applicable", "keep"].includes(input.action)
        : item.kind === "added"
          ? ["create", "ignore"].includes(input.action)
          : input.action === "ok";
    if (!valid) return SKIP;
    let created: string | null = null;
    const t = item.ticketId;
    if (t && input.action === "done") markTicketDone(client, t, now);
    if (t && input.action === "not_applicable") removeTicket(client, t, now);
    if (item.kind === "added" && input.action === "create") {
      const meetingId = item.source === "minuta" ? item.meetingId : undefined;
      const fallback = `${item.owner ? `[${item.owner}] ` : ""}${item.title}${item.detail ? `: ${item.detail}` : ""}`;
      created = addCustomTicket(client, input.title?.trim() || fallback, now, meetingId);
      if (!created) return SKIP;
      if (input.due) client.actionableDue = { ...client.actionableDue, [created]: input.due };
    }
    const state: WeeklyReviewItem["state"] =
      input.action === "create" ? "created" : input.action === "ignore" ? "ignored" : input.action;
    client.weeklyReview = {
      ...client.weeklyReview,
      [item.id]: {
        ...item,
        state,
        resolvedAt: now,
        ...(input.reason?.trim() && { reason: input.reason.trim().slice(0, 200) }),
        ...(created && { createdTicketId: created }),
      },
    };
    return created;
  });
  return m ? { client: m.client, ticketId: m.result } : null;
}
