import { academicName, type StoredRow } from "./academicPersistence";

export type ProcessRow = { rid: string; label: string; peso: number; min: number; pct: number; isGroup?: boolean; children?: Array<{ rid: string; label: string; peso: number; pct: number }> };
export type SafeProcessItem = { id: string; nombre: string; semestre: number; withLab: boolean; rows: ProcessRow[]; stored?: StoredRow; originalId?: string; warning?: string };
export function processSemester(value: unknown): number {
  const raw = String(value ?? "").trim().toLowerCase();
  const n = raw.match(/\d+/);
  if (n) return Number(n[0]);
  return /^(opt|comple)$|optativa|complementaria|profesional/.test(raw) ? 5 : 1;
}
function validRows(value: unknown): value is ProcessRow[] {
  return Array.isArray(value) && value.every(r => r && typeof r.rid === "string" && typeof r.label === "string" &&
    [r.peso, r.min, r.pct].every(n => typeof n === "number" && Number.isFinite(n)) &&
    (r.children === undefined || (Array.isArray(r.children) && r.children.every((c: Record<string, unknown>) => c && typeof c.rid === "string" && typeof c.label === "string" && [c.peso, c.pct].every(n => typeof n === "number" && Number.isFinite(n))))));
}
export function reconcileProcesses(courses: StoredRow[], processes: StoredRow[], emptyRows: () => ProcessRow[]): SafeProcessItem[] {
  // Database identities remain separate, even when historical logical IDs collide.
  const items: SafeProcessItem[] = processes.map(stored => {
    const raw = stored.process_data as Record<string, unknown> | null;
    const valid = raw && typeof raw === "object" && typeof raw.nombre === "string" && typeof raw.id === "string" && validRows(raw.rows);
    return { id: `record:${stored.id}`, stored, originalId: typeof raw?.id === "string" ? raw.id : undefined,
      nombre: String(raw?.nombre || stored.materia || "Proceso sin identificar"), semestre: processSemester(raw?.semestre),
      withLab: Boolean(raw?.withLab), rows: valid ? raw.rows as ProcessRow[] : [],
      warning: valid ? undefined : "Formato histórico no convertible con certeza. Conservado íntegramente; edición bloqueada." };
  });
  const seen = new Set<string>();
  for (const item of items) {
    if (items.some(other => other.id !== item.id && ((item.originalId && other.originalId === item.originalId) ||
      (academicName(other.nombre) === academicName(item.nombre) && other.semestre === item.semestre)))) {
      item.warning = "Identificación histórica duplicada. Se conservan todas las filas; edición bloqueada.";
    }
  }
  for (const course of courses) {
    const name = String(course.materia || "");
    const normalized = academicName(name);
    if (!normalized) continue;
    const semester = processSemester(course.semestre);
    const key = `${normalized}-${semester}`;
    const matches = items.filter(item => item.originalId === key || item.originalId === `${normalized}|${semester}` ||
      (academicName(item.nombre) === normalized && item.semestre === semester));
    const ambiguous = courses.filter(c => academicName(c.materia) === normalized).length > 1 || matches.length > 1;
    if (matches.length) {
      if (ambiguous) matches.forEach(item => { item.warning = "Asociación ambigua. Se conservan todos los registros sin fusionarlos; edición bloqueada."; });
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ id: `new:${course.id}`, originalId: key, nombre: name, semestre: semester, withLab: false, rows: emptyRows(),
      warning: ambiguous ? "Materias duplicadas: no se creará un proceso hasta revisar su identificación." : undefined });
  }
  return items;
}

export function processDataForSave(item: SafeProcessItem, rows: ProcessRow[]): Record<string, unknown> {
  if (item.warning) throw new Error(item.warning);
  // Preserve unknown legacy fields and original ID; update only edited rows.
  return { ...(item.stored?.process_data as Record<string, unknown> || {
    id: item.originalId, nombre: item.nombre, semestre: item.semestre, withLab: item.withLab,
  }), rows };
}
