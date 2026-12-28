import 'server-only';

import { newId } from '@/server/core/ids';

/** Enough for any real newsletter; a ceiling on what one hostile body can cost. */
const MAX_EXTRACTED_IMAGES = 50;

const DATA_IMAGE = /data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)/gi;
const CID_REFERENCE = /cid:([^"'\s)>]+)/gi;

export interface InlineCandidate {
  filename: string;
  contentType: string;
  /** Base64. */
  content: string;
  contentId?: string | null;
}

export type IdentifiedAttachment = InlineCandidate & { id: string };

/**
 * Gives every attachment its id and points the HTML at it.
 *
 * A picture in the body arrives in one of two forms: `cid:` naming an
 * attachment by a sender-chosen Content-ID, or the whole image as a `data:` URI
 * once the provider's parser has expanded it. Both become `cid:<attachment id>`.
 *
 * The Content-ID would otherwise need its own column to survive storage, and a
 * `data:` image cannot be left alone: Gmail strips them, so a forwarded copy
 * would arrive with holes in it. After this, the stored body is self-describing
 * for the dashboard, for a forward, and for an application reading the webhook.
 */
export function identifyAttachments(
  html: string | null,
  attachments: InlineCandidate[],
): { html: string | null; attachments: IdentifiedAttachment[] } {
  const identified: IdentifiedAttachment[] = attachments.map((attachment) => ({
    ...attachment,
    id: newId('attachment'),
  }));

  if (!html) return { html, attachments: identified };

  const byContentId = new Map<string, string>();
  const byContent = new Map<string, string>();

  for (const attachment of identified) {
    if (attachment.contentId) {
      byContentId.set(bareContentId(attachment.contentId), attachment.id);
    }
    if (attachment.content) {
      byContent.set(compact(attachment.content), attachment.id);
    }
  }

  let extracted = 0;

  const rewritten = html
    .replace(CID_REFERENCE, (original, reference: string) => {
      const id = byContentId.get(bareContentId(decode(reference)));
      return id ? `cid:${id}` : original;
    })
    .replace(DATA_IMAGE, (original, contentType: string, data: string) => {
      const content = compact(data);
      const known = byContent.get(content);
      if (known) return `cid:${known}`;
      if (extracted >= MAX_EXTRACTED_IMAGES) return original;

      extracted += 1;
      const id = newId('attachment');
      identified.push({
        id,
        filename: `image-${extracted}.${extensionFor(contentType)}`,
        contentType: contentType.toLowerCase(),
        content,
      });
      byContent.set(content, id);
      return `cid:${id}`;
    });

  return { html: rewritten, attachments: identified };
}

/** Whether an attachment is a picture shown in the body rather than a file. */
export function isInline(html: string | null, attachmentId: string): boolean {
  return Boolean(html?.includes(`cid:${attachmentId}`));
}

function bareContentId(value: string): string {
  return value.trim().replace(/^</, '').replace(/>$/, '').toLowerCase();
}

function compact(base64: string): string {
  return base64.replace(/\s+/g, '');
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extensionFor(contentType: string): string {
  const subtype = contentType.split('/')[1]?.toLowerCase() ?? 'png';
  if (subtype === 'jpeg') return 'jpg';
  return subtype.replace(/\+.*$/, '').replace(/[^a-z0-9]/g, '') || 'png';
}
