import { isValidSessionId } from "@/lib/sessionId";

/** Parse process-owned credentials. Invalid or reused tokens fail closed. */
export function readAgentReplyTokens(
  json: string | undefined,
  ...reserved: (string | undefined)[]
): ReadonlyMap<string, string> {
  const tokens = new Map<string, string>();
  if (json?.trim()) {
    try {
      const entries: unknown = JSON.parse(json);
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) return new Map();
      for (const [session, token] of Object.entries(entries)) {
        if (!isValidSessionId(session) || typeof token !== "string" || !token.trim())
          return new Map();
        if (reserved.some((secret) => secret?.trim() === token.trim())) return new Map();
        tokens.set(session, token.trim());
      }
    } catch {
      return new Map();
    }
  }
  if (new Set(tokens.values()).size !== tokens.size) return new Map();
  return tokens;
}
