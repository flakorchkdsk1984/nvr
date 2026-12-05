import base64
import hashlib
import os
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np
import onnxruntime as ort


# Target COCO 80-class IDs mapped to Spanish class names + broad category
COCO_TARGET_CLASSES: Dict[int, Tuple[str, str]] = {
    0: ("persona", "persona"),
    16: ("perro", "animal"),
    15: ("gato", "animal"),
    2: ("auto", "vehiculo"),
    3: ("moto", "vehiculo"),
    1: ("bicicleta", "vehiculo"),
}

CATEGORY_PRIORITY: Dict[str, int] = {
    "persona": 3,
    "animal": 2,
    "vehiculo": 1,
}

CATEGORY_COLORS_BGR: Dict[str, Tuple[int, int, int]] = {
    "persona": (129, 185, 16),   # Emerald #10b981
    "animal": (11, 158, 245),    # Amber #f59e0b
    "vehiculo": (246, 130, 59),  # Blue #3b82f6
}


def verify_file_sha256(file_path: str, expected_sha256: str) -> str:
    """Compute SHA-256 of model file and assert exact match when expected hash is given."""
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"ONNX model not found at: {file_path}")
    h = hashlib.sha256()
    with open(file_path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    actual = h.hexdigest().lower()
    expected = (expected_sha256 or "").strip().lower()
    if expected and actual != expected:
        raise ValueError(f"Model SHA-256 mismatch for {file_path}: expected {expected}, got {actual}")
    return actual


def make_yolox_grids(input_size: int = 416, strides: Tuple[int, ...] = (8, 16, 32)) -> Tuple[np.ndarray, np.ndarray]:
    grids, exp_strides = [], []
    for st in strides:
        gs = input_size // st
        yv, xv = np.meshgrid(np.arange(gs), np.arange(gs), indexing="ij")
        grid = np.stack((xv, yv), axis=2).reshape(1, -1, 2).astype(np.float32)
        grids.append(grid)
        exp_strides.append(np.full((1, grid.shape[1], 1), st, dtype=np.float32))
    return np.concatenate(grids, axis=1), np.concatenate(exp_strides, axis=1)


def letterbox_bgr(img: np.ndarray, size: int = 416) -> Tuple[np.ndarray, float, int, int]:
    h, w = img.shape[:2]
    scale = min(size / w, size / h)
    nw, nh = int(round(w * scale)), int(round(h * scale))
    resized = cv2.resize(img, (nw, nh), interpolation=cv2.INTER_LINEAR)
    canvas = np.full((size, size, 3), (114, 114, 114), dtype=np.uint8)
    dw, dh = (size - nw) // 2, (size - nh) // 2
    canvas[dh : dh + nh, dw : dw + nw] = resized
    return canvas, scale, dw, dh


def compute_effective_threshold(
    class_name: str,
    day_night: str,
    conf_global: float,
    conf_per_class: Dict[str, float],
    night_conf_offset: float,
) -> float:
    base = conf_per_class.get(class_name, conf_global)
    if day_night == "night":
        base = base + night_conf_offset
    return max(0.25, min(0.90, float(base)))


def rank_detections(detections: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Sort detections so higher-priority categories (persona > animal > vehiculo) come first."""
    return sorted(
        detections,
        key=lambda d: (CATEGORY_PRIORITY.get(d["category"], 0), d["confidence"]),
        reverse=True,
    )


def decode_yolox_predictions(
    raw_output: np.ndarray,
    grids: np.ndarray,
    strides: np.ndarray,
    scale: float,
    dw: int,
    dh: int,
    orig_w: int,
    orig_h: int,
    camera_id: str,
    day_night: str = "unknown",
    conf_global: float = 0.45,
    conf_per_class: Optional[Dict[str, float]] = None,
    min_area_ratio: float = 0.004,
    night_conf_offset: float = -0.05,
    nms_iou: float = 0.45,
    timestamp: Optional[str] = None,
) -> List[Dict[str, Any]]:
    per_class = conf_per_class or {}
    pred = raw_output[0].copy()
    pred[:, :2] = (pred[:, :2] + grids[0]) * strides[0]
    pred[:, 2:4] = np.exp(pred[:, 2:4]) * strides[0]

    # Restrict strictly to target COCO classes for speed & filtering
    obj_scores = pred[:, 4]
    target_ids = list(COCO_TARGET_CLASSES.keys())
    target_scores = obj_scores[:, None] * pred[:, [5 + cid for cid in target_ids]]

    best_local_idx = np.argmax(target_scores, axis=1)
    best_confs = target_scores[np.arange(len(pred)), best_local_idx]
    min_possible_thr = max(0.20, min([conf_global, *per_class.values()]) + min(0.0, night_conf_offset))
    cand_mask = best_confs >= min_possible_thr
    if not np.any(cand_mask):
        return []

    cand_boxes = pred[cand_mask, :4]
    cand_local_idx = best_local_idx[cand_mask]
    cand_confs = best_confs[cand_mask]

    xywh_cv = np.stack(
        [
            cand_boxes[:, 0] - cand_boxes[:, 2] / 2.0,
            cand_boxes[:, 1] - cand_boxes[:, 3] / 2.0,
            cand_boxes[:, 2],
            cand_boxes[:, 3],
        ],
        axis=1,
    )

    keep = cv2.dnn.NMSBoxes(xywh_cv.tolist(), cand_confs.tolist(), float(min_possible_thr), float(nms_iou))
    if len(keep) == 0:
        return []

    frame_area = max(1, orig_w * orig_h)
    ts = timestamp or datetime.now(timezone.utc).isoformat()
    detections: List[Dict[str, Any]] = []

    for k in np.array(keep).flatten().tolist():
        coco_id = target_ids[int(cand_local_idx[k])]
        class_name, category = COCO_TARGET_CLASSES[coco_id]
        conf = float(cand_confs[k])
        eff_thr = compute_effective_threshold(class_name, day_night, conf_global, per_class, night_conf_offset)
        if conf < eff_thr:
            continue

        bx, by, bw, bh = xywh_cv[k]
        x1 = int(max(0, min(orig_w - 1, round((bx - dw) / scale))))
        y1 = int(max(0, min(orig_h - 1, round((by - dh) / scale))))
        x2 = int(max(0, min(orig_w, round((bx + bw - dw) / scale))))
        y2 = int(max(0, min(orig_h, round((by + bh - dh) / scale))))
        if x2 <= x1 or y2 <= y1:
            continue

        area_ratio = ((x2 - x1) * (y2 - y1)) / frame_area
        if area_ratio < min_area_ratio:
            continue

        detections.append(
            {
                "camera_id": camera_id,
                "class_name": class_name,
                "category": category,
                "confidence": round(conf, 4),
                "bbox": [x1, y1, x2, y2],
                "bbox_norm": [
                    round(x1 / orig_w, 4),
                    round(y1 / orig_h, 4),
                    round(x2 / orig_w, 4),
                    round(y2 / orig_h, 4),
                ],
                "area_ratio": round(area_ratio, 4),
                "static": False,
                "timestamp": ts,
            }
        )

    return rank_detections(detections)


def compute_roi_changed_pct(
    gray_a: np.ndarray,
    gray_b: np.ndarray,
    bbox: List[int],
    pixel_delta_thr: float = 20.0,
) -> float:
    """Compute percentage of pixels inside bbox with luminance-normalized absdiff > pixel_delta_thr."""
    if gray_a.shape != gray_b.shape:
        return 100.0
    h, w = gray_a.shape[:2]
    x1 = max(0, min(w - 1, int(bbox[0])))
    y1 = max(0, min(h - 1, int(bbox[1])))
    x2 = max(x1 + 1, min(w, int(bbox[2])))
    y2 = max(y1 + 1, min(h, int(bbox[3])))
    roi_a = gray_a[y1:y2, x1:x2].astype(np.float32)
    roi_b = gray_b[y1:y2, x1:x2].astype(np.float32)
    if roi_a.size == 0:
        return 0.0
    roi_a -= float(roi_a.mean())
    roi_b -= float(roi_b.mean())
    return float((np.abs(roi_a - roi_b) > pixel_delta_thr).mean() * 100.0)


def _compute_iou_box(a: List[float], b: List[float]) -> float:
    ix1 = max(a[0], b[0])
    iy1 = max(a[1], b[1])
    ix2 = min(a[2], b[2])
    iy2 = min(a[3], b[3])
    iw = max(0.0, ix2 - ix1)
    ih = max(0.0, iy2 - iy1)
    inter = iw * ih
    if inter <= 0.0:
        return 0.0
    area_a = max(0.0, a[2] - a[0]) * max(0.0, a[3] - a[1])
    area_b = max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
    union = area_a + area_b - inter
    return inter / union if union > 0.0 else 0.0


class StaticVehicleFilter:
    """Filters stationary parked vehicles using normalized ROI pixel delta + spatial IoU dwell."""

    def __init__(
        self,
        min_changed_pct: float = 5.0,
        max_baseline_age_s: float = 30.0,
        min_baseline_step_s: float = 0.85,
        stationary_iou_thr: float = 0.80,
        stationary_dwell_s: float = 2.0,
    ) -> None:
        self.min_changed_pct = float(min_changed_pct)
        self.max_baseline_age_s = float(max_baseline_age_s)
        self.min_baseline_step_s = float(min_baseline_step_s)
        self.stationary_iou_thr = float(stationary_iou_thr)
        self.stationary_dwell_s = float(stationary_dwell_s)
        self._last_camera_frame: Dict[str, Tuple[float, np.ndarray]] = {}
        self._event_seed: Dict[int, Tuple[float, np.ndarray, np.ndarray, List[Dict[str, Any]]]] = {}
        self._vehicle_tracks: Dict[str, List[Dict[str, Any]]] = {}

    @staticmethod
    def _norm_box(det: Dict[str, Any], img_w: int, img_h: int) -> List[float]:
        bn = det.get("bbox_norm")
        if isinstance(bn, (list, tuple)) and len(bn) == 4:
            return [float(bn[0]), float(bn[1]), float(bn[2]), float(bn[3])]
        x1, y1, x2, y2 = det["bbox"]
        return [x1 / max(1, img_w), y1 / max(1, img_h), x2 / max(1, img_w), y2 / max(1, img_h)]

    def _update_and_check_stationary(
        self,
        camera_id: str,
        det_norm: List[float],
        pixel_static: bool,
        now: float,
    ) -> bool:
        tracks = [
            t
            for t in self._vehicle_tracks.get(camera_id, [])
            if (now - t["last_seen"]) <= self.max_baseline_age_s and now >= t["last_seen"]
        ]
        best_track: Optional[Dict[str, Any]] = None
        best_iou = self.stationary_iou_thr
        for t in tracks:
            iou = _compute_iou_box(t["bbox_norm"], det_norm)
            if iou >= best_iou:
                best_iou = iou
                best_track = t

        if best_track is not None:
            best_track["bbox_norm"] = det_norm
            best_track["last_seen"] = now
            if pixel_static:
                best_track["locked_static"] = True
            dwell = now - best_track["first_seen"]
            is_stationary = pixel_static or best_track["locked_static"] or dwell >= self.stationary_dwell_s
            self._vehicle_tracks[camera_id] = tracks[-20:]
            return is_stationary

        tracks.append(
            {
                "bbox_norm": det_norm,
                "first_seen": now,
                "last_seen": now,
                "locked_static": pixel_static,
            }
        )
        self._vehicle_tracks[camera_id] = tracks[-20:]
        return pixel_static

    def filter_detections_detailed(
        self,
        camera_id: str,
        event_id: Optional[int],
        current_bgr: np.ndarray,
        detections: List[Dict[str, Any]],
        now_s: Optional[float] = None,
    ) -> Tuple[List[Dict[str, Any]], np.ndarray, int, List[Dict[str, Any]]]:
        now = time.monotonic() if now_s is None else now_s
        img_h, img_w = current_bgr.shape[:2]
        curr_gray = cv2.cvtColor(current_bgr, cv2.COLOR_BGR2GRAY)

        # Persons and animals NEVER get suppressed as static even when standing still
        immediate = [{**d, "static": False} for d in detections if d.get("category") != "vehiculo"]
        vehicles = [d for d in detections if d.get("category") == "vehiculo"]

        # Choose comparison baseline: same-event first frame if available, else recent camera frame (<= 30s)
        ref_gray: Optional[np.ndarray] = None
        seed_entry = self._event_seed.get(event_id) if event_id is not None else None
        if seed_entry is not None:
            ref_gray = seed_entry[1]
        else:
            cam_entry = self._last_camera_frame.get(camera_id)
            if cam_entry is not None and (now - cam_entry[0]) <= self.max_baseline_age_s:
                ref_gray = cam_entry[1]

        suppressed_count = 0
        kept_vehicles: List[Dict[str, Any]] = []
        suppressed_vehicles: List[Dict[str, Any]] = []
        draw_bgr = current_bgr

        if vehicles:
            if ref_gray is None:
                # First frame with no fresh baseline: defer confirmation 1 sample (preserve for optional static overlay)
                if event_id is not None:
                    if len(self._event_seed) >= 8:
                        oldest_id = min(self._event_seed, key=lambda k: self._event_seed[k][0])
                        self._event_seed.pop(oldest_id, None)
                    self._event_seed[event_id] = (now, curr_gray, current_bgr.copy(), vehicles)
                for det in vehicles:
                    det_norm = self._norm_box(det, img_w, img_h)
                    self._update_and_check_stationary(camera_id, det_norm, False, now)
                suppressed_count = len(vehicles)
                suppressed_vehicles = [{**det, "static": True} for det in vehicles]
            else:
                for det in vehicles:
                    changed_pct = compute_roi_changed_pct(ref_gray, curr_gray, det["bbox"])
                    pixel_static = changed_pct < self.min_changed_pct
                    det_norm = self._norm_box(det, img_w, img_h)
                    is_static = self._update_and_check_stationary(camera_id, det_norm, pixel_static, now)
                    if not is_static:
                        kept_vehicles.append({**det, "static": False})
                    else:
                        suppressed_count += 1
                        suppressed_vehicles.append({**det, "static": True})

        if seed_entry is not None and ref_gray is not None and not kept_vehicles and not immediate:
            # Recover fast-moving vehicle present at t=0 that drove out before t=1s, even if a parked car stays in frame
            _, seed_gray, seed_bgr, seed_vehicles = seed_entry
            suppressed_norms = [self._norm_box(s, img_w, img_h) for s in suppressed_vehicles]
            recovered = []
            for det in seed_vehicles:
                det_norm = self._norm_box(det, img_w, img_h)
                if any(_compute_iou_box(det_norm, sn) >= 0.70 for sn in suppressed_norms):
                    continue
                changed_pct = compute_roi_changed_pct(seed_gray, curr_gray, det["bbox"])
                if changed_pct >= self.min_changed_pct:
                    recovered.append({**det, "static": False})
            if recovered:
                kept_vehicles = recovered
                draw_bgr = seed_bgr
            if event_id is not None:
                self._event_seed.pop(event_id, None)

        # Keep camera baseline spaced >= min_baseline_step_s (~0.85s) so high-FPS live streams
        # measure real 1-second vehicle motion instead of tiny 250ms inter-frame deltas.
        prev_cam = self._last_camera_frame.get(camera_id)
        if (
            prev_cam is None
            or (now - prev_cam[0]) >= self.min_baseline_step_s
            or (now - prev_cam[0]) > self.max_baseline_age_s
            or (now - prev_cam[0]) < 0
        ):
            self._last_camera_frame[camera_id] = (now, curr_gray)

        return rank_detections(immediate + kept_vehicles), draw_bgr, suppressed_count, suppressed_vehicles

    def filter_detections(
        self,
        camera_id: str,
        event_id: Optional[int],
        current_bgr: np.ndarray,
        detections: List[Dict[str, Any]],
        now_s: Optional[float] = None,
    ) -> Tuple[List[Dict[str, Any]], np.ndarray, int]:
        active, draw_bgr, supp_count, _ = self.filter_detections_detailed(
            camera_id=camera_id,
            event_id=event_id,
            current_bgr=current_bgr,
            detections=detections,
            now_s=now_s,
        )
        return active, draw_bgr, supp_count


def draw_detections_on_bgr(image_bgr: np.ndarray, detections: List[Dict[str, Any]]) -> bytes:
    """Draw clean bounding boxes and class/confidence labels without blocking camera top OSD."""
    canvas = image_bgr.copy()
    h, w = canvas.shape[:2]
    for det in detections[:10]:
        x1, y1, x2, y2 = det["bbox"]
        cat = det["category"]
        cls = det["class_name"]
        conf_pct = int(round(det["confidence"] * 100))
        color = CATEGORY_COLORS_BGR.get(cat, (255, 255, 255))

        cv2.rectangle(canvas, (x1, y1), (x2, y2), color, 2)
        label = f"{cls} {conf_pct}%"
        (tw, th), _ = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, 0.5, 1)

        # Keep top camera OSD strip clear if box is near top edge
        label_y = y1 - 6 if y1 >= th + 12 else min(h - 4, y1 + th + 6)
        bg_y1 = max(0, label_y - th - 4)
        bg_y2 = min(h, label_y + 4)
        bg_x2 = min(w, x1 + tw + 8)
        cv2.rectangle(canvas, (x1, bg_y1), (bg_x2, bg_y2), color, -1)
        cv2.putText(canvas, label, (x1 + 4, label_y), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (15, 23, 42), 1, cv2.LINE_AA)

    ok, encoded = cv2.imencode(".jpg", canvas, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
    if not ok:
        raise RuntimeError("Failed to encode annotated JPEG")
    return encoded.tobytes()


class YoloxOnnxDetector:
    def __init__(
        self,
        model_path: str,
        expected_sha256: str,
        input_size: int = 416,
        threads: int = 2,
        camera_id: str = "c2l-y-a",
        conf_global: float = 0.45,
        conf_per_class: Optional[Dict[str, float]] = None,
        min_area_ratio: float = 0.004,
        night_conf_offset: float = -0.05,
        nms_iou: float = 0.45,
        suppress_static_vehicles: bool = True,
        static_min_changed_pct: float = 5.0,
    ) -> None:
        self.verified_sha256 = verify_file_sha256(model_path, expected_sha256)
        self.input_size = input_size
        self.camera_id = camera_id
        self.conf_global = conf_global
        self.conf_per_class = conf_per_class or {}
        self.min_area_ratio = min_area_ratio
        self.night_conf_offset = night_conf_offset
        self.nms_iou = nms_iou
        self.suppress_static_vehicles = suppress_static_vehicles
        self.static_filter = StaticVehicleFilter(min_changed_pct=static_min_changed_pct) if suppress_static_vehicles else None

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = threads
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

        self.session = ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])
        self.input_name = self.session.get_inputs()[0].name
        self.grids, self.strides = make_yolox_grids(self.input_size)

    def infer_bgr(
        self,
        image_bgr: np.ndarray,
        day_night: str = "unknown",
        camera_id: Optional[str] = None,
        event_id: Optional[int] = None,
        annotate: bool = True,
        include_static: bool = False,
    ) -> Dict[str, Any]:
        cam_id = camera_id or self.camera_id
        orig_h, orig_w = image_bgr.shape[:2]
        padded, scale, dw, dh = letterbox_bgr(image_bgr, self.input_size)
        tensor = np.transpose(padded.astype(np.float32), (2, 0, 1))[None]
        raw_out = self.session.run(None, {self.input_name: tensor})[0]

        detections = decode_yolox_predictions(
            raw_output=raw_out,
            grids=self.grids,
            strides=self.strides,
            scale=scale,
            dw=dw,
            dh=dh,
            orig_w=orig_w,
            orig_h=orig_h,
            camera_id=cam_id,
            day_night=day_night,
            conf_global=self.conf_global,
            conf_per_class=self.conf_per_class,
            min_area_ratio=self.min_area_ratio,
            night_conf_offset=self.night_conf_offset,
            nms_iou=self.nms_iou,
        )

        suppressed_static = 0
        static_vehicles: List[Dict[str, Any]] = []
        draw_bgr = image_bgr
        if self.static_filter is not None:
            detections, draw_bgr, suppressed_static, static_vehicles = self.static_filter.filter_detections_detailed(
                camera_id=cam_id,
                event_id=event_id,
                current_bgr=image_bgr,
                detections=detections,
            )

        annotated_b64: Optional[str] = None
        if annotate and detections:
            jpg_bytes = draw_detections_on_bgr(draw_bgr, detections)
            annotated_b64 = base64.b64encode(jpg_bytes).decode("ascii")

        all_detections = detections + static_vehicles if include_static else detections

        return {
            "image_w": int(orig_w),
            "image_h": int(orig_h),
            "detections": all_detections,
            "best": detections[0] if detections else None,
            "annotated_jpeg_b64": annotated_b64,
            "suppressed_static_count": suppressed_static,
        }
