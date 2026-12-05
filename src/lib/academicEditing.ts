import type { SupabaseClient } from "@supabase/supabase-js";
import type { AcademicChange, AcademicRequest, AcademicSnapshot, StoredRow } from "./academicPersistence";

// Explicit deployment switch. Missing RPCs never change the working read-only mode.
export const editingProtocolEnabled = () => process.env.NEXT_PUBLIC_ACADEMIC_EDIT_V2 === "true";
export function persistentId(value: unknown): string {
  if (typeof value === "string" && value.trim() && value === value.trim()) return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  throw new Error("Identificador persistido no verificable.");
}
function rowForOwner(value: unknown, owner: string): StoredRow {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Registro no verificable.");
  const row = value as StoredRow;
  if (row.user_id !== owner) throw new Error("Respuesta de otra cuenta.");
  return { ...row, id: persistentId(row.id) };
}
async function verify(client: SupabaseClient, owner: string) {
  const { data, error } = await client.auth.getUser();
  if (error || !owner || data.user?.id !== owner) throw new Error("La sesión cambió. El borrador se conserva; no se confirma el guardado.");
}
export async function readEditingSnapshot(client: SupabaseClient, owner: string, includeProcesses: boolean): Promise<AcademicSnapshot> {
  await verify(client, owner);
  const { data, error } = await client.rpc("read_academic_edit_v2", { p_include_processes: includeProcesses });
  if (error) throw new Error(error.message);
  if (data?.protocol !== 2 || !/^\d+$/.test(data.epoch) || typeof data.epoch !== "string" || data.user_id !== owner || typeof data.courses_writable !== "boolean" ||
      typeof data.processes_writable !== "boolean" || !Array.isArray(data.courses) || !Array.isArray(data.processes)) throw new Error("Carga editable no verificable.");
  const parse = (values: unknown[]) => {
    const rows = values.map(value => rowForOwner(value, owner));
    if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error("Identidades repetidas en la respuesta.");
    return rows;
  };
  const courses = parse(data.courses), processes = parse(data.processes);
  await verify(client, owner);
  return { user_id: owner, courses, processes, epoch: data.epoch, writable: includeProcesses ? data.processes_writable : data.courses_writable };
}

export function editingChange(change: AcademicChange) {
  if (change.kind === "class") throw new Error("La edición de Horario no forma parte de este protocolo.");
  return { ...change, id: change.expected ? persistentId(change.id) : null,
    expected: change.expected ? { ...change.expected, id: persistentId(change.expected.id) } : null };
}

export async function writeEditing(client: SupabaseClient, owner: string, request: AcademicRequest) {
  await verify(client, owner);
  const changes = request.changes.map(editingChange);
  const { data, error } = await client.rpc("save_academic_edit_v2", { p_request: { ...request, changes } });
  if (error) throw new Error(error.message);
  if (data?.protocol !== 2 || typeof data.epoch !== "string" || !/^\d+$/.test(data.epoch) || data.ok !== true || data.user_id !== owner || data.request_id !== request.request_id ||
      !Array.isArray(data.rows) || data.rows.length !== changes.length) throw new Error("Confirmación de guardado no verificable. Conservá el borrador y reintentá la misma solicitud.");
  const rows = data.rows.map((value: unknown, index: number) => {
    const row = rowForOwner(value, owner), change = changes[index];
    if (change.expected && row.id !== change.id) throw new Error("El guardado respondió con otra identidad.");
    return row;
  });
  if (new Set(rows.map((row: StoredRow, index: number) => `${changes[index].kind}:${row.id}`)).size !== rows.length) throw new Error("Respuesta con identidades repetidas.");
  await verify(client, owner);
  if (typeof window !== "undefined") {
    const { notifyAcademicEditing } = await import("./academicEditingUpdates");
    notifyAcademicEditing(owner);
  }
  return { ...data, rows };
}
