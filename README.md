[![NPM Version](https://img.shields.io/npm/v/vad-audio-worklet?style=flat&color=green)](https://www.npmjs.com/package/vad-audio-worklet)

# VAD AudioWorklet

Voice activity detection AudioWorklet, based on the algorithm from _Moattar, Mohammad & Homayoonpoor, Mahdi_. The algorithm is modified: the paper's energy feature is replaced by a loudness gate relative to an adaptive noise floor (see [Differences to the paper](#differences-to-the-paper)).

[Example Mic/File](https://thurti.github.io/vad-audio-worklet/example/index.html)  
[Full Example with Debug Data](https://thurti.github.io/vad-audio-worklet/example/index-full.html)

> **Please Note:** This is a lightweight, signal-based voice activity detection. The worklet only reports state changes from "silence" to "speech" and vice versa. It adapts to steady background noise (fan, room noise, residual noise of browser noise suppression) and to the input volume, but other sounds with a speech-like level and spectrum, especially **music** or other people talking in the background, are likely reported as speech. If you need reliable detection in such conditions, a model based VAD like https://github.com/ricky0123/vad is probably the better option.

### Differences to the paper

The paper marks a frame as speech if 2 of 3 features (energy, dominant frequency, spectral flatness) pass. In practice, frequency and spectral flatness alone often pass on quiet, tonal background noise, so silence was reported as speech. The paper's energy threshold (`40 * log10(Min_E)`) is also negligible compared to the frame energy.

This implementation replaces the energy feature with a loudness gate relative to an adaptive noise floor. The noise floor is the lowest level within the last 3 seconds, after averaging the level over 150 ms (real background noise fluctuates too much from frame to frame to use the raw minimum). The level compared against it is averaged over 50 ms:

- level ≥ noise floor + `strongMarginDb`: speech
- level ≥ noise floor + `marginDb` and (frequency or spectral flatness feature passes): speech
- otherwise: silence

Detection is therefore independent of the input volume. Raise the `marginDb` / `strongMarginDb` AudioParams to make it less sensitive (e.g. short pauses between words are reported as silence more often), lower them to detect quieter speech in noise.

The first 30 frames (300 ms) are used to calibrate the frequency and spectral flatness minimums and are assumed to be silence. If the background noise gets louder, it can take up to `noiseFloorWindowMs` until it is no longer reported as speech.

### Reference

Moattar, Mohammad & Homayoonpoor, Mahdi. (2010). A simple but efficient real-time voice activity detection algorithm. European Signal Processing Conference.

https://www.researchgate.net/publication/255667085_A_simple_but_efficient_real-time_voice_activity_detection_algorithm

## Install

Copy the files from `/src` to your public folder.

`src/vad-audio-worklet.js`  
`src/fft.js`

When using `npm install` you need to copy the files from `node_modules` into your project directory. ES6 module import wouldn't work.

```
npm install vad-audio-worklet
```

## Usage

Copy the files in `/src` to your project. Create a new `AudioContext`, load the vad module and connect the vad worklet node to some audio source.

More on how to use the Web Audio API see
https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API

```js
// create AudioContext
const audioContext = new AudioContext();

// load AudioWorklet module
await audioContext.audioWorklet.addModule("/src/vad-audio-worklet.js");

// create new vad audio node
const vad = new AudioWorkletNode(audioContext, "vad", {
  outputChannelCount: [1],
  processorOptions: {
    // all optional
    fftSize: 1024, // default: frame size (10 ms) rounded up to a power of 2, e.g. 512 at 48 kHz. Smaller values are ignored.
    noiseFloorWindowMs: 3000, // noise floor = quietest frame within this window
    minNoiseFloorDb: -70, // lowest noise floor (dBFS) used for the gate, e.g. with browser noise suppression
    minSpeechMs: 50, // ignore speech shorter than this, e.g. 100 to ignore clicks / keyboard (adds latency)
    minSilenceMs: 100, // ignore silence shorter than this, e.g. pauses between words
  },
});

// optional: change sensitivity, also at runtime (initial values via `parameterData` option)
vad.parameters.get("marginDb").value = 6; // dB above noise floor that counts as speech if frequency or spectral flatness agrees
vad.parameters.get("strongMarginDb").value = 10; // dB above noise floor that always counts as speech

// connect worklet to some audio source
yourAudioSource.connect(vad);

// listen for messages
vad.port.onmessage = (event) => {
  const cmd = event.data["cmd"];

  if (cmd === "speech") {
    // speech detected
  }

  if (cmd === "silence") {
    // silence , cpt. obvious
  }
};
```

## Example File

`example/alert.ogg`
<a href="https://commons.wikimedia.org/wiki/File:03_ALBERT_EINSTEIN.ogg">Radio Universidad Nacional de La Plata</a>, <a href="https://creativecommons.org/licenses/by-sa/3.0">CC BY-SA 3.0</a>, via Wikimedia Commons

## Credits

**fft.js**  
https://github.com/indutny/fft.js/

**Moattar, Mohammad & Homayoonpoor, Mahdi. (2010). A simple but efficient real-time voice activity detection algorithm. European Signal Processing Conference.**  
https://www.researchgate.net/publication/255667085_A_simple_but_efficient_real-time_voice_activity_detection_algorithm

**MDN Docs: Web Audio API**  
https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API  
https://openwebdocs.org/
