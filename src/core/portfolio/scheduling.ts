export function schedule<T extends { previous: number }>(jobs: readonly T[]) {
  const queue = [...jobs].sort((a, b) => a.previous - b.previous);
  for (let i = 3; i < queue.length - 1; i += 4) queue.splice(i, 0, queue.pop()!);
  return queue;
}

export function requestShare(
  available: number,
  pending: number,
  cap: number,
  priorCost: number | undefined,
  pressure: number,
) {
  const fair = Math.ceil(Math.max(0, available) / pending);
  const estimate = priorCost && Math.ceil(priorCost * (1 + pressure));
  return fair >= cap ? cap : Math.min(fair, pending > 1 && estimate ? estimate : fair);
}

export function nextPressure(previous: number, saturated: boolean, reuse: number, slow: boolean) {
  return Math.max(
    0,
    Math.min(0.5, previous * 0.75 + (saturated ? 0.5 : 0) - reuse * 0.1 - (slow ? 0.1 : 0)),
  );
}
