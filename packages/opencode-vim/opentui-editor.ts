import type { EditBufferRenderable } from "@opentui/core"
import type { VimEditor } from "./editor-actions.ts"

type PromptEditor = VimEditor & Pick<EditBufferRenderable, "insertText">
const editors = new WeakMap<EditBufferRenderable, PromptEditor>()

/** OpenTUI counts display cells. The editing engine uses indices into plainText. */
export function promptEditor(host: EditBufferRenderable): PromptEditor {
  const existing = editors.get(host)
  if (existing) return existing
  const buffer = host.editBuffer
  const editor: PromptEditor = {
    get plainText() {
      return host.plainText
    },
    get lineCount() {
      return host.lineCount
    },
    get cursorOffset() {
      return buffer.cellOffsetToStringIndex(host.cursorOffset)
    },
    set cursorOffset(index) {
      host.cursorOffset = buffer.stringIndexToCellOffset(index)
    },
    getSelection() {
      const selection = host.getSelection()
      return selection
        ? {
            start: buffer.cellOffsetToStringIndex(selection.start),
            end: buffer.cellOffsetToStringIndex(selection.end),
          }
        : null
    },
    setSelection(start, end) {
      host.setSelection(
        buffer.stringIndexToCellOffset(start),
        buffer.stringIndexToCellOffset(end),
      )
    },
    hasSelection: () => host.hasSelection(),
    clearSelection: () => host.clearSelection(),
    moveCursorLeft: (opts) => host.moveCursorLeft(opts),
    moveCursorRight: (opts) => host.moveCursorRight(opts),
    moveCursorUp: (opts) => host.moveCursorUp(opts),
    moveCursorDown: (opts) => host.moveCursorDown(opts),
    moveWordForward: (opts) => host.moveWordForward(opts),
    moveWordBackward: (opts) => host.moveWordBackward(opts),
    insertText: (text) => host.insertText(text),
    setText: (text) => host.setText(text),
    replaceText: (text) => host.replaceText(text),
    undo: () => host.undo(),
    redo: () => host.redo(),
  }
  editors.set(host, editor)
  return editor
}
