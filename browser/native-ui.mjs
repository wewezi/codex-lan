import { React, ReactDOMClient, Dialog, DialogTitle, Button, Input, icons } from './native-imports.mjs';
import { createWorkspacePanel } from './native-workspace.mjs';
import { createProjectPanels } from './native-project-tools.mjs';
import { createInstallPanel } from './native-install.mjs';

const h = React.createElement;
const modules = globalThis.CodexWebModules ||= {};

function Icon({ name, size = 16, className = '' }) {
  return h('span', { className: `codex-native-icon ${className}`, 'aria-hidden': true,
    style: { width: size, height: size, maskImage: `url(${icons[name]})`, WebkitMaskImage: `url(${icons[name]})` } });
}

function PanelDialog({ title, description, footer, onClose, busy = false, children, className = '', initialFocus, returnFocus: trigger }) {
  const descriptionId = React.useId();
  const returnFocus = React.useRef(trigger || document.activeElement);
  const body = React.useRef(null);
  return h(Dialog, {
    open: true, onOpenChange: open => { if (!open && !busy) onClose(); },
    size: 'wide', radius: 'compact', showDialogClose: !busy, dialogCloseLabel: '关闭',
    shouldIgnoreClickOutside: busy, contentClassName: `codex-native-modal ${className}`,
    contentProps: {
      'aria-label': title, 'aria-describedby': description ? descriptionId : undefined,
      onEscapeKeyDown: event => { if (busy) event.preventDefault(); },
      onOpenAutoFocus: event => {
        const scope = body.current?.closest('[role="dialog"]');
        const target = typeof initialFocus === 'function' && scope ? initialFocus(scope)
          : initialFocus ? scope?.querySelector(initialFocus) : null;
        if (target && !target.disabled) { event.preventDefault(); target.focus(); }
      },
      onCloseAutoFocus: event => {
        event.preventDefault();
        // Closing a picker can immediately open a different modal. Let that
        // modal receive focus rather than moving it back to the toolbar.
        queueMicrotask(() => {
          const remaining = [...document.querySelectorAll('.codex-native-modal[role="dialog"]')].at(-1);
          const target = returnFocus.current?.isConnected && returnFocus.current !== document.body ? returnFocus.current
            : document.querySelector('.codex-workspace-button');
          if (target && (!remaining || remaining.contains(target))) target.focus();
        });
      },
    },
  }, h('div', { className: 'codex-native-dialog-frame', ref: body },
    h('header', { className: 'codex-native-dialog-header' },
      h(DialogTitle, { className: 'codex-native-dialog-title' }, title),
      description ? h('p', { id: descriptionId, className: 'codex-native-dialog-description' }, description) : null),
    h('div', { className: 'codex-native-dialog-body' }, children),
    footer ? h('footer', { className: 'codex-native-dialog-footer' }, footer) : null));
}

const WorkspacePanel = createWorkspacePanel({ React, PanelDialog, Button, Input, Icon });
const { ProjectPanel, PreviewPanel } = createProjectPanels({ React, PanelDialog, Button, Input, Icon });
const InstallPanel = createInstallPanel({ React, PanelDialog, Button });
const installEntries = new Map();
let host;
let root;
let nextId = 0;
const active = { workspace: null, project: null, preview: null, install: null };

function render() {
  if (!root) {
    host = document.createElement('div');
    host.id = 'codex-native-ui-host';
    document.body.append(host);
    root = ReactDOMClient.createRoot(host);
  }
  root.render(h(React.Fragment, null,
    active.workspace && h(WorkspacePanel, { ...active.workspace.props, key: active.workspace.id }),
    active.project && h(ProjectPanel, { ...active.project.props, key: active.project.id }),
    active.preview && h(PreviewPanel, { ...active.preview.props, key: active.preview.id }),
    active.install && h(InstallPanel, { ...active.install.props, key: active.install.id })));
}

function close(kind) {
  const current = active[kind];
  if (!current) return;
  active[kind] = null;
  current.closed?.();
}

function open(kind, props) {
  modules.dismissFeatureNotice?.();
  close(kind);
  const current = { id: ++nextId, closed: props.onClose };
  const handle = {
    get open() { return active[kind] === current; },
    close() { if (handle.open) { close(kind); render(); } },
    focus() {
      const classes = { workspace: 'codex-native-workspace-dialog', project: 'codex-native-project-dialog', preview: 'codex-native-code-preview', install: 'codex-native-install-dialog' };
      document.querySelector(`.${classes[kind]}[role="dialog"]`)?.focus();
    },
  };
  current.props = { ...props, onClose: handle.close };
  active[kind] = current;
  render();
  return handle;
}

modules.nativeUi = {
  openWorkspacePicker(props) {
    close('project'); close('preview'); close('install');
    return open('workspace', props);
  },
  openProjectTools(props) {
    close('workspace'); close('preview'); close('install');
    return open('project', { ...props, showPreview: (file, options) => modules.nativeUi.showPreview({ ...props, ...options, file }) });
  },
  showPreview(props) {
    close('install');
    return open('preview', { ...props, onReference() { close('preview'); close('project'); render(); } });
  },
  openAppInstall(props) {
    close('workspace'); close('project'); close('preview');
    return open('install', props);
  },
  mountAppInstallEntry(container, installer) {
    installEntries.get(container)?.();
    const entry = ReactDOMClient.createRoot(container);
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      entry.unmount();
      installEntries.delete(container);
    };
    installEntries.set(container, dispose);
    entry.render(h(Button, { color: 'ghostActive', size: 'compact',
      'aria-label': '安装到桌面', onClick: () => installer.open() }, '安装到桌面'));
    return dispose;
  },
  closeAll() { close('workspace'); close('project'); close('preview'); close('install'); if (root) render(); },
};

window.addEventListener('pagehide', () => {
  modules.nativeUi.closeAll();
  for (const dispose of installEntries.values()) dispose();
  root?.unmount(); host?.remove(); root = null; host = null;
}, { once: true });
