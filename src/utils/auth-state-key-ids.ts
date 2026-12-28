// The key stores keep every Signal record of an instance in one hash, in the field
// `<type>-<id>`. Baileys asks for the ids of one type (`listIds`) to delete the message
// secrets of a chat that was cleared or deleted.

// A type whose name begins another type's name shares its field prefix.
const LONGER_TYPES: Record<string, string[]> = { 'sender-key': ['sender-key-memory'] };

export function authKeyFieldPrefix(type: string): string {
  return `${type}-`;
}

/** The ids of `type` among hash field names that start with its prefix. */
export function authKeyIdsOfType(type: string, fields: string[]): string[] {
  const prefix = authKeyFieldPrefix(type);
  const longer = (LONGER_TYPES[type] ?? []).map(authKeyFieldPrefix);
  return fields
    .filter((field) => field.startsWith(prefix) && !longer.some((other) => field.startsWith(other)))
    .map((field) => field.slice(prefix.length));
}
