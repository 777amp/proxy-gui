const STORAGE_KEY = 'cpa-gui.perf-mode';

export type PerformanceMode = 'full' | 'lite';

let cachedMode: PerformanceMode | null = null;

function readStoredMode(): PerformanceMode | null {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    if (value === 'lite' || value === 'full') return value;
  } catch {
    // Ignore storage access errors in restricted webviews.
  }
  return null;
}

function detectDefaultMode(): PerformanceMode {
  if (typeof window !== 'undefined') {
    const injected = (window as Window & { __CPA_DEFAULT_PERF_MODE__?: unknown }).__CPA_DEFAULT_PERF_MODE__;
    if (injected === 'lite' || injected === 'full') return injected;
  }
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.dataset.perfMode;
    if (attr === 'lite' || attr === 'full') return attr;
  }
  if (typeof navigator === 'undefined') return 'full';
  const platform = (navigator.platform ?? '').toLowerCase();
  const ua = (navigator.userAgent ?? '').toLowerCase();
  // Fallback heuristic when not running inside the Linux aarch64/kiosk Tauri
  // WebView (which injects __CPA_DEFAULT_PERF_MODE__ at DocumentStart because
  // modern WebKitGTK spoofs navigator.platform/userAgent as Linux x86_64).
  const isArmLinux = (platform.includes('linux') || ua.includes('linux'))
    && (platform.includes('aarch64') || platform.includes('arm') || ua.includes('aarch64') || ua.includes('arm'));
  return isArmLinux ? 'lite' : 'full';
}

export function getPerformanceMode(): PerformanceMode {
  if (cachedMode !== null) return cachedMode;
  cachedMode = readStoredMode() ?? detectDefaultMode();
  return cachedMode;
}

export function isLitePerformanceMode(): boolean {
  return getPerformanceMode() === 'lite';
}

export function initializePerformanceMode(): PerformanceMode {
  const mode = getPerformanceMode();
  if (typeof document !== 'undefined') {
    if (mode === 'lite') {
      document.documentElement.dataset.perfMode = 'lite';
    } else {
      delete document.documentElement.dataset.perfMode;
    }
  }
  return mode;
}
