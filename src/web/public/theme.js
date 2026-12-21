'use strict';

// Loaded in <head> so a saved override applies before the first paint.
(() => {
  const key = 'arw:theme';
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  let storage, preference, picker;

  function apply(value) {
    preference = value === 'light' || value === 'dark' ? value : 'system';
    const automatic = system.matches ? 'dark' : 'light';
    document.documentElement.dataset.theme = preference === 'system' ? automatic : preference;
    if (picker) picker.value = preference;
  }

  let saved;
  try {
    storage = window.localStorage;
    saved = storage.getItem(key);
  } catch { /* Storage can be disabled. */ }
  apply(saved);
  system.addEventListener('change', () => {
    if (preference === 'system') apply('system');
  });
  window.addEventListener('storage', event => {
    if (event.storageArea === storage && (event.key === key || event.key === null)) apply(event.newValue);
  });
  document.addEventListener('DOMContentLoaded', () => {
    picker = document.getElementById('theme');
    picker.value = preference;
    picker.addEventListener('change', () => {
      apply(picker.value);
      try {
        storage.setItem(key, preference);
      } catch {
        if (typeof toast === 'function') toast('Theme changed for this page only. Browser storage is unavailable.');
      }
    });
  });
})();
