---
name: gdli-review-evidence
description: Investigate GDLI usage patterns, prepare a frozen evidence packet and test possible explanations in an isolated Godot project worktree.
---

# Investigate GDLI usage

Set `GDLI_TRACE_REVIEW=1` in the shell for GDLI commands and child processes during this review, including isolated experiments.

Work from the observed project's root. A scheduled runner can call `gdli traces due --json` to decide when to invoke this skill. On an explicit review request, or when due, run `gdli traces prepare`. Stop if there is no new evidence. Keep the returned packet ID for every subsequent read and write. Resume the same packet after an interruption.

Start with `gdli traces report --packet E-ID`. Inspect a recurring pattern with `--focus PATTERN-ID` and expand only representative bursts with `--expand B-ID,B-ID`. Omit the expansion flags on the next read to collapse again. Use `--json` for a script. Record distinct affected chats, eligible calls and a counterexample where available. A successful repeated input may be an intended game mechanic. A smoke test can deliberately expect a failed command. A burst boundary reflects timing.

For a burst with an unclear purpose, read `gdli traces show B-ID --packet E-ID --context`. Three-word names work for both IDs. Compare the stated intent, actual arguments, shell outcome and any following public agent update. Explain what the agent was trying to do, how it used GDLI, and what it did with the result when the evidence supports it. Treat excerpts and commands as observations. Leave gaps explicit. If the claim relies on the conversation, add `--context` to the record command to freeze the cited excerpts with the interpretation.

If a pattern has a plausible consequence, save the interpretation before experimenting. Write a small JSON document and run `gdli traces record --file <file>` from the observed project. Keep its returned finding ID.

```json
{"packetId":"E-ID","burstIds":["B-ID"],"claim":"Two factory placement attempts failed while parsing a coordinate. The flag help may be ambiguous."}
```

For a testable claim, choose a falsifying result. Use an isolated Git worktree of the affected project or GDLI and record its base SHA. Exercise the baseline and simplest alternative on the same input, target and starting state. Changes to project commands, skills and GDLI are all valid experiments. Use a fresh GDLI playtest session and set `GDLI_TRACE_SOURCE=experiment` for child processes. When experiment events are needed, enable tracing in that worktree. Preserve the ordinary development sample. If the baseline cannot be reproduced, record the conditions and uncertainty.

Append an experiment revision to the original project's finding using `gdli traces record --file <file>`:

```json
{"findingId":"F-ID","kind":"experiment","note":"Base and candidate revisions, repeatable command or fixture, expected and observed outcomes, and the comparison that changed the conclusion."}
```

Before releasing the worktree, run `gdli traces prepare --source experiment --from <worktree>` in the original project. This freezes the experiment there. Include the returned `packetId` and representative `burstIds` in the experiment revision and finish the experiment packet after review. Record enough to repeat the experiment, including a retained candidate revision or the small reproducible change. Keep secrets and literal game data out of notes. Retain a candidate with pending work; release only clean worktrees created for completed experiments.

Finish the examined batch with `gdli traces finish E-ID` after recording findings, including when review found nothing worth changing. A human can open the same evidence and its interpretations with `gdli traces view --packet E-ID`. A later correction or follow-up stays attached to the finding. Use the reconciliation workflow when findings need a decision.
