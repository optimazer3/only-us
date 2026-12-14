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
    const tones = kind === 'hug'
      ? [[392, 0, .068], [523.25, .055, .048], [659.25, .115, .034], [783.99, .18, .018]] as const
      : [[587.33, 0, .063], [493.88, .082, .050], [440, .164, .043], [880, .18, .013]] as const;
    const base = context.currentTime + .012;
    for (const [index, [frequency, delay, level]] of tones.entries()) {
      const start = base + delay;
      const end = start + (index < 2 ? .23 : .28);
      const note = context.createOscillator();
      const volume = context.createGain();
      note.type = index === 0 ? 'triangle' : 'sine';
      note.frequency.value = frequency;
      volume.gain.setValueAtTime(0.0001, start);
      volume.gain.exponentialRampToValueAtTime(level, start + .018);
      volume.gain.exponentialRampToValueAtTime(level / 3, start + .075);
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
