# Notas Finales: implementación local y procedimiento controlado

## Alcance confirmado: Malla independiente

Notas Finales y Malla Curricular son funcionalidades independientes. No se cambia
`malla_approved_courses`, no se infieren desaprobaciones por ausencia de notas y
no se modifican correlatividades. Inicio identifica sus indicadores como calculados
con notas guardadas. Sus resultados no reemplazan las aprobaciones manuales de Malla.

La arquitectura de origen inmutable sigue siendo candidata; no se habilitó el
guardado ni se preparó una activación automática. No se ejecutó ninguna fase
contra una base conectada: las pruebas SQL usan solo PostgreSQL WASM en memoria.

## Estado y decisión pendiente

No se ejecutó ninguna fase contra Supabase ni se desplegó la aplicación.
La política de `student_notes` requiere respuesta del responsable:

1. **Origen físicamente inmutable (propuesta implementada detrás de una compuerta cerrada):**
   conservar las 12.006 filas originales y todas sus columnas; el modelo nuevo
   registra ediciones explícitas. Inicio y Notas Finales leen una misma fuente.
   `student_notes` deja de ser una proyección actualizada: sus diferencias futuras
   son deliberadas y están explicadas por el historial, nunca por borrados silenciosos.
2. **Proyección mutable del origen:** exige autorización expresa y otro protocolo
   de sincronización. NO está implementado. No se debe elegir automáticamente.

`origin_policy` empieza en `pending`. No hay script de activación: esa parte se
detuvo conforme a la instrucción de consultar decisiones de integridad.
La existencia de las tablas o la verificación de la copia NO habilita escrituras.

## Arquitectura

- `student_note_records`: una identidad UUID por fila, conservando el ID original.
  No se agrupa por nombre y no se renombra al cambiar la malla.
- `student_note_attempts`: clave `(note_id, attempt_number)`, notas 1..5; nunca
  renumera huecos ni limita oportunidades a seis. `deleted_at` registra la baja
  explícita y permite conservar el valor anterior.
- `siga_notes_private.legacy_snapshot`: copia JSONB completa del origen,
  incluidas columnas desconocidas para el frontend. No es por sí sola un respaldo
  externo recuperable. Disparadores impiden UPDATE, DELETE y TRUNCATE.
- `note_history`: estado anterior/posterior, revisión, motivo e identificador de
  solicitud. Solo escritura desde la RPC; historial inmutable para los clientes.
- `requests`: reintento idempotente; reutilizar un ID con otro payload se rechaza.
- `rollout`: copia, verificación, política, evidencia de respaldo/restauración y
  compuerta administrativa. Por defecto no permite guardar.
- `read_student_notes_v2`: devuelve todos los registros propios en una respuesta
  consistente. Una divergencia o error al verificar el archivo genera una alerta
  y cierra escrituras, pero mantiene la lectura de los datos vigentes independientes.
  Nunca sustituye una nota vigente por una nota del archivo.
- El frontend NO tiene fallback a `student_notes`, ni ante RPC inexistente ni ante
  `available:false`. No depende de una bandera del navegador. Publicarlo antes de
  verificar las estructuras dejaría Notas Finales no disponible, por diseño seguro.
- `save_student_notes_v2`: operaciones explícitas por ID, revisión esperada,
  validación estricta, bloqueo por usuario, transacción de lote e historial.
  Campo omitido significa no modificarlo. Eliminación requiere `kind: delete`.
- RLS habilitada; sin privilegios directos para clientes. RPC SECURITY DEFINER
  con `search_path=pg_catalog`, objetos calificados y comprobación de `auth.uid()`.

Los registros con materia vacía, colisiones normalizadas o notas posteriores a
una aprobación se conservan íntegros y quedan en consulta. No se ofrece un botón
de “resolver” que invente asociaciones. Resolverlos exige evidencia y autorización
individual en otra intervención, sin fusionar registros ni alterar su origen.

La malla organiza la vista, no determina qué notas sobreviven. Solo se asocia una
fila por nombre EXACTO y sin ambigüedad; el resto aparece como historial separado.
El promedio comprende todas las oportunidades activas, incluidas las históricas
pendientes; la aprobación/progreso cuenta materias de malla identificadas sin
conflicto. La interfaz informa los casos pendientes. Revisar esta convención con
el responsable académico antes de habilitar el módulo.

## Actualización, borradores y recuperación

- Inicio y Notas Finales consultan el modelo nuevo cada 15 segundos mientras la
  página está visible, al recuperar foco/conectividad y por señales locales o
  BroadcastChannel del mismo usuario. No requieren una publicación Realtime ni
  permisos directos de lectura sobre las tablas. No es actualización instantánea:
  entre dispositivos hay un intervalo normal de hasta 15 segundos más la red.
- Una consulta fallida no muestra un promedio cero como si fuera confirmado.
  Se marca la indisponibilidad; si había un borrador o última lectura, se informa
  expresamente que no es un estado vigente verificado.
- Los indicadores de Notas Finales usan `confirmedNotes`, nunca las entradas del
  borrador. Si llega otra revisión durante la edición se conserva el borrador,
  se actualizan los indicadores guardados y se bloquea guardar sobre esa versión.
  Cancelar y recargar es una acción explícita del alumno, no una fusión automática.
- `05_history_recovery.sql` agrega consulta de historial propio y recuperación
  del último cambio. Verifica continuidad de revisiones, estados enlazados, raíz
  histórica y concordancia con el estado vigente. No es una firma criptográfica
  ni sustituye un respaldo frente a un administrador que altere protecciones.
- Recuperar crea una revisión compensatoria nueva mediante la misma RPC de
  guardado: exige motivo, revisión esperada, compuerta abierta y registros sin
  excepciones. No borra entradas anteriores; un reintento es idempotente.
- No se recupera una revisión antigua encima de cambios posteriores ni se elimina
  un registro creado por restauración. Las notas de un alta pueden eliminarse de
  forma explícita. Casos históricos excepcionales siguen en lectura.
- No hay lectura/escritura nueva de `malla_approved_courses`; ningún estado de
  Notas Finales modifica las marcas o habilitaciones de Malla.

## Archivos y alcance

- `src/lib/finalNotesModel.ts`: identidad, conflictos, bloques de tres,
  diferencias explícitas y cálculo compartido de indicadores.
- `src/lib/finalNotesRepository.ts`: lectura exclusivamente v2, guardado e historial.
- `src/lib/finalNotesUpdates.ts`: actualización por señales y consultas periódicas.
- `src/app/notas-finales/page.tsx`: conserva estilos; muestra historial, evita
  notas en borradores sin nombre, confirma eliminaciones y pide motivo.
- `src/app/page.tsx`: usa el mismo lector/cálculo, incluye oportunidades 4 en
  adelante, informa problemas y refresca al recuperar foco.
- `supabase/notas-finales/`: fases manuales y consultas de lectura.
- `tests/final-notes-*.test.mjs`: PostgreSQL WASM en memoria y lógica TS.
- `package.json` / lock: PGlite de desarrollo y `npm run test:notes`.
- La migración antigua conserva su contenido, pero aborta al principio para
  impedir su ejecución accidental. **No usar `supabase db push`**: el archivo
  retirado fallará deliberadamente. No falsear el historial para sortearlo.
- `AppShell.tsx` y el aviso de mantenimiento permanecen intactos.

## Comprobaciones previas en producción (solo lectura)

Ejecutar `supabase/notas-finales/00_preflight_readonly.sql`. Guardar resultados
agregados en el acta de intervención, sin publicar identidades ni notas individuales.
Confirmar:

- Proyecto correcto, 12.006 registros, 179 usuarios; 3.885 notas de 167 usuarios,
  salvo cambios posteriores explicados. 15 nombres vacíos, 2 notas sin materia,
  19 grupos equivalentes y 3 secuencias excepcionales según el inventario conocido.
- `id` y `user_id` UUID no nulos, `id` único; materia TEXT (el vacío se admite
  exclusivamente como origen histórico), columnas nota1..nota6 enteras 1..5 o NULL.
  Si falta una columna o hay tipos distintos, detener: no adaptar por conversión silenciosa.
- No existen los objetos de la propuesta ni la RPC antigua en producción.
  Si existen, comparar definiciones antes de continuar. Las fases fallan en vez
  de reutilizar silenciosamente un destino desconocido.
- Restricciones, triggers, event triggers, permisos, RLS, funciones externas,
  tareas y versiones viejas que puedan escribir en el origen.
- Dependencias de cuenta/usuario: congelar el origen también puede impedir
  borrados en cascada. Esa consecuencia debe aprobarse antes del corte.
- Inventariar TODOS los consumidores de `student_notes`. Los conocidos en el
  repositorio están actualizados; consumidores externos no están comprobados.
- Confirmar configuración PostgREST/esquemas expuestos y propietario confiable
  de las funciones. El esquema privado no debe estar expuesto por la API.

## Respaldo y ensayo obligatorio

No se presume un respaldo existente. Antes de una instalación real:

1. Obtener y verificar un respaldo completo del esquema y datos de origen,
   incluyendo dependencias, políticas y triggers. Registrar fecha, ubicación,
   acceso autorizado y suma de comprobación sin incluir credenciales en Git.
2. Restaurarlo en un proyecto AISLADO; verificar cada fila y columnas contra el
   origen respaldado. Registrar evidencia de recuperación y tiempo requerido.
3. Ensayar las fases en el proyecto aislado. Para pruebas automatizadas usar solo
   datos sintéticos; una restauración con datos reales requiere controles de acceso
   apropiados y no debe usarse como fixture del repositorio.
4. Ensayar autenticación de dos usuarios, permisos efectivos y concurrencia real
   de dos conexiones. PGlite prueba revisiones desactualizadas y transacciones,
   pero no sustituye este ensayo de Supabase/PostgREST/Realtime.
5. Ensayar lectura y edición en navegador, temas claro/oscuro y móvil. La
   compilación TypeScript no acredita esta validación visual.

## Secuencia exacta por fases (futura intervención autorizada)

No concatenar archivos. Detenerse ante cualquier error y revisar la transacción.
Con psql usar `-X -v ON_ERROR_STOP=1` y una conexión expresamente verificada al
entorno de ENSAYO. El administrador debe proveer la conexión sin registrarla.

1. Ejecutar `00_preflight_readonly.sql` y aprobar su acta.
2. Obtener evidencia de respaldo/restauración y acordar una ventana sin escrituras
   del origen. El aviso del menú NO bloquea clientes antiguos ni accesos directos.
3. `psql -X -v ON_ERROR_STOP=1 -f supabase/notas-finales/01_structure.sql`
   crea las estructuras privadas/públicas y la lectura; guardado cerrado.
4. `psql -X -v ON_ERROR_STOP=1 -f supabase/notas-finales/02_copy.sql`
   copia todas las filas y notas, incluso los nombres vacíos. Bloquea escrituras
   al origen durante la copia. No modifica ninguna fila de `student_notes`.
5. `psql -X -v ON_ERROR_STOP=1 -f supabase/notas-finales/03_verify.sql`
   compara cada JSONB original y cada oportunidad/posición. Si el origen cambió
   entre fases, aborta: no reimportar ni sobrescribir automáticamente.
6. `psql -X -v ON_ERROR_STOP=1 -f supabase/notas-finales/verification_readonly.sql`
   exigir cero diferencias, 12.006 identidades, 3.885 oportunidades y dos notas
   sin materia. Cantidades sujetas al acta del corte, no a supuestos obsoletos.
7. `psql -X -v ON_ERROR_STOP=1 -f supabase/notas-finales/04_save_rpc.sql`
   instala el protocolo todavía cerrado. Después instalar
   `supabase/notas-finales/05_history_recovery.sql` con las mismas opciones.
   Probar que tanto guardar como recuperar devuelven mantenimiento.
8. **DETENER AQUÍ. Activación pendiente de decidir la política del origen.**
   No cambiar `origin_policy` ni `writes_enabled` por imitación de las pruebas.
   Si se aprueba origen inmutable, preparar/revisar una fase específica que:
   congele escrituras al origen (incluidas directas y cascadas), vuelva a comparar
   todas las filas bajo bloqueo, registre evidencia de respaldo/restauración,
   instale un trigger ALWAYS llamado `student_notes_frozen_after_cutover` usando
   `siga_notes_private.reject_mutation()` para INSERT/UPDATE/DELETE/TRUNCATE y
   solo entonces habilite la compuerta. La RPC exige esa protección además de
   la compuerta; activar una bandera sola no es suficiente.
9. La publicación del frontend y la activación requieren otra autorización.
   Verificar ambas pantallas en lectura antes de habilitar edición.
10. No retirar el aviso de mantenimiento en esta intervención.

El bloque 8 NO es un script aprobado. Si se elige proyección mutable, reabrir el
diseño de sincronización y sus pruebas; no ejecutar la rama inmutable.

## Reversión sin pérdida

La primera respuesta a un fallo es cerrar `writes_enabled` mediante intervención
administrativa autorizada y mantener lectura v2 si hubo guardados. La compuerta
se bloquea en las transacciones de guardado para coordinar la pausa.

Antes de aceptar escrituras: puede mantenerse el frontend anterior en lectura,
sin eliminar las estructuras nuevas. Si hay divergencias, conservar ambas copias.

Después de aceptar escrituras: NO volver a mostrar `student_notes` como estado
vigente, pues ocultaría correcciones, altas y bajas explícitas. Conservar lectura
v2, historial y solicitudes; reparar hacia adelante. Una reversión completa requiere
restauración aislada y reconciliación de cada evento posterior al respaldo.
No se incluye un rollback destructivo ni DROP/TRUNCATE/DELETE de tablas.

## Pruebas y límites

Resultado local de esta intervención: 23 pruebas automatizadas aprobadas,
TypeScript y ESLint de los archivos nuevos y de Notas Finales sin errores.
Build de producción de Next.js aprobado. La advertencia existente sobre dos
lockfiles/raíz de Turbopack permanece; no se modificó configuración ajena al módulo.
No se ejecutaron pruebas de escritura contra Supabase ni pruebas visuales autenticadas.
ESLint de Inicio conserva errores previos de `any` en exámenes/aulas y advertencias
ajenas a Notas Finales; no se modifican esas funcionalidades en esta reparación.

`npm run test:notes` ejecuta PostgreSQL real compilado a WASM en memoria, sin
credenciales, variables de conexión ni datos personales. Cubre copia, metadatos,
vacíos con/sin notas, nombres equivalentes, secuencias históricas, huecos, más de
seis oportunidades, altas/correcciones/bajas explícitas, optativas, usuarios,
versiones desactualizadas, reintentos, payloads inválidos, rollback y compuerta.
`npx tsc --noEmit --incremental false` verifica tipos; no es una prueba integral.

Pendientes: decisión sobre el origen, evidencia de respaldo/restauración,
inventario completo de dependencias reales, pruebas de concurrencia multi-conexión,
verificación visual/autenticada y aprobación académica de indicadores ambiguos.
No hay procedimiento automático para identificar, fusionar o corregir excepciones.

Referencias técnicas consultadas: PostgreSQL CREATE FUNCTION (seguridad definer y
privilegios), https://www.postgresql.org/docs/current/sql-createfunction.html;
PGlite (PostgreSQL WASM local), https://pglite.dev/docs/.
