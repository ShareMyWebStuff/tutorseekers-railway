type Selection = { id: string; element: HTMLTextAreaElement; start: number; end: number; direction: "forward" | "backward" | "none"; scrollTop: number };

// Retain positions only, never a copy of draft text, through permission checks.
export function createDraftSelectionRetention() {
  let selection: Selection | null = null;
  return {
    capture(id: string, element: HTMLTextAreaElement) {
      if (selection?.id === id && selection.element === element) return;
      selection = { id, element, start: element.selectionStart, end: element.selectionEnd, direction: element.selectionDirection, scrollTop: element.scrollTop };
    },
    discard(id?: string) { if (!id || selection?.id === id) selection = null; },
    restore(id: string | null, pending: boolean, activeElement: Element | null) {
      if (!selection || pending) return;
      const snapshot = selection; selection = null;
      if (id === snapshot.id && activeElement === snapshot.element && snapshot.element.isConnected) {
        snapshot.element.setSelectionRange(snapshot.start, snapshot.end, snapshot.direction);
        snapshot.element.scrollTop = snapshot.scrollTop;
      }
    },
  };
}
