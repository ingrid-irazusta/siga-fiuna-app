"use client";

import { useCallback, useEffect, useMemo, useRef, useState, Fragment } from "react";
import { getSupabase } from "../../lib/supabaseClient";
import Card from "../../components/Card";
import { attachCurriculum, buildChanges, computeFinalNoteKpis, sameSavedNotes, visibleOpportunities, type DisplayNote, type FinalNote } from "../../lib/finalNotesModel";
import { loadFinalNotes, saveFinalNotes } from "../../lib/finalNotesRepository";
import { watchFinalNotes, notifyFinalNotesChanged } from "../../lib/finalNotesUpdates";

import { curriculumRows, assertCurriculumIdentity } from "../../lib/finalNotesPresentation";
import { finalNotesSaveIntent } from "../../lib/finalNotesSaveIntent";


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

type EstadoType = "PENDIENTE" | "APROBADO" | "AUN NO";
type SaveStatus = "idle" | "saving" | "saved" | "error";

function normText(s: string | null | undefined): string {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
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

function validAttempts(attempts: NoteAttempt[] | undefined): NoteAttempt[] {
  return [...(attempts || [])].sort((a, b) => a.attemptNumber - b.attemptNumber);
}
function estadoFromNotas(attempts: NoteAttempt[]): EstadoType {
  if (attempts.some(a => a.nota >= 2)) return "APROBADO";
  return attempts.length ? "AUN NO" : "PENDIENTE";
}
function attemptValue(attempts: NoteAttempt[], n: number): number | string {
  return attempts.find(a => a.attemptNumber === n)?.nota ?? "";
}
function visibleAttemptNumbers(attempts: NoteAttempt[]): number[] {
  return visibleOpportunities(attempts);
}

async function readMallaMaterias(carrera: string, plan: string, intensificacion: string): Promise<MallaItem[]> {
  const params = new URLSearchParams({ carrera, plan });
  if (usaIntensificacion(carrera, plan)) params.set("intensificacion", intensificacion);
  const response = await fetch(`/api/malla?${params}`, { cache: "no-store" });
  if (!response.ok) throw new Error("Malla no disponible");
  const items = prepareMallaItems(assertCurriculumIdentity(await response.json(), carrera, plan, intensificacion));
  if (!items.length) throw new Error("Malla sin materias verificables");
  return items;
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
  const [profileOwner, setProfileOwner] = useState("");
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
    setProfileOwner("");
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
      setProfileOwner(userId);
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
              setProfileOwner(userId);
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
    setCurriculum([]);
    setDraftConflict(false);

    loadedUser.current = userId;
    if (!userId || profileOwner !== userId || !profile.carrera) { setLoading(false); return; }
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
  }, [profile.carrera, profile.malla, profile.intensificacion, profileOwner, userId]);

  useEffect(() => {
    if (editingRef.current && loadedUser.current === userId) {
      setDraftConflict(true);
      setNotice("Cambió tu perfil académico. El borrador se conserva; cancelá la edición y recargá antes de guardar.");
      return;
    }
    void loadNotasFinales();
  }, [loadNotasFinales, userId]);

  useEffect(() => {
    if (!userId || profileOwner !== userId || !profile.carrera || !curriculum.length || savingAll) return;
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
  }, [userId, profileOwner, profile.carrera, isEditing, savingAll, baseline, curriculum]);

  const mainRows = useMemo(() => curriculumRows(rows, curriculum), [rows, curriculum]);
  const semestres = useMemo(() => Array.from(new Set(mainRows.map(r => r.semestre))).sort((a,b) => a-b), [mainRows]);

  const saveAllNotesToDB = async () => {
    if (!attemptsLoadComplete || draftConflict || savingAll || !userId) return;
    let submitted = false;
    try {
      const changes = buildChanges(baseline, rows, () => crypto.randomUUID());
      if (!changes.length) { setIsEditing(false); return; }
      const { reason, confirmation } = finalNotesSaveIntent(baseline, changes);
      if (confirmation && !window.confirm(confirmation)) return;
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
      <Card className="nfKpiCard">
        <div className="nfKpis">
          <div className="nfKpi">
            <div className="nfKpiValue">{notesReady ? kpis.promedio : "—"}</div>
            <div className="nfKpiLabel">Promedio General</div>
          </div>

          <div className="nfKpi">
            <div className="nfKpiValue">
              {notesReady ? `${kpis.aprobadas}/${kpis.total}` : "—"}
            </div>
            <div className="nfKpiLabel">Materias Aprobadas</div>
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

      {semestres.map((sem) => {
        const list = mainRows.filter((r) => Number(r.semestre) === sem);

        return (
          <div key={sem} className="nfSemBlock">
            <div className="nfSemHeaderRow">
              <div className="nfSemHeader">{sem}° SEMESTRE</div>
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
                                className="nfAttemptNumber"
                                key={attempt.attemptNumber}
                                style={{ gridColumn: (attempt.attemptNumber - 1) % 3 + 1, gridRow: Math.ceil(attempt.attemptNumber / 3) }}
                                title={`Oportunidad ${attempt.attemptNumber}`}
                              >
                                {attempt.nota}
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span className="muted">{r.issues.length ? "Revisión pendiente" : "Sin notas"}</span>
                        )}
                      </div>

                      <div className="nfTd">
                        <div
                          className={
                            "nfEstado " +
                            (estado === "APROBADO" ? "ok" : estado === "AUN NO" ? "bad" : "pend")
                          }
                        >
                            {estado}
                        </div>
                      </div>
                    </Fragment>
                  );
                })}
              </div>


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

        .nfAttemptsEditor {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
        }

        .nfAttemptsRead {
          display: grid;
          grid-template-columns: repeat(3, minmax(0, 1fr));
          align-items: center;
          gap: 8px 16px;
          width: 100%;
          max-width: 160px;
          margin-inline: auto;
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

        .nfAttemptNumber {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          min-width: 1ch;
          color: var(--text);
          font-weight: 900;
          font-variant-numeric: tabular-nums;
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

          .nfAttemptsEditor {
            gap: 6px;
          }

          .nfAttemptsRead {
            gap: 6px 12px;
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
