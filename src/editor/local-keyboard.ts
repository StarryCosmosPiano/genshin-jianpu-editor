import { Sampler } from "smplr";

/** Small octave-spaced samples for offline playback and audition in the local browser edition. */
export function localKeyboard(context: AudioContext) {
  const buffers: Record<string, AudioBuffer> = {};
  const rate = 22050;
  for (let octave = 0; octave <= 8; octave++) {
    const frequency = 440 * 2 ** (((octave + 1) * 12 - 69) / 12);
    const sample = context.createBuffer(1, rate * 4, rate);
    const data = sample.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
      const t = i / rate, phase = 2 * Math.PI * frequency * t;
      const attack = Math.min(1, t / 0.004);
      const release = Math.min(1, (data.length - i - 1) / (rate * 0.025));
      const upper = frequency * 3 < rate / 2 ? 0.14 * Math.sin(phase * 3) : 0;
      const overtones = frequency * 2 < rate / 2 ? 0.32 * Math.sin(phase * 2) + upper : 0;
      data[i] = attack * release * (0.53 * Math.exp(-1.6 * t) * Math.sin(phase) + Math.exp(-3.6 * t) * overtones);
    }
    buffers[`C${octave}`] = sample;
  }
  // The buffers preset copies these values into each voice's defaults.
  return Sampler(context, { buffers, decayTime: 0.12, detune: 0, lpfCutoffHz: 20000 });
}
