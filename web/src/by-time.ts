/** Orders two ISO times, the older first and none last. */
export function byTime(a: string | undefined, b: string | undefined): number {
  const [x, y] = [a, b].map((at) => (at === undefined ? Number.POSITIVE_INFINITY : Date.parse(at))) as [number, number];
  return x < y ? -1 : x > y ? 1 : 0;
}
