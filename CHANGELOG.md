# Changelog

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-17

Rewrite of the detection. The previous version did not implement the paper's algorithm correctly, and its results mostly depended on the input volume. The detection is now based on the paper, with a modified energy feature (see [Differences to the paper](README.md#differences-to-the-paper)).

### Breaking changes

- **Different detection results.** Speech is detected by a loudness gate relative to an adaptive noise floor, combined with the paper's frequency and spectral flatness features. Results are independent of the input volume, so thresholds tuned for 0.x behave differently.
- **`fftSize`** is now a minimum. The FFT always covers the whole 10 ms frame (e.g. 512 at 48 kHz). Smaller values, like the previous default `128`, are ignored.
- **`sampleRate`** processor option is ignored. The worklet uses the sample rate of the `AudioContext`.
- The processor no longer stops when it has no input, so a source can be connected later or reconnected.

### Added

- AudioParams `marginDb` (default `6`) and `strongMarginDb` (default `10`) to adjust the sensitivity, also while running.
- Processor options `noiseFloorWindowMs`, `minNoiseFloorDb`, `minSpeechMs` and `minSilenceMs`.
- Debug log fields `noiseFloor`, `frameSize` and `fftSize`. `e` is now the smoothed level in dBFS.
- Sensitivity slider in both examples; spectral check range slider (`strongMarginDb`) and noise floor line in the debug example.
- Tests (`npm test`).

### Fixed

- The FFT received interleaved complex data instead of the real signal, so frequencies were reported at half their value.
- Only the first 128 samples of each frame were analysed.
- One block of 128 samples was dropped per frame (20% of the audio at 48 kHz).
- The initial minimum energy tracked the maximum, and the frequency and spectral flatness minimums were never set.
- The energy threshold was negative for float samples, so the energy feature always passed.
- The spectral flatness comparison was inverted.
- Silence was reported after 11 instead of 10 silent frames.

### Migration

```js
// 0.x
const vad = new AudioWorkletNode(audioContext, "vad", {
  outputChannelCount: [1],
  processorOptions: {
    sampleRate: audioContext.sampleRate,
    fftSize: 128,
  },
});

// 1.0.0: no options needed
const vad = new AudioWorkletNode(audioContext, "vad", {
  outputChannelCount: [1],
  parameterData: { marginDb: 6, strongMarginDb: 10 }, // optional
});

// adjust sensitivity at runtime (higher = less sensitive)
vad.parameters.get("marginDb").value = 10;
vad.parameters.get("strongMarginDb").value = 14;
```

The `speech` / `silence` messages are unchanged.

## [0.1.0 - 0.1.4]

Initial releases: implementation of the algorithm from _Moattar & Homayoonpoor_, examples and npm packaging.

[1.0.0]: https://github.com/thurti/vad-audio-worklet/compare/v0.1.4...v1.0.0
[0.1.0 - 0.1.4]: https://github.com/thurti/vad-audio-worklet/releases/tag/v0.1.4
