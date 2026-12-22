import { flushSync } from "react-dom";

export type ViewTransitionKind = "theme" | "view";

type DocumentWithViewTransition = Document & {
  startViewTransition?: (callback: () => void) => { finished: Promise<void> };
};
const transitionOwners = new WeakMap<Document, symbol>();

export function prefersReducedMotion(): boolean {
  try {
    return typeof window !== "undefined"
      && (window.document.documentElement.dataset.desktopMotion === "reduce" ||
        (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches));
  } catch {
    return false;
  }
}

/**
 * Runs a state update inside a native Chromium View Transition when available
 * and motion is enabled; falls back synchronously otherwise.
 */
export function withViewTransition(update: () => void, kind: ViewTransitionKind = "view"): void {
  if (typeof document === "undefined" || prefersReducedMotion()) {
    update();
    return;
  }
  const doc = document as DocumentWithViewTransition;
  if (typeof doc.startViewTransition !== "function" || doc.visibilityState !== "visible") {
    update();
    return;
  }
  const root = doc.documentElement;
  const owner = Symbol();
  transitionOwners.set(doc, owner);
  root.dataset.transitionKind = kind;
  const clear = () => {
    if (transitionOwners.get(doc) !== owner) return;
    transitionOwners.delete(doc);
    delete root.dataset.transitionKind;
  };
  try {
    const transition = doc.startViewTransition(() => {
      flushSync(update);
    });
    void transition.finished
      .catch(() => undefined)
      .finally(clear);
  } catch {
    clear();
    update();
  }
}
