"""Continuous speech-to-speech interpretation on the Gemini Live Translate model.

While the client is listening, one Live session stays open and mic audio is
streamed into it non-stop; the model detects the source language and speaks the
translation phrase by phrase as the speaker talks. Live sessions are recycled by
the server every few minutes, so the session is transparently resumed with the
latest resumption handle (on GoAway or a dropped connection) for long speeches.

Speech already in the target language is ignored (echo_target_language=False),
which keeps the translation coming out of a loudspeaker from being re-translated
when the mic picks it up.
"""

import asyncio
import logging
import os
import time
from dataclasses import dataclass
from typing import Awaitable, Callable

from google import genai
from google.genai import types

log = logging.getLogger(__name__)
transcripts = logging.getLogger("transcripts")  # written to logs/transcripts.log by main.py

MODEL = os.getenv("GEMINI_LIVE_MODEL", "gemini-3.5-live-translate-preview")
INPUT_MIME = "audio/pcm;rate=16000"
MAX_CONNECT_FAILURES = 3
# After Vertex AI rate-limits us, new sessions go straight to the fallback for this long.
VERTEX_COOLDOWN_S = float(os.getenv("VERTEX_COOLDOWN_SECONDS", "60"))
_RATE_LIMIT_MARKERS = ("429", "resource_exhausted", "resource exhausted", "rate limit", "quota")

# mode -> (source label, target BCP-47 code). The model auto-detects the source.
MODES = {
    "ta-hi": ("Tamil", "hi"),
    "hi-ta": ("Hindi", "ta"),
    "en-ta": ("English", "ta"),
}

SendJson = Callable[[dict], Awaitable[None]]
SendBytes = Callable[[bytes], Awaitable[None]]


class AudioBuffer:
    """Mic audio waiting to be sent; keeps at most `max_chunks` (~100 ms each) so a
    long reconnect doesn't replay stale speech."""

    def __init__(self, max_chunks: int = 100):
        self.queue: asyncio.Queue[bytes] = asyncio.Queue()
        self.max_chunks = max_chunks

    def put(self, chunk: bytes) -> None:
        if self.queue.qsize() >= self.max_chunks:
            self.queue.get_nowait()
        self.queue.put_nowait(chunk)

    async def get(self) -> bytes:
        return await self.queue.get()


def build_config(mode: str, handle: str | None) -> types.LiveConnectConfig:
    return types.LiveConnectConfig(
        response_modalities=[types.Modality.AUDIO],
        input_audio_transcription=types.AudioTranscriptionConfig(),
        output_audio_transcription=types.AudioTranscriptionConfig(),
        translation_config=types.TranslationConfig(
            target_language_code=MODES[mode][1],
            echo_target_language=False,
        ),
        session_resumption=types.SessionResumptionConfig(handle=handle),
        context_window_compression=types.ContextWindowCompressionConfig(
            sliding_window=types.SlidingWindow()
        ),
    )


@dataclass
class Backend:
    name: str
    client: genai.Client


def is_rate_limit(exc: BaseException) -> bool:
    """True for quota / rate-limit errors, whether raised as an HTTP 429 APIError or
    as a Live WebSocket close whose reason carries RESOURCE_EXHAUSTED."""
    if getattr(exc, "code", None) == 429:
        return True
    text = str(exc).lower()
    return any(marker in text for marker in _RATE_LIMIT_MARKERS)


class Translator:
    """Connects to Live Translate on Vertex AI first and falls back to the Gemini API
    (API key) when Vertex AI is rate-limited. Either one alone also works."""

    def __init__(
        self,
        api_key: str | None = None,
        vertex_project: str | None = None,
        vertex_location: str = "global",
    ):
        self.backends: list[Backend] = []
        if vertex_project:
            # Uses the runtime's service account (Application Default Credentials).
            self.backends.append(Backend("vertex-ai", genai.Client(
                vertexai=True, project=vertex_project, location=vertex_location)))
        if api_key:
            self.backends.append(Backend("gemini-api", genai.Client(
                vertexai=False, api_key=api_key, http_options={"api_version": "v1beta"})))
        if not self.backends:
            raise RuntimeError("Set GOOGLE_CLOUD_PROJECT with USE_VERTEX_AI=true, or GEMINI_API_KEY")
        self._vertex_cooldown_until = 0.0
        log.info("Live Translate backends, in order: %s", ", ".join(b.name for b in self.backends))

    @property
    def backend_names(self) -> list[str]:
        return [b.name for b in self.backends]

    def _first_backend(self) -> int:
        """Index of the backend a new session starts on."""
        if (len(self.backends) > 1 and self.backends[0].name == "vertex-ai"
                and time.monotonic() < self._vertex_cooldown_until):
            return 1
        return 0

    async def interpret(
        self, mode: str, audio: AudioBuffer, send_json: SendJson, send_bytes: SendBytes
    ) -> None:
        """Runs until cancelled, reconnecting the Live session as needed."""
        handle: str | None = None
        pending: bytes | None = None  # chunk whose send failed, retried after reconnect
        failures = 0
        current = self._first_backend()

        while True:
            backend = self.backends[current]
            try:
                async with backend.client.aio.live.connect(
                    model=MODEL, config=build_config(mode, handle)
                ) as session:
                    failures = 0
                    log.info("Live session open on %s (%s)", backend.name, mode)
                    await send_json({"type": "status", "state": "live"})

                    async def pump_audio() -> None:
                        nonlocal pending
                        while True:
                            pending = pending or await audio.get()
                            await session.send_realtime_input(
                                audio=types.Blob(data=pending, mime_type=INPUT_MIME)
                            )
                            pending = None

                    async def relay_responses() -> None:
                        nonlocal handle
                        while True:
                            async for msg in session.receive():
                                update = msg.session_resumption_update
                                if update and update.resumable and update.new_handle:
                                    handle = update.new_handle
                                if msg.go_away:
                                    log.info("GoAway (time left %s), resuming", msg.go_away.time_left)
                                    return
                                content = msg.server_content
                                if not content:
                                    continue
                                if content.input_transcription and content.input_transcription.text:
                                    transcripts.info("IN  %s", content.input_transcription.text)
                                    await send_json({"type": "input_transcript", "text": content.input_transcription.text})
                                if content.output_transcription and content.output_transcription.text:
                                    transcripts.info("OUT %s", content.output_transcription.text)
                                    await send_json({"type": "output_transcript", "text": content.output_transcription.text})
                                if content.model_turn:
                                    for part in content.model_turn.parts or []:
                                        if part.inline_data and part.inline_data.data:
                                            await send_bytes(part.inline_data.data)

                    tasks = [asyncio.create_task(pump_audio()), asyncio.create_task(relay_responses())]
                    try:
                        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                    finally:
                        for t in tasks:
                            t.cancel()
                    for t in done:
                        if t.exception():
                            raise t.exception()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                if is_rate_limit(exc) and current + 1 < len(self.backends):
                    if backend.name == "vertex-ai":
                        self._vertex_cooldown_until = time.monotonic() + VERTEX_COOLDOWN_S
                    nxt = self.backends[current + 1].name
                    log.warning("%s rate-limited (%s); falling back to %s", backend.name, exc, nxt)
                    current += 1
                    handle = None  # resumption handles don't carry across backends
                    await send_json({"type": "status", "state": "reconnecting"})
                    continue
                failures += 1
                log.warning("Live session on %s ended (%s), attempt %d", backend.name, exc, failures)
                if failures >= MAX_CONNECT_FAILURES:
                    raise
                await asyncio.sleep(0.5 * failures)

            await send_json({"type": "status", "state": "reconnecting"})
