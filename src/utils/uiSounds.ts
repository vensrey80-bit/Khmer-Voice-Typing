let sharedAudioCtx: AudioContext | null = null;
let lastHoverSoundAt = 0;
let unlockerInstalled = false;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ||
    (window as Window & { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
    sharedAudioCtx = new Ctor();
  }
  return sharedAudioCtx;
}

export function installUiAudioUnlocker(): () => void {
  if (typeof window === "undefined" || unlockerInstalled) {
    return () => {};
  }
  unlockerInstalled = true;

  const unlock = () => {
    const ctx = getAudioContext();
    if (ctx && ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
  };

  window.addEventListener("pointerdown", unlock, { passive: true });
  window.addEventListener("keydown", unlock, { passive: true });

  return () => {
    window.removeEventListener("pointerdown", unlock);
    window.removeEventListener("keydown", unlock);
    unlockerInstalled = false;
  };
}

export function playNavSlideSound(variant: "hover" | "select" = "hover"): void {
  const ctx = getAudioContext();
  if (!ctx) return;

  const nowMs = performance.now();
  if (variant === "hover") {
    if (nowMs - lastHoverSoundAt < 55) return;
    lastHoverSoundAt = nowMs;
  }

  const scheduleTone = () => {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const overtone = ctx.createOscillator();
    const gain = ctx.createGain();

    if (variant === "select") {
      osc.type = "sine";
      osc.frequency.setValueAtTime(580, now);
      osc.frequency.exponentialRampToValueAtTime(920, now + 0.065);

      overtone.type = "triangle";
      overtone.frequency.setValueAtTime(1160, now);
      overtone.frequency.exponentialRampToValueAtTime(1480, now + 0.055);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.065, now + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.085);

      osc.connect(gain);
      overtone.connect(gain);
      gain.connect(ctx.destination);

      osc.start(now);
      overtone.start(now);
      osc.stop(now + 0.09);
      overtone.stop(now + 0.09);
    } else {
      osc.type = "sine";
      osc.frequency.setValueAtTime(480, now);
      osc.frequency.exponentialRampToValueAtTime(760, now + 0.048);

      overtone.type = "triangle";
      overtone.frequency.setValueAtTime(960, now);
      overtone.frequency.exponentialRampToValueAtTime(1240, now + 0.042);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.042, now + 0.006);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.06);

      osc.connect(gain);
      overtone.connect(gain);
      gain.connect(ctx.destination);

      osc.start(now);
      overtone.start(now);
      osc.stop(now + 0.065);
      overtone.stop(now + 0.065);
    }
  };

  if (ctx.state === "suspended") {
    void ctx
      .resume()
      .then(() => {
        if (ctx.state === "running") scheduleTone();
      })
      .catch(() => {});
    return;
  }

  scheduleTone();
}
