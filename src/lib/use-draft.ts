"use client";

import { useState, type Dispatch, type SetStateAction } from "react";

/**
 * A local, editable copy of a value the server owns.
 *
 * The draft starts as the source and is replaced by it whenever the source
 * changes (compared with `Object.is`), so an edit made elsewhere lands in the
 * field. The reset happens during render, the way React documents adjusting
 * state when a prop changes, so the stale draft is never painted.
 */
export function useDraft<T>(source: T): [T, Dispatch<SetStateAction<T>>] {
  const [draft, setDraft] = useState(source);
  const [seen, setSeen] = useState(source);
  if (!Object.is(seen, source)) {
    setSeen(source);
    setDraft(source);
  }
  return [draft, setDraft];
}
