# 0.5.2 第三方源码附件 / Third-party source supplements

以下文件供发行者与本版本源码、构建说明和[第三方声明](../legal/THIRD-PARTY-NOTICES.md)一并提供。保留各附件的 SHA-256 校验文件。不同版本和平台需重新核对。本仓库目前只发布源码，没有发布安装包，所以这三份附件也还没有公开下载。它们会与将来的安装包一起提供。自行打包分发的人，请按下表和第三方声明中的上游地址取得对应源码。0.5.3 的第三方组件版本与 0.5.2 相同，沿用这三份附件。

Keep the original notices and distribute these files alongside the matching application source and build instructions. This repository currently publishes source code only and no installer, so the three archives are not offered for download yet. They will accompany a future installer. If you distribute your own build, obtain the matching sources from the upstream addresses below and in the notices. Version 0.5.3 uses the same third-party component versions as 0.5.2, so these three archives still apply.

| 文件 / File | 内容 / Contents |
| --- | --- |
| AcademicCloud-0.5.2-citeproc-2.4.63-source.zip | [citeproc 2.4.63](https://github.com/Juris-M/citeproc-js/tree/73bc1b44bc7d54d0bfec4e070fd27f5efe024ff9) 运行模块、91 份分文件源码、上游许可和离线组装脚本。Editable sources, original licenses and offline reproduction of the CommonJS module. |
| AcademicCloud-0.5.2-Windows-native-sources.zip | Windows x64 的 WTL、FFmpeg、Canvas 及本机 Core 原生扩展的相关源码与声明。Selected native sources and notices. See the scope notes inside each directory. |
| LibreOffice-26.2.4.2-source-guide.zip | [LibreOffice 官方源代码档案](https://downloadarchive.documentfoundation.org/libreoffice/old/26.2.4.2/src/)索引、摘要和获取说明。Includes a retrieval guide and checksums. Obtain the source archives separately. |

## 离线校验 / Offline verification

将三份 ZIP 放在同一目录。在源码根目录用 Node.js 24 运行第一条命令，将末尾路径换成附件目录。通过后将 citeproc 附件解压至新的空目录，进入该目录运行第二条命令。重建不需要 npm 安装，也不会执行 citeproc 本身。可在第二条命令后附上新文件名，保存核对通过的结果。

Put the three ZIPs in one directory. From the source root, run the first command with that directory as its argument. After verification, extract the citeproc archive to an empty directory and run the second command there. No network access or package installation is required.

~~~sh
node scripts/verify-source-supplements.mjs ./downloads
node rebuild.mjs
~~~

citeproc 发布模块的预期长度为 967,493 字节，SHA-256 为 `55abba1a8b8b48c14323fd053f9646013b4b7a0c977938064ecf5195a502b9f1`。npm 元数据中的版本描述与[随包许可](../legal/licenses/citeproc.txt)有差异，采用授权正文和源码头注明确提供的 GNU AGPL 第 3 版。保留原始声明及上游许可选择。

The citeproc license and source header offer AGPL version 3 or later. AcademicCloud selects version 3. The upstream npm license field is preserved as published. The three archive checks confirm file identity only. Distributors still need to supply complete corresponding source for their actual builds, including their modifications and installation scripts, and ensure continued access to any separately hosted sources.
