# Plantillas con botones para crear en Twilio

En Twilio: Messaging > Content Template Builder > Create new > tipo **Quick reply**, idioma Español, categoría **Utility**. Copiá el texto y los botones tal cual (el ID de cada botón es el que va entre paréntesis). Cuando Meta la apruebe, copiá su SID (empieza con HX) en la variable de Railway que dice cada una.

Mientras una variable no esté cargada, el bot sigue mandando la plantilla vieja de ese aviso, así que se pueden ir cargando de a una.

## Recordatorio (el día antes del vencimiento)

Variable de Railway: `TEMPLATE_RECORDATORIO_BOTONES`

Texto:

> Hola {{1}}! 👋 Tu mes en Hockey Vivo está por vencer. Podés transferir al alias hockeyvivo o pagar en efectivo en el gimnasio. Cuando lo hagas, tocá "Ya pagué" y lo anotamos 🏑

Ejemplo de las variables: {{1}} = Clara

Botones:
- Ya pagué (pague)
- Pago en unos días (pago_luego)
- Hablar con el profe (hablar)

## Mora (4 a 6 días después)

Variable de Railway: `TEMPLATE_MORA_BOTONES`

Texto:

> Hola {{1}}! 👋 Todavía no nos figura el pago de tu mes en Hockey Vivo. Si ya lo hiciste, tocá "Ya pagué". Si necesitás unos días o querés hablarlo, avisanos con un toque 🏑

Ejemplo de las variables: {{1}} = Clara

Botones:
- Ya pagué (pague)
- Pago en unos días (pago_luego)
- Hablar con el profe (hablar)

## Suspensión (10 a 12 días después)

Variable de Railway: `TEMPLATE_SUSPENSION_BOTONES`

Texto:

> Hola {{1}}! 👋 Tu lugar en Hockey Vivo quedó en pausa porque no registramos el pago del mes. Cuando quieras volver, tocá "Quiero volver" y te buscamos un turno 🏑

Ejemplo de las variables: {{1}} = Clara

Botones:
- Quiero volver (quiero_volver)
- Hablar con el profe (hablar)

## Seguimiento de alumna nueva que vino a entrenar

Variable de Railway: `TEMPLATE_SEGUIMIENTO_BOTONES`

Texto:

> Hola {{1}}! 👋 ¿Cómo te fue en el entrenamiento? Para asegurar tu lugar, el mes se abona por adelantado: transferencia al alias hockeyvivo o efectivo en el gimnasio. Cuando lo hagas, tocá "Ya pagué" 🏑

Ejemplo de las variables: {{1}} = Clara

Botones:
- Ya pagué (pague)
- Pago en unos días (pago_luego)
- Hablar con el profe (hablar)

## Alumna nueva que faltó

Variable de Railway: `TEMPLATE_AUSENCIA_BOTONES`

Texto:

> Hola {{1}}! 👋 Vimos que faltaste al entrenamiento del {{2}}. ¿Querés que te guardemos el turno en Hockey Vivo? 🏑

Ejemplo de las variables: {{1}} = Clara, {{2}} = 05/01

Botones:
- Mantener mi turno (mantener_turno)
- Dejarlo libre (dejar_turno)

