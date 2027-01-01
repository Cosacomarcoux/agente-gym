// Tests del cobro por día (vencimientos.js).
const test = require('node:test');
const assert = require('node:assert');
const { hoyAR, sumarUnMes, diasDesdeVencimiento, avisoQueCorresponde } = require('../vencimientos');

test('vence a un mes del día que arranca', () => {
  assert.strictEqual(sumarUnMes('2027-01-01'), '2027-02-01');
  assert.strictEqual(sumarUnMes('2027-01-17'), '2027-02-17');
  assert.strictEqual(sumarUnMes('2026-12-20'), '2027-01-20');
});

test('29, 30 o 31: vence el último día del mes más corto', () => {
  assert.strictEqual(sumarUnMes('2027-01-31'), '2027-02-28');
  assert.strictEqual(sumarUnMes('2027-01-29'), '2027-02-28');
  assert.strictEqual(sumarUnMes('2028-01-30'), '2028-02-29');
  assert.strictEqual(sumarUnMes('2027-03-31'), '2027-04-30');
});

test('días desde el vencimiento', () => {
  assert.strictEqual(diasDesdeVencimiento('2027-02-01', '2027-02-01'), 0);
  assert.strictEqual(diasDesdeVencimiento('2027-01-31', '2027-02-01'), -1);
  assert.strictEqual(diasDesdeVencimiento('2027-03-01', '2027-02-28'), 1);
  assert.strictEqual(diasDesdeVencimiento('2027-01-05', '2026-12-26'), 10);
});

test('qué aviso toca según los días', () => {
  assert.strictEqual(avisoQueCorresponde(-4, 'Vigente'), null);
  assert.strictEqual(avisoQueCorresponde(-3, 'Vigente'), 'recordatorio');
  assert.strictEqual(avisoQueCorresponde(-1, 'Vigente'), 'recordatorio');
  assert.strictEqual(avisoQueCorresponde(-3, 'Vencido'), null);
  assert.strictEqual(avisoQueCorresponde(0, 'Vigente'), 'vence_hoy');
  assert.strictEqual(avisoQueCorresponde(0, 'Vencido'), 'vence_hoy');
  assert.strictEqual(avisoQueCorresponde(2, 'Vencido'), null);
  assert.strictEqual(avisoQueCorresponde(4, 'Vencido'), null);
  assert.strictEqual(avisoQueCorresponde(5, 'Vencido'), 'suspension');
  assert.strictEqual(avisoQueCorresponde(7, 'Vencido'), 'suspension');
  assert.strictEqual(avisoQueCorresponde(8, 'Vencido'), null);
  assert.strictEqual(avisoQueCorresponde(5, 'Suspendido'), null);
});

test('hoy en Argentina, no en UTC', () => {
  // 1/2 a las 01:30 UTC = 31/1 22:30 en Argentina
  assert.strictEqual(hoyAR(new Date('2027-02-01T01:30:00Z')), '2027-01-31');
  assert.strictEqual(hoyAR(new Date('2027-02-01T15:00:00Z')), '2027-02-01');
});
