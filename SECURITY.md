# Security policy

## Supported versions

Security fixes go into the next release. Only the latest release on npm is supported, so upgrade to it before you report a problem if you can.

## Reporting a vulnerability

Report it privately. Do not open a public issue, pull request or discussion for a problem that could expose someone's Google data, tokens or credentials.

Use GitHub's private reporting form: open the repository's **Security** tab and choose [Report a vulnerability](https://github.com/piotr-agier/google-drive-mcp/security/advisories/new). Only the repository's maintainers can read the report.

Include what you can of the following:

- the version of the server and how it runs: stdio or HTTP, team mode or not, Docker or not, and which authentication mode;
- the steps to reproduce the problem, or a proof of concept;
- what an attacker gains, and what they need beforehand, such as a team member's account or network access to the HTTP port;
- a fix, if you have one in mind.

Leave out real tokens, credentials and other people's data. A test account is enough.

## What happens next

Reports are read as they arrive, but the project cannot promise a response time. A confirmed vulnerability is fixed in a normal release, and the [changelog](CHANGELOG.md) describes the problem and what operators need to do after upgrading. Please keep the details private until that release is out.

## What to report here

This policy covers the code in this repository and the `@piotr-agier/google-drive-mcp` package on npm. These are examples of what belongs in a private report:

- one user of a shared deployment reaching another user's Google data or tokens;
- a way around team-mode sign-in, the `MCP_TEAM_ALLOWED_DOMAINS` restriction, or the checks on the HTTP endpoint;
- a tool reading or writing files on the server's own disk in team mode or with `--no-host-files`;
- tokens or credentials appearing in logs or tool results.

These go elsewhere:

- **A published advisory for a dependency.** It is already public, so open a normal [issue](https://github.com/piotr-agier/google-drive-mcp/issues).
- **Problems in Google's APIs or in an MCP client.** Report them to Google or to the client's developers.
- **Questions about securing your own deployment.** Read the guides below, or open an issue.

## Securing a deployment

- [Security](README.md#security) in the README lists the basics.
- [Authentication](docs/authentication.md#security) covers credentials, tokens and scopes.
- [Team-mode security notes](docs/deployment.md#security-notes) cover shared HTTP deployments.
