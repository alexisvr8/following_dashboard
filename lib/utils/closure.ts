import type { ClientRecord, DiscoveredMeeting } from "@/lib/store/clients-store";

/**
 * Reuniones de Gemini que llegaron después de cerrar la cuenta (el escaneo las sigue asociando): aviso para
 * reabrirla si Soporte la devuelve. Vacío si la cuenta no está cerrada. Tras "Seguir cerrada" (`hintDismissedAt`)
 * solo cuentan las reuniones posteriores a ese descarte.
 */
export function meetingsAfterClosure(c: ClientRecord): DiscoveredMeeting[] {
  const closure = c.status === "closed" ? c.profile?.closure : undefined;
  if (!closure?.at) return [];
  const since = Math.max(Date.parse(closure.at), closure.hintDismissedAt ? Date.parse(closure.hintDismissedAt) : 0);
  return c.meetings.filter((m) => Date.parse(m.date) > since);
}
