type Bounds = Readonly<{ top: number; bottom: number; left: number; right: number }>;
export type LongMessageProgress = Readonly<{ height: number; bottom: number }>;
export type ReadViewport = Readonly<{ bounds: Bounds; height: number; width: number; meaningful: boolean }>;
const fraction = .6;
const width = (rectangle: Bounds) => Math.max(0, rectangle.right - rectangle.left);
const height = (rectangle: Bounds) => Math.max(0, rectangle.bottom - rectangle.top);
const intersect = (first: Bounds, second: Bounds): Bounds => ({ top: Math.max(first.top, second.top), bottom: Math.min(first.bottom, second.bottom), left: Math.max(first.left, second.left), right: Math.min(first.right, second.right) });

function displayed(element: HTMLElement, style: CSSStyleDeclaration): boolean {
  return !element.hidden && !element.inert && !element.hasAttribute("inert") && element.getAttribute("aria-hidden") !== "true"
    && style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse"
    && style.contentVisibility !== "hidden" && !(Number.parseFloat(style.opacity) <= 0);
}

/** Client dimensions exclude borders and scrollbars; scaling keeps transformed
 * scroll containers in the same coordinate system as browser rectangles. */
function scrollViewport(element: HTMLElement): Bounds {
  const rectangle = element.getBoundingClientRect();
  const scaleX = element.offsetWidth > 0 ? rectangle.width / element.offsetWidth : 1;
  const scaleY = element.offsetHeight > 0 ? rectangle.height / element.offsetHeight : 1;
  const left = rectangle.left + element.clientLeft * scaleX, top = rectangle.top + element.clientTop * scaleY;
  return { left, top, right: left + element.clientWidth * scaleX, bottom: top + element.clientHeight * scaleY };
}

function clip(bounds: Bounds, element: HTMLElement, style: CSSStyleDeclaration): Bounds | null {
  // Nonrectangular CSS clips cannot prove a rectangular readable region.
  // Explicit mark-all remains available for such a custom presentation.
  if (style.clipPath && style.clipPath !== "none" || style.clip && style.clip !== "auto") return null;
  const paint = /(?:^|\s)(?:paint|strict|content)(?:\s|$)/.test(style.contain);
  const clipped = /^(?:auto|scroll|hidden|clip|overlay)$/;
  const x = paint || clipped.test(style.overflowX || style.overflow), y = paint || clipped.test(style.overflowY || style.overflow);
  if (!x && !y) return bounds;
  const viewport = scrollViewport(element);
  return { left: x ? Math.max(bounds.left, viewport.left) : bounds.left, right: x ? Math.min(bounds.right, viewport.right) : bounds.right, top: y ? Math.max(bounds.top, viewport.top) : bounds.top, bottom: y ? Math.min(bounds.bottom, viewport.bottom) : bounds.bottom };
}

export function conversationReadViewport(history: HTMLElement): ReadViewport | null {
  const usable = scrollViewport(history);
  const visual = window.visualViewport;
  const browser = visual ? intersect({ top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth }, { top: visual.offsetTop, bottom: visual.offsetTop + visual.height, left: visual.offsetLeft, right: visual.offsetLeft + visual.width }) : { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth };
  const availableHeight = Math.min(height(usable), height(browser)), availableWidth = Math.min(width(usable), width(browser));
  if (!(availableHeight > 0 && availableWidth > 0)) return null;
  let bounds: Bounds | null = intersect(usable, browser);
  for (let element: HTMLElement | null = history; element && bounds; element = element.parentElement) {
    const style = window.getComputedStyle(element);
    if (!displayed(element, style)) return null;
    bounds = clip(bounds, element, style);
  }
  if (!bounds || height(bounds) <= 0 || width(bounds) <= 0) return null;
  return {
    bounds, height: availableHeight, width: availableWidth,
    meaningful: availableHeight >= 96 && availableWidth >= 96
      && height(bounds) >= availableHeight * fraction && width(bounds) >= availableWidth * fraction,
  };
}

/** Ordinary bubbles always use their own rendered dimensions, never a clipped
 * history denominator. Long bubbles require a meaningful viewport and a single
 * contiguous viewed prefix from their top through their bottom. Each extending
 * sample exposes at least 60% of available history height and bubble width.
 * The one-number prefix is bounded regardless of message length or scrolling. */
export function observeReadableMessage(article: HTMLElement, history: HTMLElement, viewport: ReadViewport, prior?: LongMessageProgress): Readonly<{ read: boolean; progress?: LongMessageProgress }> {
  const rectangle = article.getBoundingClientRect();
  if (!(rectangle.height > 0 && rectangle.width > 0)) return { read: false };
  let bounds: Bounds | null = viewport.bounds;
  for (let element: HTMLElement | null = article; element && element !== history && bounds; element = element.parentElement) {
    const style = window.getComputedStyle(element);
    if (!displayed(element, style)) return { read: false };
    bounds = clip(bounds, element, style);
  }
  if (!bounds) return { read: false };
  const visible = intersect(rectangle, bounds);
  if (width(visible) < rectangle.width * fraction) return { read: false };
  if (rectangle.height <= viewport.height) return { read: height(visible) >= rectangle.height * fraction };
  const progress = prior?.height === rectangle.height ? prior : { height: rectangle.height, bottom: 0 };
  if (!viewport.meaningful || height(visible) < viewport.height * fraction) return { read: false, progress };
  const start = visible.top - rectangle.top, end = Math.min(rectangle.height, visible.bottom - rectangle.top);
  const next = start <= progress.bottom + .5 ? { height: rectangle.height, bottom: Math.max(progress.bottom, end) } : progress;
  return { read: next.bottom >= rectangle.height - .5, progress: next };
}
