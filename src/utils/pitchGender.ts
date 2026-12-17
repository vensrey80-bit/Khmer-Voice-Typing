import type { SpeakerGender, SpeakerSegment } from "./speakerBridge";

export interface RawWhisperChunk {
  startSec: number;
  endSec: number;
  text: string;
}

/**
 * Estimates fundamental frequency (F0 in Hz) of a speech slice using
 * normalized autocorrelation across short frames (75 Hz - 310 Hz).
 */
export function estimateMedianPitchHz(
  samples: Float32Array,
  sampleRate = 16000
): number | null {
  if (!samples || samples.length < sampleRate * 0.12) {
    return null;
  }

  const frameSize = Math.floor(sampleRate * 0.04); // 40ms window
  const hopSize = Math.floor(sampleRate * 0.02); // 20ms hop
  const minLag = Math.max(20, Math.floor(sampleRate / 310));
  const maxLag = Math.min(frameSize - 2, Math.floor(sampleRate / 75));
  if (maxLag <= minLag) return null;

  const pitches: number[] = [];

  for (let start = 0; start + frameSize <= samples.length; start += hopSize) {
    let energy = 0;
    for (let i = 0; i < frameSize; i++) {
      const s = samples[start + i];
      energy += s * s;
    }
    const rms = Math.sqrt(energy / frameSize);
    if (rms < 0.012) continue; // skip silence / unvoiced noise

    let bestLag = -1;
    let bestCorr = 0;

    for (let lag = minLag; lag <= maxLag; lag++) {
      let num = 0;
      let denA = 0;
      let denB = 0;
      const limit = frameSize - lag;
      for (let i = 0; i < limit; i++) {
        const a = samples[start + i];
        const b = samples[start + i + lag];
        num += a * b;
        denA += a * a;
        denB += b * b;
      }
      const denom = Math.sqrt(denA * denB);
      if (denom <= 1e-8) continue;
      const corr = num / denom;
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
      }
    }

    if (bestLag > 0 && bestCorr >= 0.52) {
      pitches.push(sampleRate / bestLag);
    }
  }

  if (pitches.length === 0) return null;
  pitches.sort((a, b) => a - b);
  return pitches[Math.floor(pitches.length / 2)];
}

export function classifyGenderFromPitch(pitchHz: number | null): SpeakerGender {
  if (pitchHz === null || !Number.isFinite(pitchHz)) return "unknown";
  return pitchHz < 165 ? "male" : "female";
}

function toKhmerDigits(n: number): string {
  const digits = ["០", "១", "២", "៣", "៤", "៥", "៦", "៧", "៨", "៩"];
  return String(n)
    .split("")
    .map((ch) => {
      const code = ch.charCodeAt(0) - 48;
      return code >= 0 && code <= 9 ? digits[code] : ch;
    })
    .join("");
}

export function buildSpeakerSegmentsFromWhisperChunks(
  chunks: RawWhisperChunk[],
  audioSamples: Float32Array | null,
  sampleRate = 16000,
  offsetSeconds = 0
): SpeakerSegment[] {
  const cleaned = chunks
    .map((c) => ({
      startSec: Math.max(0, Number.isFinite(c.startSec) ? c.startSec : 0),
      endSec: Math.max(0, Number.isFinite(c.endSec) ? c.endSec : 0),
      text: c.text.trim(),
    }))
    .filter((c) => c.text.length > 0);

  if (cleaned.length === 0) return [];

  const speakerClusters: Array<{
    speakerId: string;
    gender: SpeakerGender;
    pitchHz: number | null;
    label: string;
  }> = [];

  let maleCount = 0;
  let femaleCount = 0;
  let unknownCount = 0;

  const assignSpeaker = (pitchHz: number | null, gender: SpeakerGender) => {
    // Match an existing cluster of the same gender within 32 Hz pitch distance
    for (const cluster of speakerClusters) {
      if (cluster.gender !== gender) continue;
      if (pitchHz === null || cluster.pitchHz === null) {
        return cluster;
      }
      if (Math.abs(cluster.pitchHz - pitchHz) <= 32) {
        cluster.pitchHz = (cluster.pitchHz + pitchHz) / 2;
        return cluster;
      }
    }

    const idx = speakerClusters.length + 1;
    const speakerId = `S${idx}`;
    let label: string;
    if (gender === "male") {
      maleCount += 1;
      label = `តួអង្គប្រុស ${toKhmerDigits(maleCount)}`;
    } else if (gender === "female") {
      femaleCount += 1;
      label = `តួអង្គស្រី ${toKhmerDigits(femaleCount)}`;
    } else {
      unknownCount += 1;
      label = `តួអង្គ ${toKhmerDigits(unknownCount)}`;
    }

    const created = { speakerId, gender, pitchHz, label };
    speakerClusters.push(created);
    return created;
  };

  return cleaned.map((chunk, i) => {
    const startSec = Number((chunk.startSec + offsetSeconds).toFixed(2));
    const endSec = Number(
      Math.max(startSec + 0.3, chunk.endSec + offsetSeconds).toFixed(2)
    );

    let pitchHz: number | null = null;
    if (audioSamples && audioSamples.length > 0) {
      const sIdx = Math.max(
        0,
        Math.min(audioSamples.length - 1, Math.floor(chunk.startSec * sampleRate))
      );
      const eIdx = Math.max(
        sIdx,
        Math.min(audioSamples.length, Math.ceil(chunk.endSec * sampleRate))
      );
      if (eIdx - sIdx >= sampleRate * 0.12) {
        pitchHz = estimateMedianPitchHz(audioSamples.subarray(sIdx, eIdx), sampleRate);
      }
    }

    const gender = classifyGenderFromPitch(pitchHz);
    const speaker = assignSpeaker(pitchHz, gender);

    return {
      id: `seg_${Date.now()}_${i}`,
      speakerId: speaker.speakerId,
      speakerLabel: speaker.label,
      gender: speaker.gender,
      startSec,
      endSec,
      text: chunk.text,
    };
  });
}
