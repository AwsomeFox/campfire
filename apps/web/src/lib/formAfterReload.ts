/** Long texts: one that somebody else changed too takes theirs, because saving would undo their edit. */
const TEXTS = ['body', 'goals', 'dmSecret'];

/** An open form after "Reload latest": what was typed stays, and everything else takes the newer value. */
export function formAfterReload<T extends Record<string, string | boolean>>(form: T, opened: T, latest: T): T {
  const typed = Object.entries(form).filter(
    ([key, value]) => value !== opened[key] && (!TEXTS.includes(key) || latest[key] === opened[key]),
  );
  return { ...latest, ...Object.fromEntries(typed) };
}
