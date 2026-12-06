# Sabha Speak

Live consecutive speech interpretation (Hindi → Tamil, Tamil → Hindi, English → Tamil)
using the Gemini Live Translate model. React SPA + FastAPI WebSocket bridge, after
[the lablab.ai Gemini Live + FastAPI tutorial](https://lablab.ai/ai-tutorials/building-voice-agents-gemini-live-fastapi).

Built for a speech in a room, where the speaker pauses after each sentence for the
translation, as at an Indian rally. Tap the mic once and the app keeps listening. When the
speaker pauses for 2.5 s, it speaks the translation through the loudspeaker.

![Architecture: browser, FastAPI backend and Gemini Live Translate](diagrams/architecture.png)

The WebSocket protocol between the pieces:

```
Browser (React)                     FastAPI /ws                      Gemini Live Translate
tap mic  ── {"type":"start"} ────▶  open Live session  ───────────▶  translation_config(target)
mic      ── PCM16 16 kHz ───────▶  forward audio       ───────────▶  continuous audio in
speaker  ◀── PCM16 24 kHz ───────  relay audio         ◀───────────  translated speech
captions ◀── transcripts ────────  relay transcripts   ◀───────────  in/out transcription
                                   resume on GoAway / drop (session resumption handle)
tap mic  ── {"type":"stop"} ─────▶  close session
```

![Process flow: capture, translate, play back](diagrams/process-flow.png)

- **Model:** `gemini-3.5-live-translate-preview` auto-detects the source language and
  translates while the speaker talks.
- **Two routes to the model:** the backend connects through Vertex AI first, using its
  service account. If Vertex AI answers with a rate-limit error (429 /
  `RESOURCE_EXHAUSTED`), the session reconnects through the Gemini API with
  `GEMINI_API_KEY`, and new sessions skip Vertex AI for 60 s
  (`VERTEX_COOLDOWN_SECONDS`). Other errors are retried on the same route. With only one
  of the two configured, that one is used.
- **Consecutive playback:** the model translates phrase by phrase while the speaker talks,
  but the page holds the translated audio until the speaker pauses for 2.5 s. A pause
  means the mic level stays near the room's noise floor and no new input transcript
  arrives. The page then plays the held translation in one go, with the model's silent
  gaps between phrases trimmed out. This keeps the translation from talking over the
  speaker.
- **Captions before the audio:** the translated text is shown on screen the moment it
  arrives, phrase by phrase while the speaker is still talking; only the translated
  *audio* waits for the 2.5 s pause. Once the model has recognised a phrase, its
  translated caption follows in about 0.25 s (0.35 s at most, measured on the deployed
  app). The model needs a few words of context before it translates, so captions trail
  the speaker by a phrase rather than by a fixed delay. The audience can read the
  translation, with the original speech shown above it, before hearing it on the
  loudspeaker.
- **Loudspeaker echo:** if the mic hears the translation, the model re-translates the
  English words mixed into Tamil (numbers, loanwords) and loops forever. To prevent that,
  the page sends silence instead of mic audio while translated speech is playing. The mic
  stays muted for 0.7 s after it ends, plus the device's output delay. Audio counts as
  speech when its RMS is above 200, because the model streams digital silence between
  phrases. Speech during playback is not translated, so the speaker should wait for the
  translation to finish. The model is also set to ignore speech already in the output
  language (`echo_target_language=False`), and the browser's echo cancellation is on.
- **Transcript log:** every heard and spoken line is appended to `logs/transcripts.log`
  with a timestamp. On Cloud Run this file lives inside the container and is lost when
  an instance restarts; the regular app logs go to Cloud Logging.
- **Long speeches:** Live sessions are recycled every few minutes. The backend resumes them
  with the latest session handle, which takes about a second, and context-window
  compression keeps the session going without a time limit.
- **Nothing skipped:** translated audio is held and queued, never dropped. If more than 3 s
  is waiting to be played, the page shows how much.

## Project layout

```
backend/            FastAPI WebSocket bridge to Gemini Live (main.py, translator.py)
  Dockerfile        backend image (Python 3.12, uvicorn)
frontend/           React SPA (Vite)
  server/           Node server for Cloud Run: serves the built SPA, proxies /api and /ws
  Dockerfile        frontend image (Vite build + Node server)
deploy/
  cloudbuild.yaml   Cloud Build config used to build both images
diagrams/           Mermaid sources (.mmd) and rendered PNGs: architecture,
                    Google Cloud deployment, process flow, use cases
start.bat           local quick start on Windows
```

## Run locally

`.env` in the project root:

```
GEMINI_API_KEY=...
# optional
GEMINI_LIVE_MODEL=gemini-3.5-live-translate-preview
# optional: use Vertex AI first (needs `gcloud auth application-default login`)
USE_VERTEX_AI=true
GOOGLE_CLOUD_PROJECT=<your-gcp-project-id>
GOOGLE_CLOUD_LOCATION=global
```

Without `USE_VERTEX_AI`, the backend uses only the API key.

Quick start on Windows: double-click `start.bat`. It opens the backend (port 8010, or
`BACKEND_PORT` if set) and frontend (port 5175) in their own windows, then opens the browser.

Or manually — backend (uses the venv in the project root):

```
uv pip install -r backend/requirements.txt
cd backend
../Scripts/python -m uvicorn main:app --port 8010
```

Frontend (dev):

```
cd frontend
npm install
BACKEND_PORT=8010 npm run dev     # http://localhost:5175
```

Single-server option: `npm run build` in `frontend/`, then the backend serves the SPA at
http://localhost:8010.

## Use

![Use cases: presenter, speaker, audience and organizer](diagrams/use-case.png)

1. Pick the language pair from the dropdown above the mic.
2. Tap the mic. It turns green, and its glow follows the speaker's voice and turns blue while
   the translation is playing.
3. Tap again to stop. Changing the language while it's listening switches immediately.

For best results with a loudspeaker in the same room, keep the mic close to the speaker
(or the PA) and point the loudspeaker away from the mic.

## Deploy to Cloud Run

The app runs as two Cloud Run services:

| Service | Access | Runs as | Notes |
|---|---|---|---|
| `realtimevoice-frontend` | public (unauthenticated) | `realtimevoice-frontend` SA | serves the SPA, proxies `/api` and `/ws` to the backend |
| `realtimevoice-backend` | private | `realtimevoice-backend` SA | calls Live Translate on Vertex AI; Gemini API key (Secret Manager) as fallback |

![Google Cloud architecture: public Cloud Run frontend, private Cloud Run backend, Secret Manager, Artifact Registry, Cloud Logging, Vertex AI (primary) and the Gemini API (fallback)](diagrams/gcp-architecture.png)

The browser connects to `/ws` on the page's own host, so the backend is never reached
directly. The frontend server fetches an ID token for its service account from the
metadata server and adds it to every proxied request. Only the frontend's service account
has `roles/run.invoker` on the backend; anonymous calls to the backend get a 403.

- **Images** are stored in an Artifact Registry Docker repository named `realtimevoice`.
- **Builds** run in Cloud Build as a dedicated `realtimevoice-build` service account
  (read access to the Cloud Build source bucket, write access to the `realtimevoice`
  repository, log writer). See [deploy/cloudbuild.yaml](deploy/cloudbuild.yaml).
- **Vertex AI (primary):** the backend calls Live Translate on Vertex AI's `global`
  endpoint as its service account (`roles/aiplatform.user`), so no key is involved and
  usage is billed to the Google Cloud project. Enabled by the env vars
  `USE_VERTEX_AI=true`, `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION=global`.
- **API key (fallback):** lives in Secret Manager and is exposed to the backend as the
  `GEMINI_API_KEY` environment variable, used only when Vertex AI is rate-limited. Only
  the backend service account can read it. Pin a version number (`:1`) rather than
  `latest` so a new or destroyed version never changes the running key unexpectedly.
  No `.env` file goes into either image: `.dockerignore` and `.gcloudignore` exclude it.
- **Timeouts:** both services use a 3600 s request timeout so long WebSocket sessions
  aren't cut off, plus session affinity.

All commands below are PowerShell, run from the project root (on Windows, gcloud can fail
in Git Bash if it picks up the project venv's Python). Set these first:

```powershell
$P      = "<your-gcp-project-id>"
$REGION = "us-central1"
$SECRET = "<your-secret-name>"   # Secret Manager secret holding the Gemini API key
$REPO   = "$REGION-docker.pkg.dev/$P/realtimevoice"
```

### First-time setup

Create the secret first (in the console, or with
`gcloud secrets create $SECRET --data-file=-` and paste the key). Then:

```powershell
gcloud services enable run.googleapis.com artifactregistry.googleapis.com `
  cloudbuild.googleapis.com secretmanager.googleapis.com iam.googleapis.com `
  aiplatform.googleapis.com
gcloud artifacts repositories create realtimevoice --repository-format=docker --location=$REGION

gcloud iam service-accounts create realtimevoice-backend
gcloud iam service-accounts create realtimevoice-frontend
gcloud iam service-accounts create realtimevoice-build
$BACKEND_SA  = "realtimevoice-backend@$P.iam.gserviceaccount.com"
$FRONTEND_SA = "realtimevoice-frontend@$P.iam.gserviceaccount.com"
$BUILD_SA    = "realtimevoice-build@$P.iam.gserviceaccount.com"

gcloud secrets add-iam-policy-binding $SECRET `
  --member="serviceAccount:$BACKEND_SA" --role=roles/secretmanager.secretAccessor
gcloud projects add-iam-policy-binding $P `
  --member="serviceAccount:$BACKEND_SA" --role=roles/aiplatform.user
gcloud storage buckets add-iam-policy-binding "gs://${P}_cloudbuild" `
  --member="serviceAccount:$BUILD_SA" --role=roles/storage.objectViewer
gcloud artifacts repositories add-iam-policy-binding realtimevoice --location=$REGION `
  --member="serviceAccount:$BUILD_SA" --role=roles/artifactregistry.writer
gcloud projects add-iam-policy-binding $P `
  --member="serviceAccount:$BUILD_SA" --role=roles/logging.logWriter
```

The `${P}_cloudbuild` bucket is created by the first `gcloud builds submit`; if it doesn't
exist yet, run the backend build below once (it fails), add the bucket binding, then rerun.

Build and deploy the backend (private):

```powershell
gcloud builds submit backend --region=$REGION --config=deploy/cloudbuild.yaml `
  --substitutions=_IMAGE=$REPO/backend:v1
gcloud run deploy realtimevoice-backend --region=$REGION --image=$REPO/backend:v1 `
  --service-account=$BACKEND_SA --set-secrets="GEMINI_API_KEY=${SECRET}:1" `
  --set-env-vars="USE_VERTEX_AI=true,GOOGLE_CLOUD_PROJECT=$P,GOOGLE_CLOUD_LOCATION=global" `
  --no-allow-unauthenticated --timeout=3600 --concurrency=50 --memory=512Mi `
  --max-instances=5 --session-affinity
gcloud run services add-iam-policy-binding realtimevoice-backend --region=$REGION `
  --member="serviceAccount:$FRONTEND_SA" --role=roles/run.invoker
```

Then build and deploy the frontend (public), pointing it at the backend's URL:

```powershell
$BACKEND_URL = gcloud run services describe realtimevoice-backend --region=$REGION --format="value(status.url)"
gcloud builds submit frontend --region=$REGION --config=deploy/cloudbuild.yaml `
  --substitutions=_IMAGE=$REPO/frontend:v1
gcloud run deploy realtimevoice-frontend --region=$REGION --image=$REPO/frontend:v1 `
  --service-account=$FRONTEND_SA --set-env-vars="BACKEND_URL=$BACKEND_URL" `
  --allow-unauthenticated --timeout=3600 --concurrency=80 --memory=256Mi `
  --max-instances=5 --session-affinity
```

The frontend's URL is printed at the end of the deploy.

### Redeploy

Build a new image with a new tag, then point the service at it. `gcloud run deploy` with
only `--image` keeps the service's other settings (service account, secret, env vars,
`BACKEND_URL`, access, timeouts).

```powershell
$TAG = "v2"
gcloud builds submit frontend --region=$REGION --config=deploy/cloudbuild.yaml `
  --substitutions=_IMAGE=$REPO/frontend:$TAG
gcloud run deploy realtimevoice-frontend --region=$REGION --image=$REPO/frontend:$TAG
```

For the backend, replace `frontend` with `backend` in both commands.

## License

Copyright (c) 2026 Rajathithan. All rights reserved.

This repository is public for viewing only. No license is granted: you may not copy,
modify, distribute, deploy, or use this code or any part of it, commercially or
otherwise, without the author's prior written permission. Judges of the Build with
Gemini hackathon may view and run it for the purpose of evaluating the submission.

To ask for permission, including for commercial use, open an issue on this repository.
