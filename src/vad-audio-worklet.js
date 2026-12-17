import FFT from "./fft.js";

// number of (non digital-silence) frames used to estimate the minimum F and SFM values
const INIT_FRAMES = 30;

// defaults: ignore speech runs shorter than 5 frames and silence runs shorter than 10 frames (paper)
const MIN_SPEECH_MS = 50;
const MIN_SILENCE_MS = 100;

// noise floor = minimum of the smoothed level within a sliding window of blocks
const NOISE_FLOOR_BLOCK_FRAMES = 10; // 100 ms blocks

// Level smoothing (exponential moving averages).
// Real background noise (and the residual of browser noise suppression) fluctuates a lot from
// frame to frame. Without smoothing, the minimum is an outlier far below the typical noise level
// and normal noise frames are reported as speech.
// - noise floor: average of the power, so short dips don't pull the floor down
// - decision level: average in dB, so short loud clicks decay quickly instead of being held
const NOISE_FLOOR_SMOOTH_MS = 150;
const LEVEL_SMOOTH_MS = 50;

// keeps log() finite for empty spectrum bins / digital silence
const EPSILON = 1e-12;

const nextPowerOfTwo = (n) => 2 ** Math.ceil(Math.log2(n));

/**
 * AudioWorkletProcessor for Voice Activity Detection (VAD).
 *
 * Based on: Moattar, Mohammad & Homayoonpoor, Mahdi. (2010). A simple but efficient real-time voice activity detection algorithm. European Signal Processing Conference.
 * @see https://www.researchgate.net/publication/255667085_A_simple_but_efficient_real-time_voice_activity_detection_algorithm
 *
 * Sensitivity can be changed at runtime with the AudioParams `marginDb` and `strongMarginDb`.
 *
 * Deviation from the paper: the energy feature (E - Min_E >= 40 * log10(Min_E)) is replaced by a
 * loudness gate. A frame is speech if its level is at least `strongMarginDb` above an adaptive
 * noise floor, or at least `marginDb` above it and the frequency or spectral flatness feature of
 * the paper agrees. In the paper's 2-of-3 vote, frequency and SFM alone mark quiet, tonal background
 * noise as speech.
 */
class AudioVADProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      {
        name: "marginDb",
        defaultValue: 6,
        minValue: 0,
        maxValue: 60,
        automationRate: "k-rate",
      },
      {
        name: "strongMarginDb",
        defaultValue: 10,
        minValue: 0,
        maxValue: 60,
        automationRate: "k-rate",
      },
    ];
  }

  primThresh_f_hz = 185;
  primThresh_sfm = 5;
  frame_size_ms = 10;

  // loudness gate (dB above noise floor), updated from AudioParams in process()
  margin_db = 6;
  strong_margin_db = 10;
  min_noise_floor_db = -70;

  is_speech_frame_counter = 0;
  is_silent_frame_counter = 0;

  f_min = Infinity;
  sfm_min = Infinity;
  init_frame_counter = 0;

  // noise floor tracking: ring buffer with the minimum level of each block
  noise_blocks; // Float64Array(window blocks)
  noise_blocks_filled = 0;
  noise_block_index = 0;
  block_min = Infinity;
  block_frames = 0;
  noise_floor_db = Infinity;

  // smoothed power for noise floor and smoothed level (dB) for the decision, see *_SMOOTH_MS
  floor_power = null;
  level_db = null;
  floor_alpha;
  level_alpha;

  sample_rate;
  frame_size;
  fft_size;
  fft; // FFT.js instance

  // preallocated buffers (no allocations in the audio thread)
  frame; // Float32Array(frame_size), current frame
  frame_pos = 0;
  fft_input; // real input, zero padded to fft_size
  fft_output; // complex output

  min_speech_frames;
  min_silence_frames;

  last_command_was_speech = true;

  debug = false;

  constructor(options) {
    super(options);

    const opts = options?.processorOptions ?? {};

    this.debug = opts.debug ?? this.debug;
    this.last_command_was_speech =
      opts.lastCommandWasSpeech ?? this.last_command_was_speech;
    this.min_noise_floor_db = opts.minNoiseFloorDb ?? this.min_noise_floor_db;

    this.min_speech_frames = Math.max(
      1,
      Math.round((opts.minSpeechMs ?? MIN_SPEECH_MS) / this.frame_size_ms)
    );
    this.min_silence_frames = Math.max(
      1,
      Math.round((opts.minSilenceMs ?? MIN_SILENCE_MS) / this.frame_size_ms)
    );

    // `sampleRate` is a global of AudioWorkletGlobalScope and always matches the context
    this.sample_rate = globalThis.sampleRate ?? opts.sampleRate;
    this.frame_size = Math.round(
      (this.sample_rate * this.frame_size_ms) / 1000
    );

    // the fft has to cover the whole frame, a larger fftSize zero pads the frame
    this.fft_size = nextPowerOfTwo(Math.max(this.frame_size, opts.fftSize ?? 0));
    this.fft = new FFT(this.fft_size);

    this.frame = new Float32Array(this.frame_size);
    this.fft_input = new Float64Array(this.fft_size);
    this.fft_output = this.fft.createComplexArray();

    this.floor_alpha = 1 - Math.exp(-this.frame_size_ms / NOISE_FLOOR_SMOOTH_MS);
    this.level_alpha = 1 - Math.exp(-this.frame_size_ms / LEVEL_SMOOTH_MS);

    const window_ms = opts.noiseFloorWindowMs ?? 3000;
    this.noise_blocks = new Float64Array(
      Math.max(
        1,
        Math.round(window_ms / (this.frame_size_ms * NOISE_FLOOR_BLOCK_FRAMES))
      )
    );
  }

  post(cmd, data) {
    this.port.postMessage({
      cmd,
      data,
    });
  }

  process(inputs, outputs, parameters) {
    const channel = inputs[0]?.[0];

    // no input connected (yet), keep processor alive so it can be (re)connected
    if (!channel) {
      return true;
    }

    // k-rate params: one value per render quantum
    this.margin_db = parameters?.marginDb?.[0] ?? this.margin_db;
    this.strong_margin_db =
      parameters?.strongMarginDb?.[0] ?? this.strong_margin_db;

    // collect render quanta into frames, without dropping samples
    let offset = 0;

    while (offset < channel.length) {
      const n = Math.min(
        channel.length - offset,
        this.frame_size - this.frame_pos
      );

      this.frame.set(channel.subarray(offset, offset + n), this.frame_pos);
      this.frame_pos += n;
      offset += n;

      if (this.frame_pos === this.frame_size) {
        this.processFrame();
        this.frame_pos = 0;
      }
    }

    // return true to keep processor alive
    return true;
  }

  /**
   * Noise floor = minimum smoothed level over the last `noiseFloorWindowMs`.
   * Follows a quieter background immediately and a louder one after one window.
   */
  updateNoiseFloor(level_db) {
    this.block_min = Math.min(this.block_min, level_db);

    if (++this.block_frames === NOISE_FLOOR_BLOCK_FRAMES) {
      this.noise_blocks[this.noise_block_index] = this.block_min;
      this.noise_block_index =
        (this.noise_block_index + 1) % this.noise_blocks.length;
      this.noise_blocks_filled = Math.min(
        this.noise_blocks_filled + 1,
        this.noise_blocks.length
      );
      this.block_min = Infinity;
      this.block_frames = 0;
    }

    let floor = this.block_min;
    for (let i = 0; i < this.noise_blocks_filled; i++) {
      floor = Math.min(floor, this.noise_blocks[i]);
    }

    this.noise_floor_db = floor;
  }

  processFrame() {
    // frame energy, copy into zero padded fft input
    let energy = 0;

    for (let i = 0; i < this.frame_size; i++) {
      const s = this.frame[i];
      this.fft_input[i] = s;
      energy += s * s;
    }

    // digital silence (e.g. before the mic delivers data), nothing to analyse
    if (energy === 0) {
      if (this.init_frame_counter >= INIT_FRAMES) this.decide(false, 0);
      return;
    }

    // smoothed levels in dBFS
    const power = energy / this.frame_size;
    const frame_db = 10 * Math.log10(power + EPSILON);

    this.floor_power ??= power;
    this.floor_power += this.floor_alpha * (power - this.floor_power);
    this.updateNoiseFloor(10 * Math.log10(this.floor_power + EPSILON));

    this.level_db ??= frame_db;
    this.level_db += this.level_alpha * (frame_db - this.level_db);
    const level_db = this.level_db;

    this.fft.realTransform(this.fft_output, this.fft_input);

    // dominant frequency and spectral flatness over bins 1..N/2 (dc ignored)
    const bins = this.fft_size / 2;
    let f_max = 0;
    let f_max_index = 0;
    let sum_log = 0;
    let sum = 0;

    for (let k = 1; k <= bins; k++) {
      const real = this.fft_output[2 * k];
      const imag = this.fft_output[2 * k + 1];
      const magnitude = Math.sqrt(real * real + imag * imag);

      if (magnitude > f_max) {
        f_max = magnitude;
        f_max_index = k;
      }

      const m = magnitude + EPSILON;
      sum_log += Math.log(m);
      sum += m;
    }

    const f_max_hz = (f_max_index * this.sample_rate) / this.fft_size;

    // SFM = -10 * log10(Gm / Am): ~0 for flat (noise), larger for tonal (speech)
    const sfm = -10 * Math.log10(Math.exp(sum_log / bins) / (sum / bins));

    // estimate minimum F and SFM from the first frames, which are assumed to be silence
    if (this.init_frame_counter < INIT_FRAMES) {
      this.f_min = Math.min(this.f_min, f_max_hz);
      this.sfm_min = Math.min(this.sfm_min, sfm);
      this.init_frame_counter++;
      return;
    }

    // loudness gate
    const above_floor_db =
      level_db - Math.max(this.noise_floor_db, this.min_noise_floor_db);
    const e_true = above_floor_db >= this.margin_db;
    const strong = above_floor_db >= this.strong_margin_db;

    // paper features
    const f_true = f_max_hz - this.f_min >= this.primThresh_f_hz;
    const sfm_true = sfm - this.sfm_min >= this.primThresh_sfm;

    const is_speech = strong || (e_true && (f_true || sfm_true));

    // debug
    if (this.debug) {
      this.post("log", {
        sampleRate: this.sample_rate,
        frameSize: this.frame_size,
        fftSize: this.fft_size,
        e: level_db, // smoothed level (dBFS)
        noiseFloor: this.noise_floor_db,
        e_true,
        f: f_max_hz,
        f_true,
        sfm,
        sfm_true,
        plot: Math.sqrt(energy / this.frame_size),
      });
    }

    this.decide(is_speech, Math.sqrt(energy / this.frame_size));
  }

  decide(is_speech, signal) {
    if (is_speech) {
      this.is_speech_frame_counter++;
      this.is_silent_frame_counter = 0;
    } else {
      this.is_silent_frame_counter++;
      this.is_speech_frame_counter = 0;
    }

    // ignore silence runs shorter than minSilenceMs
    if (
      this.is_silent_frame_counter >= this.min_silence_frames &&
      this.last_command_was_speech
    ) {
      this.post("silence", this.debug ? { signal } : undefined);
      this.last_command_was_speech = false;
    }

    // ignore speech runs shorter than minSpeechMs
    if (
      this.is_speech_frame_counter >= this.min_speech_frames &&
      !this.last_command_was_speech
    ) {
      this.post("speech", this.debug ? { signal } : undefined);
      this.last_command_was_speech = true;
    }
  }
}

registerProcessor("vad", AudioVADProcessor);
