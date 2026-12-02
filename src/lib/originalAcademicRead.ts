import type { SupabaseClient } from "@supabase/supabase-js";
import { historicalIssues, type FinalNote } from "./finalNotesModel";

// Temporary, explicit original-table reader. Never used as an RPC-error fallback.
// Uses the browser's authenticated Supabase client and ordinary RLS-protected SELECTs.
export async function readOriginalRows(client: SupabaseClient, userId: string, table: "student_courses" | "student_processes" | "student_notes") {
  const verifyUser = async () => {
    const { data, error } = await client.auth.getUser();
    if (error || !userId || data.user?.id !== userId) throw new Error("Sesión no verificable. No se cargaron datos de otra cuenta.");
  };
  await verifyUser();
  const rows: Array<{ id: string; user_id: string; [key: string]: unknown }> = [];
  const ids = new Set<string>();
  let total: number | undefined;
  for (let offset = 0; ; offset += 500) {
    const { data, error, count } = await client.from(table).select("*", { count: "exact" })
      .eq("user_id", userId).order("id", { ascending: true }).range(offset, offset + 499);
    if (error || !Array.isArray(data) || !Number.isInteger(count) || count! < 0) throw new Error("No se pudo completar la lectura. No se interpreta como una lista vacía.");
    if (total !== undefined && total !== count) throw new Error("Los datos cambiaron durante la carga. Volvé a consultar.");
    total = count!;
    for (const row of data) {
      if (!row || typeof row.id !== "string" || row.user_id !== userId || ids.has(row.id)) throw new Error("Respuesta incompleta o de otra cuenta.");
      ids.add(row.id); rows.push(row);
    }
    if (rows.length === total) break;
    if (!data.length || data.length !== 500 || rows.length > total) throw new Error("Lectura parcial. No se ocultaron registros como si no existieran.");
  }
  await verifyUser();
  return rows;
}

export async function readOriginalNoteIndicators(client: SupabaseClient, userId: string) {
  const rows = await readOriginalRows(client, userId, "student_notes");
  const notes: FinalNote[] = rows.map(row => {
    if (typeof row.materia !== "string") throw new Error("Una materia requiere revisión; los indicadores no pueden verificarse.");
    const attempts: FinalNote["attempts"] = [];
    for (let number = 1; number <= 6; number++) {
      const grade = row[`nota${number}`];
      if (grade === null) continue;
      if (typeof grade !== "number" || !Number.isInteger(grade) || grade < 1 || grade > 5) throw new Error("Notas incompletas o incompatibles; no se calculó un indicador parcial.");
      attempts.push({ attemptNumber: number, nota: grade });
    }
    return { id: row.id, materia: row.materia, attempts, revision: 0, persisted: true,
      optativaNombre: typeof row.optativa_nombre === "string" ? row.optativa_nombre : null, issues: [] };
  });
  return { notes: historicalIssues(notes), writable: false as const, archiveWarning: false };
}
