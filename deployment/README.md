# 自部署 AcademicCloud 网盘

以下命令适用于独立 Linux 主机上的首次安装，使用 Bash、Node.js 24（/usr/bin/node）、npm 11.19.1、systemd、支持 HTTP/2 和 ssl_reject_handshake 的 Nginx、SQLite 和私有阿里云 OSS 桶。先准备域名和 TLS 证书。云存储会产生费用。共享计算、编目桥和桌面安装包均为可选项，默认不启用计算。只在有权管理的环境执行。

## 构建与离线检查

在源码根目录以普通用户运行。安装依赖需要访问 npm。检查使用模拟响应，不访问存储服务。

~~~bash
npm ci --strict-allow-scripts
npm run build
node --test scripts/oss-cors-contract.test.mjs scripts/reader-csp-contract.test.mjs backend/test/deployment/artifacts.test.ts
~~~

## 在本机试用网盘

请在未继承任何站点配置的干净终端执行，尤其要避免 DATABASE_PATH 指向其他实例。完成上面的构建后，使用全新副本和独立测试数据。默认示例使用 SQLite 和内存对象存储，重启后文件内容会丢失，数据库中仍可能有记录。请勿上传研究原件。确认 3000 和 5173 端口可用。以下 Bash 命令在源码根目录执行。请使用独立的临时密码，长度为 12 到 1,024 个字符。

~~~bash
set -euo pipefail
test -z "${DATABASE_PATH-}"
test ! -e backend/.env
test ! -e database/academiccloud.sqlite
cp -n backend/.env.example backend/.env
npm run db:initialize --workspace @academiccloud/backend
read -rsp 'Initial Owner password > ' password
printf '\n'
printf '%s' "$password" | npm run account:provision --workspace @academiccloud/backend -- --login=researcher --password-stdin
unset password
npm run dev --workspace @academiccloud/backend
~~~

保留服务进程，在第二个终端从同一源码根目录运行以下命令。

~~~bash
npm run dev --workspace @academiccloud/frontend -- --host 127.0.0.1 --strictPort
~~~

打开 http://127.0.0.1:5173 ，用 researcher 和刚设置的密码登录，核对文件列表和新建文件夹入口。首位 Owner 只能在空库创建一次，重启只需重复两个终端的 dev 命令。其他账号通过[成员管理](../docs/roles.md)加入。

普通浏览器的 /workstation/ 显示桌面应用引导。专业研究和写作请使用[Windows 工作站](../docs/windows-build.md)及已部署的 HTTPS 站点。模型、OCR、费用和离线边界见[设置指南](../docs/models.md)。生产初始化或升级前请阅读[备份和恢复](../docs/recovery.md)。

## 主机与配置

将完整构建目录及相同平台的依赖安装到 /opt/academiccloud/current，保留工作区链接、database/migrations 和 database/ruleset-admissions。服务账号仅需读取程序，Nginx 仅需读取前端产物和公共资源。使用干净副本，不复制开发数据库或 .env。以下命令均从安装目录执行。已有同名用户或配置时先核查，勿覆盖。

~~~bash
cd /opt/academiccloud/current
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin academiccloud
sudo install -d -m 0700 -o academiccloud -g academiccloud /var/lib/academiccloud
sudo install -d -m 0700 /etc/academiccloud
sudo install -m 0600 deployment/env/academiccloud.env.example /etc/academiccloud/academiccloud.env
sudoedit /etc/academiccloud/academiccloud.env
~~~

在安装的环境文件中填写 APP_ORIGIN、COMPUTE_CORE_BASE_URL、OSS_ENDPOINT、OSS_REGION、OSS_BUCKET 和限定到该私有桶的访问凭据。OSS_ENDPOINT 是地域服务地址。可选 OSS_BROWSER_ENDPOINT 是绑定到同一个桶、带有效证书的独立 HTTPS 域名。省略时部分内联预览不可用。保持 HOST=127.0.0.1。只在受保护文件中存放凭据。

将 deployment/oss/reader-cors.xml 中的 cloud.example.edu 改为站点域名，在 OSS 控制台按该文件配置跨域规则，核对已有规则不会额外放行。以下检查仅向指定存储端点发送 OPTIONS。按提示填入完整 HTTPS 源，不含路径或末尾斜杠。OSS_BUCKET_ORIGIN 为带桶名的原生域名，供检查脚本使用。

~~~bash
read -rp 'APP_ORIGIN > ' APP_ORIGIN
read -rp 'OSS_BUCKET_ORIGIN > ' OSS_BUCKET_ORIGIN
read -rp 'OSS_BROWSER_ENDPOINT (optional) > ' OSS_BROWSER_ENDPOINT
export APP_ORIGIN OSS_BUCKET_ORIGIN OSS_BROWSER_ENDPOINT
node scripts/oss-cors-contract.mjs
~~~

## 初始化和启动

首次创建密钥并单独加密备份。后续安装保留原密钥。保留下方的 systemd 凭据配置。它要求在启动前交付密钥文件，文件缺失时 systemd 会拒绝启动。单独运行网盘进程时，cloud-drive 模式不加载研究凭据，不能只靠 ACADEMICCLOUD_REQUIRE_VAULT 代替服务配置。数据库初始化负责迁移、规则准入和索引，使用服务身份执行。

~~~bash
sudo /usr/bin/node backend/dist/operations/vault-main.js generate --file /etc/academiccloud/vault-keys.json
db_node() {
  sudo -u academiccloud env DATABASE_PATH=/var/lib/academiccloud/academiccloud.sqlite \
    MIGRATIONS_DIRECTORY="$PWD/database/migrations" RULESET_ADMISSIONS_DIRECTORY="$PWD/database/ruleset-admissions" \
    /usr/bin/node "$@"
}
db_node backend/dist/persistence/sqlite/initialize-database.js
read -rsp 'Initial account password > ' password
printf '%s' "$password" | db_node backend/dist/operations/account-main.js --login=researcher --password-stdin
unset password
sudo install -m 0644 deployment/systemd/academiccloud.service /etc/systemd/system/
sudo install -D -m 0644 deployment/systemd/academiccloud.service.d/vault-keys.conf /etc/systemd/system/academiccloud.service.d/vault-keys.conf
sudo systemctl daemon-reload
sudo systemctl enable --now academiccloud.service
curl -fsS http://127.0.0.1:3000/api/ready
~~~

## HTTPS 入口

以下示例使用独立 Nginx，确保 conf.d/*.conf 已在 http 块载入，且没有其他默认站点争用 80 和 443。首次安装复制两个资源目录。升级时保留旧哈希资源，先核对同名文件内容。publish-assets.mjs 仅用于已有 ARTIFACT-MANIFEST.json 的版本目录。

~~~bash
sudo install -d /var/log/academiccloud /etc/nginx/snippets /opt/academiccloud/public-assets/workstation
sudo cp -R frontend/dist/assets /opt/academiccloud/public-assets/
sudo cp -R frontend/dist-workstation/assets /opt/academiccloud/public-assets/workstation/
sudo install -m 0644 deployment/nginx/academiccloud-security-headers.conf /etc/nginx/snippets/
sudo install -m 0644 deployment/nginx/academiccloud.conf /etc/nginx/conf.d/
sudoedit /etc/nginx/conf.d/academiccloud.conf /etc/nginx/snippets/academiccloud-security-headers.conf
~~~

替换站点配置中的 cloud.example.edu 和证书路径。在安全头文件中将 bucket.example.org 替换为原生桶主机名，将 files.example.edu 替换为自定义预览主机名。未启用预览域名时删除所有对应的完整源。保留精确白名单，避免通配符。

~~~bash
sudo nginx -t && sudo systemctl reload-or-restart nginx
curl -fsS "$APP_ORIGIN/api/health"
curl -fsS "$APP_ORIGIN/api/ready"
~~~

在浏览器登录后用非敏感小文件验证上传、下载和预览。日志轮转示例采用 Debian 用户组，journald 示例影响整台主机，按需调整。可选计算服务另需匹配的原生运行时、模型许可、独立凭据和共享锁目录，模板不含模型或密钥。

升级前停写，验证数据库、文件对象版本、密钥和配置的备份可恢复，并保留前版程序。初始化失败时保持停服，恢复同一时间点的程序、数据和配置后再启动，复核健康、就绪和文件读写。对用户提供网络服务时，按许可在界面提供该运行版本对应源码的获取入口。
