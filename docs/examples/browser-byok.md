# 浏览器 BYOK 接入示例

浏览器页面没有服务器端环境，用户自己在页面里填入 token-ne 下游 Key，由页面直接调用 `/v1/*`。这类客户端必须走 CORS：浏览器先发 `OPTIONS` 预检，再带 `Authorization` 发正式请求。

核心只对 `/v1` 与 `/v1/*` 开放跨域，且下游认证只接受 `Authorization: Bearer`，不读取 Cookie。因此示例里的 `credentials` 保持默认的 `same-origin`/`omit`，不要写成 `include`：`Access-Control-Allow-Origin: *` 与 credentials 不能同时使用，也没有可携带的 Cookie。

## 最小浏览器示例

```html
<!doctype html>
<meta charset="utf-8" />
<label>Base URL <input id="base" value="https://token-ne.example" size="40" /></label>
<label>下游 Key <input id="key" type="password" size="40" /></label>
<button id="run">调用 /v1/chat/completions</button>
<pre id="out"></pre>
<script type="module">
  const button = document.querySelector('#run');
  const out = document.querySelector('#out');
  button.addEventListener('click', async () => {
    const base = document.querySelector('#base').value.replace(/\/+$/, '');
    const key = document.querySelector('#key').value;
    out.textContent = '请求中…';
    try {
      const response = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
        },
        // CORS 预检由浏览器自动发出；不要在此加 credentials: 'include'。
        body: JSON.stringify({
          model: 'gpt-6.1-sol',
          messages: [{ role: 'user', content: 'ping' }],
        }),
      });
      const text = await response.text();
      if (!response.ok) {
        // 401/403/429 等错误同样带 CORS 头，因此可以读到错误体。
        out.textContent = `HTTP ${response.status} request-id=${response.headers.get('x-request-id') ?? '-'}\n${text}`;
        return;
      }
      out.textContent = text;
    } catch (error) {
      // 预检失败、网络不可达或被反向代理拦截时只会得到 TypeError。
      out.textContent = `请求失败：${error}`;
    }
  });
</script>
```

## 流式调用

SSE 与普通 JSON 使用同一套 CORS 头；用 `fetch` 读取 `response.body` 即可逐块渲染：

```js
const response = await fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'gpt-6.1-sol',
    stream: true,
    messages: [{ role: 'user', content: '写一句问候' }],
  }),
});
if (!response.ok) throw new Error(`HTTP ${response.status}`);
const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
for (;;) {
  const { value, done } = await reader.read();
  if (done) break;
  out.textContent += value;
}
```

浏览器预检最多缓存 600 秒；页面不要自己发送 `OPTIONS`，也不要手工拼 `Access-Control-*` 请求头——这些是禁止的客户端请求头，浏览器会拒绝，服务端也没有需要用户配置的 Origin 白名单。

## 第三方 SDK

OpenAI 官方 JavaScript SDK 可以指向 token-ne：

```js
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'https://token-ne.example/v1',
  apiKey: userProvidedKey,
  // 浏览器直连必须是这个值；默认会尝试读取 Node 环境变量。
  dangerouslyAllowBrowser: true,
});

const reply = await client.chat.completions.create({
  model: 'gpt-6.1-sol',
  messages: [{ role: 'user', content: 'ping' }],
});
```

SDK 自己发出的 `x-stainless-*` 等请求头会在预检里被回显允许，不需要额外配置。若把页面放在自己的域名下通过同源反向代理转发到 token-ne，则不会再触发预检，此时无需依赖 CORS，但仍应按自己的后端鉴权模型保护好用户 Key。

## 部署侧检查

`/v1/*` 的 CORS 由核心直接返回，Caddy 和外部 TLS 反向代理只做透传；不要在 Caddy 或 Traefik 上再叠加一份 `Access-Control-Allow-Origin`，否则浏览器会因为重复头而拒绝响应。部署后可以在任意页面控制台执行：

```js
await fetch('https://token-ne.example/v1/models', {
  headers: { authorization: 'Bearer <下游 Key>' },
}).then((r) => r.status);
```

返回 `200` 说明预检和正式请求都通过；返回 `401` 说明 CORS 已通过但 Key 无效；浏览器抛出 `TypeError: Failed to fetch` 且 Network 面板显示预检 `4xx`，说明请求没有到达能返回 CORS 头的核心（例如外部代理拦截了 `OPTIONS`、Host 不匹配或核心尚未接流量）。完整跨域契约见 [`../api.md`](../api.md#浏览器跨域cors)。
