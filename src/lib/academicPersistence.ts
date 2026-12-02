import type { SupabaseClient } from "@supabase/supabase-js";

export type StoredRow = { id: string; user_id: string; [key: string]: unknown };
export type AcademicSnapshot = { user_id: string; writable: boolean; courses: StoredRow[]; processes: StoredRow[] };
export type AcademicChange = { kind: "course" | "process" | "class"; id: string; expected: StoredRow | null; data: Record<string, unknown> };
export type AcademicRequest = { request_id: string; changes: AcademicChange[] };

export async function readAcademic(client: SupabaseClient, userId: string): Promise<AcademicSnapshot> {
  const { data, error } = await client.rpc("read_academic_records_v1");
  if (error || !data || data.user_id !== userId || !Array.isArray(data.courses) || !Array.isArray(data.processes)) {
    throw new Error("No se pudo verificar la carga académica. Guardado bloqueado; no se sustituyeron tus datos.");
  }
  for (const rows of [data.courses, data.processes]) {
    const ids = new Set<string>();
    for (const row of rows) {
      if (!row || typeof row.id !== "string" || row.user_id !== userId || ids.has(row.id)) throw new Error("Respuesta académica inconsistente. Guardado bloqueado.");
      ids.add(row.id);
    }
  }
  return data;
}

export async function writeAcademic(client: SupabaseClient, request: AcademicRequest) {
  const { data, error } = await client.rpc("save_academic_changes_v1", { p_request: request });
  if (error) throw new Error(error.message || "No se confirmó el guardado.");
  if (data?.ok !== true || data.request_id !== request.request_id) throw new Error("Respuesta de guardado no verificable.");
  return data;
}

// A request survives a transport failure. Retry the EXACT payload with the same ID.
export function pendingRequest(previous: AcademicRequest | null, changes: AcademicChange[]): AcademicRequest {
  if (previous) return previous;
  return { request_id: crypto.randomUUID(), changes };
}

export function academicName(value: unknown): string {
  return String(value ?? "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ");
}

export function courseChanges(before: StoredRow[], draft: Array<{ id?: string; semestre: string; materia: string; firma: string; tipos?: string[] }>): AcademicChange[] {
  if (before.some(row => !draft.some(next => next.id === row.id))) throw new Error("No se eliminan materias existentes: el archivo seguro por ciclo está pendiente.");
  const changes: AcademicChange[] = [];
  for (const row of draft) {
    const old = before.find(item => item.id === row.id);
    const data = { materia: row.materia.trim(), semestre: row.semestre.trim() || null, firma: row.firma || null, tipos: row.tipos || [] };
    if (!data.materia) throw new Error("La materia no puede quedar vacía.");
    const original = old && { materia: old.materia, semestre: old.semestre || null, firma: old.firma || null, tipos: old.tipos || [] };
    if (JSON.stringify(original) === JSON.stringify(data)) continue;
    const key = academicName(data.materia);
    if (draft.filter(item => academicName(item.materia) === key).length > 1) throw new Error("Materia ambigua o duplicada: se conserva sin modificar. Requiere revisión.");
    changes.push({ kind: "course", id: old?.id || crypto.randomUUID(), expected: old || null, data });
  }
  return changes;
}
