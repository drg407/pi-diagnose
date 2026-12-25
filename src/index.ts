/**
 * pi-diagnose — thin adapter.
 *
 * Observer-only failure event log. Subscribes to documented failure
 * signals (`session_compact_failed`, `tool_execution_end` errors,
 * `after_provider_response` HTTP errors) and to the compaction pair
 * (`session_before_compact` / `session_compact`) for a counts/sizes
 * diff. Every handler returns `undefined` / nothing: this extension
 * never cancels, customizes, or blocks anything, and claims no
 * exclusive hook. Records are persisted one by one with
 * `pi.appendEntry("pi-diagnose", record)` and rebuilt from
 * `ctx.sessionManager.getBranch()` on `session_start` / `session_tree`
 * and freshly on each `/diagnose` invocation.
 *
 * Display is `ctx.ui.notify` only (guarded by `hasUI`). No footer
 * (owned by pi-token-footer), no tools, no messages. All pure logic
 * lives in ./core.ts.
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	fromCompactFailedEvent,
	fromCompactionDiff,
	fromProviderResponse,
	fromToolExecutionEnd,
	handleDiagnoseArgs,
	recordsFromBranch,
	type DiagnoseRecord,
} from "./core.ts";

function safeGetBranch(ctx: ExtensionContext): unknown[] {
	try {
		const sm = ctx.sessionManager as unknown as Record<string, unknown> | undefined;
		if (typeof sm?.getBranch === "function") {
			const branch = (sm.getBranch as () => unknown)();
			if (Array.isArray(branch)) return branch;
		}
	} catch {
		/* fall through to empty branch */
	}
	return [];
}

function snapshot(pi: ExtensionAPI, ctx: ExtensionContext): unknown {
	try {
		const usage = ctx.getContextUsage?.();
		return {
			contextTokens: usage?.tokens,
			contextPercent: usage?.percent,
			activeTools: pi.getActiveTools?.(),
		};
	} catch {
		return undefined;
	}
}

export default function (pi: ExtensionAPI): void {
	let records: DiagnoseRecord[] = [];
	// Pending compaction preparation, stashed by the observer-only
	// session_before_compact handler and consumed by session_compact.
	let pendingPreparation: unknown = undefined;

	const rebuild = (ctx: ExtensionContext): void => {
		records = recordsFromBranch(safeGetBranch(ctx));
	};

	const record = (built: DiagnoseRecord | null, ctx: ExtensionContext): void => {
		if (built === null) return;
		try {
			pi.appendEntry("pi-diagnose", built);
		} catch {
			/* persistence failure must not break the session; record still shows in-memory */
		}
		records = [...records, built];
	};

	pi.on("session_start", (_event, ctx) => {
		pendingPreparation = undefined;
		rebuild(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		pendingPreparation = undefined;
		rebuild(ctx);
	});

	pi.on("session_compact_failed", (event, ctx) => {
		try {
			record(fromCompactFailedEvent(event, snapshot(pi, ctx), undefined, records), ctx);
		} catch {
			/* diagnostics must never break the session */
		}
	});

	pi.on("tool_execution_end", (event, ctx) => {
		try {
			if ((event as { isError?: unknown }).isError !== true) return;
			record(fromToolExecutionEnd(event, snapshot(pi, ctx), undefined, records), ctx);
		} catch {
			/* diagnostics must never break the session */
		}
	});

	pi.on("after_provider_response", (event, ctx) => {
		try {
			record(fromProviderResponse(event, snapshot(pi, ctx), undefined, records), ctx);
		} catch {
			/* diagnostics must never break the session */
		}
	});

	pi.on("session_before_compact", (event) => {
		// Observer only: stash the preparation, return nothing.
		pendingPreparation = (event as { preparation?: unknown }).preparation;
	});

	pi.on("session_compact", (event, ctx) => {
		try {
			if (pendingPreparation === undefined) return;
			record(fromCompactionDiff(pendingPreparation, (event as { compactionEntry?: unknown }).compactionEntry, snapshot(pi, ctx), undefined, records), ctx);
		} catch {
			/* diagnostics must never break the session */
		} finally {
			pendingPreparation = undefined;
		}
	});

	pi.registerCommand("diagnose", {
		description: "Show recorded failure events (compaction failures, tool errors, provider HTTP errors, compaction diffs): /diagnose [count]",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			rebuild(ctx);
			const result = handleDiagnoseArgs(records, args);
			if (ctx.hasUI) {
				try {
					ctx.ui?.notify?.(result.reply, result.isError ? "error" : "info");
				} catch {
					/* display is best-effort */
				}
			}
		},
	});
}
