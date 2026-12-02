# Diseño candidato: convivencia de módulos, retiro y ciclos

Solo preparación local. No es una migración ni una autorización para activar.
No modifica filas originales, duplicados de los ocho alumnos, Malla o Notas Finales.

## Protección sin interrumpir Horario

El archivo `02_legacy_write_cutoff.sql` NO es una secuencia de instalación aprobada:
revoca `student_classes`, que Horario aún necesita para altas, cambios y bajas.
La RPC actual también exige ese corte. No habilitarla parcialmente cambiando una
bandera: primero separar contratos y verificar todos los consumidores.

| Recurso | Escritores encontrados | Transición requerida |
|---|---|---|
| student_courses | CourseManager; ciclo antiguo | RPC de parches/retiro con control de versión |
| student_processes | Proceso; ciclo antiguo | RPC de una fila; historial; no reemplazos globales |
| student_classes | Horario; selección de CourseManager; ciclo antiguo | RPC compartida de alta, edición y retiro por ID |
| student_exams | Evaluaciones; ciclo antiguo | Sustituir reemplazo global antes de incorporarlo al archivo por ciclo |
| user_profiles | Inicio; ciclo antiguo | Preservar edición de perfil; separar activación del ciclo |
| aulas_cache | sincronizador de distribución | No revocar sus permisos ni cambiar su actualización |

Orden propuesto:
1. Inventariar permisos reales, columnas, triggers, RPC, jobs, vistas y clientes.
2. Separar permisos/compuertas de cursos/procesos y de clases. El futuro escritor
   de cursos/procesos no debe exigir revocar clases para editar una ponderación.
   No permitir que una solicitud mezcle módulos con compuertas distintas.
3. Adaptar Horario a la misma RPC de clases que CourseManager, conservando UX:
   editar por ID, revisión esperada, reintentos, historial y retiro recuperable.
   Verificar edición de profesor/aula, movimiento de día/hora, sección y Realtime.
   El enriquecimiento desde la distribución sigue siendo lectura y nunca recrea
   clases retiradas. No confundir dos encuentros legítimos con un duplicado.
4. Preparar primero lectura compatible y RPC cerradas. Probar frontend y backend
   en entorno aislado. Solo después autorizar despliegue coordinado y corte por módulo.
5. Revocar únicamente los escritores inseguros del módulo ya migrado. Revalidar
   concesiones por columna, roles heredados y funciones SECURITY DEFINER.
6. Clientes viejos reciben una actualización requerida, sin ejecutar borrados.
   No es posible distinguir dos pantallas que usan el mismo rol `authenticated`
   mediante un REVOKE de tabla. No prometer cero impacto para pestañas antiguas:
   acordar transición/recarga, preservación del borrador y observabilidad.

No mantener dos escritores sin coordinación sobre una misma tabla. Mientras
Horario siga usando DML directo, no se acredita exclusión mutua con el bloqueo
advisory de la RPC. El SQL 02 se conserva como propuesta anterior, no se ejecuta.
No se amplían revocaciones a student_exams, user_profiles, aulas_cache o Notas.

## Retiro seguro de una materia

El retiro se aplica a una inscripción identificada por UUID, no a su nombre.
Modelo aditivo propuesto (nombres candidatos, NO objetos confirmados de Supabase):

- `academic_enrollments`: ID, propietario, ciclo nullable, course_source_id único,
  estado activo/retirado, revisión. Una fila por origen, incluso duplicados.
- `academic_record_links`: relación explícita con procesos/clases/exámenes por
  sus IDs; procedencia de la asociación y estado confirmado/ambiguo/sin resolver.
- `academic_lifecycle_events`: append-only, actor, motivo, request_id, fecha,
  estado previo/posterior y manifiesto exacto de IDs afectados.

Los originales no se borran, no cambian de ID y no se normalizan al retirarlos.
`course_source_id` es nullable y solo identifica la vinculación al registro legado.
Una inscripción de un ciclo nuevo obtiene otra identidad, sus propios metadatos y,
si corresponde, una referencia explícita a la inscripción anterior; no se cambia
el ciclo de la inscripción vieja ni se reutiliza su historial para otro cursado.
No usar cascadas de borrado ni referencias por texto. No instalar unicidad de
nombre sobre las filas históricas ni elegir automáticamente un duplicado ganador.

Contrato futuro `retire_enrollment(id, expected_revision, request_id, reason)`:
1. Verificar propietario, carga válida y revisión; bloquear la inscripción y ciclo
   en orden fijo. Reintentos del mismo payload devuelven el mismo resultado.
2. Mostrar vista previa: materia exacta e IDs de registros vinculados, más las
   asociaciones pendientes. No incluir datos por simple coincidencia de nombre.
3. Transacción que cambia solo el estado de la inscripción y añade el evento.
   No modificar process_data ni eliminar clases/exámenes. Los vínculos ambiguos
   permanecen visibles como pendientes; no se ocultan por inferencia.
4. Inicio deja de contar esa inscripción como materia en curso. Proceso conserva
   sus evaluaciones en una sección de retiradas/archivo; Horario y Evaluaciones
   consultan una vista activa y ofrecen el archivo de registros vinculados.
   Este filtrado requiere adaptar todos los lectores antes de habilitar retiro.
5. Restaurar cambia el estado con otra revisión compensatoria. Si existen
   conflictos de horario o un ciclo cerrado, mostrar alternativas y bloquear la
   aplicación automática; nunca borrar la versión actual para volver al pasado.

Corregir evaluaciones de una retirada exige una acción explícita y auditada; no
convertir retiro en desaprobación ni alterar aprobaciones manuales de Malla.
Archivar o retirar no debe invalidar el guardado de un borrador silenciosamente:
la revisión del ciclo/inscripción también forma parte de la condición de escritura.

## Archivo por ciclo

Modelo aditivo propuesto:
- `academic_cycles`: propietario, etiqueta académica, estado borrador/activo/cerrado,
  revisión y fechas. Un ciclo activo por usuario, después de resolver el esquema real.
- Registros anteriores sin procedencia fiable quedan en un conjunto legado de
  ciclo desconocido. No asignarles el ciclo actual basándose en última conexión,
  fecha de actualización o last_configured_cycle; esas señales no prueban pertenencia.
- Snapshots completos de filas originales y manifiestos de relaciones al cierre,
  con comparación de contenido, además de eventos posteriores. Esto es archivo,
  no respaldo recuperable externo ni protección absoluta frente al administrador.

`preview_cycle_transition` (solo lectura) devuelve IDs, revisiones y un resumen
verificable. `activate_cycle` verifica otra vez esas revisiones dentro de una única
transacción, cierra el anterior, añade snapshots/eventos y crea inscripciones del
nuevo ciclo. Nada de DELETE, TRUNCATE ni reemplazo global. Copiar una plantilla
de evaluación es opcional y explícito; nunca arrastra ni pone a cero puntajes
anteriores. Crear un ciclo no equivale a restaurar o reutilizar el anterior.

La lectura activa se decide por pertenencia/estado, no eliminando datos. Las
pantallas de archivo muestran ciclo, estado y procedencia; el legado ambiguo sigue
consultable. Un fallo de carga del ciclo nunca muestra uno anterior como actual.

Concurrencia obligatoria: cierre de ciclo vs guardado de proceso; retiro vs edición
de materia; restauración vs nueva inscripción; doble activación; cliente antiguo
intentando configurar ciclo. Una operación gana y la otra debe recibir conflicto,
o ambas se serializan cuando no afectan el mismo estado. No aceptar borradores
de una revisión cerrada como si pertenecieran al ciclo nuevo.

Matriz de pruebas pendiente para esos contratos (no ejecutable hasta implementarlos):

| Sesión A | Sesión B | Resultado obligatorio |
|---|---|---|
| Retira inscripción revisión N | Guarda evaluación con inscripción N | Uno confirma; otro recibe conflicto; se conserva el borrador |
| Cierra ciclo revisión N | Guarda evaluación del mismo ciclo N | No aceptar escritura fuera del manifiesto archivado |
| Activa ciclo nuevo | Activa otro con el mismo ciclo previo | Solo un ciclo activo; segundo conflicto, sin duplicación |
| Restaura retirada | Retira/restaura la misma revisión | Evento único o conflicto; nunca sobrescribir historial |
| Reintenta retiro tras perder respuesta | Misma request_id y payload | Mismo resultado sin duplicar eventos |
| Falla último paso de cierre | Otra conexión consulta estado | Todo anterior o todo nuevo; nunca archivo incompleto |

Estas pruebas se añadirán al ensayo de conexiones independientes una vez aprobados
los contratos. El ensayo preparado ahora comprueba únicamente el escritor candidato
existente, no certifica anticipadamente el archivo o retiro que aquí se diseña.

## Verificación y autorización antes de implementar/activar

Ejecutar `03_schema_diagnostics_numbered.sql` por bloques. Revisar resultados sin
publicar identidades ni notas. Comprobar respaldo/restauración aislada, inventario
de los ocho casos sin alterarlos y asociaciones históricas. Acordar qué significa
retirar, restaurar, corregir un ciclo cerrado y consultar el legado.

Los contratos anteriores aún NO están implementados como RPC ni habilitados.
Los botones de retiro/ciclo permanecen bloqueados. Implementar después de aprobar
el modelo y comprobar el esquema real, sin tocar el almacenamiento de Notas Finales.
