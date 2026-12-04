---
name: gdli-check-improvement
description: Independently check a proposed GDLI improvement for evidence, behavioral consistency and maintenance cost before it is kept or delivered.
---

# Check the candidate

Set `GDLI_TRACE_REVIEW=1` in the shell for GDLI commands and child processes during this review, including isolated experiments.

Use a fresh reviewer when the runner supports separate agents. Start from the finding ID, the observed project, the baseline revision and the candidate checkout. Read `gdli traces findings F-ID` at the observed project. Independently inspect the cited bursts and reproduce the smallest relevant baseline/candidate comparison. Check recent human corrections before reaching a verdict.

Apply the [maintainer standards](references/standards.md) from the trusted baseline. In the candidate, measure `gdli traces health --base <base-sha>`. If the candidate changes the checker, invoke the CLI from the trusted checkout with the candidate as its working directory. The health result compares the baseline to the current checkout, including untracked files in scope. Review the actual diff too, including project code outside the measured scope. Unavailable data leaves the conclusion open.

Compare runtime and skill growth, new dependencies and new agent-facing concepts with the benefit demonstrated by the experiment. Inspect large additions for existing functionality they duplicate, obsolete paths they could replace and cheaper changes to help text or project code. Apply the relevant existing behavior tests. Where a runtime change affects instrumentation, check at least one ordinary command with tracing on and off. Keep experiment traffic separate when measuring benefits during development.

Append a `guardrail` revision with `gdli traces record --file <file>` in the original project. Set `verdict` to `keep`, `simplify` or `reject`. Include the `expectedRevision` from the checker job, or the `revision` in the finding JSON you read at the beginning of a manual check. A revision conflict ends this check. Request a fresh job and review the new evidence. Include the base and candidate revision, costs, observed benefits and any unresolved condition in the note. A simplify verdict sends the finding back to reconciliation. Future development evidence can change the verdict through another dated revision. Keep standards changes outside the autonomous improvement cycle.
