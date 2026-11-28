# Security policy

## Reporting a vulnerability

Use the private GitHub Security Advisory form at [Report a vulnerability](https://github.com/draarivpatel-ui/stillfield/security/advisories/new). Do not open a public issue, pull request or discussion with exploit details.

Never include a live secret, token, cookie, private key, victim hostname or proprietary payload in a report. Use synthetic values and redacted transcripts.

## Supported versions

| Version | Status |
| --- | --- |
| latest `main` | Supported |

Security fixes are applied to the latest state of the default branch.

## Scope

This policy covers the Stillfield command line tool, the composite GitHub Action in `action.yml`, the MCP server, the core analysis library and the browser screening page.

In scope:

- A command injection or argument injection path through media file paths, glob input, ffmpeg or ffprobe invocation, or MCP tool arguments.
- A memory safety, parser confusion or denial of service flaw in the GIF, PNG or frame analysis paths reachable from a crafted input file of reasonable size.
- A cross-site scripting or HTML injection path in the browser page or in generated reports, including SARIF output consumed by other tools.
- An MCP server input validation flaw that exposes unintended local files or executes attacker-controlled input.
- A GitHub Action composition flaw that leaks credentials, writes outside the workspace or executes untrusted input in a privileged context.

Out of scope:

- Vulnerabilities in ffmpeg, ffprobe, Node.js, browsers or third-party dependencies themselves; report those upstream.
- Browser vulnerabilities, operating system compromise or physical access to the machine.
- The documented accuracy limits of the flash screening, which is a screen and not a certification, unless a report shows a specific validation or output integrity failure.
- Damage caused by modified copies that do not come from this repository.

## Coordinated disclosure

- Acknowledgment: within 3 business days.
- Initial triage: within 14 calendar days.
- Fix or mitigation target: within 90 calendar days for confirmed reports.
- Coordinated public disclosure: up to 90 days by default, adjusted by mutual agreement when exploitation or user risk requires a different date.
