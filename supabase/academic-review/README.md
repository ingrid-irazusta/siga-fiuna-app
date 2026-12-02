# Persistencia académica: propuesta local para revisión

## Estado temporal autorizado: recuperar visualización sin RPC nuevas

Esta sección prevalece sobre las descripciones anteriores de bloqueo de ciclo y
lectura exclusiva por RPC que se conservan abajo como diseño candidato.

- Inicio consulta `student_notes` mediante `originalAcademicRead.ts`, manteniendo
  las seis oportunidades y el cálculo compartido de indicadores. El lector v2 de
  Notas Finales y sus escrituras pendientes no se modificaron.
- CourseManager consulta `student_courses`; Proceso consulta además
  `student_processes`, conserva ambas formas de identificador y registros sin
  asociación actual. Ninguna consulta deduplica o escribe datos.
- Se usa el cliente autenticado normal, filtro user_id y RLS, con comprobación de
  usuario antes/después, paginación y errores explícitos. No se usa service_role.
  Una lectura fallida o parcial no produce indicadores cero ni una lista vacía
  exitosa. Las lecturas paginadas no constituyen una transacción multitabla;
  cambios concurrentes requieren volver a consultar.
- El snapshot temporal siempre devuelve writable=false. La edición ordinaria de
  materias y Proceso permanece bloqueada. No hay retorno automático a tablas al
  fallar una RPC: este es un modo temporal explícito, previo a instalar el modelo.
- Por instrucción expresa, Nuevo Ciclo vuelve al cliente original del commit
  8b48430 y se retira su suspensión adicional en el asistente. Conserva los controles
  originales, incluida la condición de mantenimiento. Su RPC antigua mantiene el
  riesgo destructivo auditado: no se ejecutó, no se modificó y no se certifica segura.
- Horario, Exámenes y Malla no se modifican. Las restricciones del frontend no
  revocan permisos a clientes antiguos; no hubo cambios de permisos en producción.

Antes de activar el modelo nuevo, retirar explícitamente esta lectura temporal
de Inicio y de academicPersistence y verificar todas las pantallas en el mismo
corte. No publicar esta variante sobre un modelo nuevo ya activo: mostraría el
origen anterior como vigente. La existencia de una RPC por sí sola no cambia modo.

Pruebas: `node --test tests/original-readonly.test.mjs tests/academic-safety.test.mjs tests/final-notes-model.test.mjs`.
Incluyen errores de lectura, sesión modificada, más de 500 filas, duplicados,
ambas formas de ID histórico y conservación del protocolo v2 pendiente.

Nada de este directorio fue ejecutado en Supabase. Está fuera de `migrations`:
no instalar con `db push`, no concatenar con las fases de Notas Finales.
No hay script que habilite el guardado. La compuerta empieza cerrada.

## Revisión posterior: no interrumpir otros módulos

La siguiente etapa está descrita en `04_retirement_and_cycles_design.md`.
**No ejecutar `02_legacy_write_cutoff.sql` como corte general:** Horario todavía
necesita sus escrituras directas. Primero separar compuertas por módulo y adaptar
todos los escritores de clases. El archivo se conserva para revisar la propuesta
anterior y reproducir sus restricciones únicamente en pruebas aisladas.

`03_schema_diagnostics_numbered.sql` contiene diez bloques de solo lectura,
numerados para ejecutar manualmente. Los bloques de datos requieren confirmar
antes las columnas reales; no exponen identidades ni calificaciones individuales.

`tests/academic-independent-connections.py` prepara seis escenarios con backends
PostgreSQL independientes y barreras comprobadas mediante `pg_stat_activity`:
alta repetida, edición desactualizada, reintento idéntico, rollback, desconexión
antes del commit y clases concurrentes. Verifica además ocho propietarios ficticios
con duplicados intactos y evidencia que el corte anterior bloquearía Horario viejo.
No fue ejecutado: Docker/PostgreSQL no están disponibles en este entorno.
Se verificó la sintaxis Python y la ayuda del comando, sin abrir conexiones.

Requiere Docker y una imagen `postgres:17` ya disponible; no descarga imágenes.
Ejecución futura local: `python tests/academic-independent-connections.py --run-local`.
No acepta DSN ni .env, no publica puertos, no monta carpetas del host y crea su propia
base efímera con red deshabilitada. Los scripts SQL se instalan solo en ese
contenedor; lo elimina al finalizar tras comprobar su propiedad. No usar este
ensayo como autorización de migración ni como validación de ciclos todavía no
implementados. Confirmar los resultados en PostgreSQL antes de cualquier activación.

## Cambios locales

- CourseManager carga su propio snapshot verificado; una respuesta fallida no se
  convierte en lista vacía editable. Las actualizaciones del padre no pisan su borrador.
- Guarda solo filas nuevas o modificadas, con ID estable y snapshot esperado.
  No elimina materias existentes, clases por nombre ni procesos asociados.
- Proceso consulta también registros fuera de la lista actual. Mantiene IDs con
  `|` y `-`, campos desconocidos y filas con identidades duplicadas independientes.
  Los formatos no convertibles o asociaciones ambiguas permanecen en lectura.
- Guardar un proceso envía solo esa fila. El SQL verifica que únicamente cambió
  `rows`: no reescribe el nombre, ID lógico ni otros campos históricos del JSON.
- Un request_id identifica el payload exacto. Si se pierde la respuesta, el
  reintento confirma el resultado existente en vez de repetir la operación.
  Durante esa incertidumbre se conserva el borrador y no se permiten nuevas
  modificaciones sobre la solicitud. Un conflicto requiere recargar, sin fusión.
- Cada cambio añade una entrada privada con estados completos anterior/posterior.
  No hay interfaz de restauración ni recuperación automática implementada aquí.
  El historial no sustituye un respaldo externo ni una restauración comprobada.
- El cambio de ciclo está suspendido tanto en la interfaz como en su función TS.
  No se llama a la RPC destructiva. No se implementa un nuevo ciclo que borre,
  reinserte o archive silenciosamente evaluaciones. Reabrirlo requiere aprobar un
  modelo de ciclos con identidad propia, archivo consultable y retorno seguro.

## SQL propuesto

`00_preflight_readonly.sql` inventaría el esquema real. Antes de autorizar:

1. Confirmar que `id` es UUID y clave primaria en las tres tablas, `user_id` UUID,
   materias TEXT, semestre TEXT, tipos TEXT[], process_data JSONB, updated_at
   timestamptz, day_id entero y horas TIME. Confirmar columnas obligatorias y
   defaults adicionales. Los fixtures sintéticos NO demuestran el esquema real.
2. Revisar todos los triggers, cascadas, funciones SECURITY DEFINER, concesiones
   por columna, roles heredados, clientes viejos, tareas y escritores privilegiados.
3. Registrar el inventario agregado y preservar una copia recuperable de los datos;
   comprobar restauración en un entorno aislado. No deduplicar los ocho usuarios.
4. Verificar que los nuevos nombres de esquema/RPC no existen. La instalación
   falla si existen: no usa CREATE OR REPLACE para sobrescribir trabajo ajeno.

`01_safe_persistence.sql` crea RPC de lectura/guardado, compuerta cerrada,
idempotencia y auditoría inmutable para clientes. No copia ni modifica filas
existentes. Usa transacciones, bloqueo por usuario y comparación completa de la
fila esperada. Las oportunidades de Notas Finales y Malla no se consultan ni escriben.

`02_legacy_write_cutoff.sql` es una PROPUESTA SEPARADA que revoca escrituras
directas y ejecución del ciclo viejo. No modifica datos ni habilita la compuerta.
También impide la edición manual de Horario que todavía usa escrituras directas:
ese impacto debe aceptarse como contención temporal o migrarse antes de activar.
Las concesiones por columna requieren revisión adicional: la RPC falla cerrada
si aún existen. Inventariar funciones alternativas: revocar tablas no revoca
automáticamente otros SECURITY DEFINER. Las claves service_role/administradores
no quedan protegidas por este corte y necesitan control operativo.

No publicar el frontend antes de instalar/verificar la lectura: no tiene retorno
al protocolo inseguro y mostrará carga bloqueada si falta la RPC.
No habilitar la compuerta hasta autorizar expresamente el corte, revisar seguridad
de funciones/esquemas y probar en un proyecto aislado. El corte y la activación
deben coordinarse sin una ventana para clientes viejos.

## Validación sintética

Ejecutar `node --test tests/academic-safety.test.mjs` desde la raíz del proyecto.
No carga .env, no usa credenciales ni conexiones externas. Utiliza PGlite en memoria
y mocks de transporte para fallo de carga y pérdida de respuesta posterior al commit.
Prueba compatibilidad, parches por fila, rollback, propietarios, permisos, ocho
usuarios ficticios con duplicados intactos, idempotencia y solicitudes solapadas.

Límite: PGlite procesa esas solicitudes en una sola instancia. No acredita
contención real entre backends PostgreSQL independientes ni el transporte de
Supabase/PostgREST. Antes de activar, probar dos conexiones y dos navegadores:
alta simultánea del mismo nombre, ediciones de la misma revisión, respuesta
perdida, corte de red, cierre de sesión y ciclo iniciado desde un cliente antiguo.
Probar recuperación aislada de eventos y todos los formatos históricos reales.

## Decisiones pendientes

- Autorización de instalación, corte de escritores antiguos y activación/despliegue.
- Política de archivo por ciclo y de retiro de materias, sin eliminación física.
- Tratamiento individual de duplicados o formatos ambiguos, nunca automático.
- Recuperación auditada mediante eventos compensatorios, con aprobación del dueño
  de los datos y verificación del estado vigente antes de restaurar.
