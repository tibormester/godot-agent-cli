---
name: gdli-reconcile-improvements
description: Reconcile GDLI trace findings with prior experiments and human corrections, decide what change is worthwhile, and measure it against the original problem.
---

# Reconcile a GDLI improvement

Set `GDLI_TRACE_REVIEW=1` in the shell for GDLI commands and child processes during this review.

Read `gdli traces findings` for a compact index in the observed project. Open the relevant history with `gdli traces findings F-ID`. Follow its packet and burst references only when the interpretation is unclear. Check for a human correction, an already delivered fix, a duplicate finding, or tests expecting the reported failure.

Append a decision through `gdli traces record --file <file>`. Keep the original claim and experimental evidence inspectable. A human or reviewer can use the same interface to append a correction:

```json
{"findingId":"F-ID","kind":"correction","by":"maintainer","note":"This smoke case checks that the project rejects a stale reference. Exclude the fixture from the development cohort."}
```

Record `kind: decision` with `disposition` set to `accept`, `reject`, `defer` or `merge`. Set `expectedRevision` to the numeric revision assigned by `gdli traces next`, or the `revision` in `gdli traces findings F-ID --json` when you started a manual review. If the finding changed, read the latest history and reassess. Give the reason, owner (project, GDLI or skill), and expected observable effect. For a duplicate, cite the surviving finding ID. Only an accepted candidate is sent for a check. A later correction reopens the other decisions. When a change has been requested, implement the smallest supported alternative in the candidate checkout. Label resulting review commands with `GDLI_TRACE_SOURCE=review`.

For an implementation, leave the base SHA, candidate revision or worktree, focused test and comparison in the finding. Route it to a fresh checker using the bundled `gdli-check-improvement` skill. A headless runner can invoke that skill separately with just the finding ID, the observed project, the candidate and its base. Keep the candidate available through that check.

When enough comparable development use has accumulated, append a `verification` revision with the measured outcome and optional new `packetId` and `burstIds`. State the denominator, including when it is too small to interpret. Distinguish passing the fixture from helping during actual development.
