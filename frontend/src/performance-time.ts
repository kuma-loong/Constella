export function formatClock(timestamp: number) {
  return formatPerformanceTime(timestamp, false);
}

export function formatTooltipTime(timestamp: number) {
  return formatPerformanceTime(timestamp, true);
}

const performanceTimeFormatters = [false, true].map((includeDate) => new Intl.DateTimeFormat("en-GB", {
  ...(includeDate ? { month: "short", day: "2-digit" } as const : {}),
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
}));

function formatPerformanceTime(timestamp: number, includeDate: boolean) {
  return performanceTimeFormatters[Number(includeDate)].format(timestamp * 1000);
}
