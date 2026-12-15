export const historyNearBottomPixels = 100;

export type HistoryViewport = Readonly<{ top: number; nearBottom: boolean; anchorId: string | null; anchorOffset: number }>;
const messageBounds = (message: HTMLElement) => (message.querySelector<HTMLElement>("[data-message-content]") ?? message.querySelector<HTMLElement>("article") ?? message).getBoundingClientRect();

// An actual visible message is the anchor. Height differences alone cannot
// distinguish an earlier-page prepend from simultaneous incoming messages.
export function captureHistoryViewport(element: HTMLElement): HistoryViewport {
  const bounds = element.getBoundingClientRect();
  const anchor = Array.from(element.querySelectorAll<HTMLElement>("[data-message-id]")).find((message) => {
    const rectangle = messageBounds(message);
    return rectangle.bottom > bounds.top && rectangle.top < bounds.bottom;
  });
  return {
    top: element.scrollTop,
    nearBottom: element.scrollHeight - element.clientHeight - element.scrollTop <= historyNearBottomPixels,
    anchorId: anchor?.dataset.messageId ?? null,
    anchorOffset: anchor ? messageBounds(anchor).top - bounds.top : 0,
  };
}

export function preserveHistoryViewport(element: HTMLElement, previous: HistoryViewport): void {
  const anchor = Array.from(element.querySelectorAll<HTMLElement>("[data-message-id]")).find((message) => message.dataset.messageId === previous.anchorId);
  element.scrollTop = anchor
    ? element.scrollTop + messageBounds(anchor).top - element.getBoundingClientRect().top - previous.anchorOffset
    : previous.top;
}
