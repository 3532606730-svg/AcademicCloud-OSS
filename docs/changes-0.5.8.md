# AcademicCloud 0.5.8 beta

- 修复助手核查大型馆藏后，下一次模型请求可能在发出前被拦截的问题。现在先核对工具结果和权限，再为这一次连接核准目标地址。保留地址有效期、外发授权和预算限制。
- 仅询问未编目 PDF 总数时，服务器在本地分页统计，每次核查只需一次请求。客户端核对结果是否变化，模型只收到计数。明确请求明细时仍按权限分页读取。
- 新会话尚未关联编目批次时，助手会收到明确的会话状态。其他会话中仍可能有任务运行。

自部署建议先更新服务器，再重新构建桌面客户端。旧服务器不支持汇总时仍可分页查询。无需迁移数据库。

## English

- Fixed a pre-send rejection after lengthy library checks. Each model request now gets a fresh, single-use network destination after tool results and permissions are rechecked. The expiry, data-sharing controls and spending limits remain in force.
- Counting uncatalogued PDFs takes one request per check on an updated server. The client checks the snapshot for changes and passes only counts to the model. Explicit record requests retain paginated access checks.
- The assistant can distinguish a conversation without a linked cataloguing batch from a failed lookup. Work may still be active in another conversation.

For self-hosting, update the server first and rebuild the desktop client. Older servers can still serve paginated results. No database migration is needed.
