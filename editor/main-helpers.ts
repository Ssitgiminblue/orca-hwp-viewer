export function createDocumentBridgeState() {
  return {
    detectInitialColorScheme(): 'light' | 'dark' {
      if (typeof document !== 'undefined' && document.documentElement.classList.contains('light')) {
        return 'light';
      }
      return 'dark';
    }
  };
}
