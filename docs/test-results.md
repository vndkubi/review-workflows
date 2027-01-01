# Compare a Maven test report with a review

Use the dashboard to check whether CI reported a test for each acceptance
criterion (AC) in a [completed review](review.md). Keep three questions
separate. Which tests ran? Which planned scenarios are missing? What does
the code review say about the same behavior?

[One suite](#compare-one-suite) · [Interpret results](#interpret-the-comparison) · [Check the CI plan](#check-for-missing-tests-against-a-ci-plan) · [Multiple modules](#compare-reports-from-multiple-maven-modules)

## Compare one suite

In **Coverage → Items → Compare test results**, choose **Copy test request** to get
the saved criterion IDs, commit and review ID. The comparison needs a completed,
bound review with readable criteria. Keep the review ID with the test request.
Use the actual tested Git revision from the CI checkout. Never relabel an old report.

Set `REVIEW_ID` to the copied review ID in the CI shell.
For a Maven Surefire test named `demo.CartTest.appliesDiscount`, set these properties
when the trusted CI job runs the tests. Replace AC1 with the criterion that the test exercises.

~~~sh
mvn test "-Darw.head=$(git rev-parse HEAD)" "-Darw.review=$REVIEW_ID" \
  "-Darw.ac.demo.CartTest.appliesDiscount=AC1"
~~~

Open **Compare Maven Surefire XML reports**, select the original
`target/surefire-reports/TEST-demo.CartTest.xml` and choose **Compare XML**.
For a byte comparison, enter the SHA-256 digest recorded separately by trusted CI
before comparing. Matching bytes alone cannot verify who ran the tests.
Keep XML private. It may contain system properties and logs. The browser reads
it locally and shows declared outcomes separately from review verdicts.

Use one flat UTF-8 Surefire suite per file (tested with 3.2.5), up to 2 MiB and
1,000 unique tests each. Omit DTDs, entity declarations and processing
instructions other than the XML declaration. Map one criterion per class and method. Several tests
can map to one criterion. Unmapped tests remain separate. For parameterized
names, retries or other runners, use the spreadsheet option with distinct test
IDs and the original commit and review ID.

## Interpret the comparison

Choose **Show failures only** to isolate failed tests and execution errors.
The total includes unlinked failures. Excluded rows stay visible as warnings
and do not count. **Show all results** restores skipped, blocked and passing
tests and criteria without a matching result.

Open **Review notes** under a criterion to compare the reported tests with
the saved review. Expand a reference to inspect the cited code. If the review
matched but a test failed, check the test setup and inputs against the path
described in the note. A related rule may cover several criteria. These
links do not change review results or establish why a test failed.

In **Coverage → Items** or in the test comparison, expand a linked finding
to read its scenario, impact and citations without leaving the report.
Check its review state and cluster before counting separate issues.
ARW requires a complete review, verified artifacts and an explicit link
from the same unit and role that answered the item. An absent link does
not mean the code is defect-free. Check **Findings** for the full list.

## Check for missing tests against a CI plan

Two modules may test the same requirement. A passing API test can leave the
worker scenario untested. Open **Check planned tests** in the XML comparison
and select the independent [check-stage plan](stage-check.md#check-the-test-report-against-a-plan) used by CI.
For example, save this as `plan.json` before running the tests.

~~~json
{"links":[
  {"ac":"AC1","decision":"D1","scenario":"SC1","component":"api","test":"demo.CartTest.appliesDiscount"},
  {"ac":"AC1","decision":"D1","scenario":"SC2","component":"worker","test":"demo.CartTest.appliesDiscount"}
]}
~~~

Set `arw.module` to the component and `arw.plan.sha256` to the lowercase SHA-256
of the original file bytes in each suite alongside the existing review and
criterion properties. Compute the digest in trusted CI before execution.
Never retrofit a new digest onto old results.

Use exactly these five ID fields with one scenario per module and method,
up to 10,000 links and 16 MiB. Missing tests, unexpected mappings and
unlinked tests stay separate. Open **Reported scenarios** for individual
outcomes. A skipped or failed test counts as reported. A digest match alone
cannot establish execution or provenance. Run the independent CI status
rule and keep human approval separate.

## Compare reports from multiple Maven modules

Configure a stable, distinct module ID in the Surefire plugin configuration.
For example, when artifact IDs are unique across the build, use this block
inside the plugin's configuration element. Keep the other properties above.

~~~xml
<systemPropertyVariables>
  <arw.module>${project.artifactId}</arw.module>
</systemPropertyVariables>
~~~

Select multiple reports, or use **Add another folder** to pick files from
another module. ARW reads only selected files. Test identity includes the
module, class and method. Repeated tests in one module, mismatched commits
or review IDs, or any invalid report block the whole comparison.

Paste one unique 64-character SHA-256 digest per expected file, in any order, from the independent CI
artifact list to catch missing or extra files. Without that list ARW cannot
tell if reports are missing. A match only accounts for the files in the list.
For more than 100 files, 32 MiB or 10,000 tests, compare smaller groups
and use a separate digest list for each group.

## If the comparison stops

- **The revision or review ID differs.** Check out the intended commit in CI,
  confirm the request against the saved review and generate fresh reports.
- **A file differs from the digest list.** Compare the selected files with
  the original CI artifact list. Check for duplicates and missing modules.
- **The plan digest differs.** Retrieve the exact bytes used by CI, including
  whitespace and line endings. If that plan is unavailable, leave plan
  coverage unresolved.

[Documentation](README.md) · [Trace requirements](assurance.md) · [Check a project stage](stage-check.md)
