"use client";

import { useState } from "react";
import { Search } from "lucide-react";

// Match directory-validation's NFC/trim/whitespace normalisation before
// measuring. Decomposed accents and surrounding spaces must not consume the
// budget differently from the authoritative server query.
const queryLength = (value: string) => [...value.normalize("NFC").trim().replace(/\s+/gu, " ")].length;

/** HTML maxlength counts UTF-16 units. Validate code points instead so 100
 * astral Unicode characters remain valid; PostgreSQL/server validation agrees.
 * The coarse native guard matches the server's 1,000-unit input bound because
 * NFC can compose multiple source characters into a single counted character.
 * Input changes only update local feedback, never issue a search request. */
export function DirectorySearchField({ value }: { value: string }) {
  const [length, setLength] = useState(queryLength(value));
  const invalid = length > 100;
  return <div className="min-w-0 flex-1 space-y-2">
    <label htmlFor="directory-search" className="text-sm font-semibold">Search rooms</label>
    <div className="relative"><Search className="pointer-events-none absolute top-3.5 left-3.5 size-5 text-muted-foreground" aria-hidden="true" /><input
      id="directory-search" type="search" name="q" defaultValue={value} placeholder="Search rooms, subjects or tutors"
      maxLength={1000} aria-describedby="directory-search-hint" aria-invalid={invalid || undefined}
      className="min-h-12 w-full min-w-0 rounded-lg border border-input bg-background py-3 pr-3 pl-11 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-destructive"
      onInput={event => {
        const count = queryLength(event.currentTarget.value);
        setLength(count);
        event.currentTarget.setCustomValidity(count > 100 ? "Use 100 characters or fewer." : "");
      }}
    /></div>
    <p id="directory-search-hint" className={`text-xs ${invalid ? "text-destructive" : "text-muted-foreground"}`}>{invalid ? "Use 100 characters or fewer." : "Search by room, subject, education level or tutor."} <span className="whitespace-nowrap">{length}/100 characters</span></p>
  </div>;
}
