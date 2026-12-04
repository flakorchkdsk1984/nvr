import tempfile
import unittest
import numpy as np

from app.detector import (
    compute_effective_threshold,
    decode_yolox_predictions,
    make_yolox_grids,
    rank_detections,
    verify_file_sha256,
)


class DetectorUnitTests(unittest.TestCase):
    def test_day_night_threshold_adjustment(self):
        per_cls = {"persona": 0.42, "auto": 0.50}
        self.assertAlmostEqual(
            compute_effective_threshold("persona", "day", 0.45, per_cls, -0.05), 0.42
        )
        self.assertAlmostEqual(
            compute_effective_threshold("persona", "night", 0.45, per_cls, -0.05), 0.37
        )
        self.assertAlmostEqual(
            compute_effective_threshold("perro", "night", 0.30, per_cls, -0.10), 0.25
        )

    def test_rank_detections_prioritizes_persona_over_animal_over_vehiculo(self):
        dets = [
            {"class_name": "auto", "category": "vehiculo", "confidence": 0.95},
            {"class_name": "perro", "category": "animal", "confidence": 0.60},
            {"class_name": "persona", "category": "persona", "confidence": 0.55},
        ]
        ranked = rank_detections(dets)
        self.assertEqual([d["class_name"] for d in ranked], ["persona", "perro", "auto"])

    def test_decode_filters_non_target_and_small_area_boxes(self):
        grids, strides = make_yolox_grids(416)
        raw = np.zeros((1, grids.shape[1], 85), dtype=np.float32)

        # Put a potted plant (COCO 58) with high score -> must be ignored
        raw[0, 10, 4] = 0.9
        raw[0, 10, 5 + 58] = 0.9

        # Put a tiny person box (too small area_ratio < 0.01) -> filtered out
        raw[0, 20, 4] = 0.9
        raw[0, 20, 5 + 0] = 0.9
        raw[0, 20, 2] = -2.0  # small exp(-2)*8 ~ 1px

        # Put a real person box at stride 32 (last 169 cells start at 3380)
        idx = 3380 + 50
        raw[0, idx, 0] = 0.5
        raw[0, idx, 1] = 0.5
        raw[0, idx, 2] = 1.5  # w = exp(1.5)*32 = 143 px
        raw[0, idx, 3] = 2.0  # h = exp(2.0)*32 = 236 px
        raw[0, idx, 4] = 0.95
        raw[0, idx, 5 + 0] = 0.90  # person

        dets = decode_yolox_predictions(
            raw_output=raw,
            grids=grids,
            strides=strides,
            scale=416 / 640,
            dw=0,
            dh=91,
            orig_w=640,
            orig_h=360,
            camera_id="c2l-y-a",
            day_night="day",
            conf_global=0.45,
            conf_per_class={"persona": 0.42},
            min_area_ratio=0.01,
        )
        self.assertEqual(len(dets), 1)
        self.assertEqual(dets[0]["class_name"], "persona")
        self.assertEqual(dets[0]["category"], "persona")
        self.assertGreater(dets[0]["confidence"], 0.80)

    def test_sha256_verification_rejects_tampered_file(self):
        with tempfile.NamedTemporaryFile(delete=True) as tmp:
            tmp.write(b"fake-onnx")
            tmp.flush()
            with self.assertRaises(ValueError):
                verify_file_sha256(tmp.name, "0" * 64)


if __name__ == "__main__":
    unittest.main()
