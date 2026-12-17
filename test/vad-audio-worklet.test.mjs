import { test } from "node:test";
import assert from "node:assert/strict";

// minimal AudioWorkletGlobalScope mock
let Processor;
globalThis.AudioWorkletProcessor = class {
  constructor() {
    this.messages = [];
    this.port = { postMessage: (m) => this.messages.push(m) };
  }
};
globalThis.registerProcessor = (name, cls) => (Processor = cls);
globalThis.sampleRate = 48000;

await import("../src/vad-audio-worklet.js");

const SR = 48000;
const QUANTUM = 128;

function createVad(processorOptions = {}) {
  return new Processor({ processorOptions: { debug: true, ...processorOptions } });
}

// feed a signal in render quanta of 128 samples, like the browser does
function run(vad, signal, parameters = {}) {
  for (let i = 0; i + QUANTUM <= signal.length; i += QUANTUM) {
    assert.equal(vad.process([[signal.subarray(i, i + QUANTUM)]], [], parameters), true);
  }
  return vad.messages;
}

// deterministic pseudo random white noise
function whiteNoise(seconds, amp, seed = 1) {
  const out = new Float32Array(Math.round(seconds * SR));
  let s = seed;
  for (let i = 0; i < out.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    out[i] = amp * (s / 2 ** 31 - 1);
  }
  return out;
}

// low pass filtered noise, closer to real background noise (mic, room, hum)
function noise(seconds, amp, seed = 1) {
  const out = whiteNoise(seconds, 1, seed);
  let y = 0;
  for (let i = 0; i < out.length; i++) {
    y = 0.98 * y + 0.02 * out[i];
    out[i] = amp * 25 * y;
  }
  return out;
}

// vowel-like "voiced" signal: harmonics of f0 shaped by two formants (~700 Hz, ~1200 Hz)
function voiced(seconds, f0 = 220, amp = 0.2) {
  const gain = (f) => Math.exp(-(((f - 700) / 300) ** 2)) + 0.5 * Math.exp(-(((f - 1200) / 400) ** 2));
  const out = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < out.length; i++) {
    let v = 0;
    for (let h = 1; h * f0 < 4000; h++) v += gain(h * f0) * Math.sin((2 * Math.PI * h * f0 * i) / SR);
    out[i] = amp * v;
  }
  return out;
}

function concat(...parts) {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const add = (a, b) => a.map((v, i) => v + b[i]);
const logs = (msgs) => msgs.filter((m) => m.cmd === "log").map((m) => m.data);
const commands = (msgs) => msgs.filter((m) => m.cmd !== "log").map((m) => m.cmd);

test("fft covers the whole frame", () => {
  const vad = createVad({ fftSize: 128 });
  assert.equal(vad.frame_size, 480);
  assert.equal(vad.fft_size, 512);
});

test("detects the correct dominant frequency", () => {
  const vad = createVad();
  const sine = new Float32Array(SR).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 3000 * i) / SR));
  const data = logs(run(vad, sine));
  assert.ok(data.length > 0);
  for (const d of data) assert.equal(d.f, 3000);
});

test("does not drop samples between frames", () => {
  const vad = createVad();
  let frames = 0;
  const original = vad.processFrame.bind(vad);
  vad.processFrame = () => {
    frames++;
    original();
  };
  run(vad, new Float32Array(QUANTUM * 375)); // 1 s at 48 kHz
  assert.equal(frames, 100);
});

test("noise floor follows the background level", () => {
  const vad = createVad();
  run(vad, whiteNoise(1, 0.01));
  const louder = vad.noise_floor_db;
  assert.ok(louder > -50 && louder < -40, `floor ${louder}`);

  // quieter background: floor follows quickly (smoothed over ~150 ms)
  run(vad, whiteNoise(0.6, 0.001, 3));
  assert.ok(vad.noise_floor_db < louder - 15, `floor ${vad.noise_floor_db}`);

  // louder background again: floor follows after the 3 s window
  run(vad, whiteNoise(3.5, 0.01, 5));
  assert.ok(Math.abs(vad.noise_floor_db - louder) < 3, `floor ${vad.noise_floor_db}`);
});

test("leading digital silence does not break calibration", () => {
  const vad = createVad();
  run(vad, new Float32Array(SR / 2));
  assert.equal(vad.init_frame_counter, 0);
  assert.equal(vad.noise_floor_db, Infinity);
  run(vad, noise(0.5, 0.001));
  assert.equal(vad.init_frame_counter, 30);
  assert.ok(Number.isFinite(vad.f_min) && Number.isFinite(vad.sfm_min));
  assert.ok(vad.noise_floor_db > -80 && vad.noise_floor_db < -40, `floor ${vad.noise_floor_db}`);
});

test("noise only stays silent", () => {
  for (const bg of [noise(5, 0.002), noise(5, 0.02), whiteNoise(5, 0.01)]) {
    assert.deepEqual(commands(run(createVad(), bg)), ["silence"]);
  }
});

test("fluctuating background noise stays silent", () => {
  // residual of browser noise suppression: level jumps every 10 ms, sometimes almost muted
  const residual = noise(8, 0.002);
  let gain = 1;
  let s = 3;
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 31 - 1);
  for (let i = 0; i < residual.length; i++) {
    if (i % 480 === 0) gain = rand() < -0.6 ? 0.03 : 10 ** ((rand() * 10) / 20);
    residual[i] *= gain;
  }

  // fan / pc: hum + noise with slow amplitude modulation (±10 dB)
  const fan = noise(8, 0.002, 5);
  let m = 0;
  for (let i = 0; i < fan.length; i++) {
    if (i % 480 === 0) m = 0.9 * m + 0.1 * rand() * 10;
    const hum = 0.001 * (Math.sin((2 * Math.PI * 100 * i) / SR) + 0.5 * Math.sin((2 * Math.PI * 200 * i) / SR));
    fan[i] = (fan[i] + hum) * 10 ** (m / 20);
  }

  for (const bg of [residual, fan]) {
    assert.deepEqual(commands(run(createVad(), bg)), ["silence"]);
  }
});

test("short clicks are not reported as speech with minSpeechMs: 100", () => {
  const signal = noise(8, 0.002);
  for (let t = SR; t + 1440 < signal.length; t += SR) {
    const click = whiteNoise(0.03, 0.3, t);
    signal.set(click.map((v, i) => v + signal[t + i]), t);
  }
  assert.deepEqual(commands(run(createVad({ minSpeechMs: 100 }), signal)), ["silence"]);
});

test("speech is detected independent of input volume", () => {
  for (const gain of [1, 0.1, 0.01]) {
    const vad = createVad();
    const bg = (s, seed) => noise(s, 0.002 * gain, seed);
    const signal = concat(bg(1, 1), add(voiced(1, 220, 0.2 * gain), bg(1, 2)), bg(1, 3));
    assert.deepEqual(commands(run(vad, signal)), ["silence", "speech", "silence"], `gain ${gain}`);
  }
});

test("speech in white noise is detected", () => {
  const vad = createVad();
  const signal = concat(whiteNoise(1, 0.01, 1), add(voiced(1), whiteNoise(1, 0.01, 2)), whiteNoise(1, 0.01, 3));
  assert.deepEqual(commands(run(vad, signal)), ["silence", "speech", "silence"]);
});

test("speech in noise is detected and released", () => {
  const vad = createVad();
  const bg = (s, seed) => noise(s, 0.002, seed);
  const signal = concat(
    bg(1, 1),
    add(voiced(1), bg(1, 2)),
    bg(1, 3),
    add(voiced(0.5, 150), bg(0.5, 4)),
    bg(1, 5)
  );
  assert.deepEqual(commands(run(vad, signal)), [
    "silence",
    "speech",
    "silence",
    "speech",
    "silence",
  ]);
});

test("sensitivity can be changed with AudioParams", () => {
  const signal = concat(noise(1, 0.002, 1), add(voiced(1), noise(1, 0.002, 2)), noise(1, 0.002, 3));
  const insensitive = { marginDb: new Float32Array([60]), strongMarginDb: new Float32Array([60]) };
  assert.deepEqual(commands(run(createVad(), signal, insensitive)), ["silence"]);
  assert.ok(commands(run(createVad(), signal)).includes("speech"));
});

test("short speech bursts are ignored", () => {
  const vad = createVad();
  const signal = concat(noise(1, 0.002, 1), add(voiced(0.02), noise(0.02, 0.002, 2)), noise(1, 0.002, 3));
  assert.deepEqual(commands(run(vad, signal)), ["silence"]);
});

test("keeps processor alive without input", () => {
  const vad = createVad();
  assert.equal(vad.process([[]], [], {}), true);
  assert.equal(vad.process([], [], {}), true);
});
