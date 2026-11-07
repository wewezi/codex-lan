(() => {
  const modules = globalThis.CodexWebModules ||= {};
  modules.createProjectTools = options => ({
    open(mode = 'files') {
      if (!options.isConnected()) return;
      if (!modules.nativeUi) { options.showFeature('文件浏览组件尚未加载，请刷新页面。'); return; }
      return modules.nativeUi.openProjectTools({ ...options, mode });
    },
    showPreview(file) {
      if (!modules.nativeUi) { options.showFeature('文件预览组件尚未加载，请刷新页面。'); return; }
      return modules.nativeUi.showPreview({ ...options, file });
    },
  });
})();
