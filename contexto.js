// ════════════════════════════════════════════════════════════════════════════
//  DATOS DEL GIMNASIO PARA LA IA (lógica pura → testeable)
// ════════════════════════════════════════════════════════════════════════════
// Antes los precios, horarios y planes estaban escritos a mano en los prompts y
// quedaban viejos (en enero 2027 cambiaron los días y los planes). Ahora se arman
// con lo que dice el sistema: precios de GET /config/precios y turnos de GET /turnos.
//
// Planes que se ofrecen (reglas de Cosaco):
//  - Temporada de enero (hay turnos de cancha activos): 2 o 3 días por semana,
//    con al menos 1 día de cancha.
//  - Resto del año: 1 o 2 veces por semana (el de 3 solo con autorización de Cosaco).

const ORDEN_DIAS = ['lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'domingo'];
const sinAcentos = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const fmt = n => '$' + Number(n).toLocaleString('es-AR');

function hayTemporadaCancha(turnos) {
  return (Array.isArray(turnos) ? turnos : []).some(t => t && t.lugar === 'cancha');
}

// Planes que se ofrecen hoy y el máximo de turnos sin pedir autorización.
function planesOfrecidos(turnos) {
  return hayTemporadaCancha(turnos)
    ? { planes: [2, 3], maxSinAutorizacion: 3, regla: 'temporada de enero, con al menos 1 día de cancha' }
    : { planes: [1, 2], maxSinAutorizacion: 2, regla: 'el de 3 veces solo con autorización de Cosaco' };
}

function precioDe(precios, plan) {
  if (!precios) return null;
  const v = precios[plan] ?? precios[String(plan)];
  return Number(v) > 0 ? Number(v) : null;
}

// Texto compacto para poner en el prompt.
function armarContexto(precios, turnos) {
  const lista = (Array.isArray(turnos) ? turnos : []).filter(t => t && !t.bloqueado);
  const { planes, regla } = planesOfrecidos(lista);
  const lineas = [];
  const txtPlanes = planes.map(p => {
    const pr = precioDe(precios, p);
    return `${p} ${p === 1 ? 'vez' : 'veces'} por semana${pr ? ' ' + fmt(pr) : ''}`;
  }).join(' | ');
  lineas.push(`Planes que se ofrecen: ${txtPlanes} (${regla}).`);
  const grupos = {};
  for (const t of lista) {
    const lugar = t.lugar === 'cancha' ? 'Cancha' : 'Centro de entrenamiento';
    const libres = Math.max(0, Number(t.cupo_maximo || 0) - Number(t.cupo_usado || 0));
    (grupos[lugar] = grupos[lugar] || []).push({
      dia: t.dia_semana, hora: String(t.hora_inicio || '').slice(0, 5), libres,
      orden: ORDEN_DIAS.indexOf(sinAcentos(t.dia_semana)),
    });
  }
  for (const [lugar, ts] of Object.entries(grupos)) {
    ts.sort((a, b) => (a.orden - b.orden) || a.hora.localeCompare(b.hora));
    lineas.push(`${lugar}: ` + ts.map(x => `${x.dia} ${x.hora} (${x.libres ? x.libres + ' libres' : 'lleno'})`).join(', ') + '.');
  }
  if (!lista.length) lineas.push('Turnos: no pude leerlos del sistema, no des días ni horarios.');
  return lineas.join('\n');
}

module.exports = { armarContexto, planesOfrecidos, precioDe, hayTemporadaCancha };
