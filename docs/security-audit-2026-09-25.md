# MailPiston security and resilience audit — 2026-09-25

> **Updated 2026-12-28.** The residual risks below were revisited; each now says
> where it stands. Two new findings from that pass are listed first.

## Found and fixed on 2026-12-28

1. **Inbound mail could be signed by the wrong workspace.** A delivery was
   accepted if it matched any workspace's webhook key, and owners choose their
   own keys, so one workspace could forge mail into another. The signature is now
   checked again against the workspace that owns the recipient. Not exploitable
   while there was a single workspace, which there was.
2. **Recipient, binding, and webhook-secret queries were not scoped.** They
   relied on callers having checked the endpoint first, and the recipient routes
   take their id from the URL. Every query now filters through the workspace's
   own endpoints, and `server/test/database.test.ts` proves it on real Postgres.
3. **Duplicate deliveries were reported as failures.** The database library wraps
   errors, so the uniqueness check never matched and a re-delivered message
   returned 503 instead of "already stored".
4. **A domain name could be claimed twice.** Inbound routing now prefers the
   workspace that verified it.
5. **Smaller:** dashboard writes check `Origin`; pages send a content security
   policy; malformed and recently refused API keys no longer reach the database;
   the health check reuses its answer for ten seconds; adding, verifying and
   removing inboxes, and connecting addresses, are now in the audit log.

## Outcome

The abuse path that exhausted the provider quota is now bounded at several independent layers. A repeated inbound delivery collapses through idempotency; a personal-forward target, workspace, API caller, and reply-relay token each have separate ceilings; and outbound accounting charges provider-billable recipients rather than HTTP requests. The controls fail closed on paths that spend money or send data.

The test suite covers the highest-risk cases: concurrent replay, oversized bodies with and without `Content-Length`, recipient-weighted quotas, lost webhook schedules, abandoned delivery leases, unbounded response streams, open redirects, and concurrency ceilings.

## Expected personal-inbox flow

One customer message produces one inbound MailPiston row and one constructed notification to each verified personal recipient. The notification is not persisted as another thread message.

| Field | Expected value |
| --- | --- |
| SMTP `To` | The verified personal mailbox |
| Visible `From` | The managed app address, with the customer name as a label |
| `Reply-To` | `reply+<opaque token>@<selected managed domain>` |
| Body context | Clearly labelled original sender and “Received by MailPiston at” managed address |

The selected relay domain may be the same domain as the managed address. The actual `To` and `Reply-To` addresses must not be the same: the former is personal; the latter is a unique, expiring relay capability. Replies received at the relay address are verified against the personal recipient, deduplicated, rate-limited per token, reconstructed without the personal mail headers, and sent to the latest inbound customer address as the managed app address.

## Controls implemented

### Quota and amplification controls

- Database-backed fixed-window limits use row locks and atomic increments.
- Unknown rate-limit buckets default to fail-closed.
- Send and reply quotas count unique `To`, `Cc`, and `Bcc` recipients.
- A message can address at most 50 unique recipients.
- Email-group membership is capped at 25 recipients.
- Default workspace ceilings are 240 total outbound recipients/day, 150 personal forwards/day, and 30 personal forwards/hour to one target.
- A reply-relay token can issue at most 10 distinct customer-facing replies/day by default.
- Authentication endpoints have explicit sign-in and sign-up throttles.
- The Better Auth 1.7.3+ account-schema cleanup is included as migration 0011; `issuer` no longer blocks new OAuth account rows.

### Replay and duplicate-send controls

- Inbound provider delivery retains its existing unique fingerprint.
- Relay replies now claim a fixed-size fingerprint before sending; simultaneous provider retries collapse to one reply.
- API send and reply routes accept `Idempotency-Key`; reuse with the same payload is rejected as an ambiguous replay, while reuse with a different payload is rejected as a key conflict.
- Idempotency state is pruned after seven days.

This is a safety-first idempotency contract: MailPiston does not replay a cached success body. A caller that loses the response receives `409` on retry and should reconcile from the mailbox rather than issue a new send blindly.

### Resource-exhaustion controls

- API request bodies are capped at 2.5 MB by default.
- Provider ingress bodies are capped at 25 MB by default.
- Limits are enforced while streaming, so missing or false `Content-Length` values do not bypass them.
- Webhook error responses are read to at most 16 KB and the remaining stream is cancelled.
- Personal-forward and webhook fan-out use bounded concurrency.
- Cross-tenant recovery, retention, and reconciliation sweeps use bounded concurrency.
- Old rate-limit rows are pruned after two days.

### Retry and self-healing controls

- Webhook retries retain capped exponential backoff with jitter and a finite attempt count.
- Delivery claims use leases, preventing concurrent scheduled/manual attempts from delivering the same row.
- A two-minute recovery sweep finds due pending rows and expired delivery leases, covering a crash between database persistence and scheduler submission.
- Recovery isolates failures so one tenant or destination cannot block the rest.
- Inngest unauthenticated sync is disabled in production, and production refuses to boot without its event and signing keys.

### HTTP and browser controls

- Provider signatures are verified before parsing or rate-limit spend.
- Webhook redirects remain disabled.
- Webhook destinations reject credentials, non-HTTPS URLs, and private/reserved IPv4 and IPv6 answers at configuration and delivery time.
- Sign-in return URLs are restricted to internal paths.
- Responses set HSTS, frame denial, MIME sniffing protection, a strict referrer policy, and a restrictive permissions policy.

## Residual risks and launch gates

### High priority

1. **Transitive dependency advisories. Mostly closed 2026-12-28.** 161
   advisories (6 critical) are down to 2: zod 3 inside Inngest, which parses only
   Inngest's own signed payloads, and an old esbuild inside development tooling.
   The Security workflow fails on any new high or critical one.

2. **Webhook DNS time-of-check/time-of-use. Closed 2026-12-28.** The socket now
   dials the address that was checked (`webhooks/safe-fetch.ts`), with TLS still
   verified against the hostname.

3. **Personal-forward durability. Closed 2026-12-28.** Each copy is a leased
   delivery row with the webhook retry schedule and recovery sweep. A provider
   re-delivery also finishes a fan-out that a crash interrupted. Delivery is at
   least once: a crash in the instant after the provider accepts can send the
   operator a second copy.

### Medium priority

4. **Monthly quota race. Accepted.** Concurrent sends can pass the same
   remaining-capacity check, overshooting by at most the number in flight. The
   daily budget is atomic and bounds it.

5. **Ambiguous provider acceptance. Now visible.** A crash after the provider
   accepts a message can leave it `queued`. It is not retried, since that could
   send a customer the same mail twice; the Overview lists it for a person to
   check.

6. **Distributed auth abuse. Accepted.** Production has no password login, only
   GitHub, so there is nothing to guess. Better Auth's throttle stays per
   instance.

7. **Unauthenticated API-key guessing. Reduced.** Keys are 192 random bits, so
   the concern is load, not discovery. Malformed keys are refused without a query
   and a refused key is remembered for a minute. A flood of well-formed invented
   keys still needs a rate rule in the Vercel Firewall.

8. **Email-group cap race. Closed 2026-12-28.** Counted and inserted under a lock.

## Operational recommendations

- Set the daily limits below the provider's real account allowance. The Overview
  warns at 50%, 75%, and 90%.
- The Overview also lists refused inbox replies, forwards and webhooks that gave
  up, overdue retries, and sends that were never confirmed. Nothing is emailed.
- Rotate a compromised relay by revoking its row; tokens already expire after the configured TTL.
- Require callers to generate a fresh `Idempotency-Key` for each intentional send/reply and retain it until the result has been reconciled.
- Keep endpoint secrets and per-domain provider webhook keys encrypted at rest and rotate `SECRET_ENCRYPTION_KEY` only through the supported previous-key migration that re-encrypts existing values.
- Re-run `bun audit --production`, the full test suite, lint, type checking, boundary checks, and the production build before deployment.
