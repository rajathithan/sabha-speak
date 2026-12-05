FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

# main.py resolves ROOT as the parent of its folder, so keep it under /app/backend.
WORKDIR /app/backend
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY *.py ./

# GEMINI_API_KEY is injected from Secret Manager by Cloud Run; no .env in the image.
CMD exec uvicorn main:app --host 0.0.0.0 --port ${PORT:-8080} --ws-ping-interval 20 --ws-ping-timeout 20
