# Codex LAN

离开电脑后，也能用手机通过局域网打开熟悉的 Codex 插件界面，发送指令、查看回复、确认操作，继续处理电脑上的项目。任务仍在电脑上执行。

**目前支持 VS Code 的 Codex 插件界面，暂不支持 Codex 桌面 App。** 复用本机已安装的插件和 Codex 配置，支持打开已有会话、切换项目、上传附件和查看代码改动。

## 开始使用

电脑需要安装 VS Code Codex 插件、Node.js 22.18+ 和 pnpm（项目使用 12.18.0）。手机与电脑连接同一局域网，电脑保持开机。

下载项目后运行：

```sh
git clone https://github.com/wewezi/codex-lan.git
cd codex-lan
pnpm install
pnpm start --workspace-root "项目所在目录"
```

把 `项目所在目录` 换成实际路径，例如 Windows 的 `D:\Code` 或 Linux 的 `/home/you/Code`。页面中的文件夹按钮可以切换该目录下的项目。

服务默认在后台运行，可以关闭终端。工作区根目录会被记住，以后直接运行 `pnpm start` 即可。

Windows 下服务运行期间会自动阻止闲置睡眠，锁屏或熄屏后仍可通过手机使用；运行 `pnpm status` 可确认防休眠是否生效。停止服务后恢复正常自动睡眠，不修改系统电源设置。手动睡眠、合盖睡眠或关机会中断连接；其他系统需自行设置为不自动睡眠。

## 手机连接

1. 在电脑启动输出中找到完整的手机地址，例如 `http://192.168.1.100:3210/?key=访问码`。
2. 用手机浏览器打开该地址，选择项目或已有会话，继续处理任务。
3. 把地址保存为书签，方便下次打开。

配对链接包含访问码，请勿公开；服务用于可信局域网。

电脑端默认地址为 `http://127.0.0.1:3210`。手机连接不上时，运行 `pnpm lan` 查看防火墙配置说明；该命令只提供说明，需要按提示手动放行端口。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `pnpm start` | 后台启动，已运行时显示连接地址 |
| `pnpm status` | 查看状态和连接地址 |
| `pnpm stop` | 停止服务 |
| `pnpm dev` | 前台运行，按 Ctrl+C 停止 |
| `pnpm start --port 3211` | 使用其他端口，先停止现有服务 |

## 添加到手机主屏幕（可选）

安装为独立应用需要 HTTPS。在电脑运行：

```sh
pnpm https
pnpm stop
pnpm start
```

在手机网页的 **Codex 设置 → 安装到桌面** 中下载并按提示信任证书，再打开启动输出中的 HTTPS 地址（默认端口 3212），按浏览器提示添加到主屏幕。需要放行该端口时运行 `pnpm lan --port 3212` 查看说明。

## 使用范围

网页会启动独立的 Codex 后端，共用本地会话和配置；与 VS Code 中正在执行的任务不会实时同步。电脑需保持服务运行，手机需能通过局域网连接电脑。

Windows 已验证；Linux 已做适配，尚未完成实机验证。插件升级后若出现兼容问题，可运行 `pnpm test:compat` 检查。

如果电脑插件正常，但手机提示 `This account only allows Codex official clients`，请更新项目后运行 `pnpm stop`、`pnpm start` 重启服务。局域网后端会使用与 VS Code 插件一致的原生请求来源标识；第三方接口是否接受请求仍取决于其账号和客户端策略。

## 开源

本项目的代码使用 [MIT 许可证](LICENSE)。这是独立社区项目，与 OpenAI 或 Microsoft 无隶属关系；Codex、VS Code 及插件资源的权利归各自所有者所有。运行时从本机安装目录读取插件资源。

欢迎通过 [Issues](https://github.com/wewezi/codex-lan/issues) 反馈问题或提交 PR。修改后运行 `pnpm test`；未安装 Codex 插件时，需要真实插件的集成测试会明确跳过。
