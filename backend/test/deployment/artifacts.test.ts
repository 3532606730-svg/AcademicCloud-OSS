import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

function read(path: string): string {
  return readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");
}

test("Nginx terminates HTTPS, serves the SPA, and overwrites trusted proxy headers", () => {
  const config = read("deployment/nginx/academiccloud.conf");
  const headers = read("deployment/nginx/academiccloud-security-headers.conf");
  const logrotate = read("deployment/logrotate/academiccloud-nginx");

  assert.match(config, /listen 80 default_server/);
  assert.ok(config.match(/^\s*server_tokens off;/gm)?.length === 3);
  assert.match(config, /return 301 https:\/\/cloud\.example\.edu\$request_uri/);
  assert.match(config, /listen 443 ssl http2/);
  assert.match(config, /ssl_protocols TLSv1\.2 TLSv1\.3/);
  assert.match(config, /location \/api\//);
  assert.match(config, /proxy_pass http:\/\/127\.0\.0\.1:3000/);
  assert.match(config, /proxy_set_header X-Forwarded-For \$remote_addr/);
  assert.doesNotMatch(config, /\$proxy_add_x_forwarded_for/);
  assert.match(config, /client_max_body_size 16k/);
  assert.match(config, /proxy_next_upstream off/);
  assert.match(config, /try_files \$uri \$uri\/ \/index\.html/);
  assert.match(config, /ssl_reject_handshake on/);
  assert.match(config, /location = \/api[\s\S]*\{"error":"not_found"\}/);
  // AI action replies stream; only that route is unbuffered and allows the larger selection body.
  const actionRuns = config.split("\n    location ").find((block) => block.startsWith(`~ "${neuRegex()}"`)) ?? "";
  const streamed = new RegExp(neuRegex());
  for (const path of ["/api/ai-gateway/ask", "/api/ai-gateway/ask-library", "/api/ai-gateway/research", "/api/ai-gateway/actions/explain/runs"]) assert.ok(streamed.test(path), path);
  for (const path of ["/api/ai-gateway/ask-library/extra", "/api/ai-gateway/research/extra"]) assert.ok(!streamed.test(path), path);
  assert.match(actionRuns, /client_max_body_size 64k;/); assert.match(actionRuns, /proxy_buffering off;/); assert.match(actionRuns, /proxy_read_timeout 130s;/);
  assert.equal(config.match(/proxy_buffering off;/g)?.length, 1);
  const securityHeaders = /^\s*include \/etc\/nginx\/snippets\/academiccloud-security-headers\.conf;/m;
  assert.match(config.split("    location = /index.html")[0]!, securityHeaders);
  for (const route of ["= /index.html", "= /workstation/index.html", "^~ /workstation/assets/",
    "= /downloads/AcademicCloud-Setup.exe", "@workstation_login", "^~ /downloads/", "/assets/", "= /api"]) {
    const block = config.split("\n    location ").find(section => section.startsWith(route + " {"));
    assert.match(block ?? "", securityHeaders, route);
  }
  assert.match(config, /location \^~ \/downloads\/ \{[\s\S]*?autoindex off;[\s\S]*?try_files \$uri =404;/);
  assert.match(headers, /Cross-Origin-Resource-Policy "same-origin"/);
  assert.match(headers, /Content-Security-Policy/);
  assert.doesNotMatch(headers, /^\s*add_header Strict-Transport-Security/m);
  assert.match(config, /log_format academiccloud_safe/);
  assert.doesNotMatch(config.match(/log_format academiccloud_safe[^;]+/)?.[0] ?? "", /request_uri|request\b|args|referer|cookie|authorization/i);
  assert.equal(config.match(/^\s*access_log \/var\/log\/academiccloud\/nginx-access\.log academiccloud_safe;/gm)?.length, 4);
  assert.match(logrotate, /rotate 14/);
  assert.match(logrotate, /maxsize 10M/);
  assert.match(logrotate, /daily/);
  assert.match(logrotate, /compress/);
});

test("the clear-text host serves only ACME webroot challenges and redirects everything else", () => {
  const config = read("deployment/nginx/academiccloud.conf");
  const block = config.match(/server \{\s*listen 80;[\s\S]*?\n\}/)?.[0] ?? "";
  // certbot renews through --webroot /var/www/html; a server-level return would
  // run before location matching and send the challenge to the SPA instead.
  assert.doesNotMatch(block, /^ {4}return /m);
  assert.match(block, /location \^~ \/\.well-known\/acme-challenge\/ \{\s*root \/var\/www\/html;\s*default_type "text\/plain";\s*try_files \$uri =404;\s*\}/);
  assert.match(block, /location \/ \{\s*return 301 https:\/\/cloud\.example\.edu\$request_uri;\s*\}/);
});

test("systemd keeps one loopback API process inside a restrictive writable boundary", () => {
  const unit = read("deployment/systemd/academiccloud.service");

  for (const directive of [
    "User=academiccloud",
    "EnvironmentFile=/etc/academiccloud/academiccloud.env",
    "UMask=0077",
    "StateDirectoryMode=0700",
    "NoNewPrivileges=true",
    "PrivateTmp=true",
    "PrivateDevices=true",
    "ProtectSystem=strict",
    "ProtectHome=true",
    "CapabilityBoundingSet=",
    "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
    "ReadWritePaths=/var/lib/academiccloud",
    "MemoryHigh=320M",
    "MemoryMax=384M",
    "Restart=on-failure",
    "RestartSec=5s",
    "StartLimitIntervalSec=300s",
    "StartLimitBurst=5",
  ]) {
    assert.ok(unit.includes(directive), `missing ${directive}`);
  }

  assert.doesNotMatch(unit, /MemoryDenyWriteExecute/);
  assert.doesNotMatch(unit, /ExecStart=.*tsx|npm run dev/);
});

test("the credential vault keyring reaches the service only as a systemd credential", () => {
  const dropIn = read("deployment/systemd/academiccloud.service.d/vault-keys.conf");
  const environment = read("deployment/env/academiccloud.env.example");
  const unit = read("deployment/systemd/academiccloud.service");

  assert.deepEqual(dropIn.split(/\r?\n/u).filter((line) => line && !line.startsWith("#")), [
    "[Service]",
    "LoadCredential=academiccloud-vault-keys:/etc/academiccloud/vault-keys.json",
    "Environment=ACADEMICCLOUD_REQUIRE_VAULT=true",
    "Environment=ACADEMICCLOUD_VAULT_KEYS_FILE=/run/academiccloud/vault-keys.json",
    "ExecStartPre=/usr/bin/install -m 0400 %d/academiccloud-vault-keys /run/academiccloud/vault-keys.json",
  ]);
  assert.match(unit, /^RuntimeDirectory=academiccloud$/mu);
  assert.match(unit, /^RuntimeDirectoryMode=0700$/mu);
  assert.doesNotMatch(`${environment}\n${unit}`, /^(?:ACADEMICCLOUD_VAULT_KEYS\w*|LoadCredential)=/mu);
  assert.match(environment, /^# ACADEMICCLOUD_REQUIRE_VAULT=true$/mu);
});

test("Local Pull systemd isolates the worker and its writable paths", () => {
  const unit = read("deployment/systemd/academiccloud-local-compute.service");
  const environment = read("deployment/env/academiccloud-local-compute.env.example");

  for (const directive of [
    "User=academiccloud",
    "WorkingDirectory=/srv/academiccloud-compute/current/compute",
    "EnvironmentFile=/srv/academiccloud-compute/control/academiccloud-local-compute.env",
    "ExecStart=/srv/academiccloud-compute/current/runtime/node/bin/node /srv/academiccloud-compute/current/compute/dist/local-pull-main.js",
    "UMask=0077",
    "Nice=5",
    "NoNewPrivileges=true",
    "PrivateTmp=true",
    "ProtectSystem=strict",
    "ReadWritePaths=/srv/academiccloud-compute/logs /srv/academiccloud-compute/tmp",
    "MemoryHigh=6G",
    "MemoryMax=7G",
    "Restart=on-failure",
    "KillMode=control-group",
    "SendSIGKILL=yes",
  ]) {
    assert.ok(unit.includes(directive), `missing ${directive}`);
  }
  assert.doesNotMatch(unit, /PrivateDevices=true|npm run|tsx/u);
  assert.match(environment, /^NODE_ENV=production$/m);
  assert.match(environment, /^ACADEMICCLOUD_COMPUTE_CORE_BASE_URL=https:\/\//m);
  const assembler = read("scripts/local-compute/assemble-local-compute-release.sh");
  const activation = read("scripts/local-compute/activate-local-compute-release.sh");
  assert.match(assembler, /SOURCE_COMMIT.*\^\[a-f0-9\]\{40\}\$/u);
  assert.match(assembler, /npm@11\.19\.1 -- npm ci --strict-allow-scripts --workspace @academiccloud\/compute-contracts --workspace @academiccloud\/compute/u);
  assert.match(assembler, /--include-workspace-root=true/u);
  assert.match(assembler, /npm@11\.19\.1 -- npm ci --strict-allow-scripts --omit=dev --workspace @academiccloud\/compute-contracts --workspace @academiccloud\/compute/u);
  assert.match(assembler, /--include-workspace-root=false/u);
  assert.match(assembler, /NUEXTRACT_REVISION="28a1aae6288c5d50bdf999ca2e572240966d669b"/u);
  assert.match(assembler, /NUEXTRACT_SHA256="1e6792f3402347785eb54e965255329e96204233b4bbf717c67a99f267736383"/u);
  assert.match(assembler, /NUEXTRACT_BYTE_SIZE="3161424864"/u);
  assert.match(assembler, /reasoningModel:[\s\S]*family: "NuExtract3"[\s\S]*shared: true/u);
  assert.match(assembler, /LLAMA_SOURCE_REVISION="de699957b92f490efebad149665b0dccf127eaff"/u);
  assert.match(assembler, /find \. -type f ! -name release-files\.sha256/u);
  assert.match(activation, /verify-local-compute-release\.sh" "\$RELEASE_ROOT"/u);
  assert.match(activation, /ln -sfn "\$RELEASE_ROOT"/u);
  assert.match(activation, /mv -Tf/u);
  assert.match(activation, /systemctl enable academiccloud-local-compute\.service/u);
  assert.match(activation, /systemctl restart academiccloud-local-compute\.service/u);
  assert.match(activation, /readonly STABILITY_SECONDS=15/u);
  assert.match(activation, /--property=NRestarts/u);
  assert.match(activation, /Result=success/u);
  assert.match(activation, /User=academiccloud/u);
  assert.match(activation, /FragmentPath=\$UNIT_TARGET/u);
  assert.match(activation, /PREVIOUS_RELEASE/u);
  assert.match(activation, /rollback-current/u);
  assert.match(environment, /^ACADEMICCLOUD_COMPUTE_MODE=NORMAL$/m);
  assert.match(environment, /^ACADEMICCLOUD_COMPUTE_IDLE_TTL_MILLISECONDS=300000$/m);
  assert.match(environment, /^PADDLE_OCR_DEVICE=gpu$/m);
  assert.match(environment, /^BIBLIOGRAPHY_LLAMA_GPU_LAYERS=999$/m);
  assert.match(environment, /^ACADEMICCLOUD_COMPUTE_BOOTSTRAP_SECRET=replace-through-secret-installation$/m);
  assert.doesNotMatch(environment, /GITHUB_|BEGIN PRIVATE KEY|ac_session=/u);
});

test("future journald retention template is bounded and remains a repository artifact", () => {
  const journald = read("deployment/journald/90-academiccloud-retention.conf");
  assert.match(journald, /^\[Journal\]$/m);
  assert.match(journald, /^SystemMaxUse=512M$/m);
  assert.match(journald, /^SystemKeepFree=2G$/m);
  assert.match(journald, /^MaxRetentionSec=14day$/m);
  assert.match(journald, /^MaxFileSec=1day$/m);
  assert.match(journald, /^Compress=yes$/m);
  assert.match(journald, /Optional system-wide retention policy/);
  assert.doesNotMatch(journald, /ForwardToRemote=yes|Storage=volatile/);
});

test("production environment example binds Fastify to loopback and contains no real secret", () => {
  const environment = read("deployment/env/academiccloud.env.example");

  assert.match(environment, /^NODE_ENV=production$/m);
  assert.match(environment, /^HOST=127\.0\.0\.1$/m);
  assert.match(environment, /^APP_ORIGIN=https:\/\//m);
  assert.match(environment, /^DATABASE_PATH=\/var\/lib\/academiccloud\//m);
  assert.match(environment, /^STORAGE_PROVIDER=aliyun-oss$/m);
  assert.match(environment, /^OSS_ACCESS_KEY_SECRET=replace-through-secret-installation$/m);
  assert.doesNotMatch(environment, /BEGIN PRIVATE KEY|ac_session=/);
});

function neuRegex(): string { return "^/api/ai-gateway/(actions/(translate|explain|summarize)/runs|presets(/[A-Za-z0-9_-]{1,128}(/runs)?)?|ask|ask-library|research)$"; }

