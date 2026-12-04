FROM python:3.11-slim

ARG AI_MODEL_URL=https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_tiny.onnx
ARG AI_MODEL_SHA256=427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7

RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    libgomp1 \
    libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

RUN mkdir -p /app/models_builtin /app/models && \
    curl -fsSL -o /app/models_builtin/yolox_tiny.onnx "${AI_MODEL_URL}" && \
    echo "${AI_MODEL_SHA256}  /app/models_builtin/yolox_tiny.onnx" | sha256sum -c -

COPY app /app/app
COPY tests /app/tests

ENV PYTHONPATH=/app \
    AI_PORT=8090 \
    AI_MODEL_PATH=/app/models_builtin/yolox_tiny.onnx \
    AI_MODEL_SHA256=${AI_MODEL_SHA256}

EXPOSE 8090

HEALTHCHECK --interval=20s --timeout=4s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8090/health || exit 1

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8090", "--workers", "1", "--log-level", "warning"]
