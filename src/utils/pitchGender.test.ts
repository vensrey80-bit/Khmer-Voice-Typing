import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSpeakerSegmentsFromWhisperChunks,
  classifyGenderFromPitch,
  estimateMedianPitchHz,
} from "./pitchGender.ts";

function generateSineWave(freqHz: number, durationSec: number, sampleRate = 16000): Float32Array {
  const len = Math.floor(durationSec * sampleRate);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = 0.4 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

test("estimateMedianPitchHz detects male vs female synthetic vocal frequencies", () => {
  const maleWave = generateSineWave(120, 0.8);
  const femaleWave = generateSineWave(225, 0.8);

  const malePitch = estimateMedianPitchHz(maleWave, 16000);
  const femalePitch = estimateMedianPitchHz(femaleWave, 16000);

  assert.ok(malePitch !== null && Math.abs(malePitch - 120) < 8);
  assert.ok(femalePitch !== null && Math.abs(femalePitch - 225) < 10);
  assert.equal(classifyGenderFromPitch(malePitch), "male");
  assert.equal(classifyGenderFromPitch(femalePitch), "female");
});

test("buildSpeakerSegmentsFromWhisperChunks labels alternating male and female speakers", () => {
  const sr = 16000;
  const part1 = generateSineWave(120, 1.0, sr);
  const part2 = generateSineWave(225, 1.0, sr);
  const combined = new Float32Array(part1.length + part2.length);
  combined.set(part1, 0);
  combined.set(part2, part1.length);

  const segments = buildSpeakerSegmentsFromWhisperChunks(
    [
      { startSec: 0, endSec: 1.0, text: "សួស្តីបងស្រី" },
      { startSec: 1.0, endSec: 2.0, text: "សួស្តីបងប្រុស" },
    ],
    combined,
    sr
  );

  assert.equal(segments.length, 2);
  assert.equal(segments[0].gender, "male");
  assert.equal(segments[0].speakerLabel, "តួអង្គប្រុស ១");
  assert.equal(segments[1].gender, "female");
  assert.equal(segments[1].speakerLabel, "តួអង្គស្រី ១");
});
