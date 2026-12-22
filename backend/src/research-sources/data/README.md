# 研究来源书目与本地安装

此源码版本只提供空索引。下表记录预期来源、改编方式和待复核的条款，安装或分发前请独立核实所用版本的授权范围，软件的 AGPL 许可只涵盖项目自有代码。分发含这些索引的构建时，请一并提供本说明、署名与对应条款。书影、影印件、档案正文及第三方链接内容由原馆另行管理。这里列出的改编由 AcademicCloud 完成。

| 文件前缀 | 提供者、版本和改编 | 条款 |
| --- | --- | --- |
| berlin-sinica | [Staatsbibliothek zu Berlin](https://oai.sbb.berlin/) 2026-12-05，提取 sinica 集合的 Dublin Core 书目。rights 字段指向单件影像条件 | [馆方自制书目说明](https://lab.sbb.berlin/bibliographische-daten-aus-dem-stabikat/) · [CC0](https://creativecommons.org/publicdomain/zero/1.0/) |
| bnf-pelliot | [Bibliothèque nationale de France](https://api.bnf.fr/fr/dumps-de-bnf-archives-et-manuscrits) 2026-08-01，关联 EAD、手稿部 XLSX 与 ARK，筛选 Pelliot chinois 题录 | [Licence ouverte de l’État](https://api.bnf.fr/fr/dumps-de-bnf-archives-et-manuscrits) |
| dila-open-places | [Dharma Drum Institute of Liberal Arts 法鼓文理學院](https://authority.dila.edu.tw/downloads/authority_place.2026-12.zip) 2026-12-01，筛选可开放的 TEI 地名并重排，排除合作方与未明确分类的记录 | 改编索引沿用 [CC BY-SA 3.0 Unported](https://creativecommons.org/licenses/by-sa/3.0/) |
| frus-toc | [Office of the Historian, U.S. Department of State](https://github.com/HistoryAtState/frus/tree/e971439bc93cff20e2e72f7ed8a70118b336b954) FRUS 固定版 e971439b，提取英文卷目、章节及文件范围 | 上述出版方仓库声明为公有领域 |
| kanripo | [Kanseki Repository](https://github.com/kanripo/KR-Catalog/tree/781711923e2ce6f82f6dacfb8576cd80774b7ec0) 78171192，提取 KR 目录、著者和版本字段 | [机构授权](https://api.github.com/orgs/kanripo)，改编索引沿用 [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) |
| kyoto-toho | [京都大学人文科学研究所附属人文情報学創新センター](https://toho-iiif-nextjs.vercel.app/books) 2026-12-05，按书目提取東方学 IIIF 図書館题名、著者、分卷和关联编号 | [馆方声明](https://toho-iiif-nextjs.vercel.app/sitepolicy) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| ncl-rubbings | [國家圖書館，資料集 45798](https://data.gov.tw/dataset/45798) 2025-03-18，转换 Big5 CSV、规范题录字段、区分重号 | [政府資料開放授權條款第 1 版](https://data.gov.tw/license) |

## 可选的本地目录

上表七项依次对应 berlin、bnf、dila、frus、kanripo、kyoto、ncl。请从有权使用的来源取得对应版本的 JSON，保持原文件名，在仓库根目录按需运行例如 `node scripts/install-catalogue.mjs bnf /path/to/authorized-json`。该路径指向含索引文件的文件夹。七项只接受固定版本的本地文件，不提供自动下载。缺少快照时对应查询返回 unavailable，DILA 人名查询不依赖地名索引。安装后重新构建并重启。

公开源码中 jacar-mofa、jacar-excerpts 和 naoj-rare-books 三个 JSON 只含空数组。其整批再分发权尚待核实。缺少目录时检索返回 unavailable。安装前请确认自身有权使用对应来源。Node 24 安装项目依赖后，在仓库根目录按需执行一条命令。

- 运行 `node scripts/install-catalogue.mjs jacar` 从[日本外务省清册页](https://www.mofa.go.jp/mofaj/annai/honsho/shiryo/info_03.html)下载两份工作簿，并从[JACAR 专题](https://www.jacar.go.jp/topicsfromjacar/02_persons/index02_012.html)解析书目和选页编号。
- 运行 `node scripts/install-catalogue.mjs naoj` 从[国书数据库的天文台清册](https://kokusho.nijl.ac.jp/page/list-tenmondai.html)提取书志字段。[馆方条件](https://kokusho.nijl.ac.jp/page/terms.html)另行适用。
- 以上命令末尾可加已获授权的本地 JSON 所在目录，按相同文件名离线导入。两种方式都核对固定版本 JSON 摘要。上游改版后需复核数据及条款。工具拒绝覆盖未知本地内容。若中途停止，重跑相同命令即可补齐缺项。

构建过程不会自动下载。安装后重新构建前端与后端并重启。仅在本地副本使用这些数据。对外分发前请从干净检出重新构建，确认全部十个 JSON 仍为空（运行 `node scripts/check-empty-catalogues.mjs`），避免把题录打包进前端资源或其他制品。

## 在独立目录尝试重建索引

以下命令从仓库根目录运行。请在独立副本操作，部分脚本会联网或覆盖原索引。上游内容、时间戳或字段顺序变化可能导致校验失败，请保留原有版本约束，复核新版本后再调整。Python 需 3.10 以上，PowerShell 需 7。BnF 需要上述版本工作簿及已解压的 Pelliot chinois 子目录，FRUS 需要固定版本的 Git 工作树，KR-Catalog 需要对应提交的 GitHub codeload tar.gz，NCL 使用[原馆 CSV](https://rbook.ncl.edu.tw/NCLSearch/stone.csv)。

```sh
node scripts/research/build-berlin-sinica-catalog.mts --output backend/src/research-sources/data/berlin-sinica-20261205.json
python scripts/database-directory/import-bnf-pelliot.py index.xlsx "Pelliot chinois" --write
node scripts/database-directory/refresh-dila-open-places.mts
node scripts/database-directory/refresh-frus-catalog.mts /path/to/frus
python scripts/database-directory/import-kanripo-catalog.py KR-Catalog.tar.gz
node scripts/database-directory/import-kyoto-toho.mts --write
pwsh -File scripts/research/build-ncl-rubbings-catalog.ps1 -CsvPath stone.csv
```
