// Soft garden sounds, all synthesized in the browser. Nothing is fetched.

export function createSound() {
  let ctx = null;
  let master = null;
  let rakeGain = null;
  let rakeFilter = null;
  let audible = false;
  let built = false;
  let failed = false;
  let bowlTimer = 0;

  function fadeTo(value, seconds) {
    if (!ctx || !master) return;
    const now = ctx.currentTime;
    master.gain.cancelScheduledValues(now);
    master.gain.setValueAtTime(master.gain.value, now);
    master.gain.linearRampToValueAtTime(value, now + seconds);
  }

  function noiseBuffer(seconds) {
    const n = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(1, n, ctx.sampleRate);
    const d = buf.getChannelData(0);
    let brown = 0;
    for (let i = 0; i < n; i++) {
      const white = Math.random() * 2 - 1;
      brown = (brown + 0.02 * white) / 1.02;
      d[i] = brown;
    }
    let max = 0.0001;
    for (let i = 0; i < n; i++) max = Math.max(max, Math.abs(d[i]));
    const s = 0.85 / max;
    for (let i = 0; i < n; i++) d[i] *= s;
    return buf;
  }

  function whiteBuffer(seconds) {
    const n = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(1, n, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    return buf;
  }

  function loop(buffer) {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    src.start();
    return src;
  }

  function tone(freq, gainVal, pan) {
    const o1 = ctx.createOscillator();
    const o2 = ctx.createOscillator();
    o1.type = "sine";
    o2.type = "sine";
    o1.frequency.value = freq;
    o2.frequency.value = freq * 1.003;
    const g = ctx.createGain();
    g.gain.value = gainVal;
    o1.connect(g);
    o2.connect(g);
    if (ctx.createStereoPanner) {
      const p = ctx.createStereoPanner();
      p.pan.value = pan;
      g.connect(p);
      p.connect(master);
    } else {
      g.connect(master);
    }
    o1.start();
    o2.start();
  }

  function lfoGain(sourceNode, base, depth, rate) {
    const g = ctx.createGain();
    g.gain.value = base;
    const osc = ctx.createOscillator();
    const depthGain = ctx.createGain();
    osc.frequency.value = rate;
    depthGain.gain.value = depth;
    osc.connect(depthGain);
    depthGain.connect(g.gain);
    osc.start();
    sourceNode.connect(g);
    return g;
  }

  function scheduleBowl() {
    window.clearTimeout(bowlTimer);
    const wait = 48000 + Math.random() * 28000;
    bowlTimer = window.setTimeout(() => {
      if (ctx && audible && master) {
        const t = ctx.currentTime;
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = "sine";
        o.frequency.value = 293.66;
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(0.012, t + 6);
        g.gain.linearRampToValueAtTime(0, t + 16);
        o.connect(g);
        g.connect(master);
        o.start(t);
        o.stop(t + 17);
      }
      if (built) scheduleBowl();
    }, wait);
  }

  function build() {
    master = ctx.createGain();
    master.gain.value = 0;

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -24;
    comp.knee.value = 18;
    comp.ratio.value = 2;
    comp.attack.value = 0.05;
    comp.release.value = 0.3;
    master.connect(comp);
    comp.connect(ctx.destination);

    // Low open fifths. Quiet, slow, no attack.
    tone(73.42, 0.018, -0.15);
    tone(110, 0.014, 0.12);
    tone(146.83, 0.011, -0.05);
    tone(220, 0.007, 0.2);

    const brown = noiseBuffer(3);
    const white = whiteBuffer(2);

    // Wind: low, slow breathing.
    const windSrc = loop(brown);
    const windFilter = ctx.createBiquadFilter();
    windFilter.type = "lowpass";
    windFilter.frequency.value = 280;
    windFilter.Q.value = 0.4;
    windSrc.connect(windFilter);
    lfoGain(windFilter, 0.02, 0.008, 0.027).connect(master);

    // Water: a few soft bands, each swelling on its own slow clock.
    const waterLayers = [
      { type: "lowpass", freq: 220, q: 0.5, base: 0.03, depth: 0.012, rate: 0.041, buf: brown },
      { type: "bandpass", freq: 640, q: 0.9, base: 0.016, depth: 0.01, rate: 0.063, buf: white },
      { type: "bandpass", freq: 1400, q: 0.7, base: 0.006, depth: 0.003, rate: 0.09, buf: white },
    ];
    for (const layer of waterLayers) {
      const src = loop(layer.buf);
      const filter = ctx.createBiquadFilter();
      filter.type = layer.type;
      filter.frequency.value = layer.freq;
      filter.Q.value = layer.q;
      src.connect(filter);
      lfoGain(filter, layer.base, layer.depth, layer.rate).connect(master);
    }

    // Rake: dry sand shifting. Silent until the rake actually moves.
    const rakeSrc = loop(brown);
    rakeFilter = ctx.createBiquadFilter();
    rakeFilter.type = "bandpass";
    rakeFilter.frequency.value = 700;
    rakeFilter.Q.value = 0.65;
    rakeGain = ctx.createGain();
    rakeGain.gain.value = 0;
    rakeSrc.connect(rakeFilter);
    rakeFilter.connect(rakeGain);
    rakeGain.connect(master);

    const gritSrc = loop(white);
    const gritFilter = ctx.createBiquadFilter();
    gritFilter.type = "highpass";
    gritFilter.frequency.value = 1800;
    const gritGain = ctx.createGain();
    gritGain.gain.value = 0.22;
    gritSrc.connect(gritFilter);
    gritFilter.connect(gritGain);
    gritGain.connect(rakeGain);

    // A one-sample blip unlocks audio on iOS Safari.
    const silent = ctx.createBuffer(1, 1, ctx.sampleRate);
    const blip = ctx.createBufferSource();
    blip.buffer = silent;
    blip.connect(ctx.destination);
    blip.start();

    built = true;
    scheduleBowl();
  }

  return {
    get ready() {
      return built;
    },
    get audible() {
      return audible;
    },
    start() {
      if (failed) return false;
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) {
        failed = true;
        return false;
      }
      try {
        if (!ctx) ctx = new AC();
        if (!built) build();
        ctx.resume();
        audible = true;
        fadeTo(0.32, 1.8);
        return true;
      } catch (err) {
        failed = true;
        return false;
      }
    },
    toggle() {
      if (!built) return false;
      audible = !audible;
      if (audible) {
        ctx.resume();
        fadeTo(0.32, 0.7);
      } else {
        fadeTo(0, 0.45);
        if (rakeGain) rakeGain.gain.setTargetAtTime(0, ctx.currentTime, 0.03);
      }
      return audible;
    },
    suspend() {
      if (ctx && ctx.state === "running") ctx.suspend();
    },
    resume() {
      if (ctx && audible && ctx.state === "suspended") ctx.resume();
    },
    setRaking(level) {
      if (!ctx || !rakeGain) return;
      const t = ctx.currentTime;
      const amount = audible ? Math.max(0, Math.min(1, level)) : 0;
      rakeGain.gain.setTargetAtTime(amount * 0.07, t, 0.045);
      if (rakeFilter) rakeFilter.frequency.setTargetAtTime(480 + amount * 800, t, 0.08);
    },
  };
}
