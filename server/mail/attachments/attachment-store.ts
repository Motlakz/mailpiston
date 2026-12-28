import 'server-only';

import { mapWithConcurrency } from '@/server/core/concurrency';
import type { Email } from '@/server/core/types';
import { MAX_SEND_ATTACHMENT_BYTES } from '@/server/core/validation';
import type { OutboundAttachment } from '@/server/providers/types';
import type {
  CreateAttachmentData,
  EmailRepository,
} from '@/server/repositories/types';
import { attachmentKey, type Storage } from '@/server/storage';

import { isInline, type IdentifiedAttachment } from './inline-images';

export interface LoadedAttachments {
  attachments: OutboundAttachment[];
  /** Files that could not travel: too large together, pruned, or unreadable. */
  omitted: string[];
}

export class AttachmentStore {
  constructor(
    private readonly emails: Pick<EmailRepository, 'listAttachments'>,
    /** Resolved on use, so mail without attachments never needs a bucket. */
    private readonly resolveStorage: () => Storage,
  ) {}

  async save(
    emailId: string,
    attachments: IdentifiedAttachment[],
  ): Promise<CreateAttachmentData[]> {
    if (attachments.length === 0) return [];
    const storage = this.resolveStorage();

    return mapWithConcurrency(attachments, 5, async (attachment) => {
      const bytes = Buffer.from(attachment.content, 'base64');
      const storageKey = attachmentKey(emailId, attachment.id);

      await storage.put(storageKey, bytes, {
        contentType: attachment.contentType,
        filename: attachment.filename,
      });

      return {
        id: attachment.id,
        filename: attachment.filename,
        contentType: attachment.contentType,
        // The provider's declared size and the decoded length can disagree.
        // The decoded length is what a download will actually produce.
        sizeBytes: bytes.byteLength,
        storageKey,
      };
    });
  }

  /** A stored message's files, ready to send again. Never throws for one file. */
  async loadForSending(
    email: Pick<Email, 'id' | 'html'>,
  ): Promise<LoadedAttachments> {
    const rows = await this.emails.listAttachments(email.id);
    const omitted: string[] = [];
    const chosen: typeof rows = [];
    let total = 0;

    // Pictures in the body first: losing one breaks the message, while a file
    // left behind is a line of text and a link.
    const ordered = [...rows].sort(
      (a, b) =>
        Number(isInline(email.html, b.id)) - Number(isInline(email.html, a.id)),
    );

    for (const row of ordered) {
      if (row.prunedAt || total + row.sizeBytes > MAX_SEND_ATTACHMENT_BYTES) {
        omitted.push(row.filename);
        continue;
      }
      total += row.sizeBytes;
      chosen.push(row);
    }

    const attachments: OutboundAttachment[] = [];

    await mapWithConcurrency(chosen, 5, async (row) => {
      try {
        const bytes = await this.resolveStorage().get(row.storageKey);
        attachments.push({
          filename: row.filename,
          contentType: row.contentType,
          content: bytes.toString('base64'),
          ...(isInline(email.html, row.id) ? { contentId: row.id } : {}),
        });
      } catch (error) {
        console.error('Could not read an attachment to send', row.id, error);
        omitted.push(row.filename);
      }
    });

    return { attachments, omitted };
  }
}
