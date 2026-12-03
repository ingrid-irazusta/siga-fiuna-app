import type { SafeProcessItem } from "@/lib/processCompatibility";

const labels: Record<string, string> = {
  rows: "Evaluaciones", children: "Subinstancias", scores: "Puntajes históricos",
  mins: "Mínimos históricos (unidad pendiente de verificar)", peso: "Ponderación",
  min: "Mínimo (%)", pct: "Realizado (%)", label: "Nombre", rid: "Identificador de instancia",
};

// Display every persisted field, including unknown ones. No numeric coercion/defaults.
function Fields({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span>Sin dato</span>;
  if (typeof value !== "object") return <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{value === "" ? "Texto vacío" : String(value)}</span>;
  const entries = Object.entries(value);
  if (!entries.length) return <span>Sin elementos registrados</span>;
  return <dl style={{ margin: "8px 0", paddingLeft: 16, borderLeft: "2px solid var(--border)" }}>
    {entries.map(([key, child]) => <div key={key} style={{ marginBottom: 8 }}>
      <dt style={{ fontWeight: 700 }}>{Array.isArray(value) ? `Instancia ${Number(key) + 1}` : labels[key] ?? key}</dt>
      <dd style={{ marginLeft: 12 }}><Fields value={child} /></dd>
    </div>)}
  </dl>;
}

export default function HistoricalProcessRead({ item }: { item: SafeProcessItem }) {
  return <section aria-label={`Lectura histórica de ${item.nombre}`} style={{ padding: 16, border: "1px solid var(--border)", borderRadius: 14 }}>
    <h2>{item.nombre}</h2>
    <p role="status">Hay datos guardados cuya interpretación está incompleta. Total, mínimos y habilitaciones: no determinables. No equivalen a cero.</p>
    <p>Se muestran los valores originales, incluidas las subinstancias. No se estiman ponderaciones ni se convierten puntajes sin conocer su escala. Edición y simulación bloqueadas.</p>
    {item.warning && <p>{item.warning}</p>}
    <Fields value={item.historicalData} />
  </section>;
}
