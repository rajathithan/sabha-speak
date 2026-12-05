import { useCallback, useEffect, useRef, useState } from 'react'
import { MicRecorder, PcmPlayer } from './audio.js'
import MicIcon from './MicIcon.jsx'

const MODES = [
  { value: 'hi-ta', label: 'Hindi → Tamil' },
  { value: 'ta-hi', label: 'Tamil → Hindi' },
  { value: 'en-ta', label: 'English → Tamil' },
]

const STATUS_TEXT = {
  connecting: 'Connecting…',
  off: 'Tap the mic to start translating',
  starting: 'Starting…',
  live: 'Listening — translation plays when the speaker pauses',
  speaking: 'Speaking translation — mic paused',
  reconnecting: 'Reconnecting…',
  offline: 'Server unavailable — retrying…',
}

const CAPTION_CHARS = 220
const PAUSE_MS = 2500// this much quiet means the speaker finished and is waiting for the translation
const SPEECH_RMS = 300 // minimum mic level that counts as speech

// Keep only the end of a growing transcript, cut at a word boundary.
function tail(text) {
  if (text.length <= CAPTION_CHARS) return text
  const cut = text.slice(-CAPTION_CHARS)
  const space = cut.indexOf(' ')
  return '…' + (space > 0 ? cut.slice(space + 1) : cut)
}

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  return `${proto}://${location.host}/ws`
}

export default function App() {
  const [mode, setMode] = useState(() => localStorage.getItem('mode') || 'hi-ta')
  const [phase, setPhase] = useState('connecting')
  const [heard, setHeard] = useState('')
  const [spoken, setSpoken] = useState('')
  const [error, setError] = useState('')
  const [backlog, setBacklog] = useState(0)

  const wsRef = useRef(null)
  const playerRef = useRef(null)
  const recorderRef = useRef(null)
  const micRef = useRef(null)
  const liveRef = useRef(false) // user wants to be listening
  const modeRef = useRef(mode)
  const speechAtRef = useRef(0) // performance.now() when the speaker was last heard
  const noiseFloorRef = useRef(SPEECH_RMS)

  const send = (payload) => {
    const ws = wsRef.current
    if (ws?.readyState === WebSocket.OPEN) ws.send(payload)
  }

  if (!playerRef.current) {
    playerRef.current = new PcmPlayer(24000)
    recorderRef.current = new MicRecorder((pcm) => {
      if (!pcm.byteLength) return
      const player = playerRef.current
      // Echo guard: while the translation plays on the loudspeaker the mic would hear
      // it and translate it again (in a loop), so send silence instead.
      const muted = player.audible()
      send(muted ? new ArrayBuffer(pcm.byteLength) : pcm)

      const s = new Int16Array(pcm)
      let sum = 0
      for (let i = 0; i < s.length; i++) sum += s[i] * s[i]
      const rms = Math.sqrt(sum / s.length)
      if (!muted) {
        // Speech = well above the room's noise floor, which drifts up slowly and drops fast.
        const floor = noiseFloorRef.current
        noiseFloorRef.current = rms < floor ? rms : floor + (rms - floor) * 0.002
        if (rms > Math.max(SPEECH_RMS, floor * 4)) speechAtRef.current = performance.now()
      }
      // Consecutive interpretation: play the held translation once the speaker pauses,
      // and keep appending to a playback that is already under way.
      if (player.hasPending && (player.audible(0) || performance.now() - speechAtRef.current > PAUSE_MS)) {
        player.flush()
      }
      // Drive the glow from the input level.
      const level = muted ? 0 : Math.min(1, rms / 6000)
      micRef.current?.style.setProperty('--level', level.toFixed(2))
    })
  }

  const resetOutput = () => {
    playerRef.current.stop()
    setHeard('')
    setSpoken('')
  }

  const stopListening = useCallback((message = '') => {
    liveRef.current = false
    recorderRef.current.stop()
    send(JSON.stringify({ type: 'stop' }))
    micRef.current?.style.setProperty('--level', '0')
    setHeard('')
    setSpoken('')
    setError(message)
    setPhase(wsRef.current?.readyState === WebSocket.OPEN ? 'off' : 'offline')
  }, [])

  useEffect(() => {
    let closed = false
    let retry

    const connect = () => {
      const ws = new WebSocket(wsUrl())
      ws.binaryType = 'arraybuffer'
      wsRef.current = ws
      ws.onopen = () => {
        if (liveRef.current) {
          // Socket dropped mid-speech: pick up where we left off.
          ws.send(JSON.stringify({ type: 'start', mode: modeRef.current }))
          setPhase('reconnecting')
        } else {
          setPhase('off')
        }
      }
      ws.onclose = () => {
        if (closed) return
        setPhase(liveRef.current ? 'reconnecting' : 'offline')
        retry = setTimeout(connect, 1500)
      }
      ws.onmessage = ({ data }) => {
        if (data instanceof ArrayBuffer) {
          if (liveRef.current) playerRef.current.enqueue(data)
          return
        }
        const msg = JSON.parse(data)
        if (msg.type === 'input_transcript') {
          // The model is still hearing words, so the speaker hasn't paused yet
          // (covers a quiet speaker the mic level check misses).
          speechAtRef.current = performance.now()
          setHeard((t) => tail(t + msg.text))
        }
        else if (msg.type === 'output_transcript') setSpoken((t) => tail(t + msg.text))
        else if (msg.type === 'status' && liveRef.current) {
          if (msg.state === 'live') setPhase((p) => (p === 'speaking' ? p : 'live'))
          else if (msg.state === 'reconnecting') setPhase('reconnecting')
        } else if (msg.type === 'error') {
          stopListening(msg.message)
        }
      }
    }

    connect()
    return () => {
      closed = true
      clearTimeout(retry)
      wsRef.current?.close()
    }
  }, [stopListening])

  // Track whether translated speech is audible (mic paused) and how far it trails.
  useEffect(() => {
    let wasMuted = false
    const id = setInterval(() => {
      const player = playerRef.current
      setBacklog(player.backlog)
      if (liveRef.current) {
        const speaking = player.audible(0)
        setPhase((p) => (p === 'live' || p === 'speaking' ? (speaking ? 'speaking' : 'live') : p))
        // Playback finished and the mic reopened: clear that sentence's captions before
        // the next one. Uses the mic's echo tail, so short gaps between phrases don't count.
        const muted = player.audible()
        if (wasMuted && !muted) {
          setHeard('')
          setSpoken('')
        }
        wasMuted = muted
      } else {
        wasMuted = false
      }
    }, 200)
    return () => clearInterval(id)
  }, [])

  const startListening = async () => {
    if (wsRef.current?.readyState !== WebSocket.OPEN) {
      setError('Not connected to the server yet.')
      return
    }
    liveRef.current = true
    playerRef.current.unlock() // resume output audio inside the user gesture
    resetOutput()
    setError('')
    setPhase('starting')
    send(JSON.stringify({ type: 'start', mode: modeRef.current }))
    try {
      await recorderRef.current.start()
    } catch (err) {
      stopListening(`Microphone unavailable: ${err.message}`)
    }
  }

  const toggle = () => (liveRef.current ? stopListening() : startListening())

  const changeMode = (value) => {
    setMode(value)
    modeRef.current = value
    localStorage.setItem('mode', value)
    if (liveRef.current) {
      resetOutput()
      send(JSON.stringify({ type: 'start', mode: value }))
      setPhase('starting')
    }
  }

  const live = phase === 'live' || phase === 'speaking'

  return (
    <main className={`app phase-${phase}`}>
      <header className="brand">
        <h1>Sabha Speak</h1>
      </header>

      <div className="stage">
        <div className="picker">
          <select value={mode} onChange={(e) => changeMode(e.target.value)} aria-label="Translation">
            {MODES.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </div>
        <button
          ref={micRef}
          className="mic"
          aria-label={liveRef.current ? 'Stop translating' : 'Start translating'}
          aria-pressed={liveRef.current}
          onClick={toggle}
        >
          <span className="glow" />
          <MicIcon />
        </button>

        <p className="status">
          {error || STATUS_TEXT[phase]}
          {live && backlog > 3 && <span className="behind"> · {Math.round(backlog)}s of translation waiting</span>}
        </p>
        <div className="captions" aria-live="polite">
          {heard && <p className="heard">{heard}</p>}
          {spoken && <p className="spoken">{spoken}</p>}
        </div>
      </div>
    </main>
  )
}
