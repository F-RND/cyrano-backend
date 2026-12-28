# Cyrano Backend

The server half of Cyrano, a conversation copilot for iPhone and Mac. The client transcribes and diarizes on-device; this Cloudflare Worker takes the resulting text, keeps the session, runs the analysis passes against an LLM, and pushes what it finds back to the client while the conversation is still happening.

Run your own so that your transcripts land on your Cloudflare account, your analysis runs on your API key, and the only server that ever sees your conversations is one you deployed.

- **Live extraction** — commitments, open asks, subtext, next-move suggestions, decisions, and whisper candidates from a rolling transcript window, in one batched call.
- **Sessions that survive the network** — WebSocket sessions backed by Durable Objects, with resume-from-sequence, presence, and end-of-session flush.
- **Your keys or the operator's** — clients can bring an Anthropic or OpenRouter key per session; a client key is never failed over onto the operator's.
- **Retention is the client's call** — `ephemeral`, `24h`, or `pinned`, narrowable mid-session, with redaction and purge.
- **Agents can read and write** — a scoped agent token lets an external assistant read session context and push notes back; an OAuth/MCP surface lets ChatGPT and Claude connect as connectors.
- **Fails closed** — billing, App Store, trials, price-testing, fallback providers, and content logging are all off until you deliberately configure them.

## How it works

```
Cyrano client ──WebSocket──▶ SessionDO ──▶ LLM (Anthropic Messages API)
  transcript segments          rolling window, batched extraction
  ◀── analysis.result ─────────┘

                              RegistryDO      users, tenants, entitlements,
                                              license and promo keys, usage
                              AccountInboxDO  per-account index and
                                              agent → user pings
```

Three Durable Object classes hold all state; there is no database to provision. `SessionDO` owns one conversation: it buffers transcript segments, windows them, runs the analysis passes (see [`schemas/`](schemas/) for the tool schemas the model is forced to call), meters usage, and streams results back. `RegistryDO` is the single-instance directory of who may connect and what they are entitled to. `AccountInboxDO` is one-per-account: a session index the client can list, and a standing inbox for proactive agent messages.

Stateless HTTP routes cover everything that does not need a live session: `/analyze` and `/ask` over a supplied transcript, `/dictation/polish`, `/context/refine`, and a `/health/llm` probe that spends one output token to verify a key.

A session is a conversation unless the client says otherwise. The `hello` may carry `occasion`: `"lecture.listening"` (the user is a student in the room) or `"lecture.teaching"` (the user is the instructor), and a `session.occasion` frame changes it mid-session; `/analyze` takes the same optional field. A lecture runs the batched pass with its role's prompt from [`src/analysis/lecture-prompts.json`](src/analysis/lecture-prompts.json) against the same tool schema, and never extracts subtext. A missing or unrecognised value means `"conversation"`, so older clients see no change.

A client can hide the running session from connected assistants: `live_hidden: true` in the `hello`, or a `session.live_visibility` frame (`session_id`, `hidden`) mid-session. While it is hidden, an agent key's context read answers with `live_hidden: true` and no transcript, extracted state or notes, and `cyrano_get_live_context` answers `active: false` with `reason: "live_hidden"`. Attachments the user sent to an assistant get through, and so does a question asked since the session was hidden, until it is answered or the session ends. Questions from before are not listed, answered or not, because the app packs an excerpt of the session into each one; showing the session lists them again. An assistant can still reply or file a note. `hidden: false` shows the whole session again, including the part that was hidden. An ended session can still be hidden, by the frame on a connection that was open when it ended, or by a `hello` (which is answered with `session_ended` as always), so a client that was offline when the session ended can catch up; it can't be shown again, and stays hidden until its copy is deleted. `hello.ack` repeats `live_hidden` only when the `hello` carried it, so a client can tell a server that knows the switch from one that doesn't. Past-session and tag reads are answered by the user's own devices, which follow their own copy of the switch, not the value stored here. This is about assistants only: the app's own credential still reads everything through `GET /session/:id/review`.

## Quick start

You need Node.js 22.19+, a Cloudflare account with Workers and Durable Objects, and an Anthropic API key.

```sh
git clone https://github.com/F-RND/cyrano-backend.git
cd cyrano-backend
npm ci
npm run typecheck && npm test      # runs offline, no API key needed

npx wrangler login
npx wrangler secret put AUTH_TOKEN  # any long random string; clients present it as a bearer token
npx wrangler secret put LLM_API_KEY # your Anthropic key
npm run deploy
```

Wrangler deploys to whichever account you logged in with and prints the Worker URL. Nothing in [`wrangler.jsonc`](wrangler.jsonc) is bound to a particular account, hostname, or billing catalog; CI runs a dry-run deploy against it on every push.

Then, in the Cyrano app, open Settings → Backend and enter the Worker URL and the `AUTH_TOKEN` you set. Start a session; the analysis panel should populate within the first window.

`GET /health` on the deployed URL returns `ok` without authentication if you want to check the deploy before touching the app.

## Local development

```sh
cp .dev.vars.example .dev.vars   # then fill in AUTH_TOKEN and LLM_API_KEY
npm run dev                      # wrangler dev, with local Durable Objects
npm run test:watch
```

`.dev.vars` is ignored by git, as are `.env*`, Wrangler state, and anything matching the generated-report patterns in [`.gitignore`](.gitignore). The test suite runs offline against mocked providers; no API key or Cloudflare account is needed to run it.

Layout:

| Path | What lives there |
| --- | --- |
| `src/index.ts` | Route table and request auth; forwards into the Durable Objects |
| `src/session-do.ts`, `src/registry-do.ts`, `src/account-inbox-do.ts` | The three Durable Object classes |
| `src/analysis/` | Windowing, the batched extraction pass and its lecture prompts, custom categories, whisper tiers, re-analysis, dictation polish |
| `src/llm/` | Provider client (Anthropic native + OpenAI-compatible), fallback leg, pricing and spend metering |
| `src/policy/` | The interruption-etiquette grammar and simulator that gates whisper delivery |
| `src/auth.ts`, `src/entitlement.ts`, `src/license.ts`, `src/promo.ts`, `src/trial.ts` | Identity, plans, and the key formats |
| `src/appstore*.ts` | Optional App Store billing for the hosted tier, off unless enabled |
| `src/chatgpt-mcp.ts` | OAuth 2.1 / PKCE authorization server and MCP resource for connector clients |
| `src/mcp/workflows.json` | The text of every MCP workflow, shared with the app's local catalog |
| `schemas/` | JSON schemas for every forced tool call the model makes |
| `test/` | Vitest unit and integration tests |

## Bring your own key

A client may send `llm_api_key` (with `llm_provider` `anthropic`, `openrouter` or `openai`, and an `llm_model` — required for the latter two; a request that omits it is refused with `llm_model_required` rather than run on a guessed model) in its session `hello`. That session then runs on the user's key and the user's provider; the operator's `LLM_API_KEY` is not touched, usage is counted but not priced, and the operator's fallback leg is never applied. The key is never written to session storage: it lives in the Durable Object's memory and in the WebSocket's attachment (which Cloudflare keeps only for the socket's lifetime, so it survives hibernation but not a disconnect), and is cleared on the next `hello` that omits it.

## Remote MCP connectors

`/mcp` is an OAuth-protected MCP server that ChatGPT, Claude (custom connectors) and other remote clients pair with from the app's Settings → Connections. With `context:read` it offers `cyrano_get_live_context` and `cyrano_workflow` over the session being relayed now, plus four reads of past sessions; `context:write` adds `cyrano_add_session_note` and `cyrano_send_reply`.

Past sessions are answered by the user's Mac over its standing account-inbox socket (origin-pull), through the same gates as the app's local MCP bridge. The Worker relays the answer and stores none of it. The index the Mac publishes (ids, titles, times and tag names, no transcript) is cached, so what can be answered from it still answers while the Mac is asleep, and a phone-only account still gets something useful:

| Tool | Answered by | When the Mac is away |
| --- | --- | --- |
| `cyrano_list_sessions` | the cached index; `tag` narrows it to one tag, by name or slug | the same list, with `device_online: false` |
| `cyrano_get_session` | the Mac | `device_unreachable`, unless the session has a stored free-cold copy |
| `cyrano_list_tags` | the Mac: name, slug, session count, last use, `course` details, `withheld` | rebuilt from the index's tag names and marked `source: "index"`, without `course` or `withheld` |
| `cyrano_tag_context` | the Mac: one rollup of up to 20 tagged sessions from the last 90 days | `device_unreachable` plus the index's tagged sessions, for the assistant to read one at a time with `cyrano_get_session` |

`cyrano_workflow` runs the guided workflows: `review`, `catch_me_up`, `to_requirements`, `follow_ups`, `prep` and `artifact`; the loops `watch_notes` and `listen`; and, for lectures, `study_guide`, `flashcards`, `quiz` and `lecture_recap`. A one-shot workflow runs over the live session, or, given a `tag`, over that tag's `cyrano_tag_context` rollup. When the Mac can't build the rollup, the directive says so and carries the same index fallback. The live context names a lecture's `occasion` (`lecture.listening` or `lecture.teaching`); a conversation's payload has no such key.

Every workflow's text lives in [`src/mcp/workflows.json`](src/mcp/workflows.json). This server renders from it, and the app's local MCP catalog carries the same strings under a test that compares them with this file. To change a workflow's wording, change the JSON first.

## Configuration reference

### Where values go

| Kind | Examples | Production | Local `npm run dev` |
| --- | --- | --- | --- |
| Secrets | `AUTH_TOKEN`, `LLM_API_KEY`, `TRIAL_SIGNING_PRIVATE_KEY`, any key named by a `*_KEY_ENV` variable | `npx wrangler secret put NAME` | `.dev.vars` |
| Variables | `LLM_MODEL`, `LLM_BASE_URL`, `FALLBACK_*`, feature flags | `vars` block in `wrangler.jsonc` | `.dev.vars` (overrides `vars`) |

Every value the Worker reads is a string. Boolean flags are opt-in only on the literal, case-sensitive string `"true"`. `.dev.vars.example` lists every variable with its optional groups commented out.

### Which providers the primary path accepts

`LLM_PROVIDER`, `LLM_API_KEY`, `LLM_BASE_URL`, and `LLM_MODEL` configure the primary analysis path. `LLM_PROVIDER` names the **wire protocol** the Worker speaks to `LLM_BASE_URL`, not a company:

| `LLM_PROVIDER` | Wire | `LLM_BASE_URL` examples |
| --- | --- | --- |
| `anthropic` (default) | native Anthropic Messages API (`POST {LLM_BASE_URL}/messages`) | `https://api.anthropic.com/v1`; any endpoint implementing the Messages API — a Cloudflare AI Gateway Anthropic route, a self-hosted proxy |
| `openrouter` (alias `openai`) | OpenAI-compatible Chat Completions (`POST {LLM_BASE_URL}/chat/completions`) | `https://api.openai.com/v1`; `https://openrouter.ai/api/v1`; any compatible server |

The tag never changes the URL: an operator choosing `openrouter` sets `LLM_BASE_URL` to the endpoint they mean. Running on OpenAI is therefore four settings:

```jsonc
// wrangler.jsonc → "vars"
"LLM_PROVIDER": "openrouter",            // or "openai" — same thing
"LLM_BASE_URL": "https://api.openai.com/v1",
"LLM_MODEL": "gpt-5.6-luna",
```

```sh
npx wrangler secret put LLM_API_KEY      # the OpenAI key
```

Cost reporting resolves the billing account from the base URL's host, so an `openrouter`-wire primary pointed at `api.openai.com` prices on the OpenAI rate card without further configuration. The same tag vocabulary applies to the optional groups below (`FALLBACK_PROVIDER`, `HOSTED_PAID_PROVIDER`, price-test targets). Cyrano clients may also bring their own key per session (`hello.llm_api_key` with `llm_provider` `"anthropic"`, `"openrouter"` or `"openai"` — the client names a destination, and the server owns the base URL for each: `openrouter.ai`, `api.openai.com`, and for an Anthropic key `LLM_BASE_URL` while the primary speaks Anthropic — so a gateway deployment routes client keys through the gateway too — or `api.anthropic.com` once the primary is on the other wire); a client key is never failed over onto the operator's key.

### Primary path

| Name | Kind | Default | Notes |
| --- | --- | --- | --- |
| `AUTH_TOKEN` | secret | — | Required. Bearer token for clients and admin routes. |
| `LLM_PROVIDER` | var | `anthropic` | Wire for the primary path: `anthropic` or `openrouter` (`openai` accepted as an alias). Unknown values fall back to `anthropic`. |
| `LLM_API_KEY` | secret | — | Required. Key for the primary path, at whichever provider `LLM_PROVIDER` names. |
| `LLM_BASE_URL` | var | `https://api.anthropic.com/v1` | `/v1` root of the primary provider. Never redirected by `LLM_PROVIDER`. |
| `LLM_MODEL` | var | `claude-sonnet-5` | Model for operator and self-host sessions. |
| `TRANSCRIPT_CONTENT_LOGGING` | var | `false` | Keep `false`; `true` permits transcript-derived text in logs and exceptions. |

### Fallback leg (optional, off by default)

A second provider tried exactly once after the primary fails in a retryable way. Never used for client-supplied keys. Inert unless `FALLBACK_PROVIDER` names a provider *and* the key it points at is non-empty.

| Name | Kind | Default | Notes |
| --- | --- | --- | --- |
| `FALLBACK_PROVIDER` | var | `""` | `anthropic`, `openrouter` or `openai`. Anything else disables the feature. |
| `FALLBACK_KEY_ENV` | var | — | Required. The *name* of the secret holding the fallback key (for example `OPENROUTER_API_KEY`), never the key itself. |
| `FALLBACK_MODEL` | var | — | Required. Model on the fallback provider. |
| `FALLBACK_BASE_URL` | var | the tag's public root — `openrouter.ai` for `openrouter`, `api.openai.com` for `openai`; none for `anthropic` | `/v1` root. Required for `anthropic`. |
| `FALLBACK_TIMEOUT_MS` | var | `15000` | Budget for the fallback attempt alone. |
| `FALLBACK_RATE_USD_PER_M` | var | — | Flat USD per 1M tokens for cost reporting when the fallback model is not on the rate table (`GET /costs/rates`). A listed model keeps its listed rate. |

### Hosted paid tier (optional)

Only meaningful when sessions have an owning user (an App Store subscription or a promo key). Self-host deployments that set none of these run unchanged.

| Name | Kind | Default | Notes |
| --- | --- | --- | --- |
| `HOSTED_PAID_MODEL` | var | — | Model for owned (paid) sessions; unset falls back to `LLM_MODEL`. |
| `HOSTED_PAID_PROVIDER` | var | — | Unset: owned sessions run the paid model on the **primary** leg (`LLM_PROVIDER`'s wire at `LLM_BASE_URL`). `anthropic`, `openrouter` or `openai`: owned sessions speak that wire at `HOSTED_PAID_BASE_URL`, even after the primary moves elsewhere. |
| `HOSTED_PAID_BASE_URL` | var | the tag's public root — `api.openai.com` for `openai`, `openrouter.ai` for `openrouter`; for `anthropic`, `LLM_BASE_URL` while the primary is Anthropic, else `api.anthropic.com` | `/v1` root for the paid provider. |
| `HOSTED_PAID_KEY_ENV` | var | `LLM_API_KEY` | Name of the secret holding the paid-provider key. Name one whenever the paid host is not the primary's. |
| `TRIAL_SIGNING_PRIVATE_KEY` | secret | — | Base64 PKCS8 Ed25519 key for signing trial tokens; unset disables `/trial/*`. |
| `PLAN_REVENUE_USD_PER_MONTH` | var | list prices | JSON `{plan: usd}` for the `/costs` report only; nothing bills on it. |

### Token-less routes (optional, off by default)

| Name | Kind | Default | Notes |
| --- | --- | --- | --- |
| `APP_STORE_ENABLED` | var | `false` | Enables `/appstore/*`. Still rejects everything until both values below are set. |
| `APPLE_BUNDLE_IDS` | var | — | Comma-separated bundle identifiers allowed to link. |
| `APPLE_ENVIRONMENT` | var | — | Exact accepted environment, normally `Production` or `Sandbox`. |
| `FREE_COLD_ENROLLMENT_ENABLED` | var | `false` | Enables token-less `/free-cold/enroll`. |

### Bug-report notification (optional, off by default)

`POST /bug-report` (the in-app Settings → Report a Bug form) always stores the report in the operator queue read by `GET /bug-reports`. Unset, nothing announces a new report. Set, every accepted report is also relayed as a JSON POST (`{ kind: "bug-report", source: "app", id, created_at, category, description, email?, diagnostics? }`) after it is stored, off the request's critical path — the reporter's submit succeeds whether or not the relay does.

| Name | Kind | Default | Notes |
| --- | --- | --- | --- |
| `BUG_REPORT_NOTIFY_URL` | var | — | `https://` URL that receives the relay. Plain `http://` is refused. |
| `BUG_REPORT_NOTIFY_TOKEN` | secret | — | Sent as `Authorization: Bearer …` so the receiver can refuse anyone else. |

### Terms of Use acceptances

The apps open on a click-through Terms of Use gate. When a user agrees, the app sends `POST /terms/accept` (token-less, like `/bug-report`) with a random per-install id, the revision accepted, the device's acceptance time, platform, channel (`app_store`, `mac_app_store` or `developer_id`) and app version; the Developer ID Mac build adds its hardware fingerprint, stored only as the same SHA-256 the trial record is keyed by. A platform or channel the server does not recognise is stored as `other` rather than refused (the app treats a 400 as final, so refusing would lose the acceptance); only a malformed install id or revision is refused. The first acceptance of a revision per install is kept and never overwritten, and that holds under concurrent retries: the existence check, the counters and the write share one storage transaction. No configuration.

What is held: `install_id`, `terms_version`, `accepted_at_ms` (device clock, dropped when implausible), `received_at_ms`, `platform`, `channel`, `app_version`, `debug`, `fingerprint_hash`. No IP address: the connecting IP is reduced to its network prefix (IPv4 /24, IPv6 /48) and hashed into a daily rate-limit bucket only. Retention is indefinite by design, since the record is the evidence the terms rest on; nothing expires it until the operator deletes it.

Limits: a raw body over 4,000 bytes is refused with 413 (by the Worker on the declared `Content-Length`, and again by the registry on what arrives); 200 new acceptances per network prefix per UTC day and 20,000 across all clients per UTC day, past which the answer is 429 and the app retries at its next launch. Reaching the daily ceiling logs one `terms_daily_ceiling_reached` line.

Operator read: `GET /terms-acceptances` lists newest first, up to `?limit=` (default 200, max 1000), through a receipt-time index (`terms-t:`), so it never scans every record; `total` is the number of rows returned, not a count of everything held. `?install_id=<uuid>` lists one install's acceptances; `?fingerprint_hash=<sha256>` finds a Developer ID Mac's through its index (`terms-fp:`, one entry per install and revision, so a reinstalled machine shows every install it has had); `?debug=true|false` narrows any of these. On the unfiltered read the debug filter pages the time index backwards until `limit` matching rows are found or five `limit`-sized slices have been read, so a burst of recent debug rows does not hide the production ones behind it. Paging: when the unfiltered read (with or without `?debug=`) stops while more of the index may remain, the body carries `next_before`, an opaque cursor (the time-index key of the last row returned); pass it back as `?before=<cursor>` to get the next page, and keep going until a response omits it. The pages add up to exactly one bigger read, with no row repeated or skipped. A malformed cursor, or one sent with `?install_id=` or `?fingerprint_hash=` (which do not page), is a 400. Operator erasure: `DELETE /terms-acceptances?install_id=<uuid>` removes that install's records and their index entries in one transaction and returns `{ ok, deleted }`; it exists for smoke-test rows, junk, and erasure requests the operator has approved.

### Shadow price testing (optional, off by default)

Fans each hosted analysis window out to additional providers on the operator's keys for measurement. Adds egress and spend; leave disabled unless deliberately evaluating providers with synthetic data.

| Name | Kind | Default | Notes |
| --- | --- | --- | --- |
| `PRICE_TEST_ENABLED` | var | `false` | Literal `true` enables. Never runs on client-key sessions. |
| `PRICE_TEST_SAMPLE_RATE` | var | `1` | Fraction of windows to shadow, `0`–`1`. |
| `PRICE_TEST_TARGETS` | var | `[]` | JSON array of `{ label, provider, baseUrl, model, keyEnv, inputPerM, outputPerM }`. |

### Cost per session (always on, operator-only to read)

Every LLM call a session makes on the operator's key is priced (`src/llm/pricing.ts`) and accumulated with the session by provider, model and pass — the forced tool that produced it (`extract_analysis`, `extract_custom_categories`, `generate_whisper`, the pull-mode fallbacks). Nothing is collected from the client for this; a row carries ids, timing, transcript *size* (segments and words, never text) and money. Calls on a client-supplied key count as `byok_calls` at zero dollars.

| Surface | What it gives you |
| --- | --- |
| `GET /session/:id/cost` | One session's row, live (measured to now) or final. |
| `GET /costs/sessions?limit=50&user_id=` | The most recent ended sessions, newest first, plus `totals` and a `by_model` rollup with `usd_per_minute` and `usd_per_1k_words` per model. The registry keeps the last 500 rows. |
| `GET /costs/rates` | The rate table: every listed provider+model with USD per 1M tokens, its basis (`exact` = the vendor's published list price; `configured` = a maintained number such as OpenRouter's default-route listing) and citation, plus the estimate anything unlisted prices at. |
| `SESSION_COST {json}` log line | The same row, once per session, at session end (`wrangler tail --format json`, or Logpush). |
| `LLM_COST_REQUEST {json}` log line | One per LLM-bearing stateless request (`/analyze`, `/ask`, `/context/refine`, `/dictation/polish`, `/health/llm`): route, models, tokens, micro-dollars. No content. |

A model with no listed rate is never priced at $0: it is priced at the defensive Sonnet-class estimate, marked `basis: "estimated"`, and named in the row's `unpriced_models` with its micro-dollars reported under `estimated_micros` rather than `priced_micros`. Add the model to `OPENROUTER_LISTINGS` in `src/llm/pricing.ts` (id exactly as the provider spells it, numbers off the provider's price list, with the fetch date) to make it real.

To measure a candidate model, no code change is needed: point the hosted leg at it (`HOSTED_PAID_PROVIDER`, `HOSTED_PAID_BASE_URL`, `HOSTED_PAID_MODEL`, `HOSTED_PAID_KEY_ENV` for owned sessions; or `LLM_PROVIDER`, `LLM_BASE_URL`, `LLM_MODEL` for operator sessions), run a session, then read `GET /session/:id/cost` while it is live or `GET /costs/sessions` after it ends. `configured_model` on each row says which model that session was pointed at, and `models` says what actually served it (which differs only on a failover).

## What stays off until you turn it on

Every optional integration either returns 503 or is skipped entirely when its configuration is absent, and the checked-in `wrangler.jsonc` sets each flag to its off value explicitly so the dry-run bindings table shows the posture:

- Transcript-derived content in logs and exception strings (`TRANSCRIPT_CONTENT_LOGGING`)
- The fallback provider leg (`FALLBACK_PROVIDER`)
- Shadow price testing across additional providers (`PRICE_TEST_ENABLED`)
- App Store link and notification routes (`APP_STORE_ENABLED`, plus `APPLE_BUNDLE_IDS` and `APPLE_ENVIRONMENT`)
- Token-less free-tier enrollment (`FREE_COLD_ENROLLMENT_ENABLED`)
- The bug-report relay (`BUG_REPORT_NOTIFY_URL`)
- Trials and the hosted paid model (their secrets)
- Cloudflare observability (`observability.enabled`)

Flags are opt-in only on the literal string `"true"`; a missing, empty, or differently-cased value leaves the route unavailable. Read the data-flow notes in the section below before enabling anything that adds a provider or a public route.

## Data and trust boundaries

- Transcript segments travel over TLS to the operator-controlled Worker.
- Session data is stored in Durable Objects according to the client-selected retention mode.
- Analysis windows are sent to the configured LLM provider under the operator's or user's provider account.
- A user-supplied provider key passes through the Worker and can be serialized in the active WebSocket attachment for that connection; users must trust the operator and deployed code.
- `TRANSCRIPT_CONTENT_LOGGING=true` deliberately enables transcript-derived diagnostics. Leave it unset or `false` for real sessions.
- Rotating `AUTH_TOKEN` blocks new authentication and reconnects; an already-open WebSocket can remain active until disconnected.

See [SECURITY.md](SECURITY.md) before exposing a deployment to the internet.

## Scope

This is a Cloudflare-specific Worker, not a portable server image; Durable Objects are load-bearing. The clients (Apple, Linux), the hosted service's own configuration, and the model-evaluation harness live elsewhere. The package is marked `private` in `package.json` only to prevent accidental npm publication.

## Contributing and security

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a PR; changes to auth, retention, redaction, egress, schemas, or Durable Object migrations need tests and a security-minded review. Report vulnerabilities privately through GitHub's advisory flow as described in [SECURITY.md](SECURITY.md) — never with real transcripts, keys, or customer data in the report.

## License

Apache License 2.0. Preserve the [LICENSE](LICENSE), copyright notices, and [NOTICE](NOTICE) when redistributing; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for dependency licenses. The license covers the source; it does not grant rights to the Cyrano name or branding beyond customary attribution, nor access to any hosted service.
