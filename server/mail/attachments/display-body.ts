import 'server-only';

import type { Email, EmailAttachment } from '@/server/core/types';
import type { Storage } from '@/server/storage';

import { isInline } from './inline-images';

/** Outlives a long read of one message, and no more. */
const IMAGE_URL_TTL_SECONDS = 3600;

export interface DisplayBody {
  html: string | null;
  text: string | null;
  /** The bucket's origin, which the message frame has to be told to allow. */
  imageOrigin: string | null;
  /** Files worth listing: everything that is not a picture in the body. */
  files: EmailAttachment[];
}

/**
 * The body as the dashboard shows it, with its own pictures filled in.
 *
 * They are signed bucket URLs rather than our download route because the frame
 * has an opaque origin: it sends no session cookie, so our route would refuse.
 */
export async function displayBody(
  email: Pick<Email, 'html' | 'text'>,
  attachments: EmailAttachment[],
  resolveStorage: () => Storage,
): Promise<DisplayBody> {
  const shown = new Set<string>();
  let html = email.html;
  let imageOrigin: string | null = null;

  for (const row of attachments) {
    if (!html || row.prunedAt || !isInline(email.html, row.id)) continue;
    if (!/^image\//i.test(row.contentType)) continue;

    try {
      const storage = resolveStorage();
      const signed = await storage.presignedUrl(
        row.storageKey,
        IMAGE_URL_TTL_SECONDS,
      );
      const source = signed
        ? signed.replace(/&/g, '&amp;')
        : `data:${row.contentType.replace(/[^\w/.+-]/g, '')};base64,${(
            await storage.get(row.storageKey)
          ).toString('base64')}`;

      if (signed) imageOrigin = new URL(signed).origin;
      html = html.replaceAll(`cid:${row.id}`, () => source);
      shown.add(row.id);
    } catch (error) {
      // One missing picture must not take the message down with it. It stays in
      // the file list, where a download can explain itself.
      console.error('Could not show an inline image', row.id, error);
    }
  }

  return {
    html,
    text: email.text,
    imageOrigin,
    files: attachments.filter((row) => !shown.has(row.id)),
  };
}
