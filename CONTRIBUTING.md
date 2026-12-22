# 参与开发 / Contributing to AcademicCloud

[中文首页](README.md) · [English home](README.en.md) · [配置与恢复 / Setup](docs/agent-setup.md)

## 从一个可以复核的研究问题开始

如果检索漏掉了某一页，请提供允许公开的最小样本、查询词、预期页码和实际结果。标明页码指 PDF 顺序、印刷页码还是古籍叶码。若问题只在私人材料中出现，可以自写两段短文复现，注明哪些部分是合成的。请勿提交私密原件、账号、站点配置、带签名的下载链接、模型对话或整份诊断日志。

For a missed result, give a redistributable sample, a query, the expected page and what actually happened. Specify the page convention. A synthetic two-page document is often enough. Label synthetic inputs. Keep private documents, accounts, site configuration, signed URLs, model sessions and raw logs out of issues and patches.

## 在干净副本中构建 / Build a clean checkout

在项目根目录使用 Node.js 24.16.0 和 npm 11.19.1。安装依赖需要网络或可用缓存。以下操作无需创建账号或配置模型。不要把工作副本指向现用数据库。Windows 可用 npm.cmd。

Use Node.js 24.16.0 and npm 11.19.1 from the repository root. Installation requires network access or a populated cache. Use an isolated checkout without live database settings. No account or model key is needed.

~~~sh
node --version
npm --version
npm ci --strict-allow-scripts
npm run build
npm test
~~~

构建涵盖契约、后端、计算服务、网盘、工作站和离线页。根测试检查发布用空书目、部署配置、阅读器安全策略、对象存储跨域约定和可选目录行为。桌面应用使用单独的锁文件，见 [Windows 构建](docs/windows-build.md)。若要在本机试用，请按[配置指南 B](docs/agent-setup.md)创建临时环境。

The build covers the shared contracts, server, compute worker, Drive, workstation and offline page. Root tests check empty release catalogs, deployment files, reader policy, storage CORS and optional catalog behavior. Windows packaging has its own lockfile. Use the Windows guide above. For a disposable local trial, follow section B of the setup guide.

## 从哪里读代码 / Code map

| 任务 / Task | 入口 / Entry point | 改动时关注 / Check |
| --- | --- | --- |
| 网盘与工作站 / Drive and workstation | [Drive](frontend/src/drive-main.tsx) · [Workstation](frontend/workstation/main.tsx) | 同一账号在两个入口的权限和文件可见性 / Access and file visibility |
| 桌面与本机服务 / Desktop and local services | [Electron](desktop/src/main.mjs) · [Core](backend/src/main.ts) | 离线重启和站点隔离 / Offline restart and site isolation |
| AI 工具 / Research tools | [Registry](backend/src/research-agent/tool-registry.ts) | 工具可见范围、执行授权、审批与证据 / Discovery scope, execution rights, approval and evidence |
| 书目与原页 / Catalogs and pages | [Catalog guide](backend/src/research-sources/data/README.md) · [Example tests](backend/test/research-sources/optional-catalogues.test.ts) | 区分未装书目和检索零命中 / Distinguish a missing catalog from zero matches |
| 计算任务 / Compute jobs | [Contracts](compute-contracts/src/index.ts) · [Worker](compute/src/main.ts) | 接收、失败、重试与恢复 / Dispatch, failure, retry and recovery |
| 部署 / Deployment | [Site guide](deployment/README.md) · [Tests](backend/test/deployment/artifacts.test.ts) | 初始化、权限和回滚 / Initialization, permissions and rollback |

## 提交前 / Before opening a pull request

1. 在单独分支说明问题、修改理由和受影响的入口。给出复现步骤、实际运行的检查和未验证的条件。涉及权限时同时测试允许与拒绝。涉及存储时说明回滚办法。
2. 保持十个书目占位文件为空。另建副本测试有权安装的[本地书目](backend/src/research-sources/data/README.md)。这些文件受 Git 跟踪，忽略规则无法保护其内容。提交前检查暂存差异和新增文件。
3. 自有代码采用 [AGPL-3.0-only](LICENSE)。新增依赖、字体、模型、样例和数据须说明授权、上游版本、修改内容及再分发条件。请更新[第三方声明](legal/THIRD-PARTY-NOTICES.md)及实际适用的源码取得说明。

Describe the problem, rationale, affected entry points, reproduction steps, checks run and limits in your pull request. Exercise both allowed and denied paths for permission changes. Explain rollback for storage changes. Keep the ten tracked catalog placeholders empty. Test licensed snapshots in another checkout. Review the staged diff and untracked files. Project code uses AGPL-3.0-only. Document origin, version, changes and redistribution terms for every new dependency or asset and update the applicable notices.

~~~sh
node scripts/check-empty-catalogues.mjs
git status --short
git diff --cached --stat
git diff --cached --check
~~~

## 后续方向 / Roadmap

欢迎提供可公开复现的跨文字检索与 OCR 样本、可逐页核对的引文案例，以及带明确许可条件的新学术资源接口。复杂研究的长程判断、疑难校订的自动审核质量和真实异机协作验证仍需持续改进。这些方向没有承诺的交付日期。

Useful contributions include multilingual search and OCR examples, page-level citation cases and documented access terms for new scholarly sources. Long-running research judgment, quality of automated correction review and collaboration across separate physical machines remain areas for further evaluation. These priorities carry no promised release date.

