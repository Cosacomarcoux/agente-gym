require('dotenv').config();
const express = require('express');
const twilio = require('twilio');
const Anthropic = require('@anthropic-ai/sdk');
const { Pool } = require('pg');
const nodeCron = require('node-cron');
const crypto = require('crypto');
const guards = require('./guards');
const turnosLib = require('./turnos');
const vencLib = require('./vencimientos');
const botones = require('./botones');
const contextoLib = require('./contexto');

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
});

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const twilioReal = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

// ── INTERRUPTOR DEL AGENTE (pausa) ───────────────────────────────────────────
// Por defecto el agente está PAUSADO: no contesta los WhatsApp entrantes, no
// corre los mensajes automáticos (recordatorios, mora, suspensiones, cumpleaños,
// seguimiento, informes) y no manda nada por Twilio. Los datos no se tocan y los
// mensajes entrantes se siguen guardando (se ven en el panel).
// Para volver a prenderlo: en Railway, variable AGENT_ENABLED=true (y redeploy).
const AGENTE_ACTIVO = process.env.AGENT_ENABLED === 'true';
// ── QUIÉN LES RESPONDE A LAS JUGADORAS ───────────────────────────────────────
// Por defecto la IA YA NO conversa sola con las jugadoras: lo que escriben a mano
// queda "para responder" en el panel, con una respuesta sugerida por la IA, y una
// persona del equipo la revisa y la manda. Los avisos automáticos llevan botones
// (botones.js) y los flujos fijos (pagos, inscripción, ausencia, baja) siguen
// funcionando solos. Con IA_RESPONDE_CLIENTES=true vuelve el modo anterior.
const IA_RESPONDE_CLIENTES = process.env.IA_RESPONDE_CLIENTES === 'true';
if (!AGENTE_ACTIVO) console.warn('[AGENTE] PAUSADO (AGENT_ENABLED != true): no responde ni envía mensajes automáticos.');
// Todo envío automático pasa por este cliente: en pausa no sale nada.
const twilioClient = AGENTE_ACTIVO ? twilioReal : {
  messages: {
    create: async (opts = {}) => {
      console.log('[AGENTE PAUSADO] envío bloqueado →', opts.to);
      return { sid: null, pausado: true };
    },
  },
};
// Los crons solo corren con el agente activo (menos el refresco del token).
const cron = {
  schedule: (expr, fn, opts) => nodeCron.schedule(expr, (...a) => {
    if (!AGENTE_ACTIVO) return;
    return fn(...a);
  }, opts),
};
const GYM_API = 'https://hockeyvivo.up.railway.app';
const TWILIO_FROM = process.env.TWILIO_WHATSAPP_NUMBER?.startsWith('whatsapp:')
  ? process.env.TWILIO_WHATSAPP_NUMBER
  : `whatsapp:${process.env.TWILIO_WHATSAPP_NUMBER}`;
let GYM_TOKEN = null;
let _ultimoAvisoFalloBot = 0; // throttle del aviso "el bot falló al responder"

// ── OPERADORES DEL BOT ───────────────────────────────────────────────────────
// Quiénes pueden operar el bot por WhatsApp (registrar pagos, asignar turnos…) y
// quién recibe las confirmaciones/avisos. Cosaco delegó el día a día en el
// administrativo: el ADMIN recibe las confirmaciones y avisos operativos; Cosaco
// solo el resumen diario (AUDITOR) a las 22 h. AMBOS pueden operar cuando quieran.
// Si no está seteado ADMIN_WHATSAPP, todo cae en Cosaco (comportamiento anterior).
const OPERADORES = [process.env.COSACO_WHATSAPP, process.env.ADMIN_WHATSAPP].filter(Boolean);
// Normalizados a "whatsapp:+549…" para que sirvan como destino de Twilio sin
// importar en qué formato se carguen las variables de entorno.
const CONFIRMADOR = guards.normalizarWhatsApp(process.env.ADMIN_WHATSAPP || process.env.COSACO_WHATSAPP); // confirmaciones/avisos
const AUDITOR = guards.normalizarWhatsApp(process.env.COSACO_WHATSAPP);                                   // resumen diario
function esOperador(tel) {
  if (!tel) return false;
  const n = guards.telefonoNacional(tel);
  return OPERADORES.some(o => guards.telefonoNacional(o) === n);
}
// A quién contestarle sobre temas de "jefe": si escribe un OPERADOR, a él mismo
// (está operando); si lo dispara un cliente, al CONFIRMADOR (admin).
function jefeDe(remitente) { return esOperador(remitente) ? remitente : CONFIRMADOR; }

// ── Estados de pago "en curso", persistidos en la base ───────────────────────
// Antes estos estados vivían SOLO en memoria: si el bot se reiniciaba (deploy o
// crash) mientras un cliente cargaba un pago, se perdía todo y había que empezar
// de cero (preguntaba nombre y monto de nuevo). MapaPersistente los espeja a la
// tabla estado_cliente y se restauran al arrancar. Como solo se usan .set/.get/
// .has/.delete, el resto del código no cambia.
function _persistirEstado(tipo, tel, val) {
  pool.query(
    `INSERT INTO estado_cliente (telefono, tipo, datos, actualizado) VALUES ($1, $2, $3, NOW())
     ON CONFLICT (telefono, tipo) DO UPDATE SET datos = $3, actualizado = NOW()`,
    [tel, tipo, JSON.stringify(val === undefined ? null : val)]
  ).catch(() => {});
}
function _borrarEstado(tipo, tel) {
  pool.query(`DELETE FROM estado_cliente WHERE telefono = $1 AND tipo = $2`, [tel, tipo]).catch(() => {});
}
class MapaPersistente {
  constructor(tipo) { this.m = new Map(); this.tipo = tipo; }
  has(k) { return this.m.has(k); }
  get(k) { return this.m.get(k); }
  set(k, v) { this.m.set(k, v); _persistirEstado(this.tipo, k, v); return this; }
  delete(k) { const r = this.m.delete(k); _borrarEstado(this.tipo, k); return r; }
}
async function restaurarEstados() {
  try {
    const { rows } = await pool.query(
      `SELECT telefono, tipo, datos FROM estado_cliente WHERE actualizado > NOW() - INTERVAL '24 hours'`);
    const mapas = { nombre: pagosEsperandoNombre, comprobante: comprobantePendiente, monto: montoPendiente,
      // FIX: estos 3 vivían solo en memoria. Si el bot se reiniciaba mientras
      // Cosaco tenía que contestar, su "SÍ" caía en otro flujo (ej: un pago).
      cobro_datos: cobrosPendientesDatos, tercer_turno: tercerTurnoPendiente, seleccion_pago: seleccionPagoPendiente };
    let n = 0;
    for (const r of rows) {
      const mp = mapas[r.tipo];
      if (mp) { mp.m.set(r.telefono, r.datos); n++; } // set DIRECTO al Map interno (no re-persistir)
    }
    await pool.query(`DELETE FROM estado_cliente WHERE actualizado <= NOW() - INTERVAL '24 hours'`).catch(() => {});
    console.log(`[ESTADO] ${n} pago(s) en curso restaurados tras reiniciar`);
  } catch (e) { console.error('[ESTADO] restaurar:', e.message); }
}

const pagosEsperandoNombre = new MapaPersistente('nombre'); // telefono → { monto, metodo }
const comprobantePendiente = new MapaPersistente('comprobante'); // telefono → true (mandó comprobante)
const cobrosPendientesDatos = new MapaPersistente('cobro_datos'); // telefonoCosaco → { nombreCliente, metodo, clienteId, clienteNombre }
const tercerTurnoPendiente = new MapaPersistente('tercer_turno'); // telefonoCosaco → { clienteId, clienteNombre, turnoIds, clienteFrom }
const montoPendiente = new MapaPersistente('monto'); // remitente → { clienteId, clienteNombre, metodo } esperando el monto
const promesaAvisada = new Map();       // remitente → timestamp del último aviso de "paga después" (throttle 1h)
const ausenciaAvisada = new Map();      // remitente → timestamp del último aviso de "deja de venir" (throttle 6h)
const derivacionAvisada = new Map();    // remitente → timestamp del último aviso de "no entendí, tomá vos" (throttle 20min)
const lesionAvisada = new Map();        // remitente → timestamp del último aviso de lesión (throttle 6h)
const fechaInicioPagoPendiente = new Map(); // telefonoCosaco → { pago, plan, propuesta } esperando que confirme la fecha de inicio al pagar
const menuEstado = new Map();            // remitenteCliente → { paso, data } máquina de estados del menú guiado

// Dirección del local para "Información del gimnasio" (configurable por env).
const DIRECCION_GIMNASIO = process.env.DIRECCION_GIMNASIO || 'Moreno (N) 55, entre Andes y Rivadavia';
const seleccionPagoPendiente = new MapaPersistente('seleccion_pago'); // telefonoCosaco → { candidatos:[{id,nombre,...}], monto, metodo } esperando que elija número de ficha

// Link del grupo de WhatsApp que se envía al registrar/reactivar un cliente.
const GRUPO_WHATSAPP = process.env.GRUPO_WHATSAPP_LINK || 'https://chat.whatsapp.com/GHHchA75hHn7BSbLJl0upd';

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS conversaciones (
      id SERIAL PRIMARY KEY,
      telefono VARCHAR(50) NOT NULL,
      nombre VARCHAR(200),
      rol VARCHAR(20) NOT NULL,
      texto TEXT NOT NULL,
      content_json JSONB,
      timestamp TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_conv_telefono ON conversaciones(telefono);
    CREATE INDEX IF NOT EXISTS idx_conv_ts ON conversaciones(timestamp);
    -- Registro de actividad del bot: alimenta el informe diario.
    -- Antes el informe se armaba con guiones fijos porque no existía este log.
    CREATE TABLE IF NOT EXISTS actividad (
      id SERIAL PRIMARY KEY,
      tipo VARCHAR(40) NOT NULL,
      detalle TEXT,
      monto NUMERIC,
      telefono VARCHAR(50),
      timestamp TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_actividad_ts ON actividad(timestamp);
    CREATE TABLE IF NOT EXISTS telefono_cliente (
      telefono VARCHAR(50) PRIMARY KEY,
      cliente_id INTEGER NOT NULL,
      cliente_nombre VARCHAR(200),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS pagos_pendientes (
      id SERIAL PRIMARY KEY,
      cliente_id INTEGER NOT NULL,
      cliente_nombre VARCHAR(200),
      cliente_from VARCHAR(50),
      monto NUMERIC,
      metodo VARCHAR(50),
      timestamp TIMESTAMPTZ DEFAULT NOW(),
      esperando_confirmacion BOOLEAN DEFAULT TRUE
    );
    CREATE TABLE IF NOT EXISTS registros_pendientes (
      telefono VARCHAR(50) PRIMARY KEY,
      datos JSONB NOT NULL,
      timestamp TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS suspensiones_pendientes (
      id SERIAL PRIMARY KEY,
      cliente_id INTEGER,
      cliente_nombre VARCHAR(200),
      telefono VARCHAR(50),
      timestamp TIMESTAMPTZ DEFAULT NOW(),
      notificado_cosaco BOOLEAN DEFAULT FALSE,
      esperando_confirmacion BOOLEAN DEFAULT FALSE
    );
    -- "Tomar el control": conversaciones donde el bot queda en silencio mientras
    -- Cosaco atiende personalmente. Se auto-vencen para no dejar el bot mudo por error.
    CREATE TABLE IF NOT EXISTS conversaciones_pausadas (
      telefono VARCHAR(50) PRIMARY KEY,
      pausado_hasta TIMESTAMPTZ NOT NULL
    );
    -- Comprobantes/imágenes: guardamos la URL de Twilio (se sirve luego por proxy)
    ALTER TABLE conversaciones ADD COLUMN IF NOT EXISTS media_url TEXT;
    ALTER TABLE conversaciones ADD COLUMN IF NOT EXISTS media_type VARCHAR(60);
    -- Estado de un pago "en curso" (el cliente está a mitad de cargarlo). Se
    -- persiste para que sobreviva a un reinicio del bot (antes vivía en memoria).
    -- Seguimiento en tiempo (casi) real: asistencias ya avisadas, consultas de
    -- "¿querés mantener tu turno?" esperando respuesta, y reinicio único de los
    -- conteo de seguimiento por alumno; aviso de 3 semanas a Cosaco (1 cada 7 días).
    CREATE TABLE IF NOT EXISTS seguimiento_asist_vistas (
      clave VARCHAR(80) PRIMARY KEY,
      visto TIMESTAMPTZ DEFAULT NOW()
    );
    -- Faltas de cada alumna mientras está en seguimiento (clase de prueba): puede
    -- faltar una vez; a la segunda se le saca el turno. 'desde' separa cada vez
    -- que entra a la lista (una reactivada empieza de cero).
    CREATE TABLE IF NOT EXISTS seguimiento_faltas (
      cliente_id INTEGER NOT NULL,
      desde DATE NOT NULL,
      fecha DATE NOT NULL,
      PRIMARY KEY (cliente_id, desde, fecha)
    );
    CREATE TABLE IF NOT EXISTS consulta_ausencia (
      telefono VARCHAR(50) PRIMARY KEY,
      cliente_id INTEGER NOT NULL,
      cliente_nombre VARCHAR(200),
      creada TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS seguimiento_aviso_susp (
      cliente_id INTEGER PRIMARY KEY,
      avisado_en TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS seguimiento_reinicio (
      cliente_id INTEGER PRIMARY KEY,
      usado_en TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS avisos_vencimiento (
      cliente_id INTEGER NOT NULL,
      tipo VARCHAR(20) NOT NULL,
      vencimiento DATE NOT NULL,
      enviado_en TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (cliente_id, tipo, vencimiento)
    );
    -- Conversaciones que esperan respuesta de una persona (desde el panel) y
    -- la respuesta que sugiere la IA para cada una.
    CREATE TABLE IF NOT EXISTS atencion_pendiente (
      telefono VARCHAR(50) PRIMARY KEY,
      motivo VARCHAR(200),
      borrador TEXT,
      creado TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS estado_cliente (
      telefono VARCHAR(50) NOT NULL,
      tipo VARCHAR(20) NOT NULL,
      datos JSONB,
      actualizado TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (telefono, tipo)
    );
  `);
  console.log('Tablas listas');
}

async function loginGimnasio() {
  const r = await fetch(`${GYM_API}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: process.env.GYM_USER, password: process.env.GYM_PASS }).toString(),
    signal: AbortSignal.timeout(120000),
  });
  if (!r.ok) throw new Error(`Login fallido: ${r.status}`);
  GYM_TOKEN = (await r.json()).access_token;
  console.log('Login exitoso');
}

async function loginConReintentos(intentos = 10, esperaInicial = 10000) {
  for (let i = 1; i <= intentos; i++) {
    try {
      await loginGimnasio();
      return;
    } catch (err) {
      console.error(`Login intento ${i}/${intentos}: ${err.message}`);
      if (i < intentos) await new Promise(r => setTimeout(r, Math.min(esperaInicial * i, 60000)));
    }
  }
  console.warn('Login fallido tras todos los intentos');
}

// ─── Red de seguridad: cualquier 401 de la API → re-login y reintento único ───
// Complementa el refresco programado de cada 12 h: aunque el token venza igual
// (ej. cambio de SECRET_KEY en el backend), el bot se recupera solo.
const _fetchOriginal = global.fetch;
global.fetch = async function (url, opts = {}) {
  const r = await _fetchOriginal(url, opts);
  const esApiGym = typeof url === 'string' && url.startsWith(GYM_API) && !url.includes('/login');
  if (esApiGym && r.status === 401) {
    console.warn('401 de la API (token vencido) → re-login y reintento');
    try { await loginGimnasio(); } catch (e) { return r; }
    const opts2 = { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${GYM_TOKEN}` } };
    return _fetchOriginal(url, opts2);
  }
  return r;
};

// Registra un evento del bot para el informe diario. No bloquea ni rompe
// el flujo si falla (el informe es importante, pero nunca más que operar).
function logActividad(tipo, detalle, monto = null, telefono = null) {
  pool.query(
    'INSERT INTO actividad (tipo, detalle, monto, telefono) VALUES ($1, $2, $3, $4)',
    [tipo, detalle, monto, telefono]
  ).catch(err => console.error('Error logActividad:', err.message));
}

// ── "Tomar el control": el bot queda mudo en una conversación ────────────────
async function botPausado(telefono) {
  try {
    const { rows } = await pool.query(
      `SELECT 1 FROM conversaciones_pausadas WHERE telefono = $1 AND pausado_hasta > NOW()`,
      [telefono]);
    return rows.length > 0;
  } catch (e) { return false; }
}
async function pausarBot(telefono, horas) {
  const h = Number(horas) > 0 ? Number(horas) : 3;
  await pool.query(
    `INSERT INTO conversaciones_pausadas (telefono, pausado_hasta)
     VALUES ($1, NOW() + ($2 || ' hours')::interval)
     ON CONFLICT (telefono) DO UPDATE SET pausado_hasta = NOW() + ($2 || ' hours')::interval`,
    [telefono, String(h)]);
}
async function reanudarBot(telefono) {
  await pool.query(`DELETE FROM conversaciones_pausadas WHERE telefono = $1`, [telefono]);
}

// ¿Este cliente ya tiene un pago esperando confirmación? (anti-duplicados)
async function hayPagoPendiente(clienteId) {
  const { rows } = await pool.query(
    `SELECT id FROM pagos_pendientes WHERE esperando_confirmacion = true AND cliente_id = $1`,
    [clienteId]
  );
  return rows.length > 0;
}

// ── PAGOS DEL CLIENTE: helpers únicos (modelos de pago simples) ──────────
const PLAN_TEXTO = { 1: '1 vez por semana', 2: '2 veces por semana', 3: '3 veces por semana' };
const PLAN_MONTO = { 1: 29000, 2: 35000, 3: 39000 };
const fmtPesos = n => Number(n).toLocaleString('es-AR');

// Monto del plan de la jugadora, para PROPONERLO ("¿pagaste $35.000?"). Solo es
// una sugerencia: el pago se encola únicamente si la jugadora responde SÍ, y
// después igual lo confirma Cosaco. Con beca no se sugiere (el monto varía).
async function montoSugeridoDe(cliente) {
  try {
    let c = cliente;
    if (!c || !c.id) return null;
    if (c.costo == null && c.plan == null) {
      const r = await fetch(`${GYM_API}/clientes/${c.id}`, { headers: { Authorization: `Bearer ${GYM_TOKEN}` }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) return null;
      c = await r.json();
    }
    if (c.beca) return null;
    const monto = Number(c.costo) || contextoLib.precioDe((await datosGimnasio()).precios, c.plan) || PLAN_MONTO[c.plan] || null;
    return monto ? { monto, planTexto: PLAN_TEXTO[c.plan] || null } : null;
  } catch { return null; }
}

// MODELO 1: la jugadora (ya identificada) avisó que pagó pero sin monto →
// le proponemos el monto de su plan; con un "sí" queda listo.
async function pedirMontoConSugerencia(remitente, cliente, metodo, intro) {
  const sug = await montoSugeridoDe(cliente);
  const nombre1 = String(cliente.nombre || '').split(' ')[0];
  montoPendiente.set(remitente, {
    clienteId: cliente.id, clienteNombre: cliente.nombre, metodo: metodo || 'Transferencia',
    montoSugerido: sug ? sug.monto : undefined,
  });
  const saludo = intro || `¡Gracias por avisar, ${nombre1}! 🏑`;
  if (sug) {
    await enviarWhatsApp(remitente,
      `${saludo}
¿Pagaste *$${fmtPesos(sug.monto)}*${sug.planTexto ? ` de tu plan (${sug.planTexto})` : ''}? Respondé *SÍ* o escribime el monto.`,
      cliente.nombre);
  } else {
    await enviarWhatsApp(remitente, `${saludo}
¿Cuánto pagaste? (ej: 35000)`, cliente.nombre);
  }
}

// Encola un pago de cliente para que Cosaco lo confirme. Único punto de entrada
// para los modelos simples. Devuelve 'duplicado' si ya había uno esperando.
async function encolarPagoCliente(remitente, cliente, monto, metodo) {
  if (!(Number(monto) > 0)) throw new Error('monto inválido');
  if (await hayPagoPendiente(cliente.id)) return 'duplicado';
  await pool.query(
    `INSERT INTO pagos_pendientes (cliente_id, cliente_nombre, cliente_from, monto, metodo) VALUES ($1, $2, $3, $4, $5)`,
    [cliente.id, cliente.nombre, remitente, monto, metodo || 'Transferencia']
  );
  const { rows: existing } = await pool.query(`SELECT COUNT(*) AS count FROM pagos_pendientes WHERE esperando_confirmacion = true`);
  if (parseInt(existing[0].count) <= 1) {
    const msg = `💰 ${cliente.nombre} - $${monto} - ${metodo || 'Transferencia'}\n¿Confirmás? SÍ o NO`;
    await twilioClient.messages.create({ from: TWILIO_FROM, to: jefeDe(remitente), body: msg });
    guardarMensaje(jefeDe(remitente), null, msg, 'agente');
  }
  return 'ok';
}

// Busca UNA ficha por nombre (coincidencia fuerte, con fallback de 2do nombre).
// Devuelve el cliente, 'varios' o null. Nunca adivina.
async function resolverClientePorNombre(nombre, remitente) {
  const buscado = guards.limpiarNombreBuscado(nombre) || nombre;
  const clientes = await ejecutarTool('get_clientes', { buscar: buscado }, remitente);
  let fuertes = guards.filtrarClientesPorNombre(buscado, clientes);
  if (fuertes.length === 0) {
    fuertes = (Array.isArray(clientes) ? clientes : []).filter(c => guards.nombreCoincide(c && c.nombre, buscado));
  }
  if (fuertes.length === 1) return fuertes[0];
  if (fuertes.length > 1) return 'varios';
  return null;
}

// MODELO 3: "Pagué 35000 por Emilia Medina [y 35000 por Sol Medina]".
// Resuelve cada nombre por coincidencia fuerte y encola cada pago. Devuelve true
// si manejó el mensaje (siempre, cuando hay al menos un nombre).
async function manejarPagosPorTerceros(remitente, terceros) {
  if (!GYM_TOKEN) await loginConReintentos(3, 3000);
  const ok = [], dup = [], noEnc = [], varios = [];
  for (const t of terceros) {
    const cli = await resolverClientePorNombre(t.nombre, remitente);
    if (!cli) { noEnc.push(t); continue; }
    if (cli === 'varios') { varios.push(t); continue; }
    if (!(t.monto > 0)) {
      if (terceros.length === 1) {
        await pedirMontoConSugerencia(remitente, cli, t.metodo, `¡Gracias! Encontré a ${cli.nombre} 🏑`);
        return true;
      }
      noEnc.push({ ...t, sinMonto: true, nombre: cli.nombre });
      continue;
    }
    const r = await encolarPagoCliente(remitente, cli, t.monto, t.metodo);
    (r === 'duplicado' ? dup : ok).push({ nombre: cli.nombre, monto: t.monto });
  }
  // Un solo nombre y no lo encontramos → seguir esperando el nombre correcto.
  if (terceros.length === 1 && (noEnc.length || varios.length)) {
    const t = terceros[0];
    pagosEsperandoNombre.set(remitente, { monto: t.monto || undefined, metodo: t.metodo });
    await enviarWhatsApp(remitente, varios.length
      ? `Hay varias jugadoras que coinciden con "${t.nombre}" 🤔 Pasame el nombre y apellido completos tal como está registrada.`
      : `No encontré a "${t.nombre}" en el sistema 🤔 Pasame el nombre y apellido de la jugadora tal como está registrada.`);
    return true;
  }
  let msg = '';
  if (ok.length) msg += `¡Gracias! Ya le avisé al equipo para confirmar:\n${ok.map(p => `• ${p.nombre} — $${fmtPesos(p.monto)}`).join('\n')}\n`;
  if (dup.length) msg += `Ya tenía registrado (en espera de confirmación): ${dup.map(p => p.nombre).join(', ')}\n`;
  for (const t of noEnc) msg += t.sinMonto ? `⚠️ Me falta el monto de ${t.nombre}\n` : `⚠️ No encontré a "${t.nombre}" — revisá cómo está registrada\n`;
  for (const t of varios) msg += `⚠️ Hay varias fichas de "${t.nombre}" — pasame el nombre completo\n`;
  msg += `En breve te confirmamos 🏑`;
  await enviarWhatsApp(remitente, msg.trim());
  return true;
}

function guardarMensaje(from, nombre, texto, rol, contentJson = null, media = null) {
  const textoFinal = (!texto || !texto.trim() || texto.trim().startsWith('[')) ? '[sin texto]' : texto;
  pool.query(
    'INSERT INTO conversaciones (telefono, nombre, rol, texto, content_json, media_url, media_type) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [from, nombre && nombre !== from ? nombre : null, rol, textoFinal,
     contentJson ? JSON.stringify(contentJson) : null,
     media?.url || null, media?.type || null]
  ).then(() => { try { notificarPanel(from); } catch { /* SSE opcional */ } })
   .catch(err => console.error('Error guardando mensaje:', err.message));
}

async function getHistorial(from) {
  const result = await pool.query(
    `SELECT rol, texto, content_json FROM conversaciones
     WHERE telefono = $1 AND rol IN ('cliente', 'agente')
     ORDER BY timestamp DESC LIMIT 20`,
    [from]
  );
  return result.rows.reverse().map(row => ({
    role: (row.rol === 'cliente' || row.rol === 'tool_result') ? 'user' : 'assistant',
    content: row.content_json ?? row.texto,
  }));
}

async function enviarWhatsApp(telefono, mensaje, nombre = null) {
  try {
    let tel = telefono.toString().replace(/\D/g, '');
    if (tel.startsWith('549')) tel = tel.slice(2);
    else if (tel.startsWith('54')) tel = tel.slice(2);
    const to = `whatsapp:+54${tel}`;
    await twilioClient.messages.create({ from: TWILIO_FROM, to, body: mensaje });
    guardarMensaje(to, nombre, mensaje, 'agente');
  } catch (err) {
    console.error(`Error enviando WhatsApp a ${telefono}:`, err.message);
  }
}

async function enviarTemplate(telefono, templateSid, variables, textoGuardar = '[Mensaje automático]', nombreGuardar = undefined) {
  console.log('enviarTemplate recibió telefono:', telefono);
  try {
    let to;
    if (telefono.startsWith('whatsapp:')) {
      to = telefono;
    } else {
      let tel = telefono.toString().replace(/\D/g, '');
      if (tel.startsWith('549')) tel = tel.slice(2);
      else if (tel.startsWith('54')) tel = tel.slice(2);
      to = `whatsapp:+54${tel}`;
    }
    console.log('Twilio params:', JSON.stringify({
      from: process.env.TWILIO_WHATSAPP_NUMBER,
      to,
      contentSid: templateSid,
      contentVariables: JSON.stringify(variables),
    }));
    await twilioClient.messages.create({
      from: process.env.TWILIO_WHATSAPP_NUMBER,
      to,
      contentSid: templateSid,
      contentVariables: JSON.stringify(variables),
    });
    guardarMensaje(to, nombreGuardar !== undefined ? nombreGuardar : (variables['1'] || null), textoGuardar, 'agente');
  } catch (err) {
    console.error(`Error enviando template a ${telefono}:`, err.message);
  }
}

async function buscarClientePorTelefono(telefono) {
  try {
    const cached = await pool.query('SELECT * FROM telefono_cliente WHERE telefono = $1', [telefono]);
    if (cached.rows.length > 0) return { id: cached.rows[0].cliente_id, nombre: cached.rows[0].cliente_nombre };
    let tel = telefono.replace(/\D/g, '');
    if (tel.startsWith('549')) tel = tel.slice(3);
    else if (tel.startsWith('54')) tel = tel.slice(2);
    const nac = tel.slice(-10);
    const headers = { Authorization: `Bearer ${GYM_TOKEN}` };
    // Estricto: buscar por el número nacional y quedarnos SOLO con quien coincide
    // exacto en los últimos 10 dígitos (sin match parcial que traía a otra persona).
    for (const buscar of [nac, `549${nac}`]) {
      const r = await fetch(`${GYM_API}/clientes?buscar=${buscar}`, { headers });
      const data = await r.json();
      const clientes = Array.isArray(data) ? data : [];
      const norm = s => String(s || '').replace(/\D/g, '').slice(-10);
      const exacto = clientes.find(c => norm(c.telefono) === nac);
      if (exacto) return exacto;
    }
    return null;
  } catch (err) {
    console.error('Error buscarClientePorTelefono:', err.message);
    return null;
  }
}

// Cobro por día (enero 2027): la renovación arranca el día que paga y vence a
// un mes de ese día (paga el 1/1 → vence el 1/2; paga el 31/1 → vence el 28/2).
// Antes se corría el vencimiento viejo un mes o se agrupaba al 5, 15 o 25.
function calcularFechaInicio(_cliente) {
  return vencLib.hoyAR();
}

function calcularFechaVencimiento(fecha_inicio) {
  return vencLib.sumarUnMes(fecha_inicio);
}

// Vencimiento = fecha de inicio + 1 mes (último día del mes si no existe).
function sumarUnMes(iso) {
  return vencLib.sumarUnMes(iso);
}
// ISO (yyyy-mm-dd) → dd/mm/yyyy para mostrarle a Cosaco.
function fmtFechaAR(iso) {
  if (!iso) return '—';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

function parsearFecha(fechaStr) {
  if (!fechaStr) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(fechaStr)) return fechaStr;
  const partes = fechaStr.split('/');
  if (partes.length === 3) {
    const dia = partes[0].padStart(2, '0');
    const mes = partes[1].padStart(2, '0');
    const anio = partes[2];
    return `${anio}-${mes}-${dia}`;
  }
  return fechaStr;
}

const SYSTEM_PROMPT = `Sos el asistente de Hockey Vivo. Respondés en español argentino, amable y breve.

REGLA N°1 — SI NO ENTENDÉS, DERIVÁ (NO IMPROVISES): si NO entendés qué pide el cliente, o es algo que no podés resolver con tus herramientas, o no estás 100% seguro de la respuesta, NO inventes ni improvises: llamá derivar_a_cosaco (con un resumen corto en "motivo") y NO le respondas NADA al cliente. Cosaco toma la conversación. Es MUCHO mejor derivar que dar una respuesta equivocada o confusa.

PAGOS (LEER CON ATENCIÓN):
Solo registrás un pago si el cliente DICE, con sus propias palabras, que YA pagó/transfirió/depositó/abonó. Ahí sí: si no dio el monto, preguntáselo; con nombre y monto, llamá consultar_pago_a_cosaco (poniendo en texto_cliente la frase textual donde dijo que pagó). Después: "Gracias! Ya le avisé al equipo, en breve te confirmamos 🏑".
NOMBRE DE LA JUGADORA: cuando pidas el nombre para un pago, aclarále SIEMPRE que necesitás el nombre y apellido de la JUGADORA tal como está registrada — muchos que escriben son el papá o la mamá y mandan su propio nombre. Decilo así: "Pasame el nombre y apellido de la jugadora tal como está registrada (si escribís por tu hija, es el nombre de ella, no el tuyo) 🏑". El mismo mensaje sirve aunque escriba la jugadora directamente.

PROHIBIDO registrar pagos en estos casos (NO son pagos):
- "Este mes no voy" / "no voy a ir" → es una baja/pausa, NO un pago.
- "Quiero pausar" / "me doy de baja" → gestión, NO un pago. Usá notificar_cosaco.
- "Gracias" / "dale" / "ok" → cortesía, NO un pago.
- "Te pago el viernes" / "esta semana paso" → promesa futura: NO llames ninguna tool, el sistema ya avisa solo. Respondé "Dale, cuando abones avisame 🏑".
NUNCA saques el monto del precio del plan. NUNCA inventes un pago que el cliente no mencionó. Ante la duda, NO registres: preguntá "¿ya hiciste el pago?" antes de hacer nada.
REGLA DE ORO: si estás por decirle al cliente "el equipo se va a contactar", "le aviso al equipo", "en breve te confirmamos" o cualquier variante, PRIMERO llamá notificar_cosaco con el motivo. Decirlo sin llamar la herramienta = nadie se entera y el cliente queda esperando para siempre. Esto aplica a: dudas que no podés resolver, quejas, pedidos especiales, problemas con turnos o cualquier situación que necesite a un humano.
REGLA DE ORO 2 — NUNCA CONFIRMES ALGO QUE NO SE EJECUTÓ: solo decís "listo/confirmado/registrado/asignado" si la herramienta correspondiente devolvió ok:true. Si no llamaste ninguna herramienta, o devolvió error/ok:false, NO afirmes que se hizo. Ante la duda, "en breve te confirmamos" + notificar_cosaco. Vale para pagos, turnos, inscripciones y bajas.
Si identificás al cliente por get_clientes, guardá el mapeo con guardar_telefono_cliente.

REGISTRO DE CLIENTES:
Cuando llega el mensaje de reserva con formato, verificá cupos con get_turnos y llamá guardar_registro_pendiente con los datos. Después preguntá: "¿Confirmás tu inscripción en Hockey Vivo?"

TURNOS:
Nunca confirmar un turno sin haber llamado gestionar_turnos_cliente Y recibido ok:true.
- Si la herramienta devuelve ok:true → recién ahí confirmá, mostrando día y horario.
- Si devuelve ok:false, error o requiere_autorizacion → NO digas que quedó asignado. Decí "lo estamos gestionando, en breve te confirmamos" y llamá notificar_cosaco con el motivo.
- Si es una persona NUEVA (no está en el sistema) que pide turnos, usá registrar_cliente_y_asignar_turno, NO gestionar_turnos_cliente. Nunca confirmes una inscripción sin que esa herramienta haya devuelto ok:true.
- Si la persona YA ESTÁ REGISTRADA (la encontrás por su teléfono/nombre) y te reenvía una inscripción o pide turnos nuevos: NO la registres de nuevo (evitá duplicar la ficha). Fijate la disponibilidad de lo que pide y preguntale qué quiere hacer: (a) CAMBIAR su turno actual por el nuevo, o (b) SUMAR un día y pasar al plan siguiente. Pasale los precios de los DATOS DEL GIMNASIO. Cuando elija, usá gestionar_turnos_cliente para el cambio y avisá a Cosaco con notificar_cosaco.

LÍMITE DE TURNOS:
- Ofrecé SOLO los planes que dicen los DATOS DEL GIMNASIO. Si un plan no figura ahí, no lo ofrezcas ni lo sugieras.
- Si alguien pide más turnos que el plan más grande que se ofrece: puede cambiar uno de sus turnos, o se le pide autorización a Cosaco (el sistema lo consulta solo cuando hace falta).
- Si tiene 3 turnos y pide otro, siempre preguntarle cuál quiere cambiar, nunca agregar.

INFORMACIÓN:
- Dirección: Moreno (N) 55 entre Andes y Rivadavia, Santiago del Estero
- Días, horarios, lugares libres, planes y precios: los que dicen los DATOS DEL GIMNASIO al final (salen del sistema en el momento). No uses otros.
- Métodos de pago: transferencia al alias *hockeyvivo* o efectivo en el gimnasio. Primera clase GRATIS.
- Requisitos: palo, botines, agua
- Cupos: https://hockeyvivo.up.railway.app/cupos

SI NO PODÉS RESOLVER ALGO: "Te paso con el equipo de Hockey Vivo, en breve te contactamos 🏑"

MODO SECRETARIO (solo número de Cosaco):
Sos su asistente administrativo. Usá las tools para:
- Buscar clientes: get_clientes
- Enviar templates: enviar_mensaje_cliente (recordatorio/mora/suspension/pago_confirmado/general)
- Mensajes masivos: enviar_mensaje_masivo
- Cambiar turnos: gestionar_turnos_cliente
Respondé de forma concisa confirmando lo que hiciste.

CARGA DE PAGOS POR COSACO: si Cosaco te pide registrar/cargar/anotar un pago de un alumno (sobre todo en efectivo que cobró en persona), llamá cargar_pago_cosaco con el nombre, el monto y el método. Eso lo ENCOLA y le pedís que confirme con SÍ o NO. No lo des por registrado hasta que Cosaco confirme.

LINK DEL GRUPO: si Cosaco pide "mandale el link del grupo a [nombre]", "enviá el grupo a [nombre]" o similar, llamá enviar_link_grupo con el nombre. Busca al cliente y le manda el link del grupo de WhatsApp del gimnasio. Exclusivo de Cosaco.

LISTA DE SEGUIMIENTO: los alumnos NUEVOS y los que REACTIVAN (ex-alumnos que vuelven) entran solos a la lista de seguimiento. Si Cosaco pide "anotá a Fulana en seguimiento", "poné a Juan en la lista" o similar, llamá agregar_a_seguimiento con el nombre. Todos los días hábiles a las 10 de la mañana el sistema revisa las asistencias nuevas de la lista y le escribe a cada uno: si vino, el mensaje de seguimiento con el cobro; si faltó, le pregunta si quiere mantener el turno (si dice que no, se la suspende; si dice que sí, se le guarda el turno sin reiniciar nada). Nadie sale de la lista por cumplir días: con más de 3 semanas sin pagar, se le pide a Cosaco autorización para suspender. El alumno sale de la lista SOLO cuando se registra su pago (es automático). Esto es exclusivo de Cosaco.

CONFIRMACIÓN DE PAGOS (CRÍTICO): vos NO confirmás ni registrás pagos, y NUNCA digas que confirmaste, registraste o notificaste un pago. Ese proceso es automático y va de a uno. Si Cosaco dice "confirmar", "confirmar pagos", "pendientes" o similar, el sistema ya lo maneja solo (no tenés que hacer nada). Si te pregunta por pagos pendientes, decile que escriba "pendientes" y el sistema los muestra de a uno para confirmar con SÍ o NO. Jamás inventes que un pago quedó confirmado.`;

const TOOLS = [
  {
    name: 'get_clientes',
    description: 'Busca clientes por nombre (con fallback sin acentos) o por estado.',
    input_schema: {
      type: 'object',
      properties: {
        estado: { type: 'string', description: 'Filtrar: Vigente, Vencido, Suspendido' },
        buscar: { type: 'string', description: 'Buscar por nombre o teléfono' },
      },
      required: [],
    },
  },
  {
    name: 'get_turnos',
    description: 'Lista turnos con IDs, días, horarios, niveles y cupos. Sin lista de alumnos.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'registrar_cliente_y_asignar_turno',
    description: 'Crea un cliente nuevo y le asigna turnos. Si el teléfono ya corresponde a un cliente (aunque figure Vencido o Suspendido), NO crea uno nuevo: reutiliza la ficha existente y devuelve ya_existia/estado_anterior. Usala también cuando vuelve un ex-alumno.',
    input_schema: {
      type: 'object',
      properties: {
        nombre: { type: 'string' },
        apellido: { type: 'string' },
        telefono: { type: 'string' },
        fecha_nacimiento: { type: 'string', description: 'YYYY-MM-DD (opcional)' },
        club: { type: 'string', description: 'Club (opcional)' },
        turno_ids: { type: 'array', items: { type: 'integer' } },
      },
      required: ['nombre', 'apellido', 'telefono', 'turno_ids'],
    },
  },
  {
    name: 'gestionar_turnos_cliente',
    description: 'Agrega o quita turnos a un cliente existente.',
    input_schema: {
      type: 'object',
      properties: {
        cliente_id: { type: 'integer' },
        turno_ids_agregar: { type: 'array', items: { type: 'integer' } },
        turno_ids_quitar: { type: 'array', items: { type: 'integer' } },
      },
      required: ['cliente_id'],
    },
  },
  {
    name: 'suspender_cliente',
    description: 'Suspende a un cliente. Solo cuando Cosaco confirme explícitamente.',
    input_schema: {
      type: 'object',
      properties: {
        cliente_id: { type: 'integer' },
        cliente_nombre: { type: 'string' },
      },
      required: ['cliente_id', 'cliente_nombre'],
    },
  },
  {
    name: 'derivar_a_cosaco',
    description: 'USALA cuando NO entendés lo que pide el cliente, o es algo que NO podés resolver con tus otras herramientas (un reclamo, una consulta rara o ambigua, un tema que no manejás, o cualquier cosa donde no estés SEGURO de la respuesta). Regla de oro: si no estás seguro, NO inventes ni improvises una respuesta — llamá esta herramienta. Cuando la llames, NO le respondas NADA al cliente: Cosaco (el equipo) va a tomar la conversación y responderle. Poné en "motivo" un resumen corto de qué pidió el cliente.',
    input_schema: {
      type: 'object',
      properties: {
        motivo: { type: 'string', description: 'Resumen corto de lo que pidió el cliente y no pudiste resolver/entender' },
      },
      required: ['motivo'],
    },
  },
  {
    name: 'notificar_cosaco',
    description: 'Envía un aviso por WhatsApp a Cosaco (el dueño). USALA SIEMPRE que: (a) el cliente necesite algo que no podés resolver vos, (b) estés por decirle al cliente "el equipo se va a contactar" o "le aviso al equipo" — si decís eso sin llamar esta herramienta, NADIE se entera y el cliente queda colgado. NO la uses para pagos ya realizados (para eso está consultar_pago_a_cosaco) ni para promesas de pago futuro (eso lo avisa el sistema automáticamente).',
    input_schema: {
      type: 'object',
      properties: {
        motivo: { type: 'string', description: 'Qué pasó y qué se necesita, en una frase' },
        cliente_nombre: { type: 'string', description: 'Nombre del cliente si se conoce' },
      },
      required: ['motivo'],
    },
  },
  {
    name: 'consultar_pago_a_cosaco',
    description: 'Registra un pago YA REALIZADO y lo manda a confirmar a Cosaco. USAR SOLO si el cliente dijo con sus propias palabras que pagó/transfirió/depositó/abonó, Y dio un monto concreto. NUNCA la uses por: "no voy", "quiero pausar", "gracias", "me doy de baja" o cualquier frase que no sea un pago. NUNCA saques el monto del precio del plan: tiene que haberlo dicho el cliente.',
    input_schema: {
      type: 'object',
      properties: {
        cliente_id: { type: 'integer' },
        cliente_nombre: { type: 'string' },
        monto: { type: 'number', description: 'El monto que el cliente dijo haber pagado. Prohibido inventarlo o deducirlo del plan.' },
        metodo: { type: 'string', description: 'Efectivo o Transferencia' },
        texto_cliente: { type: 'string', description: 'La frase TEXTUAL del cliente donde dice que pagó (ej: "ya transferí 35000"). Obligatoria: si el cliente no dijo que pagó, no llames esta herramienta.' },
      },
      required: ['cliente_id', 'cliente_nombre', 'monto', 'metodo', 'texto_cliente'],
    },
  },
  {
    name: 'cargar_pago_cosaco',
    description: 'SOLO para Cosaco (el dueño): carga un pago que Cosaco indica —sobre todo pagos en efectivo que recibió en persona— y lo deja para que él lo reconfirme con SÍ. Usala cuando Cosaco dice cosas como "registrá/cargá/anotá un pago en efectivo a Juan de 35000", "Juan me pagó 42000 en efectivo", "cobré 35000 a María". Encola el pago; NO lo des por registrado hasta que Cosaco confirme con SÍ.',
    input_schema: {
      type: 'object',
      properties: {
        cliente_nombre: { type: 'string', description: 'Nombre del alumno que pagó' },
        monto: { type: 'number', description: 'Monto que indicó Cosaco' },
        metodo: { type: 'string', description: 'Efectivo o Transferencia (por defecto Efectivo si Cosaco no aclara)' },
      },
      required: ['cliente_nombre', 'monto'],
    },
  },
  {
    name: 'enviar_link_grupo',
    description: 'SOLO para Cosaco (el dueño): le envía a un cliente el link del grupo de WhatsApp del gimnasio. Usala cuando Cosaco dice cosas como "mandale el link del grupo a Sofía", "enviá el grupo a Juan", "pasale el grupo de whatsapp a María". Busca al cliente por nombre y le manda el link.',
    input_schema: {
      type: 'object',
      properties: {
        cliente_nombre: { type: 'string', description: 'Nombre del cliente al que enviar el link del grupo' },
      },
      required: ['cliente_nombre'],
    },
  },
  {
    name: 'agregar_a_seguimiento',
    description: 'SOLO para Cosaco (el dueño): agrega un alumno a la LISTA DE SEGUIMIENTO de conversión. Usala cuando Cosaco dice cosas como "anotá a Fulana en seguimiento", "poné a Juan en la lista", "agregá a María para hacerle seguimiento", o cuando indica que un ex-alumno volvió y hay que seguirlo. Mientras el alumno esté en la lista, cada asistencia nueva dispara un mensaje (presente: seguimiento con cobro; ausente: si quiere mantener el turno). Sale de la lista SOLO cuando se registra su pago.',
    input_schema: {
      type: 'object',
      properties: {
        cliente_nombre: { type: 'string', description: 'Nombre del alumno a agregar a seguimiento' },
      },
      required: ['cliente_nombre'],
    },
  },
  {
    name: 'guardar_registro_pendiente',
    description: 'Guarda datos de inscripción antes del ¿Confirmás?. Llamar SIEMPRE antes.',
    input_schema: {
      type: 'object',
      properties: {
        telefono: { type: 'string' },
        nombre: { type: 'string' },
        apellido: { type: 'string' },
        fecha_nacimiento: { type: 'string' },
        whatsapp: { type: 'string' },
        club: { type: 'string' },
        turno_ids: { type: 'array', items: { type: 'integer' } },
      },
      required: ['telefono', 'nombre', 'turno_ids'],
    },
  },
  {
    name: 'guardar_telefono_cliente',
    description: 'Mapea número de teléfono a cliente identificado durante la conversación.',
    input_schema: {
      type: 'object',
      properties: {
        telefono: { type: 'string' },
        cliente_id: { type: 'integer' },
        cliente_nombre: { type: 'string' },
      },
      required: ['telefono', 'cliente_id', 'cliente_nombre'],
    },
  },
  {
    name: 'enviar_mensaje_cliente',
    description: 'Envía un mensaje de WhatsApp a un cliente. Para un mensaje personalizado usá template_tipo "general" (va como texto libre con lo que pongas en "mensaje"). NO existe confirmación de pagos acá: los pagos los confirma Cosaco.',
    input_schema: {
      type: 'object',
      properties: {
        cliente_id: { type: 'integer' },
        template_tipo: {
          type: 'string',
          enum: ['recordatorio', 'mora', 'suspension', 'general'],
        },
        mensaje: { type: 'string', description: 'Requerido para general (texto libre)' },
      },
      required: ['cliente_id', 'template_tipo'],
    },
  },
  {
    name: 'enviar_mensaje_masivo',
    description: 'Envía template a todos los clientes de un día de la semana.',
    input_schema: {
      type: 'object',
      properties: {
        dia_semana: { type: 'string', description: 'lunes, martes, miercoles, jueves, viernes' },
        mensaje: { type: 'string' },
      },
      required: ['dia_semana', 'mensaje'],
    },
  },
];

async function ejecutarTool(nombre, input, remitente) {
  const headers = { Authorization: `Bearer ${GYM_TOKEN}`, 'Content-Type': 'application/json' };
  try {
    if (nombre === 'get_clientes') {
      const params = new URLSearchParams();
      if (input.estado) params.append('estado', input.estado);
      if (input.buscar?.match(/^\d+$/)) {
        params.set('buscar', input.buscar.replace(/^549/, '').replace(/^54/, '').slice(-8));
      } else if (input.buscar) {
        params.append('buscar', input.buscar);
      }
      const buscar = async (termino) => {
        const p = new URLSearchParams();
        if (input.estado) p.append('estado', input.estado);
        p.append('buscar', termino);
        const r = await fetch(`${GYM_API}/clientes?${p}`, { headers });
        const d = await r.json();
        return Array.isArray(d) ? d : [];
      };
      let res = await fetch(`${GYM_API}/clientes?${params}`, { headers });
      let data = await res.json();
      let resultados = Array.isArray(data) ? data : [];
      if (resultados.length > 0) return resultados;
      if (input.buscar && !input.buscar.match(/^\d+$/)) {
        const sinAcentos = input.buscar.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        if (sinAcentos !== input.buscar) {
          resultados = await buscar(sinAcentos);
          if (resultados.length > 0) return resultados;
        }
        const palabras = sinAcentos.split(' ').filter(p => p.length > 2);
        for (const p of palabras) {
          resultados = await buscar(p);
          if (resultados.length > 0) return resultados;
        }
        for (const p of palabras) {
          if (p.length > 4) {
            resultados = await buscar(p.slice(0, 4));
            if (resultados.length > 0) return resultados;
          }
        }
      }
      return resultados;
    }

    if (nombre === 'get_turnos') {
      const r = await fetch(`${GYM_API}/turnos`, { headers });
      const data = await r.json();
      return (Array.isArray(data) ? data : []).map(t => ({
        id: t.id, dia_semana: t.dia_semana, hora_inicio: t.hora_inicio,
        nivel: t.nivel, cupo_maximo: t.cupo_maximo, cupo_usado: t.cupo_usado,
        bloqueado: !!t.bloqueado,
        // Un turno bloqueado NUNCA está disponible, aunque tenga cupo libre
        disponible: !t.bloqueado && t.cupo_usado < t.cupo_maximo,
      }));
    }

    if (nombre === 'registrar_cliente_y_asignar_turno') {
      const nombreCompleto = guards.capitalizarNombre(`${input.nombre || ''} ${input.apellido || ''}`);
      // Todo o nada: si un turno no entra (lleno/bloqueado), se deshacen los que
      // sí entraron, así no quedan asignaciones que nadie le confirmó.
      const asignarTurnos = async (cliente_id, turno_ids) => {
        const api = turnosLib.clienteApiTurnos(fetch, GYM_API, headers, cliente_id);
        const res = await turnosLib.aplicarCambioTurnos(api, { agregarIds: turno_ids || [] });
        if (res.ok) return { asignados: [...res.agregados, ...res.yaTenia], errores: [] };
        return { asignados: [], errores: res.fallidos.map(f => `turno ${f.turno_id}: ${f.detalle}`) };
      };
      // FIX duplicados: deduplicar SOLO por el teléfono de la persona que se
      // anota (input.telefono), NUNCA por el de quien escribe (remitente).
      // Antes usaba también remitente: si un padre anotaba a su hija —o Cosaco
      // probaba desde su celu— reutilizaba el cliente mapeado al remitente y la
      // persona nueva NUNCA se creaba (los turnos iban a otro). Bug real.
      const telReg = input.telefono;
      let existente = null;
      try {
        const { rows } = await pool.query('SELECT cliente_id FROM telefono_cliente WHERE telefono = $1', [telReg]);
        if (rows.length > 0) {
          const rCli = await fetch(`${GYM_API}/clientes/${rows[0].cliente_id}`, { headers });
          if (rCli.ok) existente = await rCli.json();
        }
      } catch (e) { console.warn('lookup telefono_cliente:', e.message); }
      if (!existente) {
        const rBuscar = await fetch(`${GYM_API}/clientes?buscar=${encodeURIComponent(telReg)}`, { headers });
        const existentes = await rBuscar.json();
        existente = Array.isArray(existentes) && existentes.length > 0 ? existentes[0] : null;
      }
      // Seguridad: si lo "encontrado" no comparte los últimos 8 dígitos del
      // teléfono que se está registrando, NO lo reutilizamos (evita agarrar a
      // otra persona por un match flojo del buscador).
      if (existente) {
        const soloNum = s => String(s || '').replace(/\D/g, '').slice(-8);
        if (soloNum(existente.telefono) !== soloNum(telReg)) existente = null;
      }
      if (!existente) {
        const body = { nombre: nombreCompleto, telefono: input.telefono };
        if (input.fecha_nacimiento) body.fecha_nacimiento = input.fecha_nacimiento;
        if (input.club) body.club = input.club;
        const rNuevo = await fetch(`${GYM_API}/clientes`, { method: 'POST', headers, body: JSON.stringify(body) });
        if (!rNuevo.ok) return { ok: false, error: `No se pudo crear: ${await rNuevo.text()}` };
        const nuevo = await rNuevo.json();
        const { asignados, errores } = await asignarTurnos(nuevo.id, input.turno_ids);
        if (errores.length) return { ok: false, error: errores.join(', ') };
        logActividad('cliente_nuevo', nombreCompleto, null, input.telefono);
        if (asignados.length) logActividad('turnos_asignados', `${nombreCompleto}: ${asignados.length} turno(s)`, asignados.length, input.telefono);
        // Cliente NUEVO → entra a la lista de seguimiento (conversión). Sale sólo al pagar.
        try { await fetch(`${GYM_API}/clientes/${nuevo.id}/seguimiento`, { method: 'POST', headers }); }
        catch (e) { console.warn('alta seguimiento (nuevo):', e.message); }
        return { ok: true, nuevo: true, cliente_id: nuevo.id, nombre: nombreCompleto, turnos_asignados: asignados };
      }
      const { asignados, errores } = await asignarTurnos(existente.id, input.turno_ids);
      if (errores.length) return { ok: false, error: errores.join(', ') };
      if (asignados.length) logActividad('turnos_asignados', `${existente.nombre}: ${asignados.length} turno(s)`, asignados.length, input.telefono);
      const eraInactivo = existente.estado === 'Suspendido' || existente.estado === 'Vencido';
      if (eraInactivo) logActividad('cliente_volvio', `${existente.nombre} (estaba ${existente.estado})`, null, input.telefono);
      if (eraInactivo) {
        // El cliente vuelve, se le asignan turnos, PERO sigue figurando como estaba
        // (Suspendido/Vencido) y entra a seguimiento. Recién queda Vigente cuando se
        // registra su pago — ahí el bot pide confirmar la fecha de inicio (= última
        // asistencia). NO se reactiva acá.
        try { await fetch(`${GYM_API}/clientes/${existente.id}/seguimiento`, { method: 'POST', headers }); }
        catch (e) { console.warn('alta seguimiento (reactivado):', e.message); }
        try {
          await enviarWhatsApp(jefeDe(remitente),
            `🔄 ${existente.nombre} (estado: ${existente.estado}) volvió y pidió turnos. Se reutilizó su ficha existente (no se duplicó) y quedó en *seguimiento*.\n\nSigue figurando como ${existente.estado}. Cuando registres su pago, te voy a pedir que confirmes la fecha de inicio (su última asistencia).`);
        } catch (e) { console.warn('aviso reactivacion:', e.message); }
      }
      return { ok: true, cliente_id: existente.id, nombre: existente.nombre,
               ya_existia: true, estado_anterior: existente.estado, reactivado: eraInactivo,
               turnos_asignados: asignados };
    }

    if (nombre === 'gestionar_turnos_cliente') {
      const agregarIds = (input.turno_ids_agregar || []).slice();
      const quitarIds = (input.turno_ids_quitar || []).slice();
      if (agregarIds.length > 0) {
        // Contar sus turnos ANTES de tocar nada (antes se quitaba primero y,
        // si después hacía falta autorización o el nuevo estaba lleno, ya
        // había perdido el turno viejo).
        const rCli = await fetch(`${GYM_API}/clientes/${input.cliente_id}`, { headers });
        const cliData = await rCli.json();
        const turnosActuales = (cliData.turnos || []).length;
        const turnosPost = turnosActuales - quitarIds.length + agregarIds.length;
        const evaluacion = turnosLib.evaluarCantidadTurnos({
          actuales: turnosActuales, quitar: quitarIds.length, agregar: agregarIds.length,
          maxSinAutorizacion: (await datosGimnasio()).maxSinAutorizacion });

        if (evaluacion === 'limite') {
          return { ok: false, limite: true, mensaje: `${cliData.nombre} ya tiene ${turnosActuales} turnos. Preguntale cuál quiere cambiar.` };
        }
        if (evaluacion === 'autorizacion') {
          // Supera el límite → guardar TODOS los turnos pedidos y pedir
          // autorización. No se quita ni se asigna nada hasta que Cosaco diga SÍ.
          tercerTurnoPendiente.set(jefeDe(remitente), {
            clienteId: input.cliente_id,
            clienteNombre: input.cliente_nombre || cliData.nombre,
            turnoIds: agregarIds,
            quitarIds,
            clienteFrom: remitente,
          });
          await enviarWhatsApp(jefeDe(remitente),
            `⚠️ ${cliData.nombre} tiene ${turnosActuales} turno(s) y pide agregar ${agregarIds.length} más (quedaría con ${turnosPost}). ¿Autorizás TODOS? SÍ o NO`);
          return { ok: false, requiere_autorizacion: true, mensaje: 'Tu solicitud fue enviada al equipo para autorización. En breve te confirmamos 🏑' };
        }
      }
      // Todo o nada: primero los nuevos; el viejo se quita solo si entraron todos.
      const api = turnosLib.clienteApiTurnos(fetch, GYM_API, headers, input.cliente_id);
      const res = await turnosLib.aplicarCambioTurnos(api, { agregarIds, quitarIds });
      if (!res.ok) {
        if (res.noDeshechos.length) {
          await enviarWhatsApp(jefeDe(remitente),
            `⚠️ Cliente ${input.cliente_nombre || input.cliente_id}: falló un cambio de turno y no pude deshacer los turnos ${res.noDeshechos.join(', ')}. Revisá la grilla.`).catch(() => {});
        }
        return { ok: false, resultados: res,
          instruccion: `NO se hizo el cambio (fallaron: ${res.fallidos.map(f => f.turno_id + (f.detalle ? ' — ' + f.detalle : '')).join(', ')}). Sus turnos actuales quedaron como estaban. NO confirmes al cliente. Decile que el equipo lo está gestionando y llamá notificar_cosaco.` };
      }
      if (res.fallosQuitar.length) {
        return { ok: false, resultados: res,
          instruccion: `Se asignaron los turnos nuevos, pero NO se pudo quitar ${res.fallosQuitar.map(f => f.turno_id).join(', ')}. Decile al cliente que el turno nuevo quedó y que el equipo revisa el viejo, y llamá notificar_cosaco.` };
      }
      return { ok: true, resultados: res };
    }

    if (nombre === 'suspender_cliente') {
      const r = await fetch(`${GYM_API}/clientes/${input.cliente_id}/suspender`, { method: 'DELETE', headers });
      if (!r.ok) return { error: `Error: ${await r.text()}` };
      return { ok: true, nombre: input.cliente_nombre };
    }

    if (nombre === 'derivar_a_cosaco') {
      // La IA no entendió / no puede resolver → avisar a Cosaco y NO responder al
      // cliente. Solo para clientes (si escribe Cosaco, no tiene sentido avisarse).
      if (esOperador(remitente)) {
        return { ok: true, instruccion: 'Respondé normalmente (esto lo escribió un operador).' };
      }
      const cli = await buscarClientePorTelefono(remitente).catch(() => null);
      const quien = cli ? cli.nombre : String(remitente).replace('whatsapp:', '');
      const ultimo = derivacionAvisada.get(remitente) || 0;
      if (Date.now() - ultimo > 20 * 60000) { // throttle 20 min por cliente
        derivacionAvisada.set(remitente, Date.now());
        await enviarWhatsApp(jefeDe(remitente),
          `🤖❓ No supe responderle a *${quien}*.\nPidió: "${String(input.motivo || '').slice(0, 220)}"\n(De: ${String(remitente).replace('whatsapp:', '')})\n\nTomá vos la conversación y respondele 🏑`).catch(() => {});
        logActividad('no_entendio', `${quien}: ${String(input.motivo || '').slice(0, 80)}`, null, remitente);
      }
      return { ok: true, derivado: true, instruccion: 'Ya avisé a Cosaco. NO le respondas NADA al cliente (ni un saludo).' };
    }

    if (nombre === 'notificar_cosaco') {
      const quien = input.cliente_nombre ? `${input.cliente_nombre}: ` : '';
      const desde = remitente && !esOperador(remitente)
        ? `\n(De: ${String(remitente).replace('whatsapp:', '')})` : '';
      await enviarWhatsApp(jefeDe(remitente), `📣 ${quien}${input.motivo}${desde}`);
      logActividad('aviso_cosaco', `${quien}${input.motivo}`, null, remitente);
      return { ok: true, avisado: true, nota: 'Cosaco ya fue notificado. Ahora sí podés decirle al cliente que el equipo está al tanto.' };
    }

    if (nombre === 'consultar_pago_a_cosaco') {
      const metodo = input.metodo || 'Transferencia';
      // FIX: nunca confirmar pagos de $0.
      const monto = Number(input.monto);
      if (!monto || monto <= 0) {
        return { ok: false, rechazado: true,
          error: 'Monto inválido o $0. Esta herramienta es SOLO para pagos ya realizados con monto concreto. Si el cliente va a pagar más adelante, no registres nada.' };
      }
      // FIX pagos inventados: la frase del cliente debe SONAR a pago. Si el bot
      // "alucina" un pago en una charla que no lo menciona (ej: "no voy este
      // mes", "gracias"), el texto_cliente no va a contener palabras de pago y
      // se rechaza. Candado de código contra confirmaciones fantasma.
      if (!guards.suenaAPago(input.texto_cliente)) {
        return { ok: false, rechazado: true,
          error: 'RECHAZADO: no hay evidencia de que el cliente haya pagado. El texto_cliente no menciona un pago. NO inventes pagos: si el cliente no dijo que pagó, no registres nada y seguí la conversación normal.' };
      }
      // BLINDAJE cliente_id: la IA a veces manda 0 o un id inventado. Nunca
      // encolamos con un id inválido. Si viene mal, lo resolvemos por el NOMBRE.
      let cid = Number(input.cliente_id);
      let cnombre = input.cliente_nombre;
      if (!cid || cid <= 0) {
        if (!GYM_TOKEN) await loginConReintentos(3, 3000);
        const clientes = await ejecutarTool('get_clientes', { buscar: guards.limpiarNombreBuscado(input.cliente_nombre) || input.cliente_nombre }, remitente);
        const fuertes = guards.filtrarClientesPorNombre(input.cliente_nombre, clientes);
        if (fuertes.length === 1) { cid = fuertes[0].id; cnombre = fuertes[0].nombre; }
        else {
          return { ok: false, rechazado: true,
            error: `No pude identificar una ficha única para "${input.cliente_nombre}". Pedile el nombre y apellido completos tal como está registrada y NO registres el pago hasta identificarla.` };
        }
      }
      // FIX: no duplicar. Si ya hay una confirmación pendiente para este
      // cliente, no se inserta otra (evita que Cosaco reciba el mismo pago 2 veces).
      const { rows: dup } = await pool.query(
        `SELECT id, monto FROM pagos_pendientes WHERE esperando_confirmacion = true AND cliente_id = $1`,
        [cid]
      );
      if (dup.length > 0) {
        return { ok: true, ya_pendiente: true,
          mensaje: `Ya hay una confirmación pendiente para este cliente ($${dup[0].monto}). No se duplicó el aviso.` };
      }
      await pool.query(
        `INSERT INTO pagos_pendientes (cliente_id, cliente_nombre, cliente_from, monto, metodo) VALUES ($1, $2, $3, $4, $5)`,
        [cid, cnombre, remitente, monto, metodo]
      );
      const { rows } = await pool.query(`SELECT COUNT(*) AS count FROM pagos_pendientes WHERE esperando_confirmacion = true`);
      if (parseInt(rows[0].count) > 1) return { ok: true, encolado: true };
      const msg = `💰 Confirmacion de pago\nCliente: ${cnombre}\nMonto: $${input.monto}\nMetodo: ${metodo}\n¿Confirmas? SI o NO`;
      try {
        await twilioClient.messages.create({ from: TWILIO_FROM, to: jefeDe(remitente), body: msg });
        guardarMensaje(jefeDe(remitente), null, msg, 'agente');
      } catch (err) {
        console.error('Error notificando pago a Cosaco:', err.message);
      }
      return { ok: true, enviado_a_cosaco: true };
    }

    if (nombre === 'cargar_pago_cosaco') {
      // Exclusivo de Cosaco: carga un pago (típicamente efectivo) para que él lo
      // reconfirme con SÍ. Seguro: solo encola, la confirmación real es de Cosaco.
      if (!esOperador(remitente)) {
        return { ok: false, error: 'Solo Cosaco puede cargar pagos de esta forma.' };
      }
      const monto = Number(input.monto);
      if (!guards.montoValido(monto)) {
        return { ok: false, error: 'Falta el monto o es inválido. Preguntale a Cosaco cuánto pagó.' };
      }
      const metodo = /efectivo/i.test(input.metodo || '') ? 'Efectivo'
                   : /transfer/i.test(input.metodo || '') ? 'Transferencia' : 'Efectivo';
      if (!GYM_TOKEN) await loginConReintentos(3, 3000);
      const nombreLimpio = guards.limpiarNombreBuscado(input.cliente_nombre) || input.cliente_nombre;
      const clientes = await ejecutarTool('get_clientes', { buscar: nombreLimpio }, remitente);
      const fuertes = guards.filtrarClientesPorNombre(nombreLimpio, clientes);

      // Varias fichas con ese nombre (duplicados) → NO adivinar. Guardar selección
      // y pedirle a Cosaco el número; el handler determinístico toma la respuesta.
      if (fuertes.length > 1) {
        seleccionPagoPendiente.set(remitente, { candidatos: fuertes, monto, metodo });
        let msg = `Hay ${fuertes.length} fichas de "${input.cliente_nombre}". ¿Cuál? Respondé el número:\n`;
        fuertes.forEach((c, i) => { msg += `${i + 1}. ${c.nombre}${c.estado ? ' — ' + c.estado : ''}\n`; });
        await enviarWhatsApp(remitente, msg.trim());
        return { ok: true, requiere_seleccion: true,
          instruccion: 'Ya le mostré a Cosaco las fichas duplicadas y le pedí que elija el número. NO agregues nada, NO encolaste ningún pago todavía.' };
      }
      if (fuertes.length === 0) {
        return { ok: false, error: `No encontré una ficha que coincida con "${input.cliente_nombre}" (nombre y apellido). Verificá el nombre completo.` };
      }
      const cli = fuertes[0];
      await encolarPagoConfirmable(remitente, cli, monto, metodo);
      return { ok: true, encolado: true, cliente: cli.nombre, monto, metodo,
        instruccion: `Pago encolado y ya le pedí a Cosaco que confirme con SÍ o NO. NO agregues otra confirmación ni digas que quedó registrado.` };
    }

    if (nombre === 'enviar_link_grupo') {
      // Exclusivo de Cosaco: manda el link del grupo de WhatsApp a un cliente.
      if (!esOperador(remitente)) {
        return { ok: false, error: 'Solo Cosaco puede enviar el link del grupo.' };
      }
      if (!GYM_TOKEN) await loginConReintentos(3, 3000);
      const nombreLimpio = guards.limpiarNombreBuscado(input.cliente_nombre) || input.cliente_nombre;
      const clientes = await ejecutarTool('get_clientes', { buscar: nombreLimpio }, remitente);
      const fuertes = guards.filtrarClientesPorNombre(nombreLimpio, clientes);
      if (fuertes.length === 0) {
        return { ok: false, error: `No encontré a "${input.cliente_nombre}". Verificá el nombre completo.` };
      }
      if (fuertes.length > 1) {
        return { ok: false, error: `Hay varias fichas de "${input.cliente_nombre}". Decime nombre y apellido completo para no equivocarme.` };
      }
      const cli = fuertes[0];
      if (!cli.telefono) return { ok: false, error: `${cli.nombre} no tiene teléfono cargado.` };
      let tel = String(cli.telefono).replace(/\D/g, '');
      if (tel.startsWith('549')) tel = tel.slice(3);
      else if (tel.startsWith('54')) tel = tel.slice(2);
      const to = `whatsapp:+549${tel}`;
      const nombre1 = cli.nombre.split(' ')[0];
      const texto = `¡Hola ${nombre1}! 🏑 Sumate al grupo de WhatsApp de Hockey Vivo Gym para enterarte de todo 👇\n${GRUPO_WHATSAPP}\n¡Te esperamos!`;
      try {
        await twilioClient.messages.create({ from: TWILIO_FROM, to, body: texto });
        guardarMensaje(to, cli.nombre, texto, 'agente-cosaco');
        logActividad('link_grupo', cli.nombre, null, to);
        return { ok: true, enviado_a: cli.nombre, instruccion: `Ya le mandé el link del grupo a ${cli.nombre}. Confirmáselo a Cosaco.` };
      } catch (err) {
        const fueraVentana = err.code === 63016 || /24 hour|freeform/i.test(err.message || '');
        return { ok: false, error: fueraVentana
          ? `No se pudo enviar a ${cli.nombre}: pasaron +24h desde su último mensaje, WhatsApp no deja escribir libre. Tiene que escribir primero.`
          : (err.message || 'Error enviando el link') };
      }
    }

    if (nombre === 'agregar_a_seguimiento') {
      // Exclusivo de Cosaco: agrega un alumno a la lista de seguimiento de conversión.
      if (!esOperador(remitente)) {
        return { ok: false, error: 'Solo Cosaco puede anotar alumnos en seguimiento.' };
      }
      if (!GYM_TOKEN) await loginConReintentos(3, 3000);
      const clientes = await ejecutarTool('get_clientes', { buscar: input.cliente_nombre }, remitente);
      if (!Array.isArray(clientes) || clientes.length === 0) {
        return { ok: false, error: `No encontré a "${input.cliente_nombre}" en el sistema. Verificá el nombre.` };
      }
      const cli = clientes[0];
      const r = await fetch(`${GYM_API}/clientes/${cli.id}/seguimiento`, { method: 'POST', headers });
      if (!r.ok) return { ok: false, error: `No se pudo agregar: ${await r.text()}` };
      logActividad('seguimiento_alta', cli.nombre, null, cli.telefono);
      return { ok: true, cliente: cli.nombre,
        instruccion: `${cli.nombre} quedó en la lista de seguimiento. Cada asistencia nueva le dispara un mensaje automático. Sale de la lista al registrarse su pago.` };
    }

    if (nombre === 'guardar_registro_pendiente') {
      // BUG CRÍTICO CORREGIDO: se guardaba bajo input.telefono (el número de la
      // persona que se anota), pero la confirmación "Sí" se busca por `remitente`
      // (quien escribe). Si un padre anota a su hija —o Cosaco prueba desde su
      // celu— los números no coincidían, el registro NO se encontraba al
      // confirmar, y la IA fabricaba un "todo listo" sin crear a nadie.
      // Ahora se guarda SIEMPRE bajo `remitente` (quien va a confirmar).
      await pool.query(
        'INSERT INTO registros_pendientes (telefono, datos) VALUES ($1, $2) ON CONFLICT (telefono) DO UPDATE SET datos = $2, timestamp = NOW()',
        [remitente, JSON.stringify(input)]
      );
      return { ok: true };
    }

    if (nombre === 'guardar_telefono_cliente') {
      await pool.query(
        `INSERT INTO telefono_cliente (telefono, cliente_id, cliente_nombre) VALUES ($1, $2, $3)
         ON CONFLICT (telefono) DO UPDATE SET cliente_id = $2, cliente_nombre = $3, updated_at = NOW()`,
        [input.telefono, input.cliente_id, input.cliente_nombre]
      );
      return { ok: true };
    }

    if (nombre === 'enviar_mensaje_cliente') {
      const rCli = await fetch(`${GYM_API}/clientes/${input.cliente_id}`, { headers });
      const cliente = await rCli.json();
      if (!cliente.telefono) return { error: 'Sin teléfono registrado' };
      const nombre1 = cliente.nombre.split(' ')[0];

      // FIX mensaje "random": para un mensaje PERSONALIZADO de Cosaco (general)
      // se envía EXACTAMENTE lo que escribió, como texto libre. Antes usaba el
      // template TEMPLATE_MENSAJE_HOCKEYVIVO, cuyo cuerpo fijo pisaba el texto
      // real → al cliente le llegaba un mensaje genérico, no el que pidió Cosaco.
      if (input.template_tipo === 'general') {
        if (!input.mensaje || !input.mensaje.trim()) {
          return { error: 'Falta el texto del mensaje a enviar' };
        }
        let tel = String(cliente.telefono).replace(/\D/g, '');
        if (tel.startsWith('549')) tel = tel.slice(3);
        else if (tel.startsWith('54')) tel = tel.slice(2);
        const to = `whatsapp:+549${tel}`;
        try {
          await twilioClient.messages.create({ from: TWILIO_FROM, to, body: input.mensaje });
          guardarMensaje(to, cliente.nombre, input.mensaje, 'agente-cosaco');
          logActividad('mensaje_manual', `Cosaco → ${cliente.nombre}: ${input.mensaje.slice(0, 60)}`, null, to);
          return { ok: true, enviado_a: cliente.nombre, texto_enviado: input.mensaje };
        } catch (err) {
          const fueraVentana = err.code === 63016 || /24 hour|freeform/i.test(err.message || '');
          return { ok: false, error: fueraVentana
            ? `No se pudo enviar a ${cliente.nombre}: pasaron +24h desde su último mensaje, WhatsApp no deja escribir libre. El cliente tiene que escribir primero.`
            : (err.message || 'Error enviando') };
        }
      }

      // La IA NO puede confirmar pagos a clientes. Ese mensaje SOLO lo manda el
      // flujo determinístico (manejarConfirmacionPago) cuando Cosaco responde SÍ.
      if (input.template_tipo === 'pago_confirmado') {
        return { ok: false, rechazado: true,
          error: 'PROHIBIDO: no podés confirmar pagos a clientes. El pago lo confirma Cosaco con SÍ y el sistema avisa solo. Si el cliente dice que pagó, usá consultar_pago_a_cosaco.' };
      }
      const templateMap = {
        recordatorio: process.env.TEMPLATE_RECORDATORIO,
        mora: process.env.TEMPLATE_MORA,
        suspension: process.env.TEMPLATE_SUSPENSION,
      };
      const sid = templateMap[input.template_tipo];
      // FIX: si falta el SID del template, NO caer al saludo genérico de Hockey
      // Vivo (antes el cliente recibía un mensaje random). Avisar el error.
      if (!sid) {
        return { ok: false, error: `No hay template configurado para "${input.template_tipo}". Para un mensaje libre usá template_tipo "general".` };
      }
      const variables = { "1": nombre1 };
      // Guardar en el panel el TEXTO REAL del template (no null), así no figura
      // como "sin texto". Si es un tipo conocido, usamos su cuerpo legible.
      const textoPanel = input.mensaje || textoParaTipo(input.template_tipo, nombre1);
      await enviarTemplate(cliente.telefono, sid, variables, textoPanel);
      return { ok: true, enviado_a: cliente.nombre };
    }

    if (nombre === 'enviar_mensaje_masivo') {
      const diaNorm = input.dia_semana.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const [rTurnos, rClientes] = await Promise.all([
        fetch(`${GYM_API}/turnos`, { headers }),
        fetch(`${GYM_API}/clientes`, { headers }),
      ]);
      const turnos = await rTurnos.json();
      const todos = await rClientes.json();
      const telPorId = {};
      for (const c of (Array.isArray(todos) ? todos : [])) if (c.id && c.telefono) telPorId[c.id] = c.telefono;
      const turnosDelDia = (Array.isArray(turnos) ? turnos : []).filter(t =>
        (t.dia_semana || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').includes(diaNorm)
      );
      if (!turnosDelDia.length) return { ok: false, mensaje: `Sin turnos para "${input.dia_semana}"` };
      const enviados = [], sinTel = [], ya = new Set();
      for (const turno of turnosDelDia) {
        for (const alumno of (turno.alumnos || [])) {
          if (ya.has(alumno.id)) continue;
          ya.add(alumno.id);
          const tel = telPorId[alumno.id];
          if (!tel) { sinTel.push(alumno.nombre); continue; }
          await enviarTemplate(tel, process.env.TEMPLATE_MENSAJE_HOCKEYVIVO,
            { "1": (alumno.nombre || '').split(' ')[0], "2": input.mensaje }, `[Masivo] ${input.mensaje}`);
          enviados.push(alumno.nombre);
        }
      }
      return { ok: true, enviados, sin_telefono: sinTel };
    }

    return { error: `Tool desconocida: ${nombre}` };
  } catch (err) {
    return { error: err.message };
  }
}

// Encola un pago YA RESUELTO (cliente identificado) y le pide a Cosaco que
// confirme con SÍ/NO. Reemplaza cualquier pendiente previo del mismo cliente.
async function encolarPagoConfirmable(remitente, cliente, monto, metodo) {
  await pool.query(`DELETE FROM pagos_pendientes WHERE esperando_confirmacion = true AND cliente_id = $1`, [cliente.id]);
  await pool.query(
    `INSERT INTO pagos_pendientes (cliente_id, cliente_nombre, cliente_from, monto, metodo) VALUES ($1, $2, $3, $4, $5)`,
    [cliente.id, cliente.nombre, remitente, monto, metodo]
  );
  const { rows: existing } = await pool.query(`SELECT COUNT(*) AS count FROM pagos_pendientes WHERE esperando_confirmacion = true`);
  if (parseInt(existing[0].count) > 1) {
    await enviarWhatsApp(remitente, `✅ Pago de ${cliente.nombre} $${monto} encolado`);
  } else {
    await enviarWhatsApp(remitente, `💰 ${cliente.nombre} - $${monto} - ${metodo}\n¿Confirmás? SÍ o NO`);
  }
}

// Resuelve un nombre a UN cliente y encola el pago. Blindaje contra "registrar
// al cliente equivocado": exige coincidencia fuerte (nombre + apellido).
//  - 1 match fuerte → encola directo.
//  - varios (fichas duplicadas) → guarda selección y pide el número de ficha.
//  - ninguno fuerte → avisa, NO adivina.
// Devuelve true si dejó algo resuelto/preguntado (para cortar el flujo).
async function resolverYEncolarPago(remitente, nombreBuscar, monto, metodo) {
  nombreBuscar = guards.limpiarNombreBuscado(nombreBuscar) || nombreBuscar;
  const clientes = await ejecutarTool('get_clientes', { buscar: nombreBuscar }, remitente);
  const fuertes = guards.filtrarClientesPorNombre(nombreBuscar, clientes);

  if (fuertes.length === 1) {
    await encolarPagoConfirmable(remitente, fuertes[0], monto, metodo);
    return true;
  }
  if (fuertes.length > 1) {
    // Fichas duplicadas del mismo nombre → que Cosaco elija por número.
    seleccionPagoPendiente.set(remitente, { candidatos: fuertes, monto, metodo });
    let msg = `Hay ${fuertes.length} fichas de "${nombreBuscar}". ¿Cuál? Respondé el número:\n`;
    fuertes.forEach((c, i) => {
      msg += `${i + 1}. ${c.nombre}${c.estado ? ' — ' + c.estado : ''}${c.nivel ? ', ' + c.nivel : ''}\n`;
    });
    await enviarWhatsApp(remitente, msg.trim());
    return true;
  }
  // Ninguna coincidencia fuerte: mostrar lo más parecido, sin adivinar.
  const arr = Array.isArray(clientes) ? clientes : [];
  if (arr.length > 0) {
    let msg = `No encontré una ficha que coincida con "${nombreBuscar}". Lo más parecido:\n`;
    arr.slice(0, 5).forEach(c => { msg += `• ${c.nombre}\n`; });
    msg += `Escribime el nombre completo tal como figura, o "pagó [nombre] [monto]".`;
    await enviarWhatsApp(remitente, msg.trim());
  } else {
    await enviarWhatsApp(remitente, `No encontré a nadie con el nombre "${nombreBuscar}". Verificá cómo está registrado.`);
  }
  return true;
}

// Muestra el siguiente pago pendiente (uno por uno) o avisa que no quedan.
async function mostrarSiguientePendiente(destino = CONFIRMADOR) {
  const { rows: sig } = await pool.query(
    `SELECT * FROM pagos_pendientes WHERE esperando_confirmacion = true ORDER BY id ASC LIMIT 1`
  );
  const { rows: cnt } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM pagos_pendientes WHERE esperando_confirmacion = true`
  );
  if (sig.length > 0) {
    await enviarWhatsApp(destino,
      `💰 Pago pendiente (quedan ${cnt[0].n})\nCliente: ${sig[0].cliente_nombre}\nMonto: $${sig[0].monto}\nMétodo: ${sig[0].metodo}\n\n¿Confirmás? SÍ o NO`);
  } else {
    await enviarWhatsApp(destino, '✅ No quedan pagos pendientes de confirmar.');
  }
  return sig.length;
}

// Lee la ficha del cliente con reintentos. Robustece contra: token vencido
// (fuerza re-login) y arranque en frío del sistema en Railway (502/503 mientras
// despierta → espera y reintenta). Devuelve el objeto cliente o null.
async function getClienteConReintento(clienteId, intentos = 3) {
  for (let i = 1; i <= intentos; i++) {
    try {
      if (!GYM_TOKEN) await loginConReintentos(3, 3000);
      const r = await fetch(`${GYM_API}/clientes/${clienteId}`, {
        headers: { Authorization: `Bearer ${GYM_TOKEN}` },
        signal: AbortSignal.timeout(30000),
      });
      if (r.ok) return await r.json();
      console.warn(`getCliente ${clienteId} intento ${i}: HTTP ${r.status}`);
      if (r.status === 401) { try { await loginGimnasio(); } catch {} }
    } catch (e) {
      console.warn(`getCliente ${clienteId} intento ${i}: ${e.message}`);
    }
    if (i < intentos) await new Promise(res => setTimeout(res, 2000 * i)); // 2s, 4s (deja despertar al sistema)
  }
  return null;
}

// Fecha (ISO) de la ÚLTIMA asistencia presente del cliente, o null si no tiene.
async function ultimaAsistenciaISO(clienteId) {
  try {
    if (!GYM_TOKEN) await loginConReintentos(3, 3000);
    const r = await fetch(`${GYM_API}/asistencias/${clienteId}`, { headers: { Authorization: `Bearer ${GYM_TOKEN}` }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) return null;
    const arr = await r.json();
    // Vienen ordenadas por fecha DESC; la primera presente es la última asistencia.
    const pres = (Array.isArray(arr) ? arr : []).filter(a => a.presente);
    return pres.length ? pres[0].fecha : null;
  } catch (e) { console.error('ultimaAsistenciaISO:', e.message); return null; }
}

// Escribe el pago en el sistema (POST /pagos). Devuelve true si salió bien.
// El sistema, al recibir fecha_vencimiento, pone al cliente en Vigente, actualiza
// sus fechas y lo saca de la lista de seguimiento.
async function escribirPago(pago, fechaInicio, fechaVenc, plan) {
  if (!GYM_TOKEN) await loginConReintentos(3, 3000);
  const hdrs = { Authorization: `Bearer ${GYM_TOKEN}`, 'Content-Type': 'application/json' };
  try {
    const hoy = vencLib.hoyAR();
    const r = await fetch(`${GYM_API}/pagos`, {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({
        cliente_id: pago.cliente_id, monto: pago.monto, metodo: pago.metodo,
        fecha_pago: hoy, fecha_inicio: fechaInicio, fecha_vencimiento: fechaVenc, plan,
      }),
      signal: AbortSignal.timeout(30000),
    });
    return r.ok;
  } catch (e) { console.error('escribirPago:', e.message); return false; }
}

// Cierra el pago que estaba esperando confirmación de fecha: lo registra con la
// fecha de inicio elegida, borra el pendiente, avisa al cliente y a Cosaco.
async function finalizarPagoConFecha(remitente, fd, fechaInicio) {
  const venc = sumarUnMes(fechaInicio);
  const ok = await escribirPago(fd.pago, fechaInicio, venc, fd.plan);
  if (!ok) {
    await enviarWhatsApp(remitente, `⚠️ No pude registrar el pago de ${fd.pago.cliente_nombre}. Quedó pendiente para reintentar (escribí "pendientes").`);
    return;
  }
  fechaInicioPagoPendiente.delete(remitente);
  await pool.query(`DELETE FROM pagos_pendientes WHERE id = $1`, [fd.pago.id]);
  await enviarWhatsApp(fd.pago.cliente_from,
    `✅ Pago registrado: ${fd.pago.cliente_nombre} - $${fd.pago.monto} - ${fd.pago.metodo} 🏑`, fd.pago.cliente_nombre);
  await enviarWhatsApp(remitente,
    `✅ ${fd.pago.cliente_nombre} reactivada y al día.\n📅 Fecha de inicio: ${fmtFechaAR(fechaInicio)}\n⏳ Vence: ${fmtFechaAR(venc)}`);
  logActividad('pago_confirmado', `${fd.pago.cliente_nombre} (${fd.pago.metodo}, inicio ${fechaInicio})`, fd.pago.monto, fd.pago.cliente_from);
  await mostrarSiguientePendiente(remitente);
}

// `destino` = a quién le hablamos durante la confirmación (el operador que
// respondió SÍ/NO). Por defecto el CONFIRMADOR (admin), que es quien recibe la
// cola de pagos de clientes.
async function manejarConfirmacionPago(mensajeUpper, pago, destino = CONFIRMADOR) {
  if (mensajeUpper === 'SIGUIENTE') {
    await enviarWhatsApp(destino,
      `💰 *Confirmación de pago*\nCliente: ${pago.cliente_nombre}\nMonto: $${pago.monto}\nMétodo: ${pago.metodo}\n¿Confirmás? SÍ o NO`);
    return;
  }

  if (mensajeUpper === 'SI' || mensajeUpper === 'S') {
    // FIX pérdida de plata: registrar PRIMERO, verificar, y SOLO SI salió bien
    // borrar el pendiente. Antes se borraba antes de registrar → si el registro
    // fallaba (token vencido, API caída), el pago desaparecía sin guardarse.
    if (!GYM_TOKEN) await loginConReintentos(3, 3000);

    // Leer la ficha. Si el cliente_id es inválido (0/null — pasó cuando la IA lo
    // encoló mal) o no se puede leer, RE-RESOLVEMOS por el nombre guardado y
    // corregimos el id, así el pago se registra igual (no queda trabado).
    let clienteInfo = null;
    if (pago.cliente_id && Number(pago.cliente_id) > 0) {
      clienteInfo = await getClienteConReintento(pago.cliente_id);
    }
    if (!clienteInfo) {
      const clientes = await ejecutarTool('get_clientes', { buscar: guards.limpiarNombreBuscado(pago.cliente_nombre) || pago.cliente_nombre }, destino);
      const fuertes = guards.filtrarClientesPorNombre(pago.cliente_nombre, clientes);
      if (fuertes.length === 1) {
        clienteInfo = fuertes[0];
        pago.cliente_id = clienteInfo.id; // corregir en memoria
        await pool.query(`UPDATE pagos_pendientes SET cliente_id = $1 WHERE id = $2`, [clienteInfo.id, pago.id]).catch(() => {});
        console.log(`Reparado cliente_id del pago ${pago.id}: ${pago.cliente_nombre} → ${clienteInfo.id}`);
      } else if (fuertes.length > 1) {
        await enviarWhatsApp(destino,
          `⚠️ El pago de ${pago.cliente_nombre} quedó con la ficha mal cargada y hay VARIAS con ese nombre. Cargalo de nuevo con nombre y apellido completos (o desde el panel). El pago sigue en la cola.`);
        return;
      }
    }
    if (!clienteInfo) {
      await enviarWhatsApp(destino,
        `⚠️ No pude encontrar la ficha de ${pago.cliente_nombre} (quedó mal cargada, id inválido). El pago NO se perdió: sigue en la cola. Cargalo de nuevo indicando el nombre completo, o registralo desde el panel.`);
      return;
    }

    const enSeguimiento = clienteInfo.en_seguimiento === true || clienteInfo.estado === 'Suspendido';
    if (enSeguimiento) {
      const ultima = await ultimaAsistenciaISO(pago.cliente_id);
      const propuesta = ultima || vencLib.hoyAR();
      fechaInicioPagoPendiente.set(destino, { pago, plan: clienteInfo.plan, propuesta });
      await enviarWhatsApp(destino,
        `📅 Antes de registrar el pago de *${pago.cliente_nombre}*:\nSu fecha de inicio sería su *última asistencia*: ${fmtFechaAR(propuesta)}${ultima ? '' : ' (no tiene asistencias cargadas, usé hoy)'}.\n\n¿Confirmás esa fecha? Respondé *SÍ*, o mandame otra (ej: 20/08/2026).`);
      return; // NO se escribe el pago todavía; el pendiente queda en cola
    }

    // Cliente normal (renovación): se registra con la lógica de siempre (hoy).
    const cliente = clienteInfo;
    const inicioRenov = calcularFechaInicio(cliente);
    const registrado = await escribirPago(
      pago,
      inicioRenov,
      calcularFechaVencimiento(inicioRenov),
      cliente.plan
    );

    if (!registrado) {
      // NO se borra el pendiente: el pago sigue en cola para reintentar.
      await enviarWhatsApp(destino,
        `⚠️ NO pude registrar el pago de ${pago.cliente_nombre} ($${pago.monto}) en el sistema. Quedó pendiente para reintentar. Probá de nuevo en un minuto o cargalo desde el panel.`);
      return; // no avanza: el mismo pago sigue siendo el primero
    }

    await pool.query(`DELETE FROM pagos_pendientes WHERE id = $1`, [pago.id]);
    await enviarWhatsApp(pago.cliente_from,
      `✅ Pago registrado: ${pago.cliente_nombre} - $${pago.monto} - ${pago.metodo} 🏑`, pago.cliente_nombre);
    console.log(`Pago confirmado: ${pago.cliente_nombre} $${pago.monto}`);
    logActividad('pago_confirmado', `${pago.cliente_nombre} (${pago.metodo})`, pago.monto, pago.cliente_from);
  } else {
    // NO → descartar este pendiente y avisar al cliente
    await pool.query(`DELETE FROM pagos_pendientes WHERE id = $1`, [pago.id]);
    await enviarWhatsApp(pago.cliente_from,
      `Quedá tranquilo/a, en breve un integrante del equipo se comunica con vos 🏑`, pago.cliente_nombre);
  }

  // Avanzar al siguiente, de a uno
  await mostrarSiguientePendiente(destino);
}

// ════════════════════════════════════════════════════════════════════════════
//  MENÚ GUIADO PARA CLIENTES (opciones numeradas, sin libre escritura)
// ════════════════════════════════════════════════════════════════════════════
async function mostrarMenuPrincipal(remitente) {
  let nombre1 = '';
  try { const c = await buscarClientePorTelefono(remitente); if (c && c.nombre) nombre1 = ' ' + c.nombre.split(' ')[0]; } catch {}
  menuEstado.set(remitente, { paso: 'MENU', data: {} });
  await enviarWhatsApp(remitente,
`¡Hola${nombre1}! 🏑 Soy el asistente de Hockey Vivo. ¿Qué querés hacer? Respondé con el número (o escribí la opción):

1️⃣ Cargar un pago
2️⃣ Modificar mis turnos
3️⃣ Pedir mi estado de cuenta
4️⃣ Información del gimnasio
5️⃣ Enviar un mensaje al Equipo de HV`);
}

// Arranca el flujo de pago guiado (monto → método → nombre). Se usa tanto desde
// el menú (opción 1) como cuando el cliente menciona un pago o manda comprobante.
async function iniciarFlujoPagoMenu(remitente, encabezado) {
  const estado = { paso: 'PAGO_QUIEN', data: {} };
  menuEstado.set(remitente, estado);
  await arrancarPago(remitente, estado, encabezado || '¡Gracias! Vamos a registrar tu pago 🏑');
}

// Encola el pago (para que Cosaco lo confirme) y le avisa al cliente.
async function encolarPagoDesdeMenu(remitente, clienteId, clienteNombre, monto, metodo) {
  await pool.query(`DELETE FROM pagos_pendientes WHERE esperando_confirmacion = true AND cliente_id = $1`, [clienteId]);
  await pool.query(
    `INSERT INTO pagos_pendientes (cliente_id, cliente_nombre, cliente_from, monto, metodo) VALUES ($1, $2, $3, $4, $5)`,
    [clienteId, clienteNombre, remitente, monto, metodo]
  );
  const { rows: existing } = await pool.query(`SELECT COUNT(*) AS count FROM pagos_pendientes WHERE esperando_confirmacion = true`);
  if (parseInt(existing[0].count) <= 1) {
    const msg = `💰 ${clienteNombre} - $${monto} - ${metodo}\n¿Confirmás? SÍ o NO`;
    await twilioClient.messages.create({ from: TWILIO_FROM, to: jefeDe(remitente), body: msg });
    guardarMensaje(jefeDe(remitente), null, msg, 'agente');
  }
  logActividad('pago_menu', `${clienteNombre} ($${monto} ${metodo})`, monto, remitente);
  await enviarWhatsApp(remitente,
    `¡Gracias! 🏑 Tomé tu pago de *$${monto}* (${metodo}) a nombre de *${clienteNombre}* y lo mandé al equipo para confirmarlo. En breve te avisamos cuando quede acreditado.`);
}

// Identifica a la jugadora por el NÚMERO, de forma ESTRICTA: match exacto de los
// últimos 10 dígitos, sin usar la caché ni coincidencias parciales (eso era lo que
// traía a otra persona, ej. Adriel → Adriana). Devuelve el cliente o null.
async function identificarPorTelefonoEstricto(remitente) {
  try {
    if (!GYM_TOKEN) await loginConReintentos(3, 3000);
    let tel = String(remitente).replace(/\D/g, '');
    if (tel.startsWith('549')) tel = tel.slice(3); else if (tel.startsWith('54')) tel = tel.slice(2);
    const nac = tel.slice(-10);
    if (nac.length < 8) return null;
    const r = await fetch(`${GYM_API}/clientes?buscar=${nac}`, { headers: { Authorization: `Bearer ${GYM_TOKEN}` }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return null;
    const arr = await r.json();
    const norm = s => String(s || '').replace(/\D/g, '').slice(-10);
    const exactos = (Array.isArray(arr) ? arr : []).filter(c => norm(c.telefono) === nac);
    return exactos.length === 1 ? exactos[0] : null;
  } catch { return null; }
}

// PASO 1 del pago: identificar PRIMERO a la jugadora (por número, o pidiendo nombre).
async function arrancarPago(remitente, estado, encabezado) {
  estado.data = {};
  const pre = encabezado ? encabezado + '\n\n' : '';
  const cli = await identificarPorTelefonoEstricto(remitente);
  if (cli && cli.nombre) {
    estado.data.clienteId = cli.id; estado.data.clienteNombre = cli.nombre;
    estado.paso = 'PAGO_QUIEN'; menuEstado.set(remitente, estado);
    await enviarWhatsApp(remitente, `${pre}¿El pago es a nombre de *${cli.nombre}*?\n1️⃣ Sí\n2️⃣ Es para otra jugadora (escribí su nombre y apellido)`);
  } else {
    estado.paso = 'PAGO_QUIEN_OTRO'; menuEstado.set(remitente, estado);
    await enviarWhatsApp(remitente, `${pre}¿A nombre de qué jugadora es el pago? Escribime su *nombre y apellido* tal como está registrada 🏑`);
  }
}

// Jugadora ya elegida → pasar a pedir el monto.
async function pedirMontoPago(remitente, estado) {
  estado.paso = 'PAGO_MONTO'; menuEstado.set(remitente, estado);
  await enviarWhatsApp(remitente, `Perfecto, pago de *${estado.data.clienteNombre}* 🏑\n\n💰 ¿Qué monto?\n1️⃣ $35.000 (1 vez por semana)\n2️⃣ $42.000 (2 veces por semana)\n\n(o escribime el monto)`);
}

// Resumen final antes de mandarle el pago a Cosaco para confirmar.
async function mostrarResumenPago(remitente, estado) {
  estado.paso = 'PAGO_RESUMEN'; menuEstado.set(remitente, estado);
  await enviarWhatsApp(remitente,
    `Revisá que esté todo bien 👇\n\n👤 ${estado.data.clienteNombre}\n💰 $${estado.data.monto}\n💳 ${estado.data.metodo}\n\n1️⃣ Confirmar\n2️⃣ Cancelar`);
}

// Busca un nombre escrito por el cliente y lo deja listo para confirmar (paso QUIEN).
async function resolverNombreMenu(remitente, texto, estado) {
  if (!GYM_TOKEN) await loginConReintentos(3, 3000);
  const nombreLimpio = guards.limpiarNombreBuscado(texto) || texto.trim();
  const clientes = await ejecutarTool('get_clientes', { buscar: nombreLimpio }, remitente);
  const fuertes = guards.filtrarClientesPorNombre(nombreLimpio, clientes);
  const lista = fuertes.length ? fuertes : (Array.isArray(clientes) ? clientes.slice(0, 5) : []);
  if (lista.length === 0) {
    estado.paso = 'PAGO_QUIEN_OTRO'; menuEstado.set(remitente, estado);
    await enviarWhatsApp(remitente, `No encontré a nadie con ese nombre 🤔 Escribime el nombre y apellido tal como figura registrada.`);
    return;
  }
  if (lista.length === 1) {
    estado.data.candidatos = lista; estado.data.multi = false;
    estado.paso = 'PAGO_QUIEN_CONFIRMAR'; menuEstado.set(remitente, estado);
    await enviarWhatsApp(remitente, `¿Confirmás que el pago es para *${lista[0].nombre}*?\n1️⃣ Sí\n2️⃣ No, es otra`);
    return;
  }
  estado.data.candidatos = lista; estado.data.multi = true;
  estado.paso = 'PAGO_QUIEN_CONFIRMAR'; menuEstado.set(remitente, estado);
  let msg = `Encontré varias. ¿Cuál es? Respondé el número:\n`;
  lista.forEach((c, i) => { msg += `${i + 1}. ${c.nombre}\n`; });
  msg += `\n(o escribí de nuevo el nombre completo)`;
  await enviarWhatsApp(remitente, msg.trim());
}

async function enviarEstadoDeCuenta(remitente) {
  try {
    if (!GYM_TOKEN) await loginConReintentos(3, 3000);
    const cli = await identificarPorTelefonoEstricto(remitente);
    if (!cli) { await enviarWhatsApp(remitente, `No encontré tu ficha con este número 🤔 Escribile al Equipo de HV (opción 5) y lo revisamos.`); return; }
    const r = await fetch(`${GYM_API}/clientes/${cli.id}`, { headers: { Authorization: `Bearer ${GYM_TOKEN}` } });
    const c = await r.json();
    const venc = c.fecha_vencimiento ? fmtFechaAR(c.fecha_vencimiento) : '—';
    const planTxt = c.plan == 1 ? '1 vez por semana' : c.plan == 2 ? '2 veces por semana' : c.plan == 3 ? '3 veces por semana' : `${c.plan}`;
    await enviarWhatsApp(remitente,
      `📄 *Estado de cuenta* — ${c.nombre}\n\n• Estado: ${c.estado}\n• Plan: ${planTxt}\n• Vencimiento: ${venc}\n\n¿Necesitás algo más? Escribí "menú" para volver 🏑`, c.nombre);
  } catch (e) {
    await enviarWhatsApp(remitente, `Uy, no pude traer tu estado de cuenta ahora 😅 Probá de nuevo en un rato o escribile al equipo (opción 5).`);
  }
}

async function enviarInfoGimnasio(remitente) {
  await enviarWhatsApp(remitente,
`ℹ️ *Hockey Vivo Gym*

💰 Planes:
• 1 vez por semana: $35.000
• 2 veces por semana: $42.000

💳 Cómo pagar:
• Transferencia al alias: *hockeyvivo*
• Efectivo en el gimnasio

📍 Dirección: ${DIRECCION_GIMNASIO}

👥 Grupo de WhatsApp:
${GRUPO_WHATSAPP}

Escribí "menú" para volver 🏑`);
}

// Máquina de estados del menú. Devuelve tras responder.
async function manejarMenu(remitente, mensaje, profileName) {
  const estado = menuEstado.get(remitente);
  const low = mensaje.trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

  // Salir / volver al menú en cualquier momento
  if (/^(cancelar|salir|men[u]|inicio|volver|atras)$/.test(low)) { await mostrarMenuPrincipal(remitente); return; }

  // ── MENÚ PRINCIPAL ──
  if (estado.paso === 'MENU') {
    const op = guards.matchOpcionMenu(mensaje);
    if (!op) { await enviarWhatsApp(remitente, `No te entendí 🤔 Respondé con un número del *1 al 5*, o escribí la opción (ej: "cargar un pago").`); return; }
    if (op === 1) {
      await arrancarPago(remitente, estado);
      return;
    }
    if (op === 2) {
      estado.paso = 'TURNOS_DESC'; menuEstado.set(remitente, estado);
      await enviarWhatsApp(remitente, `📅 Contame qué cambio querés en tus turnos (qué día/horario tenés y a cuál querés cambiar) y le paso el pedido al equipo 🏑`);
      return;
    }
    if (op === 3) { menuEstado.delete(remitente); await enviarEstadoDeCuenta(remitente); return; }
    if (op === 4) { menuEstado.delete(remitente); await enviarInfoGimnasio(remitente); return; }
    if (op === 5) {
      estado.paso = 'MENSAJE_EQUIPO'; menuEstado.set(remitente, estado);
      await enviarWhatsApp(remitente, `✍️ Escribime el mensaje para el Equipo de HV y se lo hago llegar 🏑`);
      return;
    }
  }

  // ── PAGO: ¿es a nombre del titular del número? ──
  if (estado.paso === 'PAGO_QUIEN') {
    if (/^1$/.test(low) || /^si$/.test(low) || /^s$/.test(low)) {
      await pedirMontoPago(remitente, estado); return;
    }
    if (/^2$/.test(low)) {
      estado.paso = 'PAGO_QUIEN_OTRO'; menuEstado.set(remitente, estado);
      await enviarWhatsApp(remitente, `Dale, escribime el nombre y apellido de la jugadora 🏑`); return;
    }
    // Escribió otro nombre directamente
    await resolverNombreMenu(remitente, mensaje, estado); return;
  }

  // ── PAGO: pidió otro nombre ──
  if (estado.paso === 'PAGO_QUIEN_OTRO') {
    await resolverNombreMenu(remitente, mensaje, estado); return;
  }

  // ── PAGO: confirmar el nombre elegido ──
  if (estado.paso === 'PAGO_QUIEN_CONFIRMAR') {
    const cands = estado.data.candidatos || [];
    if (estado.data.multi) {
      const mNum = low.match(/^(\d{1,2})$/);
      if (mNum) {
        const idx = parseInt(mNum[1], 10) - 1;
        if (idx >= 0 && idx < cands.length) {
          estado.data.clienteId = cands[idx].id; estado.data.clienteNombre = cands[idx].nombre;
          await pedirMontoPago(remitente, estado); return;
        }
        await enviarWhatsApp(remitente, `Ese número no está en la lista. Elegí entre 1 y ${cands.length}, o escribí el nombre completo.`); return;
      }
      await resolverNombreMenu(remitente, mensaje, estado); return;
    }
    // un solo candidato → Sí/No
    if (/^1$/.test(low) || /^si$/.test(low) || /^s$/.test(low)) {
      estado.data.clienteId = cands[0].id; estado.data.clienteNombre = cands[0].nombre;
      await pedirMontoPago(remitente, estado); return;
    }
    if (/^2$/.test(low) || /^no$/.test(low)) {
      estado.paso = 'PAGO_QUIEN_OTRO'; menuEstado.set(remitente, estado);
      await enviarWhatsApp(remitente, `Dale, escribime el nombre y apellido correcto 🏑`); return;
    }
    await resolverNombreMenu(remitente, mensaje, estado); return;
  }

  // ── PAGO: monto ──
  if (estado.paso === 'PAGO_MONTO') {
    let monto = null;
    if (/^1$/.test(low)) monto = 35000;
    else if (/^2$/.test(low)) monto = 42000;
    else { const m = guards.parsearMonto(mensaje); if (m) monto = m; }
    if (!monto) { await enviarWhatsApp(remitente, `Elegí el monto: 1️⃣ $35.000 · 2️⃣ $42.000 (o escribí el monto en números).`); return; }
    estado.data.monto = monto; estado.paso = 'PAGO_METODO'; menuEstado.set(remitente, estado);
    await enviarWhatsApp(remitente, `¿Cómo lo pagás?\n1️⃣ Transferencia\n2️⃣ Efectivo`);
    return;
  }

  // ── PAGO: método → resumen ──
  if (estado.paso === 'PAGO_METODO') {
    let metodo = null;
    if (/^1$/.test(low) || /transfer/.test(low)) metodo = 'Transferencia';
    else if (/^2$/.test(low) || /efectiv/.test(low)) metodo = 'Efectivo';
    if (!metodo) { await enviarWhatsApp(remitente, `Elegí el método: 1️⃣ Transferencia · 2️⃣ Efectivo`); return; }
    estado.data.metodo = metodo;
    await mostrarResumenPago(remitente, estado);
    return;
  }

  // ── PAGO: resumen y confirmación final ──
  if (estado.paso === 'PAGO_RESUMEN') {
    if (/^1$/.test(low) || /^si$/.test(low) || /^s$/.test(low) || /confirm/.test(low)) {
      await encolarPagoDesdeMenu(remitente, estado.data.clienteId, estado.data.clienteNombre, estado.data.monto, estado.data.metodo);
      menuEstado.delete(remitente); return;
    }
    if (/^2$/.test(low) || /^no$/.test(low) || /cancel/.test(low)) {
      menuEstado.delete(remitente);
      await enviarWhatsApp(remitente, `Listo, cancelé la carga. Cuando quieras, escribime "menú" para empezar de nuevo 🏑`); return;
    }
    await enviarWhatsApp(remitente, `Respondé 1️⃣ Confirmar o 2️⃣ Cancelar.`); return;
  }

  // ── MODIFICAR TURNOS: descripción → avisar a Cosaco ──
  if (estado.paso === 'TURNOS_DESC') {
    menuEstado.delete(remitente);
    const cli = await buscarClientePorTelefono(remitente).catch(() => null);
    const quien = cli ? cli.nombre : (profileName || remitente.replace('whatsapp:', ''));
    await enviarWhatsApp(jefeDe(remitente), `📅 *${quien}* pide modificar turnos:\n"${mensaje.slice(0, 250)}"`);
    logActividad('pedido_turnos', quien, null, remitente);
    await enviarWhatsApp(remitente, `¡Listo! Le pasé tu pedido al equipo, en breve te responden 🏑`);
    return;
  }

  // ── MENSAJE AL EQUIPO ──
  if (estado.paso === 'MENSAJE_EQUIPO') {
    menuEstado.delete(remitente);
    const cli = await buscarClientePorTelefono(remitente).catch(() => null);
    const quien = cli ? cli.nombre : (profileName || remitente.replace('whatsapp:', ''));
    await enviarWhatsApp(jefeDe(remitente), `✉️ Mensaje de *${quien}* para el equipo:\n"${mensaje.slice(0, 400)}"`);
    logActividad('mensaje_equipo', quien, null, remitente);
    await enviarWhatsApp(remitente, `¡Recibido! Le hice llegar tu mensaje al equipo 🏑`);
    return;
  }

  // Estado raro → reiniciar al menú
  await mostrarMenuPrincipal(remitente);
}

// ════════════════════════════════════════════════════════════════════════════
//  BOTONES DE LOS AVISOS + CONVERSACIONES PARA RESPONDER (una persona, desde el panel)
// ════════════════════════════════════════════════════════════════════════════
// Promesa de pago futuro ("te pago el viernes" o el botón "Pago en unos días"):
// solo aviso al equipo, no se encola nada.
async function responderPromesaPago(remitente, cliP, mensaje) {
  const quien = cliP ? cliP.nombre : String(remitente).replace('whatsapp:', '');
  const ultimo = promesaAvisada.get(remitente) || 0;
  if (Date.now() - ultimo > 3600000) {
    promesaAvisada.set(remitente, Date.now());
    enviarWhatsApp(jefeDe(remitente),
      `📣 ${quien} avisó que va a pagar más adelante: "${String(mensaje).slice(0, 120)}"\n(Solo aviso — no hay nada que confirmar)`).catch(() => {});
    logActividad('promesa_pago', quien, null, remitente);
  }
  const nombre1 = cliP && cliP.nombre ? cliP.nombre.split(' ')[0] : '';
  await enviarWhatsApp(remitente,
    `¡Perfecto${nombre1 ? ', ' + nombre1 : ''}! No hay problema, quedamos a la espera. Cuando lo abones avisanos por acá y listo 🏑`,
    cliP ? cliP.nombre : null);
}

// Aviso al equipo (a quien confirma). Por plantilla si existe, así llega aunque
// hayan pasado más de 24 h. Una sola línea: los saltos rompen la plantilla.
async function avisarEquipo(msg) {
  const linea = String(msg).replace(/\s*\n+\s*/g, ' | ');
  const sid = process.env.TEMPLATE_NOTIFICACION_COSACO;
  if (sid) return enviarTemplate(CONFIRMADOR, sid, { "1": linea }, linea, 'Cosaco').catch(() => {});
  return enviarWhatsApp(CONFIRMADOR, linea).catch(() => {});
}

// Deja la conversación "para responder" en el panel y avisa al equipo (como
// mucho un aviso cada 30 min por conversación). Con conBorrador, la IA arma una
// respuesta sugerida que la persona revisa antes de mandar.
const avisoParaResponder = new Map();
async function marcarParaResponder(remitente, quien, mensaje, motivo, { conBorrador = false, cliente = null } = {}) {
  await pool.query(
    `INSERT INTO atencion_pendiente (telefono, motivo, borrador) VALUES ($1, $2, NULL)
     ON CONFLICT (telefono) DO UPDATE SET motivo = $2, borrador = NULL, creado = NOW()`,
    [remitente, String(motivo).slice(0, 200)]);
  try { notificarPanel(remitente); } catch { /* SSE opcional */ }
  logActividad('para_responder', `${quien}: ${motivo}`, null, remitente);
  const ultimo = avisoParaResponder.get(remitente) || 0;
  if (Date.now() - ultimo > 30 * 60000) {
    avisoParaResponder.set(remitente, Date.now());
    await avisarEquipo(`💬 ${quien} ${motivo}: "${String(mensaje || '').slice(0, 140)}". Respondele desde el panel${conBorrador ? ' (vas a ver una respuesta sugerida para revisar)' : ''}.`);
  }
  if (conBorrador) generarBorrador(remitente, cliente).catch(e => console.error('[BORRADOR]', e.message));
}

const PROMPT_BORRADOR = `Ayudás al equipo de Hockey Vivo (gimnasio de hockey en Santiago del Estero) a contestar los WhatsApp de las jugadoras y sus familias. Escribís UNA respuesta sugerida que una persona del equipo va a revisar, corregir si hace falta y mandar con su nombre.
- Español argentino, cercano, corto (1 a 3 oraciones), como escribe un profe que conoce a la jugadora. Nada de frases de call center.
- NO confirmes pagos, turnos, inscripciones ni bajas: eso lo hace la persona en el sistema. Podés decir que lo revisás y le confirmás.
- Si no sabés un dato, no lo inventes: escribí [completar] en ese lugar.
- Devolvé SOLO el texto del mensaje, sin comillas ni explicaciones.
Datos fijos: dirección Moreno (N) 55 entre Andes y Rivadavia. Pago: transferencia al alias hockeyvivo o efectivo en el gimnasio. Primera clase gratis. Traer palo, botines y agua. Cupos: https://hockeyvivo.up.railway.app/cupos
Días, horarios, lugares libres, planes y precios: usá SOLO los DATOS DEL GIMNASIO que vienen con cada pedido (salen del sistema en el momento).`;

// Precios y turnos del sistema para la IA (caché de 10 min: no pega a la API en
// cada mensaje). Si el sistema no responde, se usa lo último que se leyó.
let _datosGym = null, _datosGymEn = 0;
async function datosGimnasio() {
  if (_datosGym && Date.now() - _datosGymEn < 10 * 60000) return _datosGym;
  try {
    if (!GYM_TOKEN) await loginConReintentos(3, 3000);
    const hdrs = { Authorization: `Bearer ${GYM_TOKEN}` };
    const [rp, rt] = await Promise.all([
      fetch(`${GYM_API}/config/precios`, { headers: hdrs, signal: AbortSignal.timeout(15000) }),
      fetch(`${GYM_API}/turnos`, { headers: hdrs, signal: AbortSignal.timeout(15000) }),
    ]);
    const precios = rp.ok ? await rp.json() : (_datosGym && _datosGym.precios) || null;
    const turnos = rt.ok ? await rt.json() : (_datosGym && _datosGym.turnos) || [];
    _datosGym = {
      precios, turnos,
      texto: contextoLib.armarContexto(precios, turnos),
      maxSinAutorizacion: contextoLib.planesOfrecidos(turnos).maxSinAutorizacion,
    };
    _datosGymEn = Date.now();
  } catch (e) {
    console.error('[DATOS GYM]', e.message);
    if (!_datosGym) return { precios: null, turnos: [], texto: contextoLib.armarContexto(null, []), maxSinAutorizacion: 2 };
  }
  return _datosGym;
}

async function generarBorrador(remitente, cliente) {
  const { rows } = await pool.query(
    `SELECT rol, texto FROM conversaciones
     WHERE telefono = $1 AND rol IN ('cliente', 'agente', 'agente-cosaco') AND texto <> '[sin texto]'
     ORDER BY timestamp DESC LIMIT 12`, [remitente]);
  if (!rows.length) return;
  const charla = rows.reverse().map(r => `${r.rol === 'cliente' ? 'Jugadora' : 'Hockey Vivo'}: ${r.texto}`).join('\n');
  const ficha = cliente
    ? `Quién escribe: ${cliente.nombre} (plan ${cliente.plan || '?'}, estado ${cliente.estado || '?'}, vence ${cliente.fecha_vencimiento || '?'}).`
    : 'Quién escribe: número que no está registrado en el sistema.';
  const hoy = new Date().toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', weekday: 'long', day: 'numeric', month: 'long' });
  const r = await anthropic.messages.create({
    model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5',
    max_tokens: 400,
    system: PROMPT_BORRADOR,
    messages: [{ role: 'user', content: `${ficha}\nHoy es ${hoy}.\n\nDATOS DEL GIMNASIO (del sistema, ahora):\n${(await datosGimnasio()).texto}\n\nÚltimos mensajes:\n${charla}\n\nEscribí la respuesta sugerida al último mensaje de la jugadora.` }],
  });
  const texto = (r.content.find(b => b.type === 'text')?.text || '').trim();
  if (!texto) return;
  await pool.query(`UPDATE atencion_pendiente SET borrador = $2 WHERE telefono = $1`, [remitente, texto.slice(0, 1500)]);
  try { notificarPanel(remitente); } catch { /* SSE opcional */ }
}

// Botón tocado en un aviso. Devuelve true si lo manejó.
async function manejarBoton(accion, remitente, mensaje, profileName) {
  if (!GYM_TOKEN) await loginConReintentos(3, 3000);
  const cli = await buscarClientePorTelefono(remitente).catch(() => null);
  const nombre = cli && cli.nombre ? cli.nombre : null;
  const n1 = nombre ? ', ' + nombre.split(' ')[0] : '';
  const quien = nombre || profileName || String(remitente).replace('whatsapp:', '');
  logActividad('boton_' + accion, quien, null, remitente);
  if (accion === 'pague') {
    if (cli && cli.id) {
      await pedirMontoConSugerencia(remitente, cli, 'Transferencia');
    } else {
      pagosEsperandoNombre.set(remitente, { metodo: 'Transferencia' });
      await enviarWhatsApp(remitente, `¡Gracias por avisarnos! Para registrarlo rápido escribime así 👇\n*Pagué 35000 por Nombre Apellido*\n(el nombre de la jugadora tal como está registrada; si escribís por tu hija, el de ella) 🏑`);
    }
    return true;
  }
  if (accion === 'pago_luego' || accion === 'pago_proxima') {
    await responderPromesaPago(remitente, cli, mensaje || botones.BOTONES.pago_luego);
    return true;
  }
  if (accion === 'mantener_turno' || accion === 'dejar_turno') {
    if (await manejarRespuestaAusencia(remitente, accion === 'mantener_turno' ? 'si' : 'no')) return true;
    // Sin consulta abierta (ya respondió antes): que lo vea una persona.
    await marcarParaResponder(remitente, quien, mensaje, `tocó "${botones.BOTONES[accion]}"`);
    await enviarWhatsApp(remitente, `¡Gracias${n1}! Le paso tu respuesta al equipo y te escriben por acá 🏑`, nombre);
    return true;
  }
  if (accion === 'dejar_lugar') {
    // Aviso de suspensión → "Dejar mi lugar libre". No se suspende sola: queda el
    // SÍ/NO de suspensión para Cosaco (si no estaba ya pedido, se pide ahora).
    if (cli && cli.id) {
      const { rows: ya } = await pool.query(`SELECT 1 FROM suspensiones_pendientes WHERE cliente_id = $1`, [cli.id]);
      if (!ya.length) {
        await pool.query(
          `INSERT INTO suspensiones_pendientes (cliente_id, cliente_nombre, telefono) VALUES ($1, $2, $3)`,
          [cli.id, cli.nombre, remitente]);
      }
      await avisarEquipo(`🚪 ${quien} tocó "Dejar mi lugar libre" en el aviso de suspensión. Cuando te llegue el SÍ/NO para suspenderla, respondé SÍ para liberar su turno.`);
    } else {
      await marcarParaResponder(remitente, quien, mensaje, 'quiere dejar su lugar libre');
    }
    await enviarWhatsApp(remitente,
      `Entendido${n1}. Le aviso al equipo para liberar tu lugar. Las puertas siempre están abiertas: cuando quieras volver, escribinos y te buscamos un horario 🏑`, nombre);
    return true;
  }
  if (accion === 'hablar' || accion === 'quiero_volver') {
    await marcarParaResponder(remitente, quien, mensaje, accion === 'hablar' ? 'pidió hablar con el profe' : 'quiere volver');
    await enviarWhatsApp(remitente, accion === 'hablar'
      ? `¡Listo${n1}! Le aviso al profe y te escribe por acá 🏑`
      : `¡Qué bueno${n1}! Le aviso al equipo y te escriben por acá para buscarte un turno 🏑`, nombre);
    return true;
  }
  return false;
}

async function procesarMensaje(mensaje, remitente, profileName = null, buttonPayload = null) {
  try {
    // "esCosaco" ahora significa "es un OPERADOR" (Cosaco o el administrativo).
    // Se mantiene el nombre de la variable para no tocar las ~10 ramas de abajo.
    const esCosaco = esOperador(remitente);
    console.log('remitente:', remitente, '| esOperador:', esCosaco);

    // "Tomar el control": si Cosaco pausó esta conversación, el bot NO responde.
    // El mensaje del cliente ya se guardó en el webhook, así que Cosaco lo ve en
    // el panel y responde a mano. Se ignora solo para clientes, nunca para Cosaco.
    if (!esCosaco && await botPausado(remitente)) {
      console.log('Bot pausado para', remitente, '— no responde (Cosaco al control)');
      return;
    }

    // ── BOTÓN TOCADO EN UN AVISO (determinístico, nunca la IA) ─────────────
    if (!esCosaco) {
      const accion = botones.accionDeBoton(buttonPayload, mensaje);
      if (accion && await manejarBoton(accion, remitente, mensaje, profileName)) return;
    }
    const mensajeUpper = mensaje.trim().toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const esSiNo = ['SI', 'S', 'NO', 'N'].includes(mensajeUpper);

    // ── CONFIRMACIÓN DE INSCRIPCIÓN (PRIORIDAD sobre el menú) ──────────────
    // Va ANTES del menú: si hay una inscripción esperando confirmación, un
    // "holis, sí confirmo" NO debe abrir el menú (eso perdía la inscripción).
    if (!esCosaco) {
      const { rows: regP } = await pool.query('SELECT datos FROM registros_pendientes WHERE telefono = $1', [remitente]);
      if (regP.length > 0) {
        const t = mensaje.trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
        const niega = /\b(no|cancelar|cancela|todavia|despues|espera|ahora no|mas tarde)\b/.test(t);
        const afirma = /\b(si|confirmo|confirmar|confirmado|confirmada|dale|ok|okay|listo|de una|obvio|claro|perfecto|acepto|correcto)\b/.test(t);
        if (afirma && !niega) {
          const datos = regP[0].datos;
          if (!GYM_TOKEN) await loginConReintentos(3, 3000);
          const resultado = await ejecutarTool('registrar_cliente_y_asignar_turno', datos, remitente);
          await pool.query('DELETE FROM registros_pendientes WHERE telefono = $1', [remitente]);
          if (resultado.ok) {
            const turnosData = await ejecutarTool('get_turnos', {}, remitente);
            const turnosStr = (datos.turno_ids || []).map(id => {
              const tt = Array.isArray(turnosData) ? turnosData.find(x => x.id === id) : null;
              return tt ? `📅 ${tt.dia_semana} ${tt.hora_inicio}` : `📅 Turno ${id}`;
            }).join('\n');
            const texto = `¡Todo listo ${datos.nombre}! Ya quedaste registrado/a en Hockey Vivo 🎉\n\nTus turnos:\n${turnosStr}\n\nSumate al grupo de WhatsApp del gimnasio para enterarte de todo 👇\n${GRUPO_WHATSAPP}\n\nNo olvidés traer: 🏑 Palo | 👟 Botines | 💧 Agua\n¡Te esperamos! 💪`;
            await enviarWhatsApp(remitente, texto, datos.nombre);
            guardarMensaje(remitente, datos.nombre, texto, 'agente');
          } else {
            await enviarWhatsApp(remitente, 'Ya tomamos nota, en breve te confirmamos tu lugar 🏑', datos.nombre);
            await enviarWhatsApp(jefeDe(remitente), `⚠️ Error al registrar a ${datos.nombre}: ${resultado.error}`);
          }
          return;
        }
        if (niega) {
          await pool.query('DELETE FROM registros_pendientes WHERE telefono = $1', [remitente]);
          await enviarWhatsApp(remitente, 'Dale, no hay problema. Cuando quieras coordinar tu lugar, escribinos 🏑');
          return;
        }
        // Ni sí ni no claro → repreguntar (NO mostrar el menú)
        await enviarWhatsApp(remitente, `¿Confirmás tu inscripción en Hockey Vivo? Respondé *Sí* o *No* 🏑`);
        return;
      }
    }

    // (Diseño conversacional: sin menú. Los saludos y consultas los maneja la IA;
    // los pagos y comprobantes se detectan por texto y se te mandan a confirmar.)

    // ── AVISO DE LESIÓN ────────────────────────────────────────────────────
    // Si el cliente menciona una lesión/problema físico, avisar a Cosaco para que
    // evalúe suspender el servicio. NO corta la conversación (el bot igual le
    // responde). Throttle 6h por cliente. No toma ninguna acción automática.
    if (!esCosaco && guards.esLesion(mensaje)) {
      const ultimo = lesionAvisada.get(remitente) || 0;
      if (Date.now() - ultimo > 6 * 3600000) {
        lesionAvisada.set(remitente, Date.now());
        const cliL = await buscarClientePorTelefono(remitente).catch(() => null);
        const quien = cliL ? cliL.nombre : (profileName || String(remitente).replace('whatsapp:', ''));
        enviarWhatsApp(jefeDe(remitente),
          `🩹 ${quien} mencionó una lesión:\n"${mensaje.slice(0, 180)}"\nRevisá si conviene suspenderle el servicio hasta que se recupere. (Solo aviso — no hice nada automático)`).catch(() => {});
        logActividad('lesion', quien, null, remitente);
      }
      // NO return: el bot le responde igual (la IA responde con empatía).
    }

    // ── SEGUIMIENTO: respuesta a "¿querés mantener tu turno?" (faltó) ──────
    if (!esCosaco && await manejarRespuestaAusencia(remitente, mensaje).catch(e => { console.error('[AUSENCIA]', e.message); return false; })) {
      return;
    }

    // ── 0-bis. ESPERANDO EL MONTO (le preguntamos "¿cuánto pagaste?") ─────
    if (!esCosaco && montoPendiente.has(remitente)) {
      const datos = montoPendiente.get(remitente);
      // Si en vez del monto mandó "Pagué 35000 por Otra Jugadora" → Modelo 3
      const tercerosM = guards.parsearPagosPorTerceros(mensaje);
      if (tercerosM.length >= 1) {
        montoPendiente.delete(remitente);
        await manejarPagosPorTerceros(remitente, tercerosM);
        return;
      }
      // MODELO 1: le propusimos el monto de su plan → "sí" lo acepta.
      if (datos.montoSugerido && guards.esAfirmacion(mensaje)) {
        montoPendiente.delete(remitente);
        const r = await encolarPagoCliente(remitente, { id: datos.clienteId, nombre: datos.clienteNombre }, datos.montoSugerido, datos.metodo);
        await enviarWhatsApp(remitente, r === 'duplicado'
          ? `¡Ya lo tengo registrado! En breve te confirmamos 🏑`
          : `¡Perfecto! Ya le avisé al equipo, en breve te confirmamos 🏑`, datos.clienteNombre);
        return;
      }
      // "No" al monto sugerido → seguimos esperando el monto real.
      if (datos.montoSugerido && /^no\b/i.test(guards.normalizarTexto(mensaje)) && !(guards.parsearMontoPago(mensaje) > 0)) {
        montoPendiente.set(remitente, { ...datos, montoSugerido: undefined });
        await enviarWhatsApp(remitente, `Dale, ¿cuánto pagaste entonces? (ej: 29000)`, datos.clienteNombre);
        return;
      }
      // Cortesía mientras esperamos el monto → limpiar y cortar (no insistir).
      if (guards.esCortesia(mensaje)) {
        montoPendiente.delete(remitente);
        await enviarWhatsApp(remitente, `¡De nada! Cuando tengas el monto me lo pasás y lo registramos 🏑`, datos.clienteNombre);
        return;
      }
      const monto = guards.parsearMontoPago(mensaje) || 0;
      if (monto > 0) {
        montoPendiente.delete(remitente);
        const metodoMsg = /efectivo|efvo/i.test(mensaje) ? 'Efectivo' : (datos.metodo || 'Transferencia');
        await encolarPagoCliente(remitente, { id: datos.clienteId, nombre: datos.clienteNombre }, monto, metodoMsg);
        await enviarWhatsApp(remitente, `¡Perfecto! Ya le avisé al equipo, en breve te confirmamos 🏑`, datos.clienteNombre);
      } else {
        await enviarWhatsApp(remitente, `No pude leer el monto 😅 Escribímelo en números, ej: *35000*${datos.montoSugerido ? ` (o respondé *SÍ* si fueron $${fmtPesos(datos.montoSugerido)})` : ''}`, datos.clienteNombre);
      }
      return;
    }

    // ── 0. COMPROBANTE PENDIENTE ───────────────────────────────────────────
    if (!esCosaco && comprobantePendiente.has(remitente)) {
      // Cortesía ("gracias", "ok"...) → no es nombre: limpiar estado y cortar.
      if (guards.esCortesia(mensaje)) {
        comprobantePendiente.delete(remitente);
        pagosEsperandoNombre.delete(remitente);
        await enviarWhatsApp(remitente, `¡De nada! Cualquier cosa escribinos 🏑`);
        return;
      }
      // "Pagué 35000 por Emilia Medina (y 35000 por Sol Medina)" → Modelo 3.
      const tercerosC = guards.parsearPagosPorTerceros(mensaje);
      if (tercerosC.length >= 1) {
        comprobantePendiente.delete(remitente);
        pagosEsperandoNombre.delete(remitente);
        await manejarPagosPorTerceros(remitente, tercerosC);
        return;
      }
      // ACUMULAR datos entre mensajes: guardamos lo que ya sabemos (ficha y/o
      // monto) en pagosEsperandoNombre y lo MERGEAMOS con lo que venga ahora. Antes
      // cada mensaje se parseaba aislado y el nombre guardado NUNCA se leía → el bot
      // pedía nombre, después monto, y volvía a pedir nombre (loop infinito real).
      const prev = pagosEsperandoNombre.get(remitente) || {};
      // Monto: del mensaje (parser tolerante: "35", "35 mil", "29mil", "35k") o el previo.
      const montoMsg = guards.parsearMontoPago(mensaje);
      const monto = (montoMsg && montoMsg > 0) ? montoMsg : (prev.monto || null);
      // Ficha: si ya la teníamos, la usamos; si no, intentamos resolverla ahora.
      let clienteId = prev.clienteId || null;
      let clienteNombre = prev.clienteNombre || null;
      if (!clienteId) {
        // Sacar montos (incluidos "29mil", "$35.000") y quedarnos con el nombre real.
        const nombreTxt = guards.limpiarNombreBuscado(mensaje.replace(/\$?\d[\d.,]*\w*/g, ' '));
        if (nombreTxt && nombreTxt.split(' ').filter(Boolean).length >= 2) {
          if (!GYM_TOKEN) await loginConReintentos(3, 3000);
          const clientes = await ejecutarTool('get_clientes', { buscar: nombreTxt }, remitente);
          let fuertes = guards.filtrarClientesPorNombre(nombreTxt, clientes);
          // Fallback: el cliente puso un nombre de más (2do nombre que no está en la
          // ficha). Aceptar si la ficha está CONTENIDA en lo que escribió y es única.
          if (fuertes.length === 0) {
            fuertes = (Array.isArray(clientes) ? clientes : []).filter(c => guards.nombreCoincide(c && c.nombre, nombreTxt));
          }
          if (fuertes.length === 1) {
            clienteId = fuertes[0].id; clienteNombre = fuertes[0].nombre;
          } else if (fuertes.length > 1) {
            pagosEsperandoNombre.set(remitente, { monto: monto || undefined });
            comprobantePendiente.set(remitente, true);
            await enviarWhatsApp(remitente, `Hay varias jugadoras que coinciden con "${nombreTxt}" 🤔 Pasame el nombre y apellido completos tal como está registrada.`);
            return;
          } else {
            pagosEsperandoNombre.set(remitente, { monto: monto || undefined });
            comprobantePendiente.set(remitente, true);
            await enviarWhatsApp(remitente, `No encontré a "${nombreTxt}" en el sistema 🤔 Pasame el nombre y apellido de la jugadora tal como está registrada. Si escribís por tu hija, es el nombre de ella (no el tuyo) 🏑`);
            return;
          }
        }
      }

      if (clienteId && monto) {
        comprobantePendiente.delete(remitente);
        pagosEsperandoNombre.delete(remitente);
        if (await hayPagoPendiente(clienteId)) {
          await enviarWhatsApp(remitente, `¡Ya lo tengo registrado! En breve te confirmamos 🏑`, clienteNombre);
          return;
        }
        await pool.query(
          `INSERT INTO pagos_pendientes (cliente_id, cliente_nombre, cliente_from, monto, metodo) VALUES ($1, $2, $3, $4, $5)`,
          [clienteId, clienteNombre, remitente, monto, 'Transferencia']
        );
        const { rows: existing } = await pool.query(`SELECT COUNT(*) AS count FROM pagos_pendientes WHERE esperando_confirmacion = true`);
        if (parseInt(existing[0].count) <= 1) {
          const msg = `💰 Comprobante de ${clienteNombre} - $${monto} - Transferencia\n¿Confirmás? SÍ o NO`;
          await twilioClient.messages.create({ from: TWILIO_FROM, to: jefeDe(remitente), body: msg });
          guardarMensaje(jefeDe(remitente), null, msg, 'agente');
        }
        await enviarWhatsApp(remitente, `¡Gracias! Ya le avisé al equipo, en breve te confirmamos 🏑`, clienteNombre);
        return;
      }

      // Ya sabemos QUIÉN es pero falta el monto → Modelo 1 (proponer el del plan).
      if (clienteId && !monto) {
        comprobantePendiente.delete(remitente);
        pagosEsperandoNombre.delete(remitente);
        await pedirMontoConSugerencia(remitente, { id: clienteId, nombre: clienteNombre }, 'Transferencia',
          `¡Gracias ${String(clienteNombre).split(' ')[0]}! 🏑`);
        return;
      }

      // Falta algo: guardar lo que tengamos y pedir SOLO lo que falta.
      pagosEsperandoNombre.set(remitente, {
        clienteId: clienteId || undefined,
        clienteNombre: clienteNombre || undefined,
        monto: monto || undefined,
      });
      comprobantePendiente.set(remitente, true);
      if (!clienteId) {
        await enviarWhatsApp(remitente, `Para registrarlo rápido escribime así 👇\n*Pagué 35000 por Nombre Apellido*\n(el nombre de la jugadora tal como está registrada; si escribís por tu hija, el de ella) 🏑`);
      } else {
        await enviarWhatsApp(remitente, `¡Gracias ${clienteNombre.split(' ')[0]}! ¿Cuál fue el monto que transferiste? (ej: 35000)`, clienteNombre);
      }
      return;
    }

    // ── 1. MODO SECRETARIO (solo Cosaco) ──────────────────────────────────
    if (esCosaco) {
      // ── CONFIRMAR FECHA DE INICIO AL PAGAR (reactivación) ─────────────────
      // Cuando se paga un cliente que estaba en seguimiento/suspendido, el bot
      // propone su ÚLTIMA ASISTENCIA como fecha de inicio y espera que Cosaco
      // confirme (SÍ) o mande otra fecha. Va PRIMERO para que ese "SÍ"/fecha no
      // se confunda con la confirmación normal del pago.
      if (fechaInicioPagoPendiente.has(remitente)) {
        const fd = fechaInicioPagoPendiente.get(remitente);
        const low = mensaje.trim().toLowerCase();
        if (mensajeUpper === 'SI' || mensajeUpper === 'S' || /^(dale|confirmo|correcto|esa|esa fecha|si esa|ok esa|de una)$/.test(low)) {
          await finalizarPagoConFecha(remitente, fd, fd.propuesta);
          return;
        }
        if (/^(cancelar|cancela|no|dejalo|despues|despu[eé]s|luego)$/.test(low)) {
          fechaInicioPagoPendiente.delete(remitente);
          await enviarWhatsApp(remitente, `Ok, no registré el pago de ${fd.pago.cliente_nombre}. Quedó pendiente — escribí "pendientes" cuando quieras retomarlo.`);
          return;
        }
        const fecha = guards.parsearFechaInicio(mensaje);
        if (fecha) { await finalizarPagoConFecha(remitente, fd, fecha); return; }
        // Si parece un intento de fecha fallido, avisamos; si no, no bloqueamos.
        const pareceFecha = /^\s*\d{1,2}\s*[\/\-.]\s*\d{1,2}/.test(low)
          || /^\s*(hoy|ayer|manana|mañana)\b/.test(low)
          || /^\s*\d{1,2}\s+(de\s+)?[a-zñáéíóú]+/i.test(low);
        if (pareceFecha) {
          await enviarWhatsApp(remitente, `No entendí la fecha 🤔 Mandame día/mes/año (ej: 20/08/2026), o "SÍ" para usar ${fmtFechaAR(fd.propuesta)} (su última asistencia). O "cancelar".`);
          return;
        }
        // no parece fecha → seguir con el resto de handlers (no return)
      }

      // ── SELECCIÓN DE FICHA (fichas duplicadas): Cosaco responde el número ──
      // Va PRIMERO para que ese "1"/"2" elija la ficha y NUNCA se interprete como
      // monto ($1). Solo se activa si hay una selección pendiente.
      if (seleccionPagoPendiente.has(remitente)) {
        const sel = seleccionPagoPendiente.get(remitente);
        const mLimpio = mensaje.trim().toLowerCase();
        if (/^(no|cancelar|nada|dejalo|olvidalo)$/.test(mLimpio)) {
          seleccionPagoPendiente.delete(remitente);
          await enviarWhatsApp(remitente, 'Ok, cancelo esa carga. Decime de nuevo cuando quieras 🏑');
          return;
        }
        const mNum = mensaje.trim().match(/^#?\s*(\d{1,2})$/);
        if (mNum) {
          const idx = parseInt(mNum[1], 10) - 1;
          if (idx >= 0 && idx < sel.candidatos.length) {
            const cliente = sel.candidatos[idx];
            seleccionPagoPendiente.delete(remitente);
            if (sel.monto && sel.monto > 0) {
              await encolarPagoConfirmable(remitente, cliente, sel.monto, sel.metodo || 'Transferencia');
            } else {
              // Faltaba el monto: ahora que sabemos la ficha, lo pedimos.
              cobrosPendientesDatos.set(remitente, { nombreCliente: cliente.nombre, metodo: sel.metodo || 'Transferencia', clienteId: cliente.id, clienteNombre: cliente.nombre });
              await enviarWhatsApp(remitente, `Elegiste a ${cliente.nombre}. ¿Cuál fue el monto?`);
            }
            return;
          }
          await enviarWhatsApp(remitente, `Ese número no está en la lista. Elegí entre 1 y ${sel.candidatos.length}, o escribí "no" para cancelar.`);
          return;
        }
        // No fue número ni cancelación → recordar que estamos esperando la elección.
        await enviarWhatsApp(remitente, `Necesito que elijas con un número (1 a ${sel.candidatos.length}) cuál ficha es, o "no" para cancelar.`);
        return;
      }

      // ── REGISTRO DE PAGO(S) POR COSACO — DETERMINÍSTICO (nunca la IA) ─────
      // Cosaco pide registrar uno o varios pagos, en UNA línea o en varias, con o
      // sin comas ("registrá el pago de María Allende $35000 Máxima Ruiz $42000").
      // Parseamos nombre+monto, resolvemos la ficha y ENCOLAMOS; después la
      // confirmación es de a uno con SÍ/NO. Antes, cuando venían en un solo
      // renglón, esto caía en la IA, que INVENTABA "✅ Pago registrado" sin
      // escribir nada en el sistema (plata perdida). Esto lo elimina de raíz.
      const pagosLibres = guards.parsearPagosLibres(mensaje);
      const pedidoDePago = guards.esPedidoDeRegistroPago(mensaje) || pagosLibres.length >= 2;
      if (pedidoDePago && pagosLibres.length >= 1) {
        if (!GYM_TOKEN) await loginConReintentos(3, 3000);
        const procesados = [];
        for (const p of pagosLibres) {
          // Beca en el texto del nombre ("... beca 50%")
          const mBeca = p.nombre.match(/beca[^\d]*([\d]+)\s*%/i);
          const nombreBusca = guards.limpiarNombreBuscado(p.nombre) || p.nombre;
          const clientes = await ejecutarTool('get_clientes', { buscar: nombreBusca }, remitente);
          const fuertes = guards.filtrarClientesPorNombre(nombreBusca, clientes);
          if (fuertes.length === 1) {
            const cliente = fuertes[0];
            const becaPct = p.beca || (mBeca ? mBeca[1] : null);
            const metodo = becaPct ? `${p.metodo} (Beca ${becaPct}%)` : p.metodo;
            await pool.query(`DELETE FROM pagos_pendientes WHERE esperando_confirmacion = true AND cliente_id = $1`, [cliente.id]);
            await pool.query(
              `INSERT INTO pagos_pendientes (cliente_id, cliente_nombre, cliente_from, monto, metodo) VALUES ($1, $2, $3, $4, $5)`,
              [cliente.id, cliente.nombre, remitente, p.monto, metodo]
            );
            procesados.push({ nombre: cliente.nombre, monto: p.monto, metodo });
          } else if (fuertes.length > 1) {
            procesados.push({ nombre: p.nombre, monto: p.monto, ambiguo: true });
          } else {
            procesados.push({ nombre: p.nombre, monto: p.monto, noEncontrado: true });
          }
        }

        const { rows: cola } = await pool.query(`SELECT * FROM pagos_pendientes WHERE esperando_confirmacion = true ORDER BY id ASC`);
        const fmt = n => Number(n).toLocaleString('es-AR');
        const okCount = procesados.filter(p => !p.ambiguo && !p.noEncontrado).length;
        let resumen = okCount ? `Encolé ${okCount} pago(s) para confirmar:\n` : '';
        for (const p of procesados) {
          if (p.ambiguo) resumen += `⚠️ Hay varias fichas de "${p.nombre}" — cargalo aparte para elegir cuál.\n`;
          else if (p.noEncontrado) resumen += `⚠️ No encontré a "${p.nombre}" — revisá el nombre y apellido completos.\n`;
          else resumen += `• ${p.nombre} — $${fmt(p.monto)} ${p.metodo}\n`;
        }
        if (cola.length > 0) {
          await enviarWhatsApp(jefeDe(remitente), resumen.trim());
          await mostrarSiguientePendiente(remitente);   // arranca la confirmación de a uno (SÍ/NO)
        } else {
          resumen += `\nNo pude encolar ninguno. Escribime "Nombre Apellido $monto" (podés poner varios).`;
          await enviarWhatsApp(jefeDe(remitente), resumen.trim());
        }
        return;
      }

      // "pendientes" / "confirmar" / "confirmar pagos" → arranca el flujo
      // determinístico de confirmación UNO POR UNO (nunca lo maneja la IA:
      // la IA no tiene forma de registrar pagos y antes "decía" que confirmaba
      // sin hacerlo, perdiendo la plata).
      const esComandoConfirmar = guards.esComandoConfirmarPagos(mensaje);
      if (esComandoConfirmar) {
        console.log('Procesando pendientes para Cosaco...');
        const { rows: pagos } = await pool.query(`SELECT * FROM pagos_pendientes WHERE esperando_confirmacion = true ORDER BY id ASC`);
        const { rows: susps } = await pool.query(`SELECT * FROM suspensiones_pendientes WHERE esperando_confirmacion = true ORDER BY timestamp ASC`);
        console.log('Pagos pendientes:', pagos.length, '| Suspensiones:', susps.length);
        if (pagos.length === 0 && susps.length === 0) {
          await enviarWhatsApp(jefeDe(remitente), '✅ No hay pendientes de confirmación');
          return;
        }
        // Resumen breve + arrancar la confirmación de a uno
        if (pagos.length > 0) {
          let res = `📋 Tenés ${pagos.length} pago(s) para confirmar, de a uno:\n`;
          for (const p of pagos) res += `• ${p.cliente_nombre} — $${p.monto} ${p.metodo}\n`;
          res += `\nEmpecemos 👇`;
          await enviarWhatsApp(remitente, res);
          await mostrarSiguientePendiente(remitente);
        }
        if (susps.length > 0) {
          let res = `⚠️ Suspensiones pendientes (${susps.length}):\n`;
          for (const s of susps) res += `- ${s.cliente_nombre}\n`;
          res += `Respondé SÍ o NO para cada una cuando termines los pagos.`;
          await enviarWhatsApp(jefeDe(remitente), res);
        }
        return;
      }

      // Si/No → tercer turno pendiente de autorización
      if (esSiNo && tercerTurnoPendiente.has(remitente)) {
        const datos = tercerTurnoPendiente.get(remitente);
        tercerTurnoPendiente.delete(remitente);
        if (mensajeUpper === 'SI' || mensajeUpper === 'S') {
          if (!GYM_TOKEN) await loginConReintentos(3, 3000);
          const hdrs = { Authorization: `Bearer ${GYM_TOKEN}` };
          // FIX: asignar TODOS los turnos autorizados (antes solo el primero).
          // Todo o nada: el turno viejo se quita solo si entraron todos los nuevos.
          const ids = datos.turnoIds || (datos.turnoId ? [datos.turnoId] : []);
          const api = turnosLib.clienteApiTurnos(fetch, GYM_API, hdrs, datos.clienteId);
          const res = await turnosLib.aplicarCambioTurnos(api, { agregarIds: ids, quitarIds: datos.quitarIds || [] });
          const ok = res.ok ? [...res.agregados, ...res.yaTenia] : [];
          const mal = res.ok ? [] : res.fallidos.map(f => f.turno_id);
          logActividad('turnos_asignados', `${datos.clienteNombre}: ${ok.length} turno(s) autorizados`, ok.length, datos.clienteFrom);
          if (mal.length === 0) {
            await enviarWhatsApp(jefeDe(remitente), `✅ ${ok.length} turno(s) asignados a ${datos.clienteNombre}`);
            await enviarWhatsApp(datos.clienteFrom, `¡Listo! Tus ${ok.length} turno(s) fueron autorizados y asignados 🏑`, datos.clienteNombre);
          } else {
            await enviarWhatsApp(jefeDe(remitente),
              `⚠️ ${datos.clienteNombre}: no se pudo asignar (turnos ${mal.join(', ')} — ¿llenos o bloqueados?). No toqué nada: sus turnos quedaron como estaban.`);
            await enviarWhatsApp(datos.clienteFrom,
              `Hubo un problema con la asignación; tus turnos quedaron como estaban y el equipo lo está revisando 🏑`,
              datos.clienteNombre);
          }
        } else {
          await enviarWhatsApp(jefeDe(remitente), `👍 3er turno de ${datos.clienteNombre} no autorizado`);
          await enviarWhatsApp(datos.clienteFrom,
            `Tu solicitud no fue aprobada por el momento. Podés elegir cambiar uno de tus turnos actuales si querés 🏑`, datos.clienteNombre);
        }
        return;
      }

      // Si/No → pago pendiente
      const { rows: pagosPend } = await pool.query(
        `SELECT * FROM pagos_pendientes WHERE esperando_confirmacion = true ORDER BY id ASC LIMIT 1`
      );
      if (pagosPend.length > 0 && esSiNo) {
        await manejarConfirmacionPago(mensajeUpper, pagosPend[0], remitente);
        return;
      }

      // ── CORRECCIÓN DE NOMBRE sobre un pago pendiente ──────────────────────
      // "No, Martina Munar" / "no es Delfina Coronel" / "era Juan Perez":
      // descarta el pendiente actual y re-resuelve el nombre corregido,
      // CONSERVANDO el monto/método. Antes esto lo tomaba la IA, que solo
      // reescribía el texto sin cambiar el registro → confirmaba a la persona
      // equivocada. Ahora es determinístico.
      if (pagosPend.length > 0 && !esSiNo) {
        const mCorr = mensaje.trim().match(/^no[,.\-!\s]+(?:es\s+|era\s+|es la\s+|es el\s+)?([a-záéíóúüñ][a-záéíóúüñ\s.]+)$/i);
        if (mCorr) {
          const nombreCorregido = mCorr[1].replace(/[.!]+$/, '').trim();
          // Evitar falsos positivos tipo "no gracias", "no se", "no todavia"
          const descartes = /^(gracias|se|s[eé]|todav[ií]a|todavia|ahora|por ahora|aun|a[uú]n|nada|ninguno|ninguna|es correcto|est[aá] bien|esta bien)$/i;
          if (nombreCorregido.length >= 3 && !descartes.test(nombreCorregido)) {
            const pendiente = pagosPend[0];
            const monto = pendiente.monto;
            const metodo = pendiente.metodo || 'Transferencia';
            // Descartar el pendiente equivocado
            await pool.query(`DELETE FROM pagos_pendientes WHERE id = $1`, [pendiente.id]);
            if (!GYM_TOKEN) await loginConReintentos(3, 3000);
            await resolverYEncolarPago(remitente, nombreCorregido, monto, metodo);
            return;
          }
        }
      }

      // Si/No → suspensión pendiente
      const { rows: suspsPend } = await pool.query(
        `SELECT * FROM suspensiones_pendientes WHERE esperando_confirmacion = true ORDER BY timestamp ASC LIMIT 1`
      );
      if (suspsPend.length > 0 && esSiNo) {
        const susp = suspsPend[0];
        await pool.query(`DELETE FROM suspensiones_pendientes WHERE id = $1`, [susp.id]);
        if (mensajeUpper === 'SI' || mensajeUpper === 'S') {
          const suspsPendientes = await pool.query('SELECT * FROM suspensiones_pendientes WHERE esperando_confirmacion = true');
          console.log('Suspensiones pendientes en DB:', suspsPendientes.rows.length);
          await fetch(`${GYM_API}/clientes/${susp.cliente_id}/suspender`, {
            method: 'DELETE', headers: { Authorization: `Bearer ${GYM_TOKEN}` }
          });
          // Si estaba en seguimiento, sacarlo de la lista también (no-op si no lo estaba).
          await fetch(`${GYM_API}/clientes/${susp.cliente_id}/seguimiento`, {
            method: 'DELETE', headers: { Authorization: `Bearer ${GYM_TOKEN}` }
          }).catch(() => {});
          logActividad('seguimiento_suspendido', `${susp.cliente_nombre} (autorizado)`, null, susp.telefono);
          await enviarWhatsApp(jefeDe(remitente), `✅ ${susp.cliente_nombre} suspendido correctamente`);
        } else {
          await enviarWhatsApp(jefeDe(remitente), `👍 Ok, ${susp.cliente_nombre} no fue suspendido`);
        }
        const { rows: sig } = await pool.query(
          `SELECT * FROM suspensiones_pendientes WHERE esperando_confirmacion = true ORDER BY timestamp ASC LIMIT 1`
        );
        if (sig.length > 0) {
          await enviarWhatsApp(jefeDe(remitente),
            `⚠️ Siguiente: ${sig[0].cliente_nombre} lleva días sin pagar. ¿Suspendo? SÍ o NO`);
        }
        return;
      }

      // Cosaco mandó solo un número → completar cobro pendiente de datos
      const matchNumeroSolo = mensaje.match(/^\$?([\d.,]+)\s*(transferencia|efectivo)?$/i);
      if (matchNumeroSolo && cobrosPendientesDatos.has(remitente)) {
        const datos = cobrosPendientesDatos.get(remitente);
        cobrosPendientesDatos.delete(remitente);
        const monto = parseFloat(matchNumeroSolo[1].replace(/\./g, '').replace(',', '.'));
        const metodo = matchNumeroSolo[2]
          ? (matchNumeroSolo[2].charAt(0).toUpperCase() + matchNumeroSolo[2].slice(1).toLowerCase())
          : datos.metodo || 'Transferencia';
        if (!(monto > 0)) {
          cobrosPendientesDatos.set(remitente, datos); // seguir esperando un monto válido
          await enviarWhatsApp(jefeDe(remitente), `⚠️ Ese monto no es válido. ¿Cuál fue el monto de ${datos.clienteNombre}?`);
          return;
        }
        await pool.query(`DELETE FROM pagos_pendientes WHERE esperando_confirmacion = true AND cliente_id = $1`, [datos.clienteId]);
        await pool.query(
          `INSERT INTO pagos_pendientes (cliente_id, cliente_nombre, cliente_from, monto, metodo) VALUES ($1, $2, $3, $4, $5)`,
          [datos.clienteId, datos.clienteNombre, remitente, monto, metodo]
        );
        const { rows: existing } = await pool.query(`SELECT COUNT(*) AS count FROM pagos_pendientes WHERE esperando_confirmacion = true`);
        if (parseInt(existing[0].count) > 1) {
          await enviarWhatsApp(jefeDe(remitente), `✅ Pago de ${datos.clienteNombre} $${monto} encolado`);
        } else {
          await enviarWhatsApp(jefeDe(remitente),
            `💰 ${datos.clienteNombre} - $${monto} - ${metodo}\n¿Confirmás? SÍ o NO`);
        }
        return;
      }

      // "confirmar/registrar el pago de [Nombre] [$monto] [en/por metodo]"
      // Tolera "en/por" antes del método y signos finales ("...29000 en transferencia?").
      const matchConfirmar = mensaje.match(/(?:confirm[aá]r?|registr[aá]r?|carg[aá]r?)\s+el\s+pago\s+de\s+(.+?)(?:\s+\$?(\d[\d.,]*))?(?:\s+(?:en\s+|por\s+)?(transferencia|efectivo|transf|efvo))?\s*[?.!¿¡]*$/i);
      // "[Nombre] pagó/pago [$monto] [metodo]" — solo cuando empieza con nombre
      const matchPagoNombre = !matchConfirmar && mensaje.match(/^([A-Za-záéíóúüñÁÉÍÓÚÜÑ\s]+?)\s+pag[oó]\s*\$?(\d[\d.,]*)?[\s,]*(?:en\s+|por\s+)?(efectivo|transferencia|transf|efvo)?\s*[?.!¿¡]*$/i);

      const matchPago = matchConfirmar || matchPagoNombre;
      if (matchPago) {
        const nombreCrudo = (matchConfirmar ? matchConfirmar[1] : matchPagoNombre[1]).replace(/[?.!¿¡]+$/, '').trim();
        // Sacar muletillas ("por favor", "pago", "?"...) para que el match no falle.
        const nombreBuscar = guards.limpiarNombreBuscado(nombreCrudo) || nombreCrudo;
        const montoRaw = matchConfirmar ? matchConfirmar[2] : matchPagoNombre[2];
        const metodoRaw = matchConfirmar ? matchConfirmar[3] : matchPagoNombre[3];
        const monto = montoRaw ? parseFloat(montoRaw.replace(/\./g, '').replace(',', '.')) : null;
        const metodo = /efec|efvo/i.test(metodoRaw || '') ? 'Efectivo' : 'Transferencia';

        if (!GYM_TOKEN) await loginConReintentos(3, 3000);
        const clientes = await ejecutarTool('get_clientes', { buscar: nombreBuscar }, remitente);
        const fuertes = guards.filtrarClientesPorNombre(nombreBuscar, clientes);

        // Sin monto → primero resolver a UN cliente, después pedir el monto.
        if (!monto) {
          if (fuertes.length === 1) {
            const cliente = fuertes[0];
            cobrosPendientesDatos.set(remitente, { nombreCliente: nombreBuscar, metodo, clienteId: cliente.id, clienteNombre: cliente.nombre });
            await enviarWhatsApp(jefeDe(remitente), `Encontré a ${cliente.nombre}. ¿Cuál fue el monto?`);
            return;
          }
          if (fuertes.length > 1) {
            seleccionPagoPendiente.set(remitente, { candidatos: fuertes, monto: null, metodo });
            let msg = `Hay ${fuertes.length} fichas de "${nombreBuscar}". ¿Cuál? Respondé el número:\n`;
            fuertes.forEach((c, i) => { msg += `${i + 1}. ${c.nombre}${c.estado ? ' — ' + c.estado : ''}\n`; });
            await enviarWhatsApp(jefeDe(remitente), msg.trim());
            return;
          }
          await enviarWhatsApp(jefeDe(remitente), `⚠️ No encontré una ficha que coincida con "${nombreBuscar}". Verificá el nombre completo.`);
          return;
        }

        // Con nombre y monto → resolver (nombre+apellido) y encolar / preguntar cuál.
        await resolverYEncolarPago(remitente, nombreBuscar, monto, metodo);
        return;
      }

      // "suspendé a [nombre]"
      const matchSuspender = mensaje.match(/suspen[dé]+\s+a\s+(.+)/i);
      if (matchSuspender) {
        const nombreBuscar = matchSuspender[1].trim();
        if (!GYM_TOKEN) await loginConReintentos(3, 3000);
        const clientes = await ejecutarTool('get_clientes', { buscar: nombreBuscar }, remitente);
        if (Array.isArray(clientes) && clientes.length > 0) {
          const cliente = clientes[0];
          await pool.query(
            `INSERT INTO suspensiones_pendientes (cliente_id, cliente_nombre, esperando_confirmacion) VALUES ($1, $2, true)`,
            [cliente.id, cliente.nombre]
          );
          await enviarWhatsApp(jefeDe(remitente), `⚠️ ¿Suspendés a ${cliente.nombre}? SÍ o NO`);
        } else {
          await enviarWhatsApp(jefeDe(remitente), `⚠️ No encontré cliente con el nombre "${nombreBuscar}"`);
        }
        return;
      }

      // Todo lo demás de Cosaco → Claude (fall through)
    }

    console.log('Mensaje a procesar:', mensaje);
    console.log('Contiene pago?:', /pagu[eé]|transfer[ií]|hice el pago|acabo de transferir/i.test(mensaje));
    console.log('Contiene reserva?:', /me interesa reservar|turnos elegidos/i.test(mensaje));

    // ── 2. MENSAJE DE RESERVA ──────────────────────────────────────────────
    const esReserva = /me interesa reservar lugar en hockey vivo/i.test(mensaje) ||
      (/turnos elegidos:/i.test(mensaje) && /mis datos:/i.test(mensaje));

    if (esReserva) {
      const extraer = (pattern) => mensaje.match(pattern)?.[1]?.trim() || '';
      const nombre = extraer(/nombre[:\s]+([^\n\r]+)/i);
      const apellido = extraer(/apellido[:\s]+([^\n\r]+)/i);
      const nacimiento = extraer(/(?:nacimiento|fecha de nacimiento)[:\s]+([^\n\r]+)/i);
      const whatsapp = extraer(/whatsapp[:\s]+([^\n\r]+)/i);
      const equipo = extraer(/equipo[:\s]+([^\n\r]+)/i);

      // Extraer líneas de turnos
      const bloqueTurnos = mensaje.match(/turnos elegidos[\s\S]*$/i)?.[0] || '';
      const lineasTurnos = bloqueTurnos.split('\n')
        .filter(l => /lunes|martes|mi[eé]rcoles|jueves|viernes/i.test(l));

      if (!GYM_TOKEN) await loginConReintentos(3, 3000);
      const turnosData = await ejecutarTool('get_turnos', {}, remitente);
      const turnos = Array.isArray(turnosData) ? turnosData : [];

      const normStr = s => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const turnoIds = [];
      const turnosTexto = [];

      for (const linea of lineasTurnos) {
        const lineaNorm = normStr(linea);
        const match = turnos.find(t =>
          !turnoIds.includes(t.id) &&
          lineaNorm.includes(normStr(t.dia_semana)) &&
          (t.hora_inicio ? lineaNorm.includes(t.hora_inicio.slice(0, 5)) : true)
        );
        if (match) {
          turnoIds.push(match.id);
          turnosTexto.push(`${match.dia_semana} ${match.hora_inicio}`);
        }
      }

      if (turnoIds.length === 0) {
        await enviarWhatsApp(remitente,
          `Hola${nombre ? ' ' + nombre : ''}! Vi tu consulta pero no pude identificar los turnos. Podés ver los disponibles en: https://hockeyvivo.up.railway.app/cupos 🏑`,
          nombre || null);
        return;
      }

      const sinCupo = turnos.filter(t => turnoIds.includes(t.id) && t.cupo_usado >= t.cupo_maximo);
      if (sinCupo.length > 0) {
        await enviarWhatsApp(remitente,
          `Hola${nombre ? ' ' + nombre : ''}! Lamentablemente los turnos que pediste no tienen lugar disponible. Podés ver los cupos en: https://hockeyvivo.up.railway.app/cupos 🏑`,
          nombre || null);
        return;
      }

      const telefonoFinal = whatsapp || remitente;
      const datos = { nombre, apellido, telefono: telefonoFinal, fecha_nacimiento: parsearFecha(nacimiento), club: equipo, turno_ids: turnoIds };
      await pool.query(
        'INSERT INTO registros_pendientes (telefono, datos) VALUES ($1, $2) ON CONFLICT (telefono) DO UPDATE SET datos = $2, timestamp = NOW()',
        [remitente, JSON.stringify(datos)]
      );

      const turnosStr = turnosTexto.join(', ');
      await enviarWhatsApp(remitente,
        `¡Hola ${nombre}! Verificamos y ${turnosStr} ${turnoIds.length > 1 ? 'tienen' : 'tiene'} lugar disponible 🏑\n¿Confirmás tu inscripción en Hockey Vivo?`,
        nombre);
      return;
    }

    // ── 4. INTENCIÓN DE PAGO ───────────────────────────────────────────────
    if (!esCosaco) {
      // Si el cliente ya avisó que pagó y estamos esperando su nombre
      if (pagosEsperandoNombre.has(remitente)) {
        const datosPago = pagosEsperandoNombre.get(remitente);
        // Si mandó una cortesía ("gracias", "ok", "dale"...) NO es un nombre:
        // limpiamos el estado y respondemos amable, sin buscar clientes.
        if (guards.esCortesia(mensaje)) {
          pagosEsperandoNombre.delete(remitente);
          comprobantePendiente.delete(remitente);
          await enviarWhatsApp(remitente, `¡De nada! Cualquier cosa escribinos 🏑`);
          return;
        }
        pagosEsperandoNombre.delete(remitente);
        if (!GYM_TOKEN) await loginConReintentos(3, 3000);
        // Respondió con el formato "Pagué 35000 por Nombre Apellido" → Modelo 3
        const tercerosN = guards.parsearPagosPorTerceros(mensaje);
        if (tercerosN.length >= 1) {
          if (tercerosN.length === 1 && !tercerosN[0].monto && datosPago.monto) tercerosN[0].monto = Number(datosPago.monto);
          await manejarPagosPorTerceros(remitente, tercerosN);
          return;
        }
        const nombreDado = guards.limpiarNombreBuscado(mensaje.replace(/\$?\d[\d.,]*\w*/g, ' ')) || mensaje.trim();
        const clientes = await ejecutarTool('get_clientes', { buscar: nombreDado }, remitente);
        let fuertes = guards.filtrarClientesPorNombre(nombreDado, clientes);
        // Fallback: el cliente agregó un 2do nombre que no está en la ficha.
        if (fuertes.length === 0) {
          fuertes = (Array.isArray(clientes) ? clientes : []).filter(c => guards.nombreCoincide(c && c.nombre, nombreDado));
        }
        if (fuertes.length >= 1) {
          const cliente = fuertes[0];
          // Monto: el que ya sabíamos, o si el cliente lo mandó junto con el nombre.
          const montoDP = Number(datosPago.monto) || guards.parsearMontoPago(mensaje) || 0;
          // FIX $0: si no sabemos el monto, preguntarlo (Modelo 1: proponer el del plan)
          if (!(montoDP > 0)) {
            await pedirMontoConSugerencia(remitente, cliente, datosPago.metodo || 'Transferencia', `¡Gracias! Encontré a ${cliente.nombre} 🏑`);
            return;
          }
          if (await hayPagoPendiente(cliente.id)) {
            await enviarWhatsApp(remitente, `¡Ya lo tengo registrado! En breve te confirmamos 🏑`, cliente.nombre);
            return;
          }
          await pool.query(
            `INSERT INTO pagos_pendientes (cliente_id, cliente_nombre, cliente_from, monto, metodo) VALUES ($1, $2, $3, $4, $5)`,
            [cliente.id, cliente.nombre, remitente, montoDP, datosPago.metodo || 'Transferencia']
          );
          const { rows: existing } = await pool.query(`SELECT COUNT(*) AS count FROM pagos_pendientes WHERE esperando_confirmacion = true`);
          if (parseInt(existing[0].count) <= 1) {
            const msg = `💰 ${cliente.nombre} - $${montoDP} - ${datosPago.metodo || 'Transferencia'}\n¿Confirmás? SÍ o NO`;
            await twilioClient.messages.create({ from: TWILIO_FROM, to: jefeDe(remitente), body: msg });
            guardarMensaje(jefeDe(remitente), null, msg, 'agente');
          }
          await enviarWhatsApp(remitente, `Gracias! Ya le avisé al equipo, en breve te confirmamos 🏑`, cliente.nombre);
        } else {
          await enviarWhatsApp(remitente, `No encontré ese nombre 🤔 Pasame el nombre y apellido de la jugadora tal como está registrada. Si escribís por tu hija, es el nombre de ella (no el tuyo) 🏑`);
          pagosEsperandoNombre.set(remitente, datosPago); // seguir esperando
        }
        return;
      }

      // ── AVISO DE AUSENCIA / BAJA: el cliente dice que deja de venir, que este
      // mes no va, o que vuelve más adelante → avisar a Cosaco para que vea la
      // conversación y evalúe una suspensión. NO toma ninguna acción automática.
      // Throttle de 6 h por cliente para no spamear. Responde amable y corta acá.
      if (guards.esAvisoDeAusencia(mensaje)) {
        const cliA = await buscarClientePorTelefono(remitente).catch(() => null);
        const quien = cliA ? cliA.nombre : (profileName || remitente.replace('whatsapp:', ''));
        const ultimo = ausenciaAvisada.get(remitente) || 0;
        if (Date.now() - ultimo > 6 * 3600000) {
          ausenciaAvisada.set(remitente, Date.now());
          const estado = cliA ? ` (estado: ${cliA.estado})` : '';
          enviarWhatsApp(jefeDe(remitente),
            `⏸️ ${quien}${estado} avisó que dejaría de asistir / no viene un tiempo:\n"${mensaje.slice(0, 160)}"\n\nRevisá la conversación por si conviene suspender el servicio. (Solo aviso — no hice nada automático)`).catch(() => {});
          logActividad('aviso_ausencia', quien, null, remitente);
        }
        const nombre1 = cliA && cliA.nombre ? cliA.nombre.split(' ')[0] : '';
        await enviarWhatsApp(remitente,
          `¡Gracias por avisar${nombre1 ? ', ' + nombre1 : ''}! Le paso el mensaje al equipo así lo tienen en cuenta. Cuando quieras retomar, escribinos y coordinamos 🏑`,
          cliA ? cliA.nombre : null);
        return;
      }

      const esPagoRealizado = guards.esPagoRealizado(mensaje);
      const esIntFutura = guards.esPromesaFutura(mensaje);

      // ── PROMESA DE PAGO FUTURO: avisar a Cosaco y nada más ──
      // No se encola NADA (nada de confirmaciones de $0). Solo un aviso
      // informativo, con throttle de 1 h por cliente para no spamear.
      if (esIntFutura && !esPagoRealizado) {
        // CLAVE: es una PROMESA de pago futuro → responder amable y CORTAR acá.
        // Nunca preguntarle el monto ni pasarlo a la IA (evita el "¿cuánto
        // transferiste?" cuando el cliente solo dijo que paga más adelante).
        const cliP = await buscarClientePorTelefono(remitente).catch(() => null);
        await responderPromesaPago(remitente, cliP, mensaje);
        return;
      }

      // El cliente dice que YA pagó → encolar para que Cosaco confirme.
      if (esPagoRealizado && !esIntFutura) {
        if (!GYM_TOKEN) await loginConReintentos(3, 3000);
        // MODELO 3: pago a nombre de otra(s) jugadora(s) ("por Emilia Medina")
        const terceros = guards.parsearPagosPorTerceros(mensaje);
        if (terceros.length >= 1) {
          await manejarPagosPorTerceros(remitente, terceros);
          return;
        }
        const cliente = await buscarClientePorTelefono(remitente);
        const montoMsg = guards.parsearMontoFrase(mensaje) || 0;
        const metodoMsg = guards.parsearMetodo(mensaje);
        if (cliente) {
          // MODELO 1: "ya pagué" sin monto → proponer el monto de su plan
          if (!(montoMsg > 0)) {
            await pedirMontoConSugerencia(remitente, cliente, metodoMsg);
            return;
          }
          // MODELO 2: "Pagué 35000 transferencia" → todo en una línea
          const r = await encolarPagoCliente(remitente, cliente, montoMsg, metodoMsg);
          await enviarWhatsApp(remitente, r === 'duplicado'
            ? `¡Ya lo tengo registrado! En breve te confirmamos 🏑`
            : `Gracias! Ya le avisé al equipo, en breve te confirmamos 🏑`, cliente.nombre);
        } else {
          pagosEsperandoNombre.set(remitente, { monto: montoMsg || undefined, metodo: metodoMsg });
          await enviarWhatsApp(remitente, `¡Gracias por avisarnos! Para registrarlo rápido escribime así 👇\n*Pagué 35000 por Nombre Apellido*\n(el nombre de la jugadora tal como está registrada; si escribís por tu hija, el de ella) 🏑`);
        }
        return;
      }
    }

    // ── 5. BAJA DE CLIENTE ─────────────────────────────────────────────────
    if (!esCosaco) {
      const esBaja = /no voy a continuar|me doy de baja|quiero darme de baja|no puedo seguir|voy a pausar/i.test(mensaje);
      if (esBaja) {
        console.log('Baja detectada de:', remitente);
        if (!GYM_TOKEN) await loginConReintentos(3, 3000);
        const cliente = await buscarClientePorTelefono(remitente);
        console.log('Cliente encontrado:', cliente ? cliente.nombre : 'ninguno');
        const nombreMostrar = cliente?.nombre || profileName || remitente;

        await enviarWhatsApp(remitente,
          `Lamentamos mucho que te vayas 😔 Antes de que te vayas queremos que sepas que las puertas siempre van a estar abiertas para vos. En unos minutos confirmamos tu baja y preparamos todo para cuando quieras volver. ¡Te esperamos! 🏑`,
          profileName || null);

        if (cliente?.id) {
          await pool.query(
            `INSERT INTO suspensiones_pendientes (cliente_id, cliente_nombre, telefono, esperando_confirmacion) VALUES ($1, $2, $3, true)`,
            [cliente.id, cliente.nombre, remitente]
          );
        }

        await enviarWhatsApp(jefeDe(remitente),
          `⚠️ ${nombreMostrar} quiere darse de baja. ¿Confirmás la suspensión? Respondé SÍ o NO`);
        return;
      }
    }

    // ── 6a. JUGADORAS: lo que escriben a mano lo responde una PERSONA ─────────
    // La IA no les contesta sola: la conversación queda "para responder" en el
    // panel con una respuesta sugerida, y se le avisa al equipo.
    if (!esCosaco && !IA_RESPONDE_CLIENTES) {
      if (guards.esSoloAgradecimiento(mensaje)) return; // "gracias", "ok": nada que responder
      if (!GYM_TOKEN) await loginConReintentos(3, 3000);
      const cliX = await buscarClientePorTelefono(remitente).catch(() => null);
      const quien = cliX ? cliX.nombre : (profileName || String(remitente).replace('whatsapp:', ''));
      await marcarParaResponder(remitente, quien, mensaje, 'escribió', { conBorrador: true, cliente: cliX });
      return;
    }

    // ── 6. TODO LO DEMÁS → Claude (Cosaco, o jugadoras con IA_RESPONDE_CLIENTES) ─
    if (!GYM_TOKEN) await loginConReintentos(3, 3000);
    const clienteIdentificado = await buscarClientePorTelefono(remitente);
    const messages = await getHistorial(remitente);
    messages.push({ role: 'user', content: mensaje });

    const fechaHoy = new Date().toLocaleDateString('es-AR', {
      timeZone: 'America/Argentina/Buenos_Aires', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    });
    const fechaISO = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });

    let system = SYSTEM_PROMPT;
    if (clienteIdentificado) {
      system += `\n\nCLIENTE IDENTIFICADO: Estás hablando con ${clienteIdentificado.nombre} (plan ${clienteIdentificado.plan}, estado ${clienteIdentificado.estado}, vencimiento ${clienteIdentificado.fecha_vencimiento}). Usá su nombre directamente.`;
    }
    system += `\n\nFECHA ACTUAL: ${fechaHoy} (${fechaISO})`;
    system += `\n\nDATOS DEL GIMNASIO (del sistema, ahora):\n${(await datosGimnasio()).texto}`;

    let derivado = false; // si la IA derivó a Cosaco, NO le respondemos al cliente
    while (true) {
      const respuesta = await anthropic.messages.create({
        // El modelo anterior (claude-sonnet-4-6) fue RETIRADO por Anthropic y las
        // llamadas empezaron a fallar → el bot recibía pero no respondía. Se usa un
        // modelo vigente y se deja configurable por env para no depender de un deploy
        // si Anthropic retira otro en el futuro.
        model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5',
        max_tokens: 1024,
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        tools: TOOLS,
        messages,
      });

      if (respuesta.stop_reason !== 'tool_use') {
        // Si se derivó a Cosaco (bot no entendió) → NO se le responde nada al
        // cliente. Cosaco toma la conversación.
        if (derivado && !esCosaco) break;
        const bloqueTexto = respuesta.content.find(b => b.type === 'text');
        const texto = bloqueTexto?.text?.trim() || '¡Listo! Si necesitás algo más, avisame 🏑';
        await twilioClient.messages.create({ from: TWILIO_FROM, to: remitente, body: texto });
        guardarMensaje(remitente, null, texto, 'agente');
        break;
      }

      messages.push({ role: 'assistant', content: respuesta.content });
      guardarMensaje(remitente, null, '[tool_use]', 'tool_use', respuesta.content);
      const toolResults = [];
      for (const bloque of respuesta.content) {
        if (bloque.type !== 'tool_use') continue;
        console.log(`Tool: ${bloque.name}`, JSON.stringify(bloque.input).slice(0, 200));
        if (bloque.name === 'derivar_a_cosaco' && !esCosaco) derivado = true;
        const resultado = await ejecutarTool(bloque.name, bloque.input, remitente);
        console.log(`Resultado ${bloque.name}:`, JSON.stringify(resultado).slice(0, 200));
        toolResults.push({ type: 'tool_result', tool_use_id: bloque.id, content: JSON.stringify(resultado) });
      }
      messages.push({ role: 'user', content: toolResults });
      guardarMensaje(remitente, null, '[tool_result]', 'tool_result', toolResults);
    }
  } catch (err) {
    console.error(`Error procesando mensaje de ${remitente}:`, err);
    // Aviso al admin si el bot falló al responderle a un CLIENTE. Antes esto era
    // 100% silencioso (el cliente no recibía nada y nadie se enteraba). Throttle
    // de 10 min para no inundar si el error es masivo (ej: un modelo retirado).
    try {
      if (!esOperador(remitente) && Date.now() - _ultimoAvisoFalloBot > 10 * 60000) {
        _ultimoAvisoFalloBot = Date.now();
        const quien = String(remitente).replace('whatsapp:', '');
        await enviarWhatsApp(CONFIRMADOR,
          `⚠️ El bot tuvo un error y no pudo responderle a un cliente (${quien}). Revisá esa conversación.\n(Técnico: ${String(err && err.message || err).slice(0, 140)})`).catch(() => {});
      }
    } catch (_) { /* nunca romper por el aviso */ }
  }
}

// Cobro por día: lee todos los vencimientos y decide qué aviso le toca hoy a
// cada una (ver vencimientos.js). `soloTipo` limita a un tipo (para /test-jobs).
async function clientesConAvisoHoy(soloTipo) {
  try {
    const r = await fetch(`${GYM_API}/vencimientos`, { headers: { Authorization: `Bearer ${GYM_TOKEN}` } });
    const data = await r.json();
    const lista = Array.isArray(data) ? data
      : (data.clientes || [...(data.dia5 || []), ...(data.dia15 || []), ...(data.dia25 || [])]);
    const hoy = vencLib.hoyAR();
    const out = [];
    for (const c of lista) {
      if (!c.vencimiento || !c.telefono) continue;
      const dias = vencLib.diasDesdeVencimiento(hoy, c.vencimiento);
      const tipo = vencLib.avisoQueCorresponde(dias, c.estado);
      if (!tipo || (soloTipo && tipo !== soloTipo)) continue;
      out.push({ ...c, dias_vencido: dias, tipo });
    }
    return out;
  } catch (err) {
    console.error('Error clientesConAvisoHoy:', err.message);
    return [];
  }
}

// Texto legible de cada template (para GUARDAR en el panel — que muestre lo que
// realmente recibe la clienta). No empieza con "[" a propósito.
function textoParaTipo(tipoJob, nombre) {
  if (tipoJob === 'mora')
    return `Hola ${nombre}! 👋 Te extrañamos en Hockey Vivo Gym y vimos que todavía no se acreditó tu pago. ¿Fue un error o necesitás ayuda con algo? Sabés que siempre podés contar con nosotros. Un abrazo! 🏑`;
  if (tipoJob === 'recordatorio')
    return `Hola ${nombre}! 👋 Hoy vence tu plan en Hockey Vivo Gym. Cada entrenamiento que hacés es un paso que te acerca a la mejor versión de tu juego. Ese trabajo no se detiene — y nosotros tampoco. Para seguir, estos son los planes: 🏑 2 veces por semana: $42.000 🏑 1 vez por semana: $35.000. Transferí al alias: hockeyvivo. Confirmando el pago, tu lugar queda asegurado. 💪`;
  if (tipoJob === 'suspension')
    return `Hola ${nombre}! 👋 Tu membresía en Hockey Vivo fue suspendida por falta de pago. Cuando estés listo/a para volver, avisanos y te reactivamos enseguida. ¡Te esperamos! 🏑`;
  return `Mensaje de Hockey Vivo para ${nombre}`;
}

// Control diario de vencimientos (reemplaza los 9 crons de las fechas 5/15/25).
// Cada aviso sale una sola vez por vencimiento: se anota en avisos_vencimiento
// ANTES de mandarlo, así un reinicio o una corrida doble no lo repite.
async function runAvisosVencimiento(soloTipo) {
  const clientes = await clientesConAvisoHoy(soloTipo);
  // Plantilla vieja (sin botones) solo donde su texto sirve: la del recordatorio
  // viejo dice "Hoy vence tu plan", así que va para el día del vencimiento. Para
  // los 3 días antes y el aviso de suspensión no hay plantilla vieja que diga lo
  // correcto: hasta que se cargue la de botones, esos avisos no salen (el SÍ/NO
  // de suspensión a Cosaco sale igual).
  const templateMap = {
    recordatorio: undefined,
    vence_hoy: process.env.TEMPLATE_RECORDATORIO,
    suspension: undefined,
  };
  const enviados = { recordatorio: 0, vence_hoy: 0, suspension: 0 };
  for (const c of clientes) {
    const pl = botones.plantillaParaAviso(c.tipo, process.env, templateMap[c.tipo]);
    if (!pl.sid && c.tipo !== 'suspension') continue; // sin plantilla cargada: no se anota, sale cuando la carguen
    const { rowCount } = await pool.query(
      `INSERT INTO avisos_vencimiento (cliente_id, tipo, vencimiento) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [c.id, c.tipo, c.vencimiento]
    );
    if (!rowCount) continue; // ya se le mandó este aviso por este vencimiento
    const nombre = c.nombre.split(' ')[0];
    // Con botones si la plantilla nueva ya está aprobada y cargada; si no, la vieja.
    if (pl.sid) {
      await enviarTemplate(c.telefono, pl.sid, { "1": nombre },
        pl.conBotones ? botones.textoConBotones(c.tipo, { 1: nombre }) : textoParaTipo(c.tipo === 'vence_hoy' ? 'recordatorio' : c.tipo, nombre));
    }
    if (c.tipo === 'suspension') {
      await pool.query(
        `INSERT INTO suspensiones_pendientes (cliente_id, cliente_nombre, telefono)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [c.id, c.nombre, c.telefono]
      );
      console.log(`Suspensión pendiente guardada en DB: ${c.nombre}`);
    }
    enviados[c.tipo]++;
  }
  console.log(`Avisos de vencimiento: ${JSON.stringify(enviados)}`);
  return enviados;
}

// ─── FIX CRÍTICO: refresco proactivo del token ───
// El bot se logueaba UNA vez al arrancar y usaba ese token para siempre.
// Con tokens de 30 días + reinicios frecuentes zafaba; ahora los tokens duran
// 48 h (Etapa 0 del backend), así que sin esto el bot muere a los 2 días.
// Refrescamos cada 12 h: el token nunca llega ni cerca de vencer.
nodeCron.schedule('0 */12 * * *', () => loginConReintentos(3, 5000));

// Keep-warm: cada 4 min pingea el sistema para que no se "duerma" en Railway.
// Sin esto, la primera llamada tras un rato de inactividad fallaba con 502/timeout
// (cold start) — era lo que rompía la confirmación de pagos. Silencioso.
cron.schedule('*/4 * * * *', () => {
  fetch(`${GYM_API}/`, { signal: AbortSignal.timeout(20000) }).catch(() => {});
});

// Cobro por día: un solo control diario a las 10 h AR (antes, 9 crons por fecha fija).
cron.schedule('0 10 * * *', () => runAvisosVencimiento().catch(e => console.error('cron avisos venc:', e.message)),
  { timezone: 'America/Argentina/Buenos_Aires' });

cron.schedule('*/15 * * * *', async () => {
  try {
    const { rows } = await pool.query(`
      SELECT * FROM suspensiones_pendientes
      WHERE notificado_cosaco = false AND timestamp < NOW() - INTERVAL '1 hour'
      ORDER BY timestamp ASC
    `);
    for (const s of rows) {
      await enviarWhatsApp(CONFIRMADOR,
        `⚠️ ${s.cliente_nombre} tiene el mes vencido y no registramos su pago. ¿Suspendo su servicio?\nRespondé SÍ o NO`);
      await pool.query(
        `UPDATE suspensiones_pendientes SET notificado_cosaco = true, esperando_confirmacion = true WHERE id = $1`,
        [s.id]
      );
    }
  } catch (err) { console.error('Error cron suspensiones:', err.message); }
});

cron.schedule('0 12 * * *', async () => {
  try {
    const r = await fetch(`${GYM_API}/cumpleanos`, { headers: { Authorization: `Bearer ${GYM_TOKEN}` } });
    const data = await r.json();
    const hoy = new Date();
    const cumpleaneros = (Array.isArray(data) ? data : []).filter(c => {
      if (!c.fecha_nacimiento) return false;
      const f = new Date(c.fecha_nacimiento + 'T12:00:00');
      return f.getDate() === hoy.getDate() && f.getMonth() === hoy.getMonth();
    });
    for (const c of cumpleaneros) {
      await enviarTemplate(c.telefono, process.env.TEMPLATE_CUMPLEANOS, { "1": c.nombre.split(' ')[0] }, `¡Hola ${c.nombre.split(' ')[0]}! 🎂 Todo el equipo de Hockey Vivo te desea un muy feliz cumpleaños. ¡Que tengas un día increíble! 🏑`);
      await enviarWhatsApp(CONFIRMADOR, `🎂 Hoy es el cumpleaños de ${c.nombre}! Saludalo desde tu celular 🏑`);
    }
    console.log(`Cumpleaños enviados: ${cumpleaneros.length}`);
  } catch (err) { console.error('Error cron cumpleaños:', err.message); }
});

// ────────────────────────────────────────────────────────────────────────────
//  INFORME DIARIO — ahora con datos reales
//  Antes mandaba guiones fijos porque no se registraba la actividad.
//  Cubre las últimas 24 h (de informe a informe), hora de Argentina.
// ────────────────────────────────────────────────────────────────────────────
async function generarInforme() {
  const hoy = new Date().toLocaleDateString('es-AR', {
    timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit', month: '2-digit', year: 'numeric',
  });
  const DESDE = "NOW() - INTERVAL '24 hours'";

  const [msgs, act, pend] = await Promise.all([
    pool.query(`SELECT
        COUNT(*) FILTER (WHERE rol = 'cliente')                    AS recibidos,
        COUNT(*) FILTER (WHERE rol IN ('agente','agente-cosaco'))  AS enviados,
        COUNT(DISTINCT telefono)                                   AS personas
      FROM conversaciones WHERE timestamp >= ${DESDE}`),
    pool.query(`SELECT tipo, COUNT(*)::int AS n, COALESCE(SUM(monto),0) AS total
      FROM actividad WHERE timestamp >= ${DESDE} GROUP BY tipo`),
    pool.query(`SELECT COUNT(*)::int AS n FROM pagos_pendientes WHERE esperando_confirmacion = true`),
  ]);

  const m = msgs.rows[0] || {};
  const porTipo = {};
  for (const r of act.rows) porTipo[r.tipo] = { n: r.n, total: Number(r.total) };
  const g = (t) => porTipo[t] || { n: 0, total: 0 };

  const pagos = g('pago_confirmado');
  const partes = [
    `Informe ${hoy}`,
    `Mensajes: ${m.recibidos || 0} recibidos / ${m.enviados || 0} enviados (${m.personas || 0} personas)`,
    `Pagos: ${pagos.n} por $${Number(pagos.total).toLocaleString('es-AR')}`,
    `Clientes nuevos: ${g('cliente_nuevo').n}`,
  ];
  if (g('cliente_volvio').n) partes.push(`Reingresos: ${g('cliente_volvio').n}`);
  if (g('promesa_pago').n) partes.push(`Prometieron pagar: ${g('promesa_pago').n}`);
  partes.push(`Turnos asignados: ${g('turnos_asignados').total}`);
  const nPend = pend.rows[0]?.n || 0;
  if (nPend) partes.push(`PENDIENTE: ${nPend} pago(s) esperando tu SI/NO`);
  partes.push('Cierre del día, Cosaco 🏑');

  return partes.join(' | ');
}

// Resumen/auditoría diaria para Cosaco (AUDITOR) a las 22:00 hora de Argentina.
// Cosaco delegó el día a día en el administrativo pero conserva este control diario.
cron.schedule('0 22 * * *', async () => {
  try {
    const informe = await generarInforme();
    console.log('[INFORME]', informe);
    await enviarTemplate(
      AUDITOR,
      process.env.TEMPLATE_NOTIFICACION_COSACO,
      { "1": informe }, informe
    );
    console.log('Informe diario enviado (22h ART)');
  } catch (err) { console.error('Error cron informe:', err.message); }
}, { timezone: 'America/Argentina/Buenos_Aires' });

// ────────────────────────────────────────────────────────────────────────────
//  LISTA DE SEGUIMIENTO (conversión de nuevos / reactivados)
//  Todos los días hábiles a las 10:00 el bot revisa las asistencias nuevas de los
//  alumnos en seguimiento (los que todavía no pagaron). Por cada una:
//   • PRESENTE → se le manda el mensaje de seguimiento (con el cobro).
//   • AUSENTE  → se le pregunta si quiere mantener el turno.
//       - "No"  → se lo suspende (el sistema lo saca de todos los turnos) y se le avisa.
//       - "Sí"  → se le guarda el turno (no se reinicia nada).
//  Con más de 3 semanas en seguimiento sin pagar → se le pide a Cosaco SÍ/NO para suspender.
//  El alumno sale de la lista SOLO cuando se registra su pago (auto en el sistema).
// ────────────────────────────────────────────────────────────────────────────
const SID_SEGUIMIENTO = () => process.env.TEMPLATE_SEGUIMIENTO || 'HX9df9508ac29c10f582f02af1dc266b0b';
// Plantilla general aprobada para iniciar conversación, con UNA variable ({{1}}).
// Si existe TEMPLATE_CONSULTA_AUSENCIA (plantilla propia: {{1}} nombre, {{2}} fecha) se usa
// esa; si no, la plantilla general (una sola variable con todo el texto).
const SID_AUSENCIA_GENERAL = 'HX60558fb413fdcec4a3b98145fdebc178';
const hoyISOart = (desplazDias = 0) => {
  const d = new Date(Date.now() + desplazDias * 86400000);
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
};
const fechaCorta = iso => { const [y, m, d] = String(iso).split('-'); return `${d}/${m}`; };

async function enviarMensajeSeguimiento(a, hdrs) {
  const nombre1 = (a.nombre || '').split(' ')[0];
  const textoSeg = `Hola ${nombre1}! 👋 ¿Cómo te fue en tu entrenamiento? Para asegurar tu lugar, recordá que se abona el mes por adelantado: transferencia al alias hockeyvivo o en efectivo, como te quede cómodo 🏑`;
  const pl = botones.plantillaParaAviso('seguimiento', process.env, SID_SEGUIMIENTO());
  await enviarTemplate(a.telefono, pl.sid, { "1": nombre1 },
    pl.conBotones ? botones.textoConBotones('seguimiento', { 1: nombre1 }) : textoSeg, a.nombre);
  await fetch(`${GYM_API}/clientes/${a.id}/seguimiento-enviado`, { method: 'POST', headers: hdrs }).catch(() => {});
  logActividad('seguimiento', a.nombre, null, a.telefono);
  console.log(`[SEGUIMIENTO] presente → mensaje a ${a.nombre}`);
}

async function preguntarSiMantieneTurno(a, fecha) {
  const nombre1 = (a.nombre || '').split(' ')[0];
  // Una sola línea: los saltos de línea dentro de variables rompen la plantilla.
  const pregunta = `${nombre1}, vimos que faltaste al entrenamiento del ${fechaCorta(fecha)}. ¿Querés mantener tu turno? Respondé SÍ para guardarlo o NO si preferís dejarlo.`;
  await pool.query(
    `INSERT INTO consulta_ausencia (telefono, cliente_id, cliente_nombre) VALUES ($1, $2, $3)
     ON CONFLICT (telefono) DO UPDATE SET cliente_id = $2, cliente_nombre = $3, creada = NOW()`,
    [guards.normalizarWhatsApp(a.telefono), a.id, a.nombre]);
  const sidPropia = process.env.TEMPLATE_CONSULTA_AUSENCIA;
  const sidBotones = process.env[botones.PLANTILLAS.ausencia.env];
  if (sidBotones) {
    // Con botones "Mantener mi turno" / "Dejarlo libre" ({{1}} nombre, {{2}} fecha).
    const vars = { "1": nombre1, "2": fechaCorta(fecha) };
    await enviarTemplate(a.telefono, sidBotones, vars, botones.textoConBotones('ausencia', vars), a.nombre);
  } else if (sidPropia) {
    const textoGuardar = `Hola ${nombre1}! 👋 Vimos que faltaste al entrenamiento del ${fechaCorta(fecha)}. ¿Querés mantener tu turno en Hockey Vivo? Respondé SÍ para guardarlo o NO si preferís dejarlo libre para otra jugadora. 🏑`;
    await enviarTemplate(a.telefono, sidPropia, { "1": nombre1, "2": fechaCorta(fecha) }, textoGuardar, a.nombre);
  } else {
    await enviarTemplate(a.telefono, SID_AUSENCIA_GENERAL, { "1": pregunta }, pregunta, a.nombre);
  }
  logActividad('seguimiento_ausente', a.nombre, null, a.telefono);
  console.log(`[SEGUIMIENTO] ausente → consulta a ${a.nombre}`);
}

// Falta de una alumna en seguimiento (clase de prueba). Primera falta → se le
// pregunta si mantiene el turno. Segunda → se le saca (el sistema la suspende y la
// quita de todos los turnos), se le avisa y se le avisa a Cosaco.
async function manejarFaltaSeguimiento(c, fecha, hdrs) {
  const desde = c.desde || '1970-01-01';
  await pool.query(
    `INSERT INTO seguimiento_faltas (cliente_id, desde, fecha) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [c.id, desde, fecha]);
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM seguimiento_faltas WHERE cliente_id = $1 AND desde = $2`, [c.id, desde]);
  if (botones.accionPorFalta(rows[0].n) === 'preguntar') return preguntarSiMantieneTurno(c, fecha);

  const nombre1 = (c.nombre || '').split(' ')[0];
  const r = await fetch(`${GYM_API}/clientes/${c.id}/suspender`, { method: 'DELETE', headers: hdrs });
  if (!r.ok) {
    await avisarCosaco(`⚠️ ${c.nombre} faltó por segunda vez en la prueba (${fechaCorta(fecha)}), pero no pude sacarle el turno (error ${r.status}). Revisalo a mano.`);
    return;
  }
  await fetch(`${GYM_API}/clientes/${c.id}/seguimiento`, { method: 'DELETE', headers: hdrs }).catch(() => {});
  await pool.query(`DELETE FROM consulta_ausencia WHERE telefono = $1`, [guards.normalizarWhatsApp(c.telefono)]).catch(() => {});
  await pool.query(`DELETE FROM suspensiones_pendientes WHERE cliente_id = $1`, [c.id]).catch(() => {});
  // Una sola línea (va como variable de la plantilla general).
  const texto = `${nombre1}, vimos que faltaste otra vez al entrenamiento del ${fechaCorta(fecha)}. Como en la etapa de prueba se puede faltar una sola vez, liberamos tu turno para otra jugadora. Cuando quieras volver, escribinos y te buscamos un horario 🏑`;
  await enviarTemplate(c.telefono, SID_AUSENCIA_GENERAL, { "1": texto }, texto, c.nombre);
  logActividad('seguimiento_segunda_falta', c.nombre, null, c.telefono);
  await avisarCosaco(`ℹ️ ${c.nombre} faltó por segunda vez en la prueba (${fechaCorta(fecha)}) → le saqué el turno y quedó fuera de la lista de seguimiento.`);
  console.log(`[SEGUIMIENTO] segunda falta → turno liberado: ${c.nombre}`);
}

let _revisandoSeguimiento = false;
async function revisarAsistenciasSeguimiento() {
  if (_revisandoSeguimiento) return;
  _revisandoSeguimiento = true;
  try {
    if (!GYM_TOKEN) await loginConReintentos(3, 5000);
    const hdrs = { Authorization: `Bearer ${GYM_TOKEN}` };
    const r = await fetch(`${GYM_API}/seguimiento`, { headers: hdrs });
    if (!r.ok) { console.error('[SEGUIMIENTO] API', r.status); return; }
    const lista = await r.json();
    const ayer = hoyISOart(-3); // 3 días atrás: el lunes cubre el viernes
    for (const c of (Array.isArray(lista) ? lista : [])) {
      if (!c.telefono) continue;
      let asist = [];
      try {
        const ra = await fetch(`${GYM_API}/asistencias/${c.id}`, { headers: hdrs });
        if (!ra.ok) continue;
        asist = await ra.json();
      } catch { continue; }
      let avisoPresente = false;
      // De la más vieja a la más nueva; solo hoy/ayer y posteriores a entrar a la lista.
      for (const a of (Array.isArray(asist) ? asist : []).slice().reverse()) {
        if (!a.fecha || a.fecha < ayer) continue;
        if (c.desde && a.fecha < c.desde) continue;
        // Presente ya avisado por el sistema anterior (envío del mismo día o posterior)
        if (a.presente && c.ultimo_envio && a.fecha <= c.ultimo_envio) continue;
        const clave = `${c.id}|${a.turno_id}|${a.fecha}|${a.presente ? 'P' : 'A'}`;
        const ins = await pool.query(
          `INSERT INTO seguimiento_asist_vistas (clave) VALUES ($1) ON CONFLICT DO NOTHING RETURNING clave`, [clave]);
        if (!ins.rows.length) continue; // ya procesada
        try {
          if (a.presente) {
            if (!avisoPresente) { await enviarMensajeSeguimiento(c, hdrs); avisoPresente = true; }
          } else {
            await manejarFaltaSeguimiento(c, a.fecha, hdrs);
          }
        } catch (e) { console.error(`[SEGUIMIENTO] ${c.nombre}:`, e.message); }
      }
    }
    await pool.query(`DELETE FROM seguimiento_asist_vistas WHERE visto < NOW() - INTERVAL '30 days'`).catch(() => {});
    await pool.query(`DELETE FROM consulta_ausencia WHERE creada < NOW() - INTERVAL '5 days'`).catch(() => {});
  } catch (e) {
    console.error('[SEGUIMIENTO] error:', e.message);
  } finally {
    _revisandoSeguimiento = false;
  }
}
// Alias por compatibilidad con llamadas existentes (comando manual / test-jobs).
const enviarSeguimiento = revisarAsistenciasSeguimiento;
const enviarIncentivosPrueba = revisarAsistenciasSeguimiento;

// Aviso informativo a Cosaco que llega aunque su ventana de 24 h esté cerrada
// (plantilla aprobada, UNA línea). Si no hay plantilla, texto libre.
async function avisarCosaco(msg) {
  const linea = String(msg).replace(/\s*\n+\s*/g, ' | ');
  const sid = process.env.TEMPLATE_NOTIFICACION_COSACO;
  if (sid) return enviarTemplate(AUDITOR, sid, { "1": linea }, linea, 'Cosaco').catch(() => {});
  return enviarWhatsApp(AUDITOR, linea).catch(() => {});
}

// Respuesta del alumno a "¿querés mantener tu turno?". Devuelve true si la manejó.
async function manejarRespuestaAusencia(remitente, mensaje) {
  const { rows } = await pool.query(`SELECT * FROM consulta_ausencia WHERE telefono = $1`, [guards.normalizarWhatsApp(remitente)]);
  if (!rows.length) return false;
  const resp = guards.respuestaMantenerTurno(mensaje);
  if (!resp) return false; // no quedó claro → sigue la conversación normal (la consulta queda abierta)
  const c = rows[0];
  const nombre1 = String(c.cliente_nombre || '').split(' ')[0];
  await pool.query(`DELETE FROM consulta_ausencia WHERE telefono = $1`, [c.telefono]);
  if (!GYM_TOKEN) await loginConReintentos(3, 3000);
  const hdrs = { Authorization: `Bearer ${GYM_TOKEN}` };
  if (resp === 'no') {
    const r = await fetch(`${GYM_API}/clientes/${c.cliente_id}/suspender`, { method: 'DELETE', headers: hdrs });
    if (!r.ok) {
      await enviarWhatsApp(remitente, `Gracias por avisar, ${nombre1}. Le paso tu respuesta al equipo 🏑`, c.cliente_nombre);
      await avisarCosaco(`⚠️ ${c.cliente_nombre} dijo que NO quiere mantener el turno, pero no pude suspenderla (error ${r.status}). Revisalo a mano.`);
      return true;
    }
    await fetch(`${GYM_API}/clientes/${c.cliente_id}/seguimiento`, { method: 'DELETE', headers: hdrs }).catch(() => {});
    await pool.query(`DELETE FROM suspensiones_pendientes WHERE cliente_id = $1`, [c.cliente_id]).catch(() => {});
    logActividad('seguimiento_suspendido', `${c.cliente_nombre} (no quiso el turno)`, null, remitente);
    await enviarWhatsApp(remitente,
      `Entendido, ${nombre1}. Te sacamos de todos los turnos para liberar el lugar. Las puertas siempre están abiertas: cuando quieras volver, escribinos y te buscamos un horario 🏑`,
      c.cliente_nombre);
    await avisarCosaco(`ℹ️ ${c.cliente_nombre} faltó y respondió que NO quiere mantener el turno → la suspendí y quedó fuera de todos los turnos.`);
    return true;
  }
  // resp === 'si' → solo le guardamos el turno. NO se reinicia nada: sigue en
  // seguimiento con su conteo original (a las 3 semanas sin pagar, Cosaco decide).
  logActividad('seguimiento_mantiene_turno', c.cliente_nombre, null, remitente);
  await enviarWhatsApp(remitente,
    `¡Genial, ${nombre1}! Te guardamos el turno 🏑 Recordá que en la etapa de prueba podés faltar una sola vez: si volvés a faltar, se libera el turno para otra jugadora. Para asegurar tu lugar, el mes se abona por adelantado (alias hockeyvivo o efectivo). ¡Te esperamos!`,
    c.cliente_nombre);
  await avisarCosaco(`ℹ️ ${c.cliente_nombre} faltó pero quiere mantener el turno. Sigue en seguimiento (sin reiniciar nada).`);
  return true;
}

// Más de 3 SEMANAS en seguimiento sin pagar → pedirle a Cosaco SÍ/NO para suspender.
// (Los 5 días hábiles ya NO sacan a nadie de seguimiento: la jugadora sigue en la
// lista recibiendo sus mensajes hasta que pague o Cosaco autorice suspenderla.)
// Si Cosaco dice NO, no se le vuelve a preguntar por esa jugadora hasta 7 días después.
async function suspenderSeguimientoVencido() {
  const DIAS_MAX = 21;
  if (!GYM_TOKEN) await loginConReintentos(3, 5000);
  const hdrs = { Authorization: `Bearer ${GYM_TOKEN}`, 'Content-Type': 'application/json' };
  let lista = [];
  try {
    const r = await fetch(`${GYM_API}/seguimiento`, { headers: hdrs });
    if (!r.ok) { console.error('[SEG-SUSP] API', r.status); return; }
    lista = await r.json();
  } catch (e) { console.error('[SEG-SUSP] error:', e.message); return; }
  const hoy = new Date(hoyISOart() + 'T12:00:00Z');
  const nuevos = [];
  for (const c of (Array.isArray(lista) ? lista : [])) {
    if (!c.desde) continue;
    const dias = Math.floor((hoy - new Date(c.desde + 'T12:00:00Z')) / 86400000);
    if (dias <= DIAS_MAX) continue;
    try {
      const yaPend = await pool.query(
        `SELECT 1 FROM suspensiones_pendientes WHERE cliente_id = $1 AND esperando_confirmacion = true`, [c.id]);
      if (yaPend.rows.length) continue;
      const reciente = await pool.query(
        `SELECT 1 FROM seguimiento_aviso_susp WHERE cliente_id = $1 AND avisado_en > NOW() - INTERVAL '7 days'`, [c.id]);
      if (reciente.rows.length) continue;
      await pool.query(
        `INSERT INTO suspensiones_pendientes (cliente_id, cliente_nombre, telefono, notificado_cosaco, esperando_confirmacion)
         VALUES ($1, $2, $3, true, true)`,
        [c.id, c.nombre, c.telefono || null]);
      await pool.query(
        `INSERT INTO seguimiento_aviso_susp (cliente_id) VALUES ($1)
         ON CONFLICT (cliente_id) DO UPDATE SET avisado_en = NOW()`, [c.id]);
      nuevos.push(`${c.nombre} (${dias} días)`);
    } catch (e) { console.error('[SEG-SUSP] encolar', c.nombre, e.message); }
  }
  if (nuevos.length) {
    const { rows: prim } = await pool.query(
      `SELECT * FROM suspensiones_pendientes WHERE esperando_confirmacion = true ORDER BY timestamp ASC LIMIT 1`);
    // UNA sola línea: los saltos de línea dentro de la variable rompen la plantilla.
    let msg = `${nuevos.length} alumno(s) con más de 3 semanas en seguimiento sin pagar: ${nuevos.join(', ')}.`;
    if (prim.length) msg += ` Empecemos: ¿suspendo a ${prim[0].cliente_nombre}? Respondé SI o NO.`;
    await avisarCosaco(msg);
  }
  console.log(`[SEG-SUSP] ${nuevos.length} suspension(es) encolada(s) para que Cosaco autorice`);
}

// 10:00 AR, lunes a viernes: primero el control de las 3 semanas y después
// los mensajes por las asistencias nuevas (presente → cobro, ausente → consulta).
cron.schedule('0 10 * * 1-5', async () => {
  try { await suspenderSeguimientoVencido(); } catch (e) { console.error('cron seg-susp:', e.message); }
  try { await revisarAsistenciasSeguimiento(); } catch (e) { console.error('cron seguimiento:', e.message); }
}, { timezone: 'America/Argentina/Buenos_Aires' });

app.post('/webhook', (req, res) => {
  const mensaje = req.body.Body;
  const remitente = req.body.From;
  const profileName = req.body.ProfileName || remitente;
  const numMedia = parseInt(req.body.NumMedia) || 0;
  // Si vino una imagen (comprobante), guardamos su URL para verla en el panel
  const media = (numMedia > 0 && req.body.MediaUrl0)
    ? { url: req.body.MediaUrl0, type: req.body.MediaContentType0 || 'image/jpeg' }
    : null;
  guardarMensaje(remitente, profileName, mensaje || (media ? '📎 Imagen' : '[imagen]'), 'cliente', null, media);
  res.type('text/xml').send(new twilio.twiml.MessagingResponse().toString());
  if (!AGENTE_ACTIVO) return; // pausado: se guarda el mensaje pero no se responde
  if (numMedia > 0 && (!mensaje || !mensaje.trim())) {
    // Comprobante (imagen sin texto) de un cliente. Primero intentamos RECONOCERLO
    // por su teléfono: si está registrado, solo le pedimos el monto (un paso menos).
    // Si no lo reconocemos, recién ahí le pedimos nombre + monto.
    if (!esOperador(remitente)) {
      (async () => {
        try {
          const cli = await buscarClientePorTelefono(remitente).catch(() => null);
          if (cli && cli.id) {
            await pedirMontoConSugerencia(remitente, cli, 'Transferencia', `¡Recibí tu comprobante, ${cli.nombre.split(' ')[0]}! 🏑`);
          } else {
            comprobantePendiente.set(remitente, true);
            await enviarWhatsApp(remitente, '¡Recibí el comprobante! 🏑 Para registrarlo escribime así 👇\n*Pagué 35000 por Nombre Apellido*\n(el nombre de la jugadora; si sos el papá/mamá, el de tu hija)');
          }
        } catch (e) { console.error('Error respondiendo comprobante:', e.message); }
      })();
    }
    return;
  }
  procesarMensaje(mensaje, remitente, profileName, req.body.ButtonPayload || null);
});

// ══════════════════════════════════════════════════════════════════════════
//  PANEL — Autenticación (login del sistema) + tiempo real (SSE)
// ══════════════════════════════════════════════════════════════════════════
// El panel se protege con el MISMO login del sistema del gimnasio. El usuario
// entra con su usuario/clave del sistema; el bot reenvía esas credenciales a
// GYM_API/login y solo deja pasar a los roles habilitados. La sesión se guarda
// en una cookie firmada (HMAC) para no pedir la clave en cada request.
const PANEL_SECRET = process.env.PANEL_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.PANEL_SECRET) {
  console.warn('[PANEL] PANEL_SECRET no seteada: uso una clave aleatoria (las sesiones se cierran al reiniciar). Seteala en Railway para sesiones estables.');
}
const PANEL_ROLES_OK = new Set(['admin', 'dueño', 'dueno', 'administrativo']);
const PANEL_SESION_HORAS = 12;

function _firmarSesion(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', PANEL_SECRET).update(body).digest('base64url');
  return body + '.' + sig;
}
function _verificarSesion(cookie) {
  if (!cookie) return null;
  const i = cookie.lastIndexOf('.');
  if (i < 0) return null;
  const body = cookie.slice(0, i), sig = cookie.slice(i + 1);
  const esperado = crypto.createHmac('sha256', PANEL_SECRET).update(body).digest('base64url');
  // Comparación en tiempo constante
  const a = Buffer.from(sig), b = Buffer.from(esperado);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!p.exp || Date.now() > p.exp) return null;
    return p;
  } catch { return null; }
}
function _leerCookie(req, nombre) {
  const raw = req.headers.cookie || '';
  for (const parte of raw.split(';')) {
    const idx = parte.indexOf('=');
    if (idx < 0) continue;
    if (parte.slice(0, idx).trim() === nombre) return decodeURIComponent(parte.slice(idx + 1).trim());
  }
  return null;
}
function _paginaLogin(msg = '') {
  const aviso = msg ? '<div class="err">' + msg + '</div>' : '';
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Panel Hockey Vivo — Ingresar</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#075e54;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:20px}
.card{background:#fff;border-radius:14px;box-shadow:0 10px 40px rgba(0,0,0,.25);padding:32px 28px;width:100%;max-width:360px}
h1{font-size:20px;color:#075e54;margin-bottom:4px}.sub{font-size:13px;color:#667;margin-bottom:20px}
label{display:block;font-size:13px;color:#444;margin:12px 0 6px;font-weight:600}
input{width:100%;padding:11px 12px;border:1px solid #ddd;border-radius:8px;font-size:15px;outline:none}
input:focus{border-color:#075e54}
button{width:100%;margin-top:22px;padding:12px;background:#075e54;color:#fff;border:none;border-radius:8px;font-size:15px;font-weight:600;cursor:pointer}
button:hover{background:#0a7d6f}.err{background:#fdecea;color:#c0392b;font-size:13px;padding:10px 12px;border-radius:8px;margin-bottom:16px;border:1px solid #f5c6cb}</style></head>
<body><form class="card" method="POST" action="/panel/login">
<h1>🏑 Panel Hockey Vivo</h1><div class="sub">Ingresá con tu usuario del sistema.</div>
${aviso}
<label>Usuario (email)</label><input type="text" name="usuario" autocomplete="username" autofocus required>
<label>Contraseña</label><input type="password" name="clave" autocomplete="current-password" required>
<button type="submit">Ingresar</button></form></body></html>`;
}

// Middleware: exige sesión válida en /panel y /panel/* (menos login/logout)
app.use((req, res, next) => {
  const p = req.path;
  if (p === '/panel/login' || p === '/panel/logout') return next();
  if (p === '/panel' || p.startsWith('/panel/')) {
    const sess = _verificarSesion(_leerCookie(req, 'panel_sess'));
    if (sess) { req.panelUser = sess; return next(); }
    if (p === '/panel') return res.redirect('/panel/login');
    return res.status(401).json({ error: 'no_autorizado' });
  }
  next();
});

app.get('/panel/login', (req, res) => {
  if (_verificarSesion(_leerCookie(req, 'panel_sess'))) return res.redirect('/panel');
  res.type('html').send(_paginaLogin());
});

app.post('/panel/login', async (req, res) => {
  const usuario = (req.body.usuario || '').trim();
  const clave = req.body.clave || '';
  if (!usuario || !clave) return res.status(400).send(_paginaLogin('Completá usuario y contraseña.'));
  try {
    const r = await fetch(`${GYM_API}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: usuario, password: clave }).toString(),
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) return res.status(401).send(_paginaLogin('Usuario o contraseña incorrectos.'));
    const data = await r.json();
    const rol = (data.rol || '').toLowerCase();
    if (!PANEL_ROLES_OK.has(rol)) {
      return res.status(403).send(_paginaLogin('Tu rol (' + (data.rol || '?') + ') no tiene acceso al panel.'));
    }
    const exp = Date.now() + PANEL_SESION_HORAS * 3600 * 1000;
    const cookie = _firmarSesion({ u: usuario, rol: data.rol, nombre: data.nombre || usuario, exp });
    res.setHeader('Set-Cookie',
      `panel_sess=${encodeURIComponent(cookie)}; HttpOnly; Path=/; Max-Age=${PANEL_SESION_HORAS * 3600}; SameSite=Lax`);
    res.redirect('/panel');
  } catch (e) {
    console.error('[PANEL] login error:', e.message);
    res.status(502).send(_paginaLogin('No pude contactar al sistema, probá de nuevo en unos segundos.'));
  }
});

app.get('/panel/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'panel_sess=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
  res.redirect('/panel/login');
});

// ─── Tiempo real: Server-Sent Events. guardarMensaje() avisa a los paneles ───
const _panelClients = new Set();
app.get('/panel/stream', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (res.flushHeaders) res.flushHeaders();
  res.write(': conectado\n\n');
  _panelClients.add(res);
  const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch { /* cerrada */ } }, 25000);
  req.on('close', () => { clearInterval(hb); _panelClients.delete(res); });
});
function notificarPanel(telefono) {
  if (!_panelClients.size) return;
  const data = JSON.stringify({ telefono: telefono || '' });
  for (const res of _panelClients) {
    try { res.write('event: msg\ndata: ' + data + '\n\n'); } catch { _panelClients.delete(res); }
  }
}

app.get('/panel', (req, res) => {
  res.type('text/html').send(`<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Panel Hockey Vivo</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f0f2f5;height:100dvh;overflow:hidden}
.app{display:flex;height:100dvh;max-width:900px;margin:0 auto;background:#fff}
.sb{width:340px;min-width:340px;border-right:1px solid #e0e0e0;display:flex;flex-direction:column}
.sbh{background:#075e54;color:#fff;padding:16px;font-size:18px;font-weight:600;flex-shrink:0}
.sbs{padding:8px 10px;border-bottom:1px solid #e0e0e0;flex-shrink:0}
.sbs input{width:100%;padding:7px 10px;border:1px solid #ddd;border-radius:20px;font-size:13px;outline:none}
.sbs input:focus{border-color:#075e54}
.hilos{overflow-y:auto;flex:1}
.hilo{padding:14px 16px;border-bottom:1px solid #f0f0f0;cursor:pointer}
.hilo:hover,.hilo.activo{background:#f5f5f5}
.hn{font-weight:600;font-size:15px;color:#111}
.hp{font-size:13px;color:#667;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ht{font-size:11px;color:#999;margin-top:2px}
.chat{flex:1;display:flex;flex-direction:column;min-width:0}
.ch{background:#075e54;color:#fff;padding:14px 16px;font-size:16px;font-weight:600;display:flex;align-items:center;gap:12px;flex-shrink:0}
.bv{display:none;background:none;border:none;color:#fff;font-size:20px;cursor:pointer;padding:0 4px}
.chn{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.msgs{flex:1;overflow-y:auto;padding:16px;background:#e5ddd5}
.mw{display:flex;flex-direction:column}
.msg{max-width:75%;margin-bottom:10px;padding:8px 12px;border-radius:8px;font-size:14px;line-height:1.4;white-space:pre-wrap;word-wrap:break-word}
.msg.cliente{background:#fff;align-self:flex-start;border-radius:0 8px 8px 8px}
.msg.agente,.msg.agente-cosaco{background:#dcf8c6;align-self:flex-end;margin-left:auto;border-radius:8px 0 8px 8px}
.msg-time{font-size:10px;color:#999;margin-top:4px;text-align:right}
.fecha-sep{text-align:center;margin:12px 0 8px}
.fecha-sep span{display:inline-block;background:#d9e7f5;color:#4a5568;font-size:11px;font-weight:600;padding:3px 12px;border-radius:12px;text-transform:capitalize;box-shadow:0 1px 1px rgba(0,0,0,.08)}
.msg-img{max-width:220px;max-height:280px;border-radius:6px;display:block;cursor:pointer;object-fit:cover}
.ph-msg{opacity:.45}
.ph-txt{font-size:11px;color:#888;font-style:italic}
.ph{display:flex;align-items:center;justify-content:center;height:100%;color:#999;font-size:15px}
.ia{padding:10px 16px;background:#f0f2f5;display:flex;gap:8px;align-items:center;flex-shrink:0}
.ia input,.ia textarea{flex:1;padding:10px 14px;border-radius:20px;border:none;font-size:16px;outline:none;font-family:inherit;resize:none;max-height:140px;line-height:1.35}
.sug{background:#fff8e1;border-top:1px solid #f0d98c;padding:10px 16px;flex-shrink:0;font-size:13px;color:#4a4a4a}
.sug-t b{color:#8a6d00;display:block;margin-bottom:4px}
.sug-t span{white-space:pre-wrap;display:block}
.sug-b{margin-top:8px;display:flex;gap:8px;flex-wrap:wrap}
.sug-b button{background:#075e54;color:#fff;border:none;border-radius:16px;padding:6px 12px;font-size:13px;cursor:pointer}
.sug-b button.sec{background:#e0e0e0;color:#333}
.ia button{background:#075e54;color:#fff;border:none;border-radius:50%;width:42px;height:42px;font-size:18px;cursor:pointer}
@media(max-width:768px){
  .app{max-width:100vw}
  .sb{position:fixed;inset:0;width:100vw;min-width:0;z-index:10;transition:transform .25s}
  .sb.oculto{transform:translateX(-100%);pointer-events:none}
  .chat{position:fixed;inset:0;width:100vw;z-index:10;transform:translateX(100%);transition:transform .25s}
  .chat.visible{transform:translateX(0)}
  .bv{display:block}
  .ia{position:sticky;bottom:0;padding-bottom:max(10px,env(safe-area-inset-bottom))}
}
/* Aviso de error visible (nunca falla en silencio) */
#banner{position:fixed;top:0;left:0;right:0;z-index:100;background:#c0392b;color:#fff;padding:10px 44px 10px 16px;font-size:13px;line-height:1.35;box-shadow:0 2px 8px rgba(0,0,0,.2);transform:translateY(-120%);transition:transform .25s}
#banner.show{transform:translateY(0)}
#banner.ok{background:#1e8449}
#banner button{position:absolute;right:8px;top:6px;background:rgba(255,255,255,.2);border:none;color:#fff;width:28px;height:28px;border-radius:6px;font-size:14px;cursor:pointer}
#banner .rt{margin-left:10px;text-decoration:underline;cursor:pointer;font-weight:600}
/* Pestañas Todos / Pendientes */
.tabs{display:flex;border-bottom:1px solid #e0e0e0;flex-shrink:0}
.tab{flex:1;padding:10px;text-align:center;font-size:13px;font-weight:600;color:#667;cursor:pointer;border-bottom:2px solid transparent}
.tab.activo{color:#075e54;border-bottom-color:#075e54}
.tab .badge-n{display:inline-block;background:#c0392b;color:#fff;border-radius:10px;padding:0 6px;font-size:11px;margin-left:4px;min-width:18px}
.hilo.pend{background:#fffdf5}
.hilo .dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#c0392b;margin-right:6px;vertical-align:middle}
.hilo.paus-mark .hn::after{content:' 🔇';font-size:12px}
/* Botón tomar el control */
.ctrl-btn{background:rgba(255,255,255,.18);border:none;color:#fff;font-size:12px;font-weight:600;padding:6px 10px;border-radius:16px;cursor:pointer;white-space:nowrap}
.ctrl-btn.on{background:#f39c12}
</style>
</head>
<body>
<div id="banner"><span id="banner-txt"></span><button onclick="ocultarBanner()">✕</button></div>
<div class="app">
  <div class="sb" id="sb">
    <div class="sbh" style="display:flex;align-items:center;justify-content:space-between">
      <span>Conversaciones</span>
      <a href="/panel/logout" style="color:#cfe9e3;font-size:12px;font-weight:500;text-decoration:none">Salir ⟶</a>
    </div>
    <div class="tabs">
      <div class="tab activo" id="tab-todos" onclick="cambiarTab('todos')">Todos</div>
      <div class="tab" id="tab-pend" onclick="cambiarTab('pend')">Pendientes<span class="badge-n" id="badge-pend" style="display:none">0</span></div>
    </div>
    <div class="sbs"><input type="text" id="buscador" placeholder="Buscar por nombre o mensaje..."></div>
    <div class="hilos" id="hilos"><div class="ph">Cargando...</div></div>
  </div>
  <div class="chat" id="chat">
    <div class="ch">
      <button class="bv" id="btn-volver">←</button>
      <span class="chn" id="chn">Seleccioná una conversación</span>
      <button class="ctrl-btn" id="btn-control" style="display:none" onclick="toggleControl()">🤖 Bot activo</button>
    </div>
    <div class="msgs" id="msgs"><div class="ph">← Seleccioná una conversación</div></div>
    <div class="sug" id="sug" style="display:none">
      <div class="sug-t"><b id="sug-mot">Para responder</b><span id="sug-txt"></span></div>
      <div class="sug-b"><button id="btn-usar" style="display:none">Usar respuesta sugerida</button><button id="btn-resuelto" class="sec">No hace falta responder</button></div>
    </div>
    <div class="ia" id="ia" style="display:none">
      <textarea id="mi" rows="1" placeholder="Escribí un mensaje..."></textarea>
      <button id="btn-enviar">➤</button>
    </div>
  </div>
</div>
<script>
let telefonoActual = null;
let todosLosHilos = [];
let tabActual = 'todos';
let pausaActual = false;
let _ultimoConteoHilo = 0;
let borradorActual = null;
// Barra "Para responder": motivo + respuesta sugerida por la IA (la persona la
// revisa, la corrige si hace falta y la manda).
function pintarSugerencia(d) {
  const box = document.getElementById('sug');
  if (!d || !d.para_responder) { box.style.display = 'none'; borradorActual = null; return; }
  borradorActual = d.borrador || null;
  document.getElementById('sug-mot').textContent = 'Para responder' + (d.motivo ? ' · ' + d.motivo : '');
  document.getElementById('sug-txt').textContent = borradorActual
    ? 'Respuesta sugerida: ' + borradorActual
    : (d.motivo === 'escribió' ? 'Armando una respuesta sugerida...' : '');
  document.getElementById('btn-usar').style.display = borradorActual ? 'inline-block' : 'none';
  box.style.display = 'block';
}
function usarSugerencia() {
  if (!borradorActual) return;
  const input = document.getElementById('mi');
  input.value = borradorActual;
  autoAlto();
  input.focus();
}
async function marcarResuelto() {
  if (!telefonoActual) return;
  try {
    await pedir('/panel/resuelto', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ telefono: telefonoActual }),
    });
    pintarSugerencia(null);
    cargarHilos();
  } catch (e) { mostrarBanner('No se pudo marcar: ' + e.message); }
}
function autoAlto() {
  const input = document.getElementById('mi');
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 140) + 'px';
}
const mob = () => window.innerWidth <= 768;

function cambiarTab(t) {
  tabActual = t;
  document.getElementById('tab-todos').classList.toggle('activo', t === 'todos');
  document.getElementById('tab-pend').classList.toggle('activo', t === 'pend');
  aplicarFiltroYRender();
}

function aplicarFiltroYRender() {
  const q = (document.getElementById('buscador').value || '').trim().toLowerCase();
  let lista = todosLosHilos;
  if (tabActual === 'pend') lista = lista.filter(h => h.pendiente);
  if (q) lista = lista.filter(h =>
    (h.nombre || '').toLowerCase().includes(q) || (h.ultimo_texto || '').toLowerCase().includes(q));
  renderHilos(lista);
}

function actualizarBadgePend() {
  const n = todosLosHilos.filter(h => h.pendiente).length;
  const b = document.getElementById('badge-pend');
  if (b) { b.textContent = n; b.style.display = n > 0 ? 'inline-block' : 'none'; }
}

// ── CAPA ANTI-FALLO-SILENCIOSO ──────────────────────────────────────────────
// Todo error queda VISIBLE: banner rojo arriba, con opción de reintentar.
let _bannerTimer = null;
function ocultarBanner(){ document.getElementById('banner').classList.remove('show'); }
function mostrarBanner(texto, opts){
  opts = opts || {};
  const b = document.getElementById('banner');
  const t = document.getElementById('banner-txt');
  t.textContent = texto;
  b.className = opts.ok ? 'show ok' : 'show';
  if (opts.reintentar){
    const link = document.createElement('span');
    link.className = 'rt';
    link.textContent = 'Reintentar';
    link.onclick = () => { ocultarBanner(); opts.reintentar(); };
    t.appendChild(link);
  }
  clearTimeout(_bannerTimer);
  if (opts.ok) _bannerTimer = setTimeout(ocultarBanner, 2500);
}

// Wrapper central de red: si algo falla (sin conexión, error del server,
// respuesta no-OK), lanza un error claro en vez de devolver basura o colgarse.
async function pedir(url, opciones){
  let r;
  try {
    r = await fetch(url, opciones);
  } catch(e){
    throw new Error('Sin conexión con el servidor');
  }
  if (r.status === 401){
    // Sesión vencida o cerrada: volver al login.
    window.location.href = '/panel/login';
    throw new Error('Sesión vencida');
  }
  if (!r.ok){
    let detalle = '';
    try { const j = await r.json(); detalle = j.error || ''; } catch(_){}
    throw new Error(detalle || ('Error del servidor (' + r.status + ')'));
  }
  return r.json();
}

// Red de seguridad final: cualquier error que se escape igual se muestra.
window.addEventListener('error', ev => {
  mostrarBanner('Ocurrió un error en el panel. Si sigue, recargá la página.');
});
window.addEventListener('unhandledrejection', ev => {
  const msg = (ev.reason && ev.reason.message) ? ev.reason.message : 'Ocurrió un error inesperado';
  mostrarBanner(msg);
});

function tiempoRel(ts) {
  const min = Math.floor((Date.now() - new Date(ts).getTime()) / 60000);
  if (min < 1) return 'ahora';
  if (min < 60) return 'hace ' + min + 'm';
  const hs = Math.floor(min / 60);
  return hs < 24 ? 'hace ' + hs + 'h' : 'hace ' + Math.floor(hs / 24) + 'd';
}

function renderHilos(hilos) {
  const cont = document.getElementById('hilos');
  cont.innerHTML = '';
  if (!hilos || hilos.length === 0) {
    cont.innerHTML = '<div class="ph">Sin resultados</div>';
    return;
  }
  for (const h of hilos) {
    const div = document.createElement('div');
    div.className = 'hilo' + (h.pendiente ? ' pend' : '') + (h.pausado ? ' paus-mark' : '');
    const hn = document.createElement('div');
    hn.className = 'hn';
    // Punto rojo si está esperando respuesta
    if (h.pendiente) { const dot = document.createElement('span'); dot.className = 'dot'; hn.appendChild(dot); }
    hn.appendChild(document.createTextNode(h.nombre));
    const hp = document.createElement('div');
    hp.className = 'hp';
    hp.textContent = (h.ultimo_texto || '').slice(0, 60);
    const ht = document.createElement('div');
    ht.className = 'ht';
    ht.textContent = h.ultimo_timestamp ? tiempoRel(h.ultimo_timestamp) : '';
    div.appendChild(hn);
    div.appendChild(hp);
    div.appendChild(ht);
    if (h.telefono === telefonoActual) div.classList.add('activo');
    div.addEventListener('click', () => abrirHilo(h.telefono, h.nombre, div));
    cont.appendChild(div);
  }
}

async function cargarHilos() {
  const cont = document.getElementById('hilos');
  try {
    const d = await pedir('/panel/data');
    todosLosHilos = d.hilos || [];
    actualizarBadgePend();
    if (todosLosHilos.length === 0) {
      cont.innerHTML = '<div class="ph">Sin conversaciones</div>';
      return;
    }
    aplicarFiltroYRender();
  } catch (err) {
    cont.innerHTML = '<div class="ph">No se pudieron cargar las conversaciones</div>';
    mostrarBanner('No se pudieron cargar las conversaciones: ' + err.message, { reintentar: cargarHilos });
  }
}

document.getElementById('buscador').addEventListener('input', function() {
  // Filtro local inmediato, respetando la pestaña activa (Todos / Pendientes)
  aplicarFiltroYRender();
});

async function abrirHilo(telefono, nombre, divEl) {
  telefonoActual = telefono;
  document.querySelectorAll('.hilo.activo').forEach(el => el.classList.remove('activo'));
  if (divEl) divEl.classList.add('activo');
  // Si viene null (refresco tras enviar), conservar el nombre que ya se muestra
  if (nombre) document.getElementById('chn').textContent = nombre;
  const msgs = document.getElementById('msgs');
  msgs.innerHTML = '<div class="ph">Cargando...</div>';
  if (mob()) {
    document.getElementById('sb').classList.add('oculto');
    document.getElementById('chat').classList.add('visible');
  }

  let d;
  try {
    d = await pedir('/panel/hilo?telefono=' + encodeURIComponent(telefono));
  } catch (err) {
    // Antes esto quedaba en "Cargando..." para siempre si fallaba. Ahora avisa
    // y ofrece reintentar en vez de dejar la pantalla colgada en silencio.
    msgs.innerHTML = '<div class="ph">No se pudo cargar la conversación</div>';
    mostrarBanner('No se pudo abrir la conversación: ' + err.message, { reintentar: () => abrirHilo(telefono, nombre, divEl) });
    return;
  }
  // Estado del botón "tomar el control"
  pausaActual = !!d.pausado;
  pintarBotonControl();
  pintarSugerencia(d);

  msgs.innerHTML = '';
  msgs.appendChild(construirWrap(d.mensajes || []));
  msgs.scrollTop = msgs.scrollHeight;
  _ultimoConteoHilo = (d.mensajes || []).length;
  document.getElementById('ia').style.display = 'flex';
}

// Arma el contenedor de mensajes (reutilizado por abrirHilo y el auto-refresco)
// Etiqueta de fecha estilo WhatsApp: Hoy / Ayer / dd de mes
function _etiquetaFecha(ts) {
  const d = new Date(ts), hoy = new Date();
  const soloDia = x => new Date(x.getFullYear(), x.getMonth(), x.getDate());
  const difDias = Math.round((soloDia(hoy) - soloDia(d)) / 86400000);
  if (difDias === 0) return 'Hoy';
  if (difDias === 1) return 'Ayer';
  return d.toLocaleDateString('es-AR', { day: '2-digit', month: 'long', year: (d.getFullYear() !== hoy.getFullYear() ? 'numeric' : undefined) });
}

function construirWrap(mensajes) {
  const wrap = document.createElement('div');
  wrap.className = 'mw';
  let _diaActual = null;
  for (const m of mensajes) {
    const tx = m.texto || '';
    const tieneMedia = m.tiene_media;
    if (!tieneMedia && (!tx || tx === '[sin texto]' || (tx.startsWith('[') && tx.endsWith(']')))) continue;

    // Separador de fecha cuando cambia el día
    const diaMsg = new Date(m.timestamp).toDateString();
    if (diaMsg !== _diaActual) {
      _diaActual = diaMsg;
      const sep = document.createElement('div');
      sep.className = 'fecha-sep';
      sep.innerHTML = '<span>' + _etiquetaFecha(m.timestamp) + '</span>';
      wrap.appendChild(sep);
    }

    const div = document.createElement('div');
    div.className = 'msg ' + m.rol;

    if (tieneMedia) {
      const img = document.createElement('img');
      img.className = 'msg-img';
      img.src = '/panel/media/' + m.id;
      img.loading = 'lazy';
      img.onclick = () => window.open('/panel/media/' + m.id, '_blank');
      img.onerror = () => { img.replaceWith(document.createTextNode('📎 (no se pudo cargar la imagen)')); };
      div.appendChild(img);
    }
    if (tx && tx !== '[sin texto]' && !(tx.startsWith('[') && tx.endsWith(']')) && tx !== '📎 Imagen') {
      const content = document.createElement('div');
      content.textContent = tx;
      div.appendChild(content);
    }
    const time = document.createElement('div');
    time.className = 'msg-time';
    time.textContent = new Date(m.timestamp).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
    div.appendChild(time);
    wrap.appendChild(div);
  }
  return wrap;
}

// ── TOMAR EL CONTROL (pausar / reactivar el bot en esta conversación) ────────
function pintarBotonControl() {
  const b = document.getElementById('btn-control');
  if (!b) return;
  b.style.display = telefonoActual ? 'inline-block' : 'none';
  if (pausaActual) {
    b.textContent = '🔇 Bot pausado — reactivar';
    b.classList.add('on');
  } else {
    b.textContent = '🤖 Bot activo — tomar control';
    b.classList.remove('on');
  }
}

async function toggleControl() {
  if (!telefonoActual) return;
  const b = document.getElementById('btn-control');
  if (b) b.disabled = true;
  try {
    const ruta = pausaActual ? '/panel/reanudar' : '/panel/pausar';
    await pedir(ruta, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ telefono: telefonoActual, horas: 3 }),
    });
    pausaActual = !pausaActual;
    pintarBotonControl();
    mostrarBanner(pausaActual ? 'Tomaste el control: el bot no responde por 3h en esta charla' : 'Bot reactivado en esta conversación', { ok: true });
    cargarHilos();
  } catch (e) {
    mostrarBanner('No se pudo cambiar el control: ' + e.message);
  } finally {
    if (b) b.disabled = false;
  }
}

function volver() {
  document.getElementById('chat').classList.remove('visible');
  document.getElementById('sb').classList.remove('oculto');
  telefonoActual = null;
  document.getElementById('btn-control').style.display = 'none';
}

async function enviar() {
  const input = document.getElementById('mi');
  const texto = input.value.trim();
  if (!texto || !telefonoActual) return;
  const btn = document.getElementById('btn-enviar');
  input.value = '';
  autoAlto();
  if (btn) { btn.disabled = true; btn.textContent = '...'; }
  try {
    await pedir('/panel/enviar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ telefono: telefonoActual, mensaje: texto }),
    });
    abrirHilo(telefonoActual, null, null);  // refrescar el hilo abierto
    cargarHilos();
    mostrarBanner('Mensaje enviado', { ok: true });
  } catch (e) {
    // El texto no se pierde: se devuelve al input para reintentar
    input.value = texto;
    mostrarBanner('No se pudo enviar: ' + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '➤'; }
  }
}

document.getElementById('btn-volver').addEventListener('click', volver);
document.getElementById('btn-enviar').addEventListener('click', enviar);
document.getElementById('mi').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); enviar(); } });
document.getElementById('mi').addEventListener('input', autoAlto);
document.getElementById('btn-usar').addEventListener('click', usarSugerencia);
document.getElementById('btn-resuelto').addEventListener('click', marcarResuelto);

// ── AUTO-ACTUALIZACIÓN ──────────────────────────────────────────────────────
// Refresca la lista y la conversación abierta cada 8s, sin recargar la página.
// Respeta lo que estás haciendo: no molesta si estás leyendo mensajes viejos
// (solo baja al fondo si ya estabas abajo) y se pausa si la pestaña está oculta.
async function refrescarHiloAbierto() {
  if (!telefonoActual || document.hidden) return;
  let d;
  try { d = await pedir('/panel/hilo?telefono=' + encodeURIComponent(telefonoActual)); }
  catch (e) { return; }
  pausaActual = !!d.pausado;
  pintarBotonControl();
  pintarSugerencia(d);
  const n = (d.mensajes || []).length;
  if (n === _ultimoConteoHilo) return;   // no hay mensajes nuevos
  const msgs = document.getElementById('msgs');
  const cercaDelFondo = (msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight) < 140;
  msgs.innerHTML = '';
  msgs.appendChild(construirWrap(d.mensajes || []));
  if (cercaDelFondo) msgs.scrollTop = msgs.scrollHeight;
  _ultimoConteoHilo = n;
}

// Tiempo real: el servidor empuja un evento cada vez que se guarda un mensaje.
// Apenas llega, refrescamos la lista y (si corresponde) el hilo abierto. Sin esperar.
function conectarStream() {
  try {
    const es = new EventSource('/panel/stream');
    es.addEventListener('msg', function() {
      // Llega un mensaje nuevo: refrescamos la lista y el hilo abierto. refrescarHiloAbierto
      // solo re-renderiza si de verdad cambió la cantidad de mensajes, así que es barato.
      cargarHilos();
      refrescarHiloAbierto();
    });
    // Si la conexión se corta, el navegador reconecta solo. Ante error persistente,
    // el polling de respaldo de abajo mantiene el panel al día igual.
    es.onerror = function() { /* reconexión automática del navegador */ };
  } catch (_) { /* sin SSE, queda el polling */ }
}
conectarStream();

// Respaldo: por si el stream se cae o el navegador lo suspende en segundo plano.
setInterval(() => {
  if (document.hidden) return;
  cargarHilos();            // actualiza lista + badge de pendientes
  refrescarHiloAbierto();   // actualiza la conversación abierta si hay algo nuevo
}, 15000);

cargarHilos();
</script>
</body>
</html>`);
});

app.get('/panel/data', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT c.telefono,
        COALESCE(
          (SELECT nombre FROM conversaciones n WHERE n.telefono = c.telefono AND n.nombre IS NOT NULL ORDER BY n.timestamp DESC LIMIT 1),
          c.telefono
        ) AS nombre,
        c.texto AS ultimo_texto,
        c.rol  AS ultimo_rol,
        c.timestamp AS ultimo_timestamp,
        EXISTS(SELECT 1 FROM conversaciones_pausadas p WHERE p.telefono = c.telefono AND p.pausado_hasta > NOW()) AS pausado,
        EXISTS(SELECT 1 FROM atencion_pendiente a WHERE a.telefono = c.telefono) AS para_responder
      FROM conversaciones c
      WHERE c.id = (SELECT id FROM conversaciones sub WHERE sub.telefono = c.telefono ORDER BY sub.timestamp DESC LIMIT 1)
      ORDER BY c.timestamp DESC
    `);
    // "pendiente" = espera respuesta de una persona: el último mensaje es del
    // cliente, o quedó marcada "para responder" (escribió a mano o tocó un botón
    // que pide hablar con alguien, aunque el bot ya le haya contestado el acuse).
    for (const h of rows) h.pendiente = (h.ultimo_rol === 'cliente') || !!h.para_responder;
    res.json({ hilos: rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Pausar / reanudar el bot en una conversación ("tomar el control")
app.post('/panel/pausar', async (req, res) => {
  const { telefono, horas } = req.body;
  if (!telefono) return res.status(400).json({ error: 'Falta telefono' });
  try { await pausarBot(telefono, horas); res.json({ ok: true, pausado: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/panel/reanudar', async (req, res) => {
  const { telefono } = req.body;
  if (!telefono) return res.status(400).json({ error: 'Falta telefono' });
  try { await reanudarBot(telefono); res.json({ ok: true, pausado: false }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/panel/buscar', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ hilos: [] });
  try {
    const { rows } = await pool.query(`
      SELECT DISTINCT ON (c.telefono)
        c.telefono,
        COALESCE(
          (SELECT nombre FROM conversaciones n WHERE n.telefono = c.telefono AND n.nombre IS NOT NULL ORDER BY n.timestamp DESC LIMIT 1),
          c.telefono
        ) AS nombre,
        c.texto AS ultimo_texto,
        c.timestamp AS ultimo_timestamp
      FROM conversaciones c
      WHERE c.nombre ILIKE $1 OR c.texto ILIKE $1
      ORDER BY c.telefono, c.timestamp DESC
      LIMIT 20
    `, [`%${q}%`]);
    res.json({ hilos: rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/panel/hilo', async (req, res) => {
  if (!req.query.telefono) return res.status(400).json({ error: 'Falta telefono' });
  try {
    const { rows } = await pool.query(
      `SELECT id, rol, texto, timestamp, (media_url IS NOT NULL) AS tiene_media
       FROM conversaciones WHERE telefono = $1 ORDER BY timestamp ASC`,
      [req.query.telefono]
    );
    const pausado = await botPausado(req.query.telefono);
    const { rows: at } = await pool.query(
      `SELECT motivo, borrador FROM atencion_pendiente WHERE telefono = $1`, [req.query.telefono]);
    res.json({
      mensajes: rows, pausado,
      para_responder: at.length > 0,
      motivo: at.length ? at[0].motivo : null,
      borrador: at.length ? at[0].borrador : null,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Proxy seguro de imágenes de Twilio: el navegador no puede acceder a la URL
// de Twilio (requiere auth); este endpoint la trae con las credenciales del
// servidor y la reenvía. Solo sirve URLs del dominio de Twilio (anti-SSRF).
app.get('/panel/media/:id', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT media_url, media_type FROM conversaciones WHERE id = $1', [req.params.id]);
    if (!rows.length || !rows[0].media_url) return res.status(404).send('Sin imagen');
    const url = rows[0].media_url;
    let host;
    try { host = new URL(url).host; } catch { return res.status(400).send('URL inválida'); }
    if (!/(^|\.)twilio\.com$/.test(host)) return res.status(403).send('Origen no permitido');
    const auth = Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
    const r = await fetch(url, { headers: { Authorization: 'Basic ' + auth } });
    if (!r.ok) return res.status(502).send('No se pudo traer la imagen');
    const buf = Buffer.from(await r.arrayBuffer());
    res.set('Content-Type', rows[0].media_type || 'image/jpeg');
    res.set('Cache-Control', 'private, max-age=86400');
    res.send(buf);
  } catch (e) { res.status(500).send('Error: ' + e.message); }
});

app.post('/panel/enviar', async (req, res) => {
  const { telefono, mensaje } = req.body;
  if (!telefono || !mensaje) return res.status(400).json({ error: 'Faltan datos' });
  try {
    let tel = telefono.replace(/\D/g, '');
    if (tel.startsWith('549')) tel = tel.slice(3);       // 549 + área
    else if (tel.startsWith('54')) tel = tel.slice(2);   // 54 + área
    const to = `whatsapp:+549${tel}`;                    // Argentina: siempre 549
    // Envío manual de una persona desde el panel: funciona aunque el agente esté pausado.
    await twilioReal.messages.create({ from: TWILIO_FROM, to, body: mensaje });
    // Auto-pausa: al responder a mano, el bot queda mudo 3h en esta charla para
    // no meter un mensaje automático encima de la respuesta de Cosaco.
    await pausarBot(telefono, 3).catch(() => {});
    guardarMensaje(telefono, null, mensaje, 'agente-cosaco'); // guardar con el MISMO
    // teléfono del hilo (antes usaba 'to' normalizado y el mensaje aparecía en
    // un hilo separado, como si fuera otra conversación)
    logActividad('mensaje_manual', `Cosaco → ${telefono}`, null, telefono);
    // Ya le respondió una persona: sale de "para responder".
    await pool.query(`DELETE FROM atencion_pendiente WHERE telefono = $1`, [telefono]).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    console.error('[PANEL/ENVIAR]', err.code, err.message);
    // 63016 = fuera de la ventana de 24 h de WhatsApp (regla de Meta)
    const fueraDeVentana = err.code === 63016 || /24 hour|freeform/i.test(err.message || '');
    res.status(500).json({
      error: fueraDeVentana
        ? 'Pasaron más de 24 h desde el último mensaje del cliente. WhatsApp no permite escribir libre; el cliente tiene que escribirte primero.'
        : (err.message || 'Error enviando'),
    });
  }
});

// "No hace falta responder": saca la conversación de "para responder".
app.post('/panel/resuelto', async (req, res) => {
  const { telefono } = req.body;
  if (!telefono) return res.status(400).json({ error: 'Falta telefono' });
  try {
    await pool.query(`DELETE FROM atencion_pendiente WHERE telefono = $1`, [telefono]);
    try { notificarPanel(telefono); } catch { /* SSE opcional */ }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/admin/importar-telefonos', async (req, res) => {
  if (req.query.secret !== 'hockeyvivo') return res.status(403).json({ error: 'Acceso denegado' });
  try {
    const r = await fetch(`${GYM_API}/clientes`, { headers: { Authorization: `Bearer ${GYM_TOKEN}` } });
    const clientes = await r.json();
    let importados = 0;
    for (const c of (Array.isArray(clientes) ? clientes : [])) {
      if (!c.telefono || !c.id) continue;
      let tel = c.telefono.replace(/\D/g, '');
      if (tel.startsWith('549')) tel = tel.slice(2);
      else if (tel.startsWith('54')) tel = tel.slice(2);
      await pool.query(
        `INSERT INTO telefono_cliente (telefono, cliente_id, cliente_nombre) VALUES ($1, $2, $3)
         ON CONFLICT (telefono) DO UPDATE SET cliente_id = $2, cliente_nombre = $3, updated_at = NOW()`,
        [`whatsapp:+54${tel}`, c.id, c.nombre]
      );
      importados++;
    }
    res.json({ ok: true, importados });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/test-jobs', async (req, res) => {
  if (req.query.secret !== 'hockeyvivo') return res.status(403).json({ error: 'Acceso denegado' });
  if (!AGENTE_ACTIVO) return res.status(503).json({ error: 'Agente pausado (AGENT_ENABLED != true)' });
  const job = req.query.job;
  if (!job) return res.status(400).json({ error: 'job requerido: recordatorio, vence_hoy, suspension, botones-<tipo>, cumpleanos, informe' });
  try {
    if (['recordatorio', 'vence_hoy', 'suspension'].includes(job)) {
      const enviados = await runAvisosVencimiento(job);
      return res.json({ ok: true, job, enviados });
    }
    // PRUEBA de una plantilla con botones, SOLO a Cosaco. Ej: job=botones-vence_hoy
    if (job.startsWith('botones-')) {
      const tipo = job.slice('botones-'.length);
      const p = botones.PLANTILLAS[tipo];
      if (!p) return res.status(400).json({ error: `Tipos: ${Object.keys(botones.PLANTILLAS).join(', ')}` });
      const sid = process.env[p.env];
      if (!sid) return res.status(400).json({ error: `Falta la variable ${p.env}` });
      const vars = { "1": req.query.nombre || 'Cosaco' };
      if (p.texto.includes('{{2}}')) vars["2"] = fechaCorta(hoyISOart());
      await enviarTemplate(AUDITOR, sid, vars, botones.textoConBotones(tipo, vars));
      return res.json({ ok: true, job, enviado_a: 'Cosaco (solo prueba)', sid });
    }
    // PRUEBA: manda la plantilla SOLO a Cosaco, sin tocar a ningún cliente.
    // Ej: /test-jobs?secret=hockeyvivo&job=test-recordatorio  (o &nombre=Sofía)
    if (['test-recordatorio', 'test-mora', 'test-suspension'].includes(job)) {
      const mapaSid = {
        'test-recordatorio': process.env.TEMPLATE_RECORDATORIO,
        'test-mora': process.env.TEMPLATE_MORA,
        'test-suspension': process.env.TEMPLATE_SUSPENSION,
      };
      const sid = mapaSid[job];
      if (!sid) return res.status(400).json({ error: `Falta la variable de entorno para ${job}` });
      const nombre = req.query.nombre || 'Cosaco';
      const tipoReal = job.replace('test-', ''); // recordatorio | mora | suspension
      await enviarTemplate(AUDITOR, sid, { "1": nombre }, textoParaTipo(tipoReal, nombre));
      return res.json({ ok: true, job, enviado_a: 'Cosaco (solo prueba)', sid });
    }
    if (job === 'cumpleanos') {
      const r = await fetch(`${GYM_API}/cumpleanos`, { headers: { Authorization: `Bearer ${GYM_TOKEN}` } });
      const data = await r.json();
      const hoy = new Date();
      const lista = (Array.isArray(data) ? data : []).filter(c => {
        if (!c.fecha_nacimiento) return false;
        const f = new Date(c.fecha_nacimiento + 'T12:00:00');
        return f.getDate() === hoy.getDate() && f.getMonth() === hoy.getMonth();
      });
      for (const c of lista) {
        await enviarTemplate(c.telefono, process.env.TEMPLATE_CUMPLEANOS, { "1": c.nombre.split(' ')[0] }, `¡Hola ${c.nombre.split(' ')[0]}! 🎂 Todo el equipo de Hockey Vivo te desea un muy feliz cumpleaños. ¡Que tengas un día increíble! 🏑`);
      }
      return res.json({ ok: true, job, enviados: lista.map(c => c.nombre) });
    }
    if (job === 'informe') {
      const informe = await generarInforme();
      // ?preview=1 → solo devuelve el texto sin mandar WhatsApp (para probar)
      if (req.query.preview === '1') return res.json({ ok: true, preview: informe });
      await enviarTemplate(
        AUDITOR,
        process.env.TEMPLATE_NOTIFICACION_COSACO,
        { "1": informe }, informe
      );
      return res.json({ ok: true, job });
    }
    if (job === 'incentivo' || job === 'seguimiento') {
      // ?preview=1 → diagnóstico: quién califica + si el template está configurado,
      // sin enviar ni marcar nada. Sirve para ver por qué "dejó de mandar".
      if (req.query.preview === '1') {
        if (!GYM_TOKEN) await loginConReintentos(3, 5000);
        let aNotificar = null, enLista = null, errorApi = null;
        try {
          const r1 = await fetch(`${GYM_API}/seguimiento/a-notificar`, { headers: { Authorization: `Bearer ${GYM_TOKEN}` } });
          aNotificar = r1.ok ? await r1.json() : `HTTP ${r1.status}`;
          const r2 = await fetch(`${GYM_API}/seguimiento`, { headers: { Authorization: `Bearer ${GYM_TOKEN}` } });
          enLista = r2.ok ? await r2.json() : `HTTP ${r2.status}`;
        } catch (e) { errorApi = e.message; }
        return res.json({
          ok: true,
          diagnostico: {
            template_configurado: true,
            template_sid: process.env.TEMPLATE_SEGUIMIENTO || 'HX9df9508ac29c10f582f02af1dc266b0b',
            en_la_lista_de_seguimiento: Array.isArray(enLista) ? enLista.length : enLista,
            a_notificar_hoy: aNotificar,
            error_api: errorApi,
            hora_servidor_utc: new Date().toISOString(),
          },
        });
      }
      await enviarSeguimiento();
      return res.json({ ok: true, job });
    }
    // Diagnóstico de conexión con el sistema del gimnasio.
    // /test-jobs?secret=hockeyvivo&job=diag  (opcional &cliente_id=123)
    if (job === 'diag') {
      const out = { gym_api: GYM_API, token_presente: !!GYM_TOKEN, gym_user_set: !!process.env.GYM_USER };
      // 1) Ping raíz
      try {
        const r0 = await fetch(`${GYM_API}/`, { signal: AbortSignal.timeout(20000) });
        out.ping_raiz = { status: r0.status, ok: r0.ok };
      } catch (e) { out.ping_raiz = { error: e.message }; }
      // 2) Login
      try { await loginGimnasio(); out.login = { ok: true, token_len: (GYM_TOKEN || '').length }; }
      catch (e) { out.login = { ok: false, error: e.message }; }
      // 3) GET /clientes/{id}
      const cid = req.query.cliente_id || 1;
      try {
        const r = await fetch(`${GYM_API}/clientes/${cid}`, { headers: { Authorization: `Bearer ${GYM_TOKEN}` }, signal: AbortSignal.timeout(20000) });
        let body = ''; try { body = (await r.text()).slice(0, 300); } catch {}
        out.get_cliente = { cliente_id: cid, status: r.status, ok: r.ok, body };
      } catch (e) { out.get_cliente = { cliente_id: cid, error: e.message }; }
      // 4) Pagos pendientes en la cola (con su cliente_id)
      try {
        const { rows } = await pool.query(`SELECT id, cliente_id, cliente_nombre, monto FROM pagos_pendientes WHERE esperando_confirmacion = true ORDER BY id ASC`);
        out.pendientes = rows;
      } catch (e) { out.pendientes = { error: e.message }; }
      // 5) Config de operadores (para verificar la delegación tras el deploy)
      out.roles = {
        operadores: OPERADORES.length,
        admin_seteado: !!process.env.ADMIN_WHATSAPP,
        confirmador_ult4: String(CONFIRMADOR || '').slice(-4),
        auditor_ult4: String(AUDITOR || '').slice(-4),
      };
      return res.json(out);
    }
    res.status(400).json({ error: `Job desconocido: ${job}` });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/estado', (req, res) => res.json({ ok: true, agente_activo: AGENTE_ACTIVO }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor en puerto ${PORT}`);
  initDB().then(() => restaurarEstados()).catch(err => console.error('Error initDB:', err.message));
  loginConReintentos().catch(() => {});
});
