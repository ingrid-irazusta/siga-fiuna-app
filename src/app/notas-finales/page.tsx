"use client";

import { useCallback, useEffect, useMemo, useRef, useState, Fragment } from "react";
import { getSupabase } from "../../lib/supabaseClient";
import Card from "../../components/Card";
import { attachCurriculum, buildChanges, computeFinalNoteKpis, sameSavedNotes, visibleOpportunities, type DisplayNote, type FinalNote } from "../../lib/finalNotesModel";
import { loadFinalNotes, saveFinalNotes, loadNoteHistory, restoreNoteChange, type NoteHistoryEntry } from "../../lib/finalNotesRepository";
import { watchFinalNotes, notifyFinalNotesChanged } from "../../lib/finalNotesUpdates";

const MALLA_CACHE_PREFIX = "fiuna_os_malla_cache_v1";


interface Profile {
  carrera: string;
  malla: string;
  ci: string;
  intensificacion: string;
}

interface MallaItem {
  semestre: number;
  materia: string;
}

type NotaRow = DisplayNote;
type NoteAttempt = FinalNote["attempts"][number];

interface MallaCacheKeyParams {
  carrera: string;
  plan: string;
  intensificacion: string;
}

type EstadoType = "SIN NOTAS" | "APROBADO" | "SIN APROBACIÓN REGISTRADA";
type SaveStatus = "idle" | "saving" | "saved" | "error";

function normText(s: string | null | undefined): string {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function safeParse<T = unknown>(raw: string | null): T | null {
  try {
    return JSON.parse(raw || "") as T;
  } catch {
    return null;
  }
}

function prepareMallaItems(items: unknown[]): MallaItem[] {
  const seen = new Set<string>();

  const prepared = items
    .map((value) => {
      const it = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
      return ({
      semestre: Number(it?.semestre) || 0,
      materia: String(it?.materia || "").trim(),
      });
    })
    .filter((item: MallaItem) => item.semestre > 0 && item.materia)
    .filter((item: MallaItem) => {
      const key = `${item.semestre}:${normText(item.materia)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  prepared.sort((a: MallaItem, b: MallaItem) => a.semestre - b.semestre);
  return prepared;
}

async function loadProfileFromDB(userId: string): Promise<Profile | null> {
  if (!userId) return null;

  try {
    const supabase = getSupabase();

    const { data, error } = await supabase
      .from("user_profiles")
      .select("carrera, malla, ci, intensificacion")
      .eq("user_id", userId)
      .single();

    if (error) {
      console.error("Error loading profile from DB:", error);
      return null;
    }

    return data && typeof data === "object" ? (data as Profile) : null;
  } catch (error) {
    console.error("Error in loadProfileFromDB:", error);
    return null;
  }
}

function usaIntensificacion(carrera: string, plan: string): boolean {
  return carrera === "Ingeniería Electrónica" && plan === "2023";
}

function mallaCacheKey({
  carrera,
  plan,
  intensificacion,
}: MallaCacheKeyParams): string {
  const baseKey = `${MALLA_CACHE_PREFIX}:${normText(carrera)}:${String(plan || "2023")}`;
  return usaIntensificacion(carrera, plan)
    ? `${baseKey}:${normText(intensificacion)}`
    : baseKey;
}

function validAttempts(attempts: NoteAttempt[] | undefined): NoteAttempt[] {
  return [...(attempts || [])].sort((a, b) => a.attemptNumber - b.attemptNumber);
}
function estadoFromNotas(attempts: NoteAttempt[]): EstadoType {
  if (attempts.some(a => a.nota >= 2)) return "APROBADO";
  return attempts.length ? "SIN APROBACIÓN REGISTRADA" : "SIN NOTAS";
}
function attemptValue(attempts: NoteAttempt[], n: number): number | string {
  return attempts.find(a => a.attemptNumber === n)?.nota ?? "";
}
function visibleAttemptNumbers(attempts: NoteAttempt[]): number[] {
  return visibleOpportunities(attempts);
}

function historyStateLabel(state: Record<string, unknown> | null): string {
  if (!state) return "El registro todavía no existía.";
  const attempts = Array.isArray(state.attempts) ? state.attempts as Record<string, unknown>[] : [];
  const grades = attempts.map(a => `${a.attempt_number}ª oportunidad: ${a.nota}${a.deleted_at ? " (eliminada explícitamente)" : ""}`).join("; ");
  return `${state.materia || "Materia sin identificar"}${state.optativa_nombre ? ` · Optativa: ${state.optativa_nombre}` : ""}. ${grades || "Sin notas."}`;
}

async function readMallaMaterias(
  carrera: string,
  plan: string,
  intensificacion: string
): Promise<MallaItem[]> {
  try {
    const cacheKey = mallaCacheKey({ carrera, plan, intensificacion });
    const raw = localStorage.getItem(cacheKey);
    const parsed = safeParse<{ items?: unknown[] }>(raw) || {};
    const cachedItems = Array.isArray(parsed.items) ? parsed.items : [];

    if (cachedItems.length > 0) {
      return prepareMallaItems(cachedItems);
    }

    const url = usaIntensificacion(carrera, plan)
      ? `/api/malla?carrera=${encodeURIComponent(carrera)}&plan=${encodeURIComponent(plan)}&intensificacion=${encodeURIComponent(intensificacion || "")}`
      : `/api/malla?carrera=${encodeURIComponent(carrera)}&plan=${encodeURIComponent(plan)}`;

    const response = await fetch(url);

    const data = await response.json();

    if (!response.ok || !data?.ok) {
      console.error("Error fetching malla:", data?.error);
      return [];
    }

    const items = Array.isArray(data.materias) ? data.materias : [];
    const filtered = prepareMallaItems(items);

    try {
      localStorage.setItem(cacheKey, JSON.stringify({ items: filtered }));
    } catch { }

    return filtered;
  } catch (error) {
    console.error("Error in readMallaMaterias:", error);
    return [];
  }
}

export default function NotasFinalesPage() {
  const [userId, setUserId] = useState<string>("");
  const [profile, setProfile] = useState<Profile>({
    carrera: "",
    malla: "2023",
    ci: "",
    intensificacion: "",
  });
  const [rows, setRows] = useState<NotaRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [notesReady, setNotesReady] = useState(false);

  const [isEditing, setIsEditing] = useState(false);
  const [savingAll, setSavingAll] = useState(false);
  const [globalSaveStatus, setGlobalSaveStatus] = useState<SaveStatus>("idle");
  const [attemptsLoadComplete, setAttemptsLoadComplete] = useState(false);
  const [baseline, setBaseline] = useState<NotaRow[]>([]);
  const [confirmedNotes, setConfirmedNotes] = useState<FinalNote[]>([]);
  const [draftConflict, setDraftConflict] = useState(false);
  const [history, setHistory] = useState<{ noteId: string; entries: NoteHistoryEntry[]; verified: boolean } | null>(null);
  const loadedUser = useRef("");
  const editingRef = useRef(false);
  useEffect(() => { editingRef.current = isEditing; }, [isEditing]);
  const [notice, setNotice] = useState("");
  const [curriculum, setCurriculum] = useState<MallaItem[]>([]);
  const notesLoadRequestRef = useRef(0);

  useEffect(() => {
    try {
      const supabase = getSupabase();

      const {
        data: { subscription },
      } = supabase.auth.onAuthStateChange((_event, session) => {
        if (session?.user?.id) setUserId(session.user.id);
        else setUserId("");
      });

      supabase.auth.getUser().then(({ data }) => {
        if (data?.user?.id) setUserId(data.user.id);
      });

      return () => {
        subscription?.unsubscribe();
      };
    } catch (err) {
      console.error("Auth init error:", err);
    }
  }, []);

  useEffect(() => {
    if (!userId) return;

    let cancelled = false;

    const loadProfile = async () => {
      const p = await loadProfileFromDB(userId);
      if (cancelled) return;

      if (!p) {
        setProfile({ carrera: "", malla: "2023", ci: "", intensificacion: "" });
        return;
      }

      const carrera = String(p.carrera || "").trim();
      const plan = p.malla === "2013" || p.malla === "2023" ? p.malla : "2023";
      const ci = String(p.ci || "").trim();
      const intensificacion = String(p.intensificacion || "").trim();

      setProfile({ carrera, malla: plan, ci, intensificacion });
    };

    loadProfile();

    try {
      const supabase = getSupabase();

      const subscription = supabase
        .channel(`user_profiles_${userId}`)
        .on(
          "postgres_changes",
          {
            event: "*",
            schema: "public",
            table: "user_profiles",
            filter: `user_id=eq.${userId}`,
          },
          (payload) => {
            if (!cancelled && payload.new) {
              const newProfile = payload.new as Partial<Profile>;
              const carrera = String(newProfile.carrera || "").trim();
              const plan =
                newProfile.malla === "2013" || newProfile.malla === "2023"
                  ? newProfile.malla
                  : "2023";
              const ci = String(newProfile.ci || "").trim();
              const intensificacion = String(newProfile.intensificacion || "").trim();

              setProfile({ carrera, malla: plan, ci, intensificacion });
            }
          }
        )
        .subscribe();

      return () => {
        cancelled = true;
        subscription.unsubscribe();
      };
    } catch (error) {
      console.error("Error setting up profile subscription:", error);
      return () => {
        cancelled = true;
      };
    }
  }, [userId]);

  const loadNotasFinales = useCallback(async () => {
    const request = ++notesLoadRequestRef.current;
    setAttemptsLoadComplete(false);
    setNotesReady(false);
    setIsEditing(false);
    setRows([]);
    setBaseline([]);
    setConfirmedNotes([]);
    setDraftConflict(false);
    setHistory(null);
    loadedUser.current = userId;
    if (!userId) { setLoading(false); return; }
    setLoading(true);
    try {
      const [snapshot, items] = await Promise.all([
        loadFinalNotes(getSupabase(), userId),
        profile.carrera ? readMallaMaterias(profile.carrera, profile.malla, profile.intensificacion) : Promise.resolve([]),
      ]);
      if (request !== notesLoadRequestRef.current) return;
      const display = attachCurriculum(snapshot.notes, items);
      setRows(display);
      setBaseline(display);
      setConfirmedNotes(snapshot.notes);
      setCurriculum(items);
      setAttemptsLoadComplete(snapshot.writable);
      setNotesReady(true);
      setNotice(snapshot.archiveWarning ? "El archivo histórico requiere revisión. Se muestran las notas vigentes; el guardado está bloqueado." : snapshot.writable ? "" : "Consulta disponible. El guardado permanece en mantenimiento.");
    } catch {
      if (request === notesLoadRequestRef.current) setNotice("No se pudieron cargar las notas completas. Recargá la página; no se habilitó el guardado.");
    } finally {
      if (request === notesLoadRequestRef.current) setLoading(false);
    }
  }, [profile.carrera, profile.malla, profile.intensificacion, userId]);

  useEffect(() => {
    if (editingRef.current && loadedUser.current === userId) {
      setDraftConflict(true);
      setNotice("Cambió tu perfil académico. El borrador se conserva; cancelá la edición y recargá antes de guardar.");
      return;
    }
    void loadNotasFinales();
  }, [loadNotasFinales, userId]);

  useEffect(() => {
    if (!userId || savingAll) return;
    let cancelled = false;
    let running = false;
    const refresh = async () => {
      if (running) return;
      running = true;
      try {
        const snapshot = await loadFinalNotes(getSupabase(), userId);
        if (cancelled) return;
        setConfirmedNotes(snapshot.notes);
        setNotesReady(true);
        setAttemptsLoadComplete(snapshot.writable);
        if (isEditing) {
          if (!sameSavedNotes(baseline, snapshot.notes)) {
            setDraftConflict(true);
            setNotice("Hay notas guardadas más recientes. Tu borrador no se reemplazó. Cancelá la edición para revisar los cambios; no se puede guardar sobre una versión anterior.");
          }
        } else {
          const display = attachCurriculum(snapshot.notes, curriculum);
          if (!sameSavedNotes(baseline, snapshot.notes)) { setRows(display); setBaseline(display); }
          setNotice(snapshot.archiveWarning ? "El archivo histórico requiere revisión. Estas son las notas vigentes; el guardado permanece bloqueado." : snapshot.writable ? "" : "Consulta disponible. El guardado permanece en mantenimiento.");
        }
        if (snapshot.archiveWarning) setNotice("El archivo histórico requiere revisión. No se sustituyeron las notas vigentes. El guardado permanece bloqueado y el borrador se conserva.");
      } catch {
        if (!cancelled) {
          setNotesReady(false);
          setAttemptsLoadComplete(false);
          setNotice("No se pudo actualizar la consulta. Lo visible es la última lectura o tu borrador, no un estado vigente verificado. No se usó el archivo histórico.");
        }
      } finally { running = false; }
    };
    const stop = watchFinalNotes(userId, () => { void refresh(); });
    return () => { cancelled = true; stop(); };
  }, [userId, isEditing, savingAll, baseline, curriculum]);

  const semestres = useMemo(() => {
    const s = new Set<number>();

    for (const r of rows) {
      s.add(Number(r.semestre));
    }

    const arr = Array.from(s).sort((a: number, b: number) => a - b);
    return arr.length ? arr : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  }, [rows]);

  const saveAllNotesToDB = async () => {
    if (!attemptsLoadComplete || draftConflict || savingAll || !userId) return;
    let submitted = false;
    try {
      const changes = buildChanges(baseline, rows, () => crypto.randomUUID());
      if (!changes.length) { setIsEditing(false); return; }
      const deletions = changes.flatMap(c => c.operations).filter(o => o.kind === "delete").length;
      if (deletions && !window.confirm(`Vas a eliminar explícitamente ${deletions} oportunidad(es). Quedarán en el historial. ¿Confirmás?`)) return;
      const reason = window.prompt("Motivo del registro o corrección (queda en el historial):");
      if (!reason?.trim()) return;
      setSavingAll(true);
      setGlobalSaveStatus("saving");
      submitted = true;
      await saveFinalNotes(getSupabase(), { request_id: crypto.randomUUID(), reason: reason.trim(), changes });
      notifyFinalNotesChanged(userId);
      await loadNotasFinales();
      setGlobalSaveStatus("saved");
    } catch (error) {
      setGlobalSaveStatus("error");
      setNotice(error instanceof Error ? error.message : "El guardado no fue confirmado. Recargá para verificar el estado antes de volver a editar.");
      // Preserve the draft, but prevent retries with a potentially stale baseline.
      if (submitted) { setAttemptsLoadComplete(false); setDraftConflict(true); }
    } finally { setSavingAll(false); }
  };

  const handleCancelEdit = async () => {
    setIsEditing(false);
    setGlobalSaveStatus("idle");
    await loadNotasFinales();
  };

  const kpis = useMemo(() => {
    const values = computeFinalNoteKpis(confirmedNotes, curriculum.map(c => c.materia));
    return { ...values, promedio: values.promedioStr };
  }, [confirmedNotes, curriculum]);

  const showHistory = async (id: string) => {
    const request = notesLoadRequestRef.current;
    try {
      const result = await loadNoteHistory(getSupabase(), id);
      if (request === notesLoadRequestRef.current) setHistory({ noteId: id, ...result });
    } catch { if (request === notesLoadRequestRef.current) setNotice("No se pudo verificar el historial."); }
  };

  const recover = async (entry: NoteHistoryEntry) => {
    if (!history?.verified || isEditing || savingAll || !attemptsLoadComplete || !notesReady) return;
    if (!window.confirm("Se recuperará el estado anterior al último cambio mediante una nueva revisión. El historial existente se conserva. ¿Continuar?")) return;
    const reason = window.prompt("Motivo de la recuperación:");
    if (!reason?.trim()) return;
    setSavingAll(true);
    try {
      await restoreNoteChange(getSupabase(), entry.id, entry.revision, reason.trim());
      notifyFinalNotesChanged(userId);
      await loadNotasFinales();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Recuperación no confirmada. Recargá antes de reintentar.");
      setAttemptsLoadComplete(false);
      setNotesReady(false);
    } finally { setSavingAll(false); }
  };

  const updateRow = (id: string, patch: Partial<NotaRow>) => {
    if (!isEditing || savingAll) return;
    setRows(prev => prev.map(r => r.id === id && !r.issues.length ? { ...r, ...patch } : r));
  };
  const updateRowAttempt = (id: string, number: number, value: string) => {
    if (!isEditing || savingAll || !/^([1-5])?$/.test(value)) return;
    setRows(prev => prev.map(r => {
      if (r.id !== id || r.issues.length || !r.materia.trim()) return r;
      const attempts = r.attempts.filter(a => a.attemptNumber !== number);
      if (value !== "") attempts.push({ attemptNumber: number, nota: Number(value) });
      return { ...r, attempts: attempts.sort((a,b) => a.attemptNumber - b.attemptNumber) };
    }));
  };

  const focusByData = (rowIdx: number, attemptNumber: number) => {
    const el = document.querySelector(
      `[data-nf-row="${rowIdx}"][data-nf-attempt="${attemptNumber}"]`
    ) as HTMLElement;

    if (el && typeof el.focus === "function") el.focus();
  };

  const handleEnterMove = (rowIdx: number, attemptNumber: number) => {
    window.setTimeout(() => {
      const nextAttempt = document.querySelector(
        `[data-nf-row="${rowIdx}"][data-nf-attempt="${attemptNumber + 1}"]`
      ) as HTMLElement;
      if (nextAttempt && typeof nextAttempt.focus === "function") {
        nextAttempt.focus();
        return;
      }

      if (rowIdx + 1 < rows.length) focusByData(rowIdx + 1, 1);
    }, 0);
  };

  const addRow = (sem: number) => {
    if (!isEditing || savingAll) return;

    const id = `extra:${Date.now()}:${Math.random().toString(16).slice(2)}`;

    setRows((prev) => {
      const next: NotaRow[] = [
        ...prev,
        {
          id,
          base: false,
          semestre: sem,
          materia: "",
          attempts: [],
          optativaNombre: null, revision: 0, persisted: false, issues: [],
        },
      ];

      next.sort((a: NotaRow, b: NotaRow) => {
        if ((a.semestre || 0) !== (b.semestre || 0)) return (a.semestre || 0) - (b.semestre || 0);
        if (a.base !== b.base) return a.base ? -1 : 1;
        return String(a.materia || "").localeCompare(String(b.materia || ""));
      });

      return next;
    });
  };

  return (
    <div className="nfWrap nfWrapWithSticky">
      <div className="nfStickyActions">
        <div>
          <div className="nfStickyTitle">Notas finales</div>
          <span className="nfStickySub">
            {isEditing ? "Modo edición activado" : "Modo lectura"}
            {globalSaveStatus === "saved" && " · Guardado correctamente"}
            {globalSaveStatus === "error" && " · Error al guardar"}
            {globalSaveStatus === "saving" && " · Guardando..."}
          </span>
        </div>

        <div className="nfStickyButtons">
          {!isEditing ? (
            <button
              type="button"
              className="btnSoft primary"
              onClick={() => setIsEditing(true)}
              disabled={loading || !notesReady || !attemptsLoadComplete}
            >
              ✏️ Editar notas
            </button>
          ) : (
            <>
              <button type="button" className="btnSoft" onClick={handleCancelEdit} disabled={savingAll}>
                Cancelar
              </button>

              <button
                type="button"
                className="btnSoft primary"
                onClick={saveAllNotesToDB}
                disabled={savingAll || !attemptsLoadComplete || draftConflict || !notesReady}
                title={
                  !attemptsLoadComplete
                    ? "No se pudieron cargar todas las oportunidades. Recarga la página antes de guardar."
                    : undefined
                }
              >
                {savingAll ? "Guardando..." : "Guardar cambios"}
              </button>
            </>
          )}
        </div>
      </div>

      {notice && <div className="nfLoadWarning" role="status">{notice}</div>}
      {kpis.pendientesRevision > 0 && <div className="nfLoadWarning">{kpis.pendientesRevision} registro(s) histórico(s) pendientes de revisión. Sus notas se conservan; no se asignan automáticamente a materias de la malla. El promedio incluye todas las notas; las aprobaciones requieren identificación sin conflictos.</div>}
      <Card className="nfKpiCard">
        <div className="muted">Indicadores de notas guardadas. {isEditing && "Los cambios del borrador no están incluidos."} Las aprobaciones manuales de Malla se mantienen independientes.</div>
        <div className="nfKpis">
          <div className="nfKpi">
            <div className="nfKpiValue">{notesReady ? kpis.promedio : "—"}</div>
            <div className="nfKpiLabel">Promedio de notas guardadas</div>
          </div>

          <div className="nfKpi">
            <div className="nfKpiValue">
              {notesReady ? `${kpis.aprobadas}/${kpis.total}` : "—"}
            </div>
            <div className="nfKpiLabel">Aprobaciones con nota registrada</div>
          </div>

          <div className="nfKpi">
            <div className="nfKpiValue">{notesReady ? `${kpis.progresoPct.toFixed(2).replace(".", ",")}%` : "—"}</div>
            <div className="nfKpiLabel">Progreso</div>
          </div>
        </div>

        <div className="nfProgress">
          <div
            className="nfProgressBar"
            style={{ width: `${notesReady ? Math.min(100, Math.max(0, kpis.progresoPct)) : 0}%` }}
          />
        </div>
      </Card>

      {history && <Card>
        <h3>Historial de cambios</h3>
        <p>{history.verified ? "Cadena de revisiones consistente con el estado guardado." : "El historial no pudo verificarse. Recuperación bloqueada."}</p>
        <p>La recuperación solo revierte el último cambio y crea una nueva revisión. Los registros excepcionales permanecen protegidos.</p>
        {history.entries.length === 0 && <p>Sin correcciones posteriores a la copia inicial.</p>}
        {history.entries.map(entry => <div key={entry.id}>
          <details><summary>Revisión {entry.revision} · {new Date(entry.recorded_at).toLocaleString()} · {entry.reason}</summary>
            <p><strong>Antes:</strong> {historyStateLabel(entry.before_state)}</p>
            <p><strong>Después:</strong> {historyStateLabel(entry.after_state)}</p>
          </details>
          <button type="button" className="btnSoft" disabled={!history.verified || !entry.before_state || isEditing || savingAll || !notesReady || !attemptsLoadComplete || confirmedNotes.find(n => n.id === history.noteId)?.revision !== entry.revision || !!confirmedNotes.find(n => n.id === history.noteId)?.issues.length} onClick={() => { void recover(entry); }}>Recuperar estado anterior</button>
        </div>)}
        <button type="button" className="btnSoft" onClick={() => setHistory(null)}>Cerrar historial</button>
      </Card>}

      {semestres.map((sem) => {
        const list = rows.filter((r) => Number(r.semestre) === sem);

        return (
          <div key={sem} className="nfSemBlock">
            <div className="nfSemHeaderRow">
              <div className="nfSemHeader">{sem === 0 ? "Historial fuera de la malla / pendiente de identificación" : `${sem}° SEMESTRE`}</div>
            </div>

            <Card>
              <div className="nfTable nfTable3">
                <div className="nfTh">ASIGNATURA</div>
                <div className="nfTh nfThNotas">NOTAS</div>
                <div className="nfTh">ESTADO</div>

                {list.map((r) => {
                  const idx = rows.findIndex((x) => x.id === r.id);

                  const estado = estadoFromNotas(r.attempts);

                  const isOptativa = normText(r.materia).startsWith("optativa") || r.optativaNombre !== null;

                  return (
                    <Fragment key={r.id}>
                      <div className="nfTd">
                        {r.base || r.persisted ? (
                          <div className="nfMateriaWrap">
                            <span className="nfMateriaBase">{r.materia || "Registro histórico sin materia identificada"}</span>
                            {r.persisted && <button type="button" className="btnSoft" disabled={savingAll} onClick={() => { void showHistory(r.id); }}>Ver historial</button>}
                            {r.issues.length > 0 && <span className="nfLoadWarning">Revisión pendiente · registro conservado por separado</span>}

                            {isOptativa && (
                              <input
                                className="nfInput nfOpt"
                                value={r.optativaNombre || ""}
                                disabled={!isEditing || savingAll || r.issues.length > 0}
                                onChange={(e) => updateRow(r.id, { optativaNombre: e.target.value })}
                                placeholder="Nombre de tu optativa"
                              />
                            )}
                          </div>
                        ) : (
                          <div className="nfExtraRowWrap">
                            <input
                              className="nfInput"
                              value={r.materia}
                              disabled={!isEditing || savingAll || r.issues.length > 0}
                              onChange={(e) => updateRow(r.id, { materia: e.target.value })}
                              placeholder="Nombre de materia obligatorio"
                            />

                            {isEditing && (
                              <button
                                type="button"
                                className="nfDel"
                                onClick={() => { if (!r.attempts.length || window.confirm("¿Descartar esta fila todavía no guardada?")) setRows(prev => prev.filter(x => x.id !== r.id)); }}
                                disabled={savingAll} title="Descartar borrador"
                                aria-label="Eliminar fila"
                              >
                                ✕
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="nfTd nfNotasCell">
                        {isEditing && !r.issues.length ? (
                          <div className="nfAttemptsEditor">
                            {visibleAttemptNumbers(r.attempts).map((attemptNumber) => (
                              <label className="nfAttemptEditor" key={attemptNumber}>
                                <span>{attemptNumber}</span>
                                <input
                                  className="nfInput nfNota"
                                  value={attemptValue(r.attempts, attemptNumber)}
                                  disabled={savingAll || !r.materia.trim()}
                                  inputMode="numeric"
                                  pattern="[0-9]*"
                                  aria-label={`Oportunidad ${attemptNumber}`}
                                  onChange={(event) =>
                                    updateRowAttempt(
                                      r.id,
                                      attemptNumber,
                                      event.target.value
                                    )
                                  }
                                  onKeyDown={(event) => {
                                    if (event.key === "Enter") {
                                      event.preventDefault();
                                      handleEnterMove(idx, attemptNumber);
                                    }
                                  }}
                                  data-nf-row={idx}
                                  data-nf-attempt={attemptNumber}
                                />
                              </label>
                            ))}
                          </div>
                        ) : validAttempts(r.attempts).length ? (
                          <div className="nfAttemptsRead" aria-label={`Notas de ${r.materia}`}>
                            {validAttempts(r.attempts).map((attempt) => (
                              <span
                                className="nfAttemptChip"
                                key={attempt.attemptNumber}
                                title={`Oportunidad ${attempt.attemptNumber}`}
                              >
                                {attempt.attemptNumber}ª: {attempt.nota}
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span className="muted">Sin notas</span>
                        )}
                      </div>

                      <div className="nfTd">
                        <div
                          className={
                            "nfEstado " +
                            (estado === "APROBADO" ? "ok" : estado === "SIN APROBACIÓN REGISTRADA" ? "bad" : "pend")
                          }
                        >
                            {r.issues.length ? "REVISIÓN PENDIENTE" : estado}
                        </div>
                      </div>
                    </Fragment>
                  );
                })}
              </div>

              {isEditing && (
                <div className="nfAddRow">
                  <button type="button" className="btnSoft" disabled={savingAll} onClick={() => addRow(sem)}>
                    ➕ Agregar fila
                  </button>
                </div>
              )}
            </Card>
          </div>
        );
      })}

      <style jsx>{`
        .nfLoadWarning {
          display: block;
          margin-top: 4px;
          color: #b42318;
          font-size: 12px;
          font-weight: 600;
        }

        .nfStickyActions {
         position: fixed;
         top: 70px;
          left: 0;
         right: 0;
          width: calc(100% - 32px);
          max-width: 1100px;
          margin: 0 auto;
          z-index: 50;
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 12px;
          padding: 12px 14px;
          margin-bottom: 14px;
          border: 1px solid var(--border);
          border-radius: 16px;
          background: rgba(255, 255, 255, 0.92);
          backdrop-filter: blur(10px);
          box-shadow: 0 8px 24px rgba(15, 23, 42, 0.08);
        }
.nfWrapWithSticky {
  padding-top: 100px;
}
        .nfStickyTitle {
          font-weight: 950;
          color: var(--text);
        }

        .nfStickySub {
          display: block;
          margin-top: 2px;
          font-size: 12px;
          font-weight: 800;
          color: var(--muted);
        }

        .nfStickyButtons {
          display: flex;
          gap: 8px;
          align-items: center;
        }

        .btnSoft.primary {
          background: var(--primary);
          color: white;
          border-color: var(--primary);
        }

        .nfKpiCard {
          padding: 14px;
        }

        .nfKpis {
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 12px;
        }

        .nfKpi {
          text-align: center;
          padding: 10px;
          border: 1px solid var(--border);
          border-radius: 14px;
          background: var(--card);
        }

        .nfKpiValue {
          font-size: 26px;
          font-weight: 900;
          color: var(--primary);
        }

        .nfKpiLabel {
          font-size: 12px;
          font-weight: 800;
          color: var(--muted);
          margin-top: 4px;
        }

        .nfProgress {
          margin-top: 10px;
          height: 10px;
          border-radius: 999px;
          background: var(--border2);
          overflow: hidden;
        }

        .nfProgressBar {
          height: 100%;
          border-radius: 999px;
          background: linear-gradient(90deg, rgba(0, 176, 255, 0.35), rgba(0, 176, 255, 0.95));
        }

        .nfSemBlock {
          margin-top: 14px;
        }

        .nfSemHeaderRow {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          margin: 8px 0 8px;
        }

        .nfSemHeader {
          font-weight: 950;
          color: var(--primary);
          letter-spacing: 0.02em;
          flex: 1;
        }

        .nfTable {
          display: grid;
          grid-template-columns: minmax(240px, 1.4fr) minmax(220px, 1fr) 140px;
          border: 1px solid var(--border);
          border-radius: 16px;
          overflow: hidden;
        }

        .nfTh {
          background: rgba(0, 176, 255, 0.95);
          color: white;
          font-weight: 900;
          font-size: 12px;
          padding: 10px 10px;
          border-right: 1px solid rgba(255, 255, 255, 0.15);
        }

        .nfThNotas {
          text-align: center;
        }

        .nfTd {
          padding: 10px;
          border-top: 1px solid var(--border);
          border-right: 1px solid var(--border);
          background: var(--card);
        }

        .nfNotasCell {
          padding: 10px;
        }

        .nfAttemptsEditor,
        .nfAttemptsRead {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
        }

        .nfAttemptEditor {
          display: grid;
          gap: 3px;
          width: 48px;
          color: var(--muted);
          font-size: 10px;
          font-weight: 900;
          text-align: center;
        }

        .nfAttemptChip {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          min-width: 30px;
          height: 30px;
          padding: 0 9px;
          border: 1px solid var(--border);
          border-radius: 999px;
          background: var(--border2);
          color: var(--text);
          font-weight: 900;
        }

        .nfMateriaBase {
          font-weight: 800;
          color: var(--text);
        }

        .nfMateriaWrap {
          display: flex;
          gap: 10px;
          align-items: center;
          flex-wrap: wrap;
        }

        .nfExtraRowWrap {
          display: flex;
          gap: 10px;
          align-items: center;
        }

        .nfDel {
          border: 1px solid var(--border);
          background: var(--card);
          border-radius: 12px;
          padding: 8px 10px;
          font-weight: 950;
          cursor: pointer;
          line-height: 1;
          color: var(--text);
        }

        .nfDel:active {
          transform: translateY(1px);
        }

        .nfOpt {
          max-width: 320px;
          font-weight: 800;
        }

        .nfInput {
          width: 100%;
          border: 1px solid var(--border);
          border-radius: 12px;
          padding: 8px 10px;
          font-weight: 800;
          background: rgba(255, 255, 255, 0.92);
        }

.nfInput:disabled {
  background: transparent;
  border: none;
  box-shadow: none;
  pointer-events: none;
  font-weight: 900;
}

        .nfNota {
          text-align: center;
        }

        .nfEstado {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 100%;
          padding: 8px 10px;
          border-radius: 12px;
          font-weight: 950;
          font-size: 12px;
        }

        .nfEstado.ok {
          background: rgba(34, 197, 94, 0.18);
          color: rgba(21, 128, 61, 1);
        }

        .nfEstado.bad {
          background: rgba(239, 68, 68, 0.16);
          color: rgba(185, 28, 28, 1);
        }

        .nfEstado.pend {
          background: rgba(148, 163, 184, 0.2);
          color: rgba(51, 65, 85, 1);
        }

        .nfAddRow {
          padding: 12px;
          display: flex;
          justify-content: flex-end;
        }

        @media (max-width: 520px) {
          .nfStickyActions {
  top: 58px;
  width: calc(100% - 20px);
  flex-direction: column;
  align-items: stretch;
}
  .nfWrapWithSticky {
  padding-top: 135px;
}

          .nfStickyButtons {
            justify-content: space-between;
          }

          .nfKpiValue {
            font-size: 22px;
          }

          .nfTable {
            grid-template-columns: 1fr 1fr 110px;
          }

          .nfAttemptsEditor,
          .nfAttemptsRead {
            gap: 6px;
          }

          .nfAttemptEditor {
            width: 42px;
          }

          .nfTh {
            font-size: 11px;
            padding: 9px 8px;
          }

          .nfTd {
            padding: 8px;
          }

          .nfInput {
            padding: 7px 8px;
          }

          .nfMateriaWrap {
            flex-direction: column;
            align-items: flex-start;
          }

          .nfExtraRowWrap {
            gap: 8px;
          }

          .nfDel {
            padding: 7px 9px;
          }

          .nfOpt {
            max-width: 100%;
          }

          .nfSemHeaderRow {
            flex-direction: column;
            align-items: stretch;
            gap: 8px;
          }

          .nfSemHeader {
            margin: 8px 0 0;
          }
        }
      `}</style>
    </div>
  );
}
