// Trivia por voz: un narrador lee los escenarios históricos del bot de estudio, escucha la respuesta de Alfredo
// y le da retroalimentación. Voz: la voz local de su PC en vivo (voz-en-vivo.js); si está apagada, la del navegador.
// Oído: el reconocimiento de voz del navegador. Cerebro: el flujo «Trivia por voz» de n8n (Claude prepara el texto
// para el oído y califica). La clave del flujo llega en el enlace (#k=…) y se guarda sólo en este navegador.
import { crearVozEnVivo } from './voz-en-vivo.js';
import { crearVozMedia, wavDesde } from './voz-media.js?v=4';

// En iPhone la voz va por un <audio> frase por frase (Web Audio se interrumpe o se calla ahí). ?media lo fuerza.
const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const USAR_MEDIA = IOS || new URLSearchParams(location.search).has('media');

const SERVICIO = 'https://n8n.srv1091049.hstgr.cloud/webhook/trivia-voz';
const LLAVE = 'trivia-voz-clave';
const PROGRESO = 'trivia-voz-progreso';
const CACHE = 'trivia-voz-prep:v1:';
const $ = (id) => document.getElementById(id);
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- Clave ---------- */

let clave = '';
{
  const m = location.hash.match(/(?:^#|&)k=([0-9a-f]{20,128})/i);
  if (m) {
    clave = m[1];
    try { localStorage.setItem(LLAVE, clave); } catch { /* sin almacenamiento */ }
    history.replaceState(null, '', location.pathname + location.search);  // que la clave no se quede en la barra
  } else {
    try { clave = localStorage.getItem(LLAVE) || ''; } catch { clave = ''; }
  }
}

async function pedir(cuerpo, { limite = 30000 } = {}) {
  const control = new AbortController();
  const t = setTimeout(() => control.abort(), limite);
  try {
    const r = await fetch(SERVICIO, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Clave': clave },
      body: JSON.stringify(cuerpo),
      signal: control.signal,
      credentials: 'omit',
      cache: 'no-store',
    });
    if (r.status === 401 || r.status === 403) throw Object.assign(new Error('clave'), { clave: true });
    return await r.json().catch(() => ({ ok: false, motivo: `respuesta ${r.status}` }));
  } finally {
    clearTimeout(t);
  }
}

/* ---------- Pantallas ---------- */

function mostrar(id) {
  for (const s of document.querySelectorAll('.pantalla')) s.hidden = s.id !== id;
  window.scrollTo(0, 0);
}

const juego = {
  preguntas: [],
  modo: 'opciones',
  i: 0,
  aciertos: 0,
  parciales: 0,
  respondidas: 0,
  historial: [],      // { id, veredicto }
  contestada: false,  // la pregunta actual ya se calificó
  pausado: false,
  turno: 0,           // cambia para cancelar el turno en curso
  pendiente: null,    // respuesta de un botón que llegó mientras narraba
  entregar: null,     // entrega una respuesta escrita o tocada mientras escucha
};

const enPalabras = (n) => {
  const u = ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce', 'trece',
    'catorce', 'quince', 'dieciséis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinte', 'veintiuno', 'veintidós', 'veintitrés',
    'veinticuatro', 'veinticinco', 'veintiséis', 'veintisiete', 'veintiocho', 'veintinueve'];
  const d = { 3: 'treinta', 4: 'cuarenta', 5: 'cincuenta', 6: 'sesenta', 7: 'setenta', 8: 'ochenta', 9: 'noventa' };
  if (n < 30) return u[n];
  const dec = Math.floor(n / 10), uni = n % 10;
  return uni ? `${d[dec]} y ${u[uni]}` : d[dec];
};
const numeroEscenario = (p) => Number(String(p.escenario).replace(/\D/g, '')) || 0;

function guardarProgreso() {
  try {
    localStorage.setItem(PROGRESO, JSON.stringify({
      modo: juego.modo, i: juego.i, aciertos: juego.aciertos, parciales: juego.parciales,
      respondidas: juego.respondidas, historial: juego.historial, contestada: juego.contestada,
    }));
  } catch { /* sin almacenamiento */ }
}
function leerProgreso() {
  try { return JSON.parse(localStorage.getItem(PROGRESO) || 'null'); } catch { return null; }
}

/* ---------- Entrar e inicio ---------- */

async function cargar() {
  if (!clave) { mostrar('entrar'); return; }
  mostrar('inicio');
  $('empezar').disabled = true;
  $('empezar').textContent = 'Cargando preguntas…';
  $('inicio-aviso').textContent = '';
  try {
    const d = await pedir({ accion: 'lista' });
    if (!d.ok || !Array.isArray(d.preguntas) || !d.preguntas.length) throw new Error(d.motivo || 'no llegaron preguntas');
    juego.preguntas = d.preguntas;
    pintarInicio();
  } catch (e) {
    if (e.clave) {
      try { localStorage.removeItem(LLAVE); } catch { /* nada */ }
      clave = '';
      mostrar('entrar');
      $('entrar-aviso').textContent = 'Esa clave no sirve.';
      return;
    }
    $('empezar').textContent = 'Reintentar';
    $('empezar').disabled = false;
    $('empezar').dataset.reintentar = '1';
    $('inicio-aviso').textContent = `No pude traer las preguntas (${e.name === 'AbortError' ? 'tardó demasiado' : e.message}).`;
  }
}

function pintarInicio() {
  const qs = juego.preguntas;
  $('total-preguntas').textContent = `· ${qs.length} preguntas`;
  const sel = $('desde');
  sel.textContent = '';
  const previo = leerProgreso();
  if (previo && previo.i > 0 && previo.i < qs.length) {
    const p = qs[previo.i];
    const op = new Option(`Donde me quedé: ${p.escenario}, paso ${p.paso} (${previo.aciertos} de ${previo.respondidas} bien)`, `continuar`);
    sel.add(op);
    const radio = document.querySelector(`input[name="modo"][value="${previo.modo}"]`);
    if (radio) radio.checked = true;
  }
  qs.forEach((p, i) => {
    if (p.paso !== 1 && i !== 0) return;
    const inicio = p.pregunta.replace(/\s+/g, ' ').slice(0, 70).replace(/\s\S*$/, '');
    sel.add(new Option(`${p.escenario} · ${inicio}…`, String(i)));
  });
  $('empezar').disabled = false;
  $('empezar').textContent = 'Empezar';
  delete $('empezar').dataset.reintentar;
}

$('f-entrar').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const v = $('clave').value.trim();
  if (!v) return;
  clave = v;
  try { localStorage.setItem(LLAVE, clave); } catch { /* nada */ }
  $('entrar-aviso').textContent = '';
  cargar();
});

/* ---------- Voz ---------- */

let ctx = null;
let voz = null;
let reintentarLocalDesde = 0;  // si la PC está apagada u ocupada, se vuelve a intentar al minuto
let narracion = 0;
let cortarNavegador = null;
let vozEspanol = null;

let vozMedia = null;
function crearAudio() {
  if (ctx) return;
  const Contexto = window.AudioContext || window.webkitAudioContext;
  ctx = new Contexto();
  if (USAR_MEDIA) { vozMedia = crearVozMedia(); voz = vozMedia; }
  else voz = crearVozEnVivo({ contexto: ctx });
}
function sesionDeAudio(tipo) {
  try { if (navigator.audioSession) navigator.audioSession.type = tipo; } catch { /* Safari < 16.4 */ }
}

// En iPhone, el audio de la página (Web Audio) se calla si el teléfono está en silencio. Un <audio> que toca silencio
// en bucle, arrancado con un toque, pone al teléfono en modo de reproducción y desde ahí la voz sí se oye.
let silencio = null;
function wavSilencio(segundos = 1, fs = 8000) {
  const n = Math.round(segundos * fs);
  const v = new DataView(new ArrayBuffer(44 + n * 2));
  const txt = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  txt(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); txt(8, 'WAVE'); txt(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, fs, true); v.setUint32(28, fs * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  txt(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([v.buffer], { type: 'audio/wav' }));
}
function mantenerSonido() {
  if (!silencio) {
    silencio = document.createElement('audio');
    silencio.src = wavSilencio();
    silencio.loop = true;
    silencio.preload = 'auto';
    silencio.setAttribute('playsinline', '');
    silencio.setAttribute('x-webkit-airplay', 'deny');
    silencio.disableRemotePlayback = true;
  }
  silencio.play().catch(() => {});
}
function soltarSonido() { silencio?.pause(); }
// Tras usar el micrófono, iPhone puede dejar el audio suspendido o «interrumpido»: se reanuda antes de hablar.
async function audioListo() {
  if (!ctx) return false;
  if (ctx.state !== 'running') { try { await ctx.resume(); } catch { /* sigue igual */ } }
  return ctx.state === 'running';
}
function elegirVoz() {
  const voces = window.speechSynthesis?.getVoices() ?? [];
  vozEspanol = voces.find((v) => /es[-_]MX/i.test(v.lang)) || voces.find((v) => /^es/i.test(v.lang)) || null;
}
if (window.speechSynthesis) {
  elegirVoz();
  speechSynthesis.addEventListener?.('voiceschanged', elegirVoz);
}
function pintarVoz(tipo) {
  const p = $('voz-estado');
  p.dataset.voz = tipo;
  p.textContent = tipo === 'local' ? 'voz local' : 'voz del navegador';
  p.title = tipo === 'local' ? 'La voz sale de la PC (voz local en vivo)' : 'La voz local no respondió: habla el navegador';
}

function hablarNavegador(texto) {
  return new Promise((resolve) => {
    if (!window.speechSynthesis) { resolve(); return; }
    const u = new SpeechSynthesisUtterance(texto);
    u.lang = vozEspanol?.lang || 'es-MX';
    if (vozEspanol) u.voice = vozEspanol;
    let listo = false;
    const fin = () => { if (listo) return; listo = true; clearTimeout(t); cortarNavegador = null; resolve(); };
    const t = setTimeout(fin, 3000 + texto.length * 110);  // algunos navegadores no avisan que terminaron
    u.onend = fin;
    u.onerror = fin;
    cortarNavegador = () => { speechSynthesis.cancel(); fin(); };
    speechSynthesis.speak(u);
  });
}

async function firmar(frases) {
  try {
    const d = await pedir({ accion: 'firmar', frases }, { limite: 8000 });
    if (!d.url) reintentarLocalDesde = Date.now() + 60000;
    return d.url || null;
  } catch {
    return null;
  }
}

// Pedazos de hasta 14 frases y 900 letras: lo más que firma la voz en vivo de una vez.
function pedazos(frases) {
  const grupos = [];
  let actual = [], letras = 0;
  for (const f of frases) {
    if (actual.length && (actual.length >= 14 || letras + f.length > 900)) { grupos.push(actual); actual = []; letras = 0; }
    actual.push(f);
    letras += f.length;
  }
  if (actual.length) grupos.push(actual);
  return grupos;
}

function callarVoz() {
  narracion++;
  voz?.callar();
  cortarNavegador?.();
  window.speechSynthesis?.cancel();
}

// Dice las frases en orden. Con la voz local si se puede; lo que falle, con la del navegador.
async function narrar(frases, { alFrase, soloNavegador = false } = {}) {
  const mia = ++narracion;
  const grupos = pedazos(frases.filter(Boolean));
  const audioCorre = USAR_MEDIA || await audioListo();  // con Web Audio parado, la voz local no se oiría
  if (mia !== narracion) return { callada: true };
  const usarLocal = () => audioCorre && !soloNavegador && voz && Date.now() >= reintentarLocalDesde;
  let base = 0;
  let firma = grupos.length && usarLocal() ? firmar(grupos[0]) : null;
  for (let g = 0; g < grupos.length; g++) {
    const grupo = grupos[g];
    const url = firma ? await firma : null;
    if (mia !== narracion) return { callada: true };
    let faltan = grupo.map((_, k) => k);
    if (url) {
      pintarVoz('local');
      // Mientras suena este pedazo se firma el siguiente (la firma vence a los 3 min; un pedazo dura menos de uno).
      firma = g + 1 < grupos.length ? firmar(grupos[g + 1]) : null;
      const r = await voz.decir(url, grupo, { alEmpezarFrase: (k) => alFrase?.(base + k) });
      if (r.callada || mia !== narracion) return { callada: true };
      if (r.ok) faltan = [];
      else {
        faltan = r.faltan;
        reintentarLocalDesde = Date.now() + 30000;
        console.warn('voz local:', r.error);
        if ($('estado').dataset.estado === 'narrando') $('oido').textContent = `La voz local falló (${r.error}); sigue la voz del teléfono.`;
      }
    } else {
      firma = null;
    }
    if (faltan.length) {
      pintarVoz('navegador');
      for (const k of faltan) {
        if (mia !== narracion) return { callada: true };
        alFrase?.(base + k);
        await hablarNavegador(grupo[k]);
      }
      if (g + 1 < grupos.length && usarLocal()) firma = firmar(grupos[g + 1]);
    }
    base += grupo.length;
  }
  return { callada: mia !== narracion };
}

// El tono antes de escuchar: 740 y luego 988 Hz, un cuarto de segundo.
let urlTono = null;
function wavTono() {
  const fs = 24000, n = Math.round(fs * 0.25), m = new Int16Array(n);
  for (let k = 0; k < n; k++) {
    const t = k / fs, f = t < 0.09 ? 740 : 988;
    const env = Math.min(1, t / 0.02) * Math.max(0, 1 - Math.max(0, t - 0.05) / 0.17);
    m[k] = Math.round(Math.sin(2 * Math.PI * f * t) * env * 0.25 * 32767);
  }
  return wavDesde([m], fs);
}
function tono() {
  if (vozMedia) { urlTono ??= wavTono(); vozMedia.sonido(urlTono); return; }
  if (!ctx) return;
  const t = ctx.currentTime;
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.frequency.setValueAtTime(740, t);
  o.frequency.setValueAtTime(988, t + 0.09);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.12, t + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
  o.connect(g).connect(ctx.destination);
  o.start(t);
  o.stop(t + 0.25);
}

/* ---------- Oído ---------- */

const Reconocimiento = window.SpeechRecognition || window.webkitSpeechRecognition;
const ANDROID = /Android/i.test(navigator.userAgent);
let escucha = null;
let sinMicrofono = false;  // el navegador negó el micrófono: se contesta tocando o escribiendo

function escuchar({ silencio = 1500, sinVoz = 12000 } = {}) {
  return new Promise((resolve) => {
    if (!Reconocimiento) { resolve({ texto: '', error: 'sin-reconocimiento' }); return; }
    sesionDeAudio('play-and-record');
    const r = new Reconocimiento();
    r.lang = 'es-MX';
    r.interimResults = true;
    r.continuous = !ANDROID;  // en Android el modo continuo repite frases; ahí termina en la primera pausa
    r.maxAlternatives = 1;
    let texto = '', error = '', terminado = false, oyo = false, tSilencio = null;
    const parar = () => { try { r.stop(); } catch { /* ya */ } };
    const tSinVoz = setTimeout(() => { if (!oyo) parar(); }, sinVoz);
    const acabar = () => {
      if (terminado) return;
      terminado = true;
      clearTimeout(tSinVoz);
      clearTimeout(tSilencio);
      if (escucha?.r === r) escucha = null;
      sesionDeAudio('playback');
      if (silencio?.paused && juegoEnCurso()) silencio.play().catch(() => {});  // el micrófono pudo pausarlo
      resolve({ texto: texto.replace(/\s+/g, ' ').trim(), error });
    };
    r.onresult = (e) => {
      oyo = true;
      let t = '';
      for (let i = 0; i < e.results.length; i++) t += `${e.results[i][0].transcript} `;
      texto = t;
      $('oido').textContent = t.trim();
      clearTimeout(tSilencio);
      tSilencio = setTimeout(parar, silencio);
    };
    r.onerror = (e) => { error = e.error; };
    r.onend = acabar;
    escucha = { r, parar, abortar: () => { try { r.abort(); } catch { /* ya */ } texto = ''; acabar(); } };
    try { r.start(); } catch { error = 'no-arranco'; acabar(); }
  });
}

/* ---------- Estado en pantalla ---------- */

const juegoEnCurso = () => !$('juego').hidden;

function ponerEstado(estado, titulo, oido) {
  $('estado').dataset.estado = estado;
  $('estado-titulo').textContent = titulo ?? '';
  if (oido !== undefined) $('oido').textContent = oido;
  let etiqueta = 'Contestar con voz';
  if (estado === 'escuchando') etiqueta = 'Ya terminé';
  else if (estado === 'pausa') etiqueta = 'Seguir';
  else if (estado === 'narrando') etiqueta = juego.leyendo ? 'Contestar ya' : 'Saltar';
  $('b-hablar-texto').textContent = etiqueta;
  // Sin oído se contesta tocando o escribiendo; mientras Claude piensa no hay nada que hacer con este botón.
  $('b-hablar').disabled = estado === 'pensando' || estado === 'espera'
    || (estado === 'escuchando' && (sinMicrofono || !Reconocimiento));
  $('b-pausa').textContent = juego.pausado ? 'Seguir' : 'Pausa';
}

function pintarPregunta(p) {
  const n = juego.i + 1;
  $('donde').textContent = `${p.escenario} · paso ${p.paso} · ${n} de ${juego.preguntas.length}`;
  pintarMarcador();
  $('pregunta').textContent = p.pregunta;
  const ol = $('opciones');
  ol.textContent = '';
  for (const o of p.opciones) {
    const li = document.createElement('li');
    li.dataset.k = o.k;
    const b = document.createElement('button');
    b.type = 'button';
    const letra = document.createElement('span');
    letra.className = 'letra';
    letra.textContent = o.k;
    const t = document.createElement('span');
    t.textContent = o.t;
    b.append(letra, t);
    b.addEventListener('click', () => responderCon(`Elijo la opción ${o.k}: ${o.t}`));
    li.append(b);
    ol.append(li);
  }
  ol.hidden = juego.modo === 'libre';
  $('retro').hidden = true;
  $('escrito').value = '';
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function pintarMarcador() {
  const extra = juego.parciales ? `, ${juego.parciales} casi` : '';
  $('marcador').textContent = juego.respondidas
    ? `${juego.aciertos} de ${juego.respondidas} bien${extra} · modo ${juego.modo === 'libre' ? 'libre' : 'con opciones'}`
    : `modo ${juego.modo === 'libre' ? 'libre' : 'con opciones'}`;
}

function resaltarOpcion(k) {
  document.querySelectorAll('#opciones li').forEach((li, j) => li.classList.toggle('leyendo', j === k));
}

const ETIQUETAS = { correcta: 'Correcto', parcial: 'Casi', incorrecta: 'No', sin_respuesta: 'Sin respuesta', aclarar: 'No te entendí' };

function mostrarRetro(p, c) {
  $('retro').hidden = false;
  $('retro').dataset.veredicto = c.veredicto;
  $('retro-veredicto').textContent = ETIQUETAS[c.veredicto] ?? c.veredicto;
  $('retro-texto').textContent = c.retro_texto || c.retro_voz.join(' ');
  requestAnimationFrame(() => $('retro').scrollIntoView({ block: 'center', behavior: 'smooth' }));
  if (c.veredicto === 'aclarar') return;
  const ol = $('opciones');
  ol.hidden = false;
  ol.querySelectorAll('li').forEach((li) => {
    li.classList.remove('leyendo');
    li.classList.toggle('correcta', li.dataset.k === p.correcta);
    li.classList.toggle('equivocada', li.dataset.k === c.eleccion && c.eleccion !== p.correcta);
    li.querySelector('button').disabled = true;
  });
}

/* ---------- Preparar y calificar (n8n + Claude) ---------- */

const preparaciones = new Map();
function huella(p) {
  const s = p.pregunta + JSON.stringify(p.opciones);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
function preparada(p) {
  if (!p) return Promise.resolve(null);
  if (preparaciones.has(p.id)) return preparaciones.get(p.id);
  const llave = `${CACHE}${p.id}:${huella(p)}`;
  let guardada = null;
  try { guardada = JSON.parse(localStorage.getItem(llave) || 'null'); } catch { guardada = null; }
  const promesa = guardada
    ? Promise.resolve(guardada)
    : pedir({ accion: 'preparar', id: p.id }, { limite: 45000 }).then((d) => {
      if (!d.ok) throw new Error(d.motivo || 'no se pudo preparar');
      const v = { pregunta_voz: d.pregunta_voz, opciones_voz: d.opciones_voz };
      try { localStorage.setItem(llave, JSON.stringify(v)); } catch { /* sin espacio */ }
      return v;
    }).catch((e) => {
      console.warn('preparar', p.id, e);
      preparaciones.delete(p.id);
      return null;
    });
  preparaciones.set(p.id, promesa);
  return promesa;
}

const oraciones = (texto) => String(texto).match(/[^.?!]+[.?!]*/g)?.map((s) => s.trim()).filter(Boolean) ?? [];

// Si n8n o Claude fallan: en modo opciones se reconoce la letra aquí mismo y se lee la explicación del banco.
function calificarLocal(p, texto) {
  const t = texto.toLowerCase();
  const LETRAS = { a: 'a', b: 'b', be: 'b', ve: 'b', c: 'c', ce: 'c', se: 'c', d: 'd', de: 'd' };
  const m = t.match(/(?:^|\b(?:la|inciso|opci[oó]n|letra)\s+)(a|b|be|ve|c|ce|se|d|de)\b/);
  const eleccion = juego.modo === 'opciones' && m ? LETRAS[m[1]] : 'ninguna';
  const correcta = p.opciones.find((o) => o.k === p.correcta);
  let veredicto = 'sin_respuesta';
  if (juego.modo === 'opciones' && eleccion !== 'ninguna') veredicto = eleccion === p.correcta ? 'correcta' : 'incorrecta';
  const inicio = veredicto === 'correcta' ? 'Correcto.' : juego.modo === 'libre' ? 'No pude calificarte esta vez.' : 'No.';
  const retro = `${inicio} La respuesta es la ${p.correcta}: ${correcta?.t ?? ''}. ${p.explicacion ?? ''}`.trim();
  return { ok: true, local: true, eleccion, veredicto, correcta: p.correcta, retro_texto: retro, retro_voz: oraciones(retro) };
}

async function calificar(p, texto) {
  try {
    const d = await pedir({ accion: 'calificar', id: p.id, modo: juego.modo, respuesta: texto }, { limite: 45000 });
    if (d.ok && Array.isArray(d.retro_voz)) return d;
    throw new Error(d.motivo || 'sin calificación');
  } catch (e) {
    console.warn('calificar', e);
    return calificarLocal(p, texto);
  }
}

/* ---------- El turno de cada pregunta ---------- */

function comando(texto) {
  const t = texto.toLowerCase().replace(/[¿?¡!.,]/g, ' ').replace(/\s+/g, ' ').trim();
  const corto = t.split(' ').length <= 6;
  if (!corto) return null;
  if (/\b(repite|rep[ií]tela|rep[ií]temela|rep[ií]tamela|otra vez|de nuevo|no (te )?escuch[eé]|no o[ií]|no entend[ií] la pregunta)\b/.test(t)) {
    return /\bopciones\b/.test(t) ? 'opciones' : 'repetir';
  }
  if (/\b(las opciones|cu[aá]les son las opciones)\b/.test(t)) return 'opciones';
  if (/^(pausa|alto|espera|detente|para)$/.test(t)) return 'pausa';
  return null;
}

function pedirRespuesta() {
  if (juego.pendiente) {
    const texto = juego.pendiente;
    juego.pendiente = null;
    return Promise.resolve({ texto, origen: 'boton' });
  }
  return new Promise((resolve) => {
    let listo = false;
    const fin = (r) => { if (listo) return; listo = true; juego.entregar = null; juego.alTocarVoz = null; resolve(r); };
    juego.entregar = (texto) => { escucha?.abortar(); fin({ texto, origen: 'manual' }); };
    const sinOido = () => ponerEstado('escuchando',
      juego.modo === 'opciones' ? 'Toca una opción o escribe tu respuesta' : 'Escribe tu respuesta',
      sinMicrofono ? 'El navegador no me deja usar el micrófono.' : 'Este navegador no reconoce voz. En iPhone, abre la página en Safari.');
    // iPhone sólo abre el micrófono dentro de un toque: el botón lo arranca ahí mismo.
    const esperarToque = (aviso = '') => {
      juego.alTocarVoz = () => { juego.alTocarVoz = null; atender(empezarEscucha(true)); };
      ponerEstado('toque', 'Toca “Contestar con voz” y habla', aviso);
    };
    const atender = (promesa) => promesa.then((r) => {
      if (listo) return;
      if (r.error === 'audio-capture' || (NEGADO.includes(r.error) && r.desdeToque)) { sinMicrofono = true; sinOido(); return; }
      const rapida = !r.texto && r.ms < 800 && r.error !== 'no-speech';  // ni siquiera llegó a escuchar
      if (!r.desdeToque && (NEGADO.includes(r.error) || rapida)) { pedirToque = true; esperarToque(); return; }
      if (r.desdeToque && rapida) { esperarToque(`No pude abrir el micrófono${r.error ? ` (${r.error})` : ''}. Toca otra vez.`); return; }
      fin(r);
    });
    if (juego.adelantada) { const p = juego.adelantada; juego.adelantada = null; atender(p); return; }
    if (!Reconocimiento || sinMicrofono) { sinOido(); return; }  // sólo llega por juego.entregar
    if (pedirToque) { esperarToque(); return; }
    atender(empezarEscucha(false));
  });
}

const NEGADO = ['not-allowed', 'service-not-allowed'];
let pedirToque = false;  // este navegador sólo escucha si se toca el botón (iPhone)

function empezarEscucha(desdeToque) {
  ponerEstado('escuchando', 'Te escucho: habla ahora', '');
  tono();
  const t0 = performance.now();
  return escuchar({ silencio: juego.modo === 'libre' ? 2600 : 1500 })
    .then((r) => ({ ...r, origen: 'voz', desdeToque, ms: performance.now() - t0 }));
}

function responderCon(texto) {
  if (!texto) return;
  if (juego.entregar) { juego.entregar(texto); return; }
  if (juego.pausado && !juego.contestada) { juego.pausado = false; juego.pendiente = texto; turno({ leer: null }); return; }
  if ($('estado').dataset.estado === 'narrando' && !juego.contestada) { juego.pendiente = texto; callarVoz(); }
}

async function turno({ leer = 'todo' } = {}) {
  const mio = ++juego.turno;
  juego.pausado = false;
  if (leer) juego.pendiente = null;  // sin lectura, la respuesta escrita en pausa ya espera en juego.pendiente
  const p = juego.preguntas[juego.i];
  if (!p) { terminar(); return; }
  pintarPregunta(p);
  ponerEstado('pensando', 'Preparando la pregunta…', '');
  const prep = await preparada(p);
  if (mio !== juego.turno) return;
  preparada(juego.preguntas[juego.i + 1]);  // la siguiente se prepara mientras contestas esta

  let silencios = 0, aclaraciones = 0;
  while (mio === juego.turno) {
    if (leer) {
      juego.leyendo = true;  // mientras lee la pregunta, el botón del micrófono contesta sin esperar
      ponerEstado('narrando', 'Narrando…', '');
      if (prep) {
        const conOpciones = juego.modo === 'opciones';
        const frases = leer === 'opciones' ? prep.opciones_voz : [...prep.pregunta_voz, ...(conOpciones ? prep.opciones_voz : [])];
        const desde = leer === 'opciones' ? 0 : prep.pregunta_voz.length;
        await narrar(frases, { alFrase: (k) => resaltarOpcion(conOpciones && k >= desde ? k - desde : -1) });
      } else {
        const frases = leer === 'opciones' ? [] : oraciones(p.pregunta);
        if (juego.modo === 'opciones') frases.push(...p.opciones.map((o) => `Opción ${o.k}: ${o.t}.`));
        await narrar(frases, { soloNavegador: true });
      }
      juego.leyendo = false;
      resaltarOpcion(-1);
      if (mio !== juego.turno) return;
      leer = null;
    }

    const r = await pedirRespuesta();
    if (mio !== juego.turno) return;
    if (!r.texto) {
      if (++silencios === 1) {
        ponerEstado('narrando', 'Narrando…', '');
        await narrar(['¿Sigues ahí? Te escucho.']);
        if (mio !== juego.turno) return;
        continue;
      }
      pausar('No te escuché. Toca Seguir cuando quieras.');
      return;
    }
    const cmd = r.origen === 'voz' ? comando(r.texto) : null;
    if (cmd === 'repetir') { leer = 'todo'; continue; }
    if (cmd === 'opciones') { leer = juego.modo === 'opciones' ? 'opciones' : 'todo'; continue; }
    if (cmd === 'pausa') { pausar(); return; }

    ponerEstado('pensando', 'Revisando tu respuesta…', r.texto);
    const c = await calificar(p, r.texto);
    if (mio !== juego.turno) return;
    mostrarRetro(p, c);
    if (c.veredicto === 'aclarar' && aclaraciones < 2) {
      aclaraciones++;
      ponerEstado('narrando', 'Narrando…');
      await narrar(c.retro_voz, { soloNavegador: Boolean(c.local) });
      if (mio !== juego.turno) return;
      continue;
    }
    registrar(p, c);
    ponerEstado('narrando', 'Narrando…');
    await narrar(c.retro_voz, { soloNavegador: Boolean(c.local) });
    if (mio !== juego.turno) return;
    break;
  }

  ponerEstado('espera', 'Sigue la próxima…');
  await espera(1400);
  if (mio !== juego.turno || juego.pausado) return;
  avanzar();
}

function registrar(p, c) {
  if (juego.contestada) return;
  juego.contestada = true;
  juego.respondidas++;
  if (c.veredicto === 'correcta') juego.aciertos++;
  if (c.veredicto === 'parcial') juego.parciales++;
  juego.historial.push({ id: p.id, veredicto: c.veredicto });
  pintarMarcador();
  guardarProgreso();
}

function avanzar() {
  juego.i++;
  juego.contestada = false;
  guardarProgreso();
  if (juego.i >= juego.preguntas.length) { terminar(); return; }
  const p = juego.preguntas[juego.i];
  // Al empezar un escenario nuevo el narrador lo anuncia.
  if (p.paso === 1) {
    pintarPregunta(p);
    ponerEstado('narrando', 'Narrando…', '');
    const mio = ++juego.turno;
    narrar([`Escenario ${enPalabras(numeroEscenario(p))}.`]).then(() => { if (mio === juego.turno && !juego.pausado) turno(); });
    return;
  }
  turno();
}

function pausar(mensaje) {
  juego.turno++;
  juego.pausado = true;
  juego.entregar = null;
  juego.alTocarVoz = null;
  juego.adelantada = null;
  escucha?.abortar();
  callarVoz();
  ponerEstado('pausa', 'En pausa', mensaje ?? 'Toca Seguir cuando quieras.');
}

function seguir() {
  if (!juego.pausado) return;
  juego.pausado = false;
  if (juego.contestada) avanzar();
  else turno();
}

function terminar() {
  juego.turno++;
  callarVoz();
  soltarSonido();
  mostrar('final');
  const extra = juego.parciales ? `, ${juego.parciales} casi` : '';
  $('final-resumen').textContent = `${juego.aciertos} de ${juego.respondidas} bien${extra}.`;
  const ul = $('final-fallas');
  ul.textContent = '';
  for (const h of juego.historial.filter((x) => x.veredicto !== 'correcta')) {
    const p = juego.preguntas.find((q) => q.id === h.id);
    if (!p) continue;
    const li = document.createElement('li');
    const b = document.createElement('b');
    b.textContent = `${p.escenario}, paso ${p.paso}: `;
    li.append(b, `${p.opciones.find((o) => o.k === p.correcta)?.t ?? ''}.`);
    ul.append(li);
  }
  try { localStorage.removeItem(PROGRESO); } catch { /* nada */ }
  narrar([`Terminaste. ${juego.aciertos === 1 ? 'Una respuesta bien' : `${enPalabras(Math.min(juego.aciertos, 99))} respuestas bien`} de ${enPalabras(Math.min(juego.respondidas, 99))}.`]);
}

/* ---------- Botones ---------- */

$('empezar').addEventListener('click', async () => {
  if ($('empezar').dataset.reintentar) { cargar(); return; }
  sesionDeAudio('playback');
  crearAudio();                                             // dentro del toque: desbloquea el sonido…
  if (vozMedia) vozMedia.desbloquear(wavSilencio(0.2));     // el <audio> de la voz queda listo para sonar solo
  else mantenerSonido();                                    // en iPhone suena aunque esté en silencio
  if (ctx.state === 'suspended') ctx.resume();
  tono();                                                   // si no se oye este tono, el teléfono no está dando sonido
  if (window.speechSynthesis) speechSynthesis.speak(new SpeechSynthesisUtterance(''));  // …y la voz del navegador en iOS
  navigator.wakeLock?.request('screen').catch(() => {});
  juego.modo = document.querySelector('input[name="modo"]:checked')?.value === 'libre' ? 'libre' : 'opciones';
  const desde = $('desde').value;
  const previo = leerProgreso();
  if (desde === 'continuar' && previo) {
    Object.assign(juego, { i: previo.i, aciertos: previo.aciertos, parciales: previo.parciales ?? 0,
      respondidas: previo.respondidas, historial: previo.historial ?? [], contestada: Boolean(previo.contestada) });
  } else {
    Object.assign(juego, { i: Number(desde) || 0, aciertos: 0, parciales: 0, respondidas: 0, historial: [], contestada: false });
  }
  guardarProgreso();
  mostrar('juego');
  pintarVoz(Date.now() >= reintentarLocalDesde ? 'local' : 'navegador');
  const p = juego.preguntas[juego.i];
  pintarPregunta(p);
  ponerEstado('narrando', 'Narrando…', '');
  const mio = ++juego.turno;
  preparada(p);
  const modoDicho = juego.modo === 'libre' ? 'Modo libre: contéstame con tus palabras.' : 'Modo con opciones: elige la a, la be, la ce o la de.';
  // Frases cortas: en iPhone cada frase suena hasta que llegó completa, y la primera tarda menos en llegar.
  await narrar(['Vamos con los escenarios históricos.', modoDicho, `Escenario ${enPalabras(numeroEscenario(p))}.`]);
  if (mio === juego.turno && !juego.pausado) {
    if (juego.contestada) avanzar();
    else turno();
  }
});

$('b-hablar').addEventListener('click', () => {
  const estado = $('estado').dataset.estado;
  if (estado === 'pausa') { seguir(); return; }
  if (estado === 'escuchando') { escucha?.parar(); return; }
  if (estado === 'toque') { juego.alTocarVoz?.(); return; }
  if (estado === 'narrando') {
    // El micrófono arranca aquí, dentro del toque, porque iPhone no lo abre de otra forma.
    if (juego.leyendo && Reconocimiento && !sinMicrofono) juego.adelantada = empezarEscucha(true);
    callarVoz();  // se salta la lectura, o la retroalimentación
  }
});
$('b-repetir').addEventListener('click', () => {
  juego.entregar = null;
  juego.alTocarVoz = null;
  juego.adelantada = null;
  callarVoz();
  escucha?.abortar();
  turno({ leer: 'todo' });
});
$('b-nose').addEventListener('click', () => responderCon('No sé.'));
$('b-pausa').addEventListener('click', () => { if (juego.pausado) seguir(); else pausar(); });
$('b-siguiente').addEventListener('click', () => {
  juego.turno++;
  juego.entregar = null;
  juego.alTocarVoz = null;
  juego.adelantada = null;
  escucha?.abortar();
  callarVoz();
  juego.pausado = false;
  avanzar();
});
$('f-escribir').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const t = $('escrito').value.trim();
  if (!t) return;
  $('escrito').value = '';
  if (juego.pausado) { juego.pausado = false; juego.pendiente = t; turno({ leer: null }); return; }
  responderCon(t);
});
$('salir').addEventListener('click', () => {
  juego.turno++;
  juego.entregar = null;
  juego.adelantada = null;
  escucha?.abortar();
  callarVoz();
  soltarSonido();
  mostrar('inicio');
  pintarInicio();
});
$('otra-vez').addEventListener('click', () => { mostrar('inicio'); pintarInicio(); });

cargar();
