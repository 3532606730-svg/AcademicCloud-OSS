# AcademicCloud 0.5.9 beta

- 连续编目在同一次资源占用期间复用推理引擎。工作进程根据 CPU 负载、可用内存及显存调整在途文献数，允许在当前推理期间预读下一份 PDF。各任务保留独立授权、心跳、取消和回执。
- 同一版本的共享原生文本和符合条件的机器 OCR 可以复用。保留首页版面和来源核对，缺失或不合格的页面仍按需处理。私人校订不参与此复用。
- 编目进度显示成功处理速度、单份平均耗时、剩余时间估算及可用阶段均值。提交成功不等于研究者接受了题录。
- 建议更新服务端、工作站和 Local Pull 计算进程。默认同时处理至多两份文献，共用一个推理槽位。配置见 compute/README.md。实际速度受原件大小、网络、OCR 和硬件影响。

## English

- Local Pull reuses the model across successive jobs and overlaps PDF preparation with inference. CPU, memory and GPU headroom constrain the number of in-flight documents. Jobs keep separate authorization, heartbeats and result capabilities.
- Reuse eligible native text and machine OCR from the same source version. First-page layout checks and fallback processing remain in place. Private corrections are excluded.
- Batch progress now reports observed throughput, average processing time, estimated time remaining and available stage averages. Successful processing does not imply metadata acceptance.
- Update the server, workstation and Local Pull worker. Defaults allow two documents in flight with one inference slot. See compute/README.md for configuration.
