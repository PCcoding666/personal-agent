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

脚本在服务器上做的事：

1. 没有 Docker 就从系统软件源装，并关掉 Docker 对 iptables 的改动（网关用宿主机网络）。
2. 该版本的镜像还没有时，从 GitHub 下载官方 Caddy 发布包，按 `setup.sh` 里固定的 SHA-512 核对，构建只含 caddy 和根证书的镜像。不需要 Docker Hub（国内服务器访问不了）；只改配置时不会再下载。
3. 用同一个镜像 `caddy validate` 检查配置，有错就停，不动正在跑的容器。
4. 如果机器上有云电脑的浏览器用户 `pa-desk`：装一条开机生效的规则，拒绝它从站点端口发出的包。它能绑 1024 以上的端口，网关重启的几秒里若抢先占住站点端口，就能冒充登录页骗邀请码。
5. 替换并启动 `pa-gateway` 容器，几秒后确认它在正常运行，否则打印日志并报错。

重新运行就是更新。尽量把站点放在 443；用非标准端口时依赖第 4 步的保护。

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
