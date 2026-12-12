# 08 · 与权限相关的环境变量

| 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `LOCAL_MEMORY` | 无，必填 | 持久数据、配置和运行状态根目录 |
| `QUARTET_LISTEN_ADDR` | HTTP 为 `0.0.0.0:8090`，HTTPS 为 `0.0.0.0:443` | 覆盖监听地址 |
| `QUARTET_CORS_ORIGINS` | 空，仅同源 | 跨域来源白名单 |
| `QUARTET_TRUSTED_PROXIES` | `127.0.0.0/8,::1/128` | 可提供客户端 IP 转发头的反向代理 IP/CIDR，逗号分隔；`none` 表示不信任任何代理 |
| `QUARTET_CERTS_DIR` | `$LOCAL_MEMORY/apps/fanlv.fun/` | TLS 证书目录 |
| `QUARTET_ENABLE_HTTPS` | 未设置，使用 HTTP | 设为 `1`、`true` 或 `yes` 且证书、私钥齐备时启用 HTTPS。启停和状态命令使用相同设置 |
| `QUARTET_LOG_HTTP_BODY` | 关闭 | 调试请求和响应正文；认证请求始终脱敏 |

私有 API 始终要求用户登录 Cookie，不再由环境变量控制是否开启鉴权。首次初始化在 Web 上直接创建首个管理员，不依赖环境变量。
