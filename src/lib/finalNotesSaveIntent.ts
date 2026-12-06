import type { FinalNote, NoteChange } from "./finalNotesModel";

export function finalNotesSaveIntent(baseline: FinalNote[], changes: NoteChange[]) {
  let additions = 0, corrections = 0, deletions = 0;
  for (const change of changes) {
    const previous = baseline.find(row => row.id === change.id && row.persisted);
    for (const operation of change.operations) {
      if (operation.kind === "delete") deletions++;
      else if (previous?.attempts.some(attempt => attempt.attemptNumber === operation.attempt_number)) corrections++;
      else additions++;
    }
    if (previous && Object.prototype.hasOwnProperty.call(change, "optativa_nombre") && change.optativa_nombre !== previous.optativaNombre) corrections++;
  }
  const actions = [additions && `Registro de ${additions} calificación(es)`, corrections && `Corrección de ${corrections} dato(s)`, deletions && `Eliminación explícita de ${deletions} oportunidad(es)`].filter(Boolean);
  return {
    reason: actions.join(". ") + ". Motivo generado automáticamente por la interfaz.",
    confirmation: corrections || deletions
      ? `Vas a corregir ${corrections} dato(s) y eliminar ${deletions} oportunidad(es). Los valores anteriores se conservarán en el historial. ¿Confirmás?`
      : null,
  };
}
