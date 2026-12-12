export type Signal = 'hug' | 'miss';

let audio: AudioContext | undefined;
let ready = Promise.resolve();

export function prepareSignalSound() {
  try {
    const Context = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Context) return;
    if (!audio || audio.state === 'closed') audio = new Context();
    ready = audio.state === 'running' ? Promise.resolve() : audio.resume().catch(() => undefined);
  } catch {
    // Audio is optional. A restriction on playback must not block sending.
  }
}

export function playSignalSound(kind: Signal) {
  const context = audio;
  const deadline = performance.now() + 500;
  void ready.then(() => {
    if (context && performance.now() < deadline) sound(context, kind);
  });
}

function sound(context: AudioContext, kind: Signal) {
  if (context.state !== 'running' || document.hidden) return;
  try {
    const tones = kind === 'hug' ? [392, 523.25] : [587.33, 440];
    for (const [index, frequency] of tones.entries()) {
      const start = context.currentTime + 0.012 + index * 0.091;
      const end = start + 0.17;
      const note = context.createOscillator();
      const volume = context.createGain();
      note.type = 'sine';
      note.frequency.value = frequency;
      volume.gain.setValueAtTime(0.0001, start);
      volume.gain.exponentialRampToValueAtTime(0.075, start + 0.025);
      volume.gain.exponentialRampToValueAtTime(0.0001, end);
      note.connect(volume);
      volume.connect(context.destination);
      note.onended = () => { note.disconnect(); volume.disconnect(); };
      note.start(start);
      note.stop(end);
    }
  } catch {
    // The device can suspend audio while the acknowledgement is in flight.
  }
}
