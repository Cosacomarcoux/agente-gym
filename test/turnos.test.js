// Tests del cambio de turnos "todo o nada" (turnos.js).
const test = require('node:test');
const assert = require('node:assert');
const { aplicarCambioTurnos, evaluarCantidadTurnos, clienteApiTurnos } = require('../turnos');

// Simula el sistema: turnos con cupo y la jugadora con sus turnos actuales.
function sistemaFalso({ tiene = [], llenos = [] } = {}) {
  const asignados = new Set(tiene);
  return {
    asignados,
    asignar: async (id) => {
      if (asignados.has(id)) return { ok: true, yaEstaba: true };
      if (llenos.includes(id)) return { ok: false, detalle: 'El turno está lleno' };
      asignados.add(id); return { ok: true };
    },
    quitar: async (id) => { asignados.delete(id); return { ok: true }; },
  };
}

test('cambio de horario con el nuevo lleno: conserva el turno viejo', async () => {
  const s = sistemaFalso({ tiene: [10], llenos: [20] });
  const r = await aplicarCambioTurnos(s, { agregarIds: [20], quitarIds: [10] });
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual([...s.asignados], [10]); // antes quedaba sin ningún turno
});

test('cambio de horario con lugar: entra al nuevo y sale del viejo', async () => {
  const s = sistemaFalso({ tiene: [10] });
  const r = await aplicarCambioTurnos(s, { agregarIds: [20], quitarIds: [10] });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual([...s.asignados], [20]);
});

test('dos turnos nuevos y uno lleno: deshace el que entró (sin fantasmas)', async () => {
  const s = sistemaFalso({ llenos: [31] });
  const r = await aplicarCambioTurnos(s, { agregarIds: [30, 31] });
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(r.deshechos, [30]);
  assert.strictEqual(s.asignados.size, 0);
});

test('nunca deshace un turno que ya tenía de antes', async () => {
  const s = sistemaFalso({ tiene: [30], llenos: [31] });
  await aplicarCambioTurnos(s, { agregarIds: [30, 31] });
  assert.deepStrictEqual([...s.asignados], [30]);
});

test('si el sistema no responde, no toca el turno viejo', async () => {
  const s = sistemaFalso({ tiene: [10] });
  s.asignar = async () => { throw new Error('timeout'); };
  const r = await aplicarCambioTurnos(s, { agregarIds: [20], quitarIds: [10] });
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual([...s.asignados], [10]);
});

test('evaluarCantidadTurnos: se cuenta antes de tocar nada', () => {
  assert.strictEqual(evaluarCantidadTurnos({ actuales: 1, quitar: 1, agregar: 1 }), 'ok');   // cambio simple
  assert.strictEqual(evaluarCantidadTurnos({ actuales: 2, quitar: 0, agregar: 1 }), 'autorizacion'); // 3er turno
  assert.strictEqual(evaluarCantidadTurnos({ actuales: 2, quitar: 1, agregar: 1 }), 'ok');   // cambia uno de dos
  assert.strictEqual(evaluarCantidadTurnos({ actuales: 3, quitar: 0, agregar: 1 }), 'limite');
  assert.strictEqual(evaluarCantidadTurnos({ actuales: 3, quitar: 1, agregar: 1 }), 'ok');   // tiene 3 autorizados y cambia uno
  assert.strictEqual(evaluarCantidadTurnos({ actuales: 1, quitar: 0, agregar: 2 }), 'autorizacion');
  assert.strictEqual(evaluarCantidadTurnos({ actuales: 1, quitar: 1, agregar: 0 }), 'ok');   // solo quitar
});

test('clienteApiTurnos: distingue lleno, ya asignado y ok', async () => {
  const resp = (ok, body, status = ok ? 200 : 400) => ({ ok, status, json: async () => body });
  const llamadas = [];
  const fetchFalso = async (url, opts) => {
    llamadas.push(`${opts.method} ${url}`);
    if (url.includes('/turnos/1/')) return resp(false, { detail: 'El turno está lleno (10 cupos máximo)' });
    if (url.includes('/turnos/2/')) return resp(true, { ok: true, info: 'ya estaba asignado' });
    return resp(true, { ok: true });
  };
  const api = clienteApiTurnos(fetchFalso, 'http://gym', {}, 7);
  assert.deepStrictEqual(await api.asignar(1), { ok: false, detalle: 'El turno está lleno (10 cupos máximo)' });
  assert.deepStrictEqual(await api.asignar(2), { ok: true, yaEstaba: true });
  assert.deepStrictEqual(await api.asignar(3), { ok: true, yaEstaba: false });
  assert.deepStrictEqual(await api.quitar(3), { ok: true });
  assert.strictEqual(llamadas[0], 'POST http://gym/turnos/1/asignar/7');
  assert.strictEqual(llamadas[3], 'DELETE http://gym/turnos/3/quitar/7');
});

test('evaluarCantidadTurnos: en enero el 3er día no pide autorización', () => {
  assert.strictEqual(evaluarCantidadTurnos({ actuales: 2, agregar: 1, maxSinAutorizacion: 3 }), 'ok');
  assert.strictEqual(evaluarCantidadTurnos({ actuales: 1, agregar: 3, maxSinAutorizacion: 3 }), 'autorizacion');
  assert.strictEqual(evaluarCantidadTurnos({ actuales: 3, agregar: 1, maxSinAutorizacion: 3 }), 'limite');
});
