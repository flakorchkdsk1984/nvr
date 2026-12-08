import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRenderedMediaRect,
  normBboxToCanvasRect,
  computeSafeLabelPosition,
  computeIoU,
  computeEffectiveBoxTtlMs,
  computeSyncedOverlayDelayMs,
  LiveDetectionTracker,
  validateLiveAiFramePayload,
} from './live-overlay.utils.ts';

describe('Live Overlay Geometry, OSD Avoidance, Tracker TTL & Validation', () => {
  test('computeRenderedMediaRect handles exact match, letterbox, pillarbox, and cover fit', () => {
    const exact = computeRenderedMediaRect(1280, 720, 640, 360, 'contain');
    assert.deepStrictEqual(exact, { x: 0, y: 0, width: 1280, height: 720 });

    // Narrow portrait mobile wrapper (360x640) containing 16:9 video -> top/bottom letterboxing
    const mobileContain = computeRenderedMediaRect(360, 640, 1280, 720, 'contain');
    assert.strictEqual(mobileContain.x, 0);
    assert.strictEqual(mobileContain.width, 360);
    assert.strictEqual(Math.round(mobileContain.height), 203);
    assert.ok(Math.abs(mobileContain.y - (640 - 202.5) / 2) < 0.01);

    // Ultrawide fullscreen (2560x1080) containing 16:9 video -> left/right pillarboxing
    const wideContain = computeRenderedMediaRect(2560, 1080, 1280, 720, 'contain');
    assert.strictEqual(wideContain.y, 0);
    assert.strictEqual(wideContain.height, 1080);
    assert.strictEqual(wideContain.width, 1920);
    assert.strictEqual(wideContain.x, 320);

    // Cover mode overflows width on tall container
    const tallCover = computeRenderedMediaRect(1000, 800, 1280, 720, 'cover');
    assert.strictEqual(tallCover.height, 800);
    assert.ok(tallCover.width > 1000);
    assert.ok(tallCover.x < 0);
  });

  test('normBboxToCanvasRect maps normalized coordinates into letterboxed video area', () => {
    const mediaRect = computeRenderedMediaRect(1280, 960, 1280, 720, 'contain');
    // mediaRect = { x: 0, y: 120, width: 1280, height: 720 }
    const px = normBboxToCanvasRect([0.25, 0.5, 0.75, 1.0], mediaRect);
    assert.strictEqual(px.x, 320);
    assert.strictEqual(px.y, 120 + 360);
    assert.strictEqual(px.w, 640);
    assert.strictEqual(px.h, 360);
  });

  test('computeSafeLabelPosition never places labels inside camera top 0..11% OSD strip', () => {
    const mediaRect = { x: 0, y: 100, width: 1000, height: 500 }; // OSD strip occupies y = 100..155
    const osdBottom = 100 + 500 * 0.11;

    // Case 1: Box touches top edge (y=105) and is tall -> label placed INSIDE below OSD bottom
    const topBox = { x: 200, y: 105, w: 120, h: 200 };
    const lblInside = computeSafeLabelPosition(topBox, mediaRect, 90, 19, 0.11);
    assert.ok(lblInside.y >= osdBottom, `Expected label y (${lblInside.y}) >= osdBottom (${osdBottom})`);
    assert.ok(lblInside.y + lblInside.h <= topBox.y + topBox.h);

    // Case 2: Small box near top edge inside OSD -> label placed BELOW box and below OSD
    const smallTopBox = { x: 200, y: 108, w: 90, h: 40 };
    const lblBelow = computeSafeLabelPosition(smallTopBox, mediaRect, 90, 19, 0.11);
    assert.ok(lblBelow.y >= osdBottom);
    assert.ok(lblBelow.y >= smallTopBox.y + smallTopBox.h);

    // Case 3: Box safely in lower half -> normal pill right above box
    const midBox = { x: 300, y: 320, w: 120, h: 160 };
    const lblAbove = computeSafeLabelPosition(midBox, mediaRect, 90, 19, 0.11);
    assert.strictEqual(lblAbove.y, 320 - 19 - 2);
  });

  test('LiveDetectionTracker enforces delay buffer, IoU smoothing, static toggle, and TTL expiration', () => {
    const tracker = new LiveDetectionTracker();
    const frame1 = {
      type: 'live_ai_frame' as const,
      status: 'live_active' as const,
      camera_id: 'c2l-y-a',
      frame_ts: 1000,
      inference_ms: 85,
      image_w: 640,
      image_h: 360,
      target_fps: 4,
      effective_fps: 4,
      real_fps: 4,
      suppressed_static_count: 1,
      detections: [
        { class: 'persona', category: 'persona' as const, confidence: 0.91, bbox_norm: [0.2, 0.2, 0.3, 0.6] as [number, number, number, number], static: false },
        { class: 'auto', category: 'vehiculo' as const, confidence: 0.85, bbox_norm: [0.7, 0.5, 0.9, 0.8] as [number, number, number, number], static: true },
      ],
    };

    tracker.enqueueFrame(frame1, 1000, 350);
    // Before 350ms delay expires -> nothing drawn yet
    tracker.flushDueFrames(1200, 750);
    assert.strictEqual(tracker.getRenderableBoxes(1200, 750, false).length, 0);

    // At 1350ms delay -> active box renders, static hidden unless requested
    tracker.flushDueFrames(1350, 750);
    const activeOnly = tracker.getRenderableBoxes(1350, 750, false);
    assert.strictEqual(activeOnly.length, 1);
    assert.strictEqual(activeOnly[0].class, 'persona');
    const personTrackId = activeOnly[0].id;

    const withStatic = tracker.getRenderableBoxes(1350, 750, true);
    assert.strictEqual(withStatic.length, 2);

    // Slightly moved person on next frame keeps same track ID via IoU
    tracker.enqueueFrame({
      ...frame1,
      frame_ts: 1250,
      detections: [
        { class: 'persona', category: 'persona', confidence: 0.93, bbox_norm: [0.22, 0.21, 0.32, 0.61], static: false },
      ],
    }, 1250, 350);
    tracker.flushDueFrames(1600, 750);
    const smoothBoxes = tracker.getRenderableBoxes(1620, 750, false);
    assert.strictEqual(smoothBoxes.length, 1);
    assert.strictEqual(smoothBoxes[0].id, personTrackId);

    // Faster walk step (disjoint IoU=0, center distance ~0.12 <= 0.18) still maintains smooth track ID
    tracker.enqueueFrame({
      ...frame1,
      frame_ts: 1500,
      detections: [
        { class: 'persona', category: 'persona', confidence: 0.94, bbox_norm: [0.34, 0.21, 0.44, 0.61], static: false },
      ],
    }, 1500, 350);
    tracker.flushDueFrames(1850, 750);
    const fastWalkBoxes = tracker.getRenderableBoxes(1860, 750, false);
    assert.strictEqual(fastWalkBoxes.length, 1);
    assert.strictEqual(fastWalkBoxes[0].id, personTrackId);

    // Dynamic TTL extends moderately at low fps without leaving boxes frozen for 2s
    assert.strictEqual(computeEffectiveBoxTtlMs(750, 4, 4), 750);
    assert.strictEqual(computeEffectiveBoxTtlMs(750, 2, 2), 1100);
    assert.strictEqual(computeEffectiveBoxTtlMs(750, 0.7, 2), 1100);

    // Synced MSE delay aligns real player latency minus AI pipeline age + manual trim
    assert.strictEqual(computeSyncedOverlayDelayMs('mse', 350, 600, 220), 380);
    assert.strictEqual(computeSyncedOverlayDelayMs('mse', 350, 150, 230), 0);
    assert.strictEqual(computeSyncedOverlayDelayMs('mse', 550, 600, 220), 580);
    assert.strictEqual(computeSyncedOverlayDelayMs('snapshot', 350, 500, 200), 0);
    assert.strictEqual(computeSyncedOverlayDelayMs('hls', 350, 500, 200), 1500);

    // After TTL (750ms after 1850ms => 2601ms) -> box expires automatically (never frozen)
    const expired = tracker.getRenderableBoxes(2601, 750, true);
    assert.strictEqual(expired.length, 0);
  });

  test('validateLiveAiFramePayload rejects invalid dimensions, boxes, and categories', () => {
    assert.strictEqual(validateLiveAiFramePayload(null), null);
    assert.strictEqual(validateLiveAiFramePayload({ type: 'wrong' }), null);
    assert.strictEqual(
      validateLiveAiFramePayload({
        type: 'live_ai_frame',
        camera_id: 'c2l',
        frame_ts: 123,
        image_w: 0,
        image_h: 360,
        detections: [],
      }),
      null
    );

    const mixed = validateLiveAiFramePayload({
      type: 'live_ai_frame',
      status: 'live_active',
      camera_id: 'c2l',
      frame_ts: 123,
      inference_ms: 80,
      image_w: 640,
      image_h: 360,
      detections: [
        { class: 'persona', category: 'invalid_cat', confidence: 0.8, bbox_norm: [0.1, 0.1, 0.5, 0.5], static: false },
        { class: 'persona', category: 'persona', confidence: 1.5, bbox_norm: [0.1, 0.1, 0.5, 0.5], static: false },
        { class: 'auto', category: 'vehiculo', confidence: 0.7, bbox_norm: [0.8, 0.2, 0.2, 0.8], static: false },
        { class: 'perro', category: 'animal', confidence: 0.75, bbox_norm: [0.1, 0.2, 0.3, 0.6], static: false },
      ],
    });
    assert.ok(mixed);
    assert.strictEqual(mixed!.detections.length, 1);
    assert.strictEqual(mixed!.detections[0].class, 'perro');
    assert.ok(computeIoU([0, 0, 0.5, 0.5], [0, 0, 0.5, 0.5]) === 1);
  });
});
