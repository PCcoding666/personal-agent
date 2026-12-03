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

脚本把 `pa.caddy` 填好后写到服务器的 `/etc/super-error-log/sites.d/pa.caddy`，然后：

1. 用 SEL 的 Caddy、以服务自己的用户和环境检查整份配置。
2. 重启 `super-error-log-caddy`，确认 SEL 自己的域名仍有应答。
3. 等 Let's Encrypt 签好 PA 域名的证书（走 443 上的 TLS-ALPN 质询，80 归服务器上另一个网站），访问一次登录页。

第 1、2 步任何一处失败，都会换回原来的站点文件并重启，SEL 的入口不会因为 PA 而一直中断（重启本身会让 SEL 断几秒）。重新运行就是更新。

## 站点做了什么

- 管理员专用的路径直接 404（PA 自己也会拒绝）。
- 改写 `X-Forwarded-For` 为真实来源，去掉访客自带的 `X-PA-Admin`。
- 请求体上限 2 MB；Mac 不可达时返回「PA 暂时不可用」。
- SEL 的全局选项同样生效：Caddy 管理接口关闭、不做 HTTP 跳转。

## 撤下

删掉服务器上的 `/etc/super-error-log/sites.d/pa.caddy`，重启 `super-error-log-caddy`。
