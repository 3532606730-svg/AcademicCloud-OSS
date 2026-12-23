# 部署与客户端配置 / Deployment and client setup

[中文首页](../README.md) · [English home](../README.en.md) · [Linux](../deployment/README.md) · [Windows](windows-build.md) · [AI & OCR](models.md) · [Recovery](recovery.md)

先选一条路径。已有站点用 A，本机试用网盘用 B，团队自建用 C，发行者打包用 D。已有安装升级前先读 E。交给 Agent 操作时指定目标主机、工作目录和允许修改的范围。凭据由操作者在本机受保护输入框或文件中提供，关闭命令跟踪，日志只记录步骤、退出状态和必要的脱敏结果。

Choose A for an existing site, B for a disposable Drive trial, C for a new team site or D for Windows packaging. Read E before upgrades. Give automation the target host, working directory and authorized changes. Keep passwords, keys, private documents and signed URLs out of prompts and logs. Use protected input, disable shell tracing and report only redacted outcomes. All example origins require replacement.

## A · 加入已有站点 / Join a site

Windows 0.5.4 通用版首次打开，或从数据库名称菜单选「添加或管理数据库」。输入管理员提供的 HTTPS 根地址，或导入下列 UTF-8 JSON 文件。文件最多 8192 字节，名称可省略，最多 80 个字符。地址不含路径、账号、查询或片段。仅在自己的测试环境可用带明确端口的 HTTP 回环地址。选择「测试连接」，看到「服务器已就绪」后点「连接」并登录。切换前保存文稿、完成导出、关闭设置。应用会重新启动，按站点分别登录。

On first launch of the generic client, or via the database menu, enter the HTTPS origin or import this UTF-8 JSON file. Only origin and the optional display name are accepted. Test the connection, connect and sign in. Save drafts, finish exports and close settings before switching. The client relaunches with the selected workspace. Removing a server entry does not erase local research data.

~~~json
{"origin":"https://cloud.example.edu","name":"Research Group"}
~~~

在用户电脑用 PowerShell 7 验证。下方域名改为管理员提供的地址。客户端在八秒内检查 JSON 响应，不接受重定向。若失败，检查 DNS、证书链、反向代理和 C 节的服务状态。不要跳过 TLS 校验。

Run this in PowerShell 7 on the client with the actual site origin. Check DNS, TLS and the reverse proxy on failure. Redirects and HTML sign-in pages fail the desktop probe.

~~~powershell
$site = 'https://cloud.example.edu'
$ready = Invoke-RestMethod "$site/api/ready" -TimeoutSec 8 -MaximumRedirection 0
if ($ready.status -ne 'ready' -or $ready.service -ne 'academiccloud-api') { throw 'Unexpected site' }
$ready.status
~~~

阅读、手工批注和写稿无需模型。需要助手时，在「偏好设置 → AI 与模型」连接本机 Ollama（http://127.0.0.1:11434/v1）或 LM Studio（http://127.0.0.1:1234/v1），选实际加载的模型 ID。也可选「添加 AI → DeepSeek」，由用户在密钥框输入，核对接收端、外发授权和可选上限。保存云连接会访问供应商。首次试问只选一页公开 PDF，关闭外部来源，要求引用原句并回查页码。

Reading and manual editing need no model. Choose your local model ID under AI settings or add DeepSeek with the provider key entered directly in the client. Saving a cloud connection contacts the provider. Review destination, transfer permissions and optional spending limits. Check a quotation against a public PDF with external search off. Local inference, server sync, sending queries to external catalogs and cloud OCR have separate data flows. Cloud OCR may send the entire PDF.

## B · 临时网盘 / Disposable Drive trial

全新源码副本，使用 Bash、Node.js 24.16.0 和 npm 11.19.1。Windows 客户端用户跳过本节。确保未继承站点环境变量，禁止在已有研究库上试跑。示例采用内存对象存储，重启会丢失示例文件内容，SQLite 仍可能留下题录。只用合成数据。前两条命令应输出 v24.16.0 和 11.19.1。安装依赖会联网。

Use a fresh checkout and an unprivileged Bash shell without inherited service variables. Use only synthetic files. The memory object store loses file bytes on restart even though SQLite records may persist. Dependency installation requires a network connection. Start in the repository root.

~~~bash
set -euo pipefail
set +x
node --version
npm --version
test -z "${DATABASE_PATH-}"
test ! -e backend/.env
test ! -e database/academiccloud.sqlite
npm ci --strict-allow-scripts
npm run build
npm test
~~~

仅在 B 路径首次建库执行下面一段。终端由操作者输入 12 至 1024 个字符的独立口令，认证信息不应转交给 Agent。初始化返回 migrations、admissions、searchProjection 和 reindexedPages。首次建号结果应有 status 为 ok。后续启动跳过初始化和建号。

Run once on the empty trial database. Have the operator enter a unique password of 12–1024 characters at the hidden prompt. Expect initialization JSON and a successful account result. Subsequent starts need only the two dev commands.

~~~bash
cp -n backend/.env.example backend/.env
npm run db:initialize --workspace @academiccloud/backend
(
  read -rsp 'Initial Owner password > ' password
  printf '\n'
  printf '%s' "$password" | npm run account:provision --workspace @academiccloud/backend -- --login=researcher --password-stdin
)
~~~

终端一运行后端，在同一源码根目录另开终端二启动前端。打开 http://127.0.0.1:5173 ，使用 researcher 登录，检查新文件夹入口。端口冲突时先查现有进程，勿终止未知服务。浏览器的工作站入口提供桌面应用引导。

Keep the backend running in terminal 1. Start the frontend from the same root in terminal 2. Sign in as researcher and look for the new-folder action. Check occupied ports before retrying. This trial covers the browser Drive. Use A for the desktop research workspace.

~~~bash
# Terminal 1
npm run dev --workspace @academiccloud/backend
~~~

~~~bash
# Terminal 2
curl -fsS http://127.0.0.1:3000/api/ready
npm run dev --workspace @academiccloud/frontend -- --host 127.0.0.1 --strictPort
~~~

## C · 新建团队站点 / New team site

按[主机安装步骤](../deployment/README.md)依次执行。Linux 站点在目标平台从源码构建，使用 B 的首段命令，跳过 B 的试用初始化、建号与 dev。准备 /usr/bin/node、systemd、Nginx、有效 TLS 证书、私有阿里云 OSS 桶及存储费用预算。不要跨平台复制 node_modules。已有站点转 E。

Follow the [installation commands](../deployment/README.md) in order. On Linux run only the first block in B to build on the target platform. Skip the trial database and dev commands. Prepare Node at /usr/bin/node, systemd, Nginx, a valid TLS certificate and a private Alibaba Cloud OSS bucket. Budget for storage and traffic.

| 顺序 / Step | 配置与检查 / Configuration and checks |
| --- | --- |
| 1 · 服务 / Service | 安装到 /opt/academiccloud/current，保留工作区链接和迁移文件。Install [the environment template](../deployment/env/academiccloud.env.example) as /etc/academiccloud/academiccloud.env, root-owned mode 0600. Use AC_PRODUCT_MODE=cloud-drive, HOST=127.0.0.1, PORT=3000 and COMPUTE_PROVIDER=disabled. |
| 2 · 地址 / Origins | APP_ORIGIN 和 COMPUTE_CORE_BASE_URL 填同一公开 HTTPS 根地址。STORAGE_PROVIDER=aliyun-oss. Set OSS_ENDPOINT to the regional service endpoint, OSS_REGION to the matching region and OSS_BUCKET to the private bucket name. Keep OSS_ACCESS_KEY_ID and OSS_ACCESS_KEY_SECRET only in protected service configuration. |
| 3 · 对象存储 / Storage | OSS_BROWSER_ENDPOINT 是可选的同桶 HTTPS 自定义域名。按 [CORS 样例](../deployment/oss/reader-cors.xml)限定站点源。Supply APP_ORIGIN and OSS_BUCKET_ORIGIN to node scripts/oss-cors-contract.mjs as documented. The latter is the native bucket origin for this check. OPTIONS success still requires a real file test. |
| 4 · 初始化 / Bootstrap | 首次生成并备份 vault-keys.json，保留 [systemd 凭据配置](../deployment/systemd/academiccloud.service.d/vault-keys.conf)。Use the documented db_node helper with DATABASE_PATH, MIGRATIONS_DIRECTORY and RULESET_ADMISSIONS_DIRECTORY. Run initialize-database.js before account-main.js, provision the first Owner only on an empty site, then start academiccloud.service. |
| 5 · 代理 / HTTPS | 发布 frontend/dist/assets 和 frontend/dist-workstation/assets。Replace sample hostnames and TLS paths in the [site](../deployment/nginx/academiccloud.conf) and [security headers](../deployment/nginx/academiccloud-security-headers.conf). Keep exact allowed origins. Check nginx -t before reload. |

下列命令检查服务和代理。用实际站点替换示例。目标依次为 active、ready、ok、ready，两个 API 均返回 service 为 academiccloud-api。随后通过站点上传一份合成文件、下载并比较内容，再从 A 登录。按[成员权限](roles.md)分发账号，避免共用 Owner。

Expect active, ready, ok and ready. Check service identity in both API responses. Upload and download a synthetic file, compare the bytes, then connect the desktop client using A. Give collaborators individual accounts.

~~~bash
set -euo pipefail
APP_ORIGIN=https://cloud.example.edu
sudo systemctl is-active academiccloud.service
curl -fsS http://127.0.0.1:3000/api/ready
curl -fsS "$APP_ORIGIN/api/health"
curl -fsS "$APP_ORIGIN/api/ready"
~~~

## D · Windows 发行者 / Windows publishers

按照 [Windows 构建说明](windows-build.md)准备 PowerShell 7、Node.js 24.16.0 x64、npm 11.19.1、LibreOffice 26.2.4.2 x64 管理映像及两套锁定依赖。通用版保持研究服务器和更新源均为空。只有发行者需要预绑定时，在干净构建环境中将以下 JSON 保存至源码树外，使用实际站点。此格式只用于构建。

Prepare the [Windows build prerequisites](windows-build.md), including the exact Office administrative image and both lockfile installations. Leave both origins unset for the generic edition. To ship a preconfigured edition, save this JSON outside the source tree with the actual site origin. This file is for packaging only.

~~~json
{"server":{"origin":"https://cloud.example.edu","name":"Research Group"},"updateOrigin":null}
~~~

~~~powershell
$env:AC_DESKTOP_DISTRIBUTION = 'C:\tools\distribution.json'
npm.cmd --prefix desktop run package:windows -- --app-only
if ($LASTEXITCODE) { throw 'Application build failed' }
~~~

检查输出 appDirectory，完成安装包时按构建说明去掉 --app-only。配置优先级为命令行参数、环境变量、构建 JSON。AC_DESKTOP_SERVER 会整体替换 server，名称由 AC_DESKTOP_SERVER_NAME 设置。AC_DESKTOP_UPDATE_ORIGIN 独立控制更新信任。关闭该构建终端，避免遗留配置影响通用版。

Check appDirectory in the output. Omit --app-only to build the installer. CLI flags take precedence over environment variables, then JSON. AC_DESKTOP_SERVER replaces the server entry, AC_DESKTOP_SERVER_NAME sets its name, and AC_DESKTOP_UPDATE_ORIGIN separately controls update trust. Use a fresh shell for subsequent generic builds.

## E · 失败与恢复 / Failure and recovery

- 构建失败先核 Node/npm 版本、原生依赖和磁盘，再在干净副本重试。Check tool versions, platform-specific dependencies and free space before retrying a build.
- 就绪返回 503 或服务起不来，核对数据库迁移、目录权限和凭据交付。只在主机内查看日志，禁止公开原日志。For startup failures inspect systemctl status academiccloud.service locally. Keep the vault drop-in and original key file. Never regenerate keys to resolve a startup failure.
- 登录正常但预览失败，检查桶域名、CORS 和代理安全头。Missing OSS_BROWSER_ENDPOINT can disable inline preview even when downloads work.
- 升级前停写，保留旧程序、配置、数据库、密钥与对象版本。失败后保持停服，按[恢复指南](recovery.md)回到同一时间点，核对数据后再放行。Before upgrades pause writes and preserve the matching application, configuration, database, keyring and object versions. Restore them together and check the data before reopening access.
- 操作报告只写实际执行范围、版本、退出状态和未完成步骤。Record only steps actually run. Distinguish build success, service readiness, file round trips and desktop sign-in.
