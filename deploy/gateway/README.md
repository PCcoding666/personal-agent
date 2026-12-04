# PA 公网网关

PA 的公网站点接在一台已有的 Caddy 上（SEL 服务器上的 `super-error-log-caddy`），经 Tailscale 转到 Mac 上 PA 的公网入口监听（配置项 `web.public`，见仓库 README 的「公网入口」）。

```
访客浏览器 ──HTTPS──▶ SEL 服务器上的 Caddy（443）──tailnet──▶ Mac 上 PA 的公网入口监听
```

## 前提

- 域名已解析到这台服务器，安全组已对公网放行 443。
- SEL 的 Caddyfile 里有一行 `import /etc/super-error-log/sites.d/*.caddy`（由 SEL 仓库发布）。没有这一行时脚本会停下，不改服务器。
- Mac 的 PA 配置里 `web.public.allowFrom` 写的是这台服务器的 tailnet 地址。

## 部署

在本机仓库根目录运行：

```bash
deploy/gateway/deploy.sh --domain <域名> --upstream <Mac 的 tailnet 地址>:8790 -- <ssh 参数…>
```

脚本把 `pa.caddy` 填好后送到服务器，由 `remote.sh`：

1. 站点文件和服务器上的一样时直接结束，不重启 SEL。
2. 在临时副本里用 SEL 的 Caddy（caddy 用户、服务进程的环境）检查“SEL 配置 + 新站点”。没通过就停下，服务器上什么都没改。
3. 写入 `/etc/super-error-log/sites.d/pa.caddy`，重启 `super-error-log-caddy`，确认 SEL 的域名入口有应答、IP 入口（不带 SNI）出示的仍是 App 固定的那张证书。
4. 等 Let's Encrypt 签好 PA 域名的证书（走 443 上的 TLS-ALPN 质询，80 归服务器上另一个网站），访问一次登录页。

第 3 步任何一处失败，或脚本被中途打断（包括 SSH 断开），都会换回原来的站点文件并重启。重启本身会让 SEL 断几秒。

注意：SEL 的自动发布不重启 Caddy，所以 PA 部署时的这次重启，会让 SEL 上次重启以来发布的 Caddyfile 改动一起生效。上面第 3 步的检查对这些改动同样适用。另外，SEL 回滚到没有导入行的版本后，PA 站点会在 SEL 下次重启时消失（SEL 自己不受影响）。

## 站点做了什么

- 管理员专用的路径直接 404（PA 自己也会拒绝）。
- 改写 `X-Forwarded-For` 为真实来源，去掉访客自带的 `X-PA-Admin`。
- 请求体上限 2 MB；Mac 不可达时返回「PA 暂时不可用」。
- SEL 的全局选项同样生效：Caddy 管理接口关闭、不做 HTTP 跳转。

## 撤下

删掉服务器上的 `/etc/super-error-log/sites.d/pa.caddy`，重启 `super-error-log-caddy`。
