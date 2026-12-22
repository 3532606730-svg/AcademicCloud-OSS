# AcademicCloud · 第三方软件声明与来源

本清单对应 0.5.3 的 npm 运行依赖和合并候选，第三方版本与 0.5.2 相同。AcademicCloud 自有代码采用 [GNU AGPL 第 3 版](licenses/AGPL-3.0-only.txt)（AGPL-3.0-only）。第三方作品保留各自的版权、许可及附带说明。本清单不覆盖完整安装程序、宿主系统、外部模型、用户内容或所有原生组件。

## 查找和取得原件

1. 在 [sources.json](sources.json) 中按名称和版本查找。共 371 个不同的包和版本组合，来自 Windows Core、Windows 计算模块和 Linux Core 共 243 条合并去重后的安装路径，以及前端和语言识别的 167 个合并候选。两组有交集。areas 中的 candidate 表示候选，实际分发取决于构建选项和目标平台。
2. 按 notices 中的编号查 [DEPENDENCY-NOTICES.txt](DEPENDENCY-NOTICES.txt)，同时保留 extra 列出的补充文件、随包头注和归属信息。文件哈希对应原始许可文件，README 中的许可仅摘录授权段落。PDF.js 的 CMap、色彩配置、字体和 WASM 条款分别列在其记录中。
3. archive 是固定版本的 npm 归档地址，可直接下载。以 Node.js 核查下载时，可在下载目录运行下列命令，将文件名换成当地保存的名称。结果须与 integrity 完全一致。archiveVerified 仅表示所列归档在本次整理时通过完整性核验。若有 source 和 reference，可继续查看对应的上游提交及许可依据。其余包可从下载归档的 package.json 查 repository，再按具体版本核对。预编译归档可能不含可编辑源码。

~~~sh
node -e "const b=require('node:fs').readFileSync(process.argv[1]); console.log('sha512-'+require('node:crypto').createHash('sha512').update(b).digest('base64'))" package.tgz
~~~

## 许可补充

| 组件 | 作者或版权方及依据 |
| --- | --- |
| @ai-sdk/provider-utils 5.0.72 | [Vercel 原声明](licenses/provider-utils.txt)及 [Apache License 2.0](licenses/Apache-2.0.txt)。按包的版本标签定位，仓库根目录 LICENSE 与对应提交一致。 |
| @epic-web/invariant 1.0.0 | [该版 README](https://github.com/epicweb-dev/invariant/blob/547be2246d3c39f8ca44dd0502b1aa70bf4378af/README.md) 和包元数据均声明 MIT。上游未另附版权行，保留作者 Kent C. Dodds 的署名并附[标准 MIT 条款](licenses/invariant.txt)。 |
| @napi-rs/canvas 与 @napi-rs/canvas-win32-x64-msvc 1.0.7 | 共用 [Canvas MIT 声明](licenses/@napi-rs_canvas.txt)。Windows 子包的 package.json 与主包对应提交相符。另附构建引用的 [Skia 条款](licenses/Skia.txt)和 [ICU 声明](licenses/ICU.txt)。下文列出原生库核验范围。 |
| @nodable/entities 3.1.0 | [Nodable 的 MIT 许可](licenses/@nodable_entities.txt)，取自发布提交的根目录。 |
| abstract-logging 2.0.1 | 按 README 指向的 [James Sumners 的 MIT 页面](https://jsumners.mit-license.org/)附[正文](licenses/abstract-logging.txt)。页面年份随访问时间变化，本份摘录为 2026 年。 |
| copy-to 2.0.1 | [原始版权头](licenses/copy-to-header.txt)及[对应提交的 MIT 条款](licenses/copy-to.txt)。 |
| os-name 1.0.3 | [Sindre Sorhus 的 MIT 许可](licenses/os-name.txt)，取自发布提交。 |
| sdk-base 2.0.1 | [源码头](https://github.com/node-modules/sdk-base/blob/14c82875ba239fbb22647b13cd581497470279d6/index.js)注明 dead_horse and other contributors 及 MIT。保留该版版权行，补附[标准 MIT 条款](licenses/sdk-base.txt)。 |
| franc 6.2.0 | [MIT 原文](licenses/franc.txt)保留 Titus Wormer、Kent S Johnson、Jacob R Rideout、Maciej Ceglowski 四项署名。下文说明统计数据。 |
| citeproc 2.4.63 | Frank Bennett，2009–2019。[原始双许可声明](licenses/citeproc.txt)和[代码头](https://github.com/juris-m/citeproc-js/blob/73bc1b44bc7d54d0bfec4e070fd27f5efe024ff9/citeproc_commonjs.js)允许 CPAL 第 1 版或后续版本，或 AGPL 第 3 版或后续版本。AcademicCloud 选择 AGPL 第 3 版。清单的 declared 字段忠实记录 npm 元数据，其中 AGPL-1.0 与上述原文冲突，本次选择以原文为据。 |

补附的通用 [MIT 条款](licenses/MIT.txt)来自 [SPDX 模板](https://github.com/spdx/license-list-data/blob/main/text/MIT.txt)。[AGPL 正文](licenses/AGPL-3.0-only.txt)摘自 [GitHub 许可文本库](https://github.com/github/choosealicense.com/blob/gh-pages/_licenses/agpl-3.0.txt)，已去除网页元数据。

## 派生数据和原生组件

- franc 的 data.js、expressions.js 与 [6.2.0 源码](https://github.com/wooorm/franc/tree/4b17eaccaa256bb57c46d02414925eb272c3b565/packages/franc)逐字节匹配。[生成程序](https://github.com/wooorm/franc/blob/4b17eaccaa256bb57c46d02414925eb272c3b565/script/build.js)调用 trigrams 的 min，使用《世界人权宣言》多语材料生成的字符统计及 Unicode 15.0 文字系统数据。上游声明 trigrams 与 udhr 均为 ^5.0.0。随附两者 [5.0.0 的相同 MIT 条款](licenses/trigrams-udhr.txt)和 [Unicode 数据声明](licenses/Unicode-data-2022.txt)。[统计库](https://github.com/wooorm/trigrams/tree/5.0.0)、[语料工具](https://github.com/wooorm/udhr/tree/5.0.0)、[同期 Unicode 声明来源](https://github.com/unicode-org/icu/blob/release-72-1/icu4c/LICENSE)可分别查阅。未确认生成时所用的精确补丁版本。软件许可不授予单独分发各译文的权利。
- Canvas 的 [构建工程](https://github.com/Brooooooklyn/canvas/tree/062130c03715f275fd46a59a4bb224e907c91686)记录 [Skia 子模块](https://github.com/google/skia/tree/7219df0fb0ff64f26adad448f94e8c001b964e6a)，其 [DEPS](https://github.com/google/skia/blob/7219df0fb0ff64f26adad448f94e8c001b964e6a/DEPS)引用 [Chromium ICU](https://chromium.googlesource.com/chromium/deps/icu/+/d578f2e8b7bd5938e21cfb6bf15c079e0aa5b738/LICENSE)。这些声明只说明构建来源。预编译的 .node 和 icudtl.dat 仍需结合实际链接的库、编解码器和数据版本逐项核实。

## 源码取得与再分发

自行构建可按包版本和完整性从上游获取依赖。公开源码树保留项目许可、第三方声明及相关源文件中的版权信息。安装包及网络服务的发布者还应根据实际采用的组件准备完整对应源码、构建和安装脚本及修改记录。分发受 AGPL 约束的目标代码时须满足第 6 条。提供修改版的远程交互服务时须按第 13 条显著提供免费取得该运行版对应源码的机会。以上上游链接只用于定位依赖，完整对应源码须由发行者另行提供。


## 独立资源

[OpenCC 派生表及界面字体的来源和许可](SOURCE-ASSET-NOTICES.md) · [字符折叠表生成脚本](../scripts/retrieval/generate-han-fold.mjs)

[Windows 原生组件与源码取得](WINDOWS-NATIVE-NOTICES.md)。Windows 发行包在 `resources/notices` 下提供项目许可、声明及补充许可原文。涉及源码文件的相对链接请在对应源码包内打开。
