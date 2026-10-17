#!/usr/bin/env bash
#
# Generate test clips if needed, serve the repo root, and run every test.
# Requires ffmpeg, node, and Playwright (npm install).
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f test/clips/rot270.mp4 ] || [ ! -f test/clips/counter-vfr.mp4 ] \
        || [ ! -f test/clips/counter-single-gop.mp4 ] \
        || [ ! -f test/clips/counter-open-gop.mp4 ] \
        || [ ! -f test/clips/counter-vfr.webm ] || [ ! -f test/clips/startup.mp4 ] \
        || [ ! -f test/clips/midsize.mp4 ] || [ ! -f test/clips/hd.mp4 ] \
        || [ ! -f test/clips/counter-trimming-elst.mp4 ] \
        || [ ! -f test/clips/counter-leading-gap-elst.mp4 ] \
        || [ ! -f test/clips/counter-hevc10.mp4 ] \
        || [ ! -f test/clips/counter-vfr-fragmented.mp4 ] \
        || [ ! -f test/clips/counter-idx1.avi ] \
        || [ ! -f test/clips/counter-opendml.avi ] \
        || [ ! -f test/clips/counter-vfr.mkv ] \
        || [ ! -f test/clips/counter-vp8.webm ] \
        || [ ! -f test/clips/counter-av1.webm ] \
        || [ ! -f test/clips/counter-hevc.mkv ] \
        || [ ! -f test/clips/counter-mjpeg.avi ] \
        || [ ! -f test/clips/counter-mjpeg.mov ] \
        || [ ! -f test/clips/counter-vfr.gif ] \
        || [ ! -f test/clips/counter-full-frames.gif ] \
        || [ ! -f test/clips/corrupt-pure-garbage.bin ] \
        || [ ! -f test/clips/hd-long.mp4 ] \
        || [ ! -f test/clips/anamorphic.webm ]; then
    bash test/make-test-clips.sh
fi
# The Ogg fixtures need an ffmpeg with libtheora, which not every machine has;
# make-test-clips.sh skips them with a warning when there is none, and the tests
# that want them skip themselves when the files are absent.

# Node-only unit tests: no browser, no server. These run in plain Node directly
# against the src/ modules, up front and cheaply. The Matroska, Ogg and AVI
# parsers (their tables, their derived codec strings, and the WebM indexing
# progress reports), the GIF scan and its JavaScript decoder, the known-bad-codec routing decision, and the
# trimming-edit-list arithmetic are all pure enough to check without a browser —
# and the tables are where a browser walk is blind, since a subtly wrong sample
# table can still decode into right-looking frames.
node_status=0
node test/matroska-progress-test.mjs || node_status=1
node test/matroska-table-test.mjs || node_status=1
node test/decode-support-test.mjs || node_status=1
node test/edit-list-test.mjs || node_status=1
node test/mp4v-sample-entry-test.mjs || node_status=1
node test/unplayable-clip-test.mjs || node_status=1
node test/ogg-table-test.mjs || node_status=1
node test/avi-table-test.mjs || node_status=1
node test/gif-table-test.mjs || node_status=1
node test/progressive-index-test.mjs || node_status=1
node test/frame-reorder-bound-test.mjs || node_status=1
node test/rebuffer-logic-test.mjs || node_status=1
node test/decoder-lag-test.mjs || node_status=1
node test/seek-origin-test.mjs || node_status=1

# test/serve.py, not `python3 -m http.server`: the latter ignores Range headers
# and answers 200 with the whole file, which the engine reads over Range. That is
# survivable for a few-KB clip and nonsense for anything larger (see serve.py).
# TEST_PORT lets two checkouts run their suites at the same time (the test
# drivers read the same variable through test/harness.mjs).
TEST_PORT="${TEST_PORT:-8798}"
export TEST_PORT
python3 test/serve.py "$TEST_PORT" >/dev/null 2>&1 &
SERVER_PID=$!
# `|| true` is load-bearing: bash takes a failing EXIT trap's status as the
# script's own, and `kill` fails whenever the server has already gone. Without it
# this script's exit code reports whether the server outlived the tests, not
# whether the tests passed -- green runs exit 1 and CI reads them as failures.
trap 'kill "$SERVER_PID" 2>/dev/null || true' EXIT
sleep 1

status=0

# The correctness core runs under all three browser engines. WebKit here is the
# Safari/iOS engine, so a green run is the closest continuous-integration proxy
# for "works on a phone"; Firefox is the third independent decode+present stack.
# Each driver reads TEST_BROWSER through test/harness.mjs and carries its own
# explicit per-browser expectations (see frame-index-test.mjs), so a non-Chromium
# regression fails the run rather than passing quietly.
for browser in chromium webkit firefox; do
    echo "=== correctness core: $browser ==="
    TEST_BROWSER="$browser" node test/rotation-test.mjs || status=1
    TEST_BROWSER="$browser" node test/pixel-aspect-test.mjs || status=1
    TEST_BROWSER="$browser" node test/frame-index-test.mjs || status=1
    TEST_BROWSER="$browser" node test/display-test.mjs || status=1
    TEST_BROWSER="$browser" node test/offscreen-test.mjs || status=1
    TEST_BROWSER="$browser" node test/presented-frame-test.mjs || status=1
    TEST_BROWSER="$browser" node test/loop-region-test.mjs || status=1
    TEST_BROWSER="$browser" node test/open-gop-test.mjs || status=1
done

# Chromium-only. These lean on a Chrome DevTools Protocol session (startup's
# network throttling), Chromium's precise decoded-frame accounting (memory), or
# a Chromium-specific decoder error surface (decoder-failure), and the task they
# verify is engine bookkeeping that is not browser-specific — so running them
# under one engine is enough and porting them would only add contortions.
echo "=== chromium-only: startup, memory, stall, decoder-failure, source-unavailable, known-bad-codec, index-cache, progressive ==="
node test/startup-test.mjs || status=1
node test/memory-test.mjs || status=1
# stall plays a 1080p clip through serve.py's per-request latency and rate caps
# (which reach any browser, unlike CDP throttling) and pins that playback does
# not freeze on the encoded-byte reads. Engine bookkeeping again; one engine.
node test/stall-test.mjs || status=1
# rebuffer plays the same 1080p clip over a link BELOW its bitrate and pins that
# playback holds its clock and waits (buffering) rather than running on and
# dropping frames -- and that rebufferSeconds:0 restores the old dropping. The
# owned clock again; one engine.
node test/rebuffer-test.mjs || status=1
# paused-frame pins the non-negotiable invariant that a PAUSE lands on the exact
# frame the clock is on, even when playback was lagging (dropping frames): pixel-
# verified on a counter clip, and convergence-verified while dropping over a slow
# link. The owned clock; one engine.
node test/paused-frame-test.mjs || status=1
# loop-decode pins that a looped SINGLE-GOP clip (one keyframe, every frame
# decoded from frame 0) plays every loop without the decode circuit-breaker
# giving up on a frame, in both cache regimes: a clip that fits the budget stays
# resident across the wrap (no re-decode after loop 1), and one that exceeds it
# takes its inherent one-restart-per-wrap without a false stall, with the loop
# origin's bytes prefetched. Engine bookkeeping (eviction, the circuit-breaker,
# byte prefetch); one engine covers it.
node test/loop-decode-test.mjs || status=1
node test/decoder-failure-test.mjs || status=1
# source-unavailable renames a real picked file out from under each tier and pins
# that the engine fails once, fatally, with sourceUnavailable -- rather than
# retrying the read every tick forever behind a silently frozen picture.
# Chromium-only because only there does Playwright hand a file input a real
# path, so the File is disk-backed and the rename is felt.
node test/source-unavailable-test.mjs || status=1
# known-bad-codec spoofs navigator.vendor to exercise the WebKit routing path from
# Chromium (the decision is codec-string-based, so no real HEVC decode is needed).
node test/known-bad-codec-test.mjs || status=1
# index-cache exercises the IndexedDB cache: hit returns identical tables, any
# changed or absent validator is a miss and rebuild. IndexedDB behaves the same
# across engines, so one engine covers it.
node test/cache-test.mjs || status=1
# progressive drives the WebCodecs engine against an index that is still being
# built and checks that a frame named early is the same picture once the pass has
# finished. The certification rules themselves are engine-independent and proved
# in progressive-index-test.mjs, so one engine covers the playback half.
node test/progressive-test.mjs || status=1

# Chromium-only too, but for a different reason: robustness-test pins that
# malformed and truncated inputs fail softly (bounded time, no page crash). That
# graceful-degradation contract is engine bookkeeping, not a decode-path
# difference, so one engine exercises it fully.
echo "=== chromium-only: robustness ==="
node test/robustness-test.mjs || status=1

# Chromium-only: the multi-engine sync benchmark. Several engines are driven
# forward one frame per tick by a single host clock (never engine.play()) and
# the composite is only "shown" once every engine has that frame — the model the
# annotator uses for exact synchronized multi-video playback. It pins two things
# a decode-path change could quietly break: forward-by-one seeks stay cheap
# (~1 tick/frame, so real time is sustained), and the barrier composites the
# exact target frame from every engine at once. It manages its own server, so it
# runs after the shared one is set up but does not depend on it.
echo "=== chromium-only: multi-engine sync benchmark ==="
node test/sync-benchmark.mjs || status=1

# Fold in the Node-only unit tests that ran before the server came up.
[ "$node_status" -eq 0 ] || status=1
exit "$status"
