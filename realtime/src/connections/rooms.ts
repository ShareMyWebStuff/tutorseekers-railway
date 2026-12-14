// Preserve identifiers exactly. Prefixing is injective and keeps application
// categories separate; IDs are never trimmed, lowercased or otherwise rewritten.
function validateIdentifier(identifier: string): void {
  if (typeof identifier !== "string" || identifier.length === 0 || identifier.length > 512 || /[\s\p{C}]/u.test(identifier)) {
    throw new Error("A valid authenticated identifier is required.");
  }
}

export function getUserRoom(userId: string): `user:${string}` {
  validateIdentifier(userId);
  return `user:${userId}`;
}

export function getSessionRoom(sessionId: string): `session:${string}` {
  validateIdentifier(sessionId);
  return `session:${sessionId}`;
}
