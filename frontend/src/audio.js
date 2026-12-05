// Mic capture (PCM16 @ 16 kHz) and gapless playback of PCM16 @ 24 kHz.

export class MicRecorder {
  constructor(onChunk) {
    this.onChunk = onChunk
    this.ready = null
  }

  // Must be called from a user gesture the first time (mic permission + AudioContext).
  init() {
    this.ready ??= (async () => {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
      const ctx = new AudioContext()
      await ctx.audioWorklet.addModule('/pcm-recorder-worklet.js')
      const node = new AudioWorkletNode(ctx, 'pcm-recorder')
      node.port.onmessage = ({ data }) => this.onChunk(data.pcm, data.final)
      ctx.createMediaStreamSource(stream).connect(node)
      this.ctx = ctx
      this.node = node
    })().catch((err) => {
      this.ready = null
      throw err
    })
    return this.ready
  }

  async start() {
    await this.init()
    if (this.ctx.state === 'suspended') await this.ctx.resume()
    this.node.port.postMessage('start')
  }

  // The worklet answers with a final (possibly empty) chunk with final=true.
  stop() {
    this.node?.port.postMessage('stop')
  }
}

const LOUD_RMS = 200 // translated speech measures > 2000, the model's silence 0-20
const ECHO_TAIL = 0.7 // seconds the mic stays muted after translated speech ends
const MAX_TAIL = 3

// Plays the translation consecutively, like an interpreter: chunks are held while
// the speaker talks and played in one go (via flush) once they pause. The translate
// model streams audio non-stop with digital silence between phrases; held silence is
// trimmed to one short gap so the playback doesn't carry the speaker's own pauses.
export class PcmPlayer {
  constructor(sampleRate = 24000) {
    this.sampleRate = sampleRate
    this.ctx = null
    this.nextTime = 0
    this.sources = new Set()
    this.pending = [] // held { pcm, loud } chunks, waiting for the speaker to pause
    this.lastKeptLoud = false
    this.loud = [] // [start, end] context times of scheduled chunks containing speech
  }

  unlock() {
    this.ctx ??= new AudioContext({ sampleRate: this.sampleRate })
    if (this.ctx.state === 'suspended') this.ctx.resume()
  }

  // Seconds of translated speech held or queued but not yet heard.
  get backlog() {
    const held = this.pending.reduce((s, c) => s + c.pcm.length, 0) / this.sampleRate
    return held + (this.ctx ? Math.max(0, this.nextTime - this.ctx.currentTime) : 0)
  }

  get hasPending() {
    return this.pending.some((c) => c.loud)
  }

  // True while translated speech is coming out of the speaker, or ended less than
  // `tail` seconds ago. The tail covers room reverb, the mic's capture delay and the
  // ~100 ms mic chunk, on top of the device's output delay (large on Bluetooth).
  audible(tail = ECHO_TAIL) {
    if (!this.ctx) return false
    const now = this.ctx.currentTime
    const delay = (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0)
    // Prune by a fixed horizon so a short-tail check can't drop intervals a longer one needs.
    while (this.loud.length && this.loud[0][1] + MAX_TAIL < now) this.loud.shift()
    return this.loud.some(([start, end]) => now >= start && now < end + delay + tail)
  }

  enqueue(arrayBuffer) {
    const pcm = new Int16Array(arrayBuffer)
    if (!pcm.length) return
    let sumSq = 0
    for (let i = 0; i < pcm.length; i++) sumSq += pcm[i] * pcm[i]
    const loud = Math.sqrt(sumSq / pcm.length) > LOUD_RMS
    // Keep one silent chunk after speech as the gap between phrases; drop the rest.
    if (!loud && !this.lastKeptLoud) return
    this.lastKeptLoud = loud
    this.pending.push({ pcm, loud })
  }

  // Schedule everything held, right after whatever is already playing.
  flush() {
    if (!this.pending.length) return
    this.unlock()
    for (const { pcm, loud } of this.pending) {
      const buffer = this.ctx.createBuffer(1, pcm.length, this.sampleRate)
      const data = buffer.getChannelData(0)
      for (let i = 0; i < pcm.length; i++) data[i] = pcm[i] / 0x8000
      const src = this.ctx.createBufferSource()
      src.buffer = buffer
      src.connect(this.ctx.destination)
      // Small lead-in on the first chunk absorbs scheduling jitter.
      this.nextTime = Math.max(this.nextTime, this.ctx.currentTime + 0.05)
      src.start(this.nextTime)
      if (loud) this.loud.push([this.nextTime, this.nextTime + buffer.duration])
      this.nextTime += buffer.duration
      this.sources.add(src)
      src.onended = () => this.sources.delete(src)
    }
    this.pending = []
  }

  stop() {
    for (const src of this.sources) {
      src.onended = null
      src.stop()
    }
    this.sources.clear()
    this.pending = []
    this.lastKeptLoud = false
    this.nextTime = 0
    this.loud = []
  }
}
