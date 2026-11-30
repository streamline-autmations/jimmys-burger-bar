/**
 * Scroll to an in-page anchor such as "#book" once it exists (a lazy page can
 * mount a few frames after the route changes), then move focus to the form
 * inside it so keyboard and screen-reader users land on it too. Focus goes to
 * the form, not a field, so a phone does not throw its keyboard up.
 * Returns a cancel function for effect cleanup.
 */
export function revealAnchor(hash: string, behavior: ScrollBehavior = 'smooth'): () => void {
  const id = decodeURIComponent(hash.replace(/^#/, ''));
  let frame = 0;
  // A lazy page on a slow phone connection can take seconds to arrive.
  const giveUpAt = performance.now() + 8000;
  const attempt = () => {
    const target = id ? document.getElementById(id) : null;
    if (!target) {
      if (id && performance.now() < giveUpAt) frame = requestAnimationFrame(attempt);
      return;
    }
    target.scrollIntoView({ behavior, block: 'start' });
    target.querySelector<HTMLElement>('form')?.focus({ preventScroll: true });
  };
  attempt();
  return () => cancelAnimationFrame(frame);
}
