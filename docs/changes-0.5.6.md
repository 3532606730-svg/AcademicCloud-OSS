# AcademicCloud 0.5.6 beta

[项目首页](../README.md) · [English](#english)

再次拖入整个文件夹时，网盘会优先将确认大小不重复的文件加入传输队列。Owner 向默认馆藏导入时，服务器分批核对大小和内容摘要。相同大小的不同文件仍能上传。传输面板显示核对进度，可以停止核对并保留已加入的文件，也可以只重试未核对的部分。

批量上传会在等待存储确认时继续处理后续文件。选择本机文件夹批量下载时，小文件可以和大文件同时传输，每份文件仍需单独授权。网络、对象存储、限流与磁盘速度会影响实际吞吐量。

工作站并行读取阅读进度和申请文档访问，等待进度确认后再显示目标页。本地 PDF 提前读取首块，桌面缓存并行读取大段数据。在线 PDF 在前台按需预读一块数据，节省流量模式下停用。网盘预览仍使用浏览器原生 PDF 阅读器。

从 0.5.5 升级无需数据库迁移。请先部署同版本服务端，再更新网盘和工作站。旧服务端缺少新的批量核对接口。此发行版仅提供源码，构建方法见项目首页。

## English

When you drop a folder again, Drive starts files with unmatched sizes first. The server checks sizes and digests in batches for Owner imports into the default library. Equal sizes alone never prove a duplicate. Stop checks without cancelling queued jobs, or retry just the unchecked files.

The upload queue can start more work while storage confirms earlier files. When downloading to a local directory, smaller files can proceed alongside large ones. Each file still requires its own authorization. Throughput depends on the network, storage, rate limits and disk.

The workstation overlaps progress lookup with document authorization, prepares the first local PDF chunk earlier and reads large desktop cache ranges in pairs. The online reader can prepare one extra chunk in the foreground when data saver is off. Drive still uses the browser’s own PDF viewer.

Deploy the server before Drive and the workstation. The batch endpoint requires the new server. No database migration is needed from 0.5.5. This is a source-only release. See the README for build instructions.
