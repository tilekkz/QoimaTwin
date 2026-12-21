/**
 * Lightweight progressive controller for the QoimaTwin V3 pitch start page.
 * Plays the bundled looping warehouse comparison clip inside the hero only when
 * prefers-reduced-motion is not active; otherwise keeps the crisp static frame.
 */
function setupHeroVideo(): void {
  const video = document.querySelector<HTMLVideoElement>('#hm-hero-video');
  if (!video) return;

  const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
  const sync = () => {
    if (mq.matches) {
      video.pause();
      video.classList.remove('is-playing');
      video.hidden = true;
      return;
    }
    video.hidden = false;
    if (video.readyState >= 2) {
      video.classList.add('is-playing');
    }
    const p = video.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => {
        video.classList.remove('is-playing');
      });
    }
  };

  video.addEventListener('playing', () => {
    if (!mq.matches) video.classList.add('is-playing');
  });
  video.addEventListener('canplay', () => {
    if (!mq.matches) video.classList.add('is-playing');
  });
  video.addEventListener('error', () => {
    video.classList.remove('is-playing');
    video.hidden = true;
  });

  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', sync);
  }
  sync();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', setupHeroVideo);
} else {
  setupHeroVideo();
}
