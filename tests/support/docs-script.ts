/** Extract the single bare inline script from the trusted docs fixture. */
export function extractDocsScript(html: string): string {
  // One pair gives five parts: prefix, opening tag, source, closing tag, suffix.
  const parts = html.split(/(<\/?script\b[^<>]*>)/i);
  const [, start, script, end] = parts;
  if (
    parts.length !== 5 ||
    start?.toLowerCase() !== "<script>" ||
    end?.toLowerCase() !== "</script>" ||
    !script?.trim()
  ) {
    throw new Error("Expected one bare inline script in docs/index.html");
  }
  return script;
}
