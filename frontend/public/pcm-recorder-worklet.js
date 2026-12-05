// Captures mic audio at the context's native rate, downsamples to 16 kHz mono
// and posts ~100 ms chunks of PCM16 (ArrayBuffer) while recording is on.
const TARGET_RATE = 16000
const CHUNK_SAMPLES = 1600

class PcmRecorder extends AudioWorkletProcessor {
  constructor() {
    super()
    this.ratio = sampleRate / TARGET_RATE
    this.recording = false
    this.reset()
    this.port.onmessage = ({ data }) => {
      if (data === 'start') {
        this.reset()
        this.recording = true
      } else if (data === 'stop') {
        this.recording = false
        this.flush(true)
      }
    }
  }

  reset() {
    this.out = new Int16Array(CHUNK_SAMPLES)
    this.outLen = 0
    this.acc = 0 // running sum of input samples for the current output sample
    this.accCount = 0
    this.pos = 0 // fractional input position within the current output sample
  }

  flush(final) {
    if (this.outLen > 0 || final) {
      const chunk = this.out.slice(0, this.outLen)
      this.port.postMessage({ pcm: chunk.buffer, final }, [chunk.buffer])
    }
    this.outLen = 0
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (!this.recording || !channel) return true

    // Box-filter downsampling: average all input samples that fall in each output slot.
    for (let i = 0; i < channel.length; i++) {
      this.acc += channel[i]
      this.accCount++
      this.pos += 1
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio
        const s = Math.max(-1, Math.min(1, this.acc / this.accCount))
        this.out[this.outLen++] = s < 0 ? s * 0x8000 : s * 0x7fff
        this.acc = 0
        this.accCount = 0
        if (this.outLen === CHUNK_SAMPLES) this.flush(false)
      }
    }
    return true
  }
}

registerProcessor('pcm-recorder', PcmRecorder)
