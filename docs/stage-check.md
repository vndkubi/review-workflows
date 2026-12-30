# Check a project’s Definition of Done

Run one stage locally or as a required CI job. A team chooses which stages to run and what evidence each one needs. The command reads one JSON artifact, one policy and an optional expected plan. It needs no ticket, model, network service or previous stage.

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

### Reject reports for a different commit

The BUILD rule above checks only that a revision is present. To require the commit selected by CI, replace that rule with this one.

~~~json
{ "id": "BUILD", "path": "build.revision", "check": "revision", "message": "Rebuild and test the requested commit." }
~~~

~~~sh
node src/cli/arw.js check-stage implementation --repo acme/shop --artifact implementation.json --revision "$TESTED_COMMIT" --json
~~~

Set TESTED_COMMIT from the trusted CI checkout target independently of the report. Choose the actual merge commit when testing a merge result. The example placeholder example-42 will fail. Have the producer record the exact full lowercase Git ID (40 or 64 hex characters, excluding all zeros) it tested. For aggregated reports, also apply a revision rule with a distinct ID to integration[].revision to check every producer.

A missing or different artifact revision returns 1. Missing, invalid or unused revision arguments return 2. JSON includes the expected_revision supplied by CI. Combine this check with the plan digest below when both the code and test plan matter. A matching string alone cannot establish that the producer ran the tests.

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

**Trust boundary.** MET means the submitted fields match these rules. The job producing the artifact must establish provenance and verify the tested revision. Use the optional plan check below to enforce required IDs. A fabricated status or incomplete list can satisfy structural checks. ARW does not open report URLs, execute policy code, judge the quality of prose, approve gates or automatically enforce this check during review. Use existing project checklists for review viewpoints and existing human gates for approval.

## Check the test report against a plan

A status check alone can miss a scenario that never appears in the report. Add a `covers` rule to the IT policy and keep the independent status check.

```json
{
  "version": 1,
  "rules": [
    { "id": "TRACE", "path": "tests[].scenario", "check": "covers", "expected": "scenarios[].id", "message": "Run the missing scenario." },
    { "id": "RESULT", "path": "tests[].status", "check": "equals", "value": "passed", "message": "Resolve the test failure." }
  ]
}
```

Save this policy as `acme/shop/stages/it.json`. For an ARW ticket spec.json, set `expected` to `features[].scenarios[].id`. For a standalone plan, use the policy above with this plan.json.

```json
{"scenarios":[{"id":"SC1"},{"id":"SC2"}]}
```

The test producer records the SHA-256 of the exact plan bytes it used when executing tests. For an offline example, generate a simulated result with Node.

```sh
node -e "const fs=require('node:fs'),expected_sha256=require('node:crypto').createHash('sha256').update(fs.readFileSync('plan.json')).digest('hex');fs.writeFileSync('results.json',JSON.stringify({expected_sha256,tests:[{scenario:'SC1',status:'passed'},{scenario:'SC1',status:'passed'}]}))"
node src/cli/arw.js check-stage it --repo acme/shop --artifact results.json --expected plan.json
```

The report shows `1/2 IDs reported`, identifies missing SC2 and returns 1. Repeated tests count once for coverage. Every submitted result still has to pass the status rule. The JSON report includes `expected_sha256` and per-rule `coverage` with counts of matched and required IDs. These measure presence only. A failed test can appear in coverage.

Both paths must traverse an array. Expected IDs are unique across the whole selected plan, case-sensitive and 1–128 ASCII letters, digits, underscores, dots, colons or hyphens, starting with a letter, digit or underscore. Missing or unknown submitted IDs and a stale or absent digest are unmet checks. A digest mismatch suppresses coverage. Missing, empty or ambiguous plans are invalid. Passing `--expected` without a covers rule is also invalid.

Pin an independently approved plan in CI. Never replace the digest on old results to match a new plan. Matching digests do not authenticate the producer or prove execution. Supply a filtered plan before testing if the stage owns only a subset of scenarios.

### Check the relationship between design and test results

A report can contain every expected scenario and component but assign the scenarios to the wrong components. To check each combination, point both paths at rows and add `fields`. For example, use this IT policy with a separately approved design plan.

```json
{
  "version": 1,
  "rules": [
    { "id": "LINK", "path": "tests[]", "check": "covers", "expected": "links[]", "fields": ["ac","decision","component","scenario","test"], "message": "Report the planned test for this component." },
    { "id": "RESULT", "path": "tests[].status", "check": "equals", "value": "passed", "message": "Resolve the test failure." }
  ]
}
```

```json
{"links":[
  {"ac":"AC1","decision":"D1","component":"api","scenario":"SC1","test":"IT1"},
  {"ac":"AC1","decision":"D1","component":"worker","scenario":"SC2","test":"IT2"}
]}
```

Each test row supplies the five IDs and its status. Bind the report to the exact plan bytes as above. Swapping just IT1 and IT2 reports `0/2 links reported`. Reordering complete rows reports `2/2 links reported`. The status rule still checks every row independently.

Choose 2–8 distinct direct field names (1–64 ASCII letters, digits, underscores or hyphens, starting with a letter or underscore). Each value follows the ID rules above. Only the entire combination must be unique in the plan. Repeated results count once. Unknown combinations fail even when every planned row is present. The JSON coverage entry includes the selected fields. Omit a field only if differences in it should be ignored. This checks declared relationships, leaving actual code impact and test execution to independent verification.
