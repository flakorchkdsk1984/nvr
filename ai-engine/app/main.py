import asyncio
import hmac
import logging
import os
import queue
import threading
import time
from concurrent.futures import Future
from dataclasses import dataclass
from typing import Any, Dict, Optional

import cv2
import numpy as np
import psutil
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile

from app.config import AiSettings
from app.detector import YoloxOnnxDetector

logging.basicConfig(level=logging.INFO, format="[AI-ENGINE %(levelname)s] %(message)s")
logger = logging.getLogger("ai-engine")

settings = AiSettings()
detector: Optional[YoloxOnnxDetector] = None
process_handle = psutil.Process(os.getpid())


@dataclass
class InferenceJob:
    image_bytes: bytes
    event_id: Optional[int]
    camera_id: str
    day_night: str
    enqueued_at: float
    future: Future
    annotate: bool = True
    include_static: bool = False


class BoundedInferenceWorker:
    """Single-worker queue with maxsize=2 so motion events and live frames overlap cleanly without lag buildup."""

    def __init__(self, det: YoloxOnnxDetector) -> None:
        self._detector = det
        self._queue: queue.Queue[InferenceJob] = queue.Queue(maxsize=2)
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._busy = False
        self.dropped_stale = 0
        self.suppressed_static_total = 0
        self.total_inferences = 0
        self.total_detections = 0
        self.last_inference_ms: Optional[float] = None
        self._latencies: list[float] = []
        self._thread = threading.Thread(target=self._run_loop, name="ai-onnx-worker", daemon=True)
        self._thread.start()

    def submit(self, job: InferenceJob) -> None:
        with self._lock:
            if self._queue.full():
                try:
                    stale = self._queue.get_nowait()
                    self.dropped_stale += 1
                    if not stale.future.done():
                        stale.future.set_result(
                            {
                                "status": "dropped_stale",
                                "camera_id": stale.camera_id,
                                "event_id": stale.event_id,
                                "day_night": stale.day_night,
                                "inference_ms": 0.0,
                                "detections": [],
                                "best": None,
                                "annotated_jpeg_b64": None,
                            }
                        )
                except queue.Empty:
                    pass
            self._queue.put_nowait(job)

    def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                job = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue

            self._busy = True
            t0 = time.perf_counter()
            try:
                arr = np.frombuffer(job.image_bytes, dtype=np.uint8)
                bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
                if bgr is None:
                    raise ValueError("Invalid JPEG frame")

                result = self._detector.infer_bgr(
                    bgr,
                    day_night=job.day_night,
                    camera_id=job.camera_id,
                    event_id=job.event_id,
                    annotate=job.annotate,
                    include_static=job.include_static,
                )
                dt_ms = round((time.perf_counter() - t0) * 1000.0, 2)
                self.total_inferences += 1
                self.total_detections += len(result["detections"])
                self.suppressed_static_total += int(result.get("suppressed_static_count", 0))
                self.last_inference_ms = dt_ms
                self._latencies.append(dt_ms)
                if len(self._latencies) > 30:
                    self._latencies.pop(0)

                if not job.future.done():
                    job.future.set_result(
                        {
                            "status": "ok",
                            "camera_id": job.camera_id,
                            "event_id": job.event_id,
                            "day_night": job.day_night,
                            "inference_ms": dt_ms,
                            **result,
                        }
                    )
            except Exception as exc:
                if not job.future.done():
                    job.future.set_exception(exc)
            finally:
                self._busy = False
                self._queue.task_done()

    def stats(self) -> Dict[str, Any]:
        avg_ms = round(sum(self._latencies) / len(self._latencies), 2) if self._latencies else None
        return {
            "queue_size": self._queue.qsize(),
            "busy": self._busy,
            "dropped_stale": self.dropped_stale,
            "suppressed_static_total": self.suppressed_static_total,
            "total_inferences": self.total_inferences,
            "total_detections": self.total_detections,
            "last_inference_ms": self.last_inference_ms,
            "avg_inference_ms": avg_ms,
        }

    def stop(self) -> None:
        self._stop_event.set()


worker: Optional[BoundedInferenceWorker] = None
app = FastAPI(title="C2L NVR AI Engine", version="1.0.0")


@app.on_event("startup")
def on_startup() -> None:
    global detector, worker
    logger.info("Loading model %s (%s)...", settings.model_name, settings.model_path)
    detector = YoloxOnnxDetector(
        model_path=settings.model_path,
        expected_sha256=settings.model_sha256,
        input_size=settings.input_size,
        threads=settings.ort_threads,
        camera_id=settings.camera_id,
        conf_global=settings.conf_global,
        conf_per_class=settings.conf_per_class,
        min_area_ratio=settings.min_area_ratio,
        night_conf_offset=settings.night_conf_offset,
        nms_iou=settings.nms_iou,
        suppress_static_vehicles=settings.suppress_static_vehicles,
        static_min_changed_pct=settings.static_min_changed_pct,
    )
    worker = BoundedInferenceWorker(detector)
    logger.info("AI Engine ready. SHA-256 verified: %s", detector.verified_sha256)


@app.on_event("shutdown")
def on_shutdown() -> None:
    if worker:
        worker.stop()


def verify_service_token(authorization: Optional[str]) -> None:
    if not settings.token:
        raise HTTPException(status_code=503, detail="AI_ENGINE_TOKEN not configured")
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing Bearer token")
    provided = authorization[7:].strip()
    if not hmac.compare_digest(provided, settings.token):
        raise HTTPException(status_code=401, detail="Invalid Bearer token")


@app.get("/health")
def health() -> Dict[str, Any]:
    mem_mb = round(process_handle.memory_info().rss / (1024 * 1024), 1)
    cpu_pct = round(process_handle.cpu_percent(interval=None), 1)
    w_stats = worker.stats() if worker else {}
    return {
        "status": "ok" if detector and worker else "starting",
        "model": settings.model_name,
        "model_version": settings.model_version,
        "model_license": settings.model_license,
        "model_sha256_verified": detector.verified_sha256 if detector else None,
        "rss_mb": mem_mb,
        "cpu_percent": cpu_pct,
        **w_stats,
    }


@app.post("/v1/analyze")
async def analyze_frame(
    image: UploadFile = File(...),
    event_id: Optional[int] = Form(None),
    camera_id: str = Form("c2l-y-a"),
    day_night: str = Form("unknown"),
    annotate: bool = Form(True),
    include_static: bool = Form(False),
    authorization: Optional[str] = Header(None),
) -> Dict[str, Any]:
    verify_service_token(authorization)
    if not worker:
        raise HTTPException(status_code=503, detail="AI worker initializing")

    payload = await image.read()
    if not payload:
        raise HTTPException(status_code=400, detail="Empty image payload")
    if len(payload) > settings.max_upload_bytes:
        raise HTTPException(status_code=413, detail="Image exceeds maximum allowed size")

    clean_dn = day_night if day_night in ("day", "night", "unknown") else "unknown"
    fut: Future = Future()
    job = InferenceJob(
        image_bytes=payload,
        event_id=event_id,
        camera_id=camera_id[:32],
        day_night=clean_dn,
        enqueued_at=time.perf_counter(),
        future=fut,
        annotate=annotate,
        include_static=include_static,
    )
    worker.submit(job)

    try:
        return await asyncio.wrap_future(fut)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        logger.error("Inference failure: %s", exc)
        raise HTTPException(status_code=500, detail="Inference failed")
