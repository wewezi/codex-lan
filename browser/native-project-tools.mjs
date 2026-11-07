const statusNames = {
  modified: '修改', added: '新增', deleted: '删除', renamed: '重命名', copied: '复制',
  conflict: '冲突', typechanged: '类型改变', untracked: '新文件',
};

const readableError = error => error instanceof TypeError
  ? '无法连接电脑，请检查网络后重试。' : error.message || '读取失败，请重试。';
const basename = value => String(value || '').split(/[\\/]/).filter(Boolean).at(-1) || '工作区';

export function createProjectPanels({ React, PanelDialog, Button, Input, Icon }) {
  const h = React.createElement;
  const { useState, useRef, useEffect, useMemo, useId } = React;

  function ProjectPanel({ mode = 'files', isConnected, showFeature, navigate, showPreview, onClose }) {
    const [activeMode, setActiveMode] = useState(mode === 'changes' ? 'changes' : 'files');
    const [query, setQuery] = useState('');
    const [result, setResult] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [focusedRow, setFocusedRow] = useState(0);
    const controller = useRef(null);
    const timer = useRef(null);
    const live = useRef(true);
    const modeRef = useRef(activeMode);
    const queryRef = useRef('');
    const folder = useRef({ path: undefined, parent: null });
    const retry = useRef(null);
    const rowRefs = useRef([]);
    const tabRefs = useRef([]);
    const panelId = useId();

    function cancelPending() {
      clearTimeout(timer.current);
      timer.current = null;
      controller.current?.abort();
    }
    async function request(url, render) {
      controller.current?.abort();
      const current = controller.current = new AbortController();
      retry.current = () => request(url, render);
      setLoading(true); setError(''); setNotice('');
      try {
        const response = await fetch(url, { signal: current.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '读取失败，请重试。');
        if (!live.current || current.signal.aborted || controller.current !== current) return;
        render(data);
      } catch (failure) {
        if (live.current && !current.signal.aborted && controller.current === current) setError(readableError(failure));
      } finally {
        if (live.current && controller.current === current && !current.signal.aborted) setLoading(false);
      }
    }
    function showFiles(data, searching = false) {
      if (!searching) folder.current = { path: data.path, parent: data.parent };
      setResult({ ...data, kind: searching ? 'search' : 'files' });
      setFocusedRow(0);
    }
    function loadFiles(directory = folder.current.path) {
      cancelPending();
      modeRef.current = 'files'; setActiveMode('files');
      queryRef.current = ''; setQuery('');
      return request(`/api/project/files${directory ? `?path=${encodeURIComponent(directory)}` : ''}`, data => showFiles(data));
    }
    function loadSearch(value = queryRef.current) {
      clearTimeout(timer.current); timer.current = null;
      if (modeRef.current !== 'files') return;
      const text = value.trim();
      return text ? request(`/api/project/search?q=${encodeURIComponent(text)}`, data => showFiles(data, true)) : loadFiles();
    }
    function loadChanges() {
      cancelPending();
      modeRef.current = 'changes'; setActiveMode('changes');
      queryRef.current = ''; setQuery('');
      return request('/api/project/changes', data => { setResult({ ...data, kind: 'changes' }); setFocusedRow(0); });
    }
    function changeQuery(event) {
      const value = event.target.value;
      queryRef.current = value; setQuery(value);
      cancelPending();
      // Prevent an older directory result or an older debounce from becoming
      // selectable while a new search is pending.
      setLoading(true); setError(''); setNotice('');
      timer.current = setTimeout(() => { if (live.current) loadSearch(value); }, 250);
    }
    function refresh() { return modeRef.current === 'changes' ? loadChanges() : queryRef.current.trim() ? loadSearch() : loadFiles(); }
    useEffect(() => {
      live.current = true;
      if (mode === 'changes') loadChanges(); else loadFiles();
      return () => { live.current = false; cancelPending(); };
    }, [mode]);

    function switchTab(next) { if (next === 'changes') loadChanges(); else loadFiles(); }
    function tabKey(event, index) {
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1
        : ['ArrowLeft', 'ArrowRight'].includes(event.key) ? 1 - index : null;
      if (next == null) return;
      event.preventDefault(); switchTab(next === 1 ? 'changes' : 'files'); tabRefs.current[next]?.focus();
    }
    function listKey(event, index, count) {
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
        : event.key === 'ArrowDown' ? Math.min(count - 1, index + 1)
        : event.key === 'ArrowUp' ? Math.max(0, index - 1) : null;
      if (next == null || next < 0 || loading) return;
      event.preventDefault(); setFocusedRow(next); rowRefs.current[next]?.focus();
    }
    function openEntry(entry, trigger) {
      if (loading || !isConnected()) return;
      if (entry.type === 'directory') loadFiles(entry.path);
      else request(`/api/project/preview?path=${encodeURIComponent(entry.path)}`, file => showPreview(file, { returnFocus: trigger }));
    }
    function openDiff(file) {
      if (loading || !isConnected()) return;
      request(`/api/project/diff?path=${encodeURIComponent(file.path)}`, diff => {
        if (diff.binary) { setNotice('这是二进制文件，无法显示文本差异。'); return; }
        if (!diff.patch) { setNotice('此文件没有可显示的文本差异。'); return; }
        onClose();
        navigate('/diff', { unifiedDiff: diff.patch, cwd: diff.repositoryRoot || diff.root,
          conversationId: null, readOnlyProjectDiff: true });
        if (diff.truncated) showFeature('文件改动较大，当前显示部分差异。');
      });
    }

    const current = result?.kind === activeMode || activeMode === 'files' && result?.kind === 'search' ? result : null;
    const entries = current?.kind === 'changes' ? current.files || [] : current?.entries || [];
    const searching = current?.kind === 'search';
    const root = current?.root || result?.root;
    const currentPath = current?.kind === 'files' ? current.path : root;
    const relative = root && currentPath?.startsWith(root) ? currentPath.slice(root.length).replace(/^[\\/]+/, '') : '';
    const summary = loading ? '正在读取…' : error ? '读取失败' : activeMode === 'changes'
      ? `${entries.length} 个改动文件` : searching ? `${entries.length} 个搜索结果` : `${entries.length} 个项目文件`;
    const empty = activeMode === 'changes' ? '当前工作区没有未提交改动。'
      : searching ? '没有找到匹配的文件。' : '此文件夹为空。';
    const tabs = h('div', { className: 'codex-native-tabs', role: 'tablist', 'aria-label': '项目内容' },
      ...[['files', '文件'], ['changes', '改动']].map(([value, label], index) => h(Button, {
        key: value, type: 'button', role: 'tab', id: `${panelId}-${value}-tab`, 'aria-selected': activeMode === value,
        'aria-controls': `${panelId}-panel`, tabIndex: activeMode === value ? 0 : -1,
        color: 'ghostActive', size: 'compact', onClick: () => switchTab(value), onKeyDown: event => tabKey(event, index),
        ref: node => { tabRefs.current[index] = node; },
      }, label)));
    const path = h('div', { className: 'codex-native-project-path', title: currentPath || root },
      h(Icon, { name: 'folder' }), h('span', { className: 'codex-native-row-name' }, basename(root)),
      relative && h('span', { className: 'codex-native-row-path' }, relative),
      current?.branch && h('span', { className: 'codex-native-branch' }, current.branch),
      searching && h('span', { className: 'codex-native-row-path' }, '搜索结果'));
    const search = activeMode === 'files' && h('form', {
      className: 'codex-native-path-form codex-native-project-search',
      onSubmit: event => { event.preventDefault(); loadSearch(); },
    }, h(Input, {
      type: 'search', size: 'sm', autoComplete: 'off', value: query, maxLength: 300,
      placeholder: '搜索项目文件', 'aria-label': '搜索项目文件', onChange: changeQuery,
      startAdornment: h(Icon, { name: 'search' }),
      endAdornment: h(Button, { type: 'submit', color: 'ghostActive', size: 'inputIcon', 'aria-label': '搜索' }, h(Icon, { name: 'arrowRight' })),
    }));
    const toolbar = h('div', { className: 'codex-native-browser-toolbar' },
      h('span', { className: 'codex-native-browser-label' }, activeMode === 'changes' ? '未提交的改动' : searching ? '搜索结果' : '文件与文件夹'),
      activeMode === 'files' && h(Button, { type: 'button', color: 'ghostActive', size: 'iconTouch',
        title: '项目根目录', 'aria-label': '项目根目录', disabled: loading, onClick: () => loadFiles(null) }, h(Icon, { name: 'root' })),
      activeMode === 'files' && h(Button, { type: 'button', color: 'ghostActive', size: 'iconTouch',
        title: '上一级', 'aria-label': '上一级', disabled: loading || searching || !folder.current.parent,
        onClick: () => loadFiles(folder.current.parent) }, h(Icon, { name: 'arrowUp' })),
      h(Button, { type: 'button', color: 'ghostActive', size: 'iconTouch', title: '刷新', 'aria-label': '刷新', disabled: loading,
        onClick: refresh }, h(Icon, { name: 'refresh' })));
    const rows = entries.map((entry, index) => {
      const changed = current?.kind === 'changes';
      const label = changed ? `${statusNames[entry.status] || '改动'} · ${entry.relativePath}`
        : `${entry.type === 'directory' ? '▸ ' : ''}${searching ? entry.relativePath : entry.name}`;
      return h(Button, {
        key: entry.path || entry.relativePath, type: 'button', color: 'ghostActive', size: 'compact',
        className: 'codex-native-row', 'aria-label': label, title: entry.path,
        disabled: loading, tabIndex: focusedRow === index ? 0 : -1,
        onClick: event => changed ? openDiff(entry) : openEntry(entry, event.currentTarget),
        onFocus: () => setFocusedRow(index), onKeyDown: event => listKey(event, index, entries.length),
        ref: node => { rowRefs.current[index] = node; },
      }, h(Icon, { name: changed ? 'file' : entry.type === 'directory' ? 'folder' : 'file' }),
      h('span', { className: 'codex-native-row-main' },
        h('span', { className: 'codex-native-row-name' }, changed ? entry.relativePath : searching ? entry.relativePath : entry.name)),
      changed ? h('span', { className: `codex-native-change-status codex-native-change-${entry.status}` }, statusNames[entry.status] || '改动')
        : entry.type === 'directory' && h(Icon, { name: 'chevronRight' }));
    });
    const status = error ? h('div', { className: 'codex-native-status codex-native-status-error', role: 'alert' },
      h('span', null, error), h(Button, { type: 'button', color: 'ghostActive', size: 'compact', onClick: () => retry.current?.() }, '重试'))
      : loading ? h('div', { className: 'codex-native-status', role: 'status', 'aria-live': 'polite' }, '正在读取…')
      : notice ? h('div', { className: 'codex-native-status', role: 'status' }, notice)
      : !entries.length ? h('div', { className: 'codex-native-empty', role: 'status' }, h(Icon, { name: activeMode === 'changes' ? 'changes' : 'search', size: 24 }), h('p', null, empty))
      : null;
    const footer = h('div', { className: 'codex-native-project-footer' },
      h('span', { className: 'codex-native-row-path', role: 'status' }, summary));
    return h(PanelDialog, { title: '项目文件与改动', className: 'codex-native-project-dialog', onClose,
      footer, initialFocus: activeMode === 'files' ? '[aria-label="搜索项目文件"]' : '[role="tab"][aria-selected="true"]' },
    h('div', { className: 'codex-native-project' }, tabs, path, search,
      h('div', { className: 'codex-native-browser', role: 'tabpanel', id: `${panelId}-panel`,
        'aria-labelledby': `${panelId}-${activeMode}-tab`, 'aria-busy': loading }, toolbar, status,
      h('div', { className: 'codex-native-list', role: 'group', 'aria-label': activeMode === 'changes' ? '改动文件' : '项目文件',
        inert: loading ? true : undefined }, ...rows),
      current?.truncated && h('p', { className: 'codex-native-status', role: 'status' }, activeMode === 'changes'
        ? '改动较多，仅显示部分文件。' : '结果较多，仅显示一部分；输入更具体的文件名继续搜索。'))));
  }

  function PreviewPanel({ file, isConnected, showFeature, addContextFile, onClose, onReference, returnFocus }) {
    const lines = useMemo(() => String(file.text || '').replaceAll('\r\n', '\n').split('\n'), [file.text]);
    const visible = useMemo(() => lines.slice(0, 1500), [lines]);
    const wantedLine = Number(file.line);
    const initial = Number.isFinite(wantedLine) ? Math.min(Math.max(Math.trunc(wantedLine), 1), visible.length) : 1;
    const [start, setStart] = useState(String(initial));
    const [end, setEnd] = useState(String(initial));
    const anchor = useRef(null);
    const cursor = useRef(initial);
    const quoting = useRef(false);
    const rowRefs = useRef([]);
    const hintId = useId();
    const first = Number(start);
    const last = Number(end);
    const valid = Number.isInteger(first) && Number.isInteger(last) && first >= 1 && last >= first && last <= visible.length;
    useEffect(() => {
      setStart(String(initial)); setEnd(String(initial)); anchor.current = null; cursor.current = initial; quoting.current = false;
      if (file.line) rowRefs.current[initial - 1]?.scrollIntoView({ block: 'center' });
    }, [file.path, file.line, file.text]);
    function chooseLine(number) {
      cursor.current = number;
      if (anchor.current == null) { anchor.current = number; setStart(String(number)); setEnd(String(number)); }
      else { setStart(String(Math.min(anchor.current, number))); setEnd(String(Math.max(anchor.current, number))); anchor.current = null; }
    }
    function codeKey(event) {
      const previous = cursor.current;
      const next = event.key === 'Home' ? 1 : event.key === 'End' ? visible.length
        : event.key === 'ArrowUp' ? Math.max(previous - 1, 1)
        : event.key === 'ArrowDown' ? Math.min(previous + 1, visible.length) : null;
      if (next == null) return;
      event.preventDefault(); cursor.current = next;
      if (event.shiftKey) {
        anchor.current ??= previous;
        setStart(String(Math.min(anchor.current, next))); setEnd(String(Math.max(anchor.current, next)));
      } else { anchor.current = null; setStart(String(next)); setEnd(String(next)); }
      rowRefs.current[next - 1]?.scrollIntoView({ block: 'nearest' });
    }
    function quote(withRange) {
      if (quoting.current || withRange && !valid) return;
      if (!isConnected()) { showFeature('请等待电脑连接恢复后再引用。'); return; }
      const path = file.path || file.fsPath;
      if (!path) { showFeature('文件路径不可用，请重新打开文件。'); return; }
      quoting.current = true;
      const reference = { label: file.title || basename(path), path, fsPath: path };
      if (withRange) Object.assign(reference, { startLine: first, endLine: last });
      if (onReference) onReference(); else onClose();
      addContextFile(reference);
    }
    const controls = h('div', { className: 'codex-native-code-range' },
      ...[['起始行', start, setStart], ['结束行', end, setEnd]].map(([label, value, setter]) => h('label', { key: label },
        h('span', null, label), h(Input, { type: 'number', size: 'sm', min: 1, max: visible.length, value,
          className: 'codex-native-code-range-input', 'aria-label': label, 'aria-invalid': !valid, 'aria-describedby': hintId, invalid: !valid,
          onChange: event => {
            anchor.current = null; setter(event.target.value);
            const number = Number(event.target.value);
            if (Number.isInteger(number) && number >= 1 && number <= visible.length) cursor.current = number;
          } }))));
    const actions = h('div', { className: 'codex-native-actions' },
      h(Button, { type: 'button', color: 'secondarySurface', size: 'dialogAction', onClick: () => quote(false) }, '引用文件'),
      h(Button, { type: 'button', color: 'primary', size: 'dialogAction', disabled: !valid, onClick: () => quote(true) }, '引用选中行'));
    const footer = h('div', { className: 'codex-native-code-footer' }, controls, actions);
    return h(PanelDialog, { title: '文件预览', className: 'codex-native-code-preview', onClose, footer, returnFocus,
      initialFocus: '[aria-label="起始行"]' }, h('div', { className: 'codex-native-code-body' },
      h('div', { className: 'codex-native-code-path', title: file.path }, h(Icon, { name: 'file' }),
        h('span', null, file.relativePath || file.path), h('span', { className: 'codex-native-row-path' }, `${visible.length} 行`)),
      h('pre', { className: 'codex-native-code-content', tabIndex: 0, role: 'region', 'aria-label': '代码内容', onKeyDown: codeKey },
        ...visible.map((text, index) => h('span', { key: index, 'data-line': index + 1,
          className: `codex-native-code-line${valid && index + 1 >= first && index + 1 <= last ? ' codex-native-code-selected' : ''}`,
          ref: node => { rowRefs.current[index] = node; } },
        h(Button, { type: 'button', color: 'ghostActive', size: 'compact', className: 'codex-native-code-number', tabIndex: -1,
          'aria-label': `选择第 ${index + 1} 行`, onClick: () => chooseLine(index + 1) }, String(index + 1)),
        h('span', { className: 'codex-native-code-text' }, text || ' ')))),
      h('p', { id: hintId, className: `codex-native-code-hint${!valid ? ' codex-native-status-error' : ''}`, role: valid ? undefined : 'status' },
        !valid ? `请输入 1–${visible.length} 范围内的起止行。`
          : file.truncated || visible.length < lines.length ? '当前显示部分内容；引用整个文件会使用电脑上的完整文件。'
          : '点击行号选择起止行，或填写行范围。代码区域支持方向键，按住 Shift 可扩展选区。')));
  }
  return { ProjectPanel, PreviewPanel };
}
