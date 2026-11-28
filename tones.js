/* MMM-Miele tone synthesizer.
 * Shared by the mirror (MMM-Miele.js) and the settings page (public/settings.html).
 * Tones are generated with the Web Audio API, so no sound files are needed.
 * Custom files from the module's sounds/ folder are played with an <audio> element.
 */
(function (root) {
  // Each note: [frequency in Hz (0 = rest), duration in seconds]
  const TONES = {
    chime: { label: "Chime", wave: "sine", notes: [[1046.5, 0.25], [1318.5, 0.25], [1568, 0.6]] },
    dingdong: { label: "Ding-Dong", wave: "sine", notes: [[659.3, 0.5], [523.3, 0.8]] },
    beep: { label: "Beep", wave: "square", notes: [[880, 0.15], [0, 0.1], [880, 0.15], [0, 0.1], [880, 0.15]] },
    melody: {
      label: "Melody",
      wave: "triangle",
      notes: [[523.3, 0.18], [659.3, 0.18], [784, 0.18], [1046.5, 0.3], [0, 0.08], [784, 0.18], [1046.5, 0.5]]
    },
    bell: { label: "Bell", wave: "sine", notes: [[1760, 1.2]] },
    alarm: { label: "Alarm", wave: "sawtooth", notes: [[988, 0.2], [740, 0.2], [988, 0.2], [740, 0.2], [988, 0.2], [740, 0.2]] }
  };

  const REPEAT_GAP = 0.6;
  let audioContext = null;
  let currentAudio = null;

  function getContext() {
    const Ctx = root.AudioContext || root.webkitAudioContext;
    if (!Ctx) {
      return null;
    }
    if (!audioContext) {
      audioContext = new Ctx();
    }
    if (audioContext.state === "suspended") {
      audioContext.resume().catch(() => {});
    }
    return audioContext;
  }

  function clampVolume(volume) {
    const v = Number(volume);
    if (Number.isNaN(v)) {
      return 0.7;
    }
    return Math.min(1, Math.max(0, v / 100));
  }

  function playSynth(toneId, volume, repeat) {
    const tone = TONES[toneId] || TONES.chime;
    const ctx = getContext();
    if (!ctx) {
      return false;
    }

    const gainValue = clampVolume(volume) * (tone.wave === "sine" || tone.wave === "triangle" ? 0.6 : 0.25);
    let t = ctx.currentTime + 0.05;

    for (let r = 0; r < repeat; r += 1) {
      for (const [freq, duration] of tone.notes) {
        if (freq > 0) {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = tone.wave;
          osc.frequency.setValueAtTime(freq, t);
          gain.gain.setValueAtTime(0.0001, t);
          gain.gain.exponentialRampToValueAtTime(Math.max(gainValue, 0.0002), t + 0.015);
          gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
          osc.connect(gain).connect(ctx.destination);
          osc.start(t);
          osc.stop(t + duration + 0.02);
        }
        t += duration;
      }
      t += REPEAT_GAP;
    }
    return true;
  }

  function playFile(url, volume, repeat) {
    if (currentAudio) {
      currentAudio.pause();
    }
    const audio = new Audio(url);
    currentAudio = audio;
    audio.volume = clampVolume(volume);
    let played = 1;
    audio.addEventListener("ended", () => {
      if (played < repeat && currentAudio === audio) {
        played += 1;
        audio.currentTime = 0;
        audio.play().catch(() => {});
      }
    });
    return audio.play().then(() => true, (error) => {
      console.log("[MMM-Miele] Could not play sound file:", error && error.message);
      return false;
    });
  }

  /**
   * settings: { tone, volume (0-100), repeat (1-10) }
   * fileBaseUrl: URL prefix for custom files, e.g. "/modules/MMM-Miele/sounds/"
   */
  function play(settings, fileBaseUrl) {
    const s = settings || {};
    const repeat = Math.min(10, Math.max(1, parseInt(s.repeat, 10) || 1));
    const tone = String(s.tone || "chime");

    if (tone.startsWith("file:")) {
      const name = tone.slice(5);
      return playFile(`${fileBaseUrl || "/modules/MMM-Miele/sounds/"}${encodeURIComponent(name)}`, s.volume, repeat);
    }
    return playSynth(tone, s.volume, repeat);
  }

  root.MMMMieleTones = {
    TONES,
    play,
    list: function () {
      return Object.keys(TONES).map((id) => ({ id, label: TONES[id].label }));
    }
  };
})(typeof window !== "undefined" ? window : this);
