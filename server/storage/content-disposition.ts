/**
 * Attachment filenames arrive from strangers. A quote or newline here would
 * let a sender inject arbitrary directives into the header, so the plain form
 * keeps a conservative set of characters and the real name travels encoded.
 */
export function attachmentDisposition(filename: string): string {
  // A split surrogate pair would make encodeURIComponent throw.
  const name =
    Array.from(filename)
      .filter((character) => !/^[\uD800-\uDFFF]$/.test(character))
      .slice(0, 200)
      .join('') || 'attachment';
  const plain = name.replace(/[^\w.\- ]+/g, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (character) =>
      `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

  return `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`;
}
