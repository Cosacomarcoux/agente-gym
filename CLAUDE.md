# Agente Gym — Bot de WhatsApp de Hockey Vivo

Bot conversacional de WhatsApp para el gimnasio de hockey. Atiende a los alumnos
(reservas, pagos, consultas) y le sirve de secretario a "Cosaco" (Roberto, el
dueño). Es hoy el **operador principal** del gimnasio.

## Arquitectura

- **Node.js monolito**: todo en `index.js`. Al importarse arranca Express, Twilio,
  Anthropic y Pool de Postgres + cron. NO tiene exports (no se puede importar
  parcialmente sin efectos secundarios).
- **`guards.js`**: lógica pura y testeable extraída de `index.js` (detección de
  pagos, montos, teléfonos, comandos). SIEMPRE que toques esa lógica, hacelo acá,
  no dupliques regex en `index.js`.
- **`test/guards.test.js`**: 15+ tests con el runner nativo (`npm test` = `node --test`).
  Corré los tests antes de cada push.
- **Canales**: WhatsApp vía Twilio (API oficial — NO migrar a Baileys/no-oficial,
  sube riesgo de ban). LLM: Anthropic (Claude).
- **DB**: Postgres (Railway). Tablas: conversaciones, actividad, telefono_cliente,
  pagos_pendientes, suspensiones_pendientes, registros_pendientes,
  conversaciones_pausadas.
- **API del gimnasio**: `GYM_API` = sistema hockeyvivo-sistema. El bot opera vía
  esa API con login (rol bot). Token se refresca solo (cron cada 12 h + reintento
  ante 401) — fix crítico: antes se logueaba una vez y moría al vencer el token.

## Reglas críticas — pagos (acá estuvieron los peores bugs)

1. **NUNCA inventar pagos.** `consultar_pago_a_cosaco` exige `texto_cliente` (la
   frase textual del cliente) y `guards.suenaAPago()` la valida. Frases como "no
   voy", "gracias", "quiero pausar" NO son pagos. Nunca sacar el monto del precio
   del plan.
2. **Nunca pagos de $0.** Si no hay monto, el bot pregunta el monto; no encola.
3. **Confirmación de a uno.** "pendientes"/"confirmar" arranca un flujo
   determinístico (`mostrarSiguientePendiente` + SÍ/NO). La IA NO confirma pagos
   y tiene prohibido decir que confirmó.
4. **No perder plata.** Al confirmar (SÍ), se REGISTRA primero en el sistema y
   solo si sale bien se borra el pendiente. Si falla, queda en cola. (Antes se
   borraba antes de registrar → se perdían pagos.)
5. **Promesa de pago futuro** ("te pago el viernes") → solo aviso a Cosaco, no encola.
6. **Modelos simples de pago** (determinísticos, sin IA; helpers `pedirMontoConSugerencia`,
   `encolarPagoCliente`, `manejarPagosPorTerceros` en `index.js`):
   - M1 "ya pagué"/comprobante de jugadora identificada → se le PROPONE el monto de su
     plan ("¿Pagaste $35.000? SÍ o el monto"). Solo se encola si responde SÍ (y después
     Cosaco confirma igual). Es la única excepción a "nunca sacar el monto del plan".
   - M2 "Pagué 35000 transferencia" → una línea.
   - M3 "Pagué 35000 por Emilia Medina [y 35000 por Sol Medina]" → pago por otra(s).
   - M4 (Cosaco) "Pago Clara Marcoux 35000 efectivo" o lista por renglón ("... beca 50").
     El monto se registra TAL CUAL está escrito (la beca solo se anota).

## Vencimientos: cobro por día (desde enero 2027)

- Ya NO hay 3 fechas fijas (5, 15, 25). Cada jugadora vence a un mes del día que
  arranca su período; la renovación arranca el día que paga (hora AR). Si ese día no
  existe (29, 30, 31), vence el último día del mes. Lógica pura en `vencimientos.js`
  (tests en `test/vencimientos.test.js`), misma regla que `backend/vencimientos.py`
  del sistema.
- Avisos: UN cron diario 10 h AR (`runAvisosVencimiento`) en vez de 9 crons por fecha.
  Recordatorio 3 días antes (`recordatorio`), aviso el día del vencimiento (`vence_hoy`)
  y a los 5 días aviso de que se va a suspender + SÍ/NO a Cosaco (`suspension`). Ya no
  hay aviso de mora aparte. Sin plantilla de botones cargada, `vence_hoy` usa la vieja
  del recordatorio y los otros dos no le escriben a la jugadora. Cada aviso sale una sola vez por vencimiento: tabla
  `avisos_vencimiento (cliente_id, tipo, vencimiento)`, se anota ANTES de enviar.
- Fechas "de hoy" siempre con `vencLib.hoyAR()`, nunca `toISOString()` (UTC: después
  de las 21 h AR da el día siguiente).

## Lista de seguimiento (alumnos nuevos/reactivados que todavía no pagaron)

- Cron 10 h AR lun–vie `revisarAsistenciasSeguimiento`: lee `GET /seguimiento` y
  `GET /asistencias/{id}`; cada asistencia nueva (últimos 3 días, posterior a `desde`) se procesa
  una sola vez (tabla `seguimiento_asist_vistas`).
  - Presente → plantilla de seguimiento (con el cobro).
  - Ausente → "¿querés mantener tu turno?" (tabla `consulta_ausencia`). "No" → suspender
    (el sistema la saca de todos los turnos) y avisarle. "Sí" → solo se le guarda el turno;
    NO se reinicia nada (sigue su conteo original de 3 semanas). En la prueba se puede
    faltar UNA vez: a la segunda falta (tabla `seguimiento_faltas`, por `desde`) se le
    saca el turno sin preguntar (`manejarFaltaSeguimiento`), se le avisa por la
    plantilla general y se le avisa a Cosaco.
- Mismo cron (10 h, antes) `suspenderSeguimientoVencido`: NADIE sale de seguimiento por días.
  Con más de 3 semanas (21 días) sin pagar → SÍ/NO a Cosaco; si dice NO, se re-pregunta
  a los 7 días (tabla `seguimiento_aviso_susp`).
- Variables de plantilla SIEMPRE en una sola línea (los `\n` dan "Content Variables
  parameter is invalid" y el mensaje no sale). Usar `avisarCosaco()` para avisos.

## Otras reglas

- **Duplicados de clientes**: al volver un ex-alumno, se reutiliza su ficha
  (búsqueda por teléfono incluida). No crear cliente nuevo si el teléfono ya existe.
- **Autorización de 3er turno**: guarda TODOS los turnos pedidos y los asigna al
  confirmar (antes cargaba solo uno).
- **Cambios de turno todo o nada** (`turnos.js`, tests en `test/turnos.test.js`):
  primero se asignan los nuevos; si alguno falla se deshacen los que entraron y el
  turno viejo NO se toca. Solo si entraron todos se quita el viejo. Lo usan
  `gestionar_turnos_cliente`, `registrar_cliente_y_asignar_turno` y la autorización
  del 3er turno. Antes se quitaba primero y la jugadora podía quedar sin turno.
- **Estados que esperan a Cosaco** (`tercerTurnoPendiente`, `seleccionPagoPendiente`,
  `cobrosPendientesDatos`) son `MapaPersistente`: sobreviven un reinicio del bot.
- **`notificar_cosaco`**: obligatoria antes de decirle al cliente "el equipo se
  contacta". Regla de oro en el SYSTEM_PROMPT.
- **Mensajes de Cosaco a un cliente** (`enviar_mensaje_cliente` tipo `general`):
  van como TEXTO LIBRE, no como template (el template fijo pisaba el mensaje real).

## Quién les responde a las jugadoras (desde enero 2027)

- La IA YA NO conversa sola con las jugadoras (las clientas no le contestaban al saber
  que era un bot y lo que explicaban se interpretaba mal). Lo que escriben a mano queda
  **"para responder"** en el panel (tabla `atencion_pendiente`) con una **respuesta
  sugerida** por la IA (`generarBorrador`, sin tools), y se avisa al equipo con
  `avisarEquipo()` (máx. 1 aviso cada 30 min por conversación). La persona la revisa y
  la manda; al enviar desde el panel sale de "para responder". "Gracias"/"ok" no se
  marcan (`guards.esSoloAgradecimiento`).
- Siguen solos (determinísticos): pagos (4 modelos), inscripción desde /cupos, ausencia
  SÍ/NO, baja, promesa de pago. El modo secretario de Cosaco sigue con IA.
- `IA_RESPONDE_CLIENTES=true` vuelve al modo anterior (la IA les contesta).
- **Avisos con botones** (`botones.js`, tests en `test/botones.test.js`): recordatorio,
  vence_hoy, suspensión, seguimiento y ausencia usan plantillas quick-reply si su SID está en
  `TEMPLATE_*_BOTONES`; si no, la plantilla vieja. El botón llega como `ButtonPayload`
  (id) y se maneja en `manejarBoton` antes que todo. Textos para crearlas en Twilio:
  `PLANTILLAS_BOTONES.md` (si cambiás un texto en botones.js, regenerá ese archivo y
  hay que volver a aprobar la plantilla en Meta).

## Precios, turnos y planes: salen del sistema (desde enero 2027)

- Nada de precios ni horarios escritos a mano en los prompts. `datosGimnasio()` lee
  `GET /config/precios` y `GET /turnos` (caché 10 min) y `contexto.js` arma el texto
  "DATOS DEL GIMNASIO" que va al SYSTEM_PROMPT y a `generarBorrador` (tests en
  `test/contexto.test.js`). Si Roberto cambia un precio en Configuración, el bot lo toma solo.
- Planes que se ofrecen (reglas de Cosaco): con turnos de cancha activos (temporada de
  enero) 2 o 3 días por semana, al menos 1 de cancha, y el 3er día no pide autorización;
  el resto del año 1 o 2 veces, el 3ro con autorización (`evaluarCantidadTurnos`,
  `maxSinAutorizacion`).

## Panel de conversaciones (`/panel`)

Bandeja tipo WhatsApp servida como template string dentro de `index.js`.
⚠️ **CUIDADO con el escape**: el JS del panel vive dentro de un template literal.
Un `\n` literal en un string se convierte en salto de línea real y ROMPE el panel
(ya pasó). Al editar, verificar evaluando el template como lo hace el server.
Features: pendientes de responder, "tomar el control" (pausa el bot por conversación),
auto-actualización cada 8 s, ver comprobantes (proxy `/panel/media/:id` con
validación anti-SSRF: solo hosts twilio.com).

## Variables de entorno (Railway)

`ANTHROPIC_API_KEY`, `TWILIO_*`, `DATABASE_URL`, `GYM_USER`/`GYM_PASS`,
`COSACO_WHATSAPP`, `BOT_ESCRITURA` (borrar/=1 para que el bot opere),
`TEMPLATE_*` (SIDs de plantillas de WhatsApp aprobadas; `TEMPLATE_*_BOTONES` las de
botones), `IA_RESPONDE_CLIENTES` (solo para volver a que la IA les conteste).

## Antes de deployar

Correr `npm test` (deben pasar todos) y, si tocaste el panel, verificar que el
`<script>` del template evaluado sea JS válido.
