(() => {
  const STORAGE_KEY = 'pr_theme';
  const VALID_MODES = ['light', 'dark', 'system'];
  const MEDIA_QUERY = '(prefers-color-scheme: dark)';

  function normalizeMode(value) {
    return VALID_MODES.includes(value) ? value : 'system';
  }

  function readMode() {
    try {
      return normalizeMode(localStorage.getItem(STORAGE_KEY));
    } catch {
      return 'system';
    }
  }

  function writeMode(mode) {
    const next = normalizeMode(mode);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore storage failures
    }
    return next;
  }

  function getSystemTheme() {
    try {
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        return window.matchMedia(MEDIA_QUERY).matches ? 'dark' : 'light';
      }
    } catch {
      // ignore matchMedia failures
    }
    return 'light';
  }

  function resolveTheme(mode) {
    const normalized = normalizeMode(mode);
    return normalized === 'system' ? getSystemTheme() : normalized;
  }

  function applyTheme(mode) {
    const pref = normalizeMode(mode);
    const resolved = resolveTheme(pref);
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    if (root) {
      root.dataset.themePref = pref;
      root.dataset.theme = resolved;
      root.style.colorScheme = resolved;
    }
    return { pref, resolved };
  }

  function setMode(mode) {
    const pref = writeMode(mode);
    return applyTheme(pref);
  }

  function subscribeSystemChange(onChange) {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return () => {};
    }
    const mq = window.matchMedia(MEDIA_QUERY);
    const handler = () => {
      const currentPref = document.documentElement.dataset.themePref;
      const applied = applyTheme(currentPref);
      if (typeof onChange === 'function') onChange(applied);
    };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', handler);
      return () => mq.removeEventListener('change', handler);
    }
    if (typeof mq.addListener === 'function') {
      mq.addListener(handler);
      return () => mq.removeListener(handler);
    }
    return () => {};
  }

  if (typeof window !== 'undefined') {
    applyTheme(readMode());
    subscribeSystemChange();
    window.__prTheme = {
      readMode,
      applyTheme,
      setMode,
      subscribeSystemChange,
    };
  }
})();
