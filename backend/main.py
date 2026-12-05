import asyncio
import json
import logging
import os
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")

from fastapi import FastAPI, WebSocket, WebSocketDisconnect  # noqa: E402
from fastapi.staticfiles import StaticFiles  # noqa: E402

from translator import MODES, MODEL, AudioBuffer, Translator  # noqa: E402

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("realtimevoice")

# Heard/spoken text with timestamps, for diagnosing translation quality and echo.
(ROOT / "logs").mkdir(exist_ok=True)
_transcript_file = logging.FileHandler(ROOT / "logs" / "transcripts.log", encoding="utf-8")
_transcript_file.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
logging.getLogger("transcripts").addHandler(_transcript_file)

app = FastAPI(title="Realtime Voice Translator")
_use_vertex = os.getenv("USE_VERTEX_AI", "").lower() in ("1", "true", "yes")
translator = Translator(
    api_key=os.getenv("GEMINI_API_KEY"),
    vertex_project=os.getenv("GOOGLE_CLOUD_PROJECT") if _use_vertex else None,
    vertex_location=os.getenv("GOOGLE_CLOUD_LOCATION", "global"),
)


@app.get("/api/health")
async def health():
    return {"status": "ok", "model": MODEL, "backends": translator.backend_names, "modes": list(MODES)}


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    """Client protocol:
    -> {"type": "start", "mode": "hi-ta"}   start listening (or switch language)
    -> <binary PCM16 mono 16 kHz>           continuous mic audio while listening
    -> {"type": "stop"}                     stop listening
    <- <binary PCM16 mono 24 kHz>           translated speech
    <- {"type": "input_transcript" | "output_transcript", "text": ...}
    <- {"type": "status", "state": "live" | "reconnecting" | "stopped"}
    <- {"type": "error", "message": ...}
    """
    await ws.accept()
    send_lock = asyncio.Lock()
    audio: AudioBuffer | None = None
    session: asyncio.Task | None = None

    async def send_json(payload: dict) -> None:
        async with send_lock:
            await ws.send_text(json.dumps(payload))

    async def send_bytes(data: bytes) -> None:
        async with send_lock:
            await ws.send_bytes(data)

    async def interpret(mode: str, buffer: AudioBuffer) -> None:
        try:
            await translator.interpret(mode, buffer, send_json, send_bytes)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.exception("Interpretation session failed")
            try:
                await send_json({"type": "error", "message": str(exc)})
            except Exception:
                pass

    def stop_session() -> None:
        nonlocal audio, session
        if session and not session.done():
            session.cancel()
        audio = session = None

    try:
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break
            if msg.get("bytes") is not None:
                if audio is not None:
                    audio.put(msg["bytes"])
                continue

            data = json.loads(msg.get("text") or "{}")
            if data.get("type") == "start":
                mode = data.get("mode")
                if mode not in MODES:
                    await send_json({"type": "error", "message": f"Unknown mode: {mode}"})
                    continue
                stop_session()
                audio = AudioBuffer()
                session = asyncio.create_task(interpret(mode, audio))
            elif data.get("type") == "stop":
                stop_session()
                await send_json({"type": "status", "state": "stopped"})
    except WebSocketDisconnect:
        pass
    finally:
        stop_session()


dist = ROOT / "frontend" / "dist"
if dist.is_dir():
    app.mount("/", StaticFiles(directory=dist, html=True), name="frontend")
