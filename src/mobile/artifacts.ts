// Neutral read-only helpers for mobile run artifacts (request.json / trajectory.jsonl / result.json).
// Dependency-free on purpose: the read-only inspection surfaces (src/web/tasks.ts) may use this
// without importing control/service.ts. Partial writes are expected while a run is in flight,
// so every helper lets the caller pick its own fallback instead of throwing.
import { readFileSync } from 'node:fs';

/** Read a UTF-8 artifact file; missing or unreadable files yield undefined instead of throwing. */
export function readArtifactText(file: string): string | undefined {
  try { return readFileSync(file, 'utf8'); } catch { return undefined; }
}

/** JSON.parse that yields undefined on malformed input; never throws. */
export function safeJsonParse(text: string): any {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** Read + parse a JSON artifact; a missing file or malformed JSON yields undefined. */
export function readArtifactJson(file: string): any {
  const text = readArtifactText(file);
  return text === undefined ? undefined : safeJsonParse(text);
}

/** JSON.parse for object payloads (event bodies, request/result metadata): malformed or null becomes {}. */
export function safeJsonObject(text: string): Record<string, any> {
  return safeJsonParse(text) ?? {};
}

/**
 * Parse JSONL text line by line, keeping only lines that are valid JSON.
 * Empty lines are skipped silently; other unparseable lines go to onInvalidLine when the caller counts them.
 */
export function parseJsonlRows(text: string, onInvalidLine?: (line: string) => void): any[] {
  const rows: any[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const row = safeJsonParse(line);
    if (row === undefined) { onInvalidLine?.(line); continue; }
    rows.push(row);
  }
  return rows;
}
