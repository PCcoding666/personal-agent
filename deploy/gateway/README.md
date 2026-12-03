# PA 公网网关

一台公网服务器上用 Docker 跑 Caddy：对外提供 HTTPS，经 Tailscale 把请求转到 Mac 上 PA 的公网入口监听（配置项 `web.public`，见仓库 README 的「公网入口」）。

## 前提

- 服务器：Ubuntu 24.04，x86_64，已加入同一个 tailnet。
- 安全组入方向放行 TCP 443，以及签证书用的 TCP 80。用自签证书时只需要放行站点用的那个端口。
- Mac 的 PA 配置里 `web.public.allowFrom` 写的是服务器的 tailnet 地址。

## 部署

在本机仓库根目录运行：

```bash
deploy/gateway/deploy.sh --site https://<服务器公网 IP> --upstream <Mac 的 tailnet 地址>:8790 -- <ssh 参数…>
```

- `--tls acme`（默认）：Let's Encrypt 的 IP 地址证书。只能签短期证书（约 6 天），Caddy 自动续期，续期时同样要能从公网访问 80 或 443。
- `--tls internal`：Caddy 自签证书，访客第一次打开会看到浏览器安全警告。站点可以放在非标准端口，例如 `--site https://<IP>:8443`。

脚本在服务器上做的事：没有 Docker 就从系统软件源装（关掉 Docker 对 iptables 的改动，网关用宿主机网络）；从 GitHub 下载官方 Caddy 发布包并核对 SHA-512；用它检查配置；构建只含 caddy 和根证书的镜像（不需要从 Docker Hub 拉镜像，国内服务器访问不了）；替换并启动 `pa-gateway` 容器。重新运行就是更新。

## 网关做了什么

- 关闭 Caddy 的管理接口：这台机器上还跑着云电脑，它的浏览器用户能连本机回环端口。
- `default_sni`：浏览器访问 IP 地址时不发 SNI，没有它 TLS 握手会失败。
- 改写 `X-Forwarded-For` 为真实来源，去掉访客自带的 `X-PA-Admin`。
- 管理员专用的路径在网关这层直接 404（PA 自己也会拒绝）。
- 请求体上限 2 MB；Mac 不可达时返回「PA 暂时不可用」。

## 排查

```bash
docker ps --filter name=pa-gateway
docker logs --tail 50 pa-gateway
```

证书和自签 CA 在服务器的 `/var/lib/pa-gateway/data`，删掉会重新签发。
