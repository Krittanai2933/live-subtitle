// AudioWorklet: รับเสียงจากไมค์ (Float32) สะสมเป็นก้อน แล้วแปลงเป็น Int16 PCM
// ส่งกลับไป main thread เพื่อยิงเข้า WebSocket -> Deepgram (linear16, 16kHz)
class PCMWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = [];
    this.targetSamples = 2048; // ~128ms ที่ 16kHz
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channel = input[0];

    for (let i = 0; i < channel.length; i++) {
      this.buffer.push(channel[i]);
    }

    if (this.buffer.length >= this.targetSamples) {
      const chunk = this.buffer.splice(0, this.buffer.length);
      const int16 = new Int16Array(chunk.length);
      for (let i = 0; i < chunk.length; i++) {
        const s = Math.max(-1, Math.min(1, chunk[i]));
        int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.port.postMessage(int16.buffer, [int16.buffer]);
    }
    return true;
  }
}

registerProcessor('pcm-worklet', PCMWorklet);
