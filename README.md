# http-413-continuation

> **纯自用项目。** 这是针对我使用的 OpenAI-compatible 上游代理偶发 HTTP 413 问题所写的 [Pi](https://github.com/earendil-works/pi) extension。其他用户大概率不会遇到相同链路和错误形态；本仓库不定位为通用插件，也不承诺支持其他 provider。

## Behavior

检测到 HTTP 413 后，extension 执行一条有界恢复链：

1. 等待 Pi 原生 retry 和 compaction 流程结束。
2. 如果 Pi 尚未完成 compaction，则主动调用 `ctx.compact()` 一次。
3. compaction 成功后，注入一次 continuation，要求 agent 从未完成步骤继续。
4. 如果 compaction 自身失败，或 continuation 再次收到 413，立即熔断并显示 warning。

它不会原样无限重发已经超过上游 body limit 的请求，也没有实现备用 summarization provider。

## Compatibility

当前代码按 Pi `0.83.0` 的 extension API 编写和验证。它依赖 `session_before_compact`、`session_compact`、`agent_settled` 和 `ctx.compact()` 的现有语义；Pi 升级后应重新检查这些事件。

## Install

建议固定到审查过的 commit：

```bash
pi install git:github.com/limars874/http-413-continuation@<commit-sha>
```

也可以直接测试本地 checkout：

```bash
pi -e /absolute/path/to/http-413-continuation
```

不要同时安装 Git package 和加载 `~/.pi/agent/extensions/http-413-continuation.ts`，否则同一批 handler 会注册两次。

## License

MIT
