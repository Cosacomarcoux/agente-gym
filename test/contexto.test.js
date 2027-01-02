const test = require('node:test');
const assert = require('node:assert');
const { armarContexto, planesOfrecidos, precioDe } = require('../contexto');

const precios = { 1: 35000, 2: 42000, 3: 49000 };
const enero = [
  { dia_semana: 'Viernes', hora_inicio: '17:00:00', lugar: 'cancha', cupo_maximo: 48, cupo_usado: 10 },
  { dia_semana: 'Miércoles', hora_inicio: '17:00', lugar: 'cancha', cupo_maximo: 48, cupo_usado: 48 },
  { dia_semana: 'Lunes', hora_inicio: '18:30', lugar: 'centro', cupo_maximo: 6, cupo_usado: 4 },
  { dia_semana: 'Martes', hora_inicio: '16:00', lugar: 'centro', cupo_maximo: 6, cupo_usado: 6, bloqueado: true },
];
const normal = [
  { dia_semana: 'Lunes', hora_inicio: '18:30', lugar: 'centro', cupo_maximo: 6, cupo_usado: 1 },
];

test('en enero (hay cancha) se ofrecen 2 y 3 días, sin autorización hasta 3', () => {
  assert.deepStrictEqual(planesOfrecidos(enero).planes, [2, 3]);
  assert.strictEqual(planesOfrecidos(enero).maxSinAutorizacion, 3);
});

test('el resto del año se ofrecen 1 y 2 veces, el 3ro con autorización', () => {
  assert.deepStrictEqual(planesOfrecidos(normal).planes, [1, 2]);
  assert.strictEqual(planesOfrecidos(normal).maxSinAutorizacion, 2);
  assert.strictEqual(planesOfrecidos([]).maxSinAutorizacion, 2);
});

test('el contexto lleva los precios del sistema y los turnos ordenados por lugar y día', () => {
  const c = armarContexto(precios, enero);
  assert.match(c, /2 veces por semana \$42\.000 \| 3 veces por semana \$49\.000/);
  assert.match(c, /al menos 1 día de cancha/);
  assert.match(c, /Cancha: Miércoles 17:00 \(lleno\), Viernes 17:00 \(38 libres\)\./);
  assert.match(c, /Centro de entrenamiento: Lunes 18:30 \(2 libres\)\./);
  assert.doesNotMatch(c, /Martes/); // bloqueado no se ofrece
});

test('sin precios no inventa montos; sin turnos avisa que no dé horarios', () => {
  const c = armarContexto(null, []);
  assert.match(c, /1 vez por semana \| 2 veces por semana \(/);
  assert.doesNotMatch(c, /\$/);
  assert.match(c, /no des días ni horarios/);
  assert.strictEqual(precioDe({ '2': '42000' }, 2), 42000);
  assert.strictEqual(precioDe({}, 2), null);
});
