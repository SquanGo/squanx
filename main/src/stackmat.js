// stackmat.js — decodifica un Stackmat (G3/G4/G5) conectado a la entrada de audio.
// Protocolo: serie 1200 baudios, 8N1, LSB primero, paquete de 10 bytes:
//   [estado][min][s][s][ms][ms][ms][checksum=64+suma dígitos]['\n']['\r']
// Estados: 'I' reset, 'A' manos listas, 'L'/'R' una mano, 'C' manos puestas,
//          ' ' corriendo, 'S' detenido (según modelo/firmware).
//
// Uso:
//   const sm = new Stackmat({ onPacket: p => console.log(p) });
//   await sm.start();   // pide permiso de micrófono / entrada de línea
//   sm.stop();
// p = { status, timeMs, running, stopped, reset }

export class UartDecoder {
  constructor(sampleRate, baud, invert, onByte) {
    this.spb = sampleRate / baud;
    this.invert = invert;
    this.onByte = onByte;
    this.dc = 0;
    this.prev = 1;
    this.state = 0; // 0 = esperando start, 1 = leyendo bits
    this.t = 0;
    this.next = 0;
    this.bit = 0;
    this.byte = 0;
  }
  push(x) {
    this.dc += (x - this.dc) * 0.0005; // quita el nivel DC
    const v = x - this.dc;
    let level = v > 0 ? 1 : 0;
    if (this.invert) level ^= 1;

    if (this.state === 0) {
      if (this.prev === 1 && level === 0) {
        this.state = 1;
        this.t = 0;
        this.next = this.spb * 0.5; // centro del bit de start
        this.bit = -1;
        this.byte = 0;
      }
    } else {
      this.t++;
      if (this.t >= this.next) {
        if (this.bit === -1) {
          if (level !== 0) this.state = 0; // start inválido
          else { this.bit = 0; this.next += this.spb; }
        } else if (this.bit < 8) {
          this.byte |= level << this.bit;
          this.bit++;
          this.next += this.spb;
        } else {
          if (level === 1) this.onByte(this.byte); // stop válido
          this.state = 0;
        }
      }
    }
    this.prev = level;
  }
}

export class PacketParser {
  constructor(onPacket) {
    this.buf = [];
    this.onPacket = onPacket;
  }
  byte(b) {
    this.buf.push(b);
    if (this.buf.length > 10) this.buf.shift();
    if (b !== 13 || this.buf.length < 10) return;
    const p = this.buf;
    if (p[8] !== 10) return;
    let sum = 0;
    const d = [];
    for (let i = 1; i <= 6; i++) {
      const n = p[i] - 48;
      if (n < 0 || n > 9) return;
      d.push(n);
      sum += n;
    }
    if (p[7] !== 64 + sum) return; // checksum
    const status = String.fromCharCode(p[0]);
    const timeMs = d[0] * 60000 + (d[1] * 10 + d[2]) * 1000 + d[3] * 100 + d[4] * 10 + d[5];
    this.onPacket({
      status,
      timeMs,
      running: status === ' ',
      stopped: status === 'S',
      reset: status === 'I',
    });
  }
}

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0][0];
    if (ch) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor('stackmat-tap', Tap);`;

export class Stackmat {
  constructor({ onPacket, baud = 1200, onSignal } = {}) {
    this.onPacket = onPacket || (() => {});
    this.onSignal = onSignal || (() => {});
    this.baud = baud;
    this.locked = null; // polaridad que funcionó
  }

  async start(deviceId) {
    // Desactivar el procesado de voz es CRÍTICO: rompe la señal digital.
    const base = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    const attempts = [];
    if (deviceId) attempts.push({ ...base, deviceId: { exact: deviceId }, channelCount: 1 });
    attempts.push({ ...base, channelCount: 1 });
    attempts.push(base);

    this.deviceFallback = false;
    let lastError = null;
    for (let i = 0; i < attempts.length; i++) {
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({ audio: attempts[i] });
        // Si falló el dispositivo guardado y se usó otro, avisar al llamador.
        this.deviceFallback = Boolean(deviceId) && i > 0;
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        // Permiso denegado o sin micrófono: reintentar no sirve.
        if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') throw error;
      }
    }
    if (lastError) throw lastError;

    this.ctx = new AudioContext();
    await this.ctx.resume().catch(() => {});
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    await this.ctx.audioWorklet.addModule(url);
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'stackmat-tap');
    src.connect(this.node);

    const sr = this.ctx.sampleRate;
    const mk = (invert) => {
      const parser = new PacketParser((p) => {
        if (this.locked === null) this.locked = invert; // fija polaridad
        if (this.locked === invert) this.onPacket(p);
      });
      return new UartDecoder(sr, this.baud, invert, (b) => parser.byte(b));
    };
    const decoders = [mk(false), mk(true)]; // prueba ambas polaridades
    this.node.port.onmessage = (e) => {
      const data = e.data;
      let peak = 0;
      for (let i = 0; i < data.length; i++) {
        const x = data[i];
        if (Math.abs(x) > peak) peak = Math.abs(x);
        decoders[0].push(x);
        decoders[1].push(x);
      }
      this.onSignal(peak); // nivel de señal para mostrar un indicador
    };
  }

  resume() {
    if (this.ctx && this.ctx.state === 'suspended') return this.ctx.resume();
  }

  stop() {
    this.node?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close();
    this.locked = null;
  }
}
