// Slow handlers whose functions start on known lines (0-based: 5 and 10), for the violation tests.
function spin(ms) {
  const s = Date.now();
  while (Date.now() - s < ms);
}
setTimeout(function slowTimer() {
  spin(250);
}, 10);
document.body.addEventListener(
  'click',
  function slowClick() {
    spin(200);
  },
  { once: true }
);
