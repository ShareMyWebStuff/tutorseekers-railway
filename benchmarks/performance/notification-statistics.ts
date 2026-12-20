const percentile = (values: readonly number[], q: number) => {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered.length ? ordered[Math.min(ordered.length - 1, Math.ceil(ordered.length * q) - 1)] : null;
};

export function notificationBenchmarkMaximum(values: readonly number[]) {
  if (!values.length) return null;
  let maximum = -Infinity;
  for (const value of values) maximum = Math.max(maximum, value);
  return maximum;
}

export const notificationBenchmarkDistribution = (values: readonly number[]) => ({ samples: values.length,
  medianMs: percentile(values, .5), p95Ms: percentile(values, .95), p99Ms: percentile(values, .99), maximumMs: notificationBenchmarkMaximum(values) });
