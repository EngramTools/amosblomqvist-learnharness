/** A microphone and Web Audio graph for tests that press Record and Stop. */
type FakeProcessor = { onaudioprocess: ((event: unknown) => void) | null; connect(): void; disconnect(): void };

/** The installed fake microphone: feed audio, then put the browser globals back. */
export type Capture = {
  /** Deliver one captured audio block, as the browser would while recording. */
  speak(samples: number): void;
  restore(): void;
};

export async function settle(): Promise<void> {
  for (let round = 0; round < 3; round++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

export function installCapture(): Capture {
  const processors: FakeProcessor[] = [];
  const stream = { getTracks: () => [{ stop() {} }] } as unknown as MediaStream;
  class FakeAudioContext {
    sampleRate = 16_000;
    state = "running";
    destination = {};
    resume() { return Promise.resolve(); }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createScriptProcessor() {
      const processor: FakeProcessor = { onaudioprocess: null, connect() {}, disconnect() {} };
      processors.push(processor);
      return processor;
    }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    close() { return Promise.resolve(); }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  Object.defineProperty(globalThis, "AudioContext", { value: FakeAudioContext, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: { getUserMedia: () => Promise.resolve(stream) } },
  });
  return {
    /** Deliver one captured audio block, as the browser would while recording. */
    speak(samples: number) {
      const block = new Float32Array(samples).fill(0.25);
      processors.at(-1)!.onaudioprocess!({ inputBuffer: { getChannelData: () => block } });
    },
    restore() {
      Object.defineProperty(globalThis, "AudioContext", previous ?? { value: undefined, configurable: true, writable: true });
    },
  };
}
