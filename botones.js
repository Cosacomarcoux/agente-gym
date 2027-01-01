// ════════════════════════════════════════════════════════════════════════════
//  AVISOS CON BOTONES (lógica pura, sin efectos secundarios → testeable)
// ════════════════════════════════════════════════════════════════════════════
// Las jugadoras casi no le escribían al bot de IA, y cuando explicaban algo la
// IA lo entendía mal. Ahora los avisos automáticos llevan botones de un toque
// (quick replies de WhatsApp) y lo que escriben a mano lo responde una persona
// desde el panel.
//
// Cada plantilla con botones se crea en Twilio (Content Template Builder, tipo
// "Quick reply") con el texto y los botones de PLANTILLAS de acá abajo, y Meta
// la tiene que aprobar. Su SID va en la variable de entorno que indica `env`.
// Mientras esa variable no exista se sigue usando la plantilla vieja, así que
// se puede publicar antes de que Meta las apruebe.
//
// Al tocar un botón, Twilio manda al webhook ButtonPayload (el id del botón) y
// ButtonText/Body (el título). Se reconoce por el id y, si faltara, por el título.

const BOTONES = {
  pague: 'Ya pagué',
  pago_luego: 'Pago en unos días',
  hablar: 'Hablar con el profe',
  mantener_turno: 'Mantener mi turno',
  dejar_turno: 'Dejarlo libre',
  quiero_volver: 'Quiero volver',
  dejar_lugar: 'Dejar mi lugar libre',
  pago_proxima: 'Pago la próxima clase',
};
// Otros títulos que se reconocen para el mismo botón (por si en Twilio quedó
// escrito distinto, por ejemplo acortado para entrar en el límite de caracteres).
const ALIAS = {
  'pago proxima clase': 'pago_proxima',
  'pago la proxima': 'pago_proxima',
};

// tipo → plantilla con botones. {{1}} = nombre; {{2}} = fecha (solo ausencia).
// Reglas de WhatsApp: el texto no puede empezar ni terminar con una variable,
// y cada botón tiene como máximo 20 caracteres.
const PLANTILLAS = {
  recordatorio: {
    env: 'TEMPLATE_RECORDATORIO_BOTONES',
    texto: 'Hola {{1}}! 👋 Tu mes en Hockey Vivo está por vencer. Podés transferir al alias hockeyvivo o pagar en efectivo en el gimnasio. Cuando lo hagas, tocá "Ya pagué" y lo anotamos 🏑',
    botones: ['pague', 'pago_luego', 'hablar'],
  },
  vence_hoy: {
    env: 'TEMPLATE_VENCE_HOY_BOTONES',
    texto: 'Hola {{1}}! 👋 Hoy vence tu mes en Hockey Vivo. Podés transferir al alias hockeyvivo o pagar en efectivo en el gimnasio. Cuando lo hagas, tocá "Ya pagué" y lo anotamos 🏑',
    botones: ['pague', 'pago_luego', 'hablar'],
  },
  suspension: {
    env: 'TEMPLATE_SUSPENSION_BOTONES',
    texto: 'Hola {{1}}! 👋 Tu mes en Hockey Vivo venció hace 5 días y todavía no nos figura el pago. Si no lo registramos, vamos a tener que suspender tu lugar en los turnos. Si ya pagaste, tocá "Ya pagué". Si necesitás unos días o querés hablarlo, avisanos con un toque 🏑',
    botones: ['pague', 'pago_luego', 'dejar_lugar'],
  },
  seguimiento: {
    env: 'TEMPLATE_SEGUIMIENTO_BOTONES',
    texto: 'Hola {{1}}! 👋 ¿Cómo te fue en el entrenamiento? Para asegurar tu lugar, el mes se abona por adelantado: transferencia al alias hockeyvivo o efectivo en el gimnasio. Cuando lo hagas, tocá "Ya pagué" 🏑',
    botones: ['pague', 'pago_proxima', 'hablar'],
  },
  ausencia: {
    env: 'TEMPLATE_AUSENCIA_BOTONES',
    texto: 'Hola {{1}}! 👋 Vimos que faltaste al entrenamiento del {{2}}. ¿Querés que te guardemos el turno en Hockey Vivo? 🏑',
    botones: ['mantener_turno', 'dejar_turno'],
  },
};

const sinAcentos = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

// Devuelve la acción del botón tocado (una clave de BOTONES) o null si el
// mensaje no es un botón. Primero por el id; si no vino, por el título exacto.
function accionDeBoton(buttonPayload, texto) {
  const p = sinAcentos(buttonPayload);
  if (p && Object.prototype.hasOwnProperty.call(BOTONES, p)) return p;
  const t = sinAcentos(texto).replace(/[!.¡]+/g, '').trim();
  if (!t) return null;
  for (const [id, titulo] of Object.entries(BOTONES)) {
    if (sinAcentos(titulo) === t) return id;
  }
  if (ALIAS[t]) return ALIAS[t];
  return null;
}

// SID a usar para un aviso: el de la plantilla con botones si ya está cargado,
// si no el de la plantilla vieja. `conBotones` dice cuál se eligió.
function plantillaParaAviso(tipo, env, sidViejo) {
  const p = PLANTILLAS[tipo];
  const sidBotones = p && env ? env[p.env] : undefined;
  if (sidBotones) return { sid: sidBotones, conBotones: true };
  return { sid: sidViejo, conBotones: false };
}

// Clase de prueba (lista de seguimiento): puede faltar UNA vez. A la primera
// falta se le pregunta si quiere mantener el turno; a la segunda se le saca.
function accionPorFalta(faltasEnSeguimiento) {
  return faltasEnSeguimiento >= 2 ? 'quitar_turno' : 'preguntar';
}

// Texto que ve la jugadora (para guardarlo en el panel), con los botones al final.
function textoConBotones(tipo, vars) {
  const p = PLANTILLAS[tipo];
  if (!p) return null;
  let t = p.texto;
  for (const [k, v] of Object.entries(vars || {})) t = t.split(`{{${k}}}`).join(String(v));
  return `${t} [${p.botones.map(id => BOTONES[id]).join(' | ')}]`;
}

module.exports = { BOTONES, PLANTILLAS, accionDeBoton, plantillaParaAviso, textoConBotones, accionPorFalta };
