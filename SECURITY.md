# Security policy

## Supported versions

Report vulnerabilities affecting the v0.2.0 Windows x64 release or current development on `main`. For older versions, include the affected tag and whether the issue also occurs on v0.2.0.

## Local data and trust boundaries

- Jotmori stores notes and revision history on the user's PC. The note-taking runtime operates offline, with no account, cloud service or telemetry. Installing a missing WebView2 runtime can require a download.
- Markdown and imported notes are untrusted input. DOMPurify sanitizes the reading DOM before display. The app only allows HTTP and HTTPS for external links opened deliberately by the user in their browser.
- The desktop backend confines backup and export destinations to their respective application data directories. Restore reads a local backup and writes into a separate restore directory.
- SQLite transactions and the write-ahead log protect acknowledged saves. Hot backups use SQLite's backup mechanism, integrity and foreign-key checks, and SHA-256. These checks help detect corruption. Anyone who can read the user's local database or exported files can read the text.

[Architecture and storage](docs/architecture.md) · [Windows verification](docs/windows-acceptance.md)

## Report a vulnerability privately

Use the repository's **Report a vulnerability** form. Include the release or commit, Windows and WebView2 versions, impact, and minimal steps with synthetic notes. Keep private notes, databases, backups, credentials and personal paths out of the report. Reserve public issues for ordinary bugs. [Open a private GitHub security advisory](https://github.com/huangpufan/jotmori/security/advisories/new)
