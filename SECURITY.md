# Security Policy

## Reporting a vulnerability

Report suspected vulnerabilities privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue or pull request for a security problem.

Include the SDK (Python or TypeScript) and version, what you did, what you expected and what happened. Do not include real API keys or user data; redact them.

We aim to acknowledge a report promptly and tell you whether we treat it as a vulnerability. Fixes ship as a patch release on PyPI and npm, with a note in [CHANGELOG.md](CHANGELOG.md).

## Supported versions

Only the latest release of each package receives security fixes.

## Scope

In scope: code in this repository, including what the packages send to the CoSens API and what they write to disk. Out of scope: the CoSens service itself and third-party model gateways; report problems there through your CoSens contact.

## Credentials

Pass a bare CoSens API key through `COSENS_API_KEY` or the documented client option. Cloud clients trim surrounding spaces, tabs and line endings. Embedded whitespace, control characters and non-ASCII values are rejected before sending. Never log keys or Authorization headers.

Python Recipe tool HTTP errors preserve status codes for retries and access checks. Their request and response are placeholders. Original URLs, headers and response bodies are deliberately omitted because they can contain user input or credentials.

Error reporters can capture request objects, environment variables and caller locals that are outside the SDK's control. Disable local variable capture (for example, set `include_local_variables=False` in Sentry Python). Remove `Authorization`, `COSENS_API_KEY`, `api_key` and `apiKey` from collected events, including nested metadata, before exporting. Avoid HTTP wire traces with real credentials. Verify your reporter's filters with a synthetic test value before using it in production.

If a credential appears in a report, log, issue or commit, revoke it first. Then remove it from retained data and review affected access.
