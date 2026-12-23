# 0.5.4 更新说明 / Changes in 0.5.4

[返回项目首页](../README.md) · [English](#english)

小版本，只改桌面客户端，数据库仍是 130 版，可以直接从 0.5.3 升级。

- 打开文献时，正文占满整个窗口，左边不再空出一条。
- 收藏集页面中间那一列恢复应有的样子，校订文字框另起一行，换行的引用靠左对齐，小对话框的勾选框和文字排在同一行。
- 选中原文点「问助手」时，如果上一次提问限定的范围已经失效，就直接读选中的这一段，不再要求重新选范围。你限定过的范围不会被放宽。
- 在「存储与同步」里识别已下载的文献，改用你在「文字识别」里选定的服务。此前不论怎么选，用的都是 Windows 自带的识别。
- 排队识别时，密钥被拒绝或服务连不上，会停下来等你处理。个别页面识别不了，会跳过并继续，进度里也不再把它算作已保存。
- 试读识别服务时，把「黃」读成「黄」这类同一个字的不同写法，不再算作没有读出。

## English

A small release that changes only the desktop client. The database stays at version 130, so 0.5.3 upgrades directly.

- An opened document fills the whole window. The empty column on the left is gone.
- The middle column of a collection page has its styles back. The correction box starts on its own line, wrapped citations align left, and check boxes in small dialogs sit on the same line as their text.
- Asking the assistant about a marked passage now reads that passage when the scope of an earlier question no longer applies. A limit you set is never widened.
- Recognising downloaded documents under Storage and sync uses the service chosen under Text recognition. It used Windows recognition before, whatever you had chosen.
- The recognition queue pauses when a key is refused or a service cannot be reached. It passes over single pages that cannot be read, and no longer counts them as saved.
- A trial of a recognition service counts another form of the same character, such as 黄 for 黃, as read.
