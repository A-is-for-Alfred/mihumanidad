// voz-media.js — la misma voz en vivo que voz-en-vivo.js (mismo protocolo por WebSocket), pero tocada con un <audio>
// frase por frase en lugar de Web Audio. En iPhone el audio de Web Audio se interrumpe o se calla (modo silencio,
// síntesis de voz, micrófono); un <audio> desbloqueado con un toque sigue sonando. Cada frase suena cuando llegó
// completa, así que entre frases quedan pausas un poco más largas que con voz-en-vivo.js.
//
//   const voz = crearVozMedia();
//   voz.desbloquear(urlDeUnSilencio);          // dentro de un toque
//   const r = await voz.decir(url, frases, { alEmpezarFrase });   // { ok } | { ok:false, error, faltan } | { callada }
//   voz.callar();
// Tramas: 0x00 + uint32 frecuencia | 0x01 + uint16 frase | 0x02 + uint32 bytes + PCM 16 bits | 0x03 fin | 0x04 error.

export function wavDesde(trozos, fs) {
  let n = 0;
  for (const t of trozos) n += t.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const txt = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  txt(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); txt(8, 'WAVE'); txt(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, fs, true); v.setUint32(28, fs * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  txt(36, 'data'); v.setUint32(40, n * 2, true);
  const datos = new Int16Array(buf, 44, n);
  let o = 0;
  for (const t of trozos) { datos.set(t, o); o += t.length; }
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

export function crearVozMedia({ espera = 8000 } = {}) {
  const elemento = document.createElement('audio');
  elemento.preload = 'auto';
  elemento.setAttribute('playsinline', '');
  elemento.setAttribute('x-webkit-airplay', 'deny');
  elemento.disableRemotePlayback = true;
  let actual = null;  // { terminar, cerrar }

  function tocar(url) {
    return new Promise((resolve, reject) => {
      const limpiar = () => { elemento.onended = null; elemento.onerror = null; };
      elemento.onended = () => { limpiar(); resolve(); };
      elemento.onerror = () => { limpiar(); reject(new Error('el teléfono no pudo tocar el audio')); };
      elemento.src = url;
      const p = elemento.play();
      if (p) p.catch((e) => { limpiar(); reject(new Error(`el teléfono no dejó tocar el audio (${e.name})`)); });
    });
  }

  // Dentro de un toque: después, el mismo <audio> puede sonar sin que se toque nada.
  function desbloquear(url) {
    elemento.src = url;
    return elemento.play().catch(() => {});
  }

  // Un sonido corto (el tono antes de escuchar) cuando no hay voz sonando.
  function sonido(url) {
    if (actual) return;
    elemento.onended = null;
    elemento.onerror = null;
    elemento.src = url;
    elemento.play().catch(() => {});
  }

  function callar() {
    if (!actual) return;
    const a = actual;
    actual = null;
    a.cerrar();
    elemento.pause();
    a.terminar({ ok: false, callada: true, faltan: [] });
  }

  async function decir(url, frases, { alEmpezarFrase } = {}) {
    callar();
    if (!frases?.length) return { ok: true };
    let terminar;
    const fin = new Promise((r) => { terminar = r; });
    const ws = new WebSocket(url.replace(/^http/, 'ws'));
    ws.binaryType = 'arraybuffer';
    const esta = { terminar, cerrar: () => { try { ws.close(); } catch { /* ya */ } } };
    actual = esta;

    const listas = [];                  // por frase: url del WAV cuando llegó completa ('' si vino vacía)
    const trozos = frases.map(() => []);
    let fs = 24000, llegando = -1, terminado = false, cerrado = false, error = null;
    let despertar = null;
    const avisar = () => { const d = despertar; despertar = null; d?.(); };
    let vigia = null;
    const vigilar = () => {
      clearTimeout(vigia);
      vigia = setTimeout(() => { error ??= new Error('la voz dejó de llegar'); cerrado = true; esta.cerrar(); avisar(); }, espera);
    };
    vigilar();
    const cerrarFrase = () => {
      if (llegando >= 0 && listas[llegando] === undefined) {
        listas[llegando] = trozos[llegando].length ? wavDesde(trozos[llegando], fs) : '';
        trozos[llegando] = [];
      }
      avisar();
    };
    ws.onmessage = (e) => {
      if (actual !== esta || !(e.data instanceof ArrayBuffer)) return;
      vigilar();
      const t = new Uint8Array(e.data);
      const v = new DataView(e.data);
      if (t[0] === 0) fs = v.getUint32(1, true);
      else if (t[0] === 1) { cerrarFrase(); llegando = v.getUint16(1, true); }
      else if (t[0] === 2 && t.length > 5 && trozos[llegando]) trozos[llegando].push(new Int16Array(e.data.slice(5)));
      else if (t[0] === 3) { cerrarFrase(); terminado = true; cerrado = true; clearTimeout(vigia); avisar(); }
      else if (t[0] === 4) { error ??= new Error(new TextDecoder().decode(t.subarray(3)) || 'error al generar'); cerrado = true; avisar(); }
    };
    ws.onclose = ws.onerror = () => {
      if (!terminado) error ??= new Error(llegando >= 0 ? 'se cortó la conexión' : 'no hubo conexión (apagada, ocupada o sin permiso)');
      cerrado = true;
      clearTimeout(vigia);
      avisar();
    };

    let sonando = 0;  // la próxima frase por tocar
    try {
      while (sonando < frases.length) {
        while (listas[sonando] === undefined && !cerrado) await new Promise((r) => { despertar = r; });
        if (actual !== esta) return fin;
        if (listas[sonando] === undefined) break;  // ya no va a llegar
        const u = listas[sonando];
        if (u) {
          alEmpezarFrase?.(sonando, frases[sonando]);
          try { await Promise.race([tocar(u), fin]); } finally { URL.revokeObjectURL(u); }
          if (actual !== esta) return fin;
        }
        sonando++;
      }
    } catch (e) {
      error ??= e;
    } finally {
      clearTimeout(vigia);
      esta.cerrar();
    }
    for (const u of listas) if (u) URL.revokeObjectURL(u);
    if (actual !== esta) return fin;
    actual = null;
    const resultado = error && sonando < frases.length
      ? { ok: false, error: error.message, faltan: frases.map((_, i) => i).filter((i) => i >= sonando) }
      : { ok: true };
    terminar(resultado);
    return resultado;
  }

  return { decir, callar, desbloquear, sonido, elemento, get sonando() { return Boolean(actual); } };
}
