type JsonLdProps = {
  data: Record<string, unknown> | null | undefined;
};

/**
 * Renders JSON-LD safely in a Server Component.
 * Escapes `<` to `\u003c` so user-supplied job text can never break out of the script tag.
 */
export function JsonLd({ data }: JsonLdProps) {
  if (!data) return null;
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: json }}
    />
  );
}
