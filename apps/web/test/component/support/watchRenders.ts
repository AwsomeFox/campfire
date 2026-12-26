/** Keeps the props of each real render of a memo component. */
export function watchRenders<P>(component: unknown) {
  const memo = component as { type: (props: P, ...rest: unknown[]) => unknown };
  const original = memo.type;
  const seen: P[] = [];
  memo.type = (props, ...rest) => {
    seen.push(props);
    return original(props, ...rest);
  };
  return {
    lastProps: (matching: (props: P) => boolean = () => true) => seen.filter(matching).at(-1)!,
    stop: () => {
      memo.type = original;
    },
  };
}
