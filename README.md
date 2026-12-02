# wx-server（微信云托管 express-vcpq）

微信云托管 Node.js Express 服务：对话 SSE（`/v1/chat`）+ 模板计数器（`/api/count`）。

- **环境**：`prod-d0gur3j1k23f91102`
- **服务名**：`express-vcpq`
- **公开域（运维）**：`https://express-vcpq-358322-10-1313148717.sh.run.tcloudbase.com`
- **小程序调用**：`wx.cloud.callContainer`（`X-WX-SERVICE: express-vcpq`）
- **身份**：信任注入头 `x-wx-openid`（无 JWT）

设计规格见姊妹仓：`wechat-server/docs/superpowers/specs/2026-12-02-wechat-cloudrun-migration-design.md`。

## 本地运行

```bash
npm install
# 可选：DISABLE_CLOUD_DB=1 跳过云库；ALLOW_DEBUG_OPENID=1 允许 x-debug-openid
set PORT=8080
npm start
```

```bash
curl -s http://127.0.0.1:8080/v1/info
curl -s -X POST http://127.0.0.1:8080/v1/chat ^
  -H "content-type: application/json" ^
  -H "x-debug-openid: local-dev" ^
  -H "ALLOW: ..." ^
  -d "{\"message\":\"hi\",\"requestId\":\"00000000-0000-4000-8000-000000000001\"}"
```

单测：

```bash
npm test
```

## 环境变量（云托管服务设置）

| 变量 | 必填 | 说明 |
|------|------|------|
| `UPSTREAM_URL` | 是 | OpenAI 兼容 completions URL |
| `UPSTREAM_API_KEY` | 是 | 上游 Key |
| `UPSTREAM_MODEL` | 是 | 模型名 |
| `WX_CLOUD_ENV` | 建议 | 默认可用 `prod-d0gur3j1k23f91102` |
| `MYSQL_ADDRESS` / `MYSQL_USERNAME` / `MYSQL_PASSWORD` | 计数器 | 模板 MySQL；聊天可不依赖 |
| `SYSTEM_PROMPT` / `ASSISTANT_NAME` | 否 | 人设 |
| `DISABLE_CLOUD_DB` | 否 | `1` 跳过历史/限流/幂等 |
| `ALLOW_DEBUG_OPENID` | 否 | 非 development 下放行 `x-debug-openid` |

## 主要 API

| 方法 | 路径 | 说明 |
|------|------|------|
| `POST` | `/v1/chat` | SSE 对话 |
| `GET` | `/v1/info` | 运维信息（不含密钥） |
| `GET`/`POST` | `/api/count` | 模板计数器（连通性） |
| `GET` | `/` | 首页 |

### 小程序调用示例

```js
wx.cloud.callContainer({
  config: { env: 'prod-d0gur3j1k23f91102' },
  path: '/v1/chat',
  method: 'POST',
  header: {
    'X-WX-SERVICE': 'express-vcpq',
    'content-type': 'application/json',
  },
  data: { message: '你好', requestId: '<uuid>' },
});
```

## 部署

1. 控制台打开云托管服务 `express-vcpq`，用本仓库源码构建（Dockerfile 为 Node 18）。
2. 配置上表环境变量；容器端口 **80**。
3. 发布后用 `callContainer` 调 `/api/count` 验证，再测 `/v1/chat`。

## License

[MIT](./LICENSE) / Apache-2.0（见 package.json）
