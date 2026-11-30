/**
 * Scroll to an in-page anchor such as "#book" once it exists (a lazy page can
 * mount a few frames after the route changes), then move focus to the form
 * inside it so keyboard and screen-reader users land on it too. Focus goes to
 * the form, not a field, so a phone does not throw its keyboard up. Without a
 * form (e.g. the "check your last booking" panel) the anchor itself is focused.
 * Returns a cancel function for effect cleanup.
 */
export function revealAnchor(hash: string, behavior: ScrollBehavior = 'smooth'): () => void {
  let id = '';
  try {
    id = decodeURIComponent(hash.replace(/^#/, ''));
  } catch {
    return () => {}; // A malformed hash ("#%") is not an anchor on this site.
  }
  let frame = 0;
  // shortcut: gives up after 8s so a very slow page never jumps once the guest is reading; a later mount is not revealed.
  const giveUpAt = performance.now() + 8000;
  let scrolled: HTMLElement | null = null;
  const attempt = () => {
    const target = scrolled ?? (id ? document.getElementById(id) : null);
    if (target && !scrolled) {
      target.scrollIntoView({ behavior, block: 'start' });
      scrolled = target;
    }
    if (target) {
      const focusable = target.querySelector<HTMLElement>('form') ?? target;
      focusable.focus({ preventScroll: true });
      // Focus is refused while the first-load intro keeps the page inert; try again next frame.
      if (document.activeElement === focusable) return;
    }
    if (id && performance.now() < giveUpAt) frame = requestAnimationFrame(attempt);
  };
  attempt();
  return () => cancelAnimationFrame(frame);
}
