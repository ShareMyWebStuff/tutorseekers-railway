import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { createDraftSelectionRetention } from "../src/lib/messaging/client/draft-selection.js";

test("overlapping batch and selected checks preserve the original caret instead of recapturing a hidden empty editor", () => {
  const dom = new JSDOM("<textarea></textarea>"); const editor = dom.window.document.querySelector("textarea")!;
  const state = createDraftSelectionRetention(); editor.value = "A fictional multiline draft\nkeeps its selected text."; editor.focus(); editor.setSelectionRange(7, 22, "backward");
  state.capture("B", editor); const body = editor.value;
  editor.value = ""; editor.readOnly = true; state.restore("B", true, editor);
  // The batch has verified B, but a held selected summary still masks it.
  state.capture("B", editor); editor.value = body; editor.readOnly = false;
  state.restore("B", false, dom.window.document.activeElement);
  assert.equal(editor.selectionStart, 7); assert.equal(editor.selectionEnd, 22); assert.equal(editor.selectionDirection, "backward");
  dom.window.close();
});

test("selection restoration never steals changed focus and discards obsolete navigation state", () => {
  const dom = new JSDOM("<textarea></textarea><button>Different action</button>"); const document = dom.window.document; const editor = document.querySelector("textarea")!; const button = document.querySelector("button")!;
  const state = createDraftSelectionRetention(); editor.value = "Fictional authorized draft"; editor.focus(); editor.setSelectionRange(3, 8); state.capture("A", editor);
  button.focus(); editor.setSelectionRange(0, 0); state.restore("A", false, document.activeElement);
  assert.equal(document.activeElement, button); assert.equal(editor.selectionStart, 0);
  editor.focus(); state.capture("A", editor); state.restore("B", false, editor); editor.setSelectionRange(4, 9); state.restore("A", false, editor);
  assert.equal(editor.selectionStart, 4); assert.equal(editor.selectionEnd, 9); dom.window.close();
});

test("discard clears only matching selection metadata and complete cleanup prevents restoration", () => {
  const dom = new JSDOM("<textarea></textarea>"); const editor = dom.window.document.querySelector("textarea")!; const state = createDraftSelectionRetention();
  editor.value = "Fictional B draft"; editor.focus(); editor.setSelectionRange(2, 6); state.capture("B", editor); state.discard("A"); editor.setSelectionRange(0, 0); state.restore("B", false, editor);
  assert.equal(editor.selectionStart, 2); assert.equal(editor.selectionEnd, 6);
  state.capture("B", editor); state.discard(); editor.setSelectionRange(0, 0); state.restore("B", false, editor); assert.equal(editor.selectionStart, 0); dom.window.close();
});
