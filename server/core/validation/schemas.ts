import { z } from 'zod';

import { parseSender } from './sender';

/**
 * Shared validation, used by both the public API and the dashboard forms so a
 * rule cannot be enforced in one place and forgotten in the other.
 */

/** A registrable domain name. Deliberately rejects a bare TLD and any scheme. */
export const domainNameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(4)
  .max(253)
  .regex(
    /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/,
    'Must be a valid domain name, e.g. example.com',
  );

/**
 * RFC 5321 caps a local part at 64 octets. `*` is excluded on purpose: a
 * catch-all is domain configuration, not an address row (roadmap §1.2).
 */
export const localPartSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(64)
  .regex(
    /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/,
    'Must be a valid email local part',
  );

export const createDomainSchema = z.object({
  name: domainNameSchema,
  /**
   * Opt-in catch-all. Off by default: it makes us receive mail for every local
   * part on the domain, including ones that do not exist.
   */
  createCatchAll: z.boolean().default(false),
});

export const createAddressSchema = z.object({
  domainId: z.string().min(1),
  localPart: localPartSchema,
  /**
   * Sending requires a concrete provider alias — Forward Email will not
   * authorise a `From:` that exists only behind a catch-all (roadmap §5.6).
   */
  canSend: z.boolean().default(true),
  enabled: z.boolean().default(true),
  /** Endpoints to connect in the same step. */
  endpointIds: z.array(z.string().min(1)).max(20).default([]),
});

export const updateAddressSchema = z
  .object({
    enabled: z.boolean().optional(),
    canSend: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

const recipients = z.array(z.email()).min(1).max(50);

/**
 * All of a message's files together. Base64 adds a third, and Gmail refuses
 * anything over 25 MB.
 */
export const MAX_SEND_ATTACHMENT_BYTES = 18_000_000;

const attachments = z
  .array(
    z.object({
      filename: z.string().trim().min(1).max(255),
      contentType: z
        .string()
        .trim()
        .max(127)
        .regex(/^[\w.+-]+\/[\w.+-]+$/, 'Must be a MIME type, such as image/png')
        .default('application/octet-stream'),
      // Searches for a bad character instead of matching the whole value, which
      // stays cheap on a file of many megabytes.
      content: z
        .string()
        .min(1)
        .refine(
          (value) => value.length % 4 === 0 && !/[^A-Za-z0-9+/=]/.test(value),
          { message: 'Must be base64' },
        ),
      /** Show it in the HTML with `<img src="cid:…">`. */
      contentId: z
        .string()
        .trim()
        .regex(/^[\w.@+-]{1,200}$/, 'Use letters, numbers and . _ @ + - only')
        .optional(),
    }),
  )
  .max(20)
  .refine(
    (files) =>
      files.reduce((total, file) => total + file.content.length * 0.75, 0) <=
      MAX_SEND_ATTACHMENT_BYTES,
    { message: 'Attachments can be at most 18 MB together' },
  )
  .optional();

/** A body has to be *something*: an empty message is never intentional. */
const messageBody = {
  text: z.string().max(1_000_000).optional(),
  html: z.string().max(1_000_000).optional(),
  attachments,
};

const hasBody = (value: { text?: string; html?: string }) =>
  Boolean(value.text?.trim() || value.html?.trim());

/**
 * Who to send as: the address itself, or its id.
 *
 * `from` takes what every other mail API takes — `user@example.com` or
 * `Display Name <user@example.com>` — so a ported app can pass the string it
 * already has. `addressId` stays because it is unambiguous and callers that
 * hold one should not have to convert it back.
 */
const sender = {
  from: z
    .string()
    .trim()
    .max(320)
    .refine((value) => parseSender(value) !== null, {
      message: 'Must be an email address, optionally with a display name',
    })
    .optional(),
  addressId: z.string().min(1).optional(),
};

const hasOneSender = (value: { from?: string; addressId?: string }) =>
  Boolean(value.from) !== Boolean(value.addressId);

export const sendEmailSchema = z
  .object({
    ...sender,
    to: recipients,
    cc: z.array(z.email()).max(50).optional(),
    bcc: z.array(z.email()).max(50).optional(),
    subject: z.string().trim().min(1).max(998),
    ...messageBody,
  })
  .refine(hasBody, { message: 'A message needs a text or HTML body' })
  .refine(hasOneSender, {
    message: 'Send needs exactly one of `from` or `addressId`',
    path: ['from'],
  })
  .superRefine((value, context) => {
    const unique = new Set(
      [...value.to, ...(value.cc ?? []), ...(value.bcc ?? [])].map((email) =>
        email.toLowerCase(),
      ),
    );

    if (unique.size > 50) {
      context.addIssue({
        code: 'custom',
        path: ['to'],
        message: 'A message can have at most 50 unique recipients across To, Cc, and Bcc',
      });
    }
  });

export const replyEmailSchema = z
  .object({
    /** Defaults to the sender of the message being answered. */
    to: recipients.optional(),
    cc: z.array(z.email()).max(50).optional(),
    /**
     * Optional, and only ever a display name.
     *
     * A reply goes out as the address the message it answers belongs to —
     * anything else is a new conversation wearing a thread's headers. It is
     * accepted at all so a ported caller can keep passing the same `from`
     * string it passes to send; the address in it has to agree.
     */
    from: sender.from,
    ...messageBody,
  })
  .refine(hasBody, { message: 'A reply needs a text or HTML body' });

/**
 * A webhook destination.
 *
 * The shape is all this can check. Whether the URL points somewhere it is
 * allowed to point — https, and not into our own network — is a question about
 * DNS, so it belongs in `webhooks/url-guard.ts` and is asked again immediately
 * before every delivery.
 */
export const webhookUrlSchema = z.url().max(2000);

export const createEndpointSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    type: z.enum(['webhook', 'email', 'email_group']),
    enabled: z.boolean().default(true),
    /** Required for `webhook`, refused for the mailbox subtypes. */
    url: webhookUrlSchema.optional(),
  })
  .refine((value) => value.type !== 'webhook' || Boolean(value.url), {
    message: 'A webhook endpoint needs a URL',
    path: ['url'],
  });

export const updateEndpointSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    enabled: z.boolean().optional(),
    url: webhookUrlSchema.optional(),
    /**
     * Converting between the two mailbox subtypes.
     *
     * `webhook` is absent on purpose: it is not a wider or narrower version of
     * a mailbox endpoint but a different delivery mechanism, with a URL and a
     * signing secret where the others have verified recipients. Turning one
     * into the other is deleting it and making another.
     */
    type: z.enum(['email', 'email_group']).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

export const addRecipientSchema = z.object({
  email: z.email(),
});

/**
 * One route, two steps: issue a challenge, then confirm it.
 *
 * They are the same resource transition and share the plan's single
 * `/verify` path; the discriminant says which half is being asked for.
 */
export const verifyRecipientSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('send'),
    /** The managed address the challenge is sent from — and later forwards from. */
    fromAddressId: z.string().min(1),
  }),
  z.object({
    action: z.literal('confirm'),
    token: z.string().trim().min(1).max(200),
  }),
]);

export const bindEndpointSchema = z.object({
  endpointId: z.string().min(1),
});

export const createApiKeySchema = z.object({
  name: z.string().trim().min(1).max(100),
  expiresAt: z.iso.datetime().nullable().default(null),
});

export const updateApiKeySchema = z.object({
  name: z.string().trim().min(1).max(100),
});

export type CreateDomainInput = z.infer<typeof createDomainSchema>;
export type CreateAddressInput = z.infer<typeof createAddressSchema>;
export type UpdateAddressInput = z.infer<typeof updateAddressSchema>;
export type CreateApiKeyInput = z.infer<typeof createApiKeySchema>;
export type CreateEndpointInput = z.infer<typeof createEndpointSchema>;
export type UpdateEndpointInput = z.infer<typeof updateEndpointSchema>;
export type AddRecipientInput = z.infer<typeof addRecipientSchema>;
export type VerifyRecipientInput = z.infer<typeof verifyRecipientSchema>;
export type BindEndpointInput = z.infer<typeof bindEndpointSchema>;
export type SendEmailInput = z.infer<typeof sendEmailSchema>;
export type ReplyEmailInput = z.infer<typeof replyEmailSchema>;

/**
 * Reclassifying a message by hand (roadmap Phase 12).
 *
 * `suspicious` is deliberately not offered: it is where the engine puts what it
 * is unsure about, and a person who has looked at a message is not unsure. They
 * are saying "this is spam" or "this is not".
 */
export const reclassifyEmailSchema = z.object({
  spamVerdict: z.enum(['clean', 'spam']),
});

export const bulkEmailActionSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(500),
  /** `trust` and `block` act on the sender of each message, not the message. */
  action: z.enum(['bin', 'purge', 'trust', 'block']),
});

export const senderDecisionSchema = z.object({
  decision: z.enum(['trust', 'block']),
  scope: z.enum(['address', 'domain']).default('address'),
});

/** Sender patterns are a full address or a bare domain, never a wildcard. */
export const mailFilterPatternSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(320)
  .refine(
    (value) =>
      /^[^@\s]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value) ||
      /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/.test(value),
    'Must be an email address or a domain name',
  );

export const createMailFilterSchema = z.object({
  kind: z.enum(['allow', 'deny']),
  pattern: mailFilterPatternSchema,
  note: z.string().trim().max(200).nullable().default(null),
});

export const updateMailFilterSchema = z
  .object({
    pattern: mailFilterPatternSchema.optional(),
    note: z.string().trim().max(200).nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

export type ReclassifyEmailInput = z.infer<typeof reclassifyEmailSchema>;
export type BulkEmailActionInput = z.infer<typeof bulkEmailActionSchema>;
export type SenderDecisionInput = z.infer<typeof senderDecisionSchema>;
export type CreateMailFilterInput = z.infer<typeof createMailFilterSchema>;
