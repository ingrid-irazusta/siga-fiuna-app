import type { SupabaseClient } from "@supabase/supabase-js";
import { readOriginalRows } from "./originalAcademicRead";

export type StoredRow = { id: string; user_id: string; [key: string]: unknown };
export type AcademicSnapshot = { user_id: string; writable: boolean; courses: StoredRow[]; processes: StoredRow[]; epoch?: string };
export type AcademicChange = { kind: "course" | "process" | "class"; id: string; expected: StoredRow | null; data: Record<string, unknown>; removed?: string[]; reason?: string; restore_event?: string };
export type AcademicRequest = { request_id: string; changes: AcademicChange[]; epoch?: string };

export async function readAcademic(client: SupabaseClient, userId: string, includeProcesses = true): Promise<AcademicSnapshot> {
  try {
    if (process.env.NEXT_PUBLIC_ACADEMIC_EDIT_V2 === "true") {
      const { readEditingSnapshot } = await import("./academicEditing");
      return await readEditingSnapshot(client, userId, includeProcesses);
    }
    const courses = await readOriginalRows(client, userId, "student_courses");
    const processes = includeProcesses ? await readOriginalRows(client, userId, "student_processes") : [];
    return { user_id: userId, writable: false, courses, processes };
  } catch (error) {
    throw new Error("No se pudo verificar la carga academica. Guardado bloqueado. " + (error instanceof Error ? error.message : ""));
  }
}

export async function writeAcademic(client: SupabaseClient, request: AcademicRequest, owner?: string) {
  if (process.env.NEXT_PUBLIC_ACADEMIC_EDIT_V2 === "true") {
    if (!owner) throw new Error("Propietario requerido para guardar.");
    const { writeEditing } = await import("./academicEditing");
    return writeEditing(client, owner, request);
  }
  const { data, error } = await client.rpc("save_academic_changes_v1", { p_request: request });
  if (error) throw new Error(error.message || "No se confirmó el guardado.");
  if (data?.ok !== true || data.request_id !== request.request_id || !Array.isArray(data.rows) || data.rows.length !== request.changes.length ||
    data.rows.some((row: StoredRow, index: number) => !row || typeof row.id !== "string" || typeof row.user_id !== "string" ||
      (request.changes[index].kind !== "class" && row.id !== request.changes[index].id) ||
      (request.changes[index].expected && row.user_id !== request.changes[index].expected?.user_id))) throw new Error("Respuesta de guardado no verificable.");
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
    const view = { materia: row.materia, semestre: row.semestre, firma: row.firma, tipos: row.tipos || [] };
    const originalView = old && { materia: String(old.materia ?? ""), semestre: String(old.semestre ?? ""), firma: String(old.firma ?? ""), tipos: old.tipos || [] };
    if (JSON.stringify(originalView) === JSON.stringify(view)) continue;
    const data = {
      materia: old && row.materia === originalView?.materia ? old.materia : row.materia.trim(),
      semestre: old && row.semestre === originalView?.semestre ? old.semestre : row.semestre.trim() || null,
      firma: old && row.firma === originalView?.firma ? old.firma : row.firma || null,
      tipos: row.tipos || [],
    };
    if (!academicName(data.materia)) throw new Error("La materia no puede quedar vacía.");
    const key = academicName(data.materia);
    if (draft.filter(item => academicName(item.materia) === key).length > 1) throw new Error("Materia ambigua o duplicada: se conserva sin modificar. Requiere revisión.");
    changes.push({ kind: "course", id: old?.id || crypto.randomUUID(), expected: old || null, data });
  }
  return changes;
}
