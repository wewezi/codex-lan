(() => {
  const modules = globalThis.CodexWebModules ||= {};
  modules.createUi = ({ isConnected, retryConnection, postMessage, navigate, currentRoute, setProjectDirectory, attachments, drafts, reload, addContextFile, chatFilter, setChatFilter }) => {
    let statusUi;
    let featureUi;
    modules.dismissFeatureNotice = () => { if (featureUi) featureUi.panel.hidden = true; };
    let attachmentPicker;
    let workspacePicker;
    let projectTools;
    let settingsBack;
    let settingsObserver;
    let installEntry;
    let disposeInstallEntry;
    const appInstaller = modules.createAppInstaller({ showFeature });
    let inSettings = false;
    let inDiff = false;
    let settingsReturnRoute = '/';
    let diffReturnRoute = '/';
    const settingsReturnKey = 'codex-local-settings-return-route';
    const diffReturnKey = 'codex-local-diff-return-route';
    try {
      const saved = sessionStorage.getItem(settingsReturnKey);
      if (typeof saved === 'string' && saved.startsWith('/') && !saved.startsWith('//') && !/^\/settings(?:\/|$)/.test(saved)) settingsReturnRoute = saved;
      const diffSaved = sessionStorage.getItem(diffReturnKey);
      if (typeof diffSaved === 'string' && diffSaved.startsWith('/') && !diffSaved.startsWith('//') && !/^\/(?:diff|settings)(?:\/|$)/.test(diffSaved)) diffReturnRoute = diffSaved;
    } catch {}
    let statusText = '正在连接电脑…';
    let showRetry = false;
    function updateStatus(text, retry = false) {
      statusText = text;
      showRetry = retry;
      document.documentElement.dataset.codexConnectionState = isConnected() ? 'ready' : 'waiting';
      const root = document.getElementById?.('root');
      if (root) root.inert = !isConnected();
      workspacePicker?.syncButton();
      if (statusUi) {
        statusUi.panel.hidden = isConnected();
        statusUi.text.textContent = text;
        statusUi.retry.hidden = !retry;
        statusUi.shield.hidden = isConnected();
      }
    }
    function showAttachmentRecoveryNotice(prefix = '') {
      const count = attachments.savedFiles().length;
      if (!count || !isConnected()) return;
      showFeature(`${prefix}已保留 ${count} 个附件。打开添加附件窗口后，可直接恢复，无需重新上传。`, {
        label: '恢复附件',
        action() {
          const composer = document.querySelector?.('[data-codex-composer-root]');
          const control = composer?.querySelector('button[aria-label="添加文件等内容"], button[aria-label="Add files and more"], button[aria-label="Add files and photos"]');
          if (control && !control.disabled) control.click();
          showFeature('在输入框的添加附件菜单中选择添加文件，然后在弹窗里点击“恢复附件”。');
        },
      });
    }
    function closeLocalDialogs() {
      modules.nativeUi?.closeAll();
      attachmentPicker?.close();
      for (const dialog of document.querySelectorAll?.('.codex-project-dialog[open]') || []) {
        // Copying an unsaved draft must remain available even while offline.
        if (!dialog.classList.contains('codex-draft-backup')) dialog.close();
      }
    }
    function mountConnectionUi() {
      const shield = document.createElement('div');
      shield.className = 'codex-connection-shield';
      shield.setAttribute('aria-hidden', 'true');
      const panel = document.createElement('section');
      panel.className = 'codex-connection-status';
      panel.setAttribute('role', 'status');
      panel.setAttribute('aria-live', 'polite');
      const text = document.createElement('span');
      const retry = document.createElement('button');
      retry.textContent = '立即重试';
      retry.addEventListener('click', retryConnection);
      panel.append(text, retry);
      document.body.append(shield, panel);
      statusUi = { shield, panel, text, retry };
      updateStatus(statusText, showRetry);
    }
    function showFeature(message, action) {
      if (!document.body) { document.addEventListener('DOMContentLoaded', () => showFeature(message, action), { once: true }); return; }
      if (!featureUi) {
        const panel = document.createElement('section');
        panel.className = 'codex-feature-notice';
        panel.setAttribute('role', 'status');
        const text = document.createElement('span');
        const close = document.createElement('button');
        close.textContent = '关闭';
        close.addEventListener('click', () => { panel.hidden = true; });
        const actionButton = document.createElement('button');
        panel.append(text, close, actionButton);
        document.body.append(panel);
        featureUi = { panel, text, actionButton };
      }
      featureUi.text.textContent = message;
      featureUi.panel.hidden = false;
      featureUi.actionButton.hidden = !action;
      featureUi.actionButton.textContent = action?.label || '';
      featureUi.actionButton.onclick = action?.action || null;
    }
    function showFilePreview(message) {
      if (projectTools) { projectTools.showPreview(message); return; }
      const dialog = document.createElement('dialog');
      dialog.className = 'codex-project-dialog codex-file-preview';
      dialog.setAttribute('aria-label', '文件预览');
      const heading = document.createElement('h2');
      heading.textContent = message.title || '文件预览';
      const path = document.createElement('div');
      path.className = 'codex-project-path';
      path.textContent = message.path;
      const content = document.createElement('pre');
      content.textContent = message.text;
      const detail = document.createElement('p');
      detail.textContent = [message.line ? `定位：第 ${message.line} 行` : '', message.truncated ? '文件较大，仅显示部分内容。' : ''].filter(Boolean).join(' · ');
      const close = document.createElement('button');
      close.textContent = '关闭';
      close.addEventListener('click', () => dialog.close());
      dialog.append(heading, path, content, detail, close);
      document.body.append(dialog);
      dialog.addEventListener('close', () => dialog.remove(), { once: true });
      dialog.showModal();
    }
    function showDraftBackup() {
      const text = drafts.backupText();
      const dialog = document.createElement('dialog');
      dialog.className = 'codex-project-dialog codex-draft-backup';
      dialog.setAttribute('aria-label', '保存草稿');
      const heading = document.createElement('h2');
      heading.textContent = '请先保存草稿';
      const detail = document.createElement('p');
      detail.textContent = '浏览器存储不可用，已暂停自动刷新。复制下面的草稿后，点击“刷新页面”继续。';
      const contents = document.createElement('textarea');
      contents.readOnly = true;
      contents.value = text;
      contents.rows = 10;
      contents.setAttribute('aria-label', '未保存的草稿');
      const refresh = document.createElement('button');
      refresh.textContent = '刷新页面';
      refresh.addEventListener('click', reload);
      dialog.append(heading, detail, contents, refresh);
      document.body.append(dialog);
      dialog.showModal();
    }
    function showAttachmentPicker(message) {
      attachmentPicker?.close();
      const options = message.options || {};
      setProjectDirectory(message.projectDirectory || options.projectDirectory);
      const uploadController = new AbortController();
      const dialog = document.createElement('dialog');
      dialog.className = 'codex-project-dialog codex-attachment-picker';
      dialog.setAttribute('aria-label', '选择附件');
      const heading = document.createElement('h2');
      heading.textContent = options.pickerTitle || '选择附件';
      const detail = document.createElement('p');
      detail.textContent = '从当前设备选择文件，发送到这台电脑。每个文件最多 20 MB，一次最多 10 个。';
      const input = document.createElement('input');
      input.type = 'file';
      input.hidden = true;
      input.multiple = options.allowMultiple !== false;
      const extensions = Array.isArray(options.acceptedFileExtensions) ? options.acceptedFileExtensions : [];
      input.accept = options.imagesOnly ? 'image/*' : extensions.map(extension => extension.startsWith('.') ? extension : `.${extension}`).join(',');
      const progress = document.createElement('p');
      progress.setAttribute('role', 'status');
      const select = document.createElement('button');
      select.textContent = '选择文件';
      select.addEventListener('click', () => input.click());
      const cancel = document.createElement('button');
      cancel.textContent = '取消';
      cancel.addEventListener('click', () => dialog.close());
      const actions = document.createElement('div');
      actions.className = 'codex-project-actions';
      actions.append(select, cancel);
      dialog.append(heading, detail, input, progress, actions);
      document.body.append(dialog);
      attachmentPicker = dialog;
      let answered = false;
      function answer(result) {
        if (answered) return;
        answered = true;
        if (result.files?.length) attachments.saveSelection(result.files);
        postMessage({ type: 'local-attachment-picker-result', requestId: message.requestId, ...result });
        dialog.close();
      }
      dialog.addEventListener('close', () => {
        if (!answered) answer({ files: [] });
        uploadController.abort();
        if (attachmentPicker === dialog) attachmentPicker = null;
        dialog.remove();
      }, { once: true });
      const saved = attachments.savedFiles();
      const allowedExtensions = new Set(extensions.map(extension => extension.replace(/^\./, '').toLowerCase()));
      const candidates = saved.filter(file => {
        const extension = file.label.split('.').at(-1).toLowerCase();
        return (!options.imagesOnly || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'heic', 'heif'].includes(extension))
          && (!allowedExtensions.size || allowedExtensions.has(extension));
      }).slice(options.allowMultiple === false ? -1 : -10);
      if (candidates.length) {
        const heading = document.createElement('h2');
        heading.textContent = '恢复已上传附件';
        const savedList = document.createElement('div');
        savedList.className = 'codex-project-list';
        const selected = new Map();
        for (const file of candidates) {
          const label = document.createElement('label');
          label.className = 'codex-project-path';
          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.checked = true;
          checkbox.setAttribute('aria-label', `恢复 ${file.label}`);
          selected.set(file.fsPath, checkbox);
          const name = document.createElement('span');
          name.textContent = file.label;
          label.append(checkbox, name);
          savedList.append(label);
        }
        const restore = document.createElement('button');
        restore.textContent = '恢复附件';
        restore.addEventListener('click', () => {
          const files = candidates.filter(file => selected.get(file.fsPath).checked);
          if (!files.length) { progress.textContent = '请先选择要恢复的附件。'; return; }
          answer({ files });
          if (featureUi) featureUi.panel.hidden = true;
        });
        const clear = document.createElement('button');
        clear.textContent = '清除附件备份';
        clear.addEventListener('click', () => {
          attachments.clearBackup();
          heading.hidden = true;
          savedList.hidden = true;
          restore.hidden = true;
          clear.hidden = true;
        });
        const savedActions = document.createElement('div');
        savedActions.className = 'codex-project-actions';
        savedActions.append(restore, clear);
        dialog.append(heading, savedList, savedActions);
      }
      input.addEventListener('change', async () => {
        const files = Array.from(input.files || []);
        if (!files.length) return;
        select.disabled = true;
        try {
          if (files.length > 10 || (!input.multiple && files.length > 1)) throw new Error('请选择允许数量的文件，一次最多 10 个。');
          if (files.some(file => file.size > 20 * 1024 * 1024)) throw new Error('每个附件不能超过 20 MB，请选择较小的文件。');
          const uploaded = [];
          for (const [index, file] of files.entries()) {
            if (answered || !isConnected()) return;
            progress.textContent = `正在上传 ${index + 1}/${files.length}：${file.name}`;
            const response = await fetch(`/api/attachments?name=${encodeURIComponent(file.name)}`, {
              method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file, signal: uploadController.signal,
            });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || '附件上传失败，请重试。');
            uploaded.push(result);
          }
          if (!answered && isConnected()) answer({ files: uploaded });
        } catch (error) {
          if (answered) return;
          const text = error instanceof Error && !/^Failed to fetch|fetch failed|NetworkError/.test(error.message) ? error.message : '附件上传失败，请检查网络连接。';
          showFeature(text);
          answer({ error: text });
        }
      });
      dialog.showModal();
    }
    function syncSettingsBack() {
      if (!settingsBack) return;
      if (!inSettings) {
        disposeInstallEntry?.();
        disposeInstallEntry = null;
        installEntry?.remove();
        installEntry = null;
      }
      if (!inSettings && !inDiff) { settingsBack.remove(); return; }
      const label = inDiff ? '← 返回' : '← 返回聊天';
      if (settingsBack.textContent !== label) settingsBack.textContent = label;
      settingsBack.className = `codex-settings-back no-drag${inDiff ? ' codex-diff-back' : ''}`;
      const slot = document.querySelector?.(inDiff ? '#root .flex.items-center.justify-between.py-2.ps-6.pe-2' : '#root [data-codex-history-swipe-page] .draggable[class~="extension:h-toolbar-sm"]');
      if (slot && settingsBack.parentElement !== slot) slot.prepend(settingsBack);
      if (inSettings && slot && modules.nativeUi?.mountAppInstallEntry) {
        if (!installEntry) {
          installEntry = document.createElement('span');
          installEntry.className = 'codex-install-entry no-drag';
          disposeInstallEntry = modules.nativeUi.mountAppInstallEntry(installEntry, appInstaller);
        }
        if (installEntry.parentElement !== slot) slot.append(installEntry);
      }
    }
    function updateRoute(route, previousRoute) {
      inSettings = /^\/settings(?:\/|$)/.test(route);
      inDiff = /^\/diff(?:\/|$)/.test(route);
      if (inSettings && typeof previousRoute === 'string' && previousRoute.startsWith('/') && !previousRoute.startsWith('//') && !/^\/settings(?:\/|$)/.test(previousRoute)) {
        settingsReturnRoute = previousRoute;
        try { sessionStorage.setItem(settingsReturnKey, settingsReturnRoute); } catch {}
      }
      if (inDiff && typeof previousRoute === 'string' && previousRoute.startsWith('/') && !previousRoute.startsWith('//') && !/^\/(?:diff|settings)(?:\/|$)/.test(previousRoute)) {
        diffReturnRoute = previousRoute;
        try { sessionStorage.setItem(diffReturnKey, diffReturnRoute); } catch {}
      }
      const root = document.getElementById?.('root');
      if ((inSettings || inDiff) && root && globalThis.MutationObserver) {
        settingsObserver ||= new MutationObserver(syncSettingsBack);
        settingsObserver.observe(root, { childList: true, subtree: true });
      } else settingsObserver?.disconnect();
      syncSettingsBack();
    }
    async function initializeWorkspace() {
      const current = await fetch('/api/workspace').then(response => response.json());
      workspacePicker.setDirectory(current.directory);
      showAttachmentRecoveryNotice();
    }
    function initialize() {
      document.documentElement.lang = 'zh-CN';
      document.documentElement.dataset.theme = 'dark';
      document.documentElement.dataset.codexWindowType = 'extension';
      appInstaller.initialize();
      document.addEventListener('DOMContentLoaded', () => {
        document.body.classList.add('vscode-dark');
        document.body.dataset.vscodeThemeKind = 'vscode-dark';
        document.body.dataset.vscodeThemeName = 'Default Dark Modern';
        attachments.installChipObserver(document);
        mountConnectionUi();
        projectTools = modules.createProjectTools({ isConnected, addContextFile, navigate, showFeature });
        workspacePicker = modules.createWorkspacePicker({
          isConnected, setProjectDirectory, showFeature,
          chatFilter, setChatFilter, openProjectTools: mode => projectTools.open(mode),
          async beforeSwitch() {
            // Allow the original composer's debounced edits to reach the bridge.
            await new Promise(resolve => setTimeout(resolve, 300));
            if (drafts.hasPending() && !drafts.saveRecovery()) { showDraftBackup(); return false; }
            return true;
          },
          reload() {
            if (drafts.hasPending() && !drafts.saveRecovery()) { showDraftBackup(); return; }
            reload();
          },
        });
        workspacePicker.initialize();
        settingsBack = document.createElement('button');
        settingsBack.type = 'button';
        settingsBack.className = 'codex-settings-back no-drag';
        settingsBack.textContent = '← 返回聊天';
        settingsBack.setAttribute('aria-label', '返回聊天');
        settingsBack.addEventListener('click', () => navigate(inDiff ? diffReturnRoute : settingsReturnRoute));
        window.addEventListener('pagehide', () => {
          settingsObserver?.disconnect();
          disposeInstallEntry?.();
          installEntry?.remove();
        }, { once: true });
        updateRoute(currentRoute());
        initializeWorkspace().catch(() => {});
      });
    }
    return { initialize, updateStatus, updateRoute, closeLocalDialogs, showFeature, showFilePreview, showDraftBackup, showAttachmentPicker, showAttachmentRecoveryNotice };
  };
})();
