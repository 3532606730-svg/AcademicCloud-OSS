# AcademicCloud 0.5.7 beta

- 修复桌面会话在到期前一天内可能误报未登录的问题。旧版保存的带小数毫秒的授权到期时间可在联网核验后自动修复，不延长有效期。无需清除本机数据库。真正过期或已撤销的会话仍须重新登录。
- 资料库、书目检索和网盘列表接近底部时自动续载，保留跨页选择。加载失败时可原地重试。
- 使用桌面客户端的自部署用户请从此版本重新构建客户端。仅更新服务器网页无法修复本机授权读取。

## English

- Desktop now reads fractional cookie expiration times saved during the final day of a session. Online verification repairs the saved deadline without extending access. Expired or revoked sessions still require sign-in.
- Library, catalogue search and Drive load the next page on scroll, keeping selections and offering a retry on failure.
- Rebuild the desktop client from this source release for the session fix. Updating the web server alone does not update the desktop host.
