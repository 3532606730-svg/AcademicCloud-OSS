# 0.5.3 更新说明 / Changes in 0.5.3

[返回项目首页](../README.md) · [English](#english)

0.5.2 里有不少写死的规则，会提前截住 AI 能做完的事。0.5.3 逐条查了一遍，放开了没有必要的部分，也修好了一批因此出现的错误。数据库结构没有变化，不需要迁移。

## 编目

- 题名页由 AI 逐页判断，不再先用固定字样筛选。没有「Abstract」字样的论文，和题名被拆成很多短行的扫描件，现在也能送到模型面前。
- 模型按固定结构作答。个别字段写错时只丢掉那个字段，其余题录保留。
- 每条题录仍要能在原页文字里逐字找到依据，写入前仍由人确认。
- 识别引擎启动失败，或占用标记没有清掉时，计算服务会自己恢复，不再停在原地等人重启。

## 研究助手

- 工具拒绝请求时会说明原因，并告诉模型怎样改。一批资料里有几份不能读时，先交出能读的部分，再列出没读到的。
- 可以不带检索词列出整座馆藏，附年份、语种、出版者和类型，每页 80 条，按需续取。
- 同一轮里可以逐条确认多处改动，每条各自写入。你同时改别的段落，不影响其他提案。
- 改稿之后继续追问，助手仍记得前面的对话。
- 一次最多把问题拆成八个分支。长时间没有进展时，先请模型就已有材料写出答案，再结束本轮。
- 自己配好密钥的 OpenAI 或 Anthropic 格式服务都可以授权使用。用量按每次请求的实际大小预留。
- 没有打开的课题，若没向馆藏核对过原件，会写明「未核对」，不再显示成「不可用」。

## 阅读、文稿与书目

- 全书检索和文字导出不再限于前 500 页。目录最多显示 3,000 条。
- 版本对读一次最多 16 份。单条脚注最多 2 万字。
- 书目导入一次最多 8 MiB，分批写入。
- 脚注核对可用于自己的任何一份文稿，长稿分段给出结果。
- 关掉最后一份原件后，写作页保持打开。

## 保留不动的部分

账号与馆藏权限、密钥保存方式、自己设定的费用上限、原件保护，以及写入前由人确认，都和以前一样。

部分服务只用模拟回复做过测试，没有用真实密钥逐家验证。扫描质量差的外文古籍，编目仍可能只得到题名，或者空手而归。

## English

Version 0.5.2 contained many fixed rules that stopped the assistant before it could finish. Version 0.5.3 removes the unnecessary ones and repairs the errors they caused. The database schema is unchanged and no migration is needed.

- **Cataloguing.** The model reviews every candidate page instead of relying on fixed wording. One bad field no longer voids the whole record. Every value must still appear word for word on the page, and a person confirms it before it is saved. The compute service recovers by itself from a failed engine start or a stale lock marker.
- **Assistant.** Refused tool calls explain why and what to change. Batches return what can be read and name the rest. A whole library can be listed without a search term, 80 titles per page. Several changes proposed in one turn can be confirmed one by one. The conversation continues after you edit the draft. One question can be split into eight branches. Any service in the OpenAI or Anthropic format that you configure with your own key can be authorised.
- **Reading, drafts and bibliographies.** Search and text export cover the whole document. Up to 16 versions can be compared. A footnote can hold 20,000 characters. Bibliography imports accept 8 MiB. Footnote checks work for any of your own drafts. The draft stays open when you close the last source beside it.
- **Unchanged.** Accounts and library permissions, key storage, your own spending limits, protection of originals, and confirmation by a person before anything is written.

Some services were tested with simulated replies only, not with a real key for each provider. Cataloguing can still return just a title, or nothing, for poorly scanned early books.
