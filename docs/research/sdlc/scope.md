# PI-01 · Which lifecycle work belongs in review?

2026-12-26 · SUPPORTED as a scope framework, UNKNOWN demand for additional services. ARW already has R06–R07 intent, R13 handoff and R18 observations. H1 and H6 ask for a source of expected behavior and a consumer, not an entire upstream workflow.

## Source boundaries

ISO evidence below is public catalog metadata and abstracts only. Other publications were sampled in relevant sections. No full-text ISO access or conformance assessment is claimed.

| Official source and version observed | FACT from source | PROPOSAL for ARW |
| --- | --- | --- |
| [ISO/IEC/IEEE 12207:2026](https://www.iso.org/standard/90219.html), edition 2, April 2026 | Lifecycle from conception through retirement, independent of a prescribed lifecycle methodology | Support standalone inputs and iterative work. Do not require every stage |
| [29148:2018](https://www.iso.org/standard/72089.html), [DIS revision](https://www.iso.org/standard/94091.html) | Published requirements engineering edition and a separate draft under development | Preserve approved versions, stakeholders and unresolved statements. Never treat a draft as a binding change |
| [25010:2023](https://www.iso.org/standard/25010) and [25019:2023](https://www.iso.org/standard/78177.html) | Nine product characteristics versus three quality-in-use characteristics in context | Measure reviewed behavior separately from how ARW users make decisions. No claimed one-to-one mapping to Q01–26 |
| [20246:2017](https://www.iso.org/standard/67407.html) | Work product review framework | Inspect supporting artifacts when relevant to the diff |
| [IEEE SWEBOK v4.0a](https://ieeecs-media.computer.org/media/education/swebok/swebok-v4.pdf), August 2026, introduction and chapter map | 18 knowledge areas including economics | Include label acquisition, maintenance and opportunity cost |
| [NASA Handbook D, SWE-052](https://swehb.nasa.gov/spaces/SWEHBVD/pages/102695427/SWE-052%2B-%2BBidirectional%2BTraceability) and [A.10](https://swehb.nasa.gov/spaces/SWEHBVD/pages/133235386/A.10%2BSoftware%2BPeer%2BReviews%2Band%2BInspections) | Bidirectional traceability, perspective-based reviews and inspection records | Trace back from unlinked changes as well as forward from requirements. NASA tailoring is context-specific |
| [DORA](https://dora.dev/guides/dora-metrics/), living guide | Five delivery metrics, application or service context | Treat lead time, deployment frequency, failed deployment recovery time, change fail rate and deployment rework rate as downstream trends. Attribution to review needs a control |
| [Google SRE release engineering](https://sre.google/sre-book/release-engineering/) and [canarying](https://sre.google/workbook/canarying-releases/) | Reproducible builds and bounded rollout observation | Consume revision-bound build, configuration, rollout and recovery evidence. Production traffic differs from fixtures |

## Decision map

| Work | Independent input → useful output | Boundary and reason |
| --- | --- | --- |
| Discovery and product engineering | User task, contrary example → explicit decision question | Interview externally, accept an owner-approved brief. No evidence for a discovery suite |
| Requirements and business analysis | Criterion and examples → rule ambiguity or consequence | Direct review support. R07 optional. A ticket can be stale |
| Architecture and design | Approved decision, consumer and edge → conformance question | Reuse R08 and import existing checks. Avoid a general modeling editor |
| Implementation and configuration management | Git identity, manifest and active settings → bounded diff | Direct support through R01–05. Retain exact origin and exclude unauthorized paths |
| Verification and testing | Test input, oracle and two results → witnessed difference | Integrate CI results with provenance. A green unrelated test is weak evidence |
| Validation and acceptance | User scenario and owner response → accepted or disputed intent | Human decision. Defer UAT management and test data provisioning |
| Release and operations | Build identity, alert or rollback rehearsal → operational exposure | Link existing systems. No deployment control plane |
| Maintenance, evolution and retirement | Supported versions, usage and owner → deprecation impact | Include migration readers and dormant consumers. No automated removal |
| Quality and knowledge management | Adjudicated incident, validity window → regression obligation | Retain counterexamples, expire superseded guidance. Never promote preferences to requirements |
| Engineering economics | Eligible tasks, observed time and price basis → bounded investment case | Count verification, instrumentation, storage and human cost. Unknown prices stay unknown |

Counterargument: an integrated workflow could reduce handoff errors. Test one independently supplied criterion against native R07 on equivalent tasks before expanding (X01/X07). Reuse a reference rather than resending a full document to Luna. Integration effort ranges from small for a typed link to large for synchronized ownership and revocation. Recheck when a draft publishes, owner policy changes or repeated handoff loss is measured.
