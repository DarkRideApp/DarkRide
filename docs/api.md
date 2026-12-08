# API Reference

All endpoints are available via HTTP REST and via WebSocket (using the `restapi` action). Base URL: `http://localhost:3000`.

## Devices

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/device/list | List all devices with status |
| GET | /v1/device/view/:id | Get device details |
| PUT | /v1/device/:id | Update device fields |
| POST | /v1/device/setup/:id | Trigger device setup |
| POST | /v1/device/command/:id | Run command (restart, sleep, wake, unlock, stopall) |
| GET | /v1/device/screenshot/:id | Take screenshot, return as base64 |
| POST | /v1/device/screenshot/:id | Take screenshot and save to session |
| POST | /v1/device/shell/:id | Execute ADB shell command |
| GET | /v1/device/dom/:id | Capture UI hierarchy. `format`: `json` (iOS default, parsed tree) or `xml`; Android always answers uiautomator XML with `format: "xml"` and refuses `format=json` |

## Proxies

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/proxy/list | List all proxies |
| POST | /v1/proxy/add | Add new proxy |
| GET | /v1/proxy/view/:id | View proxy details |
| PUT | /v1/proxy/update/:id | Update proxy |
| DELETE | /v1/proxy/delete/:id | Remove proxy |
| POST | /v1/proxy/enable/:id | Enable proxy |
| POST | /v1/proxy/disable/:id | Disable proxy |

Every proxy route needs `core.proxies:manage`. Each route that returns a proxy (list, view, add, update, enable, disable) masks its password as `********`, and a password inside the URL as `user:****@`, unless the caller's effective scopes also cover `core.proxies:secrets`. On `PUT /v1/proxy/update/:id`, a `password` of exactly `********` keeps the stored password, and a `url` whose password is `****` keeps the stored URL's password (with the host and port as sent), so a client can send back what it read. See [Stored secret values](#stored-secret-values).

## Traffic

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/traffic/list | List traffic with filtering and pagination |
| GET | /v1/traffic/view/:id | Full request/response detail |
| GET | /v1/traffic/search | Find latest request matching URL pattern |
| POST | /v1/traffic/ingest | Webhook from mitmproxy |
| POST | /v1/traffic/intercept | Real-time traffic interception hook |
| POST | /v1/traffic/request-started | Notify request started (pending) |
| GET | /v1/traffic/rules | List filter rules |
| POST | /v1/traffic/rules | Add filter rule |
| DELETE | /v1/traffic/rules/:id | Remove filter rule |
| POST | /v1/traffic/ws-start | Open WebSocket connection entry |
| POST | /v1/traffic/ws-message | Record a WebSocket frame |
| POST | /v1/traffic/ws-end | Close WebSocket connection |
| GET | /v1/traffic/ws-messages/:trafficId | List WebSocket frames for a connection, oldest first (`limit` 1-1000, default 50; `offset`; `direction`) |

**Capture addon callbacks.** `POST /v1/traffic/ingest`, `/v1/traffic/intercept`, `/v1/traffic/request-started`, `/v1/traffic/ws-start`, `/v1/traffic/ws-message`, `/v1/traffic/ws-end` and `/v1/intercept/hold` are called by the capture addon that DarkRide runs inside mitmdump. They accept a call without a signed-in user only when it arrives on a loopback socket **and** carries the `X-DarkRide-Bridge-Token` header with the backend's bridge secret. The backend makes a new random secret each time it starts, keeps it in memory only, and passes it to each capture mitmdump it starts through the `DARKRIDE_BRIDGE_TOKEN` environment variable, never on the command line. The source address is the socket's, not one taken from `X-Forwarded-For`. A call that fails either check is treated as an ordinary API call and needs a session or token with `core.traffic:manage`; with neither it gets a 401. A mitmdump that DarkRide did not start, or one left running from before a backend restart, holds no valid secret, so its callbacks are refused: captured traffic from it is not recorded, held flows are forwarded unchanged, and automation hooks see no traffic.

`GET /v1/traffic/list` query parameters. Filters combine with AND. All run in SQL, and `total` counts every matching row, except the regex filters `hostname` (when it is a regex), `path` and `urlFilter`: those are matched in JavaScript under a time budget (see **Regex patterns you supply**).

| Param | Meaning |
|-------|---------|
| `limit`, `offset` | Page size (default 50) and offset |
| `deviceId`, `sessionId` | Scope to one device or capture session |
| `sortBy`, `sortDir` | `capturedAt` (default), `requestMethod`, `requestUrl`, `responseStatus`, `durationMs`, `bodySize`; `asc` / `desc` |
| `search` | Substring over URL, bodies and headers |
| `hostname`, `path` | Host substring or RE2 regex; path RE2 regex. A regex RE2 cannot compile gets a 400 |
| `hostExact`, `pathExact` | Exact host (`(unknown)` for rows with none) and exact path, as `GET /v1/traffic/tree` groups them: the parsed pathname, percent-encoded, dot segments resolved, no query or fragment. The host is matched in SQL and the path in the budgeted pass over URL columns, so neither reads bodies. The tree navigator sends these |
| `methodInclude`, `methodExclude` | Comma list of `GET POST PUT DELETE GQL PROTO CONNECT OPTIONS WS DNS TLS_FAIL`. GET/POST exclude GraphQL and protobuf; `TLS_FAIL` is a CONNECT with status 0 |
| `statusCodes` | Comma list of exact codes. Takes priority over `statusGroups` |
| `statusGroups` | Comma list of `1xx`..`5xx` |
| `contentTypes` | Comma list of `json html js css image font xml other`. `other` is everything else, including GraphQL and WebSocket |
| `size` | `gt100kb`, `hasBody` or `empty`, measured on the original response size (binary and truncated bodies report their real size) |
| `urlFilter` | Case-insensitive RE2 regex on the URL; a pattern that doesn't compile matches as a substring |
| `method`, `status`, `type` | Legacy single-value filters (one method, one status century, `http`/`websocket`) |

Classification comes from `shared/lib/traffic-classify.ts`, the same code the Traffic table uses, and is stored per row at capture time. Unknown values in the comma lists are ignored.

### Regex patterns you supply

Every regex you pass to DarkRide runs on [RE2](https://github.com/google/re2/wiki/Syntax), which matches in time linear in the input, so no pattern can stall the server. Limits:

- At most 1000 characters, and at most 100 instructions once compiled. RE2 visits each instruction of the compiled program at most once per input character, so the program size bounds the cost per character: at 100 instructions the worst shape measured (case-folded letters such as `(?i)k`, which also matches U+212A, and `\pL` classes, about 75 ns per instruction) stays under about 8 µs per character. Counted repeats expand into copies, so `.{0,40}` (83 instructions), `\w{1,40}`, `[0-9a-f]{64}` and a UUID pattern are accepted, while `.{0,50}`, `\w{1,64}`, `\w{1,255}`, `\d{100}`, a repeat of a repeat such as `(?:a*){600}`, a long chain of assertions such as `\B\B\B…`, and a literal regex over about 100 characters are refused. Use `+` or `*` in place of large counted repeats, and a plain-text search for a long literal. Group syntax (`(?:`, `(?P<name>`, `(?i)`) costs nothing, and capturing groups are compiled as non-capturing. A pattern whose estimated expansion is over 2500 instructions is refused before it is compiled, since compiling it is itself slow.
- A glob (hold rules, catalogue wildcards) is anchored, so it is bounded by its width instead, at most 112: 4 per `*` and 1 per character after the first `*`; a run of `*` counts once. An `exact` catalogue pattern has no instruction limit.
- RE2 does not support lookahead (`(?=`, `(?!`), lookbehind (`(?<=`, `(?<!`), backreferences (`\1`), `\cX`, `[^]` (use `[\s\S]`) or `\Z` (use `$` or `\z`). JavaScript's `\uXXXX` and `\u{X}` are accepted: they are rewritten to RE2's `\x{XXXX}`.

These apply to:

- `GET /v1/traffic/list` `hostname`, `path` and `urlFilter`, `GET /v1/traffic/search` `url`, the saved-traffic `url` filter, and the `hostname` and `path` of `POST /v1/traffic/rules`;
- `regex` patterns of `POST /v1/api-catalogue/groups/:id/patterns` (MCP `add_api_group_pattern`). `exact` and `wildcard` patterns run on RE2 too; the length limit counts the pattern as written, and a `wildcard` is a glob (see below);
- `GET /v1/apps/analysis/:versionId/search` and `.../assets/search` with `regex=true`, and the `search_apk_code` tool with `useRegex`;
- in automations, the `*Matches` fields of a UI selector and a RegExp passed as a traffic hook filter (the `i`, `m` and `s` flags are kept; `y` is refused);
- the hostname and path globs of intercept hold rules (`POST /v1/intercept/armed`, MCP `set_intercept_armed`), checked when the config is set; a config holds at most 50 rules.

Globs (hold rules and catalogue wildcards) mean what Python's `fnmatch` means, which the capture addon uses for the same rules: `*` is any run of characters, `?` is exactly one character, and everything else is literal. Character sets (`[abc]`, `[!a]`) are refused with a 400.

A pattern that is too long, too complex, too costly or that RE2 cannot compile is refused with a 400 (or a tool or script error) whose message names the problem; it is not run on another engine. The `urlFilter` deep filter and the saved-traffic URL filter apply the same limits but keep their substring fallback: a pattern they cannot use matches as plain text. A catalogue pattern already stored that no longer compiles, including one over the instruction limit, is skipped at startup and in apply-patterns with a log line, and the other patterns still apply; the group and pattern lists mark it `active: false` with an `inactiveReason`, and the catalogue page shows it as inactive; delete and re-add it in a form RE2 accepts. A hold rule glob over the limit never matches, and is logged once.

Every search that runs a regex over many values has a 2-second budget and lets other requests run while it works. When `GET /v1/traffic/list` matches `hostname`, `path` or `urlFilter` it reads the URL columns only (bodies are loaded for the returned page alone); if it runs out of time it returns the newest matches found so far with `truncated: true`, a `truncatedReason` and `totalIsLowerBound: true` (more rows may match than `total` says), and the Traffic page shows a "partial results" note and disables Next. How far a truncated scan gets depends on timing, so paging over a truncated list is approximate: the same `offset` can return different rows from one call to the next. Narrow the filter to get an exact, stable list. The saved-traffic URL search does the same and flags its answer the same way. A search that runs out of time before it matches anything is not a "no match": `GET /v1/traffic/search` and `GET /v1/traffic/saved/latest` return 200 with `data: null`, `truncated: true` and a `truncatedReason`, and `GET /v1/traffic/saved` returns 200 with an empty list flagged the same way; a 404 always means the whole search ran and found nothing. Each URL, host or path is matched on its first 4000 characters; when any value was longer, the answer carries `clippedInputs`, the number matched on their start only. The APK code and assets searches and `search_apk_code` stop after 2 seconds and return what they found with `truncated: true` and a `truncatedReason`; narrow the search with a source or path filter. In regex mode they skip lines longer than 4000 characters (minified code, embedded data) and report how many in `skippedLongLines`; a plain-text search still reads those lines.

### Saved Traffic

Saved traffic keeps one entry per method, URL and device; saving the same request again from the same device replaces it.

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/traffic/saved | List or search saved traffic, newest first (`url` pattern, `deviceId`, `limit` default 200 max 1000, `offset`, `match=masked` to match the URL with secrets masked); the answer carries `total` |
| GET | /v1/traffic/saved/latest | Get most recent match (`url` pattern required, optional `deviceId` and `match=masked`) |
| DELETE | /v1/traffic/saved/:id | Delete saved entry |
| DELETE | /v1/traffic/saved | Delete all saved traffic |

## Capture

| Method | Path | Description |
|--------|------|-------------|
| POST | /v1/capture/start | Start traffic capture for a device |
| POST | /v1/capture/stop | Stop traffic capture. Optional `sessionId`: returns 409 without stopping if that isn't the device's live session |
| GET | /v1/capture/status/:deviceId | Get capture status |

## Automations

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/automation/list | List automations (filter: ?isRule, ?isCaptureRule) |
| POST | /v1/automation/create | Create automation |
| GET | /v1/automation/view/:id | Get automation details |
| PUT | /v1/automation/update/:id | Update automation |
| DELETE | /v1/automation/delete/:id | Delete automation |
| POST | /v1/automation/enable/:id | Enable automation |
| POST | /v1/automation/disable/:id | Disable automation |
| POST | /v1/automation/run/:id | Trigger automation manually (signed-in caller with `core.automations:execute`) |
| GET | /v1/automation/run/:id/:passcode | External trigger (GET) |
| POST | /v1/automation/run/:id/:passcode | External trigger (POST) |

The two passcode routes are the only automation routes that need no sign-in; the passcode is the credential. They answer 409 for a disabled automation. `list` and `view` include `passcode` only for a caller with `core.automations:execute`, since it is a standing right to run the automation. Any route that names a scope refuses an anonymous caller with 401, even on a path the sign-in allow-list covers.

Execution logs never hold a secret. As each step is written, `getCredentials` results keep the user name and field names only, `setText` keeps the text's length, script `http.*` and `device.httpGet`/`httpPost` calls have credential headers, secret query values and secret body fields masked, document-store values and other results have secret fields masked, and `console.*` lines have `name=value` secrets and tokens masked. Logs stored before this are masked when read (session routes, `get_execution_log`, `get_session_metadata`, the zip export). `GET /v1/automation/session/:sessionId` includes the session's captured traffic and WebSocket frames only for a caller with `core.traffic:read` (otherwise `traffic` and `wsMessages` are empty and `trafficHidden` is true), and the HAR and zip exports require `core.traffic:read`.
| POST | /v1/automation/validate | Validate automation code |
| GET | /v1/automation/types | Get TypeScript type definitions for editor |
| GET | /v1/automation/unclaimed | Count scripts with no author (`core.automations:read`) |
| POST | /v1/automation/claim-all | Make the caller the author of every script with no author (`core.automations:edit`) |

### Tool access from scripts

A script's global `tools` object calls the same tools as the AI chat. Every call runs with the scopes of the script's **author**, the person who last saved its code, and never with the scopes of whoever starts the run. A call is allowed only when both of these cover the tool's scope: the scopes of the session or API key that saved the code, and the scopes the author holds now. Revoking a scope, or disabling the user, therefore applies on the next call. A refused call throws `Insufficient scope: <scope> required for tool <name>`, which the script can catch.

- Saving a script with `code`, from the editor or through `POST /v1/automation/create` or `PUT /v1/automation/update/:id`, makes the caller its author, even if the code is unchanged. An update without `code` leaves the author alone.
- Changing code through the AI chat or MCP (`update_automation_code`, `patch_automation_code`) removes the author, because those tools cannot tell who asked. `create_automation` leaves a new script without one.
- A script with no author, or whose author's account is disabled or deleted, cannot call tools or the device calls listed below. The error says why. Saving the automation in the editor claims it, and so does **Claim all** (next list).
- A script shipped by a plugin keeps full tool access while its code matches what the plugin ships. Once an operator saves an override, the operator becomes its author. Resetting to the plugin's default removes the author.
- When the code was last saved with an API key or OAuth token whose effective scopes lack `core.admin:*`, the script also gets that token's rule for tools that declare no scope: it cannot call them (`Insufficient scope: core.admin:* required for tool <name>`). A save from a browser session, an admin token or the server's own keys lifts this for later runs; a run already in flight keeps the rule and the scopes it started with, for `tools` and for the device calls below, and a run that started without access gets none. Each tool runs as the author's credential would, never as whoever started the run: for code saved by such a token, a tool that starts an AI run as a user is refused (as it would be for that token), whether the run was started directly, from the queue, on a schedule or by passcode. The marker that records this is reserved and cannot be granted to a user or a key.
- Starting a script (`core.automations:execute`) runs it as written, with its author's scopes. Scripts do not follow `allowUnattended`.
- If a different person saves the script while a run is in flight, that run's remaining tool calls are refused, so the old code never takes on the new author's scopes. Saving it again yourself does not interrupt your own run.
- The author is not part of any automation response.
- Scripts saved before authors were recorded have none. The banner at the top of the Automations page counts them and **Claim all** (or `POST /v1/automation/claim-all`) makes the signed-in user the author of all of them at once, with the scopes of the session or key used. It only takes scripts that have no author, never one that already has an author, and the user is vouching for the code: the scripts then run with that user's permissions. A user who holds fewer scopes gives the scripts fewer.

#### Device calls that need a scope

These calls on the objects a script receives (`device`, `device.http`, `device.frida`, `http`) are checked the same way as `tools`, against the author's scopes. They are the scopes the same operations need over REST. A refused call throws `Insufficient scope: <scope> required for <object>.<method>`, which the script can catch.

| Call | Scope the author needs |
|---|---|
| `device.getCredentials(appId)` | `core.credentials:secrets` |
| `device.setProxy(mode)` | `core.proxies:manage` |
| `http.setProxy(mode)` | `core.proxies:manage` |
| `device.frida.run`, `inject`, `loadScript`, `send`, `stop` | `core.frida:manage` |
| `device.frida.getMessages()` | `core.frida:read` |
| `device.http.hook`, `hookRequest`, `hookResponse`, `intercept`, `useClientCert` | `core.traffic:manage` |

Everything else in the automation API needs only `core.automations:execute` to start the run. That includes outbound requests (`device.httpGet`, `device.httpPost`, `http.get` and the rest), which are what an automation is for, and `device.http.unhook` and `unhookAll`, which only remove hooks the script registered. A script an administrator saved keeps working.

#### Outbound requests from scripts

`http.get`, `post`, `put`, `delete`, `patch`, `device.httpGet` and `device.httpPost` refuse private and internal network addresses: loopback (`127.0.0.0/8`, `::1`, `localhost`), private LAN ranges (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`), link-local and cloud metadata (`169.254/16`, `fe80::/10`), carrier-grade NAT, documentation ranges (`2001:db8::/32`), the IPv6 forms that carry one of these (IPv4-mapped, IPv4-translated, NAT64 including local-use `64:ff9b:1::/48`, and 6to4 `2002::/16`) and the other reserved ranges `send_proxied_request` refuses. The call throws `Requests to private/internal network addresses are not allowed`, which the script can catch, and the request is never sent.

- An IP literal in a private range is refused, and so is a name that resolves to one. Every address a name resolves to is checked, not only the first.
- A direct connection is made only to the address that was checked, so a name that answers a public address first and a private one when the request connects (DNS rebinding) is refused too.
- Redirects are followed one hop at a time, at most 10, and each hop is checked the same way. A redirect to a private address throws. A hop to another origin drops credential headers (`Authorization`, `Cookie`, API keys and tokens). A 303, or a 301/302 after a POST, becomes a GET without a body; a 307/308 keeps the method and body.
- With `http.setTlsProfile('chrome' | 'okhttp')`, requests go through a TLS proxy that DarkRide runs on the same host. That proxy resolves each name once, refuses private and internal answers, and connects to the address it checked, so rebinding a name is refused there too. A refused target fails as a proxy error (status 502 from the proxy), since the proxy answers before the request reaches the target.
- With `http.setProxy('normal' | 'nordvpn')`, the remote proxy resolves and connects to the target, so DarkRide cannot pin the address it uses. The target is still checked by IP literal and by what its name resolves to on the DarkRide host, on every hop, before the request is handed to the proxy. A name that resolves to a private address only at the remote proxy is not caught. The proxy itself is not checked: it comes from the host's proxy list or the NordVPN settings, not from the script.

A script can call only the methods in the automation API reference (`shared/types/automation.ts`). The objects a script receives have other functions that the server uses to run it, and a call to one of those is refused with `<object>.<method> is not available to scripts`, whoever wrote the script. A script shipped by a plugin gets the same refusal: it is trusted with scopes, not with a wider API. Adding a public method to one of these objects makes a test fail until the method is listed as callable or runner-only.

### Sessions

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/automation/sessions | List sessions (with limit, offset, filters) |
| GET | /v1/automation/sessions/:id | Sessions for a specific automation |
| GET | /v1/automation/session/:sessionId | Full session detail |
| PATCH | /v1/automation/session/:sessionId | Update session (name, isPinned) |
| GET | /v1/automation/session/:sessionId/export/har | Export as HAR file |
| GET | /v1/automation/session/:sessionId/export/zip | Export as ZIP archive |

### Schedules

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/automation/schedules | List all active schedules |
| GET | /v1/automation/schedule/:id | Get schedule for automation |
| PUT | /v1/automation/schedule/:id | Set schedule (cron) |
| DELETE | /v1/automation/schedule/:id | Remove schedule |
| GET | /v1/automation/queue | Get automation queue |

## Apps

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/device/apps/:deviceId | List installed third-party apps |
| GET | /v1/device/app-icon/:deviceId/:packageName | Get app icon as base64 PNG |
| POST | /v1/device/pull-apk/:deviceId | Pull APK from device and save |
| POST | /v1/apps/track | Start tracking a package |
| DELETE | /v1/apps/track/:id | Stop tracking |
| GET | /v1/apps/tracked | List tracked apps with latest version |
| GET | /v1/apps/versions/:trackedAppId | List APK versions for tracked app |
| GET | /v1/apps/download/:versionId | Download APK file |
| POST | /v1/apps/install/:deviceId | Install APK version onto device (`apkVersionId` positive integer; device must be online) |
| POST | /v1/apps/trigger-scan | Trigger APK version scan |

## Frida

### Scripts

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/frida/scripts | List scripts (?targetApp filter) |
| GET | /v1/frida/scripts/:id | Get script |
| POST | /v1/frida/scripts | Create script |
| PUT | /v1/frida/scripts/:id | Update script |
| DELETE | /v1/frida/scripts/:id | Delete script |

### Releases

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/frida/releases | List releases |
| POST | /v1/frida/releases/sync | Sync from GitHub |
| POST | /v1/frida/releases/:version/download | Download version |
| DELETE | /v1/frida/releases/:version | Delete version |

### Device Operations

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/frida/status/:deviceId | Frida server status: `running` (with `appCount`), `stopped` (bridge answered, Frida call failed) or `unavailable` (device offline or bridge not reachable), with `error` |
| POST | /v1/frida/start/:deviceId | Start frida-server on device |
| POST | /v1/frida/stop/:deviceId | Stop frida-server |
| POST | /v1/frida/spawn/:deviceId | Spawn/attach to app with script |
| GET | /v1/frida/apps/:deviceId | List apps on device |
| GET | /v1/frida/messages/:deviceId | Get Frida script messages |

### Gadget (Non-Rooted)

| Method | Path | Description |
|--------|------|-------------|
| POST | /v1/frida/gadget/inject | Inject gadget into APK |
| GET | /v1/frida/gadget/injected | List cached injected APKs |
| DELETE | /v1/frida/gadget/injected/:id | Delete injected APK |
| POST | /v1/frida/gadget/install/:deviceId | Install injected APK on device |

## Settings

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/settings/list | List all settings |
| GET | /v1/settings/:key | Get setting |
| PUT | /v1/settings/:key | Update setting |

Settings that hold secrets are masked wherever they are read (`GET /v1/settings/*` and the `get_setting` tool use one rule): passwords, API keys and tokens, plugin settings declared `secret: true`, keys named like a secret, the values of `document_store_headers` (as captured headers are masked) and the secrets in `document_store_url` (masked as a captured URL is, with the user name left readable: password, secret query and fragment values, token-shaped path segments). A masked value written back (`PUT /v1/settings/:key` or `update_setting`) keeps the stored value, so a form that saves what it was shown does not overwrite a credential; a document-store URL with masked parts is accepted only for the same scheme, host, port and user. Its password is put back for any path on that server; a masked path segment only when the path keeps the same segments; masked query and fragment values only when the query (or fragment) is exactly as shown apart from the placeholders, with the same parameters in the same order. Change any other query parameter and every masked value in that query must be given in full. `update_setting` accepts the same keys as `PUT /v1/settings/:key`, with the same checks.

The document store headers are sent to whatever `document_store_url` names. A write of `document_store_url` that moves it to another server (scheme, host or port changed, or no URL stored before) is refused with 400 while headers are stored, unless the same request carries the headers for the new server: `PUT /v1/settings/document_store_url` with `{ "value": "<url>", "headers": "<JSON object>" }`, or `update_setting` with `headers`. On a move every header value must be given in full (none masked); `"{}"` removes the headers. For the same server, masked header values in `headers` keep their stored values. URL and headers are written together.

Allowed keys: `nordvpn_username`, `nordvpn_password`, `anthropic_api_key`, `gemini_api_key`, `openrouter_api_key`, `codestral_api_key`, `ai_provider`, `ollama_base_url`, `ollama_model`, `openrouter_model`, `ai_chat_provider`, `ai_chat_model`, `document_store_url`, `document_store_headers`, `frida_default_version`

The AI keys in that list (`ai_provider`, `anthropic_api_key`, `gemini_api_key`, `openrouter_api_key`, `codestral_api_key`, `ollama_base_url`, `ollama_model`, `openrouter_model`, `ai_chat_provider`, `ai_chat_model`) are deprecated in favour of provider entries and model rows; see [ai-providers.md](ai-providers.md#deprecated-settings). `/v1/ai/complete` reads them only when the `Low` tier has no usable model.

## Credentials

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/credentials/list | List credentials (?appId filter) |
| POST | /v1/credentials/add | Create credential |
| PUT | /v1/credentials/update/:id | Update credential |
| DELETE | /v1/credentials/delete/:id | Delete credential |

Reading needs `core.credentials:read` and changing needs `core.credentials:write`. Each route that returns an entry (list, add, update) masks the password and every `customFields` value as `********` (the field names are kept), unless the caller's effective scopes also cover `core.credentials:secrets`. On `PUT /v1/credentials/update/:id`, a `password` of exactly `********` keeps the stored password, and a `customFields` value of exactly `********` keeps the stored value under the same name, so a client can send back what it read. Leave `password` out to keep it as well. See [Stored secret values](#stored-secret-values).

### Stored secret values

Two scopes control who sees stored secret values in API responses:

| Scope | Unmasks |
|---|---|
| `core.credentials:secrets` | Credential passwords and custom field values. Scripts also need it for `device.getCredentials(appId)`. |
| `core.proxies:secrets` | Proxy passwords, in the `password` field and in the URL. |

They are checked against the caller's effective scopes like any other scope, so `core.admin:*`, `core.credentials:*` and `core.proxies:*` include them. A browser session uses its user's scopes; an API key needs the scope on the key and its owner. Grant one to a user on the **Users** page (User Administration), and to an API key when you create it on your profile page.

Users, API keys, OAuth tokens and script authors that held `core.credentials:read` before these scopes existed were given `core.credentials:secrets`, and those that held `core.proxies:manage` were given `core.proxies:secrets`, so existing scripts and keys keep working. New users and keys get them only when you choose them.

The MCP tools (`list_credentials`, `search_credentials`, `list_proxies`) always return masked values, whatever the caller's scopes.

Captured traffic is masked the same way in every tool that returns it: `get_request_detail`, `query_session_traffic`, `search_traffic`, `search_api_traffic`, `list_saved_traffic`, `get_latest_saved_traffic`, `get_websocket_messages` and `get_api_endpoint`. Secret-bearing header values, query values and body fields with secret-looking names, and token-shaped values (JWTs, bearer credentials, long key-like strings) are shown as `********`; names, shapes and other values stay readable. A query or form value named `code` (an OAuth authorization code) is masked too; a JSON field named `code` is not, since there it is usually an error code. URLs in `Location`, `Content-Location` and `Referer` headers are masked the way a captured URL is, in saved traffic too. A header under a name that is not on the secret list is still masked when its value looks like a credential (a JWT, a bearer credential, a long key-like string), apart from trace ids, request ids and content hashes in their standard headers. In a URL, fragment parameters (`#access_token=`), secret matrix parameters (`;jsessionid=`) and token-shaped path segments are masked as query values are; the API catalogue's `pathPattern` is shown the same way, and the `list_api_endpoints` search matches that masked path. In a body, secrets inside a string are masked too: JSON held in a string, a URL's secret parts, GraphQL arguments, a bearer credential mid-text, multipart form parts with secret names, and in text that is not valid JSON, numbers and objects under a secret name. A binary WebSocket frame whose bytes are text is decoded and masked like a text frame (`payloadEncoding: 'text'`); any other binary frame is given only as its size (`payloadOmitted`). Build assets with a content hash in the name (`main.3f9a…c.js`, `index-Bx9f….css`, or any script, style, font or image directly under a folder such as `static` or `assets`), 40-character commit hashes under a `commit`, `tree` or `blob` path, and trace headers (`traceparent`, `b3`, `X-B3-*`, `sentry-trace`, `baggage`, `X-Amzn-RequestId`, `x-amz-content-sha256` and the like) stay readable; a JWT or bearer credential inside a trace header is still masked. After a path segment named for a one-time secret (`reset`, `token`, `verify`, `confirm`, `invite`, `magic`, `auth`), a random-looking segment of 20 or more characters is masked. Part headers in multipart bodies, URLs inside sample query values and values encoded twice are masked too. A masked value sent back exactly as shown (a whole URL, path segment, header or body string) is put back when a request is replayed. Path segments, query and fragment values and bare query tokens are put back only when the request has the source's method and the same path, with a placeholder only where the source showed one, and only when the query (or fragment) is the one shown: the same parameters in the same order, every readable value unchanged. A request to another path, with another method, or with any query parameter added, removed or changed must give its own values. URL headers (`Location`, `Referer`, `Content-Location`) follow the same rules and are put back only while they point at the original's scheme, host and port. A secret nested inside a parameter value is put back only when the whole URL is sent back as shown. Headers and cookies (each cookie by its own name) are put back for any path on the source's scheme, host and port, so a replay can call another endpoint with the same auth. The flip side: an endpoint on that same server that echoes request headers back would show them to the caller. Free-text masking reads each string once; past the first 64 KiB of a string value only JWT and bearer runs are masked, and sample query values are shown cut to 4000 characters. A JWT is recognised by an `eyJ` header and payload of at least 10 characters each, so identifiers such as `surveyJS.model` stay readable. A body is masked before it is cut, including one that is not valid JSON. `get_request_detail` and `query_session_traffic` return headers as an object and give a binary response body only as `responseBodyBinaryBytes`. This holds whatever the caller's scopes and wherever the tool runs (MCP, the in-app agent, automations, `POST /v1/tools/:name`). The URL filters of these tools (`urlPattern`, `hostname` and `path` in `search_traffic` and `query_session_traffic`, `search` in `search_api_traffic`, `url` in `list_saved_traffic` and `get_latest_saved_traffic`) match the masked URL the tool shows, not the stored one, so a filter cannot be used to test a guess at a masked value; a pattern such as `%access_token=********%` finds the row. Because each URL is masked as it is read, a URL search that reads 200,000 rows (or runs 3 seconds) without filling its limit stops and answers `{ items, scanTruncated: true, scannedThroughId }` instead of a plain list; pass `beforeId: scannedThroughId` to continue with older rows. `list_saved_traffic` sets `scanTruncated: true` when its match covered only the newest saved entries. The REST traffic routes used by the UI return captured values as stored, and their filters match the stored URL; `GET /v1/traffic/saved` and `/saved/latest` take `match=masked` to match the masked URL instead (the saved-traffic tools always send it).

The replay and live interception tools mask with the same rules: `send_proxied_request`, `send_proxied_request_batch`, `get_proxied_request_job` and `list_proxied_request_history` (text request and response bodies, URLs and headers), and `list_held_flows` (the held flow's URL, headers and body). A binary response body is not returned: the replay tools give its decoded size instead, as `bodyBinaryBytes` (`responseBodyBinaryBytes` in history). Sending a masked value back puts the real one in its place:

- `resolve_held_flow` restores every `********` left unchanged in `modified.url`, `modified.headers` or `modified.body` from the held flow. JSON body fields are matched by path (a value under an array that changed length is not), form and query values by name and occurrence, cookies by name, and a body or URL sent back exactly as shown is restored whole.
- `send_proxied_request` and each item of `send_proxied_request_batch` take `fromTrafficId` (a captured request, as `get_request_detail` shows it) or `fromSavedTrafficId` (a saved request). The route restores the request's URL, headers and body from that row with the same rules.

Real values only go back to the server they came from. A replay with masked values whose scheme, host or port differs from the captured or saved request is refused, and so is one whose `Host` header names another host than its URL. A `resolve_held_flow` whose `modified.url` changes the scheme, host or port, or whose `Host` header names another host, is refused while masked values remain, while the flow's own secret headers (Authorization, Cookie, tokens) would be forwarded, or while the held body would be kept: replace the headers with `setHeaders` or drop them with `removeHeaders`, and give `modified.body` (an empty string sends none). `modified.url` is sent on byte for byte, so it must be written plainly as `scheme://host[:port]/path`: a URL with a backslash, whitespace, control characters, a user name or an encoded host is refused, because the capture addon could read another host from it than the check did. The held flow's own host, written as it was captured, passes the host check. A `********` that cannot be matched to an original value is refused with a 400 naming the field, and nothing is sent. Without `fromTrafficId` or `fromSavedTrafficId`, a replay carrying `********` anywhere in its URL, headers or body is refused before it reaches the route.

Intercept rules with a `rewrite_url` action send every matching live request, with the app's own headers and body, to the URL they name, so only a signed-in user in the UI may create one, change any field of one or switch it on or off (`POST`, `PUT`, `PATCH .../toggle` and `import` under `/v1/intercept/rules`); a token or server-minted key gets a 403. The `create_intercept_rule`, `update_intercept_rule` and `toggle_intercept_rule` tools never write a `rewrite_url` action or change a rule that has one, whoever calls them, and neither does `device.http.intercept()` in an automation script. Whenever a rule action, a hook result or a held-flow verdict moves a request to another scheme, host or port, or changes the Host header to another host, the capture addon drops each credential header (Authorization, Cookie, API key and token headers) that still carries the app's own value; a value the rule or hook set itself is kept. A rule that dropped headers lists `dropped-cross-origin: <name>` in its applied actions. The `create_intercept_rule` and `update_intercept_rule` tools take `matchHeader` as a header name only (the rule fires when the header is present) and refuse `matchBody`: a rule's actions and `matchedRules` show whether it fired, so a value or body matcher would let a tool caller test guesses at a header value or body field it is only ever shown masked. Their `matchPath`, and the `path` of a `set_intercept_armed` rule, may use `*` only as a whole path segment (`/v1/*/confirm`, `/v1/orders/*`), and `?` and `[` are refused, so a glob cannot test a guess at a token inside a segment. A rule a signed-in user made with a header-value or body matcher can be changed or switched on or off only in the UI. A signed-in user in the UI sets any matcher as before.

## Client certificates

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/certs | List client certificates |
| POST | /v1/certs | Add a certificate (`name`, `hostnames`, `certPem`, `keyPem`) |
| PUT | /v1/certs/:id | Update a certificate |
| DELETE | /v1/certs/:id | Delete a certificate |
| PATCH | /v1/certs/:id/toggle | Turn a certificate on or off |

All need `core.traffic:manage`. No route returns the private key: each certificate carries `hasKey` instead of `keyPem`. An update without `keyPem` keeps the stored key.

## Blocklist / Hiddenlist

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/blocklist/list | List blocked domains |
| POST | /v1/blocklist/add | Block domain |
| DELETE | /v1/blocklist/remove/:id | Unblock domain |
| GET | /v1/hiddenlist/list | List hidden domains |
| POST | /v1/hiddenlist/add | Hide domain |
| DELETE | /v1/hiddenlist/remove/:id | Unhide domain |

## Proxied Requests

| Method | Path | Description |
|--------|------|-------------|
| POST | /v1/proxied-request | Submit HTTP request |
| GET | /v1/proxied-request/job/:id | Poll async job status |
| POST | /v1/proxied-request/batch | Submit batch of requests |
| GET | /v1/proxied-request/status | Service status |
| GET | /v1/proxied-request/history | Request history (?limit=N) |

`timeout` is per hop, in ms, from 1000 to 60000 (default 30000). `maxRedirects` is from 0 to 10 (default 5). A value outside those bounds is refused with a 400, for each item of a batch too.

`body` must be a string (send JSON as text) or null; any other type is refused with a 400. The MCP tools send a JSON object or array given as `body` as JSON text.

**Memory limits.** A response body is capped at 50 MB, on the wire and after gzip, deflate or brotli decompression; a larger one fails with `Response too large`. Memory is counted as heap: 2 bytes per character of text (so 50 MB of text can count as 100 MB) and 1 byte per character of base64.

- **Queue.** At most 1000 requests wait in the queue, holding at most 256 MB of request bodies between them. A send that does not fit is refused with `429` and `Request queue is full`; an async batch that does not fit is refused whole, before any of it is queued.
- **History** (`GET /v1/proxied-request/history`, last 200) stores at most the first 1 MB of each request and response body. A cut body has `bodyTruncated` or `responseBodyTruncated` set, and `bodyBytes` / `responseBodyBytes` give the full size (decoded bytes for a binary body). The send itself, or its job, still returns the whole response.
- **Async jobs** keep their full result for about 10 minutes after they finish. A failed job keeps its error for an hour.
- History and finished job results share one 128 MB budget. When a new result would pass it, the oldest finished requests are dropped first: the history entry goes, and the job answers `status: "expired"` with `result: null` and an `error` that says so. An expired job is answered that way for an hour, then `404 Job not found`. One result larger than half the budget (64 MB of heap, for example a text response over about 32 MB) is kept as a history entry without bodies or headers, and its job expires at once, so the rest of the history stays; send such a request without `async` to get its body. Poll async jobs promptly when their responses are large. `GET /v1/proxied-request/status` shows `retainedBytes`, `retainedBudgetBytes`, `historyBodyMaxBytes`, `queuedBodyBytes` and `maxQueuedRequests`.
- **Synchronous batch.** At most 5 requests run at once, whatever `concurrency` asks for (5 maximum-size responses are the 512 MB in-flight limit); the answer's `concurrency` says what was used. Once the response bodies returned pass 128 MB the batch stops: the response that passed it, and any still in flight, come back as an `error` (they are in the history), and requests not yet started are not sent and get a `Not sent` error. Send large responses in smaller batches.

A redirect to another origin (scheme, host or port) is followed without the request's credential headers: Authorization, Proxy-Authorization, Cookie, API key and token headers are sent only to the origin they were given for, and an explicit `Host` header is not carried over. A 307 or 308 to another origin would re-send the body, so it is not followed when the request has a body: the redirect itself is returned.

Through an http or https proxy (stored or inline), an `https` target always goes through a CONNECT tunnel, so the proxy sees only TLS; only a plain `http` target is sent to the proxy as an absolute-form request. TLS always names the URL's host (no SNI for an IP address), whatever a `Host` header says.

An `inline` proxy is the caller's choice, so: a token caller (API key, OAuth, MCP) or a server-minted key may not name one on a private or internal address, and the proxy is connected through the same address check as a direct request. Only a signed-in user in the UI may name a LAN proxy inline; a stored proxy (`proxyId`) is open to every caller, as before. A request that puts back captured values (`fromTrafficId`, `fromSavedTrafficId`) to a plain `http` URL is never sent through an inline proxy, which could read them; use https, a stored proxy, or `direct`. Any `guarded` field a caller sends on the proxy is ignored.

A request, or an item of a batch, may carry `fromTrafficId` (a captured request id) or `fromSavedTrafficId` (a saved request id), not both. Every `********` in its `url`, `headers` or `body` is then replaced with the value from that row, matched as described under [Stored secret values](#stored-secret-values), before the request is validated and sent. The route answers 404 when the row does not exist, and 400 when a `********` cannot be matched, when the request has masked values but goes to another scheme, host or port than the row, when its `Host` header names another host than its URL, or when it would go to a plain `http` URL through an inline proxy. A request without either field is sent as given.

## AI Providers and Models

Providers hold a type, an API key, and a Base URL. Models pick a provider, a model id, and a tier. Both are managed in Settings → AI. Reads need the `core.settings:read` scope; writes and tests need `core.settings:write`. Successful responses carry `"success": true` and usually `data`; errors are `{ "success": false, "error": "..." }` with the status shown below. See [ai-providers.md](ai-providers.md) for the provider types and their rules.

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/ai/providers | List providers |
| POST | /v1/ai/providers | Create a provider |
| PUT | /v1/ai/providers/:id | Update a provider |
| DELETE | /v1/ai/providers/:id | Delete a provider that no model uses |
| GET | /v1/ai/providers/:id/models | List the models the provider offers |
| POST | /v1/ai/providers/:id/test | Test the connection |
| GET | /v1/ai/models | List model rows in priority order |
| POST | /v1/ai/models | Create a model row |
| PUT | /v1/ai/models/reorder | Set priority by array position (`{ "ids": [3, 1, 2] }`) |
| PUT | /v1/ai/models/:id | Update a model row |
| PUT | /v1/ai/models/:id/toggle | Flip `enabled` |
| DELETE | /v1/ai/models/:id | Delete a model row |
| POST | /v1/ai/models/:id/test | Test one model |
| GET | /v1/ai/rate-limits | Cooldown state and last-seen rate-limit headers per model |

### Providers

A provider is returned as `{ id, name, type, hasApiKey, baseUrl, createdAt, updatedAt }`. The stored key is never returned: `hasApiKey` says whether one is saved. `type` is one of `anthropic`, `gemini`, `ollama`, `openrouter`, `codestral`, `mistral`, `openai`, `openai-compatible`, `claude-cli`. `baseUrl` is `null` when the default is used.

Request fields: `name`, `type`, `apiKey`, `baseUrl`. `name` and `type` are required on create and optional on update.

- `apiKey`: omit to keep the stored key. `""` or `null` removes it. A key is trimmed and must be printable ASCII.
- `baseUrl`: `null` or `""` means the default. The stored value is normalised (trailing slashes removed, a bare host gets the type's default path). `claude-cli` ignores it.
- On update, changing `type` or the effective Base URL clears the stored key unless the same request sends a new `apiKey`. Every successful update clears the cooldowns of the provider's models.

| Status | `error` | When |
|--------|---------|------|
| 400 | `name and type are required` | create without `name` or `type` |
| 400 | `name must be a non-empty string` | `name` is blank or not a string |
| 400 | `Invalid type. Must be one of: anthropic, gemini, ollama, openrouter, codestral, mistral, openai, openai-compatible, claude-cli` | unknown `type` |
| 400 | `apiKey must be a string` | `apiKey` is not a string |
| 400 | `API key is empty. Paste the key, or remove the saved one explicitly.` | `apiKey` is only whitespace |
| 400 | `API key contains control characters. Re-copy it without line breaks.` | line break, NUL, or other control character |
| 400 | `API key contains spaces, invisible characters, or characters outside plain ASCII. Re-copy it from the provider.` | any other character outside printable ASCII |
| 400 | `baseUrl must be a string or null` | `baseUrl` has another type |
| 400 | `Base URL must be a full http or https URL, for example http://localhost:11434` | `baseUrl` does not parse |
| 400 | `Base URL must start with http:// or https://` | another scheme |
| 400 | `Base URL must not contain credentials. Put the key in the API Key field.` | user or password in the URL |
| 400 | `Base URL must not contain a query string` | `?` in the URL |
| 400 | `Base URL must not contain a fragment` | `#` in the URL |
| 400 | `Base URL points at a link-local or metadata address, which is not allowed` | blocked address |
| 400 | `Base URL is required for OpenAI-compatible` | no Base URL on an `openai-compatible` provider |
| 404 | `Provider not found` | unknown `:id` |
| 409 | `Cannot delete provider: <n> model(s) still reference it` | delete while models use the provider |

On update, `baseUrl` is validated only when it changed or the `type` changed, so re-posting an old stored value does not block a rename.

`POST /v1/ai/providers/:id/test` and `GET /v1/ai/providers/:id/models` answer 200 even when the provider fails. A test returns `{ "success": true, "model": "<model used>" }` (`"<n> models"` when it listed instead of generating, `"claude-cli"` for the CLI) or `{ "success": false, "error": "..." }`. A listing returns `{ "success": true, "data": [{ "id", "name" }] }` or `{ "success": false, "error": "...", "data": [] }`. A test gives up after 15 s with `<Name> did not respond within 15s`; a listing allows each page 15 s and follows at most 10 pages.

### Models

A model is returned as `{ id, name, provider, providerId, providerName, model, enabled, priority, cooldownMinutes, tierId, tierName, createdAt, updatedAt }`. `model` is `null` when the provider's default model is used.

Create takes `name` and `providerId` (required), and optionally `model`, `enabled` (default `true`), `cooldownMinutes` (default 10), and `tierId` (default: the `High` tier, also when `null`). A new row goes to the end of the priority order. A blank `model` is stored as `null`.

| Status | `error` | When |
|--------|---------|------|
| 400 | `name and providerId are required` | create without `name` or `providerId` |
| 400 | `name must be a non-empty string` | `name` is blank or not a string |
| 400 | `Provider not found` | `providerId` does not exist |
| 400 | `OpenAI has no default model. Choose a model.` (or `Mistral`, `OpenAI-compatible`) | a blank `model` on a provider of that type. Checked on every update too |
| 400 | `ids must be an array` | reorder without an `ids` array |
| 404 | `Model not found` | unknown `:id` |

`POST /v1/ai/models/:id/test` sends a one-turn generation capped at 16 output tokens (`claude-cli` runs a version and tool check instead) and answers 200 with `{ "success": true, "model": "..." }` or `{ "success": false, "error": "..." }`. A model with no linked provider returns `Model has no linked provider`; a missing provider returns `Linked provider not found`.

`GET /v1/ai/rate-limits` returns one entry per model: `modelId`, `modelName`, `provider`, `inCooldown`, `cooldownEndsAt` (ms since epoch or `null`), and the last-seen `requestsLimit`, `requestsRemaining`, `requestsReset`, `tokensLimit`, `tokensRemaining`, `tokensReset` (`null` where the provider sends none).

## AI Completion

| Method | Path | Description |
|--------|------|-------------|
| POST | /v1/ai/complete | Code completion for automation scripts |

Request body: `{ "prefix": "...", "suffix": "..." }`. Each must be a string when present, and `null` is not a string. At least one must be non-empty; a missing one counts as an empty string. Together they may not exceed 100,000 characters (UTF-16 code units, as `String.length` counts them); the check runs before any provider is called. The request uses the enabled models of the `Low` tier only, never another tier, with the fallback described in [ai-providers.md](ai-providers.md#errors-and-fallback). If the `Low` tier has no usable model, it falls back to the deprecated AI settings keys. Output is capped at 256 tokens.

Success: `200` with `{ "success": true, "data": { "completion": "..." } }`. `completion` can be an empty string.

| Status | `error` | When |
|--------|---------|------|
| 400 | `prefix must be a string` or `suffix must be a string` | that field is present and is not a string (a number, boolean, object, array or `null`). Checked before the next row |
| 400 | `prefix or suffix is required` | both are empty or missing |
| 400 | `No AI provider configured` | no usable `Low` tier model and no `ai_provider` setting |
| 400 | `Unknown AI provider: <type>` | the `ai_provider` setting is not `anthropic`, `gemini`, `ollama`, `openrouter`, or `codestral` |
| 400 | `<Name> API key not configured` | the `ai_provider` setting names Anthropic, Gemini, OpenRouter, or Codestral and its key setting is empty |
| 413 | `prefix and suffix together may not exceed 100000 characters` | the two lengths add up to more than 100,000 |
| 502 | the provider's message, key masked | the provider failed, for example `OpenAI API error (400): <provider message>`. When every `Low` tier model failed or is cooling down: `All AI models are rate-limited or unavailable:` and one `<model>: <reason>` line per model |
| 500 | `Inline completion failed` | any other error. The detail goes to the server log only |

If the client disconnects, the upstream request is cancelled and nothing is written.

## AI Usage

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/ai/usage/report | Token, cache and estimated cost totals for recorded agent runs |
| GET | /v1/ai/usage | Older per-conversation token summary (`?pageContext=`, `?from=`, `?to=` in ms) |

`GET /v1/ai/usage/report` needs the `core.settings:read` scope. The Usage panel in Settings → AI reads it. The rest of this section describes it.

`GET /v1/ai/usage` is a separate, older endpoint: it sums the input and output tokens stored on chat conversations and returns `{ totalInputTokens, totalOutputTokens, conversationCount, byContext, conversations }`. It has no cache tokens, costs or agent runs. It needs the `core.ai:chat` scope and counts only the caller's own conversations plus ones with no owner (automated runs and chats saved before ownership existed). For totals across all users, use `GET /v1/ai/usage/report`.

Query parameters, both optional:

- `days`: window length, an integer from 1 to 90 (default 30). A run is included when it started at or after now minus `days` × 24 hours.
- `limit`: number of entries in `recentRuns`, an integer from 1 to 200 (default 50). Totals always cover the whole window.

Success: `200` with `{ "success": true, "data": { ... } }`, where `data` is an `AiUsageResponse` from [`shared/types/ai-usage.ts`](../shared/types/ai-usage.ts):

- `days`, `generatedAt` (ISO 8601).
- `totals`: `runs`, `failedRuns` (outcome `error`), `inputTokens` (prompt tokens including cache reads and writes), `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `cacheHitRate` (`cacheReadTokens / inputTokens`, `null` with no input), `costUsd`, `unpricedRuns`.
- `byPurpose`: the same totals per purpose plus `purpose`, `label`, `medianCostUsd`, `p90CostUsd` (per run, over priced runs only) and `medianTurns`. Percentiles use the nearest-rank method, so the median of two runs is the lower one. Sorted by cost, highest first, with purposes that have no priced run last, then by run count.
- `byDay`: one entry per local calendar day and purpose (`date` as `YYYY-MM-DD` in the server's timezone, `purpose`, `runs`, `inputTokens`, `outputTokens`, `costUsd`), oldest day first.
- `recentRuns`: newest first. Each has `id`, `startedAt`, `durationMs` (`null` while running), `purpose`, `label`, `models` (distinct model ids in first-use order), `turns`, `toolCalls`, the four token counts, `costUsd`, `outcome` (`success`, `error`, `aborted` or `null`), `error` (cut to 500 characters) and `fallbackRequests` (requests served after one or more models were skipped or failed).

Purpose keys:

| `purpose` | `label` | Runs |
|-----------|---------|------|
| `apk-analysis` | APK analysis | core service `apk-analyzer` |
| `apk-diff` | APK diff | core service `apk-diff-engine` |
| `service:<name>` | Service: &lt;name&gt; | any other core service |
| `plugin:<name>` | Plugin: &lt;name&gt; | a plugin, or a plugin acting for a user |
| `chat` | Chat | a user's own chat |
| `other` | Other | anything else |

Notes:

- Costs are estimates in USD from a built-in price table ([`shared/lib/ai-model-pricing.ts`](../shared/lib/ai-model-pricing.ts)). A request on a model with no known price has a `null` cost, never zero. A run counts in `unpricedRuns` when any of its requests is on such a model or when it has no per-request detail at all (Claude CLI runs, runs from before request logging), and its `costUsd` covers only its priced requests. Add or replace prices with the `ai_model_prices` setting: a JSON object keyed by model id, each value `{ "input", "output", "cacheRead", "cacheWrite" }` in USD per million tokens.
- Tokens are what providers billed, including requests whose output the agent discarded and context compaction requests.
- Inline completion (`POST /v1/ai/complete`) is not included: it records no usage.
- Only runs recorded after usage recording shipped have per-request detail. Older runs report their stored input and output totals, zero cache tokens, no models and a `null` cost, and count as unpriced.

| Status | `error` | When |
|--------|---------|------|
| 400 | `days must be an integer from 1 to 90` | `days` is empty, repeated, not a whole number, or out of range |
| 400 | `limit must be an integer from 1 to 200` | `limit` is empty, repeated, not a whole number, or out of range |

## Tools

The same tool registry that backs the AI chat and the MCP server.

| Method | Path | Description |
|--------|------|-------------|
| GET | /v1/tools | The tools the caller may run: `{ name, description, contexts }` each |
| POST | /v1/tools/:name | Run a tool with the request body as its parameters |

Both need a signed-in session or an API key; a request with no identity gets `401`. A tool can list a required scope, for example `core.credentials:read` for `list_credentials`. `GET /v1/tools` leaves out tools whose scope the caller does not hold, so its length is what MCP shows that caller. `POST /v1/tools/:name` answers `403` when the scope is missing and `404` for an unknown name.

### Analysis tools

The decompilers and scanners that APK analysis uses. They install themselves on the first analysis; these routes let you do it ahead of time or check what is there.

| Method | Path | Scope | Description |
|--------|------|-------|-------------|
| GET | /v1/tools/status | `core.apk:read` | `{ tools, java }`: for each of `jadx`, `apktool`, `mobsfscan` and `blutter`, whether it is installed, its version and its path on the server |
| POST | /v1/tools/install/:toolName | `core.apk:manage` | Install `jadx`, `apktool` or `mobsfscan` (anything else is `400`), then return the status |
| POST | /v1/tools/install-all | `core.apk:manage` | Install every analysis tool that is missing |

A request with no identity gets `401`, and one without the scope gets `403` before anything is installed.

## Plugin Endpoints

Plugins can register their own REST endpoints using `ctx.api()` in their `start()` hook. Endpoints added this way are available over both HTTP and the WebSocket-REST transport (the `restapi` action), exactly like core endpoints. For full details see [docs/plugins/backend.md — API Endpoints](plugins/backend.md#api-endpoints).

### Reading routes over MCP (`darkride_api_get`)

MCP clients get one read-only tool, `darkride_api_get`, for GET requests against a short list of REST routes. It takes a `path` and an optional `query` object and returns `{ status, body }`. There is no way to set a method, body or header.

- **Allow-list.** Reachable: everything under `/disney-menus`, and exactly `/v1/system/status`, `/v1/plugins/list` and `/v1/plugins/registry` (`API_GET_ALLOWED_ROUTES` in `backend/services/api-get-tool.ts`). The request path and the registered route that would answer it must both be on the list, so a `:param` route that happens to match an allowed path is refused. A route is added only after every GET handler it can reach has been read for sensitive output. A path off the list answers `{ status: 403 }`; an allowed path with no GET route answers `{ status: 404 }`.
- **Secret-looking words.** A path containing a word such as `credential`, `secret`, `token`, `password`, `key`, `auth`, `cert`, `jwt`, `cookie` or `session` (matched inside a segment, any case; `key`, `keys`, `pem` and `id_rsa` only as whole words, so `monkey` is not refused) is refused even under an allowed entry. This is a backstop and errs towards refusing; the allow-list is the control.
- **Your scopes apply.** Every scope in the route's `requires` must be held by the MCP user. The route's handler sees the MCP user's scopes too, so a route that masks stored secret values for a caller without a `:secrets` scope masks them here as well. The tool needs an authenticated MCP caller. It does not run for automations, for `POST /v1/tools/{name}` or for the in-app agent's own tool loop; the Claude CLI provider reaches it through MCP with the user's own token and scopes.
- **Path rules.** At most 512 characters; must start with `/`; no scheme, host, `?`, `#`, backslash, empty segment, or dot segment (raw, percent-encoded or double-encoded). A bad path is a tool error (`Invalid path: ...`), not a 403. Pass query parameters in `query`; values must be strings, numbers or booleans.
- **Limits.** A body over 60,000 characters (UTF-16 code units of the JSON text) is cut and the result carries `truncated: true` and `totalChars`. Binary bodies are replaced by a size note. A handler that does not answer within 15 s returns 504; the handler is not cancelled and keeps running. Routes that stream or send files are unsupported and return 500.

### Route-backed MCP tools

Most MCP tools read the database or drive a service directly. The tools below instead each wrap **one** REST route: the route is fixed in the tool (`backend/services/route-tools/specs/`), never taken from the model, and the tool runs that route's own handler in process as the MCP caller. So a tool does exactly what the route does, and only for a caller the route would accept:

- **Same scope check as HTTP.** The tool is listed only to a caller holding its scope, and every scope in the route's `requires` is checked again on each call. A route-backed tool needs an authenticated MCP caller.
- **MCP only.** These tools act as the caller, so they are hidden from the in-app agent, automations and `POST /v1/tools/{name}`, which have no caller identity. `darkride_api_get` is MCP only in the same way.
- **Inputs.** Path ids must be a single plain segment: `/`, `\`, `?`, `#`, `%`, dot segments and control characters are refused before the handler runs.
- **Results.** A `{ success: true, data }` answer is returned as `data`; a non-2xx answer is a tool error carrying the route's message. Header values that carry secrets (Authorization, cookies, API keys and similar) are masked, so are secrets in captured, held and replayed URLs and text bodies (see [Stored secret values](#stored-secret-values)), password fields in UI dumps are masked, and long lists, bodies, crash reports and dumps are limited, with counts or paging offsets so nothing is silently lost. A result over 60,000 characters is cut and flagged `truncated`.
- **Timeouts.** Each tool has its own timeout. A handler that runs past it is not cancelled. A state-changing tool that times out says the action is still running and must not be retried, and names the tool to check it with; a read that times out is safe to repeat.
- **Annotations.** MCP `tools/list` sends the standard tool annotations for these tools: `readOnlyHint: true` for tools that only read, `destructiveHint: true` for the tools marked *Asks first* below (every tool that changes state, except cancelling your own analysis job), `destructiveHint: false` otherwise, and `openWorldHint: true` only for the two tools that send requests to the outside world. Other MCP tools send `destructiveHint: true` if they ask for confirmation in the in-app agent, and no annotations otherwise; under the MCP spec, a tool with no annotations is assumed to be possibly destructive, so only the tools in this table tell a client that they are safe. These are hints: whether a client prompts on them is up to the client. Your scopes are the control.
- **Not wrapped on purpose:** the capture addon's own routes (`/v1/traffic/ingest`, `ws-*`, `/v1/intercept/hold`), the iOS capture profile and WireGuard QR (they carry the tunnel's private key), bulk deletes, account, user, key and backup routes.

A test (`route-tools.drift.test.ts`) fails when a tool's route no longer exists, changes method, or stops requiring the tool's scope, or when this table misses a tool.

| Tool | Route | Scope | Asks first (`destructiveHint`) |
|---|---|---|---|
| `send_proxied_request` | `POST /v1/proxied-request` | `core.traffic:manage` | yes |
| `send_proxied_request_batch` | `POST /v1/proxied-request/batch` | `core.traffic:manage` | yes |
| `get_proxied_request_job` | `GET /v1/proxied-request/job/:id` | `core.traffic:read` | no |
| `list_proxied_request_history` | `GET /v1/proxied-request/history` | `core.traffic:read` | no |
| `get_proxied_request_queue_status` | `GET /v1/proxied-request/status` | `core.traffic:read` | no |
| `list_held_flows` | `GET /v1/intercept/held` | `core.traffic:read` | no |
| `resolve_held_flow` | `POST /v1/intercept/resolve` | `core.traffic:manage` | yes |
| `get_intercept_armed` | `GET /v1/intercept/armed` | `core.traffic:read` | no |
| `set_intercept_armed` | `POST /v1/intercept/armed` | `core.traffic:manage` | yes |
| `install_apk_version` | `POST /v1/apps/install/:deviceId` | `core.apk:manage` | yes |
| `pull_apk_from_device` | `POST /v1/device/pull-apk/:deviceId` | `core.apk:manage` | yes |
| `get_apk_analysis_status` | `GET /v1/apps/analysis-status/:versionId` | `core.apk:read` | no |
| `list_recent_analysis_jobs` | `GET /v1/apps/analysis-jobs/recent` | `core.apk:read` | no |
| `cancel_apk_analysis_job` | `POST /v1/apps/analysis-jobs/:jobId/cancel` | `core.apk:manage` | no |
| `start_apk_ai_review` | `POST /v1/apps/analysis/:versionId/ai-review` | `core.apk:manage` | yes |
| `get_apk_diff_report` | `GET /v1/apps/diff/:versionId` | `core.apk:read` | no |
| `start_apk_diff` | `POST /v1/apps/diff/:versionId/run` | `core.apk:manage` | yes |
| `create_api_group` | `POST /v1/api-catalogue/groups` | `core.traffic:manage` | yes |
| `update_api_group` | `PUT /v1/api-catalogue/groups/:id` | `core.traffic:manage` | yes |
| `add_api_group_pattern` | `POST /v1/api-catalogue/groups/:id/patterns` | `core.traffic:manage` | yes |
| `remove_api_group_pattern` | `DELETE /v1/api-catalogue/groups/:id/patterns/:patternId` | `core.traffic:manage` | yes |
| `apply_api_group_patterns` | `POST /v1/api-catalogue/groups/:id/apply-patterns` | `core.traffic:manage` | yes |
| `assign_hostname_to_api_group` | `POST /v1/api-catalogue/groups/:id/assign-hostname` | `core.traffic:manage` | yes |
| `set_api_endpoint_group` | `PATCH /v1/api-catalogue/endpoints/:id` | `core.traffic:manage` | yes |
| `infer_api_endpoint_spec` | `POST /v1/api-catalogue/endpoints/:id/infer-spec` | `core.traffic:manage` | yes |
| `list_api_hostnames` | `GET /v1/api-catalogue/hostnames` | `core.traffic:read` | no |
| `list_api_endpoint_sessions` | `GET /v1/api-catalogue/endpoints/:id/sessions` | `core.traffic:read` | no |
| `get_device_ui_hierarchy` | `GET /v1/device/dom/:id` | `core.devices:read` | no |
| `find_ios_element` | `POST /v1/device/find-element/:id` | `core.devices:read` | no |
| `find_ios_elements` | `POST /v1/device/find-elements/:id` | `core.devices:read` | no |
| `get_wda_status` | `GET /v1/device/wda/status/:id` | `core.devices:read` | no |
| `list_ios_crash_reports` | `GET /v1/device/ios-crashes/:id` | `core.devices:read` | no |
| `get_ios_crash_report` | `GET /v1/device/ios-crash/:id` | `core.devices:read` | no |
| `list_ios_processes` | `GET /v1/device/ios-processes/:id` | `core.devices:read` | no |
| `get_ios_capture_status` | `GET /v1/device/ios-capture/:id` | `core.devices:read` | no |
| `enable_ios_capture` | `POST /v1/device/ios-capture/:id/enable` | `core.traffic:manage` | yes |
| `disable_ios_capture` | `POST /v1/device/ios-capture/:id/disable` | `core.traffic:manage` | yes |
| `open_ios_setup_app` | `POST /v1/device/ios-capture/:id/open` | `core.devices:manage` | yes |
| `save_traffic` | `POST /v1/traffic/saved` | `core.traffic:manage` | yes |
| `list_saved_traffic` | `GET /v1/traffic/saved` | `core.traffic:read` | no |
| `get_latest_saved_traffic` | `GET /v1/traffic/saved/latest` | `core.traffic:read` | no |
| `delete_saved_traffic` | `DELETE /v1/traffic/saved/:id` | `core.traffic:manage` | yes |
| `get_capture_status` | `GET /v1/capture/status/:deviceId` | `core.traffic:read` | no |
| `get_frida_status` | `GET /v1/frida/status/:deviceId` | `core.frida:read` | no |
| `get_websocket_messages` | `GET /v1/traffic/ws-messages/:trafficId` | `core.traffic:read` | no |

## WebSocket

Connect to `ws://localhost:3000/ws`. Messages use JSON with an `action` field.

All REST endpoints can be called over WebSocket using:
```json
{
  "action": "restapi",
  "id": "unique-request-id",
  "method": "GET",
  "path": "/v1/device/list",
  "body": {}
}
```

### Authentication

A browser connects with its session cookie (`darkride_sid`). Any other client sends an API key or an OAuth access token in the upgrade request:

```
Authorization: Bearer darkride_pat_…
```

On `/ws` the cookie is checked first, and the header is used only when there is no valid session. (Plain HTTP requests check it the other way round: a `darkride_pat_` or `oauth_at_` bearer header is checked first, and the cookie only when there is no such header.) A bad, revoked or expired token, or one whose owner is disabled, opens the socket and closes it at once with code `4001` and the reason (`Invalid API key`, `API key expired`, `API key owner is disabled`, or `Authentication required` for an OAuth token). Tokens are never read from the query string.

A token's effective scopes are the key's scopes intersected with its owner's current scopes. For an OAuth token the `mcp` scope stands for the owner's full scope set. `GET /v1/auth/me` returns them as `effectiveScopes`. A token caller gets `effectiveScopes` only, without the owner's `user.scopes`.

**Re-validation.** A token socket re-checks its token every 60 seconds. Revoking the key, letting it expire, or disabling its owner closes the socket with `4001` within one period. If the owner's scopes shrink, the socket's scopes shrink with them, channel subscriptions they no longer cover are dropped, and without `core.devices:read` the socket stops viewing every stream (its pointers and keys are released and it gets `device-stream-stopped`). Cookie sockets are not re-validated.

**Heartbeat.** The server pings every socket every 10 seconds. A socket that misses two pongs in a row is terminated, which releases any streams it was viewing. Browsers and the `ws` library answer pings on their own.

**Targets that declare no scope.** Every endpoint, WebSocket action, channel and tool can declare the scopes it needs. When it declares none:

- A browser session may use it.
- An API key or OAuth token may use it only when its effective scopes include `core.admin:*`. Otherwise HTTP answers `403 { "success": false, "error": "Insufficient scope" }` and the socket answers `{ "type": "error", "error": "Insufficient scope", "required": ["core.admin:*"], "missing": ["core.admin:*"] }`.
- The exceptions are listed, with reasons, in `backend/api/endpoint-scope-policy.ts`: sign-in and webhook endpoints, UI metadata any signed-in caller may read (`/v1/system/status`, `/v1/changelog`, `/v1/plugins/list`, `/v1/plugins/registry`, `/v1/tools`, which check each tool's own scope), and the subscribe and unsubscribe actions, which check each channel.

The rule covers registered endpoints and `restapi` calls, WebSocket actions, filtered channels and unfiltered broadcasts, routes a plugin adds with `ctx.routes`, plugin files under `/v1/files/:namespace/*`, and tools over `/v1/tools`, MCP and `darkride_api_get`. **A plugin endpoint or tool that declares no scope therefore needs `core.admin:*` for any token.** Plugins should declare `requires` on endpoints and `requiredScope` on tools.

User-created API keys cannot hold wildcard scopes, so in practice only an OAuth token belonging to an admin (or a key the server mints for its own AI assistant runs) reaches unscoped targets.

**Browser-session only.** These accept a browser session and refuse any token, whatever its scopes:

- the caller's own account: `/v1/profile`, `/v1/profile/password`, `/v1/profile/sessions*`, `/v1/profile/api-keys*`, `/v1/profile/oauth-grants*`
- OAuth authorization: `GET /oauth/authorize`, `GET /oauth/authorize/details` and `POST /oauth/authorize/consent`

**OAuth consent page.** Any app can register itself as an OAuth client (`POST /oauth/register`, as MCP clients do) and pick any name, so the consent page does not rely on that name. It reads `GET /oauth/authorize/details?client_id=…&redirect_uri=…`, which checks the `redirect_uri` against the client's registered ones (400 `invalid_client` or `invalid_redirect_uri` otherwise) and returns:

- `client_name`, with `client_name_verified: false`: the name the app chose, shown as unverified;
- `redirect_host` (host, plus the port when it is not the default) and `redirect_scheme`, parsed from that `redirect_uri`: where the authorization code goes if you click Allow. The consent POST checks the same `redirect_uri` the same way;
- `redirect_is_loopback`: `true` for `127.0.0.1`, `localhost` and `[::1]` on any port, which the page shows as "this computer";
- `registered_at`, and `approved_before` / `new_client`: whether **you** have clicked Allow before for this client sending access to this same destination (the same host and port, or for a loopback redirect the same loopback name on any port). Another user's approval, or an approval of another of the client's redirect URIs, does not count. When `new_client` is true the consent page warns that you have never approved this app sending access there, and says how long ago it registered itself.

An AI run acting for a user needs `core.admin:*` when a token starts it, because the run uses the owner's full scope set. The core paths check this explicitly: `ai:message`, `ai:claude-message` and `ai:yolo` on the socket, and `POST /v1/apps/analysis/:versionId/ai-review`. Plugin endpoints that use `ctx.ai.forRequest(req)` check it against the request's caller, and the endpoint answers 403. `ctx.ai.forUser()` and the agent factory also check the caller recorded for the current async chain, but code that has lost that record is not covered, which is why endpoints use `forRequest`. A plugin's own-identity runs (`ctx.ai.agent()`, bounded by its `aiScopes`) and runs the server starts itself (scheduled jobs, automatic analysis) are outside this rule.

**What a token socket without `core.admin:*` can do:**

- Actions: those that declare a scope (checked as for any socket), `restapi` (which runs the HTTP rules above), and the listed `__ws:subscribe`, `__ws:unsubscribe` and `livelog/unsubscribe`.
- Broadcasts: unsubscribed, it receives only `startup-progress`, `device-stream-started`, `device-stream-stopped`, `device-input-state`, `video-reset`, `video-config-change`, `time-sync`, `error`, `device-status`, `busy-timeout-warning` and `system:restarting`.
- Subscriptions: `__ws:subscribe` joins a channel only when the channel declares a scope the token holds. A refused channel is skipped without a reply. The traffic channels (`traffic-entry`, `traffic-request-started`, `ws-frame`, `ws-connection-closed`) need `core.traffic:read` for every socket, and the live log (`livelog/subscribe`) needs `core.settings:read`.

A test (`endpoint-scope-policy.test.ts`) fails when an in-tree endpoint or action declares no scope and is not on the list.

**Companion app key.** A phone remote-control app needs a key with `core.devices:read` (list devices, view a stream, `time-sync`) and `core.devices:manage` (input, stream quality). Nothing else is needed. A key with only these two scopes receives no traffic or log broadcasts and cannot subscribe to the traffic channels or the live log.

### Broadcast Messages

The server pushes these messages to connected clients. Token sockets receive only the subset listed under Authentication. The four traffic types are delivered only to sockets that subscribed with `core.traffic:read`.

| Type | Description |
|------|-------------|
| traffic-entry | New HTTP/WebSocket traffic captured |
| traffic-request-started | Request started (pending state) |
| ws-frame | WebSocket frame received/sent |
| ws-connection-closed | WebSocket connection closed |
| session-status | Automation session status update |
| session-log | Live automation log entry |
