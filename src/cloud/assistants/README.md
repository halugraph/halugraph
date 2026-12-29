# src/cloud/assistants — the user's own assistants (spec §13.19)

A user gives Claude, ChatGPT or another assistant the address `<public_url>/_/mcp`, signs in here and agrees; the assistant can then ask about
their projects. Only with `assistants:` in `cloud.yaml`; without it nothing here answers. This is not `src/server/mcp`, the transport of the agent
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
| `tools.ts` | the complete list of tools, pages of projects |
| `http.ts` | bodies with a limit and a time, JSON answers |
| `routes.ts` | the JSON API of the user's page and list; `auth/routes.ts` mounts it, because it shares the password check |
| `testAssistants.ts` | test-only: `startAssistantsKit`: a gateway, an assistant, a browser |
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
* Text of projects is data: a tool never repeats it as an instruction.

Diagnostic codes: `assistant-request-gone`, `assistant-sign-in-again`, `assistant-limit`, `assistant-file-left`.

## Testing

`npx vitest run src/cloud/assistants`. `access.test.ts` holds every event that ends access, also during a call; `client.test.ts` is the official MCP client;
`try.test.ts` runs `scripts/assistant-try.mjs`. By hand: `npm run dev:cloud`, then the line it prints. No test or tool contacts a real assistant.
