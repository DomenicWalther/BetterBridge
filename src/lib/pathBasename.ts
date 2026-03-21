/** Last path segment (supports `/` and `\\`). */
export function pathBasename(p: string): string {
  const parts = p.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}
