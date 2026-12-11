import { workerData } from "node:worker_threads";

const { url, payload, traceDeadline } = workerData;
// Give cooperative senders time to abort before the wrapper terminates the worker.
const signal = AbortSignal.timeout(Math.max(0, traceDeadline - Date.now() - 100));
try {
  const mod = await import(url);
  if (!signal.aborted) await mod.sendTrace?.(payload, { signal });
} catch { /* tracing is optional */ }
