# src/shared — the halugraph model library

Pure, isomorphic TypeScript used by the **server**, the **web UI** and (through JSON) the **python agent
client**. It knows how graphs, node types and `.hlg` files look, how to read and write them as YAML, how
to edit graphs safely, how to check them, and how to resolve a graph into the shape the AI agent
compiles from.

No Node APIs, no DOM, one runtime dependency (`yaml` v2). Everything is plain JSON-serializable data.

```ts
import { parseGraphYaml, connect, validateProject, resolveProjectGraph } from '../shared';
```

Working on this folder? Read [`AGENTS.md`](AGENTS.md) (rules) and [`PROCESS.md`](PROCESS.md) (loop,
property testing, review checklist) next.

## Module map

| file | what |
|---|---|
| `types.ts` | the data model contract (GraphDoc, GraphNode, Port, NodeTypeDef, Diagnostic, …); *(installers, spec §14.7)* `InstallInfo` (`ProjectInfo.install`); *(M5, spec §11)* `TerminalAvailability` (`ProjectInfo.terminal`), `TerminalShellKind`, `AgentCli`, `TerminalInfo` (`ServerState.terminals`), `AgentCliInfo`; *(M6, spec §6.5)* `AgentPresence.transport` (`'cli'` / `'mcp'`: how the agent talks to halugraph — absent until its first hello / wait, and from an older server); *(chat first)* `MessageView`; *(graphs by default)* the graph operations `GraphEditOp`, `NewNode`, `NodePatch` (`graphEdit.ts`) and the change record `GraphChange` |
| `api.ts` | HTTP / WebSocket contract (request/response types); *(installers, spec §14)* `DependencyRow` / `DependencyReport` (`GET /api/dependencies`, `halugraph check --json`) and the start page's `Start*` types; *(M5)* the terminal routes (`TerminalListResponse`, `TerminalCreateRequest` / `Response`, `TerminalDeleteResponse`, `AgentsAvailableResponse`, `AgentLaunchRequest` / `Response`), the `/ws/terminal/<id>` control frames (`TerminalControlMessage`) and the token's names (`TERMINAL_TOKEN_META`, `TERMINAL_TOKEN_HEADER`); *(M6, spec §6.5)* the MCP wire constants — `MCP_PATH` (`/mcp`), `MCP_UPGRADE_PROTOCOL` (`halugraph-mcp`, the relay's `Upgrade`), `MCP_RELAY_HEADER`, `MCP_ENV_HEADER` (the relay's view of `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` / `HALUGRAPH_MCP_TOOL_TIMEOUT_SEC`, JSON), `MCP_PROTOCOL_VERSIONS` (newest first). The seeded relay (`templates/project/tools/cmd/halugraph-mcp.mjs`) cannot import them and repeats the values; `templates/mcp-relay.test.ts` keeps both in step |
| `names.ts` | name rules: graph / node-type names, node ids, id suggestions, categories; *(M4)* names Windows cannot store (`WINDOWS_RESERVED_NAMES`, `nonPortableNameProblem`) |
| `links.ts` | link strings `node.port` / `node.#index`: parse, format, resolve |
| `coerce.ts` | JSON boundary: untrusted JSON-like data → model types (same rules as the YAML reader) |
| `yaml.ts` | parse / serialize graphs, node types, `.hlg` — never throws, reports diagnostics; `hasYamlComments` (writing the graph again would lose them) |
| `yamlRead.ts`, `yamlWrite.ts` | internal: tolerant AST reading, deterministic output styles |
| `fields.ts` | internal: known field names per format, in serialization order |
| `graph.ts` | immutable graph operations (public entry point; re-exports the three below) |
| `maps.ts` | maps, spec §3.2: `isMap`, `isMapNode` (the one test for an idea), the built-in `IDEA_DEF`, `nodeTypeIn` (the definition of a type **in a graph**; use it instead of `nodeTypes[type]` wherever a node of a graph is meant), what fits (`typeFits`, `callFits`), `became` links and their renames. Internal: `settleMapKind` / `settleMapNode`, which lift the map fields out of `extra` for the reader and `coerce.ts` |
| `graphQuery.ts` | read-only queries: `findNode`, `getEdges`, `canConnect`, `graphInterface`, `nodeInterface` (without a map's fixed ports) |
| `graphClipboard.ts` | `copyNodes`, `pasteNodes`, `isClipboardData` |
| `graphExtract.ts` | `extractSubgraph` |
| `customPorts.ts` | custom (per-instance) ports, spec §7.3: `isCustomPort`, names / descriptions for new ports, the `+` handle ops |
| `atto/` | atto programs, spec §15: `core/` (a **copy** of the language's checker with its license and `SOURCE.json`; never edit it, run `scripts/atto-core.mjs`), `contract.ts` / `viewContract.ts` (types and limits), `shape.ts` (what a text says), `keys.ts` (names of lines that stay across versions), `cut.ts` (the checker's report within the limits), `changes.ts` (types that changed), `analyse.ts` (one check, run in a worker), `programs/` and `examples/` (made by the script) |
| `attachments.ts` | node attachments, spec §12: content-addressed asset names / paths, kinds, MIME matching, default roles, the attachment ops, `nodeTypeForMime`, referenced / unused assets |
| `attachmentRules.ts` | internal: attachment normalization shared by the ops, `coerce.ts` and the YAML reader (roles, derived names) |
| `graphEdit.ts` | the agent's graph edits, spec §3.5 “Graph edits”: `applyGraphEdit(ctx, ops, unreadable?)` applies a batch to a whole project in memory → the new graphs, `changes` and the new `diagnostics`; whatever does not fit throws `GraphEditError` (`message` names the operation, `hint` what there is). `GRAPH_EDIT_OPS`, `MAX_GRAPH_EDIT_OPS`; `graphChangeOf` (what happened to one graph) and `errorKeys`, for the undo; `followPorts` (a node that calls a graph gets its ports; the ports it `lost`, with their wires, come back when the graph has them again) and `samePortNames`. A wire that a batch cuts for good is the warning `wires-removed`. Never mutates its input; graphs that did not change keep their reference |
| `graphLayout.ts` | node positions without a DOM: `tidyLayout`, `layerDepths` (also the canvas's *Tidy up*), `modelSize` (a node's size when nobody measured it), `placeNodes` (new nodes; the others stay). Imported directly, not through `index.ts` |
| `graphDraft.ts` | internal: copy-on-write working copy that powers every op |
| `subgraphs.ts` | internal: project call graph (reachability, users, cycles, dependencies) |
| `validate.ts` | validator → `Diagnostic[]` |
| `resolve.ts` | resolved graphs for the agent |
| `graphMerge.ts` | *(safe saves, spec §7.2)* `mergeGraph(base, mine, theirs, errorsOf?)`: two changes of one graph brought together, or null when they do not fit (or the result has an error that neither side has, by `errorsOf`) |
| `conversation.ts` | *(tracked prompts, spec §6.7)* the stored conversation: `ConversationEntry`, the Markdown format of `agents/conversation/*.md` (see below), `CONVERSATION_DIR` / `CONVERSATION_FILE_RE` / `CONVERSATION_INTRO` / `CONVERSATION_LIMITS` |
| `assistants.ts` | *(assistants, spec §13.19)* the user's own assistant: `VIA_HEADER`, `viaHeaderValue` (for the gateway), `parseVia` (for the project server), `takePageOnly` (the `[in the window]` marker, anywhere in a question: in doubt only the window may answer) |
| `util.ts` | `deepEqual`, own-property lookup, deterministic string compare |
| `shellCommands.ts` | *(M4)* terminal commands for the user's shell, spec §10: `osFamilyOf`, `shellsFor` / `WINDOWS_SHELLS` / `SHELL_INFO`, quoting per shell (`quotePosix`, `quoteCmd`, `quotePowerShell`, `toGitBashPath`), `cdCommand` / `andThen` / `startAgentCommand`, `joinNativePath` — one source for the UI's connect card and the server's "Start your agent" line (see below) |
| `treeLinks.ts` | *(M7, spec §13.8, D7)* the one symlink-escape rule of a fetched / imported git tree (`checkTreeLinks`; the project server's pull through `gitRemote.ts` `escapingLinks`, the cloud's import through `gitOps.ts` `cloneBundle`): names and targets as byte strings; a link is refused when it is absolute, leaves the project folder however a platform resolves it (through the tree's own links, case / Unicode-form collisions, Windows aliases), or *(round 5)* has a name or target part over 255 bytes (`MAX_NAME_BYTES`, refused before any normalization); the work is bounded (`MAX_TREE_LINKS`, `MAX_LINK_STEPS` — a fold that needs Unicode normalization costs its length in bytes, an ASCII one a step per 8 bytes); the linear, bounded readers of `git ls-tree -r -z` / `git cat-file --batch` (`LsTreeLinkReader`, `BlobBatchReader`); `bytesToText`. Not exported from `index.ts` |
| `sitePaths.ts` | *(M7, publishing, spec §13.13)* published sites: the path rule (`sitePathProblem`: bytes, depth, segments, dot names, `\`, controls, format characters), `siteLooseKey` and the collision set (`SitePathSet`: duplicates, letter case / Unicode form, file vs folder), `siteManifestProblem`, the structured `SiteRefusal` with its rules (`SITE_REFUSAL_RULES`, `asSiteRefusal` for a workspace's refusal), `escapeSitePath` (`\u{…}`, `\xNN`, 200 characters) and `siteRefusalText` — every sentence about a refused build. Not exported from `index.ts` |
| `compileIds.ts` | *(M7, publishing, spec §5.6, §13.13)* compile ids without the server: `COMPILE_ID_RE`, `isCompileIdText`, `compareCompileIdTexts` (the rule of `src/server/timestamp.ts`) and `newestSucceeded` (`latest` from compile records, the fallback of `CompileManager.latestBuild()`; tests hold both equal). Not exported from `index.ts` |
| `desktop.ts` | *(installers, spec §14)* the desktop packages' pure rules and words: `DESKTOP_DEPENDENCIES` (§14.2's table), `DESKTOP_TEXT` (the `\| key \| where \| text \|` tables of §14.4, §14.5, §14.7) and `DOWNLOADS_TEXT` (§13.14 Downloads) with `fillText`, all three parsed from the spec by `desktop.test.ts`; `installPaths(platform, env)`; the update manifest (`parseManifest` — unknown keys and kinds ignored, a monotonic `seq` —, `parseSignatureLine` / `formatSignatureLine`, `keyIdOf`, `ed25519PublicKeyJwk`, `parseUpdateKeys`, a pure `sha256Hex`); the files in `<B>` (`parseInstallJson`, `parseReleaseJson`, `parseUpdateState`, `updateDue`); `isIgnorableEntry`, `isLoopbackHttpUrl` (a strict text rule `install.sh` repeats), `packageFileName`, `manifestFilePath` / `manifestFileUrl`, `PACKAGE_BUDGETS`, `formatMb`, `reportLine`, `parseDownloadsBlock`; the report rows (`dependencyRow`, `reportDetail`) and the needs sentence's links (`needsSegments`); the idle stop (`idleStep`); `recent.json` (`parseRecentJson`, `addRecentFolder`) and `desktopLogName`; templates (`renderTemplate`, `INSTALL_TIME_PLACEHOLDERS`, `installTimeValues`, and the encodings `shQuote`, `desktopEntryExec` / `desktopEntryString`, `nsisString`, `cmdEchoText`); the decided no-path constants `NO_PATH_INSIDE_PROJECT` / `STOP_NO_PATH` and `MACOS_PREVIEW`. Not exported from `index.ts` |
| `releaseKeys.ts` | *(installers, spec §14.8)* `RELEASE_KEYS`: the ed25519 public keys installed copies and the gateway trust (`{id, publicKey}`; the owner's key `6173ea065d7af2a0`, made with `npm run sign-release -- --new-key`). Not exported from `index.ts` |
| `featured.ts` | *(M7, featured, spec §13.16)* Featured works: the limits (`FEATURED_MAX_*`, the unpin grace, `CARD_*`), `featuredMax`; the artist profile — `artistNameProblem` / `normalizeArtistName` (NFC + `\p{White_Space}` trim, 1…60 code points, the character policy of cleaning with nothing removed, ≤ 3 marks in a row, a letter or digit, no word mixing Latin with Cyrillic / Greek / Armenian / Cherokee, not reserved: the `artistNameSkeleton` — NFKD, no marks or default-ignorables, lower case, `LATIN_LOOKALIKES` (101 confusables.txt letters), i / 1 read as l and 0 as o — must not hold `halugraph`, `hlg` as a word, or only staff words, also written together), `homepageProblem` / `normalizeHomepage` (https, no credentials, LDH host with a dot, no IP literal, ≤ 200 as written and as stored `href`), `homepageLabel` (≤ 40, the host never cut from the right), `artistOf` (lenient, never throws), `artistByline`, the hints `ARTIST_NAME_PROBLEM_TEXT` / `HOMEPAGE_PROBLEM_TEXT`; `cleanDisplayText` (every workspace / profile text shown on the publish domain: removals, white-space controls → a space, joiners only between letters / marks / emoji — judged after composing again —, mark runs cut to 3, a grapheme-boundary cut with `Intl.Segmenter` or the fallback, "…"); the sentences (`featuredLabel`, `featuredWaitingLabel`, `FEATURED_TEXT`, `FEATURED_REFUSAL_TEXT`, `FEATURED_STATE_TEXT`, `FEATURED_WRITE_WARNING`). Linear in its input. Not exported from `index.ts` |
| `halugraphAi.ts` | *(halugraph AI, spec §13.17)* the rules every side shares: `HALUGRAPH_AI` (always lower-case "halugraph"), the provider id, the forwarder port 7078 and the in-container paths; the 17 refusal codes `AI_REFUSALS` (HTTP, Google status, retried by OpenCode, text — the approved `AI_BUDGET_USER_TEXT` / `AI_BUDGET_TOTAL_TEXT`, `AI_OFF_TEXT`, `aiModelText` (one model or several), `aiTooBigText`; for a site with several models `aiBudgetRequestText`, `aiModelQuotaText`) and `aiErrorBody(code, message?, http?)` (Google's error JSON with an ErrorInfo `cloud-ai-<code>` / domain `halugraph`; the forwarder uses it too); the meter in integers — `usageFromMetadata`, `maxTokens` (element-wise), `costMicroUsd` (BigInt products, rounded up; input not read from the cache at the dearer of the input and the cache-write price), `costBoundMicroUsd` (never below it for a usage within the bound), `priceFor` (per model), `minReserveMicroUsd`; UTC days without a Date (`utcDay`, `nextUtcMidnight`, `isUtcDay`, `isIsoInstant`); `formatUsd`, `geminiDisplayName`, `AI_MODEL_RE` / `isAiModel` (≤ 64 characters), `isAiModelList` (a workspace's 1 to 4, the default first), *(the local model)* `AI_LOCAL_PROVIDER_ID`, `AI_LOCAL_PATH`, `AI_LOCAL_MAX_OUTPUT_TOKENS`, `aiLocalModelId` / `isAiLocalModel` (`local-<served name>`) and `isAiChoiceId` (Gemini or local, only for what a person chose), `AI_LOCAL_NAME_MAX`, `isAiLocalNamed` (`{model, name}`), `AiThinking` / `isAiThinking`, `isAiText`, `cleanAiText`, `isCloudAiInfo` (the `/me` `ai` shape) and `cloudAiInfoOf` (the same without a malformed `models` or `local`); `OPENCODE_RETRY_PATTERNS` / `OPENCODE_OVERFLOW_PATTERNS` / `OPENCODE_NO_BODY_OVERFLOW` (OpenCode 1.19.6's `session/retry.ts:33-41` and `llm/src/provider-error.ts:4-34`, byte for byte), halugraph AI's own `AI_EXTRA_RETRY_PATTERNS` / `AI_EXTRA_OVERFLOW_PATTERNS`, and `opencodeRetriesOrCompacts(message, body)` (any of them in the message or the raw body) — the broker answers a Google text that matches one with the fixed `upstream-invalid` text, and `aiModelText` leaves out a model name that would match. Its test checks every refusal against OpenCode 1.19.6's retry and overflow rules (copied from the source as fixtures, which the runtime copies must equal; the check is never laxer than OpenCode): only `too-big` is a 413, no refused text is retried, none names money. Not exported from `index.ts` |
| `backStack.ts` | *(mobile first)* `createBackStack(win)`: the browser's Back closes the newest open layer; one history entry per layer (`history.state.hlgDepth`); while the page has a frame a closed layer leaves its entry, since `history.go` would move the frame. The dashboard and the editor each make one |
| `visibleArea.ts` | *(mobile first)* `watchVisibleArea(win, onKeyboard)`: what the on-screen keyboard leaves of the page, as `--hlg-vh` and `--hlg-top` on `html` (a keyboard only where the main pointer is a finger; turning the phone does not end it); `takesText`; `reachEdges(document)`, the viewport tag's part of the phone form, returns its undo |
| `pageZoom.ts` | *(mobile first, spec §13.6)* **Allow zoom** (`ALLOW_ZOOM_KEY`, words, reading and storing) and `lockZoom(document)`, which returns its undo |
| `phoneLayout.ts` | *(mobile first, spec §13.6)* the **Phone layout** setting of the dashboard and the editor: `PHONE_LAYOUT_KEY`, its values and words, `looksLikePhone`, `phoneForm`, reading and storing it (the caller hands in window and storage) |
| `cdKey.ts` | *(spec §13.3 Sign-up with a CD-Key)* a CD-Key's form: the alphabet, `normalizeCdKey`, `cdKeyProblem` (the check character), `formatCdKey`, `redactCdKeys` |
| `signupLogin.ts` | *(spec §13.3)* which logins may sign up: `signupLoginProblem` (form, reserved names), `signupLoginTaken` (look-alikes, `loginSkeleton`); codes `cloud-login-form`, `cloud-login-taken` |
| `brand.ts` | *(brands, spec §13.18)* the `Brand` type, `BRAND_TEXTS` (every text a pack may replace, with its neutral default — a gap never shows halugraph), `brandText` / `brandRich` (placeholders in one pass), `sayAs` (one of our own fixed sentences in a brand's words; never give it user data) |
| `brandColors.ts` | *(brands)* the colour keys, which are required, `DERIVED` (the source of every other one), `completeColors`, `contrastProblems` (WCAG 2) |
| `pageBrand.ts` | *(brands)* `PageBrand`: the block with which the gateway tells the editor and the dashboard the brand; `asPageBrand` checks it, `startMode` says which mode a page starts in. It only gains fields |
| `brands/halugraph.ts` | *(brands)* `HALUGRAPH`: what a site without a pack is |
| `offeredAgents.ts` | *(brands)* which AIs a site offers (`null` = all): `parseOffer` (a list from another process), `mayLaunch`, `ownAiOffered`, `offerText` |
| `siteNames.ts` | *(brands, spec §13.18)* `SiteNames` and how a sentence of ours says them: `sayNames`, `sayer`, `sayTail`, `siteRefusalText`, `commitSubject`; the header that takes them to a workspace, with the colours of the pages a project server draws |
| `signupPassword.ts` | *(spec §13.3)* `signupPasswordProblem`: the password rules of the sign-up, one text for the page and the gateway |
| `testHelpers.ts` | test-only: seeded PRNG, fixture builders, invariant checker, `cpuMs` for performance budgets (not exported) |

## Names (`names.ts`)

* Graph / node-type names are slash paths without extension: segments match
  `^[A-Za-z0-9_][A-Za-z0-9_.-]*$`, no empty segments, and no `..` anywhere (`isValidEntityName`).
* Node ids match `^[A-Za-z_][A-Za-z0-9_-]*$` — never a dot, because dots separate node and port in links.
* `__proto__` is reserved (as a node id and as a name segment): it passes the regexes, but a plain-object
  record keyed by it (`graphs[name] = …`) would silently drop the entry.
* `suggestNodeId("ui/slider", ["slider1"])` → `slider2` (last segment, sanitized, smallest free number).
* `entityNameFromRelPath("synth\\voice.yml")` → `synth/voice`; other extensions → `null`.
* `defaultCategory("ui/x")` → `UI`, `"audio/x"` → `Audio`, `"my-stuff/x"` → `My Stuff`, root → `Core`.
* *(M4)* `nonPortableNameProblem(name)` → why Windows cannot store a (valid) name, or null: a segment that
  is a reserved device name — `WINDOWS_RESERVED_NAMES` = `con prn aux nul com0–9 lpt0–9`, any case, also
  before an extension (`Aux.v2`, `synth/nul`) — or that ends with a dot (`"drums." ends with a dot, which
  Windows drops`). The server's store refuses such **new** names with 400 (re-exported by
  `src/server/paths.ts`), the UI wraps it as `portableNameProblem` (`src/ui/state/names.ts`) — one rule,
  on every platform, so a project made on Linux / macOS also opens on Windows.

## Shell commands (`shellCommands.ts`, M4)

The commands a **user** types into a terminal, for the OS the halugraph *server* runs on (the agent runs
there, not necessarily where the browser is):

| shell | `cdCommand(shell, root)` | `startAgentCommand` joins with |
|---|---|---|
| `posix` (Linux / macOS) | `cd '<root>'` (plain when safe; `'` → `'\''`) | `&&` |
| `gitbash` | `cd '/c/Users/…'` (`toGitBashPath`; `\\nas\share` → `//nas/share`) | `&&` |
| `cmd` | `cd /d "<root>"` (`pushd` for a UNC folder); each `%` outside the quotes as `"^%"` | `&&` |
| `powershell` | `Set-Location -LiteralPath '<root>'`; `'` and ‘ ’ ‚ ‛ doubled | `;` (5.1 has no `&&`) |

`osFamilyOf(project, browserPlatform)` picks the family: `ProjectInfo.platform` when the server sends it,
else a drive / UNC root means Windows, else the browser's platform string, else POSIX. Consumers:
`src/ui/components/AgentConnectCard.tsx` and the tutorial's connect step (with the remembered choice of
`src/ui/state/terminalShell.ts`), and `src/server/platform.ts` (`agentStartLine`, `userShellQuote` for the
shell halugraph was started from). Quoting is covered per shell by `shellCommands.test.ts` on every OS
and through the real shells by `src/ui/components/shellCommands.real.test.ts` (sh / bash on Linux; cmd,
Windows PowerShell and Git Bash on Windows). Commands for the **agent** stay POSIX (Claude Code's Bash
tool is Git Bash on Windows).

## Links (`links.ts`)

A link is `<nodeId>.<portName>` or `<nodeId>.#<index>`. It is split at the **first** dot, so port names
may contain dots (`osc.a.b` → node `osc`, port `a.b`). `#<digits>` is an index; `#abc` is a name.

`formatLink` produces the **canonical** spelling: the port name when it resolves back to exactly that
port, otherwise `#index` — i.e. for unnamed ports, later duplicates of a name, names that look like
`#3`, and names with surrounding whitespace. Every formatted link round-trips through
`parseLink` + `resolvePortIndex`.

## JSON boundary (`coerce.ts`)

`coerceGraphDoc`, `coerceGraphNode`, `coerceNodeTypeDef` and `coerceHlgFile` turn anything JSON-like (an
HTTP request body, a clipboard payload, agent output) into well-formed model data using the **same rules
as the YAML reader**:

* scalars are stringified (`action: 5` → `"5"`);
* `connection: "a.b"` becomes `["a.b"]`;
* a bare-string port becomes a named port, and `null` an unnamed one;
* non-finite positions are dropped;
* `extra` is kept only when it is a mapping, and its values are copied as JSON-like data, cut at
  `MAX_EXTRA_DEPTH` levels and at cycles;
* `attachments` are normalized like the reader does (below): a bare string is the file, names are derived,
  roles normalized, items without a `file` dropped, an empty list omitted. A node type's `attachments` hint
  takes `accepts` as a comma-separated string or a list.

Other unknown properties are ignored, because they may be UI state that must not reach the files. The
coercion never throws, returns fresh data, and is the identity on well-formed values. The serializers
coerce first, so `serializeGraphYaml(untrustedJson)` is safe, and `parseGraphYaml(serializeGraphYaml(x))`
is the canonical way to normalize input.

## File formats (`yaml.ts`)

Parsers take text and return `{ value, diagnostics }` and **never throw** (malformed YAML, wrong
top-level types, alias bombs, cyclic aliases, fuzzed input — all covered by tests).

Reading normalizes:

* `connection`: missing / `""` / `null` / a string / a list → always `string[]` (trimmed, empties
  dropped, de-duplicated, order kept).
* ports: missing → `[]`; a bare string `freq` → `{ name: "freq", connection: [] }`; `null` item → unnamed port.
* scalars in text fields keep their **exact source text** (`action: 0x10` → `"0x10"`, `1.0` → `"1.0"`).
* known keys match case-insensitively (`Action:`, `Inputs:`, `Function:`); if two spellings exist the exact
  lower-case one wins and the other is kept in `extra` with a `yaml-duplicate-key` warning.
* unknown keys are kept in `extra` at graph, node **and port** level and written back after known keys.
* `position` / `size` given as `null`, `~`, empty or `""` are simply absent. Node-type `inputs` / `outputs`
  given as `null` are omitted (no default ports); `""` is an empty list.
* `attachments` (node, spec §12): missing / `null` / `""` / `[]` → omitted. An item is a mapping
  `{file, name, role, mime, description, …extra}` or a bare string (the file → a `reference`). `file` is
  trimmed and `name` read as one trimmed line (line breaks / control characters → a space); a missing / empty
  name is the file's name without the hash prefix, made unique on the node against every explicit name
  (`shot.png`, `shot 2.png`); diagnostics about a kept item carry its name (`Diagnostic.attachment`); a missing role is `reference`; roles are case-insensitive; an unknown role
  warns and reads as `reference`; an item without a file is dropped (error). Explicit duplicate names are kept
  (the validator reports them).
* `attachments` (node type hint): a mapping `{accepts, role, hint, …extra}`; `accepts` is a list or one
  comma-separated string (`"audio/*, video/webm"`); `null` → omitted.

Writing is deterministic: fixed key order (see the header of `yaml.ts`; `attachments` comes after
`outputs` in both nodes and node types, attachment keys `file, name, role, mime, description`, hint keys
`accepts, role, hint`, then `extra`), `name` + `connection` always written for ports, `file` + `name` +
`role` always written for attachments (the list is omitted when empty), one link as a plain string and several as a list, multi-line text as `|` block scalars
(trailing newlines preserved exactly), positions/sizes rounded to integers, no line folding. Strings a
YAML 1.1 reader (e.g. PyYAML) could misread — `yes`, `on`, `y`, `null`, `0x10`, `1_000`, `12:30`,
dates — are double-quoted. **Round-trip guarantee:** `parse(serialize(x))` deep-equals `x` (tested on
hundreds of generated graphs, node types and `.hlg` files). This includes a case-variant key kept in
`extra`, e.g. `Label` next to a removed `label`. The writer then emits `label: null`, so the variant is not
promoted to the field on reload. Serializers coerce their input first and never throw.

YAML diagnostic codes (source `yaml`, id `yaml:<code>:<graph|nodeType|file>:<line>:<column>`):

| code | severity | meaning |
|---|---|---|
| `yaml-syntax` | error | the YAML parser rejected the text (tabs, unclosed quotes, duplicate keys, several documents, …) |
| `yaml-warning` | warning | the YAML parser warned (e.g. unknown tag) |
| `yaml-not-a-mapping` | error | the file is a list or a scalar instead of `key: value` pairs |
| `yaml-invalid-nodes` | error | `nodes` is not a list |
| `yaml-invalid-node` | error | an entry of `nodes` is not a mapping (skipped) |
| `yaml-invalid-ports` / `yaml-invalid-port` | error | `inputs` / `outputs` (or one entry) has the wrong shape |
| `yaml-invalid-connection` | error | `connection` is a mapping, or a list item is not a string |
| `yaml-invalid-field` | error | a text field holds a list / mapping (read as empty) |
| `yaml-invalid-position` | warning | `position` / `size` is not `{x, y}` / `{width, height}` numbers (ignored) |
| `yaml-duplicate-key` | warning | a known key appears twice with different case |
| `yaml-merge-key` | warning | a YAML 1.1 merge key `<<: *anchor` (unsupported in YAML 1.2; kept as the unknown key `<<`) |
| `yaml-unresolved-alias`, `yaml-cyclic-alias`, `yaml-too-complex` | error | alias problems / alias bombs |
| `yaml-invalid-attachments` | error | a node's `attachments` is not a list (ignored) |
| `yaml-invalid-attachment` | error | an attachment item is not a file string or a mapping with a `file` (dropped) |
| `yaml-invalid-attachment-role` | warning | an attachment's (or a hint's) `role` is not `reference` / `embed` (read as `reference`; omitted in a hint) |
| `yaml-invalid-attachment-hint` | error | a node type's `attachments` is not a mapping, or `accepts` / one of its items has the wrong shape (that part is ignored) |

## Graph operations (`graph.ts`)

Every op is **pure and immutable**: it returns a new `GraphDoc` sharing untouched nodes, never mutates
its input, and returns the **same reference** when nothing changed (invalid request or no-op) — so the
UI can cheaply detect no-ops and skip undo entries.

Invariants every op maintains. They are checked after each of 2500 random ops (31 op kinds, the four
attachment ops included) in `invariants.test.ts`, and cross-checked against the validator:

* links are **symmetric** — both ends list each other;
* links are **canonical** — `normalizeGraph(result) === result`;
* node ids stay unique; no op adds a dangling link or a duplicate link string;
* a dangling link from a hand-edited file becomes a real wire (respelled canonically, with its back-link)
  as soon as the node or port it names appears (`addNode`, `renameNode`, `addPort`, `renamePort`,
  `syncSubgraphPorts`, `pasteNodes`);
* link order is preserved; re-targeted links keep their position (fan-in order into `output.content`
  survives `moveConnections` / `reconnectEdge` / `extractSubgraph`); new links are appended;
* attachments travel with their node: every op keeps a surviving node's `attachments` (the same array);
  `copyNodes` / `pasteNodes` (duplicate) carry them by reference (the same asset files), `extractSubgraph`
  moves them with the moved nodes, `renameNode` keeps them; attachment lists are never empty and names stay
  unique per node (case-insensitively).

On messy hand-edited graphs (duplicate ids; one-sided, malformed or dangling links) no op throws or
mutates its input. This is also property-tested.

| op | notes |
|---|---|
| `createNode(type, def, opts)` | ports from the definition; special types per spec (graph-input → one output `in`, …) |
| `addNode`, `removeNodes`, `updateNode`, `moveNodes`, `renameNode` | peers are fixed up; `updateNode(…, {label: undefined})` removes the field; non-finite positions are ignored |
| `connect`, `disconnect`, `removeEdges`, `disconnectPort` | `connect` is idempotent and completes one-sided wires |
| `moveConnections(from, to)` | bulk rewire (Shift/right-drag); merges duplicate wires |
| `reconnectEdge(edge, newEnd)` | move one end of one wire |
| `addPort`, `removePort`, `renamePort`, `movePort` | peers' links are re-indexed / renamed automatically |
| `normalizeGraph` | repairs hand-edited files: back-links, stale spellings, duplicates (dangling links kept) |
| `graphInterface`, `syncSubgraphPorts` | subgraph interfaces; sync keeps wires by port name |
| `copyNodes`, `pasteNodes` | JSON clipboard; fresh ids; internal wires kept, external and dangling ones dropped; paste treats the payload as untrusted (coerced, unresolvable links dropped); ~15 ms for 50 nodes into 2000 |
| `extractSubgraph` | selection → new graph with graph-input/graph-output nodes + a `subgraph` node in the parent, link slots preserved on both sides; `graph-input`, `graph-output` and `output` nodes stay in the parent |
| `renameTypeReferences`, `renameGraphReferences` | for node-type / graph renames |
| `addDescribedPort`, `editPort`, `setPortDescription` | custom ports (`customPorts.ts`): add a port with name + description; rename + describe in one op; a live description field's raw text |
| `addWiredPort(graph, node, side, spec, wire)` | the drop on `+`: add a port AND wire it in ONE op — `connect` (new wire), `reconnect` (a re-assigned wire end), `move` (bulk rewire); an invalid wire adds nothing (same reference) |
| `addAttachments`, `updateAttachment`, `removeAttachment`, `moveAttachment` | attachments (`attachments.ts`, below): by node id (first node) and attachment name (case-insensitive, exact match first) |

## Custom ports (`customPorts.ts`)

A port is **defined** when the node type declares a port with that name on that side (the k-th port
with a name when the type declares it k times); every other port is **custom** — derived, never stored.
`declaredPorts(node, ctx)` is what a node declares: its node type, or for a `subgraph` node the called
graph's interface (so mirrored ports are defined). `customPortFlags` / `isCustomPort` answer per port;
comment / graph-input / graph-output ports are never custom and those types take no `+`
(`acceptsCustomPorts`).

* `suggestPortName(node, side, base?)` — the first free `in1`, `in2` … / `out1` …; or `base` (trimmed, one
  line, `#3` → `3`) made unique on that side with `_2`, `_3` …; never `__proto__`; a link naming it always
  resolves back to it (property-tested).
* `describeGeneratedPort(side, peer | peers)` — the peer port's own description, else its type's
  description of that port, else “Receives `value` from slider1 (ui/slider).” / “Sends to `frequency`
  of osc1 (audio/oscillator).”; several peers (bulk rewire) are listed in one sentence.
* `generatedPortSpec(graph, node, side, wire, declaredOf)` — the name + description a drop on `+` gets
  (named after the peer port — the fixed end of a re-assigned wire, the picked-up port of a bulk
  rewire — or the peer node's id when unnamed); null when the wire cannot be applied.

Resolved graphs mark custom ports with `custom: true` (`ResolvedPort`, additive) and keep their
descriptions — what the agent implements them from.

## Attachments (`attachments.ts`, spec §12)

Files attached to nodes live in `assets/`, content-addressed: `assets/<sha256[0:16]>-<sanitized name>`.

* `sanitizeAssetName(name)` — NFC; the last path segment; letters / marks / digits of any script, `.`, `_`,
  `-` are kept and everything else becomes `-` (spaces, emoji, `%`, `:`, RTL overrides, zero-width
  characters, look-alike slashes and dots); runs of `-` / `.` collapse; `.` / `-` trimmed; the extension (the
  last `.xyz`, 1–16 letters or digits; a leading dot is a dot file) is lower-cased; `file` when nothing is left
  (`🎉.png` → `file.png`); Windows device names (`CON`, `nul.txt`, `COM1` …) and `__proto__` get a `_`
  prefix; at most 80 characters **and** 200 UTF-8 bytes, keeping the extension. Idempotent (repeated to the
  fixed point; property-tested).
* `assetFileName(sha256, name)` — the path; throws a `RangeError` for something that is not a hex digest.
* `isAssetPath(file)` — the strict check the validator, the resolver and `referencedAssets` use, because the
  agent and the server open these paths: `assets/` + 16 lower-case hex + `-` + a name of letters / marks /
  digits / `.` / `_` / `-`, not starting or ending with `.` / `-`, without `..`, ≤ 255 UTF-8 bytes. Traversal,
  backslashes, absolute paths, subfolders, control / format characters, spaces and `%` (percent-encoding is
  never decoded) are rejected.
* `attachmentKind({mime, file})` — `image | sketch | audio | video | text | pdf | other` by MIME type (parameters
  ignored; `application/octet-stream` counts as unknown) and else by extension; a PNG named `*.sketch.png`
  is a `sketch`. MIDI (`audio/midi`, `audio/x-midi`, `.mid`) is `other`: a score the browser cannot play, so
  it never gets a waveform or a play button.
* `acceptsMime(hint, mime)` — `*/*` / `*`, `type/*` and exact patterns, case-insensitive, parameters ignored;
  no hint / no accepts / no MIME type → false. `defaultAttachmentRole(def, mime)` → `embed` only when the
  hint says `embed` **and** accepts the type.
* `suggestAttachmentName(node, base)` — strips `assets/` and the hash prefix, one line, trimmed,
  `attachment` when empty, made unique on the node with ` 2`, ` 3` … **before the extension** (`layout
  2.png`); never `__proto__`. Names are compared the way the app runtime's `ctx.attachment` matches them:
  trimmed, NFC, ignoring case (`café` = `cafe\u0301` = `CAFÉ`) — everywhere (ops, reader, validator). Naming a
  batch of thousands of same-named files stays linear.
* Ops — `addAttachments` (names made unique against the node and the batch; items without a `file` skipped;
  the role normalized; the items are copied), `updateAttachment` (rename — a clash with another attachment,
  in any case, makes the whole update a no-op —, role, `file`, `mime`, `description`, `extra`; `undefined`
  removes an optional field and so does `description: ""`), `removeAttachment` (the field disappears with
  the last one), `moveAttachment` (an index outside the list is a no-op). Same reference on every no-op.
* `nodeTypeForMime(mime, types)` — for a file dropped on empty canvas: among non-special types whose hint
  says `embed` and accepts the type, `media/*` first, then `data/*`, then the rest; within a tier the more
  specific pattern wins (exact > `type/*`), then the name; `comment` when none. A catch-all pattern (`*/*`,
  `*`) never claims a drop: a type can accept any embed (so the validator stays quiet) while "anything else"
  still becomes a `comment` reference (spec §12).
* `referencedAssets(graphs)` → `Map<file, {graph, node, name}[]>` in graph (sorted) / node order, **valid asset
  paths only**; `unusedAssets(graphs, assets)` → the files nobody references, sorted — conservative, because
  "Clean up unused attachments" deletes them: a file referenced in another Unicode form (NFD) or case counts
  as used (macOS / Windows open it through that reference). `looseAssetKey(file)` (NFC + lower case) is that
  comparison, exported for the server's cleanup / save (whose 409 and `referencedBy` match the same way).

## Validation (`validate.ts`)

`validateProject(ctx)` returns every problem, sorted errors → warnings → info, then by graph / node type,
then node. Ids are deterministic (`validator:<code>:<graph|nodeType>:<node>:<side><index>`, with `:2`, `:3`
for repeats) so the UI can diff lists; attachment diagnostics end in `attachment<index>` instead of a port
and carry the attachment's name (`attachment`, for `openAttachment`) and `file`. Names and files in their
messages are JSON-quoted, so a line break in hand-edited YAML cannot forge a message line.

Attachment codes (spec §12): `invalid-attachment-path` (error: not an asset path — never opened; the
resolver leaves it out), `duplicate-attachment-name` (error, same name key as `ctx.attachment`: trimmed, NFC,
ignoring case; on each repeat), `missing-attachment` (error:
`ctx.assets` is given and lacks the file), `attachment-role-mismatch` (warning: an **embed** on a comment /
graph-input / graph-output / subgraph node, which is never compiled into the app, or an embed whose MIME
type — the attachment's, else the asset's — the node type's non-empty `accepts` does not match; references,
types without `accepts`, freeform / unknown types and unknown MIME types — none, `application/octet-stream`
or not `type/subtype` — never warn), `unused-asset` (info,
project level, only with `ctx.assets`; id `validator:unused-asset:<file>::`). `validateGraph(graph, name, ctx)` validates an unsaved in-memory
version of one graph against the rest of the project. The full list of codes is in the header of
`validate.ts`. Budget: 50 graphs × 200 nodes validate in well under 300 ms (≈ 80 ms measured).

## Resolution (`resolve.ts`)

`resolveProjectGraph(name, ctx)` is what the agent compiles from: every node with its inlined node type
`definition` (freeform nodes: built from the node's own fields; unknown types: `null`), its custom
ports marked `custom: true` (spec §7.3), its `attachments` with the file facts `ctx.assets` knows (`size`,
`width` / `height`, `duration`, and `mime` when the entry has none; only attachments whose file is an asset
path — the agent never receives a path like `../../.ssh/id_rsa`, the diagnostics name it instead; omitted
when none are left), edges, the
interface, transitive subgraph `dependencies` (depth-first, unique) and each dependency resolved in
`subgraphs`. Cycles are cut; unknown graphs throw `unknown graph: <name>`.

## Stored conversation (`conversation.ts`, spec §6.7)

* `formatEntry(e)` → one entry as Markdown: a heading line that ends with `<!-- hlg-msg {json} -->`, a blank line, the
  text, a blank line. A file is `CONVERSATION_INTRO` and its entries. Writing cleans the text (line ends, control
  characters, bidirectional overrides), cuts it at 64 KiB (`cut: true`) and keeps only the fields that belong to the kind
  of entry.
* `parseConversation(text)` → the entries, oldest first in file order. It never throws and is linear in the size of the
  text: the files are merged, cloned and edited by hand. Damaged headings and unknown kinds are skipped with their text;
  the last one wins for the same `from` and `id`.
* `removeEntries(text, id)` → the text without these entries, every other byte unchanged. `left` counts everything that
  stays, unreadable entries too: remove the file only when it is 0.
* **What makes a line a heading lives once** (`isHeaderLine`). Writing escapes every text line it matches with a
  backslash, so a message can never forge an entry. The JSON holds no `<` or `>`.

## Tests

```bash
npx vitest run src/shared          # ~1000 tests, ≈ 6 s
```

There is one sibling `*.test.ts` per module, plus:

* `invariants.test.ts` — seeded random op sequences (graph, custom-port and attachment ops), including a
  targeted op that revives dangling links, plus the messy-graph robustness test;
* `attachments.test.ts` — asset names / paths (unicode, long names, reserved names, traversal tricks,
  seeded property: shape, caps, idempotence), kinds, MIME matching, the ops (seeded: never mutate, same
  reference on no-op, unique names);
* `coerce.test.ts` — fuzzes the JSON boundary;
* `featured.test.ts` — *(featured)* the artist-name rules in order (each invisible class, joiners in emoji / Persian /
  Devanagari, mark runs, mixed alphabets, the reserved skeleton with look-alikes), the look-alike table's shape,
  homepages (every IPv4 form, IPv6, credentials, LDH, as-written vs stored length), `homepageLabel`'s left cut,
  `artistOf` on garbage, `cleanDisplayText` (every removed class, grapheme cuts of a flag / family / conjunct with and
  without `Intl.Segmenter`); a 2000-string seeded property test (the output passes the name policy, ≤ max + 1, NFC,
  idempotent) and `cpuMs` budgets on 64 KiB of hostile text; docs/spec.md §13.16 quotes every sentence word for word
  and its `FEATURED_STATE_TEXT` table is the constant. Invisible characters are written as escapes, never literally;
* `index.test.ts` — the public API surface, no leaked internals, and a purity guard (no `node:*`, no DOM,
  only `yaml` as a dependency).

See `PROCESS.md` for the mutation check that keeps these tests honest.
