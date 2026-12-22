# Live capture — plan 2026-12-03

Goal: while the user walks a scene with the phone, the screen shows the scene
building up as a point cloud seen from the phone's current pose, not the camera
picture; photographs are taken automatically when the pose says a new one is
worth it. Scaniverse's capture, in the phone's browser.

Decided 2026-12-03: first-person view, iPhone from day one. Results and status
are in the lab log (2026-12-03): the recorder page is up
(https://nightly.arrival.space/splatjs/rec/index.html), and the tracker passes
its Phase 1 gate on the camping walk (0.6–1.3 % ATE against COLMAP, no loss)
once it refines the focal itself.

## Where the app stands (reviewed at a84620c; live runs 00f359d of 09-18)

- **Capture** (`app/js/camera.js`): a full-screen `<video>` and a manual
  shutter. Stills are drawn from the stream at 640 px wide; the video mode is
  switched off (`VIDEO_CAPTURE = false`). Exposure/white balance lock on
  Android only. No pose, no feedback on overlap or coverage, no sensors.
- **Solve** (`src/sfm/sfm.js`): batch. All features (SIFT on a worker pool) →
  all pairs (GPU) → union-find tracks over the whole match graph → focal
  search (several throwaway passes) → incremental registration with interim
  BA → final BA. `runGeometry` is one ~1,100-line closure over the complete
  graph; it cannot take an image that arrives later.
- **The cloud that builds up on screen** is the last stage's `register`
  events (`onStage` in app.js → `Viewport.draw({cloud})`). It looks fast
  because features and matching were paid before it. Truck, standard tier,
  RTX 5080: SIFT 52 s, pair geometry 50 s, focal search 10 s, registration +
  BA 249 s. So the display is quick; producing poses from a stream is a
  different machine that does not exist yet.
- **Drawing**: canvas 2D, one `fillRect` per point, at most 22 k points. Fine
  for a solve beat, not for a 60 fps first-person view.
- **Reusable as they are**: `geometry.js` (`ransacE`, `selectPose`,
  `pnpRansac`, `p3pBearings`, `triangulateN`, `refinePose`), `ba.js` (Schur
  BA, shared focal, `yieldFn`), `features.js` (Shi-Tomasi + oriented BRIEF,
  the pre-SIFT front end — exactly a tracker's corner detector and a
  relocalisation descriptor), the LK code in `refineObsLK`, the focus and
  motion scorers in `io/video.js`, `featworker.js`, `gpuMatchAll`, and three
  solver doors: `opts._feats` (features computed elsewhere), `opts.focalPx`,
  `Session.useKnownCameras`.

## The design in one paragraph

Two rates. A **tracker** follows every camera frame on a small grayscale and
gives the pose the view is drawn from; a **mapper** works per keyframe and
owns the points. The live map is **guidance** — display, auto shutter,
coverage. The poses the splat trains on still come from the batch solver,
which is measured against COLMAP; the live session feeds it (features
extracted during capture, focal, which keyframes overlap) so that "Done" is
followed by a short solve instead of the whole one. A live tracker that
fails therefore costs the user nothing but the preview: the capture falls
back to the motion-window shutter the video path already uses.

## Parts

1. **Frame pump** (`app/js/livecapture.js`). `getUserMedia` 1080p →
   `requestVideoFrameCallback` → a 480-px gray for the tracker worker. The
   full frame is kept only when the keyframe policy says so (JPEG encode off
   the main thread), at the training size rather than today's 640.
2. **Sensors.** `DeviceMotionEvent`: the gyro rate, integrated, is the
   rotation between frames (a prior for the tracker, and what turns the view
   at display rate between vision updates — the reason a 10–15 Hz tracker can
   still feel locked); the accelerometer's gravity is the world's up. iOS asks
   permission, on the Start tap. Gyro rate also predicts motion blur.
3. **Tracker** (`src/live/track.js`, worker, CPU). ~300 Shi-Tomasi corners,
   pyramidal KLT from the previous frame with the gyro rotation as the
   starting guess, then `pnpRansac` + `refinePose` against the map points
   those corners belong to. Output: pose, tracked count, shared fraction with
   the nearest keyframes.
4. **Initialisation.** No map until the phone has moved sideways: two-view
   `ransacE` once the median parallax of the tracks passes ~2°, checked
   against the gyro's rotation. Focal starts at the phone main lens (24–26 mm
   equivalent) times a video crop guess; BA frees the shared focal after ~8
   keyframes. Until then the screen is the camera picture with the tracked
   corners on it and "move sideways".
5. **Mapper** (`src/live/map.js`, worker). Per keyframe: triangulate the
   corners tracked since the last one, local BA over the last ~8 keyframes
   (`bundleAdjust`), drop points with high reprojection error. Keyframes keep
   BRIEF descriptors; when the tracker loses the map it relocalises by
   descriptor match + PnP against the nearest keyframes.
6. **Keyframe policy** — a photograph is taken when all hold:
   - *new view*: the fraction of tracked map points shared with the nearest
     keyframe is under ~80 %, or the baseline to it is over ~5 % of the
     median scene depth, or the view direction onto the points in frame is
     new by > ~10° (a second pass over the same wall from another side);
   - *sharp*: gyro rate under a threshold and the focus score a local
     maximum over the last ~0.2 s (the scorer from `io/video.js`);
   - *budget*: the device cap (phone 140) widens the thresholds instead of
     stopping the capture.
7. **View** (`app/js/pointview.js`). A WebGPU point renderer (instanced
   quads, colour from the keyframe, grow-in fade), first person from the live
   pose. Points carry the number of distinct directions they were seen from;
   under-covered ones are tinted, which is the coverage guide. Tracking lost
   → the camera picture fades back in over the cloud until it relocalises.
8. **Progressive solve.** Each keyframe goes to a SIFT worker as it is
   taken. On Done: `runSfM` with `_feats`, the live focal as `focalPx`, and a
   pair list from the live map's covisibility instead of the dense grid (new
   option `pairs`). SIFT keypoints matched along the epipolar lines of the
   live poses (the mechanism `extendTracks` already has) can also be
   triangulated during capture and added to the view — the cloud then has
   the density of today's solve view rather than 300 corners a keyframe.
9. **Later, its own decision: a live splat.** Seed Gaussians from the map
   and train while capturing. The trainer packs all targets in `setup()`; it
   needs "add a camera" and "add seed rows". GPU contention with the view and
   iOS memory make this the research end of the project.

## Android shortcut, and why it is not the plan

Chrome on Android has WebXR `immersive-ar` with `camera-access`: ARCore's
pose, intrinsics and the camera image per frame. That replaces parts 3–5 and
gives metric poses for `useKnownCameras`. iPhone Safari has no WebXR, so it
cannot be the product. It is worth a day as the **reference trajectory** for
grading the JS tracker on the same walk, and can become the Android path
later.

## Measured, in this order

- **Phase 0 — numbers from two phones (one iPhone, one Android).** A recorder
  page (`app/rec.html`) that saves the camera video plus the DeviceMotion log with
  timestamps, and prints: ms per frame for pump + gray at 480 px, KLT on 300
  points, gyro sample rate and its offset against video frame times, SIFT
  per 640 / 960 px keyframe in a worker while the camera runs. Three recorded
  walks (room, object orbit, outdoor) become the fixtures for everything
  after. *Stop rule*: pump + tracker over ~40 ms a frame on the iPhone → the
  view becomes a third-person overview updated per keyframe (today's solve
  view, live) and the first-person lock waits for a GPU front end.
- **Phase 1 — tracker and mapper against the recordings, on the desktop.** A
  replay harness (headless Chrome, like `tests/quality`) feeds video + IMU
  log through `src/live`. Gates: no unrecovered loss on the three walks;
  live trajectory within ~3 % of path length of the batch solve of the same
  keyframes (guidance grade, not COLMAP grade).
- **Phase 2 — the capture screen**, behind `?live`: cloud view, auto
  shutter, coverage tint, lost/relocalise. Hands photos to `useOwnPhotos`
  unchanged. Gates: on the same walk the automatic keyframes register and
  train at least as well as the video extractor's picks (camping walk: 88
  frames, 25.3 dB at 30k) — registered fraction and held-out PSNR.
- **Phase 3 — progressive solve.** Gate: time from Done to the first
  training step, against Phase 2, at equal registration and ATE.
- **Phase 4 — live splat.** Decided after Phase 2 is in people's hands.

## Risks

- **Monocular tracking by hand, in JS**: rotation on the spot, blank walls,
  fast pans, rolling shutter. The gyro covers rotation; relocalisation
  covers loss; the fallback shutter covers everything else. Unproven until
  Phase 1.
- **CPU budget on phones.** SIFT for a 960-px frame is ~0.45 core-seconds on
  the desktop (Truck quick tier: 251 images, 8 workers, 13.8 s); a phone core
  is 2–3× slower, the video extractor's rate is ~4 frames/s. Extraction will
  lag the capture and finish shortly after Done; at 640 px it keeps up. The
  tracker worker must not starve — two SIFT workers, not three.
- **iOS**: no exposure lock, motion permission prompt, WebGPU device loss on
  backgrounding, heat over a two-minute capture with camera + workers + GPU.
- **Focal of a video stream** is the lens times an unknown crop (lab log
  09-15). The live map tolerates a 15 % error at initialisation; BA has to
  find the rest, and the batch solver keeps its own search as the fallback.
- **Scale and drift**: the live map is scale-free and drifts on long walks
  without loop closure. Acceptable for guidance; the batch solve closes the
  loops.
