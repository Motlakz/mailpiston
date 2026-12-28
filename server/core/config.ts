import 'server-only';
import { z } from 'zod';

/**
 * The single place `process.env` is read (roadmap Phase 1.1).
 *
 * Parsing happens once at module load and throws on a missing or malformed
 * variable, so a misconfigured deployment fails at boot rather than on the
 * first inbound email. Nothing else in the codebase may touch `process.env`;
 * the provider-boundary and env-access CI greps enforce that.
 */
const booleanish = z
  .union([z.boolean(), z.string()])
  .transform((value) =>
    typeof value === 'boolean' ? value : ['1', 'true', 'yes', 'on'].includes(value.toLowerCase()),
  );

const csv = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean),
  );

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  /** Public origin of this deployment, used to build ingress and OAuth URLs. */
  APP_URL: z.url(),

  // --- Database -------------------------------------------------------------
  /** Neon connection string. Used by both the pooled and HTTP clients. */
  DATABASE_URL: z.string().min(1),

  // --- Auth (single operator) ----------------------------------------------
  BETTER_AUTH_SECRET: z.string().min(32),
  /**
   * Optional in the schema so a local checkout can run without registering an
   * OAuth app, and mandatory in production below — where it is the only way in.
   */
  GITHUB_CLIENT_ID: z.string().min(1).optional(),
  GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
  /** Comma-separated allow-list. Anyone outside it cannot hold a session. */
  ALLOWED_OPERATOR_EMAILS: csv.pipe(z.array(z.email()).min(1)),
  /**
   * Email-and-password sign-in, for local development only.
   *
   * GitHub OAuth needs a registered callback URL, which makes a throwaway
   * checkout, a colleague's machine, or an offline train journey more work
   * than it should be. This trades that for a password on the one allow-listed
   * address — and it is refused outright in production below, because a
   * password login on a deployment whose entire authorisation model is "an
   * allow-listed GitHub account" is a second, weaker front door.
   *
   * The allow-list still applies: sign-up runs through the same
   * `isOperatorEmail` hook, so this lets you in as *you*, not as anyone.
   */
  DEV_EMAIL_LOGIN: booleanish.default(false),

  // --- Mail provider --------------------------------------------------------
  MAIL_PROVIDER: z.enum(['forward-email', 'mock']).default('forward-email'),
  FORWARD_EMAIL_API_TOKEN: z.string().min(1).optional(),
  FORWARD_EMAIL_API_URL: z.url().default('https://api.forwardemail.net'),
  /** Shared key Forward Email signs inbound webhook bodies with. */
  FORWARD_EMAIL_WEBHOOK_KEY: z.string().min(1).optional(),
  FORWARD_EMAIL_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  /**
   * The monthly send allowance advertised on the plan.
   *
   * Carried as configuration because the API reports the *daily* pair only.
   * Deriving a month from a day produces a confident number that is wrong, so
   * an unset value shows as unknown rather than as a guess.
   */
  FORWARD_EMAIL_MONTHLY_ALLOWANCE: z.coerce.number().int().positive().optional(),
  /** Safety ceilings across every billable provider send, including forwarding. */
  OUTBOUND_DAILY_SEND_LIMIT: z.coerce.number().int().positive().default(240),
  PERSONAL_FORWARD_DAILY_LIMIT: z.coerce.number().int().positive().default(150),
  PERSONAL_FORWARD_TARGET_HOURLY_LIMIT: z.coerce.number().int().positive().default(30),

  // --- Public HTTP boundaries ----------------------------------------------
  /** Hard byte ceilings; stream readers enforce these even without Content-Length. */
  API_MAX_BODY_BYTES: z.coerce.number().int().positive().max(10_000_000).default(2_500_000),
  PROVIDER_MAX_BODY_BYTES: z.coerce.number().int().positive().max(50_000_000).default(25_000_000),
  WEBHOOK_MAX_RESPONSE_BYTES: z.coerce.number().int().positive().max(1_000_000).default(16_384),

  // --- Crypto ---------------------------------------------------------------
  /** 32-byte key, base64 or hex, for endpoint-secret encryption at rest. */
  SECRET_ENCRYPTION_KEY: z.string().min(32),

  // --- Storage --------------------------------------------------------------
  /**
   * All four together select the R2 driver. Absent, development falls back to
   * the filesystem driver and production refuses to start the first time
   * something needs to store bytes.
   */
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().optional(),
  /** Development-only object root. Git-ignored. */
  LOCAL_STORAGE_DIR: z.string().default('.mailpiston-storage'),
  /**
   * Raw MIME is the single best debugging artifact and it is large. Toggleable
   * from day one so the bill is a decision rather than a discovery.
   */
  STORE_RAW_MIME: booleanish.default(false),

  // --- Private reply relay (Phase 6) ---------------------------------------
  /**
   * How long a relay address stays usable. Unbounded tokens are a standing
   * invitation: the address is public the moment a notification is delivered.
   */
  RELAY_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  /** Maximum distinct customer-facing replies a single relay token can send per day. */
  RELAY_TOKEN_DAILY_REPLY_LIMIT: z.coerce.number().int().positive().max(1_000).default(10),

  // --- Webhook endpoints (Phase 7) -----------------------------------------
  /**
   * How long a downstream endpoint has to answer the first attempt.
   *
   * Short on purpose: that attempt runs inside the provider's inbound request,
   * so a slow customer application must not push our own ingress towards the
   * platform timeout. Anything that misses it becomes a `pending` delivery and
   * is retried out of band.
   */
  WEBHOOK_TIMEOUT_MS: z.coerce.number().int().positive().default(8_000),
  /**
   * The replay window receivers are told to enforce, in seconds. Published by
   * the SDK and the docs from here so both halves of the contract agree on one
   * number.
   */
  WEBHOOK_REPLAY_WINDOW_SECONDS: z.coerce.number().int().positive().default(300),
  /**
   * Development escape hatch for `http://localhost` receivers.
   *
   * Off by default and refused in production: the SSRF guard exists to stop a
   * configured URL reaching the deployment's own network, and a flag that
   * disabled it in production would be the entire vulnerability.
   */
  WEBHOOK_ALLOW_INSECURE_TARGETS: booleanish.default(false),

  // --- Retry engine (Phase 8) ----------------------------------------------
  /**
   * Inngest owns the *timing* of retries; Neon stays the source of truth for
   * their state (plan §15).
   *
   * Both keys are optional here so the Inngest dev server — which needs
   * neither — works out of the box, and mandatory in production below. A
   * deployment whose retry engine silently does nothing is worse than one that
   * refuses to start: failed deliveries would accumulate as `pending` rows that
   * nothing ever picks up, and the symptom is "the webhook just never fired".
   */
  INNGEST_EVENT_KEY: z.string().min(1).optional(),
  INNGEST_SIGNING_KEY: z.string().min(1).optional(),

  // --- Retention (Phase 11) -------------------------------------------------
  /**
   * How long stored bytes live, in days. Unset means forever.
   *
   * Unset is the default deliberately: the safe failure for a mail archive is
   * keeping too much, and an operator who has not decided a retention policy
   * has not consented to one either. Raw MIME is the larger of the two and the
   * one worth pruning first — it is a debugging artifact, and the parsed
   * message stays in Postgres regardless.
   *
   * Metadata is never pruned. "This message had a 4 MB PDF called invoice.pdf,
   * and we deleted it on the 3rd" is a complete answer; a message that appears
   * never to have had an attachment is not.
   */
  RETENTION_RAW_MIME_DAYS: z.coerce.number().int().positive().optional(),
  RETENTION_ATTACHMENT_DAYS: z.coerce.number().int().positive().optional(),

  // --- Secret rotation (Phase 11) ------------------------------------------
  /**
   * The key that was current before the last rotation.
   *
   * Set it during a rotation and `decryptSecret` falls back to it, so every
   * ciphertext written under the old key keeps working while the re-encryption
   * pass runs. Remove it afterwards — a retired key that stays configured is a
   * second live key.
   */
  SECRET_ENCRYPTION_KEY_PREVIOUS: z.string().min(32).optional(),
});

export type Env = z.infer<typeof envSchema>;

/**
 * A variable written but left blank means "not set".
 *
 * `.env.example` lists every optional variable with an empty value, which is
 * how you document that something exists without supplying it — and copying
 * that file is the first thing anyone does. Without this, `FOO=` parses as a
 * present-but-invalid empty string, so an optional setting becomes a boot
 * failure and the message points at a variable the operator deliberately left
 * alone.
 *
 * Blanking before parsing also makes a required variable fail as "missing"
 * rather than as "too short", which is the more useful sentence to read.
 */
export function withoutBlanks(
  source: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(source).map(([key, value]) =>
      typeof value === 'string' && value.trim() === ''
        ? [key, undefined]
        : [key, value],
    ),
  );
}

function loadEnv(): Env {
  const parsed = envSchema.safeParse(withoutBlanks(process.env));

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');

    throw new Error(`Invalid environment configuration:\n${issues}`);
  }

  // The mock provider accepts any inbound webhook without a signature, because
  // it has no key to check one against. That is correct for development and a
  // wide-open ingress anywhere else, so it is refused outright rather than
  // documented as a footgun.
  if (
    parsed.data.MAIL_PROVIDER === 'mock' &&
    parsed.data.NODE_ENV === 'production'
  ) {
    throw new Error(
      'MAIL_PROVIDER=mock cannot be used in production: it accepts unsigned ' +
        'inbound webhooks. Set MAIL_PROVIDER=forward-email.',
    );
  }

  if (parsed.data.DEV_EMAIL_LOGIN && parsed.data.NODE_ENV === 'production') {
    throw new Error(
      'DEV_EMAIL_LOGIN cannot be used in production: it opens a password ' +
        'login beside the GitHub allow-list, which is the weaker of the two ' +
        'and the one an attacker would pick.',
    );
  }

  const githubConfigured = Boolean(
    parsed.data.GITHUB_CLIENT_ID && parsed.data.GITHUB_CLIENT_SECRET,
  );

  if (parsed.data.NODE_ENV === 'production' && !githubConfigured) {
    throw new Error(
      'Production requires GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET: they ' +
        'are the only sign-in method available there.',
    );
  }

  // A deployment with neither is one nobody can sign in to, and the symptom is
  // a sign-in page whose only button does nothing.
  if (!githubConfigured && !parsed.data.DEV_EMAIL_LOGIN) {
    throw new Error(
      'No sign-in method is configured. Set GITHUB_CLIENT_ID and ' +
        'GITHUB_CLIENT_SECRET, or set DEV_EMAIL_LOGIN=true for local ' +
        'email-and-password sign-in.',
    );
  }

  if (
    parsed.data.WEBHOOK_ALLOW_INSECURE_TARGETS &&
    parsed.data.NODE_ENV === 'production'
  ) {
    throw new Error(
      'WEBHOOK_ALLOW_INSECURE_TARGETS cannot be used in production: it lets a ' +
        'configured endpoint URL reach loopback and private addresses.',
    );
  }

  if (parsed.data.NODE_ENV === 'production') {
    const missing = (
      ['INNGEST_EVENT_KEY', 'INNGEST_SIGNING_KEY'] as const
    ).filter((key) => !parsed.data[key]);

    if (missing.length > 0) {
      throw new Error(
        `Production requires ${missing.join(', ')}: without them webhook ` +
          'deliveries that fail are never retried, and the only symptom is a ' +
          'delivery that never arrives.',
      );
    }
  }

  // The API token is optional in the schema so `mock` can run with no Forward
  // Email account, but it is mandatory once the real provider is selected.
  // The webhook key is only an optional fallback: per-domain keys live in the
  // database and the verifier safely rejects every request when no key exists.
  if (parsed.data.MAIL_PROVIDER === 'forward-email') {
    const missing = (['FORWARD_EMAIL_API_TOKEN'] as const).filter(
      (key) => !parsed.data[key],
    );

    if (missing.length > 0) {
      throw new Error(
        `MAIL_PROVIDER=forward-email requires: ${missing.join(', ')}`,
      );
    }
  }

  return parsed.data;
}

export const env: Env = loadEnv();

/** Absolute URL of the provider ingress every alias points at. */
export function inboundIngressUrl(): string {
  return new URL('/api/providers/forward-email/inbound', env.APP_URL).toString();
}

/** Where the operator reads a message in the dashboard. */
export function messageUrl(emailId: string): string {
  return new URL(`/mail/${emailId}`, env.APP_URL).toString();
}

/**
 * Authenticated download URL for an attachment, as published in the webhook
 * payload (§13). Built from `APP_URL` for the same reason the ingress URL is:
 * the origin is a migration, not a runtime choice, and one builder means one
 * place to change.
 */
export function attachmentDownloadUrl(attachmentId: string): string {
  return new URL(
    `/api/v1/attachments/${attachmentId}/download`,
    env.APP_URL,
  ).toString();
}

/**
 * Whether GitHub OAuth is available on this deployment. Always true in
 * production, where the boot check above refuses to start without it.
 */
export function isGithubLoginEnabled(): boolean {
  return Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET);
}

/**
 * Whether the local password form should be offered.
 *
 * Reads `NODE_ENV` again rather than trusting the flag alone: the boot check
 * already refuses this combination, and a second read costs nothing to make
 * the production answer unconditionally `false` at the point of use.
 */
export function isDevEmailLoginEnabled(): boolean {
  return env.DEV_EMAIL_LOGIN && env.NODE_ENV !== 'production';
}

export function isOperatorEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return env.ALLOWED_OPERATOR_EMAILS.includes(email.toLowerCase());
}

/**
 * The opaque token out of a relay recipient, or null.
 *
 * `reply+<token>@<relay domain>` — the plus-part is the whole identity of the
 * thread being answered, and it is the only handle an inbound relay reply
 * carries. Returns null for anything that is not a relay address, so a caller
 * cannot accidentally treat an ordinary recipient as one.
 */
export function relayLocalToken(recipient: string): string | null {
  const at = recipient.lastIndexOf('@');
  if (at <= 0) return null;
  const local = recipient.slice(0, at);
  const [prefix, ...rest] = local.split('+');
  if (prefix.toLowerCase() !== 'reply' || rest.length === 0) return null;
  const token = rest.join('+').trim();
  return token.length > 0 ? token : null;
}
