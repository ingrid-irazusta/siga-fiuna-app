import type { SupabaseClient } from "@supabase/supabase-js";
import { historicalIssues, type FinalNote, type NoteChange } from "./finalNotesModel";

export type NoteSnapshot = { notes: FinalNote[]; writable: boolean; mode: "v2"; archiveWarning: boolean };
export type NoteHistoryEntry = {
  id: string; revision: number; reason: string; recorded_at: string;
  before_state: Record<string, unknown> | null; after_state: Record<string, unknown>;
};

// No legacy fallback, even if the RPC is missing. Deploy after read verification.
// A fresh browser must not mistake the immutable archive for current grades.
export async function loadFinalNotes(client: SupabaseClient, userId: string): Promise<NoteSnapshot> {
  if (!userId) throw new Error("Sesión requerida para consultar notas.");
  const { data, error } = await client.rpc("read_student_notes_v2");
  if (error || data?.available !== true) throw new Error("Las notas vigentes no están disponibles. No se reemplazaron por notas históricas.");
  if (data.user_id !== userId || !Array.isArray(data.records)) throw new Error("Respuesta de notas incompleta o sesión modificada.");
  const notes: FinalNote[] = data.records.map((r: {
    id: string; materia: string; optativa_nombre: string | null;
    revision: number; issues: string[]; attempts: FinalNote["attempts"];
  }) => {
    if (typeof r.id !== "string" || typeof r.materia !== "string" || !Number.isInteger(r.revision) || r.revision < 0 ||
        !Array.isArray(r.issues) || !r.issues.every(i => typeof i === "string") || !Array.isArray(r.attempts) ||
        r.attempts.some(a => !Number.isInteger(a.attemptNumber) || a.attemptNumber < 1 || !Number.isInteger(a.nota) || a.nota < 1 || a.nota > 5) ||
        new Set(r.attempts.map(a => a.attemptNumber)).size !== r.attempts.length) throw new Error("Datos de notas incompletos; no se omiten oportunidades.");
    return { id: r.id, materia: r.materia, optativaNombre: r.optativa_nombre,
      revision: r.revision, issues: r.issues, attempts: r.attempts, persisted: true };
  });
  if (new Set(notes.map(n => n.id)).size !== notes.length) throw new Error("Identidades repetidas en la respuesta.");
  return { mode: "v2", writable: data.writable === true && data.archive_warning !== true,
    archiveWarning: data.archive_warning === true, notes: historicalIssues(notes) };
}

export async function saveFinalNotes(client: SupabaseClient, request: { request_id: string; reason: string; changes: NoteChange[] }) {
  const { data, error } = await client.rpc("save_student_notes_v2", { p_request: request });
  if (error) throw new Error(error.message);
  if (data?.ok !== true || data.request_id !== request.request_id) throw new Error("No se pudo confirmar el guardado. Recargá para verificar antes de reintentar.");
}

export async function loadNoteHistory(client: SupabaseClient, id: string): Promise<{ entries: NoteHistoryEntry[]; verified: boolean }> {
  const { data, error } = await client.rpc("read_student_note_history_v2", { p_note_id: id });
  if (error || !Array.isArray(data?.entries) || typeof data.verified !== "boolean") throw new Error("No se pudo consultar el historial.");
  return data;
}

export async function restoreNoteChange(client: SupabaseClient, historyId: string, revision: number, reason: string) {
  const requestId = crypto.randomUUID();
  const { data, error } = await client.rpc("restore_student_note_change_v2", {
    p_history_id: historyId, p_expected_revision: revision, p_request_id: requestId, p_reason: reason,
  });
  if (error) throw new Error(error.message);
  if (data?.ok !== true || data.request_id !== requestId) throw new Error("Recuperación no confirmada. Consultá el estado vigente antes de reintentar.");
}
