import json
import os
from dataclasses import dataclass, field
from typing import Dict


DEFAULT_PER_CLASS_CONF: Dict[str, float] = {
    "persona": 0.42,
    "perro": 0.40,
    "gato": 0.40,
    "auto": 0.50,
    "moto": 0.45,
    "bicicleta": 0.45,
}


def parse_per_class_conf(raw: str | None) -> Dict[str, float]:
    merged = dict(DEFAULT_PER_CLASS_CONF)
    if not raw or not raw.strip():
        return merged
    raw = raw.strip()
    if raw.startswith("{"):
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                for k, v in parsed.items():
                    if k in merged:
                        merged[k] = float(v)
                return merged
        except Exception:
            pass
    for pair in raw.split(","):
        if ":" in pair:
            k, v = pair.split(":", 1)
            k = k.strip().lower()
            if k in merged:
                try:
                    merged[k] = float(v.strip())
                except ValueError:
                    pass
    return merged


@dataclass
class AiSettings:
    port: int = int(os.getenv("AI_PORT", "8090"))
    token: str = os.getenv("AI_ENGINE_TOKEN", "")
    camera_id: str = os.getenv("AI_CAMERA_ID", "c2l-y-a")
    model_name: str = os.getenv("AI_MODEL_NAME", "yolox-tiny")
    model_version: str = os.getenv("AI_MODEL_VERSION", "0.1.1rc0")
    model_license: str = os.getenv("AI_MODEL_LICENSE", "Apache-2.0")
    model_path: str = os.getenv("AI_MODEL_PATH", "/app/models_builtin/yolox_tiny.onnx")
    model_sha256: str = os.getenv(
        "AI_MODEL_SHA256",
        "427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7",
    )
    ort_threads: int = max(1, int(os.getenv("AI_ORT_THREADS", "2")))
    input_size: int = int(os.getenv("AI_INPUT_SIZE", "416"))
    conf_global: float = float(os.getenv("AI_CONF_GLOBAL", "0.45"))
    conf_per_class: Dict[str, float] = field(
        default_factory=lambda: parse_per_class_conf(os.getenv("AI_CONF_PER_CLASS"))
    )
    min_area_ratio: float = float(os.getenv("AI_MIN_AREA_RATIO", "0.004"))
    night_conf_offset: float = float(os.getenv("AI_NIGHT_CONF_OFFSET", "-0.05"))
    nms_iou: float = float(os.getenv("AI_NMS_IOU", "0.45"))
    suppress_static_vehicles: bool = os.getenv("AI_SUPPRESS_STATIC_VEHICLES", "true").lower() == "true"
    static_min_changed_pct: float = float(os.getenv("AI_STATIC_MIN_CHANGED_PCT", "5.0"))
    max_upload_bytes: int = int(os.getenv("AI_MAX_IMAGE_BYTES", str(5 * 1024 * 1024)))
