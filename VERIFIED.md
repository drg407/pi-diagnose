# VERIFIED — pi-diagnose

## Unit tests (2026-12-25)

```
$ npm test
ℹ tests 15
ℹ pass 15
ℹ fail 0
$ npm run typecheck   # tsc --noEmit, TypeScript 7.1.2
exit=0
```

Mutation check: inverting the provider threshold (`status < 400` →
`status < 600`) and the `isError` gate in the same run made 2 tests fail;
restoring the gates returned 15/15.

## Live TUI smoke (2026-12-25, deepseek/deepseek-flash)

Driven in tmux with `--no-extensions -e ~/Developer/pi/pi-diagnose/src/index.ts`
in a scratch dir with low compaction thresholds
(`thresholdPercent: 1, reserveTokens: 1000, keepRecentTokens: 1`):

1. Prompt to run bash `exit 3` → `/diagnose` showed:
   `/diagnose — 1 event(s) (tool_error=1)`,
   `d1 tool_error bash ctx=7747 — tool bash error (10ms)`.
2. `/compact` → `/diagnose` showed:
   `d2 compaction_diff — compaction: 0 message(s) summarized, 3 turn-prefix, tokensBefore 7800, summary 801 chars`.
3. Session JSONL contained 2 `"customType":"pi-diagnose"` entries
   (full record data, incl. `activeTools` and `contextPercent`).
4. After `/reload`, `/diagnose` still showed both records
   (rebuilt from `getBranch()`).

Not exercised live: `session_compact_failed` and provider HTTP errors
(no reliable trigger in this environment; both paths are unit-tested
against the dist-verified event shapes).
