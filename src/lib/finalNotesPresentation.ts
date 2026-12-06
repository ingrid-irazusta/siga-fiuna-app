import { normalizeSubject, type CurriculumItem, type DisplayNote } from "./finalNotesModel";

// Presentation only: preserve every stored record in the saving baseline.
// Never join ambiguous/spelling-only matches or copy their grades into a draft.
export function curriculumRows(rows: DisplayNote[], curriculum: CurriculumItem[]): DisplayNote[] {
  return curriculum.map(item => {
    const matching = rows.filter(row => row.base && row.materia === item.materia && row.semestre === item.semestre);
    if (matching.length === 1) return matching[0];
    const unresolved = rows.some(row => row.persisted && normalizeSubject(row.materia) === normalizeSubject(item.materia));
    return { id: `view:${item.semestre}:${item.materia}`, materia: item.materia,
      semestre: item.semestre, base: true, persisted: false, revision: 0,
      optativaNombre: null, attempts: [], issues: unresolved ? ["identification_pending"] : ["curriculum_pending"] };
  });
}

export function assertCurriculumIdentity(data: unknown, carrera: string, plan: string, intensificacion: string) {
  const value = data as { ok?: boolean; carrera?: string; plan?: string; intensificacion?: string; materias?: unknown[] } | null;
  if (!value?.ok || value.carrera !== carrera || String(value.plan) !== plan || !Array.isArray(value.materias)
      || (carrera === "Ingeniería Electrónica" && plan === "2023" && value.intensificacion !== intensificacion)) {
    throw new Error("No se pudo verificar la malla de tu carrera. Recargá para volver a consultar.");
  }
  return value.materias;
}
