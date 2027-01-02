// Cambios de turno "todo o nada" (lógica pura y testeable, sin Express ni DB).
//
// Bug que arregla: para CAMBIAR de horario el bot primero QUITABA el turno viejo
// y después intentaba asignar el nuevo. Si el nuevo estaba lleno o bloqueado,
// la jugadora se quedaba SIN NINGÚN turno. Y si fallaba a mitad de una
// inscripción, quedaban asignados algunos turnos que nadie le confirmó
// (asignaciones "fantasma").
//
// Ahora: primero se asignan los nuevos. Si alguno falla, se deshacen los que sí
// entraron y NO se toca el turno viejo. Solo si entraron todos, se quita el viejo.
//
// asignar(turnoId) → { ok, yaEstaba, detalle }   (yaEstaba: ya lo tenía de antes)
// quitar(turnoId)  → { ok, detalle }

async function aplicarCambioTurnos({ asignar, quitar }, { agregarIds = [], quitarIds = [] }) {
  const agregados = [];   // entraron por este pedido (se pueden deshacer)
  const yaTenia = [];     // ya los tenía: nunca se deshacen
  const fallidos = [];
  for (const id of agregarIds) {
    let r;
    try { r = await asignar(id); } catch (e) { r = { ok: false, detalle: e.message }; }
    if (r && r.ok) (r.yaEstaba ? yaTenia : agregados).push(id);
    else fallidos.push({ turno_id: id, detalle: (r && r.detalle) || '' });
  }

  if (fallidos.length) {
    const deshechos = [], noDeshechos = [];
    for (const id of agregados) {
      let r;
      try { r = await quitar(id); } catch (e) { r = { ok: false }; }
      (r && r.ok ? deshechos : noDeshechos).push(id);
    }
    return { ok: false, fallidos, deshechos, noDeshechos, quitados: [], conservados: quitarIds.slice() };
  }

  const quitados = [], fallosQuitar = [];
  for (const id of quitarIds) {
    let r;
    try { r = await quitar(id); } catch (e) { r = { ok: false, detalle: e.message }; }
    if (r && r.ok) quitados.push(id);
    else fallosQuitar.push({ turno_id: id, detalle: (r && r.detalle) || '' });
  }
  return { ok: true, agregados, yaTenia, quitados, fallosQuitar };
}

// ¿Cuántos turnos le quedarían? Se calcula ANTES de tocar nada.
// Devuelve 'limite' (ya tiene 3 y no cambia ninguno), 'autorizacion' (quedaría
// con más de 2) o 'ok'.
// maxSinAutorizacion: 2 el resto del año; 3 en la temporada de enero, donde el
// plan de 3 días se ofrece a todas (ver contexto.planesOfrecidos).
function evaluarCantidadTurnos({ actuales, quitar = 0, agregar = 0, maxSinAutorizacion = 2 }) {
  if (agregar <= 0) return 'ok';
  if (actuales - quitar >= 3) return 'limite';
  const despues = actuales - quitar + agregar;
  // Pasar el máximo (2 → 3 el resto del año) necesita el ok de Cosaco. Un cambio
  // que no suma turnos (ej: quien ya tiene 3 autorizados cambia uno) no lo necesita.
  if (despues > maxSinAutorizacion && despues > actuales) return 'autorizacion';
  return 'ok';
}

// Adaptadores HTTP contra la API del sistema (el fetch se inyecta para testear).
function clienteApiTurnos(fetchFn, gymApi, headers, clienteId) {
  const leerDetalle = async (r) => {
    try { const d = await r.json(); return d; } catch { return {}; }
  };
  return {
    asignar: async (turnoId) => {
      const r = await fetchFn(`${gymApi}/turnos/${turnoId}/asignar/${clienteId}`, { method: 'POST', headers });
      const d = await leerDetalle(r);
      if (!r.ok) return { ok: false, detalle: d.detail || `error ${r.status}` };
      return { ok: true, yaEstaba: /ya estaba/i.test(d.info || '') };
    },
    quitar: async (turnoId) => {
      const r = await fetchFn(`${gymApi}/turnos/${turnoId}/quitar/${clienteId}`, { method: 'DELETE', headers });
      if (!r.ok) { const d = await leerDetalle(r); return { ok: false, detalle: d.detail || `error ${r.status}` }; }
      return { ok: true };
    },
  };
}

module.exports = { aplicarCambioTurnos, evaluarCantidadTurnos, clienteApiTurnos };
