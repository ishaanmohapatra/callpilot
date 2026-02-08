/**
 * Twilio Media Streams audio is typically 8kHz, mono, mu-law (G.711 μ-law) in base64.
 * ElevenLabs agent websockets accept 16kHz 16-bit PCM mono as base64 (per docs).
 *
 * This file provides:
 *  - mu-law <-> PCM16 conversions
 *  - simple 8k <-> 16k resampling (x2 / /2)
 */

const MU_LAW_MAX = 0x1FFF;
const BIAS = 0x84;

export function mulawToPcm16(muLawBuf) {
  // muLawBuf: Buffer of μ-law bytes
  const out = Buffer.alloc(muLawBuf.length * 2);
  for (let i = 0; i < muLawBuf.length; i++) {
    const mu = (~muLawBuf[i]) & 0xff;
    const sign = mu & 0x80;
    const exponent = (mu >> 4) & 0x07;
    const mantissa = mu & 0x0f;
    let sample = ((mantissa << 4) + BIAS) << exponent;
    sample -= BIAS;
    if (sign) sample = -sample;
    // clamp to 16-bit
    if (sample > 32767) sample = 32767;
    if (sample < -32768) sample = -32768;
    out.writeInt16LE(sample, i * 2);
  }
  return out;
}

export function pcm16ToMulaw(pcmBuf) {
  // pcmBuf: Buffer of 16-bit PCM little-endian
  const samples = pcmBuf.length / 2;
  const out = Buffer.alloc(samples);
  for (let i = 0; i < samples; i++) {
    let sample = pcmBuf.readInt16LE(i * 2);
    let sign = 0;
    if (sample < 0) {
      sign = 0x80;
      sample = -sample;
      if (sample < 0) sample = 32768;
    }

    sample += BIAS;
    if (sample > MU_LAW_MAX) sample = MU_LAW_MAX;

    // Find exponent
    let exponent = 7;
    for (let exp = 0; exp < 8; exp++) {
      if (sample <= (0x1f << (exp + 3))) {
        exponent = exp;
        break;
      }
    }

    const mantissa = (sample >> (exponent + 3)) & 0x0f;
    const mu = ~(sign | (exponent << 4) | mantissa) & 0xff;
    out[i] = mu;
  }
  return out;
}

export function upsample8kTo16k(pcm8k) {
  // naive x2 upsample: duplicate each sample
  const samples = pcm8k.length / 2;
  const out = Buffer.alloc(samples * 2 * 2);
  for (let i = 0; i < samples; i++) {
    const s = pcm8k.readInt16LE(i * 2);
    out.writeInt16LE(s, (i * 2) * 2);
    out.writeInt16LE(s, (i * 2 + 1) * 2);
  }
  return out;
}

export function downsample16kTo8k(pcm16k) {
  // naive /2 downsample: take every other sample
  const samples16 = pcm16k.length / 2;
  const samples8 = Math.floor(samples16 / 2);
  const out = Buffer.alloc(samples8 * 2);
  for (let i = 0; i < samples8; i++) {
    const s = pcm16k.readInt16LE((i * 2) * 2);
    out.writeInt16LE(s, i * 2);
  }
  return out;
}

export function base64ToBuffer(b64) {
  return Buffer.from(b64, "base64");
}

export function bufferToBase64(buf) {
  return buf.toString("base64");
}
