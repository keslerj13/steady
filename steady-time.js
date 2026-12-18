// Steady — one time format everywhere: HH:MM:SS, always zero-padded (00:04:07, 12:50:00).
// Every page and script that shows a time or a length uses this, so they all read the same.
(function(){
  function hms(sec){
    sec = Number(sec);
    if (!isFinite(sec) || sec < 0) sec = 0;
    sec = Math.floor(sec);
    var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    var p = function(n){ return String(n).padStart(2, '0'); };
    return p(h) + ':' + p(m) + ':' + p(s);
  }
  window.steadyHMS = hms;
})();
