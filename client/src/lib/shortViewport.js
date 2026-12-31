// iOS lays a home-screen web app out short by the status bar height when the
// status bar is black-translucent (WebKit bug 313800). Nothing can be drawn in
// the strip that leaves at the bottom, but it already clears the home indicator,
// so global.css uses this class to stop the nav adding that space again.
const MIN_GAP = 40;

export function watchShortViewport() {
  if (window.navigator.standalone !== true) return; // iOS home-screen app only
  const update = () => {
    const portrait = window.innerHeight > window.innerWidth;
    const short = portrait && window.screen.height - window.innerHeight >= MIN_GAP;
    document.documentElement.classList.toggle('short-viewport', short);
  };
  update();
  window.addEventListener('resize', update);
}
