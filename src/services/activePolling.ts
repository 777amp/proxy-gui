import { isLitePerformanceMode } from './performanceMode';

export type ActivitySource = {
  active: () => boolean;
  subscribe: (listener: () => void) => () => void;
};

function isModalDialogOpen(): boolean {
  return typeof document !== 'undefined' && document.querySelector('[role="dialog"]') !== null;
}

// Keep no timer while hidden and refresh once on resume, without replaying ticks.
export function startActivePolling(
  source: ActivitySource, refresh: () => void, interval: number, pause: () => void = () => {},
) {
  const lite = isLitePerformanceMode();
  const effectiveInterval = lite ? Math.max(interval * 3, interval) : interval;
  let timer: ReturnType<typeof setInterval> | undefined;
  const update = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    if (source.active()) {
      refresh();
      timer = setInterval(() => {
        if (!source.active()) return;
        if (lite && isModalDialogOpen()) return;
        refresh();
      }, effectiveInterval);
    } else pause();
  };
  const unsubscribe = source.subscribe(update);
  update();
  return () => { unsubscribe(); if (timer !== undefined) clearInterval(timer); };
}
