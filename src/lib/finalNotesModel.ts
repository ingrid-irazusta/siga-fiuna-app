// Stable record IDs are identities. Normalized names are ONLY ambiguity detectors.
export type Attempt = { attemptNumber: number; nota: number };
export type FinalNote = {
  id: string;
  materia: string;
  optativaNombre: string | null;
  attempts: Attempt[];
  revision: number;
  issues: string[];
  persisted: boolean;
};
export type CurriculumItem = { materia: string; semestre: number };
export type DisplayNote = FinalNote & { base: boolean; semestre: number };
export type NoteOperation =
  | { kind: "set"; attempt_number: number; nota: number }
  | { kind: "delete"; attempt_number: number };
export type NoteChange = {
  id: string; expected_revision: number; operations: NoteOperation[];
  create?: { materia: string; optativa_nombre: string | null };
  optativa_nombre?: string | null;
};
export const normalizeSubject = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");

export function sameSavedNotes(a: FinalNote[], b: FinalNote[]): boolean {
  const stable = (notes: FinalNote[]) => JSON.stringify(notes.filter(n => n.persisted)
    .map(({id,materia,optativaNombre,attempts,revision,issues}) => ({id,materia,optativaNombre,revision,
      attempts: [...attempts].sort((x,y) => x.attemptNumber-y.attemptNumber), issues: [...issues].sort()}))
    .sort((x,y) => x.id.localeCompare(y.id)));
  return stable(a) === stable(b);
}

export function historicalIssues(notes: FinalNote[]): FinalNote[] {
  const groups = new Map<string, number>();
  for (const note of notes) {
    const key = normalizeSubject(note.materia);
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  return notes.map(note => {
    const issues = new Set(note.issues);
    const key = normalizeSubject(note.materia);
    if (!key) issues.add("missing_subject");
    if (key && (groups.get(key) ?? 0) > 1) issues.add("ambiguous_subject");
    const firstPass = Math.min(...note.attempts.filter(a => a.nota >= 2).map(a => a.attemptNumber));
    if (note.attempts.some(a => a.attemptNumber > firstPass)) issues.add("historical_sequence");
    return { ...note, issues: [...issues] };
  });
}

export function attachCurriculum(notes: FinalNote[], curriculum: CurriculumItem[]): DisplayNote[] {
  const checked = historicalIssues(notes);
  const keys = new Set(checked.map(n => normalizeSubject(n.materia)));
  const result: DisplayNote[] = checked.map(note => {
    // Match EXACT spelling only. Never attribute similar names automatically.
    const matches = curriculum.filter(c => c.materia === note.materia);
    const match = matches.length === 1 && !note.issues.includes("ambiguous_subject") ? matches[0] : undefined;
    return { ...note, base: !!match, semestre: match?.semestre ?? 0 };
  });
  for (const item of curriculum) {
    const key = normalizeSubject(item.materia);
    if (!key || keys.has(key)) continue;
    keys.add(key);
    result.push({ id: `draft:${item.semestre}:${item.materia}`, materia: item.materia,
      optativaNombre: null, attempts: [], revision: 0, issues: [], persisted: false,
      base: true, semestre: item.semestre });
  }
  return result.sort((a, b) => a.semestre - b.semestre || a.materia.localeCompare(b.materia));
}

export function visibleOpportunities(attempts: Attempt[]): number[] {
  const last = Math.max(0, ...attempts.map(a => a.attemptNumber));
  const firstPass = Math.min(...attempts.filter(a => a.nota >= 2).map(a => a.attemptNumber));
  if (Number.isFinite(firstPass)) return Array.from({ length: Math.max(last, firstPass) }, (_, i) => i + 1);
  let count = Math.max(3, Math.ceil(last / 3) * 3);
  if (Array.from({ length: count }, (_, i) => attempts.find(a => a.attemptNumber === i + 1)?.nota === 1).every(Boolean)) count += 3;
  return Array.from({ length: count }, (_, i) => i + 1);
}

export function buildChanges(original: FinalNote[], edited: FinalNote[], newId: () => string): NoteChange[] {
  const byId = new Map(original.map(n => [n.id, n]));
  const changes: NoteChange[] = [];
  for (const note of edited) {
    const before = byId.get(note.id);
    const operations: NoteOperation[] = [];
    const seen = new Set<number>();
    for (const attempt of note.attempts) {
      if (!Number.isSafeInteger(attempt.attemptNumber) || attempt.attemptNumber < 1 || attempt.attemptNumber > 2147483647 ||
          !Number.isInteger(attempt.nota) || attempt.nota < 1 || attempt.nota > 5 || seen.has(attempt.attemptNumber)) {
        throw new Error("Una oportunidad contiene datos inválidos.");
      }
      seen.add(attempt.attemptNumber);
      if (before?.attempts.find(a => a.attemptNumber === attempt.attemptNumber)?.nota !== attempt.nota)
        operations.push({ kind: "set", attempt_number: attempt.attemptNumber, nota: attempt.nota });
    }
    // Only records actually present in the editing baseline can be explicitly deleted.
    for (const old of before?.attempts ?? []) {
      if (!seen.has(old.attemptNumber)) operations.push({ kind: "delete", attempt_number: old.attemptNumber });
    }
    const metadataChanged = note.optativaNombre !== (before?.optativaNombre ?? null);
    if (!operations.length && !metadataChanged) continue;
    if (!note.materia.trim()) throw new Error("Completá el nombre de la materia antes de guardar.");
    if (note.issues.length) throw new Error("Este registro histórico requiere revisión; se conserva sin cambios.");
    if (before?.persisted && before.materia !== note.materia) throw new Error("No se puede renombrar un registro histórico.");
    const firstPass = Math.min(...note.attempts.filter(a => a.nota >= 2).map(a => a.attemptNumber));
    if (note.attempts.some(a => a.attemptNumber > firstPass)) throw new Error("Hay oportunidades posteriores a una aprobación. Revisalas explícitamente; no se borran automáticamente.");
    const change: NoteChange = { id: note.persisted ? note.id : newId(), expected_revision: before?.revision ?? 0, operations };
    if (!note.persisted) change.create = { materia: note.materia.trim(), optativa_nombre: note.optativaNombre };
    else if (metadataChanged) change.optativa_nombre = note.optativaNombre;
    changes.push(change);
  }
  return changes;
}

export function computeFinalNoteKpis(notes: FinalNote[], curriculum: string[]) {
  const checked = historicalIssues(notes);
  const subjects = new Set(curriculum.filter(n => n.trim()));
  const eligible = checked.filter(n => !n.issues.length && subjects.has(n.materia));
  const grades = eligible.flatMap(n => n.attempts.map(a => a.nota));
  const normalizedSubjects = new Set([...subjects].map(normalizeSubject));
  const approved = new Set(eligible.filter(n => n.attempts.some(a => a.nota >= 2)).map(n => n.materia));
  const total = subjects.size;
  return { promedioStr: grades.length ? (grades.reduce((a,b) => a+b, 0) / grades.length).toFixed(2).replace(".", ",") : "0,00",
    aprobadas: approved.size, total, progresoPct: total ? approved.size / total * 100 : 0,
    faltan: total - approved.size, pendientesRevision: checked.filter(n => n.issues.length ||
      (!subjects.has(n.materia) && normalizedSubjects.has(normalizeSubject(n.materia)))).length };
}
