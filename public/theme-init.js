try {
  const root = document.documentElement;
  const engineer = localStorage.getItem('agent-office-appearance') === 'engineer';
  root.dataset.appearance = engineer ? 'engineer' : 'office';
  const theme = localStorage.getItem(
    engineer ? 'agent-office-engineer-theme' : 'agent-office-theme',
  );
  const dark = theme === 'dark' || (engineer && theme !== 'light');
  if (dark) root.dataset.theme = 'dark';
  document.querySelector('meta[name="theme-color"]').content = engineer
    ? dark
      ? '#060e11'
      : '#edf2f4'
    : dark
      ? '#171e1a'
      : '#f7f5ed';
} catch {
  /* The default Office remains usable with storage disabled. */
}
