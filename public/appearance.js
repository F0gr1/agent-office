const preference = 'agent-office-appearance';

// Switching workspaces changes presentation only. Never navigate or recreate a form.
export function mountAppearance(onChange = () => {}) {
  const root = document.documentElement;
  const controls = document.querySelectorAll('[data-appearance-choice]');
  const feedback = document.getElementById('appearance-feedback');
  const bridge = window.officeAppearance;
  let changes = 0;
  function apply(value) {
    const mode = value === 'engineer' ? 'engineer' : 'office';
    root.dataset.appearance = mode;
    for (const button of controls)
      button.setAttribute('aria-pressed', String(button.dataset.appearanceChoice === mode));
    onChange(mode);
  }
  function receive(value) {
    changes++;
    apply(value);
    feedback.hidden = true;
    try {
      // Mirror the last selection for the initial paint, before Electron is ready.
      localStorage.setItem(preference, root.dataset.appearance);
    } catch {
      if (!bridge) feedback.hidden = false;
    }
  }
  for (const button of controls)
    button.onclick = async () => {
      const mode = button.dataset.appearanceChoice;
      if (!bridge) return receive(mode);
      try {
        await bridge.set(mode);
      } catch {
        feedback.hidden = false;
      }
    };
  if (!root.dataset.appearance) {
    try {
      root.dataset.appearance =
        localStorage.getItem(preference) === 'engineer' ? 'engineer' : 'office';
    } catch {
      /* The letter also works without local storage. */
    }
  }
  apply(root.dataset.appearance);
  if (bridge) {
    bridge.onChange(receive);
    bridge
      .read()
      .then((mode) => {
        if (!changes) receive(mode);
      })
      .catch(() => {
        feedback.hidden = false;
      });
  } else {
    window.addEventListener('storage', (e) => {
      if (e.key === preference || e.key === null) apply(e.newValue);
    });
  }
}
