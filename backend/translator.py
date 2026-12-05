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
from typing import Awaitable, Callable

from google import genai
from google.genai import types

log = logging.getLogger(__name__)
transcripts = logging.getLogger("transcripts")  # written to logs/transcripts.log by main.py

MODEL = os.getenv("GEMINI_LIVE_MODEL", "gemini-3.5-live-translate-preview")
INPUT_MIME = "audio/pcm;rate=16000"
MAX_CONNECT_FAILURES = 3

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


class Translator:
    def __init__(self, api_key: str):
        self.client = genai.Client(api_key=api_key, http_options={"api_version": "v1beta"})

    async def interpret(
        self, mode: str, audio: AudioBuffer, send_json: SendJson, send_bytes: SendBytes
    ) -> None:
        """Runs until cancelled, reconnecting the Live session as needed."""
        handle: str | None = None
        pending: bytes | None = None  # chunk whose send failed, retried after reconnect
        failures = 0

        while True:
            try:
                async with self.client.aio.live.connect(
                    model=MODEL, config=build_config(mode, handle)
                ) as session:
                    failures = 0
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
                failures += 1
                log.warning("Live session ended (%s), attempt %d", exc, failures)
                if failures >= MAX_CONNECT_FAILURES:
                    raise
                await asyncio.sleep(0.5 * failures)

            await send_json({"type": "status", "state": "reconnecting"})
