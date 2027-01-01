// Cobro por día (desde enero 2027): lógica pura de vencimientos y avisos.
// Misma regla que el sistema (backend/vencimientos.py): cada jugadora vence a
// un mes de su inicio; si ese día no existe (29, 30, 31), el último del mes.
// Antes había 3 fechas fijas (5, 15, 25) y 9 crons; ahora hay un control diario.

// Hoy en Argentina como yyyy-mm-dd (el server de Railway corre en UTC: después
// de las 21 h AR el toISOString ya da el día siguiente).
function hoyAR(ahora = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(ahora);
}

function sumarUnMes(iso) {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  let anio = y, mes = m + 1;
  if (mes > 12) { mes = 1; anio += 1; }
  const ultimo = new Date(Date.UTC(anio, mes, 0)).getUTCDate();
  const dia = Math.min(d, ultimo);
  return `${anio}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}

// Días desde el vencimiento (negativo = todavía no venció). Fechas yyyy-mm-dd.
function diasDesdeVencimiento(hoyISO, vencISO) {
  const a = Date.UTC(...hoyISO.split('-').map((n, i) => Number(n) - (i === 1 ? 1 : 0)));
  const b = Date.UTC(...String(vencISO).slice(0, 10).split('-').map((n, i) => Number(n) - (i === 1 ? 1 : 0)));
  return Math.round((a - b) / 86400000);
}

// Qué aviso le toca hoy (pedido de Cosaco, enero 2027):
//   recordatorio: 3 días antes de vencer (hasta 1 día antes si el control no corrió)
//   vence_hoy: el día del vencimiento
//   suspension: a los 5 días vencida (hasta 7), avisa que se va a suspender y le
//     pregunta SÍ/NO a Cosaco
// Cada aviso sale UNA vez por vencimiento (lo controla la tabla avisos_vencimiento),
// así la ventana de días solo sirve para no perderlo si un día el bot estuvo caído.
function avisoQueCorresponde(dias, estado) {
  if (estado === 'Suspendido') return null;
  if (dias >= -3 && dias <= -1) return estado === 'Vigente' ? 'recordatorio' : null;
  if (dias === 0) return 'vence_hoy';
  if (dias >= 5 && dias <= 7) return 'suspension';
  return null;
}

module.exports = { hoyAR, sumarUnMes, diasDesdeVencimiento, avisoQueCorresponde };
