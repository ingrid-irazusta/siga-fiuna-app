import type { CycleClassInput, CycleCourseInput } from "@/lib/cyclePersistence";

export type ConfigureNewCycleInput = {
  career: string;
  curriculum: string;
  courses: readonly CycleCourseInput[];
  schedule: readonly CycleClassInput[];
  updateCareer: boolean;
  updateCurriculum: boolean;
};

export type ConfigureNewCycleResult = {
  ok: true;
  user_id: string;
  carrera: string;
  malla: string;
  profile_updated: boolean;
  deleted: {
    student_courses: number;
    student_classes: number;
    student_processes: number;
    student_exams: number;
  };
  inserted: {
    student_courses: number;
    student_classes: number;
  };
};

export async function configureNewCycle(input: ConfigureNewCycleInput): Promise<ConfigureNewCycleResult> {
  void input;
  // Never call the destructive legacy RPC, even from a stale wizard draft.
  throw new Error("Configuracion de ciclo suspendida para proteger tus evaluaciones. El archivo por ciclo requiere revision y autorizacion; no se modifico ningun dato.");
}
