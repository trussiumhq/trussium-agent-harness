# Local frontend probe

This probe serves a production Vite bundle from disposable loopback, replaces API
responses with synthetic sessions/model names, and streams events over real
local HTTP SSE. It neither accesses a running harness nor calls a model, so the
times do **not** represent provider inference or a production deployment.

```sh
node ui/node_modules/vite/bin/vite.js build ui --outDir /tmp/trussium-ui-probe
CHROME_BIN=/path/to/chrome node ui/tests/frontend-perf-probe.mjs /tmp/trussium-ui-probe 5
```

## Observed change: batch display events

The baseline was the checked-in production bundle at `9bb8ba5`. The comparison
was built from the same source with display transcript events batched once per
animation frame, a 50 ms fallback timer, and a synchronous drain at stream end.
Approval, run status, and preview logic still process each event on delivery.

Five desktop samples per build, each cold in a new Chrome 158.0.8127.108 profile
on x86-64 macOS. The synthetic route delays launch acceptance by 40 ms, then
streams 120 tool events at a nominal 2 ms interval plus a completion event.
One separate exact 390 px run measures the narrow layout.

| Measured local median | Baseline | Batched |
| --- | ---: | ---: |
| Navigation to composer in DOM | 371.5 ms | 389.2 ms |
| JS response end to composer in DOM | 50.7 ms | 45.6 ms |
| Click to pending control in DOM | 8.0 ms | 6.4 ms |
| First to last SSE message delivered | 302.3 ms | 284.1 ms |
| Last SSE message to last Steps DOM update | 2.1 ms | 2.3 ms |
| Observed Steps count updates | 93 | 18 |
| Session-step local storage writes | 93 | 18 |
| Cumulative serialized string characters written | 1,452,265 | 299,399 |
| Largest sampled frame gap | 16.8 ms | 16.8 ms |

All desktop trials persisted 121 ordered events. For the 390 px viewport,
main width stayed 140 px and goal width stayed 62 px; layout is independent
of this performance change.

A MutationObserver counts visible Steps updates, not React component calls.
String characters measure repeated serialization work, not disk usage.
Cold and wall-clock results vary with scheduling; this is not a startup-speed
or model-speed claim. The strongest evidence is the reduction in Steps
updates and storage writes while preserving every event in order.

## Rebased lifecycle verification

After rebasing to `fab56ef`, one smoke sample against the regenerated
production bundle preserved all 121 ordered events with 20 Steps updates and
20 writes. This one sample is a functional smoke check, not a new estimate of
speedup.

The separate `stream-display-batch.browser.mjs` fixture holds both flush
callbacks to verify that approval presentation is immediate, stream end
drains the tail once, and a run in A cannot write to selected session B.
It also tests a cacheable pagehide and a departing pagehide. A disposable
build whose fixture exposes `() => root.unmount()` to the same test checks
the React cleanup directly. Teardown preserves only already received
events; it does not reconnect an unfinished run after a full reload.
