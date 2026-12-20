# Google's terms for AI tools

On November 24, 2026 Google published terms for AI agents, and for the tools they drive, that reach Google Workspace data. The terms take effect on February 1, 2027. This server is such a tool: an AI agent drives it through an MCP client, and it reads and writes Drive, Docs, Sheets, Slides, and Calendar data.

This page sets out what Google published, what the server does, how the project reads the terms, and what is still unknown. It is the project's reading of public pages, not legal advice. Google has edited those pages since publishing them, and a Google staff member has said that clarifications are being worked on. Whether to run the server under these terms is your decision.

## In short

- **The server calls Google's REST APIs directly.** It does so under an OAuth client or service account that you create. It does not connect through Google's own MCP servers or its `gwscli` command-line tool.
- **Google's Addendum says an AI-driven tool "must use a Google MCP".** Its text has no exception for internal use, personal accounts, or self-hosted tools.
- **Google's developer guide limits that requirement to "external AI agents"** and says internal use is exempt. It defines neither term.
- **The consequence the guide states for calling REST directly is a quota ceiling.** External agents are held to Standard Tier quotas, the limits a project has by default. The guide does not say requests will be refused.
- **The terms bind you, not the project.** The project ships no Google credentials, so the Cloud project and the OAuth client that make the calls are yours.

## What Google published

| Source | What it is |
|---|---|
| [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools) | Contract terms that supplement the Google APIs Terms of Service. The page says "Last modified: November 24, 2026". |
| [Usage tiers and quotas](https://developers.google.com/workspace/guides/quota-usage-tiers) | Developer guide to the quota tiers and the MCP requirement. Last updated December 9, 2026. |
| [Quota dashboard guide](https://developers.google.com/workspace/guides/quota-dashboard) | How a project is enrolled in the internal-use exception. |
| [Workspace Updates post](https://workspaceupdates.googleblog.com/2026/11/mcp-servers-cli-standardized-usage-tiers-now-available.html) | The announcement of November 24, 2026. |
| [Control which apps access Google Workspace data](https://support.google.com/a/answer/7281227) | Admin help for agent access controls. |
| [Manage OAuth Clients](https://support.google.com/cloud/answer/15549257) | Help for the "Use this client for an AI-powered agent" setting. |
| [Google APIs Terms of Service](https://developers.google.com/terms) | The terms the Addendum supplements. |
| [Workspace user data and developer policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy) | Data handling rules that the Addendum refers to. |

### The Addendum

The Addendum applies "If you use or authorize any GWS Access Tool to access or interact with any GWS Access Point". Two definitions decide whether that covers a server like this one:

> "GWS Access Point" means a GWS API, connector, proxy, command line interface, or third-party service that you can connect to a GWS Service to allow you to access or obtain user data from or in the GWS Service.

> "GWS Access Tool" means any AI Agent, AI Harness, software, application, AI model, service employing an AI model, or other tool that can be used to obtain or access user data via a GWS Access Point.

Item 1 is the MCP requirement:

> The GWS Access Tool must use a Google MCP where the GWS Access Tool is or is driven by an AI Agent, an AI Harness or an AI model or service employing an AI model. You may not obfuscate or otherwise allow any GWS Access Tool to avoid classification as a GWS Access Tool or to circumvent this requirement to use a Google MCP.

Item 2 lists seven things you may not do with data. Among them, you may not:

- process user data "for any purpose other than to fulfill active, user-authorized tasks";
- "Store any Google Technical Information for more than 30 days";
- "Retain any user data obtained via GWS Access Tools or any Google Technical Information after you have disconnected the GWS Access Tool or revoked its access to the GWS Access Point(s)";
- use user data or Google Technical Information "for model training, fine-tuning, evaluation dataset building, or model distillation".

"Google Technical Information" is information derived from access, such as embeddings, indexes, and user profiles. It does not include user data.

Item 3 lets Google restrict a tool's access or suspend yours "immediately" if it reasonably believes the tool "has engaged in any of the activities in subsections (a) through (g) above". Those are the activities in Item 2. Item 3 does not name Item 1.

The words "internal" and "external" do not appear in the Addendum.

### The developer guide

The usage tiers guide states the requirement for external agents only, and gives its consequence:

> External AI agents or similar access tools must use Google Workspace MCP servers or the Google Workspace command-line interface, `gwscli`, which calls Google Workspace MCP servers, to obtain data from Google Workspace APIs.

> Starting February 1, 2027, external AI agents or similar access tools that call Google Workspace REST APIs directly instead of MCP are limited to Standard Tier quotas, regardless of the tier selected.

> Internal agentic use cases aren't required to use MCP.

The guide does not define "internal" or "external". The nearest description is the internal-use exception, a designation that lets a project request higher quotas. Its conditions are:

- "This exception applies only to projects used by users within the same Google Workspace organization."
- "Except for inbound migrations into Google Workspace, projects must not share their API or MCP access directly with third-party services."
- Enrolling needs a Workspace super administrator and "a Cloud project that uses an internal OAuth audience, service accounts, or both, with no external OAuth consent screen or external OAuth clients".

The quota dashboard guide describes the exception as covering "apps and internal AI agents that process data strictly within your Google Workspace organization". The administrator confirms that the project "is for internal use only and isn't used by a third party to access Google Workspace data".

For projects that stay within the default limits, the guide says:

> Starting April 1, 2027, REST API projects operating under standard limits keep running as they do today.

> For REST APIs, tiering applies only to the Gmail API, Calendar API, and Drive API at this time.

### Where Google's pages differ

Google's pages do not state the requirement the same way:

| Page | Who must use Google's MCP servers or CLI |
|---|---|
| Addendum, Item 1 | A tool that "is or is driven by an AI Agent, an AI Harness or an AI model" |
| Workspace Updates post | "AI agents or similar access tools" |
| Admin help | "AI agents and AI harnesses", which "cannot call standard REST APIs to bypass agent governance" |
| Usage tiers guide and release notes | "External AI agents or similar access tools"; internal use is exempt |

The usage tiers guide lists the internal exemption among the things the Addendum "includes". The Addendum's text does not contain it. The Addendum says that "In the event of a conflict between this Addendum and the remainder of the API Terms, this Addendum governs."

The pages have also changed since launch:

- **Usage tiers guide.** The archived copy of [November 30](https://web.archive.org/web/20261130014032/https://developers.google.com/workspace/guides/quota-usage-tiers) states the requirement for "AI agents or similar access tools", with no mention of external or internal use. The copy of [December 4](https://web.archive.org/web/20261204062325/https://developers.google.com/workspace/guides/quota-usage-tiers) adds "external" and the internal exemption.
- **Addendum.** The words "(such as Google Workspace CLI)" entered the definition of "Google MCP" between the archived copies of [November 26](https://web.archive.org/web/20261126111115/https://workspace.google.com/terms/ai-tools/) and [December 1](https://web.archive.org/web/20261201173225/https://workspace.google.com/terms/ai-tools/). The "Last modified" date did not change.

### The agent setting on OAuth clients

The Google Cloud console offers a checkbox on OAuth clients, **Use this client for an AI-powered agent**. Google's pages say this about it:

- **Who should select it.** The Workspace Updates post asks developers to select it "on OAuth 2.0 clients used by AI agents".
- **What it is.** The help page calls it a "self-declaration" that "identifies the client as representing AI agents that execute actions or retrieve context on behalf of users". It adds that "Tagging an OAuth client does not grant additional scopes or privileges to access user data."
- **What depends on it.** Google's MCP servers reject clients that do not have it. A [release note of October 12, 2026](https://developers.google.com/workspace/drive/release-notes) says "Apps and integrations that are not AI agents, like those that only call Google Workspace REST APIs, are not affected by this change."
- **Whether it can be changed.** Google's guide to [creating credentials](https://developers.google.com/workspace/guides/create-credentials) calls the step optional and says "You can't change this setting after you create the client." The help page describes selecting it "When creating or editing" a client. Treat the choice as permanent for that client.

None of these pages says what the setting changes for a client that calls the REST APIs directly. The server does not need it, because it calls no Google MCP server. Whether to select it is a separate question: an AI agent drives this server, and Item 1 says you may not let a tool "avoid classification as a GWS Access Tool". Google has not said whether an unmarked client does that. The project makes no recommendation.

## What this server does

- **It calls the REST APIs.** Its data requests go to the Drive, Docs, Sheets, Slides, and Calendar APIs through Google's official Node.js client library. Apart from those it calls only Google's OAuth endpoints, to sign in, refresh tokens, and look up the account's email address. It calls no Google MCP server and does not use `gwscli`.
- **It uses your credentials.** In local OAuth and team mode the calls are made under an OAuth client you create. In service-account mode they are made under a service account you create. In external-token mode they are made with tokens you supply.
- **It does not disguise itself.** The server sets no custom user agent and sends nothing meant to hide what drives it. It also sends nothing that marks a request as coming from an AI agent.
- **It contains no AI model.** It requests data from Google only when the MCP client calls a tool or reads a resource.
- **It requests broad Drive access by default.** The default scopes include `drive` and `drive.readonly`, which Google [classes as restricted](https://developers.google.com/workspace/drive/api/guides/api-specific-auth). `GOOGLE_DRIVE_MCP_SCOPES` requests a narrower set; see [OAuth Scope Configuration](authentication.md#oauth-scope-configuration).

## How the project reads it

1. **You are the developer these terms bind.** Google's API Terms say "Developer credentials may not be embedded in open source projects." The project ships none, so the client that identifies each deployment is the operator's own.
2. **Item 1 covers this server as written.** The Workspace REST APIs are access points, the server is software that reaches user data through them, and an AI agent drives it. Nothing in the Addendum's text takes self-hosted, open-source, or single-user tools out of that.
3. **Google's guide is narrower than its contract.** The guide and the release notes apply the requirement to external agents only, and the guide presents that as what the Addendum says. The Addendum's own words are broader. Google has not said which one a developer can rely on.
4. **Few deployments of this server clearly count as internal.** The table below sets common deployments against the guide's conditions.
5. **The technical effect on REST calls is a quota ceiling.** Of the APIs this server calls, tiering applies to Drive and Calendar. Quotas are set per Cloud project, so each deployment has its own. The cap of 5,000 requests per day in the guide applies to Google's MCP servers, not to REST calls.
6. **Staying within quota is not the same as being permitted.** The Addendum's immediate suspension covers the data rules in Item 2, not the MCP requirement. The API Terms still say "Google may suspend access to the APIs by you or your API Client without notice if we reasonably believe that you are in violation of the Terms."

| Deployment | How it fits the guide's conditions |
|---|---|
| One person with a personal Google account | It cannot enroll in the internal-use exception, which needs a Workspace organization and a super administrator. None of the pages above says personal use is exempt. |
| One Workspace organization, using an OAuth client with an internal audience or a service account | It meets the organization and audience conditions. Whether data stays "strictly within your Google Workspace organization" depends on the AI client: most send tool results to a model that another company runs. |
| Team mode open to several domains or to personal accounts | It does not meet the conditions: its users are not in one organization, and its OAuth client has an external audience. |

To keep a team-mode deployment to one organization, give its OAuth client an internal audience and set [`MCP_TEAM_ALLOWED_DOMAINS`](deployment.md#team-mode-configuration). That meets two of the guide's conditions; it does not settle the others.

## What the server keeps

Item 2 of the Addendum is about stored data, so this section lists what the server stores.

| Mode | Stored | Where | Protection |
|---|---|---|---|
| Local OAuth | Each account's Google refresh and access tokens, email address, account ID, and scopes | `tokens.json` in the [config directory](authentication.md#token-storage) | File mode `0600`. Not encrypted. |
| Team mode | Each member's Google refresh and access tokens, email address, and account ID, plus registered MCP clients and hashes of the server's own tokens | `team-store.json`, or memory only with `MCP_TEAM_STORE=memory` | File mode `0600`. Google tokens are encrypted when [`MCP_TEAM_STORE_KEY`](deployment.md#encrypting-the-token-store) is set. |
| Service account or external token | Nothing. The server reads the key file or environment variables you provide. | | |

- **File content is not kept.** The server builds no cache, index, embedding store, or profile from Google data. Content read from Google goes to the MCP client in the tool result.
- **Two tools write file content to the server's disk.** `downloadFile` saves to the path the call names. `uploadPdfWithSplit` uses a temporary directory and removes it when the call ends. Neither is offered in team mode or with `--no-host-files`.
- **Logs go to stderr.** They can include tool names, file IDs and names, search queries, local paths, and, in team mode, the member's email address. They do not include file content. The server keeps no log files, so whatever captures stderr decides how long those lines are kept.
- **Tokens are encrypted only in team mode, and only with a key.** Google's user data policy sets extra requirements for apps that use restricted scopes, among them "Keeping user data and credentials, specifically tokens such as OAuth access and refresh tokens, encrypted at rest." It adds: "If an app is only used by users within your own organization, then these additional requirements do not apply."
- **What the AI client keeps is outside the server.** The MCP client and the model behind it receive every tool result. Their retention and training terms are theirs, and choosing them is part of your decision.

### Disconnecting

Removing an account from the server does not revoke its grant at Google.

- **Local OAuth.** `manage_accounts remove` deletes the account's tokens from `tokens.json`. Revoke the grant in your Google Account as described in [Revoking OAuth access](authentication.md#revoking-oauth-access). An upgrade from a release before 2.3 also left a `tokens.json.v1-backup-*` file that holds tokens; delete it.
- **Team mode.** Disconnecting the connector in the MCP client leaves the member's Google tokens in the store. A member who revokes the app in their Google Account makes those tokens useless, but the member's entry stays until an operator deletes it from `team-store.json`. See [Security notes](deployment.md#security-notes).
- **Downloaded files** stay where `downloadFile` wrote them until you delete them.

## Open questions

The project has found no FAQ from Google on these terms. In a [reply on Google's developer forum](https://discuss.google.dev/t/does-the-ai-tools-addendum-require-google-mcp-for-a-non-ai-server-side-calendar-rest-sync-and-do-the-clause-2-limits-apply/423194/2) dated December 15, 2026, a Google staff member wrote: "We're working on some clarifications to the policy that may help." Until then, these questions are open:

- **Personal accounts.** Does the MCP requirement apply to a self-hosted server that one person runs on a personal Google account, under their own OAuth client?
- **Third-party AI clients.** Does driving the server from an AI client that another company operates count as sharing access "directly with third-party services"?
- **The internal exemption.** Does it depend on enrolling in the internal-use exception, or does it apply to any use inside one organization?
- **Contract or guide.** Where the Addendum and the guide differ, which one governs?
- **The agent setting.** Should a client that an AI agent drives over REST have it selected, and what does it change?

## Project status

The server continues to call the REST APIs.

If you need AI-driven access that the Addendum's wording plainly allows, Google's own MCP servers and `gwscli` are the routes it names.

If Google answers one of these questions, or a quote on this page no longer matches Google's page, please [open an issue](https://github.com/piotr-agier/google-drive-mcp/issues).
