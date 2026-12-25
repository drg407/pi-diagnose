import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	createRecord,
	formatTimeline,
	fromCompactFailedEvent,
	fromCompactionDiff,
	fromProviderResponse,
	fromToolExecutionEnd,
	handleDiagnoseArgs,
	nextId,
	normalizeSnapshot,
	parseDiagnoseArgs,
	recordsFromBranch,
	validateRecord,
	type DiagnoseRecord,
} from "../src/core.ts";

// Expected values are hand-written from the plan, not derived from the
// implementation: ids are d1, d2, ... in branch order; only isError tool
// calls and HTTP status >= 400 produce records; the compaction diff
// records counts/sizes only. Hostile inputs use values from different
// sources than the code constants (e.g. 503, 399, 42ms, reason "overflow").

const NOW = "2026-12-25T00:30:00.000Z";

function sampleRecord(overrides: Partial<DiagnoseRecord> = {}): DiagnoseRecord {
	return {
		id: "d1",
		kind: "tool_error",
		timestamp: NOW,
		detail: "tool grep failed",
		toolName: "grep",
		durationMs: 42,
		...overrides,
	};
}

function customEntry(data: unknown, customType = "pi-diagnose") {
	return { type: "custom", customType, data };
}

describe("validateRecord", () => {
	it("accepts a well-formed record and drops extra fields", () => {
		const v = validateRecord({ ...sampleRecord(), extra: "drop me" });
		assert.deepEqual(v, sampleRecord());
	});

	it("rejects empty, wrong type, unknown kind, and non-finite numbers", () => {
		assert.equal(validateRecord(null), null);
		assert.equal(validateRecord([]), null);
		assert.equal(validateRecord("d1"), null);
		assert.equal(validateRecord({ ...sampleRecord(), id: "" }), null);
		assert.equal(validateRecord({ ...sampleRecord(), kind: "mystery" }), null);
		assert.equal(validateRecord({ ...sampleRecord(), durationMs: Number.NaN }), null);
		assert.equal(validateRecord({ ...sampleRecord(), status: 404.5 }), null);
		assert.equal(validateRecord({ ...sampleRecord(), activeTools: ["read", 7] }), null);
	});
});

describe("recordsFromBranch", () => {
	it("keeps only pi-diagnose custom entries, in branch order, skipping corrupt ones", () => {
		const entries = [
			{ type: "message", message: { role: "user" } },
			customEntry(sampleRecord()),
			customEntry({ id: "d2", kind: "bogus" }),
			customEntry(sampleRecord({ id: "d3", kind: "provider_error", status: 503 }), "pi-verify"),
			customEntry(sampleRecord({ id: "d4", kind: "provider_error", status: 503 })),
			"garbage",
		];
		assert.deepEqual(recordsFromBranch(entries).map((r) => r.id), ["d1", "d4"]);
		assert.deepEqual(recordsFromBranch("nope"), []);
		assert.deepEqual(recordsFromBranch(null), []);
	});
});

describe("nextId", () => {
	it("goes one past the highest d<n> suffix", () => {
		assert.equal(nextId([]), "d1");
		assert.equal(nextId([sampleRecord({ id: "d1" }), sampleRecord({ id: "d7" })]), "d8");
		assert.equal(nextId([sampleRecord({ id: "x9" })]), "d2");
		assert.equal(nextId("nope"), "d1");
	});
});

describe("createRecord", () => {
	it("stamps id and timestamp, sanitizing newlines in detail", () => {
		const r = createRecord({ kind: "tool_error", detail: "bad\nline\rhere", toolName: "bash" }, [], NOW);
		assert.equal(r.id, "d1");
		assert.equal(r.timestamp, NOW);
		assert.equal(r.detail, "bad\\nline\\rhere");
	});
});

describe("fromCompactFailedEvent", () => {
	it("records reason, flags, and error message", () => {
		const r = fromCompactFailedEvent(
			{ type: "session_compact_failed", reason: "overflow", errorMessage: "boom", aborted: false, willRetry: true, fromExtension: false },
			{ contextTokens: 1234, contextPercent: 87.5, activeTools: ["read", "bash"] },
			NOW,
		);
		assert.ok(r);
		assert.equal(r.kind, "compaction_failed");
		assert.equal(r.reason, "overflow");
		assert.equal(r.willRetry, true);
		assert.equal(r.contextTokens, 1234);
		assert.deepEqual(r.activeTools, ["read", "bash"]);
		assert.match(r.detail, /overflow/);
		assert.match(r.detail, /boom/);
	});

	it("returns null for missing/invalid reason and non-boolean flags", () => {
		assert.equal(fromCompactFailedEvent({ type: "session_compact_failed" }, undefined, NOW), null);
		assert.equal(fromCompactFailedEvent({ reason: "weird", aborted: false, willRetry: false, fromExtension: false }, undefined, NOW), null);
		assert.equal(fromCompactFailedEvent({ reason: "manual", aborted: "no", willRetry: false, fromExtension: false }, undefined, NOW), null);
		assert.equal(fromCompactFailedEvent(null, undefined, NOW), null);
	});
});

describe("fromToolExecutionEnd", () => {
	it("records only isError calls, keeping durationMs", () => {
		const ok = fromToolExecutionEnd({ toolCallId: "t1", toolName: "grep", result: {}, isError: true, durationMs: 42 }, undefined, NOW);
		assert.ok(ok);
		assert.equal(ok.toolName, "grep");
		assert.equal(ok.durationMs, 42);
		assert.equal(fromToolExecutionEnd({ toolName: "grep", isError: false, durationMs: 5 }, undefined, NOW), null);
		assert.equal(fromToolExecutionEnd({ toolName: "", isError: true }, undefined, NOW), null);
		assert.equal(fromToolExecutionEnd({ toolName: "grep", isError: "yes" }, undefined, NOW), null);
		const noDuration = fromToolExecutionEnd({ toolName: "bash", isError: true, durationMs: Number.NaN }, undefined, NOW);
		assert.ok(noDuration);
		assert.equal(noDuration.durationMs, undefined);
	});
});

describe("fromProviderResponse", () => {
	it("records status >= 400 only (399 and 0 are not failures)", () => {
		const r = fromProviderResponse({ status: 503, headers: {} }, undefined, NOW);
		assert.ok(r);
		assert.equal(r.kind, "provider_error");
		assert.equal(r.status, 503);
		assert.equal(fromProviderResponse({ status: 399 }, undefined, NOW), null);
		assert.equal(fromProviderResponse({ status: 0 }, undefined, NOW), null);
		assert.equal(fromProviderResponse({ status: "500" }, undefined, NOW), null);
	});
});

describe("fromCompactionDiff", () => {
	const prep = {
		firstKeptEntryId: "keep-1",
		messagesToSummarize: [{}, {}, {}],
		turnPrefixMessages: [{}, {}],
		tokensBefore: 9123,
	};
	const entry = {
		type: "compaction",
		summary: "A summary.",
		firstKeptEntryId: "keep-1",
		tokensBefore: 9123,
		usage: { totalTokens: 777 },
	};

	it("records counts, sizes, and usage only", () => {
		const r = fromCompactionDiff(prep, entry, undefined, NOW);
		assert.ok(r);
		assert.equal(r.kind, "compaction_diff");
		assert.equal(r.messagesToSummarize, 3);
		assert.equal(r.turnPrefixMessages, 2);
		assert.equal(r.prepTokensBefore, 9123);
		assert.equal(r.tokensBefore, 9123);
		assert.equal(r.summaryChars, 10);
		assert.equal(r.summaryTokens, 777);
	});

	it("returns null when preparation or entry lacks required shapes", () => {
		assert.equal(fromCompactionDiff({ ...prep, tokensBefore: "9123" }, entry, undefined, NOW), null);
		assert.equal(fromCompactionDiff({ ...prep, messagesToSummarize: "three" }, entry, undefined, NOW), null);
		assert.equal(fromCompactionDiff(prep, { ...entry, summary: 42 }, undefined, NOW), null);
		assert.equal(fromCompactionDiff(null, entry, undefined, NOW), null);
	});
});

describe("normalizeSnapshot", () => {
	it("keeps finite numbers and string arrays, drops the rest", () => {
		assert.deepEqual(normalizeSnapshot({ contextTokens: 10, contextPercent: null, activeTools: ["read"] }), {
			contextTokens: 10,
			contextPercent: null,
			activeTools: ["read"],
		});
		assert.deepEqual(normalizeSnapshot({ contextTokens: "10", activeTools: "read" }), {});
		assert.deepEqual(normalizeSnapshot(undefined), {});
	});
});

describe("parseDiagnoseArgs", () => {
	it("accepts empty, list, and positive counts; rejects 0, negatives, junk", () => {
		assert.deepEqual(parseDiagnoseArgs(""), { ok: true });
		assert.deepEqual(parseDiagnoseArgs("list"), { ok: true });
		assert.deepEqual(parseDiagnoseArgs("5"), { ok: true, limit: 5 });
		assert.equal(parseDiagnoseArgs("0").ok, false);
		assert.equal(parseDiagnoseArgs("-2").ok, false);
		assert.equal(parseDiagnoseArgs("abc").ok, false);
		assert.equal(parseDiagnoseArgs("2.5").ok, false);
		assert.equal(parseDiagnoseArgs(42).ok, false);
	});
});

describe("formatTimeline", () => {
	it("shows newest first, respects the limit, and reports empty", () => {
		const recs = [sampleRecord({ id: "d1" }), sampleRecord({ id: "d2", kind: "provider_error", status: 503, detail: "provider 503" })];
		const out = formatTimeline(recs, 1);
		assert.match(out, /d2/);
		assert.doesNotMatch(out, /d1/);
		assert.match(formatTimeline(recs), /d2/);
		assert.match(formatTimeline([]), /No failure events/);
		assert.match(formatTimeline("junk"), /No failure events/);
	});
});

describe("handleDiagnoseArgs", () => {
	it("is read-only and renders the timeline", () => {
		const recs = [sampleRecord()];
		const res = handleDiagnoseArgs(recs, "");
		assert.equal(res.isError, false);
		assert.equal(res.records, recs);
		assert.match(res.reply, /d1/);
		const bad = handleDiagnoseArgs(recs, "0");
		assert.equal(bad.isError, true);
		assert.equal(bad.records, recs);
	});
});
