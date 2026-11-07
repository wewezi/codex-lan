(() => {
  const modules = globalThis.CodexWebModules ||= {};
  modules.createWorkspacePicker = options => {
    let button;
    let observer;
    let picker;
    let directory;
    const folderIcon = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M2 3.25h3.5l1.5 1.5h7v7.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-9Z" stroke="currentColor" stroke-width="1.05" stroke-linejoin="round"/><path d="M2 6.25h12" stroke="currentColor" stroke-width="1.05"/></svg>';

    function setDirectory(value) {
      if (typeof value !== 'string' || !value) return;
      directory = value;
      options.setProjectDirectory(value);
      if (button) button.title = `选择工作区：${directory}`;
    }

    function syncButton() {
      if (!button) return;
      const history = document.querySelector?.('#root .draggable button[aria-label^="最近聊天"], #root .draggable button[aria-label^="Recent chats"]');
      if (!history) { button.remove(); return; }
      const className = `${history.className} codex-workspace-button`;
      if (button.className !== className) button.className = className;
      const anchor = history.closest('[aria-haspopup="menu"]') || history;
      if (button.nextElementSibling !== anchor) anchor.parentElement.insertBefore(button, anchor);
      button.disabled = !options.isConnected();
    }

    function openPicker() {
      if (!options.isConnected()) return;
      if (picker?.open) { picker.focus(); return; }
      if (!modules.nativeUi) { options.showFeature('工作区组件尚未加载，请刷新页面。'); return; }
      picker = modules.nativeUi.openWorkspacePicker({ ...options, directory, setDirectory,
        onClose() { picker = null; } });
    }

    function initialize() {
      button = document.createElement('button');
      button.type = 'button';
      button.className = 'codex-workspace-button no-drag';
      button.setAttribute('aria-label', '选择工作区');
      button.setAttribute('aria-haspopup', 'dialog');
      button.title = '选择工作区';
      button.innerHTML = folderIcon;
      button.addEventListener('click', openPicker);
      const root = document.getElementById?.('root');
      if (root && globalThis.MutationObserver) {
        observer = new MutationObserver(syncButton);
        observer.observe(root, { childList: true, subtree: true });
      }
      syncButton();
      window.addEventListener('pagehide', () => { observer?.disconnect(); picker?.close(); }, { once: true });
    }

    return { initialize, setDirectory, syncButton };
  };
})();
