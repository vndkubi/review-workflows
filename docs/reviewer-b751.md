# B7.5.1 reviewer experiment

Keep the default and B7.5 unchanged. Use an explicit B7.5.1 selection.
Existing frozen contexts need a refresh after the runtime change.

| Phase | Action | Required check before proceeding |
| --- | --- | --- |
| P0 | Correct one repeated directory block in viewpoint evidence | Reproduce the failure first. Require one frozen path, identical head lines and quote, then revalidate the entire packet. Reject ambiguous, unrelated, out-of-range and cross-repo cases. |
| P1 | Account for bounded transport recovery separately from logical attempts | Simulate a stalled job, resumed invalid answer and successful repair. Check total call, time, input and per-job limits and retain older profile behavior. |
| P2 | Exercise both historical T1 failures offline, then test the dashboard and runtime | Check packet validation on copies, test the study selector and run the full offline suite. Keep historical results unchanged. |
| P3 | Select only T1 on the sealed Camel #32135 snapshot in Task benchmark | Require an accepted packet with all 10 files, 36 callers, 8 check responses and a grounded finding on removal of RuntimeHelper.parseKeyValues. Inspect unknowns and usage separately. |
| P4 | If P3 passes, review the open PR on the same head, four Luna workers, unbounded session | Compare file, caller and check identities, claims and counterevidence, validation, retries, missing usage, cache and wall time. Target 27 files, 62 callers and 22 checks. Keep the decision manual. |

A single selected task can occupy one worker. Empty slots do not create
independent replicates. A partial review or a missing provider usage record
cannot establish a quality or cost win.

[Documentation index](README.md)
