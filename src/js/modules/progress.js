import { getValue } from './stateManager.js';

/* A file of its own, not an export added to validation.js: the scripts are cached one by one for ten
 * minutes, and a new navigation.js that asks a cached validation.js for a name it lacks breaks the
 * whole form for a returning visitor (CLAUDE.md, "a deploy out of step"). */

export function missingFields(page) {
  return (page.fields || []).filter((field) => field.required && !getValue(field.id).trim());
}

/** The index of the first page with a required answer missing, or the last page when none is. It is
 *  how far a visitor may go: by the step buttons, a direct link, a reload or Back. */
export function furthestPage(pages) {
  const index = pages.findIndex((page) => missingFields(page).length > 0);
  return index < 0 ? pages.length - 1 : index;
}
