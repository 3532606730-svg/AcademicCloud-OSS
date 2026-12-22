# Windows 桌面原生组件与源码取得

本文适用于 Windows x64 构建流程。版本依据 [desktop 清单](../desktop/package.json)、[锁文件](../desktop/package-lock.json)和打包脚本。安装后的相对路径从含 `AcademicCloud.exe` 的版本目录起算。安装后请在 resources/notices 查找项目许可和第三方声明。文中涉及源码和脚本的相对路径请在对应源码包内打开。源码仓库根目录的 [LICENSE](../LICENSE) 适用于项目自身代码。安装目录根部的 `LICENSE` 则来自 Electron。

## 运行时

| 组件 | 许可与随附位置 | 如何取得匹配的源码 |
| --- | --- | --- |
| Electron 45.5.0 | [Electron MIT 原文](licenses/Electron-45.5.0.txt)。版本目录保留 `LICENSE`、`LICENSES.chromium.html` 和 `version`。Chromium 及其他库各有条款。 | 从 [v45.5.0 标签](https://github.com/electron/electron/tree/v45.5.0) 开始，依该版 [DEPS](https://github.com/electron/electron/blob/v45.5.0/DEPS) 和构建说明同步 Chromium 156.0.8078.109、内嵌 Node.js 24.22.3 等依赖，保留 Electron 应用的补丁与构建参数。 |
| 本机 Core 的独立 Node.js 24.16.0 | [Node.js MIT 与内含组件声明](../desktop/licenses/node-v24.16.0.txt)。[暂存脚本](../desktop/scripts/stage-local-core.mjs)校验 Windows x64 可执行文件及许可摘要，写入 `resources/local-core/` 下的 `node.exe`、`NODE-LICENSE.txt` 和 `runtime-manifest.json`。 | 取得 [Node.js 24.16.0 源码包](https://nodejs.org/dist/v24.16.0/node-v24.16.0.tar.xz)，按[发布摘要](https://nodejs.org/dist/v24.16.0/SHASUMS256.txt)校验，或查阅 [v24.16.0 标签](https://github.com/nodejs/node/tree/v24.16.0)。此版本号仅指独立进程。 |
| LibreOffice 26.2.4.2 | MPL 2.0 及各第三方许可。保留 `resources/office/` 中的 `LICENSE.html`、`license.txt`、`NOTICE`、`CREDITS.fodt` 和生成的 `SOURCE.txt`。LibreOffice 是 The Document Foundation 的商标。 | 由 [26.2.4.2 源码归档](https://downloadarchive.documentfoundation.org/libreoffice/old/26.2.4.2/src/) 取得源码及所需附属包，[主源码包](https://downloadarchive.documentfoundation.org/libreoffice/old/26.2.4.2/src/libreoffice-26.2.4.2.tar.xz)可对照[核心提交镜像](https://github.com/LibreOffice/core/commit/0229ac93fcf0d7cbc6376066c6f35021cef002dc)核对版本。 |

[Office 暂存脚本](../desktop/scripts/stage-windows-office.mjs)从 Windows 管理映像选取运行文件，略去扩展目录、Python 缓存、开发启动脚本和演示模板。随应用使用的 VC++ 运行库置于 `program/`，字体置于 `share/fonts/truetype/`。脚本校验的是按目标相对路径和文件内容计算的文件集摘要。原始 MSI 需另行验证。分发 MPL 覆盖的可执行文件时，按 MPL 第 3.2 条提供相应的源代码形式，并告知接收者取得方式。还要逐项核对 Python、UNO、字体及 VC++ 等组件的许可与再分发条件。

## 原生模块和数据

Windows x64 本地计算使用 `@napi-rs/canvas` 和 `@napi-rs/canvas-win32-x64-msvc` 1.0.7。[第三方声明](THIRD-PARTY-NOTICES.md)列出 MIT、Skia、ICU 条款及构建仓库。核对实际解包的 `.node` 所链接的库及数据版本，并核实 Electron 中 FFmpeg、ICU、图形库和编解码器的构建选项与许可。按实际启用的版本和许可提供源文件、补丁、配置及必要的重新链接材料。

保留 PDF.js 的许可及其 CMaps、字体、WASM 各自的声明。OpenCC 派生表和界面字体另见[独立资源说明](SOURCE-ASSET-NOTICES.md)。其他依赖可查[来源记录](sources.json)和[许可汇编](DEPENDENCY-NOTICES.txt)。

## 安装程序

[Windows 打包脚本](../desktop/scripts/package-windows.mjs)使用 [@electron/packager 20.3.1 的 BSD-2-Clause 许可](licenses/electron-packager-20.3.1.txt)和 [electron-winstaller 5.4.4 的 MIT 许可](licenses/electron-winstaller-5.4.4.txt)。两份许可仅指相应 npm 工程。下列版本取自 Windows 工具文件的产品版本字段，可用于追溯构建输入。

- [安装脚本](../desktop/scripts/squirrel-installer.mjs)使用默认 NuGet 模板，将 `Squirrel.exe` 纳入完整安装包，并额外保留 Chromium 声明和版本文件。安装工具会为更新器设置图标。工具目录中 `Squirrel.exe` 标为 `2.0.1+eef37460ae`，`Setup.exe` 标为 `1.9.1.0`。更新器版本字段对应[提交 eef37460ae](https://github.com/Squirrel/Squirrel.Windows/tree/eef37460aef77b2f9de8cd2237c1e55b344a6554)及其 [MIT 许可](licenses/Squirrel-2.0.1-COPYING.txt)。引导器模板与 Squirrel.Windows 2.0.1 官方 NuGet 包的 tools/Setup.exe 字节一致。[版本资源](https://github.com/Squirrel/Squirrel.Windows/blob/eef37460aef77b2f9de8cd2237c1e55b344a6554/src/Setup/Setup.rc)保留了旧版本号。从 [Squirrel.Windows](https://github.com/Squirrel/Squirrel.Windows) 追溯更新器、引导器与相关组件，按实际文件和补丁分别确认来源、许可与声明。
- 构建时使用 7-Zip x64 16.04 和 NuGet CLI 2.8.3，NuGet 可替换为脚本固定摘要的 6.14.4。签名构建另用 Windows SDK SignTool。检查成品中是否包含这些工具或其代码。分发 7-Zip 组件时，按[上游许可](https://www.7-zip.org/license.txt)逐项核对 LGPL、其他许可及 unRAR 限制，从[16.04 源码归档](https://www.7-zip.org/a/7z1604-src.7z)取得对应源码。NuGet 可查[旧版工程](https://github.com/NuGet/NuGet2)及[现行工程](https://github.com/NuGet/NuGet.Client)。

### 引导器与执行桩

[引导器源码](https://github.com/Squirrel/Squirrel.Windows/tree/eef37460aef77b2f9de8cd2237c1e55b344a6554/src/Setup)包含 [WTL 9.0](licenses/WTL-9.0-header.txt) 和[修改版 zlib 的声明](licenses/Setup-zlib-header.txt)。WTL 适用 [CPL 1.0](licenses/CPL-1.0.txt)，可查看[对应的 WTL 头文件](https://github.com/Squirrel/Squirrel.Windows/tree/eef37460aef77b2f9de8cd2237c1e55b344a6554/src/Setup/wtl90)。发行者须按 CPL 第 3 条履行声明和源码提供义务。执行桩中的 semver 另见 [MIT 许可](licenses/StubExecutable-semver-MIT.txt)。

## 发行时如何提供对应源码

发布者应逐一检查安装程序、完整更新包及安装后的文件，向用户提供各自适用的许可、版权声明和源码取得说明。对受 AGPL 第 3 版约束的目标代码，依第 6 条提供该版本完整对应源码，包含所需源文件、修改及控制构建和安装的脚本。采用第 6 条第 d 项的网络下载方式时，在下载位置清楚标明免费获取对应源码的途径并维护可用性。修改版支持通过网络远程交互时，按第 13 条显著提供免费取得该运行版对应源码的机会。上游链接用于定位构建输入，发行者仍须确保用户能实际取得与所发版本匹配的对应源码。
