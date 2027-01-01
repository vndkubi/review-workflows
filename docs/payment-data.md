# Payment data in reviews

Use `ARW_PAYMENT_DATA=restricted` before starting ARW on a checkout that may
contain card data. This applies to every model job, including clean-looking
prompts. It requires fresh Codex sessions with tools disabled. Images, session
resume, custom executor modules and Copilot are rejected. Payment jobs
ignore user configuration even when `CODEX_USE_USER_CONFIG=1` and use a
separate private Codex home. This also applies to a payment marker detected
in auto mode. Ordinary jobs can still use the configured profile.

## What the reviewer can read

For PR review and rebuttal, ARW may supply numbered excerpts from related
source and tests at the frozen Git revision. It considers up to 12 additional
files per dossier, skips files over 128 KiB or containing recognized sensitive
values, and uses the remaining dossier budget. A name match alone does not
prove a call is reachable.
Missing context can leave checks incomplete. Keep this setting when restarting
a PR or local review in the same run directory. ARW refuses to reopen a
restricted run in auto mode, including after a refresh or a new push.

## Choose credentials

Use the usual `arw review`, `arw ticket` and `arw ui` commands. Payment
jobs use default Codex credentials unless `ARW_PAYMENT_PROVIDER=byok`.
For a third-party HTTPS Responses provider without an OpenAI subscription,
follow [payment BYOK setup](../AI-SETUP.md#payment-byok). The payment worker
receives only the selected provider key in a fresh home without user TOML or
login files. In auto mode regular jobs still need their own working credentials.

## Limits of automatic detection

The default `auto` mode filters recognized text in prompts and graph tool
responses and restricts prompts with payment markers. A normal tool-enabled
worker can still read an unfiltered file. Never rely on detection alone for a
payment repository. The filter recognizes common PAN formats, track data and
named fields such as CVV, PIN, expiry and cardholder name. It can miss encoded,
split or unlabelled values and can mask long numeric identifiers. Keep live
account data out of review inputs and local evidence. This filter does not
sanitize Git history or existing artifacts and does not establish PCI DSS
compliance.

[Setup](setup.md) · [Documentation](README.md)
