/**
 * pi-diagnose — pure core.
 *
 * No imports from pi packages. Every function takes defensive inputs and
 * never throws on hostile input (wrong types, missing fields, delimiters,
 * empty values, non-numeric / non-integer numbers).
 *
 * Observer-only failure event log. Records are appended one by one via
 * `pi.appendEntry("pi-diagnose", record)` by the thin adapter and rebuilt
 * from `ctx.sessionManager.getBranch()` (all matching entries, branch
 * order). Recorded kinds, from documented events only:
 *
 *   compaction_failed — `session_compact_failed`
 *   tool_error        — `tool_execution_end` with isError === true
 *                       (no timeout classification: the event carries no
 *                       timeout flag, only durationMs)
 *   provider_error    — `after_provider_response` with status >= 400
 *                       (no SSE-stream or WebSocket coverage: the event
 *                       does not fire for those)
 *   compaction_diff   — observer-only `session_before_compact` +
 *                       `session_compact` pair: counts and sizes only
 *                       (messages summarized, turn-prefix messages,
 *                       tokensBefore, summary length/usage), never a
 *                       semantic retained/compressed/dropped claim.
 *
 * Deliberately NOT recorded: other extensions' handler exceptions (no
 * subscription event exists), cross-extension checkpoint state, inferred
 * propagation paths, and "would manual intervention have been faster"
 * (a judgment, not observable data).
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DiagnoseKind = "compaction_failed" | "tool_error" | "provider_error" | "compaction_diff";

export interface DiagnoseRecord {
	id: string;
	kind: DiagnoseKind;
	timestamp: string;
	detail: string;
	reason?: "manual" | "threshold" | "overflow";
	aborted?: boolean;
	willRetry?: boolean;
	fromExtension?: boolean;
	toolName?: string;
	durationMs?: number;
	status?: number;
	prepTokensBefore?: number;
	tokensBefore?: number;
	messagesToSummarize?: number;
	turnPrefixMessages?: number;
	firstKeptEntryId?: string;
	summaryChars?: number;
	summaryTokens?: number;
	contextTokens?: number | null;
	contextPercent?: number | null;
	activeTools?: string[];
}

export interface DiagnoseSnapshot {
	contextTokens?: number | null;
	contextPercent?: number | null;
	activeTools?: string[];
}

export interface RecordInput {
	kind: DiagnoseKind;
	detail: string;
	reason?: "manual" | "threshold" | "overflow";
	aborted?: boolean;
	willRetry?: boolean;
	fromExtension?: boolean;
	toolName?: string;
	durationMs?: number;
	status?: number;
	prepTokensBefore?: number;
	tokensBefore?: number;
	messagesToSummarize?: number;
	turnPrefixMessages?: number;
	firstKeptEntryId?: string;
	summaryChars?: number;
	summaryTokens?: number;
	contextTokens?: number | null;
	contextPercent?: number | null;
	activeTools?: string[];
}

export type ParseDiagnoseArgsResult = { ok: true; limit?: number } | { ok: false; error: string };

export interface DiagnoseCommandResult {
	records: DiagnoseRecord[];
	reply: string;
	isError: boolean;
}

// ---------------------------------------------------------------------------
// Defensive helpers
// ---------------------------------------------------------------------------

export function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
	return typeof v === "string" ? v : undefined;
}

function finiteNumber(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function integerNumber(v: unknown): number | undefined {
	return typeof v === "number" && Number.isInteger(v) ? v : undefined;
}

function bool(v: unknown): boolean | undefined {
	return typeof v === "boolean" ? v : undefined;
}

function stringArray(v: unknown): string[] | null {
	if (!Array.isArray(v)) return null;
	const out: string[] = [];
	for (const item of v) {
		if (typeof item !== "string") return null;
		out.push(item);
	}
	return out;
}

/** Escape CR/LF so a value cannot inject a fake line into a timeline. */
function sanitizeLine(v: string): string {
	return v.replaceAll("\r", "\\r").replaceAll("\n", "\\n");
}

const KINDS: readonly DiagnoseKind[] = ["compaction_failed", "tool_error", "provider_error", "compaction_diff"];
const REASONS: readonly string[] = ["manual", "threshold", "overflow"];

function isKind(v: unknown): v is DiagnoseKind {
	return typeof v === "string" && (KINDS as readonly string[]).includes(v);
}

function isReason(v: unknown): v is "manual" | "threshold" | "overflow" {
	return typeof v === "string" && REASONS.includes(v);
}

// ---------------------------------------------------------------------------
// Snapshot normalization (adapter passes raw ctx values; core sanitizes)
// ---------------------------------------------------------------------------

/** Keep only well-typed snapshot fields; anything else is dropped. */
export function normalizeSnapshot(v: unknown): DiagnoseSnapshot {
	if (!isRecord(v)) return {};
	const out: DiagnoseSnapshot = {};
	const tokens = finiteNumber(v.contextTokens);
	if (tokens !== undefined) out.contextTokens = tokens;
	else if (v.contextTokens === null) out.contextTokens = null;
	const percent = finiteNumber(v.contextPercent);
	if (percent !== undefined) out.contextPercent = percent;
	else if (v.contextPercent === null) out.contextPercent = null;
	const tools = stringArray(v.activeTools);
	if (tools !== null) out.activeTools = tools;
	return out;
}

function applySnapshot(record: RecordInput, snapshot: unknown): void {
	const clean = normalizeSnapshot(snapshot);
	if (clean.contextTokens !== undefined) record.contextTokens = clean.contextTokens;
	if (clean.contextPercent !== undefined) record.contextPercent = clean.contextPercent;
	if (clean.activeTools !== undefined) record.activeTools = clean.activeTools;
}

// ---------------------------------------------------------------------------
// Validation / branch rebuild
// ---------------------------------------------------------------------------

/**
 * Coerce an unknown value into a DiagnoseRecord, or null when it is not
 * well-formed. Required string fields must be non-empty; kind must be a
 * known kind; optional fields are type-checked when present (a present
 * field with the wrong type rejects the record). Extra fields dropped.
 * Never throws.
 */
export function validateRecord(v: unknown): DiagnoseRecord | null {
	if (!isRecord(v)) return null;
	const id = str(v.id);
	const detail = str(v.detail);
	const timestamp = str(v.timestamp);
	if (id === undefined || id.length === 0) return null;
	if (detail === undefined || detail.length === 0) return null;
	if (timestamp === undefined || timestamp.length === 0) return null;
	if (!isKind(v.kind)) return null;
	const out: DiagnoseRecord = { id, kind: v.kind, timestamp, detail };
	if (v.reason !== undefined) {
		if (!isReason(v.reason)) return null;
		out.reason = v.reason;
	}
	for (const key of ["aborted", "willRetry", "fromExtension"] as const) {
		if (v[key] !== undefined) {
			const b = bool(v[key]);
			if (b === undefined) return null;
			out[key] = b;
		}
	}
	for (const key of ["toolName", "firstKeptEntryId"] as const) {
		if (v[key] !== undefined) {
			const s = str(v[key]);
			if (s === undefined || s.length === 0) return null;
			out[key] = s;
		}
	}
	for (const key of ["durationMs", "prepTokensBefore", "tokensBefore", "summaryChars", "summaryTokens"] as const) {
		if (v[key] !== undefined) {
			const n = finiteNumber(v[key]);
			if (n === undefined) return null;
			out[key] = n;
		}
	}
	for (const key of ["messagesToSummarize", "turnPrefixMessages"] as const) {
		if (v[key] !== undefined) {
			const n = integerNumber(v[key]);
			if (n === undefined) return null;
			out[key] = n;
		}
	}
	if (v.status !== undefined) {
		const n = integerNumber(v.status);
		if (n === undefined) return null;
		out.status = n;
	}
	if (v.contextTokens !== undefined && v.contextTokens !== null && finiteNumber(v.contextTokens) === undefined) return null;
	if (v.contextPercent !== undefined && v.contextPercent !== null && finiteNumber(v.contextPercent) === undefined) return null;
	out.contextTokens = finiteNumber(v.contextTokens) ?? (v.contextTokens === null ? null : undefined);
	out.contextPercent = finiteNumber(v.contextPercent) ?? (v.contextPercent === null ? null : undefined);
	if (out.contextTokens === undefined) delete out.contextTokens;
	if (out.contextPercent === undefined) delete out.contextPercent;
	if (v.activeTools !== undefined) {
		const tools = stringArray(v.activeTools);
		if (tools === null) return null;
		out.activeTools = tools;
	}
	return out;
}

/**
 * Rebuild records from session branch entries: every entry with
 * `type === "custom"` and `customType === "pi-diagnose"`, in branch
 * order. Corrupt/missing data is skipped; other entries are ignored.
 * Non-array input yields []. Never throws.
 */
export function recordsFromBranch(entries: unknown): DiagnoseRecord[] {
	if (!Array.isArray(entries)) return [];
	const out: DiagnoseRecord[] = [];
	for (const entry of entries) {
		if (!isRecord(entry)) continue;
		if (entry.type !== "custom" || entry.customType !== "pi-diagnose") continue;
		const record = validateRecord(entry.data);
		if (record !== null) out.push(record);
	}
	return out;
}

/** Next id: one past the highest `d<n>` suffix seen; falls back to count+1. */
export function nextId(existing: unknown): string {
	if (!Array.isArray(existing)) return "d1";
	let max = 0;
	for (const item of existing) {
		if (!isRecord(item)) continue;
		const id = str(item.id);
		const match = id !== undefined ? /^d(\d+)$/.exec(id) : null;
		if (match !== null) max = Math.max(max, Number(match[1]));
	}
	if (max > 0) return `d${max + 1}`;
	return `d${existing.length + 1}`;
}

/** Build a record from parsed input, stamping id and timestamp. */
export function createRecord(input: RecordInput, existing: unknown, now?: string, snapshot?: unknown): DiagnoseRecord {
	const record: RecordInput = { ...input, detail: sanitizeLine(input.detail) };
	if (snapshot !== undefined) applySnapshot(record, snapshot);
	const stamp = typeof now === "string" && now.length > 0 ? now : new Date().toISOString();
	return { ...record, id: nextId(existing), timestamp: stamp };
}

// ---------------------------------------------------------------------------
// Event -> record factories (adapter passes raw event objects)
// ---------------------------------------------------------------------------

/** `session_compact_failed` -> record, or null when the event is malformed. */
export function fromCompactFailedEvent(event: unknown, snapshot?: unknown, now?: string, existing?: unknown): DiagnoseRecord | null {
	if (!isRecord(event) || !isReason(event.reason)) return null;
	const aborted = bool(event.aborted);
	const willRetry = bool(event.willRetry);
	const fromExtension = bool(event.fromExtension);
	if (aborted === undefined || willRetry === undefined || fromExtension === undefined) return null;
	const errorMessage = typeof event.errorMessage === "string" && event.errorMessage.length > 0 ? sanitizeLine(event.errorMessage) : undefined;
	const detail = `compaction ${event.reason} ${aborted ? "aborted" : "failed"}${willRetry ? " (would retry)" : ""}${errorMessage !== undefined ? `: ${errorMessage}` : ""}`;
	return createRecord(
		{ kind: "compaction_failed", detail, reason: event.reason, aborted, willRetry, fromExtension },
		existing,
		now,
		snapshot,
	);
}

/** `tool_execution_end` -> record only when `isError === true`. */
export function fromToolExecutionEnd(event: unknown, snapshot?: unknown, now?: string, existing?: unknown): DiagnoseRecord | null {
	if (!isRecord(event) || event.isError !== true) return null;
	const toolName = str(event.toolName);
	if (toolName === undefined || toolName.length === 0) return null;
	const durationMs = finiteNumber(event.durationMs);
	const detail = `tool ${toolName} error${durationMs !== undefined ? ` (${durationMs}ms)` : ""}`;
	return createRecord({ kind: "tool_error", detail, toolName, ...(durationMs !== undefined ? { durationMs } : {}) }, existing, now, snapshot);
}

/** `after_provider_response` -> record only when integer status >= 400. */
export function fromProviderResponse(event: unknown, snapshot?: unknown, now?: string, existing?: unknown): DiagnoseRecord | null {
	if (!isRecord(event)) return null;
	const status = integerNumber(event.status);
	if (status === undefined || status < 400) return null;
	return createRecord({ kind: "provider_error", detail: `provider HTTP ${status}`, status }, existing, now, snapshot);
}

/**
 * Observer-only compaction diff: `session_before_compact` preparation +
 * `session_compact` entry -> counts/sizes record. Returns null when
 * either shape is missing required fields. No semantic claim about what
 * the summary retained or dropped.
 */
export function fromCompactionDiff(preparation: unknown, entry: unknown, snapshot?: unknown, now?: string, existing?: unknown): DiagnoseRecord | null {
	if (!isRecord(preparation) || !isRecord(entry)) return null;
	const firstKeptEntryId = str(preparation.firstKeptEntryId);
	const prepTokensBefore = finiteNumber(preparation.tokensBefore);
	const tokensBefore = finiteNumber(entry.tokensBefore);
	const summary = str(entry.summary);
	if (firstKeptEntryId === undefined || firstKeptEntryId.length === 0) return null;
	if (prepTokensBefore === undefined || tokensBefore === undefined) return null;
	if (summary === undefined) return null;
	if (!Array.isArray(preparation.messagesToSummarize) || !Array.isArray(preparation.turnPrefixMessages)) return null;
	const summaryTokens = finiteNumber(isRecord(entry.usage) ? entry.usage.totalTokens : undefined);
	const detail = `compaction: ${preparation.messagesToSummarize.length} message(s) summarized, ${preparation.turnPrefixMessages.length} turn-prefix, tokensBefore ${tokensBefore}, summary ${summary.length} chars`;
	return createRecord(
		{
			kind: "compaction_diff",
			detail,
			prepTokensBefore,
			tokensBefore,
			messagesToSummarize: preparation.messagesToSummarize.length,
			turnPrefixMessages: preparation.turnPrefixMessages.length,
			firstKeptEntryId,
			summaryChars: summary.length,
			...(summaryTokens !== undefined ? { summaryTokens } : {}),
		},
		existing,
		now,
		snapshot,
	);
}

// ---------------------------------------------------------------------------
// /diagnose command
// ---------------------------------------------------------------------------

/**
 * Parse `/diagnose` arguments: empty or `list` -> all records; a
 * positive integer -> that many newest records. 0, negatives,
 * non-integers and non-strings are errors. Never throws.
 */
export function parseDiagnoseArgs(args: unknown): ParseDiagnoseArgsResult {
	if (typeof args !== "string") return { ok: false, error: "diagnose requires a string argument" };
	const raw = args.trim();
	if (raw.length === 0 || raw.toLowerCase() === "list") return { ok: true };
	if (/^\d+$/.test(raw)) {
		const n = Number(raw);
		if (n >= 1) return { ok: true, limit: n };
		return { ok: false, error: "count must be at least 1" };
	}
	return { ok: false, error: `usage: /diagnose [count]  (e.g. /diagnose 5)` };
}

function summarizeLine(record: DiagnoseRecord): string {
	const parts: string[] = [`${record.id}`, record.kind];
	if (record.reason !== undefined) parts.push(record.reason);
	if (record.toolName !== undefined) parts.push(record.toolName);
	if (record.status !== undefined) parts.push(`HTTP ${record.status}`);
	if (record.contextTokens !== null && record.contextTokens !== undefined) parts.push(`ctx=${record.contextTokens}`);
	return `${parts.join(" ")} — ${sanitizeLine(record.detail)}`;
}

/** Newest-first timeline. `limit` caps the number of records shown. */
export function formatTimeline(records: unknown, limit?: number): string {
	const valid = Array.isArray(records) ? records.map(validateRecord).filter((r): r is DiagnoseRecord => r !== null) : [];
	if (valid.length === 0) return "No failure events recorded on this branch.";
	const shown = limit !== undefined && Number.isInteger(limit) && limit >= 1 ? valid.slice(-limit).reverse() : [...valid].reverse();
	const byKind = new Map<DiagnoseKind, number>();
	for (const r of valid) byKind.set(r.kind, (byKind.get(r.kind) ?? 0) + 1);
	const counts = [...byKind.entries()].map(([k, n]) => `${k}=${n}`).join(", ");
	const lines: string[] = [`/diagnose — ${valid.length} event(s) (${counts})`];
	for (const record of shown) lines.push(`  ${record.timestamp}  ${summarizeLine(record)}`);
	return lines.join("\n");
}

/** Apply a `/diagnose` argument string. Read-only: never mutates. */
export function handleDiagnoseArgs(records: unknown, args: unknown): DiagnoseCommandResult {
	const input: DiagnoseRecord[] = Array.isArray(records) ? records : [];
	const parsed = parseDiagnoseArgs(args);
	if (!parsed.ok) return { records: input, reply: `Error: ${parsed.error}`, isError: true };
	return { records: input, reply: formatTimeline(input, parsed.limit), isError: false };
}
