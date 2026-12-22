# 自部署站点的数据库迁移、备份与恢复

适用于公开源码包 deployment/README.md 部署示例中的 Linux、Bash、systemd、SQLite 和私有 OSS。以下命令会操作所配置的站点。先在隔离环境走通流程。提前记录可接受的数据损失和停机时间，安排维护窗口。保留上一版程序、对应源码、依赖和配置。

**数据库备份不包含 OSS 原件、保险库密钥、设备上未同步的资料。** 暂停所有写入方，包括后台作业、共享计算回写、对象清理、直传和同步，等待在途上传结束。记录同一恢复点的数据库回执、对象键与版本、大小及校验值。用有权使用的存储工具保留独立可读的对象副本，验证取回与校验。版本控制仍可能受生命周期过期、删桶或账号失陷影响。另行加密保管站点配置、凭据和原保险库密钥，恢复时不要重新生成密钥。

## 1. 用当前版本生成并验证备份

在已构建的当前版本根目录执行，先对照服务环境核实绝对路径。以下各节使用同一个 Bash 会话。新部署按部署示例先构建，源码目录默认没有 dist。备份根目录可替换为已挂载的受控备份卷，切勿使用网站静态目录。临时卷和目标卷各预留至少一份完整库的空间，同卷至少两份，另留索引和演练余量。

```bash
set -euo pipefail
umask 077
cd /opt/academiccloud/current
OLD=$(pwd -P)
printf 'Current release %s\n' "$OLD"
DB=/var/lib/academiccloud/academiccloud.sqlite
test -f backend/dist/operations/recovery-main.js
sudo -u academiccloud test -s "$DB"
sudo test ! -L "$DB"
db_node() {
  sudo -u academiccloud env DATABASE_PATH="$DB" \
    MIGRATIONS_DIRECTORY="$PWD/database/migrations" \
    RULESET_ADMISSIONS_DIRECTORY="$PWD/database/ruleset-admissions" \
    /usr/bin/node "$@"
}
sudo systemctl stop academiccloud.service
GEN=$(sudo -u academiccloud mktemp -d /var/lib/academiccloud/recovery.XXXXXXXX)
printf 'Recovery directory %s\n' "$GEN"
B="$GEN/backup.sqlite"
R="$GEN/receipt.json"
OPS=backend/dist/operations/recovery-main.js
db_node "$OPS" backup-create --backup="$B" --receipt="$R"
db_node "$OPS" receipt-verify --backup="$B" --receipt="$R"
db_node "$OPS" restore-drill --backup="$B" --receipt="$R"
```

停 Core 只覆盖本机该单元，其他写入方仍须单独暂停。若在另一终端复核，重新配置 DB、GEN、B、R、OPS 和 db_node，并切到与备份匹配的旧版本目录。任何命令失败都应保持停写，排查路径、权限、空间、版本和校验结果，不覆盖已有文件。记下 GEN、旧版实际目录、部署版本和备份时间。将备份与回执按原文件名成组加密转存到独立故障域，单独保护回执和解密材料。用取回的副本再次验证。回执可以检测不一致，无法单独证明来源可信。

三次操作均须退出 0 并返回 status 为 ok。演练在临时副本上检查 health 为 ok、readiness 为 ready、maintenanceMode 为 dry_run、cleanupCompleted 为 true。它使用内存存储且不打开网络监听。还要在隔离站点用独立对象副本、匹配密钥和测试账号验证文件可打开、权限隔离、解密与下载，禁止让演练站连接线上桶或同步客户端。

若只需独立 SQLite 快照，可使用下列替代命令。它们不生成上述回执，不能直接用于需要回执的演练。版本不匹配时先找回生成备份的程序和迁移目录。

```bash
db_node backend/dist/operations/backup-main.js create --output="$GEN/standalone.sqlite"
db_node backend/dist/operations/backup-main.js verify --input="$GEN/standalone.sqlite"
```

## 2. 初始化与迁移

先在隔离环境对已验证的恢复副本试升级，记录耗时与结果。全新站点按部署说明创建服务身份和受保护的数据库目录。升级已有站点时，确认数据库是预期的非空文件，避免路径错误时创建空库。将 NEW 设置为已构建、服务用户可读的新版本绝对路径。先验证备份链可恢复，再在维护窗口继续。

```bash
cd "${NEW:?Set NEW to the built release directory}"
sudo -u academiccloud test -s "$DB"
test -f backend/dist/persistence/sqlite/initialize-database.js
db_node backend/dist/persistence/sqlite/initialize-database.js
```

完整初始化包括迁移、规则准入和索引。单独执行 `db_node backend/dist/persistence/sqlite/migrate.js` 只处理迁移，不能替代初始化。迁移逐步提交，后续失败时不能假定整个升级已回滚。索引分批重建中断时先查明原因，在同一版本停服重跑完整初始化。禁止手改迁移历史、删索引状态或跳过准入。

成功后按部署方式切换 current，核对服务、静态文件、迁移及规则目录均指向同版。保持外部写入关闭，启动并检查。

```bash
sudo systemctl start academiccloud.service
curl -fsS http://127.0.0.1:3000/api/health
curl -fsS http://127.0.0.1:3000/api/ready
```

核实响应状态、反向代理、登录、文件读取、搜索和共享权限。用专用测试资料验证一次上传下载与校验，确认无误再逐步恢复写入，保留上一个已验证恢复点。

## 3. 故障与回退

1. 立即隔离入口并停写，停止服务和相关作业。记录故障时间、版本、部署路径以及上次备份后的新增写入。先保存当前状态。回退会丢失恢复点之后的变更，先确定补录和冲突处理方案。
2. 确认所有数据库连接已关闭，将故障数据库及同名 -wal、-shm 和存在的日志文件一起封存至独立事件目录。不能只复制运行中的主文件，也不能让旧 WAL 与恢复库混用。保留故障对象版本，不清桶、不覆盖原件。
3. 用原版本目录重新执行 receipt-verify 与 restore-drill。将已验证的独立快照复制到全新的受控目录，保持原备份只读。恢复对应版本的 OSS 对象、配置与原密钥，复核权限和摘要。切回匹配的程序与数据路径，确认服务实际使用的 DATABASE_PATH、属主与写权限。不可让旧程序直接打开已升级数据库。
4. 在隔离状态复做健康、就绪和业务检查。恢复旧库可能重新启用过期的授权状态，复核账号、会话、撤权记录和共享范围后再接入客户端。记录实际损失与恢复时长。若检查失败，保持停服并回到已验证的恢复点。

本源码提供的 restore-drill 不执行在线替换。retention-plan 只生成计划。源码未配套交付生产站点的对象导出与读取脚本、站点加密收件人、异地保管任务和自动切换流程。部署者须自行建立并验证这些环节。
