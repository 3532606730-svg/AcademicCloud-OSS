# 构建通用 Windows x64 工作站

使用全新的源码树与 PowerShell 7 会话，从源码根目录执行。准备短而可写的输出路径供 NuGet 和 Squirrel 使用。首次获取依赖需要联网，构建无需生产账号、服务器配置、OCR 权重或用户资料。

## 工具和运行时

1. 从 [Node.js 24.16.0](https://nodejs.org/dist/v24.16.0/) 获取官方 win-x64 ZIP 并核对校验清单，将解压目录加入当前 PATH，使用 [npm 11.19.1](https://www.npmjs.com/package/npm/v/11.19.1)。打包脚本核对 node.exe 和 desktop/licenses/node-v24.16.0.txt 的 SHA-256。保留 .gitattributes 规定的文件字节。
2. 从 [LibreOffice 26.2.4.2 存档](https://downloadarchive.documentfoundation.org/libreoffice/old/26.2.4.2/win/x86_64/) 获取主程序 x64 MSI，核实 The Document Foundation 签名。使用 Windows Installer 的管理映像模式，例如将 MSI 保存为 C:\tools\office.msi，在命令提示符运行 `msiexec.exe /a C:\tools\office.msi /qn TARGETDIR=C:\loimg`，目标使用新的空目录。映像根应直接含 program、share、presets、Fonts、System64、LICENSE.html、license.txt、NOTICE 和 CREDITS.fodt。[暂存脚本](../desktop/scripts/stage-windows-office.mjs) 校验映像后移除演示模板，再核对 Writer 摘要并探测内置 Python 和 UNO。校验失败时检查版本、解包方式和目录结构。
3. 打包工具会获取 [Electron 45.5.0](https://github.com/electron/electron/releases/tag/v45.5.0)。本地缓存可设 AC_DESKTOP_ELECTRON_ZIP_DIR 指向含 electron-v45.5.0-win32-x64.zip 的目录，脚本使用 electron 包的 checksums.json 核对。
4. 安装程序使用 desktop 锁文件中的 electron-winstaller 5.4.4 及随包 Squirrel、7-Zip 和 NuGet。大包建议将 AC_WINDOWS_NUGET_EXE 指向 [NuGet CLI 6.14.4](https://dist.nuget.org/win-x86-commandline/v6.14.4/nuget.exe)，脚本校验其摘要。另备 [7-Zip](https://www.7-zip.org/) 命令行供成品检查。

## 通用版构建

确保当前会话未设置 AC_DESKTOP_DISTRIBUTION、AC_DESKTOP_SERVER、AC_DESKTOP_SERVER_NAME、AC_DESKTOP_UPDATE_ORIGIN 和 AC_WINDOWS_SIGN_PARAMS。以下示例路径可替换。根目录与 desktop 有独立锁文件，需保留开发依赖及可选的 Windows x64 原生模块。

~~~powershell
node.exe -v
npm.cmd -v
$env:AC_DESKTOP_NODE_EXE = (Get-Command node.exe).Source
$env:AC_WINDOWS_LIBREOFFICE_DIR = 'C:\loimg'
$env:AC_DESKTOP_OUTPUT_DIR = 'C:\acout'
npm.cmd ci --include=dev --include=optional
if ($LASTEXITCODE) { throw 'Workspace dependencies failed' }
npm.cmd --prefix desktop ci --include=dev --include=optional
if ($LASTEXITCODE) { throw 'Desktop dependencies failed' }
npm.cmd --prefix desktop run package:windows -- --app-only
if ($LASTEXITCODE) { throw 'Application build failed' }
~~~

npm 先编译 compute-contracts，随后构建本机 Core、数据库迁移与准入规则、计算模块及目录、离线和工作站三套界面。工作站会从 compute/src 和 compute/scripts 生成 OCR 连接器，写入 output/vnext。读取末行 JSON 中的 appDirectory。通用版 distribution.json 的 server 和 updateOrigin 应均为 null。使用全新 Windows 用户配置核对首次启动的服务器选择界面。

完整安装程序会另建目录重新构建，自动用 Squirrel 读取器检验提取结果。按提示填入本次输出 JSON 中的路径。

~~~powershell
npm.cmd --prefix desktop run package:windows
if ($LASTEXITCODE) { throw 'Installer build failed' }
$setup = Read-Host 'installer'
$app = Read-Host 'appDirectory'
$version = (Get-Content desktop/package.json -Raw | ConvertFrom-Json).version
& ./desktop/scripts/verify-windows-distribution.ps1 -SetupPath $setup -ExpectedVersion $version -SevenZipPath (Get-Command 7z.exe).Source -ApplicationDirectory $app
~~~

保留同目录的 AcademicCloud-Setup.exe、RELEASES 和完整 nupkg。以上命令构建未签名候选。签名发行需另配 AC_WINDOWS_SIGN_PARAMS、Windows SDK 的 AC_WINDOWS_SIGNTOOL_EXE 和独立核定的 AC_WINDOWS_SIGNTOOL_SHA256，验证时增加 -RequireSigned。另在隔离环境检查安装、首次启动、离线导出和卸载。

## 对应源码交付

依据[项目许可](../LICENSE)和[第三方声明](../legal/THIRD-PARTY-NOTICES.md)核对实际产物。为每次发行保留源码快照、修改记录、锁文件、构建与安装脚本、公开构建参数、工具版本和产物摘要。核对本机 Core 的 runtime-manifest.json、Node 许可、Electron 的 LICENSE 与 LICENSES.chromium.html、Office 的 SOURCE.txt 和许可文件。随发行物提供适用的第三方声明。

按 AGPL 第 6 条提供目标代码的完整对应源码。采用网络下载时，在同一下载位置提供该版本的免费源码和构建说明。修改版提供远程交互服务时，按第 13 条显著提供运行版本的免费对应源码入口。逐项核实原生模块、字体、编解码器、运行库和安装器的再分发条件，补齐适用的源码与声明。[Node 源码](https://github.com/nodejs/node/tree/v24.16.0)、[Electron 源码](https://github.com/electron/electron/tree/v45.5.0)、[Office 源码归档](https://downloadarchive.documentfoundation.org/libreoffice/old/26.2.4.2/src/) 和[依赖记录](../legal/sources.json)可用于定位上游。仅提供上游链接不足以完成对应源码交付。

[Windows 原生组件与对应源码](../legal/WINDOWS-NATIVE-NOTICES.md)。安装后请在版本目录 resources/notices 下核对项目许可和随包声明。

## 复现 Windows 图标

在根目录按锁文件安装工作区依赖后运行 `node desktop/scripts/windows-icon.mjs`。脚本使用 compute 已锁定的 Canvas 依赖，先将[网站图标](../frontend/public/favicon.svg)渲染为 256 像素母版，生成 16、24、32、48、64、128、256 像素七档 PNG，组装 ICO 并逐字节核对[桌面图标](../desktop/src/academiccloud.ico)。Windows x64 已验证，其他平台的渲染器可能有差异。若要另存文件，可使用 `node desktop/scripts/windows-icon.mjs new-icon.ico`。已有同名文件时会中止。
