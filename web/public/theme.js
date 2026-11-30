// Pick the edition (day or night) before first paint, so there is no flash.
// A file rather than an inline script so a strict Content-Security-Policy can allow it.
;(function () {
  try {
    var saved = localStorage.getItem('cx-theme')
    var dark = saved ? saved === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  } catch (e) {
    document.documentElement.dataset.theme = 'light'
  }
})()
