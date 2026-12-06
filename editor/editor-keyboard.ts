/** Resolves editor shortcuts while preserving the host's default save handling. */
export function editorKeyCommand(
  event: KeyboardEvent,
  hasDocument: boolean,
  hasCaret: boolean,
  editable: boolean
) {
  if (event.isComposing || event.keyCode === 229) return;
  let command;
  if (event.metaKey || event.ctrlKey) {
    switch (event.key.toLowerCase()) {
      case 's':
        return 'flush';
      case 'f':
        command = 'find';
        break;
      case 'h':
        command = 'replace';
        break;
    }
    if (!command && hasDocument) {
      switch (event.key.toLowerCase()) {
        case 'z':
          command = event.shiftKey ? 'redo' : 'undo';
          break;
        case 'y':
          command = 'redo';
          break;
        case 'a':
          command = 'select';
          break;
        case 'b':
          command = 'bold';
          break;
        case 'i':
          command = 'italic';
          break;
        case 'u':
          command = 'underline';
          break;
      }
    }
  }
  if (!command && hasDocument && hasCaret) {
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'ArrowUp':
      case 'ArrowDown':
      case 'Home':
      case 'End':
        command = 'move';
        break;
      case 'Enter':
      case 'Backspace':
      case 'Delete':
      case 'Tab':
        if (editable) command = event.key;
    }
  }
  if (command) event.preventDefault();
  return command;
}
