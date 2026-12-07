import { academicName, type StoredRow } from "./academicPersistence";

export type ProcessRow = { rid: string; label: string; peso: number; min: number; pct: number; isGroup?: boolean; children?: Array<{ rid: string; label: string; peso: number; pct: number }> };
export type SafeProcessItem = { id: string; nombre: string; semestre: number; withLab: boolean; rows: ProcessRow[]; stored?: StoredRow; originalId?: string; warning?: string; unresolved?: boolean; historicalData?: unknown };
export function processSemester(value: unknown): number {
  const raw = String(value ?? "").trim().toLowerCase();
  const n = raw.match(/\d+/);
  if (n) return Number(n[0]);
  return /^(opt|comple)$|optativa|complementaria|profesional/.test(raw) ? 5 : 1;
}
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function numeric(value: unknown, max: number): number | null {
  // Empty strings, null, booleans and ambiguous localized numbers are not zero.
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= max ? n : null;
}
export function readProcessData(value: unknown): { data: unknown; rows: ProcessRow[]; unresolved: boolean; adapted: boolean } {
  let data = value;
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { /* Keep the original text visible. */ }
  }
  const failure = { data, rows: [], unresolved: true, adapted: false };
  if (!object(data) || !Array.isArray(data.rows) || !data.rows.length) return failure;
  // A mixed representation needs review: never silently choose rows over old scores.
  if (["scores", "mins"].some(key => data[key] != null && (!object(data[key]) || Object.keys(data[key]).length > 0))) return failure;
  const rows: ProcessRow[] = [];
  const ids = new Set<string>();
  const base = (r: unknown) => {
    if (!object(r) || typeof r.rid !== "string" || !r.rid.trim() || typeof r.label !== "string" || ids.has(r.rid)) return null;
    ids.add(r.rid);
    const peso = numeric(r.peso, 999), pct = numeric(r.pct, 100);
    return peso === null || pct === null ? null : { ...r, rid: r.rid, label: r.label, peso, pct };
  };
  for (const raw of data.rows) {
    const row = base(raw);
    if (!row || !object(raw)) return failure;
    const min = numeric(raw.min, 100);
    if (min === null || (raw.isGroup !== undefined && typeof raw.isGroup !== "boolean")) return failure;
    if (raw.children !== undefined && !Array.isArray(raw.children)) return failure;
    const children = [];
    for (const child of raw.children ?? []) {
      const parsed = base(child);
      if (!parsed || (object(child) && child.children !== undefined)) return failure;
      children.push(parsed);
    }
    // Existing table and totals disagree when children belong to a non-group.
    if (children.length && raw.isGroup !== true) return failure;
    rows.push({ ...row, min,
      ...(raw.isGroup !== undefined ? { isGroup: raw.isGroup as boolean } : {}),
      ...(raw.children !== undefined ? { children } : {}) });
  }
  return { data, rows, unresolved: false, adapted: typeof value === "string" || JSON.stringify(data.rows) !== JSON.stringify(rows) };
}
export function reconcileProcesses(courses: StoredRow[], processes: StoredRow[], emptyRows: () => ProcessRow[]): SafeProcessItem[] {
  // Database identities remain separate, even when historical logical IDs collide.
  const items: SafeProcessItem[] = processes.map(stored => {
    const reading = readProcessData(stored.process_data);
    const raw = object(reading.data) ? reading.data : null;
    const valid = !reading.unresolved;
    return { id: `record:${stored.id}`, stored, originalId: typeof raw?.id === "string" ? raw.id : undefined,
      nombre: String(raw?.nombre || stored.materia || "Proceso sin identificar"), semestre: processSemester(raw?.semestre),
      withLab: Boolean(raw?.withLab), rows: reading.rows, unresolved: !valid, historicalData: reading.data,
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

export function missingProcessLabels(rows: ProcessRow[]): string[] {
  return rows.flatMap(row => [row, ...(row.children ?? [])]).filter(row => !row.label.trim()).map(row => row.rid);
}

export function processDataForSave(item: SafeProcessItem, rows: ProcessRow[]): Record<string, unknown> {
  if (missingProcessLabels(rows).length) throw new Error("Completá los nombres de las instancias y subinstancias antes de guardar.");
  if (item.unresolved || (item.stored && readProcessData(item.stored.process_data).adapted)) throw new Error("La adaptación histórica es exclusivamente de lectura.");
  if (item.warning) throw new Error(item.warning);
  // Preserve unknown legacy fields and original ID; update only edited rows.
  return { ...(item.stored?.process_data as Record<string, unknown> || {
    id: item.originalId, nombre: item.nombre, semestre: item.semestre, withLab: item.withLab,
  }), rows };
}
