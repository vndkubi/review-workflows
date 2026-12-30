# Check a project’s Definition of Done

Run one stage locally or as a required CI job. A team chooses which stages to run and what evidence each one needs. The command reads one JSON artifact and one policy. It needs no ticket, model, network service or previous stage.

## Start with SPEC

Keep the policy in the ARW installation at `config/projects/acme/shop/stages/spec.json`, or point the process environment variable `ARW_PROJECTS_DIR` at a trusted directory containing `acme/shop/stages/spec.json`. The command runs before loading .env. Pin the policy revision and CLI in trusted CI configuration outside the proposed change. Use a separate policy directory for this job if the review installation has its own project configuration.

```json
{
  "version": 1,
  "rules": [
    { "id": "AC-1", "path": "requirement_items[].then", "check": "text", "message": "State the observable result of this criterion." },
    { "id": "SPEC-2", "path": "clean", "check": "equals", "value": true, "message": "Resolve gaps, contradictions and inferred rules." },
    { "id": "SPEC-3", "path": "missing_dimensions", "check": "empty", "message": "Address the missing dimensions." }
  ]
}
```

Use the ticket pipeline’s spec.json or an external export with these fields.

```sh
node src/cli/arw.js check-stage spec --repo acme/shop --artifact runs/tickets/SHOP-7/spec.json
```

For example, a blank outcome on the second criterion produces `AC-1 · requirement_items[1].then · State the observable result of this criterion.` Fix the artifact at its source and rerun the check. Keep human SPEC approval separate.

## Give implementation its own rules

Save the following as `acme/shop/stages/implementation.json` under the policy root.

```json
{
  "version": 1,
  "rules": [
    { "id": "BUILD", "path": "build.revision", "check": "text", "message": "Include the revision tested." },
    { "id": "IT", "path": "integration[].status", "check": "equals", "value": "passed", "message": "Resolve each failing integration test." },
    { "id": "TRACE", "path": "integration[].report", "check": "text", "message": "Link the test report." }
  ]
}
```

A CI adapter can produce this example artifact as `implementation.json`.

```json
{"build":{"revision":"example-42"},"integration":[{"status":"passed","report":"ci/run/42"}]}
```

```sh
node src/cli/arw.js check-stage implementation --repo acme/shop --artifact implementation.json --json
```

Require exit 0 to continue. Exit 1 means an unmet check. Exit 2 means invalid arguments, policy, input or limits. Treat any other error as a failed job. JSON results for evaluated inputs include both files’ SHA-256 digests. Archive them alongside the build revision and exact policy revision. Always rerun when inputs change.

## Other independent stages

These are example contracts for external producers. Each stage uses its own file and invocation.

| Stage | Example path | Check | Who supplies evidence |
| --- | --- | --- | --- |
| refinement | questions | empty | Product owner exporting unresolved questions |
| design | decisions[].tradeoff | text | Architect |
| scenarios | scenarios[].expected | text | Analyst |
| manual | cases[].steps[].expected | text | QA |
| it | tests[].status | equals "passed" | CI |
| uat | journeys[].accepted | equals true | Business owner |
| review | unresolved | empty | Review system exporting outstanding decisions |

Use lowercase stage names starting with a letter, then letters, digits or hyphens, up to 48 characters. Each policy contains version 1 and 1–100 rules with unique IDs. Each rule has an ID starting with a letter (letters, digits, underscores and hyphens, up to 64 characters), a path, a check and a short single-line message. Paths select named fields with dots. Each `[]` requires a nonempty array and tests every member. Missing fields always fail. `text` requires a nonblank string. `empty` and `nonempty` test array length. Only `equals` takes a value, a boolean or nonblank string matched exactly. Unknown fields and duplicate JSON keys are invalid.

Inputs must be UTF-8 JSON objects. Limits are 128 KiB per policy, 16 MiB per artifact, 128 nesting levels, 200 characters per path, 300 per message and one million traversal steps. The report counts all failures and lists the first 100 with zero-based indices.

**Trust boundary.** MET means the submitted fields match these rules. The job producing the artifact must establish provenance, verify the tested revision and ensure every required case is present. A fabricated status or incomplete list can satisfy structural checks. ARW does not open report URLs, execute policy code, judge the quality of prose, approve gates or automatically enforce this check during review. Use existing project checklists for review viewpoints and existing human gates for approval.
