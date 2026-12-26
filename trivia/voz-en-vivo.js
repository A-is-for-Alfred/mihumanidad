// voz-en-vivo.js — la voz local de Alfredo (VoxCPM2 en su PC) dentro de cualquier página, mientras se genera.
//
//   import { crearVozEnVivo } from './voz-en-vivo.js';
//   const ctx = new AudioContext();                       // créalo dentro de un toque o clic (iOS lo exige)
//   const voz = crearVozEnVivo({ contexto: ctx });         // destino opcional: un AnalyserNode para animar algo
//   const r = await voz.decir(url, ['Hola.', 'Segunda frase.'], { alEmpezarFrase: (i, texto) => subtitulo(texto) });
//   if (!r.ok && !r.callada) otraVoz(r.faltan);            // la PC falló o está ocupada: di lo que faltó con otra voz
//   voz.callar();                                         // interrumpir
//
// `url` es la dirección firmada (wss://…/voz?t=…) que da el flujo «Voz en vivo · firmar» de n8n para ESAS frases;
// vence en 3 minutos. Las frases son las mismas que se firmaron (se usan para medir y para los subtítulos).
// Protocolo (una trama por mensaje del WebSocket): 0x00 + uint32 frecuencia | 0x01 + uint16 número de frase |
// 0x02 + uint32 bytes + PCM 16 bits mono | 0x03 fin | 0x04 + uint16 largo + error.
// La PC genera a ~0.8× el tiempo real, así que la espera se reparte entre frases (suena a pausa natural): cada frase
// empieza cuando ya llegó lo suficiente de ella para no cortarse, según su largo y la velocidad medida.
// Origen de la página: tiene que estar en voz-local/origenes.json (los WebSocket no pasan por CORS).

export function crearVozEnVivo({
  contexto,
  destino = contexto?.destination,
  letrasPorSegundo = 14,   // ritmo de la voz elegida (modo continuación)
  colchon = 0.6,           // segundos mínimos de una frase antes de empezarla
  espera = 8000,           // milisegundos sin recibir nada antes de darla por perdida
} = {}) {
  if (!contexto) throw new Error('crearVozEnVivo necesita { contexto: AudioContext }');
  let actual = null;  // la reproducción en curso: { control, nodos, temporizadores, terminar }

  function callar() {
    if (!actual) return;
    const a = actual;
    actual = null;
    a.control.abort();
    for (const n of a.nodos) { n.onended = null; try { n.stop(); } catch { /* ya terminó */ } }
    for (const t of a.temporizadores) clearTimeout(t);
    a.terminar({ ok: false, callada: true, faltan: [] });
  }

  async function decir(url, frases, { alEmpezarFrase } = {}) {
    callar();
    if (!frases?.length) return { ok: true };
    if (contexto.state === 'suspended') await contexto.resume();
    const control = new AbortController();
    let terminar;
    const fin = new Promise((r) => { terminar = r; });
    const esta = { control, nodos: [], temporizadores: [], terminar };
    actual = esta;

    const porFrase = frases.map(() => ({ trozos: [], recibido: 0, completa: false }));
    let frecuencia = 24000, llegando = -1, sonando = -1, empezo = false, terminado = false, cortada = false;
    let recibido = 0, tPrimero = 0, hasta = 0, ultimo = null, error = null;
    let vigia = setTimeout(() => control.abort(), espera);
    const vigilar = () => { clearTimeout(vigia); vigia = setTimeout(() => control.abort(), espera); };

    const agendar = (buffer) => {
      const nodo = contexto.createBufferSource();
      nodo.buffer = buffer;
      nodo.connect(destino);
      const cuando = Math.max(hasta, contexto.currentTime + 0.03);
      nodo.start(cuando);
      hasta = cuando + buffer.duration;
      nodo.onended = () => { const k = esta.nodos.indexOf(nodo); if (k >= 0) esta.nodos.splice(k, 1); };
      esta.nodos.push(nodo);
      ultimo = nodo;
      return cuando;
    };
    const avisarFrase = (i, cuando) => {
      if (!alEmpezarFrase) return;
      const ms = Math.max(0, (cuando - contexto.currentTime) * 1000);
      esta.temporizadores.push(setTimeout(() => { if (actual === esta) alEmpezarFrase(i, frases[i]); }, ms));
    };
    // Empieza las frases que ya pueden sonar sin cortarse.
    const avanzar = () => {
      while (sonando + 1 < frases.length) {
        const i = sonando + 1, f = porFrase[i];
        if (!f.completa) {
          if (cortada || !f.trozos.length) return;
          const pasado = (performance.now() - tPrimero) / 1000;
          const velocidad = pasado > 1.5 ? recibido / pasado : 0.75;  // segundos de audio por segundo de espera
          const dura = String(frases[i]).length / letrasPorSegundo;
          const necesita = Math.max(colchon, (dura - f.recibido) * (1 / velocidad - 1));
          if (f.recibido < necesita) return;
        }
        sonando = i;
        if (!empezo) { empezo = true; hasta = contexto.currentTime + 0.05; }
        const cuando = f.trozos.length ? agendar(f.trozos[0]) : Math.max(hasta, contexto.currentTime);
        avisarFrase(i, cuando);
        for (const b of f.trozos.slice(1)) agendar(b);
        f.trozos = [];
      }
    };

    const ws = new WebSocket(url.replace(/^http/, 'ws'));
    ws.binaryType = 'arraybuffer';
    const cola = [];
    let cerrado = false, despertar = null;
    const avisar = () => { if (despertar) { const d = despertar; despertar = null; d(); } };
    ws.onmessage = (e) => { if (e.data instanceof ArrayBuffer) cola.push(new Uint8Array(e.data)); avisar(); };
    ws.onclose = ws.onerror = () => { cerrado = true; avisar(); };
    control.signal.addEventListener('abort', () => { cerrado = true; try { ws.close(); } catch { /* ya */ } avisar(); });
    const siguiente = async () => {
      while (!cola.length) {
        if (cerrado) return null;
        await new Promise((r) => { despertar = r; });
      }
      return cola.shift();
    };

    try {
      while (!terminado) {
        const trama = await siguiente();
        if (!trama) throw new Error(empezo || recibido ? 'se cortó la conexión' : 'no hubo conexión (apagada, ocupada o sin permiso)');
        vigilar();
        const vista = new DataView(trama.buffer);
        if (trama[0] === 0) {
          frecuencia = vista.getUint32(1, true);
        } else if (trama[0] === 1 || trama[0] === 3) {
          if (porFrase[llegando]) porFrase[llegando].completa = true;
          if (trama[0] === 1) llegando = vista.getUint16(1, true);
          else terminado = true;
        } else if (trama[0] === 4) {
          throw new Error(new TextDecoder().decode(trama.subarray(3)) || 'error al generar');
        } else if (trama[0] === 2 && trama.length > 5 && porFrase[llegando]) {
          const pcm = new Int16Array(trama.slice(5).buffer);  // copia alineada a 2 bytes
          const buffer = contexto.createBuffer(1, pcm.length, frecuencia);
          const canal = buffer.getChannelData(0);
          for (let k = 0; k < pcm.length; k++) canal[k] = pcm[k] / 32768;
          if (!tPrimero) tPrimero = performance.now();
          recibido += buffer.duration;
          porFrase[llegando].recibido += buffer.duration;
          if (llegando === sonando) agendar(buffer);  // la frase ya suena: el trozo va detrás
          else porFrase[llegando].trozos.push(buffer);
        }
        avanzar();
      }
    } catch (e) {
      if (actual !== esta) return fin;  // la callaron: callar() ya resolvió
      error = e;
      cortada = true;
      avanzar();  // suena lo que ya llegó completo
    } finally {
      clearTimeout(vigia);
      try { ws.close(); } catch { /* ya */ }
    }

    if (ultimo && contexto.currentTime < hasta) {
      await Promise.race([new Promise((r) => { ultimo.onended = r; }), fin]);
    }
    if (actual !== esta) return fin;
    actual = null;
    const resultado = error
      ? { ok: false, error: error.message, faltan: frases.map((_, i) => i).filter((i) => i > sonando) }
      : { ok: true };
    terminar(resultado);
    return resultado;
  }

  return { decir, callar, get sonando() { return Boolean(actual); } };
}
