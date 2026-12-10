// Tiny synthesized sound kit (no audio files). Sounds are panned left/right by
// where Itsy is on screen, so a giggle tells you which way to look.
export class Audio {
  constructor() {
    this.ctx = null;
    this.muted = false;
    this.lastTick = 0;
  }

  /** Must be called from a user gesture. */
  unlock() {
    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      this.ctx = new Ctx();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.7;
      this.master.connect(this.ctx.destination);
      this.startRoomTone();
    }
    if (this.ctx.state === "suspended") this.ctx.resume();
  }

  setMuted(m) {
    this.muted = m;
    if (this.master) this.master.gain.value = m ? 0 : 0.7;
  }

  out(pan = 0) {
    const p = this.ctx.createStereoPanner();
    p.pan.value = Math.max(-1, Math.min(1, pan));
    p.connect(this.master);
    return p;
  }

  noise(duration) {
    const len = Math.max(1, Math.floor(this.ctx.sampleRate * duration));
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    return src;
  }

  env(gainNode, t, attack, peak, decay) {
    gainNode.gain.setValueAtTime(0.0001, t);
    gainNode.gain.exponentialRampToValueAtTime(peak, t + attack);
    gainNode.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  }

  startRoomTone() {
    // A barely-there room hum so the silence feels like a real dark room.
    const src = this.noise(4);
    src.loop = true;
    const lp = this.ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 220;
    const g = this.ctx.createGain();
    g.gain.value = 0.035;
    src.connect(lp).connect(g).connect(this.master);
    src.start();
  }

  click() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const src = this.noise(0.05);
    const hp = this.ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 2500;
    const g = this.ctx.createGain();
    this.env(g, t, 0.002, 0.5, 0.04);
    src.connect(hp).connect(g).connect(this.out(0.3));
    src.start(t);
  }

  clunk() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const o = this.ctx.createOscillator();
    o.type = "sine";
    o.frequency.setValueAtTime(140, t);
    o.frequency.exponentialRampToValueAtTime(55, t + 0.2);
    const g = this.ctx.createGain();
    this.env(g, t, 0.005, 0.6, 0.3);
    o.connect(g).connect(this.out(0));
    o.start(t);
    o.stop(t + 0.4);
    const src = this.noise(0.08);
    const bp = this.ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = 900;
    const g2 = this.ctx.createGain();
    this.env(g2, t, 0.002, 0.25, 0.07);
    src.connect(bp).connect(g2).connect(this.out(0));
    src.start(t);
  }

  knock(pan = 0) {
    if (!this.ctx) return;
    const t0 = this.ctx.currentTime;
    [0, 0.13].forEach((dt, k) => {
      const t = t0 + dt;
      const o = this.ctx.createOscillator();
      o.type = "triangle";
      o.frequency.setValueAtTime(k ? 190 : 210, t);
      o.frequency.exponentialRampToValueAtTime(90, t + 0.12);
      const g = this.ctx.createGain();
      this.env(g, t, 0.002, 0.7, 0.16);
      o.connect(g).connect(this.out(pan));
      o.start(t);
      o.stop(t + 0.25);
      const src = this.noise(0.04);
      const bp = this.ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = 1400;
      const g2 = this.ctx.createGain();
      this.env(g2, t, 0.001, 0.35, 0.035);
      src.connect(bp).connect(g2).connect(this.out(pan));
      src.start(t);
    });
  }

  chirp(t, f0, f1, dur, vol, pan) {
    const o = this.ctx.createOscillator();
    o.type = "sine";
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f1, t + dur);
    const vib = this.ctx.createOscillator();
    vib.frequency.value = 32;
    const vg = this.ctx.createGain();
    vg.gain.value = f0 * 0.03;
    vib.connect(vg).connect(o.frequency);
    const g = this.ctx.createGain();
    this.env(g, t, 0.01, vol, dur);
    o.connect(g).connect(this.out(pan));
    o.start(t);
    vib.start(t);
    o.stop(t + dur + 0.05);
    vib.stop(t + dur + 0.05);
  }

  /** Soft whoosh when furniture lifts away for a peek. */
  peek(pan = 0) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const src = this.noise(0.35);
    const bp = this.ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.Q.value = 1.2;
    bp.frequency.setValueAtTime(300, t);
    bp.frequency.exponentialRampToValueAtTime(1800, t + 0.3);
    const g = this.ctx.createGain();
    this.env(g, t, 0.05, 0.22, 0.3);
    src.connect(bp).connect(g).connect(this.out(pan));
    src.start(t);
  }

  squeak(pan = 0) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.chirp(t, 950, 1900, 0.12, 0.35, pan);
    this.chirp(t + 0.1, 1700, 2300, 0.08, 0.2, pan);
  }

  giggle(pan = 0) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    [0, 0.11, 0.21, 0.3].forEach((dt, i) => this.chirp(t + dt, 1500 - i * 120, 1200 - i * 120, 0.07, 0.22, pan));
  }

  /** Leaves / paper / cloth disturbed by something small. */
  rustle(pan = 0, amount = 1) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    if (t - (this.lastRustle || 0) < 0.12) return;
    this.lastRustle = t;
    const src = this.noise(0.3);
    const bp = this.ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = 2000 + Math.random() * 2200;
    bp.Q.value = 0.8;
    const g = this.ctx.createGain();
    this.env(g, t, 0.025, 0.07 * Math.min(1.5, amount), 0.2);
    src.connect(bp).connect(g).connect(this.out(pan));
    src.start(t);
    src.stop(t + 0.3);
  }

  tick(pan = 0, speed = 1) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    if (now - this.lastTick < 0.03) return;
    this.lastTick = now;
    const src = this.noise(0.02);
    const hp = this.ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 3500;
    const g = this.ctx.createGain();
    this.env(g, now, 0.001, 0.05 * Math.min(1.5, speed), 0.015);
    src.connect(hp).connect(g).connect(this.out(pan));
    src.start(now);
  }

  win() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    [523, 659, 784, 1047, 1319].forEach((f, i) => {
      const o = this.ctx.createOscillator();
      o.type = "triangle";
      o.frequency.value = f;
      const g = this.ctx.createGain();
      this.env(g, t + i * 0.09, 0.01, 0.22, 0.5);
      o.connect(g).connect(this.out((i - 2) * 0.2));
      o.start(t + i * 0.09);
      o.stop(t + i * 0.09 + 0.6);
    });
  }
}
