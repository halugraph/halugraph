# src/cloud/assistants — the user's own assistants (spec §13.19)

A user gives Claude, ChatGPT or another assistant the address `<public_url>/_/mcp`, signs in here and agrees; the assistant can then ask about
their projects, open them, and pass wishes and answers to the coding agent there. Only with `assistants:` in `cloud.yaml`; without it nothing here answers. This is not `src/server/mcp`, the transport of the agent
inside a project.

| file | what |
|---|---|
| `clients.ts` | who may connect: the table of names and exact return addresses, the operator's `extra` rows, `assistantsProblem` (the rules of `cloud.yaml`) |
| `scopes.ts` | `projects:read`, `projects:work`, and the version of what the user agreed to |
| `oauth.ts` | the metadata, register, authorize, token, revoke |
| `pending.ts` | requests and codes under way, in memory |
| `store.ts` | the connections: `data_dir/gateway/assistants/<id>.json`, hashes only; rotation, a lost answer, theft; files that cannot be read or removed |
| `service.ts` | `createAssistants(deps)`: `/_/mcp`, the limits, and when access ends (`AssistantAccess` of `../contracts.ts`, called by `auth/routes.ts`, `auth/revoke.ts`, `gateway/adminRoutes.ts`) |
| `protocol.ts` | MCP without an SDK: 2026-07-28 and 2025-11-25 / 2025-06-18 |
| `tool.ts` | what a tool is and may use (`ToolContext`, `Guard`), which project a name means, what was said a moment ago (`Tellings`) |
| `tools.ts` | the complete list of tools; `ws_projects` and its pages |
| `reading.ts` | `ws_status`, `ws_read`: what is said, what is data, and how it is made to fit |
| `working.ts` | `ws_open`, `ws_send`, `ws_answer`: quota, audit line, guard, effect |
| `project.ts` | the requests to a running project server (brief, item, message, answer); checks and cleans what comes back |
| `text.ts` | cleaning project text (links, Markdown, invisible characters), and sentences made to be spoken: which get their room first |
| `openings.ts` | an opening goes on without the call that began it; it stops no other project |
| `notes.ts`, `follow.ts` | the last note: the files, and when one is written |
| `doctorChecks.ts` | `doctor`'s five `assistants-*` checks |
| `http.ts` | bodies with a limit and a time, JSON answers |
| `routes.ts` | the JSON API of the user's page and list (`src/dashboard/ConnectPage.tsx`, `AssistantsCard.tsx`; the page's headers: `gateway/csp.ts` `connectPageHeaders`); `auth/routes.ts` mounts it, because it shares the password check |
| `testAssistants.ts` | test-only: `startAssistantsKit`: a gateway, an assistant, a browser |
| `testProject.ts` | test-only: a project server that says what a test needs; `callTool` |
| `offBaseline.json` | digests of the answers from before this feature. **Never regenerate it:** a difference means that something changed for sites without `assistants:` |

## Rules

* No tool deletes, renames or empties anything. A new tool goes into the spec's table and into the list in `tools.test.ts`.
* Every tool reaches every project of the user and no other user's; it reads through `deps` with the user of the token.
* Whatever ends a user's sessions on purpose calls `deps.assistants`, also with the feature off. `mayUse` finds it anyway at the next call, but a call under
  way and a code not yet exchanged need the event.
* The gateway reads the session before the body: whatever makes something lasting out of a session looks again (`stillThere` in `routes.ts`) before it does.
* Nobody can tell ≠ removed: end a connection only when it is certain (`mayUse`); an ended one does not come back with a repaired file.
* A limit for the whole site is a switch for one stranger: none on what needs no token.
* Never a redirect to an address that is not a row's. Never a CORS header. Never a token, a code or `state` in a log or audit line.
* The name of an assistant is ours, never what it says of itself.
* When a scope comes to mean more, raise its number in `CONSENT_VERSIONS`.
* Text of projects is data: it goes through `text.ts` before anybody hears it, and the JSON says that it is quoted.
* Cleaning is linear in the text: no pattern may look at the same characters again and again (`text.test.ts` measures 64 KiB of the worst). It runs on the event loop that serves everybody.
* Never say more than is known: `done` is not "it worked", and a message counts as sent or lost by what the project server lists (`repeated` in `working.ts`).
* Every effect has `await c.guard()` right before it, with nothing awaited in between. A new effect gets a test in `working.test.ts` where the access ends there.
* Reading starts nothing and is no activity (`peekProject`, never `ensureProject`).
* A note is project text outside the workspace: only for users with a connection, never what is `leftOut`, never in a log. Writing one never holds up a stop for longer than `BEFORE_STOP_MS`.

Diagnostic codes: `assistant-request-gone`, `assistant-sign-in-again`, `assistant-limit`, `assistant-file-left`.

## Testing

`npx vitest run src/cloud/assistants`. `access.test.ts` holds every event that ends access, also during a call; `client.test.ts` is the official MCP client;
`working.test.ts` and `reading.test.ts` run the tools through the real gateway with a scripted project server; `talk.test.ts` plays a whole conversation with a real one and the fake
agent, and an idle stop; `e2e/cloud/cloud-assistant.spec.ts` has the open page beside it, and `cloud-assistant-connect.spec.ts` the page of agreement and the account in a browser. `try.test.ts` runs `scripts/assistant-try.mjs`. By hand: `npm run dev:cloud -- --fake-agents`, then the `--talk` line it prints. No test or tool contacts a real assistant.
