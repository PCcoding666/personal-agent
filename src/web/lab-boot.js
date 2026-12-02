// Runs before first paint so a saved theme or a collapsed sidebar does not flash the default state.
(() => {
  const root = document.documentElement;
  root.dataset.nav = 'open';
  try {
    const theme = localStorage.getItem('pa-lab-theme');
    if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
    if (matchMedia('(max-width:760px)').matches || localStorage.getItem('pa-lab-nav') === 'closed') root.dataset.nav = 'closed';
  } catch {
    // Storage can be unavailable; the defaults above still apply.
  }
})();
