# pi-diagnose

Observer-only failure event log for the [pi coding agent](https://pi.dev).

When Pi fails, this records *what* failed — compaction failures, tool
errors, provider HTTP errors — as machine-readable session entries, so
`/diagnose` can answer "what went wrong, when" from data instead of
guesswork. It never cancels, customizes, or blocks anything.

## How it works

- **Events (documented signals only):** `session_compact_failed`
  (reason, error, aborted, will-retry), `tool_execution_end` with
  `isError`, and `after_provider_response` with HTTP status ≥ 400.
  No timeout classification (the tool event carries no timeout flag),
  no SSE/WebSocket disconnect coverage (that event does not fire for
  those), and no other extensions' handler exceptions (no subscription
  event exists).
- **Compaction diff:** an observer-only `session_before_compact` /
  `session_compact` pair records counts and sizes only — messages
  summarized, turn-prefix messages, `tokensBefore`, summary length and
  usage. No semantic claim about what the summary retained or dropped.
- **Persistence:** each record is appended with
  `pi.appendEntry("pi-diagnose", record)` and rebuilt from
  `ctx.sessionManager.getBranch()` on `session_start` / `session_tree`
  (and freshly on each `/diagnose`), so records survive `/reload` and
  `/compact`. Corrupt entries are skipped, never fatal.
- **Snapshot:** each record carries `ctx.getContextUsage()` tokens /
  percent and the active tool list, when available.
- **Display:** `ctx.ui.notify` only, guarded by `hasUI`. No footer
  replacement, no tools, no messages.

## Usage

```
/diagnose        # all recorded events, newest first
/diagnose 5      # newest 5
```

Example output:

```
/diagnose — 2 event(s) (tool_error=1, compaction_diff=1)
  2026-12-25T00:15:29.486Z  d2 compaction_diff — compaction: 0 message(s) summarized, 3 turn-prefix, tokensBefore 7800, summary 801 chars
  2026-12-25T00:14:58.824Z  d1 tool_error bash ctx=7747 — tool bash error (10ms)
```

## Not recorded (by design)

Propagation paths, "would manual intervention have been faster",
cross-extension checkpoint state, compaction rollback, drift metrics,
extension baselines and health checks, and sub-agent contracts — none
are observable/enforceable from an extension. Replay-based regression
testing belongs in `pi-eval`.
