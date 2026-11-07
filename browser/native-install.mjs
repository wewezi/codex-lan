export function createInstallPanel({ React, PanelDialog, Button }) {
  const h = React.createElement;

  return function InstallPanel({ installer, onClose, returnFocus }) {
    const [state, setState] = React.useState(() => installer.getState());
    React.useEffect(() => {
      const unsubscribe = installer.subscribe(setState);
      setState(installer.getState());
      return unsubscribe;
    }, [installer]);

    const installSteps = state.platform === 'ios' ? [
      '在 Safari 中打开此网页。',
      '点击“分享”，选择“添加到主屏幕”。',
      '确认名称为 Codex LAN，再点击“添加”。',
    ] : state.platform === 'android' ? [
      '打开浏览器右上角的菜单。',
      '选择“添加到主屏幕”或“创建快捷方式”。',
      '确认名称为 Codex LAN，再点击“添加”。',
    ] : [
      '打开 Chrome 或 Edge 的浏览器菜单。',
      '选择“安装此网站为应用”；没有安装选项时，选择“创建快捷方式”。',
      '确认名称为 Codex LAN，完成后从桌面打开。',
    ];
    const needsTrust = !state.isSecureContext || state.certificateError;
    const setupSteps = state.platform === 'android' ? [
      '下载下方的本机证书 Codex-Local-CA.cer。',
      '打开手机设置，在“安全”或“安全与隐私”中找到“更多安全设置 → 加密与凭据 → 安装证书”。不同机型的名称可能略有区别。',
      '选择“CA 证书”，安装刚下载的文件；这是你自己电脑的证书。',
      '返回这里打开 HTTPS 地址，输入原访问码，再安装应用。',
    ] : state.platform === 'ios' ? [
      '下载下方的本机证书，并在系统设置中安装。',
      '在“通用 → 关于本机 → 证书信任设置”中开启这份本机证书的完全信任。',
      '打开 HTTPS 地址，输入原访问码，再从 Safari 分享菜单添加到主屏幕。',
    ] : [
      '下载下方的本机证书。',
      '将它安装到当前用户的“受信任的根证书颁发机构”。',
      '重新打开 HTTPS 地址，输入原访问码，再安装应用。',
    ];
    const description = state.standalone ? '已从桌面打开 Codex LAN。'
      : state.installed ? 'Codex LAN 已安装到桌面。' : '添加桌面入口，下次直接打开 Codex LAN。';
    const footer = h('div', { className: 'codex-native-actions' },
      h(Button, { color: 'ghostActive', size: 'dialogGhost', onClick: onClose }, '知道了'),
      !state.installed && needsTrust && state.setupAvailable ? h(Button, {
        as: 'a', href: state.httpsUrl, color: 'primary', size: 'dialogAction',
      }, '打开 HTTPS 地址') : null,
      !state.installed && (state.canPrompt || state.pending) ? h(Button, {
        color: 'primary', size: 'dialogAction', disabled: state.pending,
        'aria-label': '安装', onClick: () => { installer.requestInstall(); },
      }, state.pending ? '等待浏览器…' : '安装') : null);

    return h(PanelDialog, { title: '安装到桌面', description,
      className: 'codex-native-install-dialog', footer, onClose, returnFocus,
      initialFocus: root => root.querySelector('button[aria-label="安装"]')
        || root.querySelector('.codex-native-dialog-footer button') },
      h('div', { className: 'codex-native-install', 'aria-busy': state.pending },
        !state.installed ? h(React.Fragment, null,
          h('p', { className: 'codex-native-install-intro' }, needsTrust
            ? state.isHttps ? '当前 HTTPS 证书尚未受信任，浏览器不能安装此应用。'
              : '当前 HTTP 局域网地址不能安装独立应用。'
            : state.canPrompt ? '点击“安装”，然后在浏览器窗口中确认。也可以使用以下步骤。'
              : '请使用浏览器菜单安装或添加桌面入口。'),
          needsTrust ? state.setupAvailable ? h(React.Fragment, null,
            h('ol', { className: 'codex-native-install-steps' },
              ...setupSteps.map(step => h('li', { key: step }, step))),
            h('div', { className: 'codex-native-install-setup-actions' }, h(Button, {
              as: 'a', href: state.certificateUrl, download: 'Codex-Local-CA.cer',
              color: 'secondarySurface', size: 'compact',
            }, '下载本机证书')),
            h('details', { className: 'codex-native-install-fingerprint' },
              h('summary', null, '本机证书指纹（SHA-256）'), h('code', null, state.certificateSha256)))
            : h('p', { className: 'codex-native-install-hint' },
              '安装需要受信任的 HTTPS 地址。手机需要先安装并信任你电脑的证书；仅跳过浏览器的证书警告仍不能安装。部分浏览器可以为 HTTP 地址创建普通快捷方式。')
            : h('ol', { className: 'codex-native-install-steps' },
              ...installSteps.map(step => h('li', { key: step }, step)))) : null,
        state.message && state.message !== description ? h('p', { className: 'codex-native-install-message', role: 'status', 'aria-live': 'polite' }, state.message) : null,
        h('p', { className: 'codex-native-install-hint' },
          '使用时请保持电脑开机；手机和电脑需要连接同一局域网。')));
  };
}
