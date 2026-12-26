# 0.5.5 更新说明 / Changes in 0.5.5

[返回项目首页](../README.md) · [English](#english)

本次更新涉及网盘和工作站。从 0.5.4 升级无需变更数据库。

- 在网盘的「文件」列表拖入文件即可上传到当前文件夹。拖入含子目录的文件夹时，确认后会把文件放在同一个目标文件夹里，不保留子目录结构。
- 上传队列不设文件总数上限。传输列表分页显示，上传过程中可以继续添加文件。站点的存储配额、文件大小和权限限制仍然适用。
- 在工作站添加文献时，同样大小的 PDF 按内容分块核对。可以翻页检查每份文件的处理方式，一次提交所有页选中的原件。
- 批量下载到本机文件夹时，网盘会同时处理多份文件，逐份申请下载授权。

## English

This update changes Drive and the workstation. Upgrading from 0.5.4 requires no database migration.

- Drop files on the Files list in Drive to upload them to the current folder. If you drop a folder with subfolders, Drive asks before putting all files in one destination without recreating the subfolders.
- The upload queue has no file count limit. You can browse transfers by page and add more files during an upload. Site quotas, file size limits and permissions still apply.
- When you add literature, the workstation compares equal-sized PDFs by content in chunks. Review individual files by page and submit selected originals from all pages together.
- When saving a batch to a local folder, Drive downloads several files at a time and requests permission for each file separately.

### 自部署 / Self-hosting

随附的 Nginx 配置通过现有登录会话保护 Windows 安装包。部署时请启用 nginx 的 auth_request 模块。此仓库仅发布源码。自行构建并提供安装包的站点，成员登录网盘后可选择「下载工作站」。

The supplied Nginx configuration requires the auth_request module and a valid site session to download the Windows installer. This repository distributes source only. If your site hosts its own build, sign in to Drive and choose Get Workstation.
