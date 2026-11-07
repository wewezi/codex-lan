const pathName = value => String(value || '').split(/[\\/]/).filter(Boolean).at(-1) || value || '未选择工作区';
const pathKey = value => String(value || '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
const samePath = (first, second) => Boolean(first && second) && pathKey(first) === pathKey(second);
const readableError = error => error instanceof TypeError ? '无法连接电脑，请检查网络后重试。' : error?.message || '读取失败，请重试。';

async function readJson(url, options) {
  const response = await fetch(url, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '无法读取工作区，请重试。');
  return result;
}

function breadcrumbs(directory, root) {
  if (!directory) return [];
  const base = String(root || directory).replace(/[\\/]+$/, '');
  const normalized = String(directory).replaceAll('\\', '/').replace(/\/+$/, '');
  const normalizedBase = base.replaceAll('\\', '/');
  if (normalized.toLowerCase() !== normalizedBase.toLowerCase()
    && !normalized.toLowerCase().startsWith(normalizedBase.toLowerCase() + '/')) {
    return [{ name: pathName(directory), path: directory }];
  }
  const parts = normalized.slice(normalizedBase.length).split('/').filter(Boolean);
  const separator = base.includes('\\') ? '\\' : '/';
  let path = base;
  return [{ name: pathName(base), path: base }, ...parts.map(name => {
    path += separator + name;
    return { name, path };
  })];
}

export function createWorkspacePanel({ React, PanelDialog, Button, Input, Icon }) {
  const h = React.createElement;
  const { useEffect, useRef, useState, useId } = React;

  return function WorkspacePanel(props) {
    const propsRef = useRef(props);
    propsRef.current = props;
    const mounted = useRef(false);
    const contentRef = useRef(null);
    const workspaceController = useRef(null);
    const browseController = useRef(null);
    const locked = useRef(false);
    const workspaceLoadingRef = useRef(true);
    const browseLoadingRef = useRef(false);
    const workspaceRef = useRef(null);
    const directoryRef = useRef(props.directory || '');
    const browserRef = useRef({ path: '', parent: null, directories: [] });
    const tabRef = useRef('recent');
    const lastBrowse = useRef(null);
    const lastOperation = useRef(null);
    const focusAfterBrowse = useRef(false);
    const [directory, setLocalDirectory] = useState(props.directory || '');
    const [workspace, setWorkspace] = useState(null);
    const [workspaceLoading, setWorkspaceLoading] = useState(true);
    const [browseLoading, setBrowseLoading] = useState(false);
    const [busy, setBusy] = useState(false);
    const [operationText, setOperationText] = useState('');
    const [error, setError] = useState(null);
    const [tab, setTab] = useState('recent');
    const [browser, setBrowser] = useState(browserRef.current);
    const [inputValue, setInputValue] = useState(props.directory || '');
    const [recentFocus, setRecentFocus] = useState(0);
    const [directoryFocus, setDirectoryFocus] = useState(0);
    const id = 'codex-workspace-' + useId().replaceAll(':', '');
    const connected = () => typeof propsRef.current.isConnected === 'function'
      ? propsRef.current.isConnected() : propsRef.current.isConnected !== false;
    const filter = () => typeof propsRef.current.chatFilter === 'function'
      ? propsRef.current.chatFilter() : propsRef.current.chatFilter;

    function close() {
      if (!locked.current) propsRef.current.onClose?.();
    }

    async function loadWorkspace() {
      workspaceController.current?.abort();
      const controller = workspaceController.current = new AbortController();
      workspaceLoadingRef.current = true;
      setWorkspaceLoading(true);
      setError(null);
      try {
        const result = await readJson('/api/workspace', { signal: controller.signal });
        if (!mounted.current || controller.signal.aborted || workspaceController.current !== controller) return;
        if (typeof result.directory !== 'string' || typeof result.root !== 'string') throw new Error('工作区信息不完整，请重试。');
        const next = { root: result.root, recent: Array.isArray(result.recent)
          ? result.recent.filter(entry => entry && typeof entry.directory === 'string' && typeof entry.name === 'string') : [] };
        workspaceRef.current = next;
        directoryRef.current = result.directory;
        setWorkspace(next);
        setLocalDirectory(result.directory);
        setInputValue(result.directory);
        setRecentFocus(Math.max(0, next.recent.findIndex(entry => samePath(entry.directory, result.directory))));
        propsRef.current.setDirectory?.(result.directory);
        if (tabRef.current === 'browse' && !browserRef.current.path) browse(result.directory || result.root);
      } catch (failure) {
        if (mounted.current && !controller.signal.aborted && workspaceController.current === controller) {
          setError({ kind: 'workspace', text: readableError(failure) });
        }
      } finally {
        if (mounted.current && workspaceController.current === controller) {
          workspaceLoadingRef.current = false;
          setWorkspaceLoading(false);
        }
      }
    }

    async function browse(target, options = {}) {
      if (!mounted.current || locked.current || !target) return;
      browseController.current?.abort();
      const controller = browseController.current = new AbortController();
      lastBrowse.current = { target, options };
      focusAfterBrowse.current = Boolean(options.focusList);
      browseLoadingRef.current = true;
      setBrowseLoading(true);
      setError(null);
      try {
        const result = await readJson('/api/directories?path=' + encodeURIComponent(String(target).trim()), { signal: controller.signal });
        if (!mounted.current || controller.signal.aborted || browseController.current !== controller) return;
        if (typeof result.path !== 'string') throw new Error('文件夹信息不完整，请重试。');
        const next = { path: result.path, parent: typeof result.parent === 'string' ? result.parent : null,
          directories: Array.isArray(result.directories) ? result.directories.filter(entry => entry && typeof entry.path === 'string' && typeof entry.name === 'string') : [] };
        browserRef.current = next;
        setBrowser(next);
        setInputValue(result.path);
        setDirectoryFocus(0);
      } catch (failure) {
        if (mounted.current && !controller.signal.aborted && browseController.current === controller) {
          focusAfterBrowse.current = false;
          setError({ kind: 'browse', text: readableError(failure), invalidInput: Boolean(options.fromInput) });
        }
      } finally {
        if (mounted.current && browseController.current === controller) {
          browseLoadingRef.current = false;
          setBrowseLoading(false);
        }
      }
    }

    async function chooseDirectory(target) {
      if (!target || locked.current || workspaceLoadingRef.current || browseLoadingRef.current || !connected()) return;
      if (samePath(target, directoryRef.current)) { close(); return; }
      locked.current = true;
      lastOperation.current = { kind: 'directory', target };
      setBusy(true);
      setError(null);
      setOperationText('正在切换工作区…');
      try {
        if (propsRef.current.beforeSwitch && !await propsRef.current.beforeSwitch()) {
          propsRef.current.onClose?.();
          return;
        }
        if (!mounted.current || !connected()) return;
        // A submitted switch commits atomically on the server. Closing the
        // panel cancels reads, but must never abort this write.
        const result = await readJson('/api/workspace', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ directory: target }) });
        if (typeof result.directory !== 'string') throw new Error('工作区切换结果不完整，请刷新后确认。');
        propsRef.current.setDirectory?.(result.directory);
        directoryRef.current = result.directory;
        if (filter()) propsRef.current.setChatFilter?.(result.directory);
        propsRef.current.onClose?.();
        propsRef.current.reload?.();
      } catch (failure) {
        if (mounted.current) setError({ kind: 'operation', text: readableError(failure) });
        else propsRef.current.showFeature?.(readableError(failure));
      } finally {
        locked.current = false;
        if (mounted.current) { setBusy(false); setOperationText(''); }
      }
    }

    async function changeScope(filtered) {
      if (!directoryRef.current || locked.current || workspaceLoadingRef.current || !connected()) return;
      const nextFilter = filtered ? directoryRef.current : null;
      if (filtered ? samePath(filter(), nextFilter) : !filter()) return;
      locked.current = true;
      lastOperation.current = { kind: 'scope', filtered };
      setBusy(true);
      setError(null);
      setOperationText('正在更新聊天范围…');
      try {
        if (propsRef.current.beforeSwitch && !await propsRef.current.beforeSwitch()) {
          propsRef.current.onClose?.();
          return;
        }
        if (!mounted.current || !connected()) return;
        propsRef.current.setChatFilter?.(filtered ? directoryRef.current : null);
        propsRef.current.onClose?.();
        propsRef.current.reload?.();
      } catch (failure) {
        if (mounted.current) setError({ kind: 'operation', text: readableError(failure) });
        else propsRef.current.showFeature?.(readableError(failure));
      } finally {
        locked.current = false;
        if (mounted.current) { setBusy(false); setOperationText(''); }
      }
    }

    function changeTab(value) {
      if (locked.current || value === tabRef.current) return;
      tabRef.current = value;
      setTab(value);
      if (value === 'browse') {
        if (!workspaceLoadingRef.current && workspaceRef.current && !browserRef.current.path) {
          browse(directoryRef.current || workspaceRef.current.root);
        }
      } else {
        browseController.current?.abort();
        browseController.current = null;
        browseLoadingRef.current = false;
        focusAfterBrowse.current = false;
        setBrowseLoading(false);
        setError(previous => previous?.kind === 'browse' ? null : previous);
      }
    }

    function retry() {
      if (error?.kind === 'workspace') loadWorkspace();
      else if (error?.kind === 'browse' && lastBrowse.current) browse(lastBrowse.current.target, lastBrowse.current.options);
      else if (lastOperation.current?.kind === 'directory') chooseDirectory(lastOperation.current.target);
      else if (lastOperation.current?.kind === 'scope') changeScope(lastOperation.current.filtered);
    }

    function navigateTabs(event) {
      const tabs = ['recent', 'browse'];
      const index = tabs.indexOf(tabRef.current);
      const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? 1
        : event.key === 'ArrowRight' ? (index + 1) % 2 : event.key === 'ArrowLeft' ? (index + 1) % 2 : null;
      if (nextIndex == null || locked.current) return;
      event.preventDefault();
      const next = tabs[nextIndex];
      changeTab(next);
      event.currentTarget.querySelector(`[data-codex-workspace-tab="${next}"]`)?.focus();
    }

    function navigateRows(event, kind) {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const rows = Array.from(event.currentTarget.querySelectorAll('[data-codex-workspace-row]')).filter(row => !row.disabled);
      if (!rows.length) return;
      const target = event.target.closest?.('[data-codex-workspace-row]');
      const index = rows.indexOf(target);
      const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
        : event.key === 'ArrowDown' ? Math.min(index + 1, rows.length - 1) : Math.max(index - 1, 0);
      event.preventDefault();
      (kind === 'recent' ? setRecentFocus : setDirectoryFocus)(nextIndex);
      rows[nextIndex].focus();
    }

    useEffect(() => {
      mounted.current = true;
      loadWorkspace();
      return () => {
        mounted.current = false;
        workspaceController.current?.abort();
        browseController.current?.abort();
      };
    }, []);

    useEffect(() => {
      if (!browseLoading && tab === 'browse' && focusAfterBrowse.current) {
        focusAfterBrowse.current = false;
        const row = contentRef.current?.querySelector('[data-codex-workspace-row="directory"]');
        (row || contentRef.current?.querySelector('input[aria-label="文件夹路径"]'))?.focus();
      }
    }, [browseLoading, browser, tab]);

    const icon = (name, size = 16) => h(Icon, { name, size });
    const disabled = busy || workspaceLoading || !connected();
    const recent = workspace?.recent || [];
    const scope = filter();
    const invalidInput = Boolean(error?.kind === 'browse' && error.invalidInput);
    const canSelect = tab === 'browse' && browser.path && samePath(inputValue.trim(), browser.path)
      && !disabled && !browseLoading && !error;
    const tool = (label, name, mode) => h(Button, { color: 'ghostActive', size: 'compact', disabled,
      onClick: () => { if (!locked.current && connected()) { close(); propsRef.current.openProjectTools?.(mode); } } }, icon(name), label);
    const progress = text => h('div', { className: 'codex-native-workspace-status', role: 'status', 'aria-live': 'polite' }, icon('refresh'), h('span', null, text));
    const footer = h('div', { className: 'codex-native-workspace-footer' },
      busy ? progress(operationText) : tab === 'browse' && browser.path ? h('span', { className: 'codex-native-workspace-selection', title: browser.path }, pathName(browser.path)) : null,
      h('div', { className: 'codex-native-workspace-footer-actions' },
        h(Button, { color: 'ghostActive', size: 'dialogGhost', disabled: busy, onClick: close }, '取消'),
        tab === 'browse' ? h(Button, { color: 'primary', size: 'dialogAction', disabled: !canSelect,
          'aria-label': '选择此文件夹', onClick: () => { if (canSelect) chooseDirectory(browser.path); } }, '选择此文件夹') : null));

    return h(PanelDialog, { title: '选择工作区', description: '选择项目文件夹，新聊天将在该目录中工作。',
      className: 'codex-native-workspace-dialog', footer, onClose: close, busy,
      initialFocus: root => root.querySelector('[data-codex-workspace-tab][aria-selected="true"]') },
      h('div', { className: 'codex-native-workspace', ref: contentRef, 'aria-busy': workspaceLoading || browseLoading || busy },
        h('section', { className: 'codex-native-workspace-current', 'aria-label': '当前工作区' }, icon('folder', 20),
          h('div', { className: 'codex-native-workspace-row-main' },
            h('span', { className: 'codex-native-workspace-project-name' }, pathName(directory)),
            h('span', { className: 'codex-native-workspace-project-path', title: directory }, directory || '正在读取工作区…')),
          h('span', { className: 'codex-native-workspace-row-current' }, '当前')),
        h('div', { className: 'codex-native-workspace-project-tools' }, tool('浏览文件', 'file', 'files'), tool('查看改动', 'changes', 'changes')),
        h('div', { className: 'codex-native-workspace-chat-scope' }, h('span', null, '聊天范围'),
          h('div', { className: 'codex-native-workspace-segments', role: 'group', 'aria-label': '聊天范围' },
            h(Button, { color: 'ghostActive', size: 'compact', disabled, 'aria-pressed': samePath(scope, directory), onClick: () => changeScope(true) }, '当前项目聊天'),
            h(Button, { color: 'ghostActive', size: 'compact', disabled, 'aria-pressed': !scope, onClick: () => changeScope(false) }, '所有聊天'))),
        h('div', { className: 'codex-native-workspace-tabs', role: 'tablist', 'aria-label': '工作区来源', onKeyDown: navigateTabs },
          ...[['recent', '最近工作区'], ['browse', '浏览文件夹']].map(([value, label]) => h(Button, {
            key: value, color: 'ghostActive', size: 'compact', role: 'tab', id: `${id}-tab-${value}`, disabled: busy,
            'aria-selected': tab === value, 'aria-controls': `${id}-panel-${value}`, tabIndex: tab === value ? 0 : -1,
            'data-codex-workspace-tab': value, onClick: () => changeTab(value),
          }, label))),
        error ? h('div', { className: 'codex-native-workspace-status codex-native-workspace-status-error', id: `${id}-error`, role: 'alert' },
          h('span', null, error.text), h(Button, { color: 'ghostActive', size: 'compact', disabled: busy || workspaceLoading || browseLoading, onClick: retry }, '重试')) : null,
        h('div', { role: 'tabpanel', id: `${id}-panel-recent`, 'aria-labelledby': `${id}-tab-recent`, hidden: tab !== 'recent',
          className: 'codex-native-workspace-panel', tabIndex: recent.length ? undefined : 0 },
          workspaceLoading ? progress('正在读取工作区…') : workspace ? recent.length
            ? h('div', { className: 'codex-native-workspace-list codex-native-workspace-recent-list', role: 'list', 'aria-label': '最近工作区', onKeyDown: event => navigateRows(event, 'recent') },
              ...recent.map((entry, index) => {
                const current = samePath(entry.directory, directory);
                return h('div', { role: 'listitem', key: entry.directory }, h(Button, {
                  color: 'ghostActive', size: 'compact', className: 'codex-native-workspace-row', disabled,
                  'aria-label': `${entry.name} ${entry.directory}${current ? '，当前工作区' : ''}`,
                  'aria-current': current ? 'true' : undefined, 'data-current': current ? 'true' : undefined,
                  'data-codex-workspace-row': 'recent', tabIndex: index === recentFocus ? 0 : -1,
                  title: entry.directory, onFocus: () => setRecentFocus(index), onClick: () => chooseDirectory(entry.directory),
                }, icon('folder'), h('span', { className: 'codex-native-workspace-row-main' },
                  h('span', { className: 'codex-native-workspace-row-name' }, entry.name),
                  h('span', { className: 'codex-native-workspace-row-path' }, entry.directory)), icon(current ? 'check' : 'arrowRight')));
              }))
            : h('div', { className: 'codex-native-workspace-empty' }, icon('clock', 24), h('p', null, '暂无最近工作区'), h('span', null, '切换到“浏览文件夹”选择一个项目。')) : null),
        h('div', { role: 'tabpanel', id: `${id}-panel-browse`, 'aria-labelledby': `${id}-tab-browse`, hidden: tab !== 'browse', className: 'codex-native-workspace-panel codex-native-workspace-browser' },
          h('form', { className: 'codex-native-workspace-path-form', onSubmit: event => { event.preventDefault(); browse(inputValue.trim(), { fromInput: true, focusList: true }); } },
            h(Input, { value: inputValue, type: 'text', placeholder: '输入项目文件夹路径', 'aria-label': '文件夹路径', autoComplete: 'off', spellCheck: false,
              disabled: disabled || browseLoading, 'aria-invalid': invalidInput || undefined, 'aria-describedby': invalidInput ? `${id}-error` : undefined,
              onChange: event => { setInputValue(event.target.value); if (invalidInput) setError(null); } }),
            h(Button, { type: 'submit', color: 'secondarySurface', size: 'compact', disabled: disabled || browseLoading || !inputValue.trim() }, '打开')),
          h('div', { className: 'codex-native-workspace-browser-toolbar' },
            h(Button, { color: 'ghostActive', size: 'compact', 'aria-label': '上一级', title: '上一级', disabled: disabled || browseLoading || !browser.parent,
              onClick: () => browse(browser.parent, { focusList: true }) }, icon('arrowUp')),
            h(Button, { color: 'ghostActive', size: 'compact', 'aria-label': '项目根目录', title: '项目根目录', disabled: disabled || browseLoading || !workspace?.root,
              onClick: () => browse(workspace.root, { focusList: true }) }, icon('root')),
            h('nav', { className: 'codex-native-workspace-breadcrumbs', 'aria-label': '当前文件夹路径' },
              ...breadcrumbs(browser.path || directory, workspace?.root).map((part, index, all) => h(React.Fragment, { key: part.path },
                index ? icon('chevronRight', 12) : null, index === all.length - 1
                  ? h('span', { title: part.path, 'aria-current': 'page' }, part.name)
                  : h(Button, { color: 'ghostActive', size: 'compact', title: part.path, disabled: disabled || browseLoading,
                    onClick: () => browse(part.path, { focusList: true }) }, part.name)))),
            h(Button, { color: 'ghostActive', size: 'compact', 'aria-label': '刷新', title: '刷新', disabled: disabled || browseLoading,
              onClick: () => browse(browser.path || directory, { focusList: true }) }, icon('refresh'))),
          workspaceLoading || browseLoading ? progress(workspaceLoading ? '正在读取工作区…' : '正在读取文件夹…') : workspace && browser.path
            ? browser.directories.length ? h('div', { className: 'codex-native-workspace-list codex-native-workspace-directory-list', role: 'list', 'aria-label': '子文件夹', onKeyDown: event => navigateRows(event, 'directory') },
              ...browser.directories.map((entry, index) => h('div', { role: 'listitem', key: entry.path }, h(Button, {
                color: 'ghostActive', size: 'compact', className: 'codex-native-workspace-row', title: entry.path, disabled,
                'data-codex-workspace-row': 'directory', tabIndex: index === directoryFocus ? 0 : -1,
                onFocus: () => setDirectoryFocus(index), onClick: () => browse(entry.path, { focusList: true }),
              }, icon('folder'), h('span', { className: 'codex-native-workspace-row-main' }, h('span', { className: 'codex-native-workspace-row-name' }, entry.name)), icon('chevronRight')))))
              : h('div', { className: 'codex-native-workspace-empty' }, icon('folder', 24), h('p', null, '此文件夹没有子文件夹'), h('span', null, '可以直接选择此文件夹作为工作区。'))
            : null)));
  };
}
