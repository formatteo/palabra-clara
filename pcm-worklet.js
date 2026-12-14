/* Palabra Clara: reproduce en la llamada el audio PCM que entrega la app nativa */
class PcmPlayer extends AudioWorkletProcessor {
  constructor(){
    super();
    this.q = []; this.cur = null; this.pos = 0;
    this.port.onmessage = e => {
      if (e.data instanceof Float32Array) this.q.push(e.data);
      if (this.q.length > 40) this.q.splice(0, this.q.length - 10);   // evita que se acumule demora
    };
  }
  process(inputs, outputs){
    const out = outputs[0][0];
    let i = 0;
    while (i < out.length) {
      if (!this.cur || this.pos >= this.cur.length) {
        this.cur = this.q.shift() || null; this.pos = 0;
        if (!this.cur) { out.fill(0, i); break; }
      }
      const n = Math.min(out.length - i, this.cur.length - this.pos);
      out.set(this.cur.subarray(this.pos, this.pos + n), i);
      i += n; this.pos += n;
    }
    return true;
  }
}
registerProcessor('pcm-player', PcmPlayer);
