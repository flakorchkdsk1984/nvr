# C2L NVR — Regression Diagnosis & Fixes (`fix/regressions`)

Date: 2026-12-08  
Base branch: `main` (`v1.3.0-live`, commit `f741b6a`)  
Preserved `v1.4.0` stats work: branch `feat/stats` (`d34718a`)  
Active fix branch: `fix/regressions`

---

## Summary Table

| Area | Root Cause (Measured) | Fix Applied | Verification Result |
| :--- | :--- | :--- | :--- |
| **0. Camera IP** | Hardcoded `.40`/`.41` across configs/scripts/docs & 3 stale host processes (`go2rtc`, `recorder.sh`, `ffmpeg`) duplicating RTSP pulls after `.45` DHCP move | Single source of truth `CAMERA_HOST=192.168.1.45` in `.env`, `go2rtc.yaml.template` rendered by `docker-entrypoint.sh` and `system.ts`, `AI_LIVE`/docs updated (`74028f4`) | `192.168.1.45` HTTP `200`, `ping` 0% loss (`13.2–15.9 ms`); `.40`/`.41` unreachable; legacy host processes stopped cleanly |
| **1. Shell Scripts** | Legacy scripts hardcoded old IPs/paths or didn't coordinate Docker Compose lifecycle idempotently | Unified `scripts/lib.sh`, `start.sh`, `stop.sh`, `status.sh`, `logs.sh`, `ctl.sh`, `verify_scripts.sh`, `docs/RUNBOOK.md` (`41723b5`, `41d8ead`, `ebe3997`) | **31/31** checks passed (`verify_scripts.sh`), idempotent `start.sh` & `--include-legacy-host` wait + `SIGKILL` fallback |
| **2. Audio Distortion** | **Hardware/camera origin on `192.168.1.45`**, not a software regression (`v1.2.0..v1.3.0-live` `go2rtc`/patch/FFmpeg unchanged, same `go2rtc` binary SHA-256). Direct HTTP `/livestream/11` ADTS AAC shows `DC offset: -0.032606`, `Noise floor: -37.46 dB`, `0 Hz` band (vs `-93.96 to -98.43 dB` on Dec 4–5 MP4s), and clap test hits `-0.298 dB` peak | Documented with spectrograms & raw measurements (`data/regress_debug/`); `-c copy` MP4 recording untouched; left unfiltered per user decision | PTS delta constant `0.128000 s/pkt`, `0` drops; optional `highpass=f=90` test in `/tmp` confirmed `-16.1 dB` noise floor improvement (`-35.81 -> -51.93 dB`) |
| **3. Live AI Overlay** | 1) `c2l_sd` emits 1 IDR keyframe per ~15 s (`firstMs: 13407 ms`), while warmup ran at 1 fps; 2) Motion `sampleOnce` vs live collided on `queue(maxsize=1)` -> `2000 ms` timeout & immediate `2.5 s` `ai_unavailable` blackout; 3) `persona:0.38` + `min_area_ratio:0.003` dropped edge/light transitions (`0.34–0.38`); 4) Fixed `350 ms` delay ignored MSE `end - current` buffer latency | Low-delay FFmpeg flags + `500 ms` warmup, 3-error tolerance (`timeoutMs: 3000`) & `pipeline_age_ms` (`ai-bridge.ts`), `queue(maxsize=2)` (`main.py`), `persona:0.32` & `min_area_ratio:0.002` (`docker-compose.yml`), `computeSyncedOverlayDelayMs` synced to MSE latency + `1100 ms` max TTL cap (`live-overlay.utils.ts`, `app.component.ts`) (`cfa77fa`) | Live 35 s walk capture: `128` frames, `dropped_stale=0`, `unavailable=0` (even during Motion Event `#2204`), `persona` detected at `95–217 ms` (`age: 194–238 ms`, `real_fps: 4.0–4.3`), user confirmed live overlay visibility |

---

## Detailed Findings & Evidence

### Phase 0: Camera IP Centralization & DHCP Reservation
- Camera verified live at `192.168.1.45` (`ping` 0% loss, `http://192.168.1.45/snapshot.jpg` HTTP `200`, H.264 + AAC 8 kHz mono on `/livestream/11` and `/livestream/12`). `192.168.1.40` and `192.168.1.41` returned 100% packet loss.
- Centralization keeps `CAMERA_HOST` in `.env` as the single source of truth; `updateCameraConfig()` in [web/backend/src/system.ts](file:///home/chkdsk/c2l_nvr/web/backend/src/system.ts) renders [go2rtc.yaml.template](file:///home/chkdsk/c2l_nvr/go2rtc.yaml.template) preserving `#video=copy#audio=opus`.
- **Router recommendation:** Reserve `192.168.1.45` statically by the camera's MAC address in the router DHCP table so future router reboots cannot reassign the IP.

### Part 1: Startup / Lifecycle Scripts
- Added [scripts/lib.sh](file:///home/chkdsk/c2l_nvr/scripts/lib.sh), [scripts/start.sh](file:///home/chkdsk/c2l_nvr/scripts/start.sh), [scripts/stop.sh](file:///home/chkdsk/c2l_nvr/scripts/stop.sh), [scripts/status.sh](file:///home/chkdsk/c2l_nvr/scripts/status.sh), [scripts/logs.sh](file:///home/chkdsk/c2l_nvr/scripts/logs.sh), and updated [scripts/ctl.sh](file:///home/chkdsk/c2l_nvr/scripts/ctl.sh).
- Documented operator workflows and IP change steps in [docs/RUNBOOK.md](file:///home/chkdsk/c2l_nvr/docs/RUNBOOK.md).

### Part 2: Audio Interference Investigation
- Diffing `v1.2.0..v1.3.0-live` confirmed zero changes to `patches/eseecloud_aac.patch`, `docker-entrypoint.sh`, or `recorder-manager.ts`, and identical `go2rtc` binary SHA-256 (`f84d336c63dddb5f3a77dc240b1b2fa127068818de831c2c94bc65356b0ce162`).
- Historical vs current `-c copy` and raw camera measurements (`ffmpeg -vn -af volumedetect,astats`):
  - Clean Dec 4–5 MP4s: `DC offset: -0.000042 / -0.000043`, `Noise floor: -93.96 dB / -98.43 dB`, `Zero crossings: 38848 / 40220`.
  - Direct camera HTTP raw AAC (`/livestream/11`, bypassing `go2rtc`): `DC offset: -0.032606`, `Noise floor: -37.46 dB`, `RMS: -29.57 dB`, `Zero crossings: 10`, with continuous `0 Hz` DC band ([audio_raw_camera_stage_a.png](file:///home/chkdsk/c2l_nvr/data/regress_debug/audio_raw_camera_stage_a.png)).
  - `go2rtc` RTSP: `DC offset: -0.032846`, `Noise floor: -36.90 dB`.
  - User clap + silence recording ([c2l_20261208_031744.mp4](file:///home/chkdsk/c2l_nvr/recordings/2026-12-08/c2l_20261208_031744.mp4), `68.5 s`, constant `0.128000 s` audio PTS step): `Peak level: -0.298 dB` (`Min: -31540`, `Max: +31662`), `DC offset: -0.033035`, `Noise floor: -35.81 dB`.
  - Conclusion: DC offset, elevated noise floor, and ADC near-clipping come from the camera audio hardware itself. Recordings remain `-c copy`; live audio was left unfiltered per owner decision.

### Part 3: Live Overlay Fixes & Verification
- Added `computeSyncedOverlayDelayMs` in [web/frontend/src/app/utils/live-overlay.utils.ts](file:///home/chkdsk/c2l_nvr/web/frontend/src/app/utils/live-overlay.utils.ts) using MSE `end - current` buffer latency minus server-side `pipeline_age_ms` (`[web/backend/src/ai-bridge.ts](file:///home/chkdsk/c2l_nvr/web/backend/src/ai-bridge.ts)`).
- Hardened FFmpeg live RTSP startup flags (`-fflags nobuffer -flags low_delay -an -sn -dn -analyzeduration 200000 -probesize 131072 -flush_packets 1`), sped up initial `/snapshot.jpg` warmup polling (`500 ms`), raised `BoundedInferenceWorker` queue to `maxsize=2` in [ai-engine/app/main.py](file:///home/chkdsk/c2l_nvr/ai-engine/app/main.py), and tuned `persona:0.32` + `AI_MIN_AREA_RATIO=0.002` in [docker-compose.yml](file:///home/chkdsk/c2l_nvr/docker-compose.yml) (verified `0` false positives on idle frames).
- Verified post-rebuild live 35 s capture ([parte3_post_fix_walk.txt](file:///home/chkdsk/c2l_nvr/data/regress_debug/parte3_post_fix_walk.txt)): `128` SSE frames, `dropped_stale=0`, `unavailable=0` across active Motion Event `#2204`, `persona` detections emitted cleanly (`95–217 ms` inference, `194–238 ms` pipeline age, `4.0–4.3 fps`).

---

## Automated Verification Suites

- `./scripts/verify_scripts.sh`: **31/31** checks passed.
- `cd web/backend && npm test && npm run build`: **41/41** tests passed + `tsc` succeeded.
- `cd web/frontend && node --test src/app/utils/live-overlay.utils.test.ts && npm run build`: **5/5** unit tests passed + `ng build` succeeded.
- `docker exec c2l_ai_engine python3 -m unittest discover -s tests -v`: **8/8** Python unit tests passed.

## Git Status & Next Integration Step

- All fixes are committed cleanly on branch `fix/regressions`.
- `feat/stats` (`v1.4.0`) remains untouched on commit `d34718a` pending owner approval to rebase/merge after verification.
