// Selection uses the Office model, even when a newer run appears during a click.
export function petNavigation({
  select,
  navigate,
  refresh,
  focus,
  settings,
  unavailable,
  automation,
}) {
  let pending, expiry;
  function cancel() {
    clearTimeout(expiry);
    expiry = null;
    pending = null;
  }
  function resume() {
    if (!pending || settings()?.open) return;
    const { target, runId } = pending;
    if (['work', 'results', 'consultation'].includes(target) && runId && !select(runId)) {
      if (!expiry) {
        expiry = setTimeout(() => {
          cancel();
          unavailable?.();
        }, 8000);
        refresh();
      }
      return;
    }
    cancel();
    if (target === 'automation') {
      automation(runId);
      return;
    }
    if (target === 'new') {
      const changed = location.hash !== '#new-task';
      if (changed)
        window.addEventListener(
          'hashchange',
          () => {
            if (location.hash === '#new-task') focus();
          },
          { once: true },
        );
      navigate('new-task');
      if (!changed) focus();
    } else navigate(target);
  }
  function open({ target, runId } = {}) {
    if (
      ![
        'office',
        'flow',
        'new',
        'work',
        'expedition',
        'automation',
        'results',
        'consultation',
      ].includes(target)
    )
      return;
    cancel();
    pending = { target, runId };
    const dialog = settings();
    if (dialog?.open) {
      // Preserve unsaved settings until the user closes the dialog.
      dialog.addEventListener('close', resume, { once: true });
      return;
    }
    resume();
  }
  return { open, resume, cancel };
}
