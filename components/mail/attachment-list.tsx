import { Icon } from '@/components/icon';
import { formatBytes } from '@/lib/format';
import type { EmailAttachment } from '@/server/core/types';

export function AttachmentList({ files }: { files: EmailAttachment[] }) {
  if (files.length === 0) return null;

  return (
    <section className="reading-pane__attachments">
      <h3>Attachments ({files.length})</h3>
      <ul>
        {files.map((file) => (
          <li key={file.id}>
            <Icon name="attachment" size={13} />
            <span>{file.filename}</span>
            <small>{formatBytes(file.sizeBytes)}</small>
            {file.prunedAt ? (
              <small>Removed by retention</small>
            ) : (
              <a href={`/api/v1/attachments/${file.id}/download`}>Download</a>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
