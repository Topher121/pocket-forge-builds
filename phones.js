// Scales each live example preview so a 390px-wide phone view fits its frame.
(function () {
  var screens = document.querySelectorAll('.phone .screen');
  function fit(el) {
    var frame = el.querySelector('iframe');
    if (frame) frame.style.transform = 'scale(' + (el.clientWidth / 390) + ')';
  }
  screens.forEach(function (el) {
    fit(el);
    if ('ResizeObserver' in window) new ResizeObserver(function () { fit(el); }).observe(el);
  });
  window.addEventListener('resize', function () { screens.forEach(fit); });
})();