/* Theme is warm by default; a saved "classic" preference applies before the
   first paint so nobody sees a flash of the wrong palette. */
try {
  if (localStorage.getItem('bt-theme') === 'classic') {
    document.documentElement.dataset.theme = 'classic';
  }
} catch (e) {}
