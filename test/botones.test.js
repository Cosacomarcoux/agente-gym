const test = require('node:test');
const assert = require('node:assert');
const { BOTONES, PLANTILLAS, accionDeBoton, plantillaParaAviso, textoConBotones, accionPorFalta } = require('../botones');

test('los botones entran en el límite de caracteres de WhatsApp', () => {
  // Meta acepta hasta 25; la guía de Twilio habla de 20 ("Pago la próxima clase" tiene 21).
  for (const t of Object.values(BOTONES)) assert.ok(t.length <= 25, t);
});

test('las plantillas no empiezan ni terminan con una variable y usan botones existentes', () => {
  for (const [tipo, p] of Object.entries(PLANTILLAS)) {
    assert.ok(!/^\{\{/.test(p.texto), tipo);
    assert.ok(!/\}\}$/.test(p.texto.trim()), tipo);
    assert.ok(!/\}\}\s*\{\{/.test(p.texto), tipo);
    assert.ok(p.botones.length >= 1 && p.botones.length <= 3, tipo);
    for (const b of p.botones) assert.ok(BOTONES[b], `${tipo}: ${b}`);
    assert.match(p.env, /^TEMPLATE_[A-Z_]+_BOTONES$/);
  }
});

test('reconoce el botón por el id', () => {
  assert.strictEqual(accionDeBoton('pague', 'lo que sea'), 'pague');
  assert.strictEqual(accionDeBoton('MANTENER_TURNO', ''), 'mantener_turno');
});

test('reconoce el botón por el título si no vino el id', () => {
  assert.strictEqual(accionDeBoton(undefined, 'Ya pagué'), 'pague');
  assert.strictEqual(accionDeBoton('', 'ya pague'), 'pague');
  assert.strictEqual(accionDeBoton(null, 'Hablar con el profe'), 'hablar');
  assert.strictEqual(accionDeBoton(null, 'Dejarlo libre'), 'dejar_turno');
  assert.strictEqual(accionDeBoton(undefined, 'Dejar mi lugar libre'), 'dejar_lugar');
  assert.strictEqual(accionDeBoton('otro_id_cualquiera', 'Dejar mi lugar libre'), 'dejar_lugar');
  assert.strictEqual(accionDeBoton(null, 'Pago la próxima clase'), 'pago_proxima');
  assert.strictEqual(accionDeBoton(null, 'Pago próxima clase'), 'pago_proxima');
});

test('un mensaje escrito a mano no es un botón', () => {
  assert.strictEqual(accionDeBoton(undefined, 'ya pagué 35000 transferencia'), null);
  assert.strictEqual(accionDeBoton(undefined, 'hola, quería consultar'), null);
  assert.strictEqual(accionDeBoton('otra_cosa', ''), null);
  assert.strictEqual(accionDeBoton(undefined, ''), null);
});

test('usa la plantilla con botones solo si su SID está cargado', () => {
  assert.deepStrictEqual(plantillaParaAviso('vence_hoy', { TEMPLATE_VENCE_HOY_BOTONES: 'HXnuevo' }, 'HXviejo'), { sid: 'HXnuevo', conBotones: true });
  assert.deepStrictEqual(plantillaParaAviso('vence_hoy', {}, 'HXviejo'), { sid: 'HXviejo', conBotones: false });
  assert.deepStrictEqual(plantillaParaAviso('cumpleanos', { TEMPLATE_VENCE_HOY_BOTONES: 'x' }, 'HXc'), { sid: 'HXc', conBotones: false });
});

test('texto para el panel con variables y botones', () => {
  const t = textoConBotones('ausencia', { 1: 'Clara', 2: '05/01' });
  assert.match(t, /Hola Clara!/);
  assert.match(t, /del 05\/01\./);
  assert.match(t, /\[Mantener mi turno \| Dejarlo libre\]$/);
  assert.strictEqual(textoConBotones('nada', {}), null);
});

test('clase de prueba: la primera falta pregunta, la segunda saca el turno', () => {
  assert.strictEqual(accionPorFalta(1), 'preguntar');
  assert.strictEqual(accionPorFalta(2), 'quitar_turno');
  assert.strictEqual(accionPorFalta(3), 'quitar_turno');
});
