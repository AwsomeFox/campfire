/** Long texts: one that somebody else changed too takes theirs, because saving would undo their edit. */
const TEXTS = ['body', 'goals', 'dmSecret'];

/** An open form after "Reload latest": what was typed stays, and everything else takes the newer value. */
export function formAfterReload<T extends Record<string, string | boolean>>(form: T, opened: T, latest: T): T {
  const typed = Object.entries(form).filter(
    ([key, value]) => value !== opened[key] && (!TEXTS.includes(key) || latest[key] === opened[key]),
  );
  return { ...latest, ...Object.fromEntries(typed) };
}

/**
 * The version to save an open form on. `opened` is what the form was filled from, `page` what the page
 * holds now, after a button beside the form. While both fill the form alike, that is the page's version.
 * Else it is the older one: the server then refuses the save, and nobody's text is lost.
 */
export function versionOfForm<T extends { updatedAt: string }>(opened: T, page: T, formOf: (entry: T) => object): string {
  return JSON.stringify(formOf(opened)) === JSON.stringify(formOf(page)) ? page.updatedAt : opened.updatedAt;
}
