// Upper bound search keeps seeking logarithmic even for long recordings.
/** Return the last array index whose `.time` field is `<= time`, or `-1` if none exists. */
export function indexAtOrBefore(entries, time) {
  let low = 0;
  let high = entries.length;

  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (entries[middle].time <= time) low = middle + 1;
    else high = middle;
  }

  return low - 1;
}
