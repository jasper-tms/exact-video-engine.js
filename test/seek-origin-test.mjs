// Unit test for VideoEngine keeping the frame a paused seek left behind.
//
// A viewer comparing two frames flips between them with programmatic seeks:
// A, B, A, B. Every seek relocates the cache's keep window, and the eviction
// pass used to drop the frame just left the moment the new one painted — so
// each flip re-decoded its target's run from the keyframe, which on a long GOP
// is seconds per flip. The engine now pins that one frame (the "seek origin")
// until the next seek replaces it or play() releases it.
//
// Two cases, one per eviction pass that could drop the origin:
//   - A and B in DIFFERENT GOPs: A falls outside B's keep window, so the
//     keep-window pass is what must spare it;
//   - A and B in the SAME long GOP: A sits inside B's keep window (which reaches
//     back to the keyframe) but far behind the playhead, so the byte-budget
//     pass, which drops farthest-behind first, is what must spare it.
// Each also pins that play() releases the pin, and that the pinned frame
// counts toward the budget rather than lifting the memory ceiling.
//
// Runs in plain Node: stubs replace the decoder, the byte reader and the canvas.
import { VideoEngine } from '../src/video-engine.js';

const FRAME_COUNT = 400;
const MICROSECONDS_PER_FRAME = 16667;
// 1080p: big enough frames that the default byte budget holds only about a
// dozen, so the budget pass genuinely runs.
const WIDTH = 1920;
const HEIGHT = 1080;

globalThis.EncodedVideoChunk = class { constructor(init) { Object.assign(this, init); } };
globalThis.createImageBitmap = async () => ({ width: WIDTH, height: HEIGHT, close() {} });

// Emits every frame as soon as it is fed: decode order is display order.
class ImmediateDecoder {
  constructor(output) { this._output = output; this.decodeQueueSize = 0; this.state = 'configured'; }
  configure() { this.state = 'configured'; }
  reset() {}
  close() { this.state = 'closed'; }
  decode(chunk) {
    this._output({ timestamp: chunk.timestamp, displayWidth: WIDTH, displayHeight: HEIGHT, close() {} });
  }
  async flush() {}
}

function makeEngine(keyframeInterval) {
  const canvas = { getContext: () => ({ clearRect() {}, drawImage() {} }), width: 0, height: 0 };
  const engine = new VideoEngine(canvas);
  const samples = [], keyframeDecodeIndices = [], microsToDisplay = new Map();
  for (let i = 0; i < FRAME_COUNT; i++) {
    const cts = i * MICROSECONDS_PER_FRAME;
    samples.push({ offset: i * 1000, size: 1000, isSync: i % keyframeInterval === 0, cts, duration: MICROSECONDS_PER_FRAME });
    if (i % keyframeInterval === 0) keyframeDecodeIndices.push(i);
    microsToDisplay.set(cts, i);
  }
  const presentationTimes = Float64Array.from({ length: FRAME_COUNT }, (_, i) => i * MICROSECONDS_PER_FRAME / 1e6);
  engine._adoptIndex({
    presentationTimes,
    frameAtTime: (t) => Math.min(FRAME_COUNT - 1, Math.max(0, Math.floor(t * 1e6 / MICROSECONDS_PER_FRAME + 1e-9))),
    reader: null, timescale: 1e6, rotation: 0, videoWidth: WIDTH, videoHeight: HEIGHT,
    decoderConfig: { codec: 'avc1.640028', codedWidth: WIDTH, codedHeight: HEIGHT },
    samples, keyframeDecodeIndices, microsToDisplay,
    displayToDecode: Int32Array.from({ length: FRAME_COUNT }, (_, i) => i),
    numFrames: FRAME_COUNT, duration: FRAME_COUNT * MICROSECONDS_PER_FRAME / 1e6,
    completionState: 'complete',
  });
  engine._videoDecoder = new ImmediateDecoder((frame) => engine._absorb(frame));
  engine._ensureBytes = async () => {};
  engine._sliceSample = () => new Uint8Array(1);
  engine._drawBitmap = () => {};
  engine.ready = true;
  return engine;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Wait for the driver to finish filling the read-ahead and the cache to stop
// changing, so a check sees what eviction settled on, not a frame in flight.
async function settle(engine) {
  let previous = '';
  for (let stable = 0; stable < 5;) {
    await sleep(5);
    const now = `${engine._driving}:${engine._pending.size}:${[...engine._cache.keys()].join(',')}`;
    stable = (now === previous && !engine._driving && engine._pending.size === 0) ? stable + 1 : 0;
    previous = now;
  }
}

// Paint `frame` and run the host's next tick: update() re-requests the frame
// under the playhead every tick, and that request is what runs eviction once
// the previous frame is no longer the one on screen.
async function show(engine, frame) {
  engine._present(frame);
  engine._request(frame);
  await settle(engine);
}

// Seek to `frame` the way a paused host does, and paint it once it is decoded.
async function seekAndShow(engine, frame) {
  engine.seekToFrame(frame);
  await engine.ensureFrame(frame);
  await show(engine, frame);
}

let failures = 0;
function check(name, condition, detail) {
  if (!condition) { failures += 1; console.error(`FAIL seek-origin: ${name}${detail ? `: ${detail}` : ''}`); }
}

for (const { label, keyframeInterval, frameA, frameB } of [
  { label: 'different GOPs', keyframeInterval: 100, frameA: 10, frameB: 250 },
  { label: 'one long GOP', keyframeInterval: FRAME_COUNT, frameA: 10, frameB: 250 },
]) {
  const engine = makeEngine(keyframeInterval);
  const budget = engine._cacheBudget;
  check(`${label}: B is beyond A's read-ahead (or this tests nothing)`,
    frameB - frameA > budget, `budget ${budget}`);

  await seekAndShow(engine, frameA);
  await seekAndShow(engine, frameB);
  check(`${label}: A stays resident after seeking A -> B`, engine._cache.has(frameA));
  check(`${label}: the pinned frame counts toward the budget`,
    engine._cache.size <= budget, `${engine._cache.size} resident, budget ${budget}`);

  // Flip back: A must come straight from the cache, and B must now be the pin.
  engine.seekToFrame(frameA);
  check(`${label}: A is still resident at the moment of the flip back`, engine._cache.has(frameA));
  await show(engine, frameA);
  check(`${label}: B stays resident after flipping back B -> A`, engine._cache.has(frameB));

  engine.seekToFrame(frameB);
  check(`${label}: B is resident at the second flip`, engine._cache.has(frameB));
  await show(engine, frameB);

  // Playing on from B releases the pin on A: walk the playhead forward the way
  // playback does, and A must go once eviction next needs the room.
  engine.play();
  for (let frame = frameB + 1; frame <= frameB + 10; frame++) {
    engine.seekToFrame(frame);
    await engine.ensureFrame(frame);
    await show(engine, frame);
  }
  check(`${label}: play() releases the pinned frame`, !engine._cache.has(frameA));
  engine.pause();
}

if (failures) process.exit(1);
console.log('PASS seek-origin: all cases');
