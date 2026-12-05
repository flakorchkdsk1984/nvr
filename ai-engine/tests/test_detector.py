import tempfile
import unittest
import numpy as np

from app.detector import (
    StaticVehicleFilter,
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

    def test_static_vehicle_filter_suppresses_parked_car_and_allows_moving_car_and_person(self):
        flt = StaticVehicleFilter(min_changed_pct=5.0, max_baseline_age_s=30.0)
        bg = np.full((360, 640, 3), 80, dtype=np.uint8)
        # Draw a parked car shape at [500, 150, 620, 290]
        bg[150:290, 500:620] = 180

        car_det = {"class_name": "auto", "category": "vehiculo", "confidence": 0.85, "bbox": [500, 150, 620, 290]}
        person_det = {"class_name": "persona", "category": "persona", "confidence": 0.78, "bbox": [100, 80, 160, 220]}

        # 1) Frame 0 of event 10 with only parked car -> deferred (0 emitted)
        dets0, _, supp0 = flt.filter_detections("cam", 10, bg, [car_det], now_s=100.0)
        self.assertEqual(len(dets0), 0)
        self.assertEqual(supp0, 1)

        # 2) Frame 1 of event 10 with unchanged parked car + wind elsewhere -> still suppressed
        wind_frame = bg.copy()
        wind_frame[200:260, 40:90] = 220  # foliage motion away from parked car
        dets1, _, supp1 = flt.filter_detections("cam", 10, wind_frame, [car_det], now_s=101.0)
        self.assertEqual(len(dets1), 0)
        self.assertEqual(supp1, 1)

        # 3) Person appears on same frame -> person ALWAYS passes immediately while parked car stays suppressed
        dets2, _, supp2 = flt.filter_detections("cam", 10, wind_frame, [car_det, person_det], now_s=102.0)
        self.assertEqual([d["class_name"] for d in dets2], ["persona"])
        self.assertEqual(supp2, 1)

        # 4) Moving car enters street at [200, 100, 340, 200] -> >5% delta, confirmed!
        moving_frame = wind_frame.copy()
        moving_frame[100:200, 200:340] = 240
        moving_frame[120:170, 230:310] = 30
        moving_car = {"class_name": "auto", "category": "vehiculo", "confidence": 0.82, "bbox": [200, 100, 340, 200]}
        dets3, _, supp3 = flt.filter_detections("cam", 10, moving_frame, [car_det, moving_car], now_s=103.0)
        self.assertEqual([d["bbox"] for d in dets3], [[200, 100, 340, 200]])
        self.assertEqual(supp3, 1)

    def test_static_vehicle_filter_detailed_exposes_static_flag_at_4fps(self):
        flt = StaticVehicleFilter(min_changed_pct=5.0, max_baseline_age_s=30.0, min_baseline_step_s=0.85)
        bg = np.full((360, 640, 3), 80, dtype=np.uint8)
        bg[150:290, 500:620] = 180
        car_det = {"class_name": "auto", "category": "vehiculo", "confidence": 0.85, "bbox": [500, 150, 620, 290]}

        # Live stream (event_id=None) at 250ms cadence: baseline stays pinned >=0.85s so parked stays static
        active0, _, supp0, static0 = flt.filter_detections_detailed("live", None, bg, [car_det], now_s=10.00)
        self.assertEqual(len(active0), 0)
        self.assertEqual(supp0, 1)
        self.assertEqual(len(static0), 1)
        self.assertTrue(static0[0]["static"])

        active1, _, supp1, static1 = flt.filter_detections_detailed("live", None, bg, [car_det], now_s=10.25)
        self.assertEqual(len(active1), 0)
        self.assertEqual(supp1, 1)
        self.assertTrue(static1[0]["static"])

    def test_static_filter_scenarios_light_flip_person_still_and_arrival_then_park(self):
        flt = StaticVehicleFilter(
            min_changed_pct=5.0,
            max_baseline_age_s=30.0,
            min_baseline_step_s=0.85,
            stationary_iou_thr=0.80,
            stationary_dwell_s=2.0,
        )
        base = np.full((360, 640, 3), 70, dtype=np.uint8)
        base[160:290, 480:620] = 175
        parked_car = {"class_name": "auto", "category": "vehiculo", "confidence": 0.85, "bbox": [480, 160, 620, 290]}
        still_person = {"class_name": "persona", "category": "persona", "confidence": 0.80, "bbox": [180, 90, 240, 240]}

        # 1) Person standing still for 4s is NEVER marked static
        flt.filter_detections_detailed("cam", None, base, [parked_car, still_person], now_s=0.0)
        for ts in [1.0, 2.0, 3.0, 4.0]:
            act, _, _, _ = flt.filter_detections_detailed("cam", None, base, [parked_car, still_person], now_s=ts)
            self.assertEqual([d["class_name"] for d in act], ["persona"])
            self.assertFalse(act[0]["static"])

        # 2) NIGHT->DAY lighting flip across parked car ROI (>5% pixel diff) still stays suppressed via IoU lock
        lit = base.copy()
        lit[160:220, 480:620] = 240
        lit[220:290, 480:620] = 90
        act_flip, _, supp_flip, st_flip = flt.filter_detections_detailed("cam", None, lit, [parked_car], now_s=5.0)
        self.assertEqual(len(act_flip), 0)
        self.assertEqual(supp_flip, 1)
        self.assertTrue(st_flip[0]["static"])

        # 3) New vehicle drives in -> active on arrival (<2s), then becomes static once stationary >=2s
        arr_frame = lit.copy()
        arr_frame[180:280, 40:180] = 220
        arr_frame[200:250, 70:150] = 40
        arriving_car = {"class_name": "auto", "category": "vehiculo", "confidence": 0.88, "bbox": [40, 180, 180, 280]}
        act_arr, _, _, _ = flt.filter_detections_detailed("cam", None, arr_frame, [arriving_car], now_s=6.0)
        self.assertEqual([d["bbox"] for d in act_arr], [[40, 180, 180, 280]])

        # Stays parked in same bbox past dwell threshold (6.0 -> 8.5s) -> now suppressed as static
        act_parked, _, supp_parked, st_parked = flt.filter_detections_detailed("cam", None, arr_frame, [arriving_car], now_s=8.5)
        self.assertEqual(len(act_parked), 0)
        self.assertEqual(supp_parked, 1)
        self.assertTrue(st_parked[0]["static"])

    def test_fast_moving_car_recovers_even_when_parked_car_remains_in_frame(self):
        flt = StaticVehicleFilter(min_changed_pct=5.0, max_baseline_age_s=30.0)
        frame0 = np.full((360, 640, 3), 60, dtype=np.uint8)
        frame0[180:290, 520:630] = 170  # parked car
        frame0[40:110, 480:560] = 230   # fast street car body at t=0
        frame0[50:80, 495:545] = 30     # windshield / contrast on moving car
        parked = {"class_name": "auto", "category": "vehiculo", "confidence": 0.70, "bbox": [520, 180, 630, 290]}
        street = {"class_name": "auto", "category": "vehiculo", "confidence": 0.54, "bbox": [480, 40, 560, 110]}

        act0, _, _, _ = flt.filter_detections_detailed("evtcam", 99, frame0, [parked, street], now_s=1.0)
        self.assertEqual(len(act0), 0)

        frame1 = np.full((360, 640, 3), 60, dtype=np.uint8)
        frame1[180:290, 520:630] = 170  # only parked car remains at t=1s
        act1, _, _, _ = flt.filter_detections_detailed("evtcam", 99, frame1, [parked], now_s=2.0)
        self.assertEqual([d["bbox"] for d in act1], [[480, 40, 560, 110]])


if __name__ == "__main__":
    unittest.main()
