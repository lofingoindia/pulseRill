import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dropReasonHint,
  dropReasonLabel,
  dropToast,
  summarizeDrops,
} from "../src/lib/drops.js";
import type { TraceDrops } from "../src/api/types.js";

const HOUR = 3600000;
// 10:30 on some day: the window's last hour starts at 10:00.
const now = Date.UTC(2026, 11, 12, 10, 30);
const thisHour = Date.UTC(2026, 11, 12, 10);

const drops = (extra: Partial<TraceDrops> = {}): TraceDrops => ({
  windowHours: 24,
  spans: 0,
  traces: 0,
  reasons: {},
  hourly: [],
  ...extra,
});

test("an older collector without drops gives no summary", () => {
  assert.equal(summarizeDrops(undefined, now), undefined);
});

test("nothing dropped: zero counts, no reasons and a flat 24-hour line", () => {
  const summary = summarizeDrops(drops(), now)!;
  assert.equal(summary.spans, 0);
  assert.equal(summary.traces, 0);
  assert.deepEqual(summary.reasons, []);
  assert.equal(summary.hourly.length, 24);
  assert(summary.hourly.every((value) => value === 0));
  assert.equal(summary.peak, 0);
});

test("missing hours are filled with zero and each hour lands in its bar", () => {
  const summary = summarizeDrops(
    drops({
      spans: 70,
      traces: 3,
      hourly: [
        { hour: thisHour - 23 * HOUR, spans: 10, traces: 1 },
        { hour: thisHour - 5 * HOUR, spans: 40, traces: 2 },
        { hour: thisHour, spans: 20, traces: 0 },
      ],
    }),
    now,
  )!;
  assert.equal(summary.hourly.length, 24);
  assert.equal(summary.hourly[0], 10);
  assert.equal(summary.hourly[18], 40);
  assert.equal(summary.hourly[23], 20);
  assert.equal(
    summary.hourly.reduce((a, b) => a + b, 0),
    70,
  );
  assert.equal(summary.peak, 40);
});

test("hours outside the window and hostile values don't break the chart", () => {
  const summary = summarizeDrops(
    drops({
      // A huge window from a misbehaving server is capped.
      windowHours: 1e9,
      spans: -5,
      traces: Number.NaN,
      hourly: [
        { hour: thisHour - 1000 * HOUR, spans: 99, traces: 0 },
        { hour: thisHour, spans: Number.POSITIVE_INFINITY, traces: 0 },
      ],
    }),
    now,
  )!;
  assert.equal(summary.hourly.length, 168);
  assert(summary.hourly.every((value) => value === 0));
  assert.equal(summary.spans, 0);
  assert.equal(summary.traces, 0);
});

test("reasons get plain labels and fixes, largest first, empty ones left out", () => {
  const summary = summarizeDrops(
    drops({
      spans: 1200,
      traces: 40,
      reasons: {
        span_quota: { spans: 200, traces: 0 },
        trace_quota: { spans: 1000, traces: 40 },
        clock_skew: { spans: 0, traces: 0 },
      },
    }),
    now,
  )!;
  assert.deepEqual(
    summary.reasons.map((reason) => [reason.code, reason.label, reason.spans]),
    [
      ["trace_quota", "Over traces/min limit", 1000],
      ["span_quota", "Over spans/sec limit", 200],
    ],
  );
  assert.match(summary.reasons[0].hint, /HM_MAX_TRACES_PER_MINUTE/);
  assert.match(summary.reasons[1].hint, /HM_MAX_SPANS_PER_SECOND/);
});

test("every reason code the collector reports has its own label", () => {
  for (const code of [
    "trace_quota",
    "span_quota",
    "trace_span_limit",
    "trace_cycle_or_depth",
    "invalid_span",
    "clock_skew",
    "too_old",
    "span_conflict",
  ]) {
    assert.notEqual(dropReasonLabel(code), code);
    assert.doesNotMatch(dropReasonHint(code), /reports this as/);
  }
});

test("an unknown reason from a newer collector still reads as words", () => {
  assert.equal(dropReasonLabel("storage_pressure"), "Storage pressure");
  assert.equal(dropReasonLabel("__"), "Other");
  assert.match(dropReasonHint("storage_pressure"), /storage_pressure/);
  const summary = summarizeDrops(
    drops({ spans: 3, reasons: { brand_new: { spans: 3, traces: 0 } } }),
    now,
  )!;
  assert.equal(summary.reasons[0].label, "Brand new");
});

test("hostile hourly and reasons shapes are ignored instead of crashing", () => {
  const hostile = [
    { hourly: { a: 1 }, reasons: "abc" },
    { hourly: [null, 7, "x", { hour: "1" }], reasons: null },
    { hourly: "abc", reasons: [{ spans: 9 }] },
    { reasons: { x: null, y: 5, z: "spans" } },
  ];
  for (const extra of hostile) {
    const summary = summarizeDrops(
      drops({
        spans: 5,
        hourly: [{ hour: thisHour, spans: 5, traces: 0 }],
        ...(extra as unknown as Partial<TraceDrops>),
      }),
      now,
    )!;
    assert.equal(summary.hourly.length, 24);
    assert.equal(summary.spans, 5);
    assert.deepEqual(summary.reasons, []);
  }
  // Good entries next to bad ones still count.
  const mixed = summarizeDrops(
    drops({
      spans: 5,
      hourly: [null, { hour: thisHour, spans: 5, traces: 0 }] as never,
      reasons: { x: null, trace_quota: { spans: 5, traces: 1 } } as never,
    }),
    now,
  )!;
  assert.equal(mixed.hourly[23], 5);
  assert.deepEqual(
    mixed.reasons.map((reason) => reason.code),
    ["trace_quota"],
  );
});

test("span_window has no label of its own: the collector never stores it", () => {
  assert.equal(dropReasonLabel("span_window"), "Span window");
  assert.match(dropReasonHint("span_window"), /reports this as/);
});

test("too_old names both the SDK limit and the OTLP setting", () => {
  assert.match(dropReasonHint("too_old"), /5 minutes/);
  assert.match(dropReasonHint("too_old"), /HM_OTLP_MAX_SPAN_AGE_SECONDS/);
});

test("a browser clock behind the collector doesn't shift the bars", () => {
  // The collector's newest hour is two hours after the browser's.
  const summary = summarizeDrops(
    drops({
      spans: 30,
      hourly: [
        { hour: thisHour - 21 * HOUR, spans: 5, traces: 0 },
        { hour: thisHour + HOUR, spans: 10, traces: 0 },
        { hour: thisHour + 2 * HOUR + 1234, spans: 15, traces: 0 },
      ],
    }),
    now,
  )!;
  assert.equal(summary.hourly[23], 15);
  assert.equal(summary.hourly[22], 10);
  assert.equal(summary.hourly[0], 5);
  assert.equal(
    summary.hourly.reduce((a, b) => a + b, 0),
    30,
  );
  // A browser ahead of the collector keeps its own hour last.
  const ahead = summarizeDrops(
    drops({
      spans: 4,
      hourly: [{ hour: thisHour - HOUR, spans: 4, traces: 0 }],
    }),
    now,
  )!;
  assert.equal(ahead.hourly[22], 4);
  assert.equal(ahead.hourly[23], 0);
});

test("one toast per visit, only when a refresh finds more drops", () => {
  // The first count is the baseline.
  assert.equal(dropToast(undefined, 100, false), 0);
  assert.equal(dropToast(100, 100, false), 0);
  assert.equal(dropToast(100, 90, false), 0);
  assert.equal(dropToast(90, 140, false), 50);
  // Once toasted, the page stays quiet for the rest of the visit.
  assert.equal(dropToast(140, 200, true), 0);
  assert.equal(dropToast(undefined, 200, true), 0);
});
