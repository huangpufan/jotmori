// Windows host policy. Keep the renderer running so background saves can finish.
(() => {
  const quietMs = 2000; // The editor uses the same quiet period for a history checkpoint.
  let timer, lastActivity, desired, delivered, composing = false;
  let pending = Promise.resolve();

  function hint(idle) {
    if (idle === desired) return;
    desired = idle;
    // Serialize native requests and skip hints superseded during a focus change.
    pending = pending.then(() => {
      if (desired === idle && delivered !== idle) {
        delivered = idle;
        return window.__TAURI_INTERNALS__.invoke('set_memory_idle', { idle });
      }
    }).catch(() => { if (delivered === idle) delivered = undefined; }); // Memory hints are optional and must not interrupt editing.
  }

  function rest() {
    clearTimeout(timer);
    timer = undefined;
    hint(true);
  }

  function check() {
    timer = undefined;
    const remaining = quietMs - (performance.now() - lastActivity);
    if (remaining <= 0) rest();
    else timer = setTimeout(check, remaining);
  }

  function active() {
    lastActivity = performance.now();
    hint(false);
    if (!composing && timer === undefined) timer = setTimeout(check, quietMs);
  }

  for (const type of ['keydown', 'beforeinput', 'pointerdown', 'wheel', 'scroll']) {
    window.addEventListener(type, active, { capture: true, passive: true });
  }
  window.addEventListener('pointermove', event => { if (event.buttons) active(); }, { passive: true });
  window.addEventListener('compositionstart', () => {
    composing = true;
    clearTimeout(timer);
    timer = undefined;
    active();
  }, true);
  window.addEventListener('compositionend', () => { composing = false; active(); }, true);
  window.addEventListener('focus', active);
  window.addEventListener('blur', rest);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !document.hasFocus()) rest();
    else active();
  });
  if (document.hidden || !document.hasFocus()) rest();
  else active();
})();
