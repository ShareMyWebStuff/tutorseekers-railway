/** The JavaScript trim/\\s whitespace set, then NFC, for retained SQL text.
 * Expressions are repository-owned SQL, never user input. Comparison continues
 * to use the validated database locale; keyset ordering is deliberately separate. */
export function normalizedChatSearchSql(expression: string): string {
  return `normalize(btrim(regexp_replace(translate(COALESCE(${expression},''),
    U&'\\0009\\000A\\000B\\000C\\000D\\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\2028\\2029\\202F\\205F\\3000\\FEFF',repeat(' ',24)),' +',' ','g')),NFC)`;
}
