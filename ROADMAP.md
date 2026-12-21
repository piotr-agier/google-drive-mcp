# Roadmap

This page says where the project is heading. It is a statement of intent, not a schedule: nothing here has a date, and the order can change. Released work is in the [changelog](CHANGELOG.md).

## Direction

The server stays focused on Google Drive and its editors: Docs, Sheets and Slides, with Calendar alongside. Three ideas decide what gets built.

- **Tools built for the job.** Each tool does one task and guards the risky cases. A create tool refuses a name that already exists in the folder, and an edit can be refused when the document changed since it was read. The server does not pass raw API requests through.
- **You run it.** The server runs on your machine or your infrastructure, under your own Google OAuth client, with the accounts you connect.
- **Safe to hand to an agent.** A client should be able to tell which tools change data, and an operator should be able to limit what the server offers.

The server calls Google's REST APIs directly. [Google's terms for AI tools](docs/google-ai-terms.md) explains what Google's February 2027 terms say about that and what is still unknown.

## Now

- **Dependency updates.** Update the dependencies that have published advisories, and check for new ones in CI.
- **Removing an account revokes it.** Removing an account deletes its local credentials today and leaves the grant at Google in place. Removal should end the server's access at Google as well.
- **Team mode hardening.** Review the sign-in flow of shared deployments, and what happens to a member's access when they leave.
- **Tool subsets.** Let an operator offer only some of the tools and refuse the rest.
- **Setup guide.** Test Google's newer options for OAuth clients and use them where they make setup shorter.

## Next

- **Tool profiles and a read-only mode.** Named sets of tools for a task or a service, a mode with no writing tools, and guidance on the narrowest OAuth scopes for each.
- **Confirmation before destructive actions.** Ask the person before a delete or a change to sharing, in clients that support the question.
- **Drive workflows.** Approvals, requests for access, tracking what changed since a saved point, managing the trash, and labels.
- **Current MCP specification.** Support the latest revision of the protocol.
- **Structured results.** Results a client can read as data as well as text.
- **Guided setup.** A `setup` command that walks through the Google Cloud steps and checks the result.

## Later

- **Sheets:** pivot tables, charts, filters and sorting.
- **Slides:** tables and charts.
- **Docs:** writing a document from Markdown, and suggested edits.
- **Skills:** packaged instructions for common workflows, such as document approval, a permission audit, or a report built from a spreadsheet.

## Not planned

- **Gmail, or coverage of every Workspace service.** The project stays with Drive, its editors and Calendar.
- **A rename to a general Google Workspace server.**
- **Tools generated at runtime from Google's API descriptions.** Every tool is written and tested by hand.

## Having a say

Open an [issue](https://github.com/piotr-agier/google-drive-mcp/issues) to ask for something that is missing or to argue for a different order. Pull requests are welcome, and the [development guide](docs/development.md#contributing) says how to prepare one.
