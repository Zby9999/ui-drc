import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { calibrateSnapshot } from "../src/calibrate.mjs";
import { createCropStore } from "../src/crops.mjs";
import { applyEscalation, runEscalation } from "../src/escalate.mjs";

const viewport = { width: 400, height: 200 };
function fixture() {
  const measurements = [
    ["vertical-clipping", { clipPx: 7 }],
    ["sibling-alignment", { siblingDriftPx: 9 }],
    ["icon-alignment", { iconOffsetPx: 4 }],
    ["corner-inset", { cornerInsetDeltaPx: 4 }],
  ].map(([category, metrics], i) => {
    const box = { x: i * 100, y: 40, width: 40, height: 32 };
    return {
      category,
      metrics,
      flags: {},
      measurementId: "b0:m" + i,
      geometry: { bandIndex: 0, selector: "#private" + i, docBbox: box, captureBox: box, viewportBbox: box },
    };
  });
  return calibrateSnapshot({ measurements, meta: { viewport } });
}
test("promotion, dismissal and holistic additions clip, dedupe, renumber and preserve input", () => {
  const report = fixture(),
    before = structuredClone(report);
  const issue = {
    category: "sibling-alignment",
    summary: "Offset",
    suggestedFix: "Align centers.",
    confidence: 0.95,
  };
  const result = applyEscalation(report, {
    viewport,
    promoted: [{ findingId: "dfm-1", note: "Visible offset", confidence: 0.94 }],
    dismissedIds: ["dfm-2"],
    added: [
      { ...issue, viewportBbox: { x: 100, y: 40, width: 40, height: 32 } },
      { ...issue, viewportBbox: { x: 390, y: -10, width: 30, height: 30 } },
      { ...issue, viewportBbox: { x: 500, y: 0, width: 10, height: 10 } },
    ],
  });
  assert.deepEqual(
    result.drc.violations.map((x) => x.id),
    ["drc-1", "drc-2", "drc-3"],
  );
  assert.deepEqual(result.drc.violations[2].geometry.viewportBbox, { x: 390, y: 0, width: 10, height: 20 });
  assert.equal(result.drc.violations[1].sourceMeasurementId, "b0:m1");
  assert.ok(result.drc.violations[1].suggestedFix && !("loupeIndex" in result.drc.violations[1]));
  assert.deepEqual(
    result.dfm.needs_review.map((x) => [x.id, x.loupeIndex, x.sourceMeasurementId]),
    [["dfm-1", 1, "b0:m3"]],
  );
  assert.deepEqual(
    result.waived.map((x) => [x.id, x.waiverSource]),
    [["waive-1", "system-2"]],
  );
  assert.deepEqual(report, before);
});
async function captured() {
  const fullPng = await sharp({ create: { width: 800, height: 400, channels: 3, background: "white" } })
    .png()
    .toBuffer();
  const band = { bandIndex: 0, fullPng, capW: 400, capH: 200, imgW: 800, imgH: 400 };
  const report = fixture();
  const store = await createCropStore([band], report, { noCrops: true });
  return { band, report, store };
}
test("escalate sends one in-memory strip and only neutral DFM data via injected fetch", async () => {
  const { report, store } = await captured();
  let calls = 0;
  const fetcher = async (url, options) => {
    calls++;
    assert.equal(url, "https://api.openai.com/v1/responses");
    const body = JSON.parse(options.body);
    assert.equal(body.model, "gpt-6.3-astra");
    const content = body.input[0].content;
    assert.equal(content.length, 2);
    assert.equal(
      content[1].image_url,
      "data:image/png;base64," + store.loupeStrip.pngBuffer.toString("base64"),
    );
    assert.doesNotMatch(content[0].text, /private|vertical-clipping|suggestedFix|drc-1/);
    assert.match(content[0].text, /siblingDriftPx/);
    const verdicts = [
      { id: "dfm-1", verdict: "confirm", reason: "Visible drift" },
      { id: "dfm-2", verdict: "dismiss", reason: "Intentional" },
    ];
    return Response.json({
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ verdicts }) }] }],
      usage: { input_tokens: 300, output_tokens: 40 },
    });
  };
  const patch = await runEscalation(report, store, { viewport, fetcher, apiKey: "offline" });
  assert.equal(calls, 1);
  assert.equal(patch.usage.inputTokens, 300);
  const r = applyEscalation(report, patch);
  assert.equal(r.waived[0].reason, "Intentional");
  assert.equal(r.dfm.needs_review.length, 1);
  assert.equal(r.drc.violations.length, 2);
});
test("empty and fast modes never call a judge, incomplete evidence cannot silently dismiss", async () => {
  const judge = () => assert.fail("unexpected judge call");
  for (const [r, mode] of [
    [fixture(), "fast"],
    [calibrateSnapshot({ measurements: [] }), "escalate"],
  ]) {
    assert.equal((await runEscalation(r, null, { mode, judge })).usage.apiCalls, 0);
  }
  await assert.rejects(
    runEscalation(fixture(), { get: () => undefined }, { judge }),
    /Missing visual evidence/,
  );
});
test("full mode grounds additions in the primary capture and translates document origin", async () => {
  const { band, report } = await captured();
  const judge = async (payload) => {
    assert.equal(payload.images[0], band.fullPng);
    assert.equal(payload.findings[0].category, "vertical-clipping");
    assert.deepEqual(payload.viewport, viewport);
    const issue = {
      category: "other",
      viewportBbox: { x: 50, y: 20, width: 10, height: 10 },
      confidence: 0.96,
      summary: "Obscured",
      suggestedFix: "Move label.",
    };
    return { issues: [issue, { ...issue, confidence: 0.5 }] };
  };
  const patch = await runEscalation(report, null, {
    mode: "full",
    primaryBand: { ...band, docOriginY: 200 },
    viewport,
    judge,
  });
  assert.equal(patch.added.length, 1);
  assert.equal(applyEscalation(report, patch).drc.violations[1].geometry.docBbox.y, 220);
});
test("promotions clip the viewport projection without changing source coordinates", () => {
  const report = fixture();
  const geometry = report.dfm.needs_review[0].geometry;
  geometry.viewportBbox = { ...geometry.viewportBbox, x: -12 };
  const promoted = applyEscalation(report, {
    viewport,
    promoted: [{ findingId: "dfm-1", note: "Offset" }],
  }).drc.violations.at(-1);
  assert.deepEqual(promoted.geometry.viewportBbox, { x: 0, y: 40, width: 28, height: 32 });
  assert.deepEqual(promoted.geometry.docBbox, geometry.docBbox);
});
