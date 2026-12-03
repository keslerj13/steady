// Steady — appearance: 'auto' (follow the phone/computer), 'light' (Parchment) or 'dark' (Midnight).
// Loaded in <head> before the page draws, so there's never a flash of the wrong theme.
(function(){
  var KEY = 'steady-theme', mq = window.matchMedia ? matchMedia('(prefers-color-scheme: dark)') : null;
  function pref(){ try { return localStorage.getItem(KEY) || 'auto'; } catch(e){ return 'auto'; } }
  function apply(){
    var p = pref(), dark = p === 'dark' || (p === 'auto' && mq && mq.matches);
    var root = document.documentElement;
    if (dark) root.setAttribute('data-theme', 'dark'); else root.removeAttribute('data-theme');
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute('content', dark ? '#0F1420' : '#F4EDE0');
    root.style.colorScheme = dark ? 'dark' : 'light';
  }
  apply();
  if (mq && mq.addEventListener) mq.addEventListener('change', apply);
  window.steadyTheme = {
    get: pref,
    set: function(v){ try { localStorage.setItem(KEY, v); } catch(e){} apply(); },
  };
})();
