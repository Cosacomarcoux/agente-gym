# Plantillas con botones para crear en Twilio

En Twilio: Messaging > Content Template Builder > Create new > Content type **Quick reply**, idioma Spanish, categoría **Utility**. Copiá el texto y los botones tal cual (el ID de cada botón es el que va entre paréntesis). Cuando Meta la apruebe, copiá su SID (empieza con HX) en la variable de Railway que dice cada una.

Para probar una ya cargada sin escribirle a ninguna jugadora: /test-jobs?job=botones-<tipo> (te llega solo a vos).

## 3 días antes del vencimiento

Nombre sugerido: `hv_recordatorio_botones`  
Variable de Railway: `TEMPLATE_RECORDATORIO_BOTONES`

Texto:

> Hola {{1}}! 👋 Tu mes en Hockey Vivo está por vencer. Podés transferir al alias hockeyvivo o pagar en efectivo en el gimnasio. Cuando lo hagas, tocá "Ya pagué" y lo anotamos 🏑

Ejemplo de las variables: {{1}} = Clara

Botones:
- Ya pagué (pague)
- Pago en unos días (pago_luego)
- Hablar con el profe (hablar)

## El día del vencimiento

Nombre sugerido: `hv_vence_hoy_botones`  
Variable de Railway: `TEMPLATE_VENCE_HOY_BOTONES`

Texto:

> Hola {{1}}! 👋 Hoy vence tu mes en Hockey Vivo. Podés transferir al alias hockeyvivo o pagar en efectivo en el gimnasio. Cuando lo hagas, tocá "Ya pagué" y lo anotamos 🏑

Ejemplo de las variables: {{1}} = Clara

Botones:
- Ya pagué (pague)
- Pago en unos días (pago_luego)
- Hablar con el profe (hablar)

## 5 días después del vencimiento (aviso de suspensión)

Nombre sugerido: `hv_suspension_botones`  
Variable de Railway: `TEMPLATE_SUSPENSION_BOTONES`

Texto:

> Hola {{1}}! 👋 Tu mes en Hockey Vivo venció hace 5 días y todavía no nos figura el pago. Si no lo registramos, vamos a tener que suspender tu lugar en los turnos. Si ya pagaste, tocá "Ya pagué". Si necesitás unos días o querés hablarlo, avisanos con un toque 🏑

Ejemplo de las variables: {{1}} = Clara

Botones:
- Ya pagué (pague)
- Pago en unos días (pago_luego)
- Dejar mi lugar libre (dejar_lugar)

## Alumna nueva que vino a entrenar

Nombre sugerido: `hv_seguimiento_botones`  
Variable de Railway: `TEMPLATE_SEGUIMIENTO_BOTONES`

Texto:

> Hola {{1}}! 👋 ¿Cómo te fue en el entrenamiento? Para asegurar tu lugar, el mes se abona por adelantado: transferencia al alias hockeyvivo o efectivo en el gimnasio. Cuando lo hagas, tocá "Ya pagué" 🏑

Ejemplo de las variables: {{1}} = Clara

Botones:
- Ya pagué (pague)
- Pago la próxima clase (pago_proxima)
- Hablar con el profe (hablar)

## Alumna nueva que faltó

Nombre sugerido: `hv_ausencia_botones`  
Variable de Railway: `TEMPLATE_AUSENCIA_BOTONES`

Texto:

> Hola {{1}}! 👋 Vimos que faltaste al entrenamiento del {{2}}. ¿Querés que te guardemos el turno en Hockey Vivo? 🏑

Ejemplo de las variables: {{1}} = Clara, {{2}} = 05/01

Botones:
- Mantener mi turno (mantener_turno)
- Dejarlo libre (dejar_turno)

## Nota sobre "Pago la próxima clase"

Tiene 21 caracteres y la guía de Twilio habla de 20 como máximo. Si Twilio o Meta la rechazan, usá "Pago próxima clase": el bot reconoce los dos.

## Si falta alguna

El día del vencimiento usa la plantilla vieja del recordatorio (TEMPLATE_RECORDATORIO) mientras no esté la de botones. El aviso de 3 días antes y el de suspensión no salen hasta que cargues su plantilla (el SÍ/NO de suspensión te llega igual).
