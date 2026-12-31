// Published, hidden programs can still be assigned. Hidden drafts have been
// removed from the member catalog, with their rows kept for coaches and logs.
export function excludeHiddenDrafts(alias) {
  return `(COALESCE(${alias}.visible, 1) <> 0 OR COALESCE(${alias}.status, 'published') <> 'draft')`;
}
