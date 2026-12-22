# AcademicCloud 源码资源及许可

本页补充 [依赖声明](THIRD-PARTY-NOTICES.md)。第三方资源各自沿用所列许可。再分发时请保留相应的版权声明、许可全文、来源和修改说明。

## OpenCC 字符折叠表

Copyright (c) OpenCC contributors

[检索用派生表](../compute-contracts/src/han-fold-data.ts) 由 OpenCC 的 [TSCharacters.txt](https://github.com/BYVoid/OpenCC/blob/fae2a0a911c30764e669a7d8b0591cd8e852934a/data/dictionary/TSCharacters.txt) 生成，采用 [Apache License 2.0](../compute-contracts/LICENSE.OpenCC.txt)。项目提取单字繁简对应关系，解析连续映射，将 2,965 对 BMP 汉字编码成检索用字符串。原表 SHA-256 为 `9ff46a7d30e5765375eb13d33f2b03a34d298913caf2b120380679f33ae1642d`，据派生表头注记录。

## 界面字体

两份 WOFF2 均为改名后的衍生字体，采用 SIL Open Font License 1.1。请随字体分发下列完整声明。上游版本及字形信息见[字体审计记录](../frontend/public/prototype-fonts/font-audit.json)。

### [AC Interface Sans](../frontend/public/prototype-fonts/ac-interface-sans.woff2)

Copyright (c) 2016 The Inter Project Authors (https://github.com/rsms/inter)

[上游字体 InterVariable.ttf](https://raw.githubusercontent.com/rsms/inter/353b61b9f4430d5f420d56605a6e7993e0941470/docs/font-files/InterVariable.ttf) · [OFL 1.1 全文](../frontend/public/prototype-fonts/inter-OFL.txt) · [上游许可](https://raw.githubusercontent.com/rsms/inter/353b61b9f4430d5f420d56605a6e7993e0941470/LICENSE.txt)

### [AC Research Sans](../frontend/public/prototype-fonts/ac-research-sans.woff2)

Copyright 2010-2024 Adobe (http://www.adobe.com/), with Reserved Font Name 'Source'. All Rights Reserved. Source is a trademark of Adobe in the United States and/or other countries.

[上游字体 SourceSans3VF-Upright.ttf](https://raw.githubusercontent.com/adobe-fonts/source-sans/87b37a2daaed80fcb8e8ccb0085c4d72ddade12e/VF/SourceSans3VF-Upright.ttf) · [OFL 1.1 全文](../frontend/public/prototype-fonts/source-OFL.txt) · [上游许可](https://raw.githubusercontent.com/adobe-fonts/source-sans/87b37a2daaed80fcb8e8ccb0085c4d72ddade12e/LICENSE.md)

## 通用版图标

[应用标识](../frontend/public/favicon.svg)由圆角底板、文献层和短线构成。[生成脚本](../desktop/scripts/windows-icon.mjs)将该标识转换成[七档 Windows 图标](../desktop/src/academiccloud.ico)，[构建说明](../docs/windows-build.md)列出复现方法。[界面图标](../frontend/src/icons.tsx)按控件用途用 SVG 基本图形及路径绘制，含 24 个 React 组件。图标源文件和生成脚本按项目的 [AGPL-3.0-only](../LICENSE) 提供。上述第三方字体、数据及渲染依赖仍适用各自的许可。
