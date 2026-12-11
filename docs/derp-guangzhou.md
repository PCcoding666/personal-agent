# 自建广州 DERP 中转（2026-11-27）

**状态（2026-12-01）**：已上线。Mac 和手机的默认中转都已是 `gz`，手机不在同一 Wi-Fi 时显示 `relay "gz"`；`tailscale debug derp gz` 的 IPv4 连接和 STUN 都正常，只报了没有 IPv6 和 80 端口没开，这两项都在预期之内。经广州中转的延迟还没测。

## 为什么要做

Mac 和手机大多数时候不在同一个 Wi-Fi 下，这时 Tailscale 打不通直连，只能走中转（DERP）。2026-11-27 实测：手机用移动网络时连续 30 次 `tailscale ping` 都没建立直连，全部经过洛杉矶中转（`DERP(lax)`），往返 380–650 ms。Mac 默认用旧金山，手机默认用洛杉矶，都不是香港。[portal_connection.py](../scripts/mobile/portal_connection.py) 里记的“中转降到约 10 KB/s、卡 20 秒以上”就是这个原因。同一个 Wi-Fi 下是直连，约 10 ms。

做法：继续用官方 Tailscale，在广州放一台自己的中转，加进 tailnet 的 `derpMap`。Mac 和手机会自动选延迟最低的节点，也就是广州；官方节点保留作后备，广州那台挂了会自动退回现在的线路。账号、设备和 `100.x` 地址都不用动。

没有换 Headscale：它只替换登录和协调用的控制服务器，走中转时数据只经过 DERP，所以中转速度和这个方案一样，还要迁移所有设备、多维护一台控制服务器。

服务器在广州且没有备案，所以不用域名，也不用 80/443 端口：只用公网 IP、非标准端口和自签证书。derper 在 `--certmode=manual` 下发现主机名是 IP，会自动生成自签证书，并在日志里打印 derpMap 要填的证书指纹（`CertName: "sha256-raw:…"`），客户端按指纹校验证书。

下文的 `GZ_IP` 一律换成服务器的公网 IP，`33445` 可以换成其他不常用的端口，前后保持一致即可。

## 1. 买服务器（本人操作）

- 阿里云或腾讯云，**广州或深圳**，选 **BGP 多线**机房。
- 低配置就够：1 核、2 GB 内存（第 3 步要在服务器上编译，1 GB 可能不够）、带宽 3 Mbps 以上，系统选 Ubuntu 24.04 或 Debian 12，x86_64。流量很小：一张截图约 0.4 MB，虚拟屏空闲时不到 1 KB/s。
- 安全组入方向只放行：
  - TCP `33445`（DERP）
  - UDP `3478`（STUN，客户端用来测延迟、选节点）
  - TCP `22`（SSH，最好只放行自己的 IP）
- 不放行 80 和 443。

## 2. 服务器加入 tailnet

`--verify-clients` 要靠服务器上的 tailscaled 判断来的设备是不是你 tailnet 里的，否则别人知道 IP 和端口就能用你的中转。

```bash
curl -fsSL https://tailscale.com/install.sh | sh
```

```bash
sudo tailscale up --hostname=derp-gz
```

打开命令输出的链接，用和 Mac、手机同一个账号登录。然后在 Tailscale 管理后台的 Machines 页面，给 `derp-gz` 选 **Disable key expiry**。不关的话，几个月后密钥过期、tailscaled 掉线，`--verify-clients` 会拒绝所有设备。

安装脚本在国内偶尔很慢；慢的话可以从 `pkgs.tailscale.com/stable/` 下载对应的静态包手动安装。

## 3. 在服务器上编译 derper

Tailscale 没有发布 derper 的二进制，需要自己编译，版本和客户端保持一致（目前 1.104.7）。这个版本要求 **Go 1.27.4 以上**。Mac 上的 Go 是 1.25.6，2026-11-27 在 Mac 上试编译时，Go 自动下载新版本的过程中途断开，卡了两个多小时，所以改在服务器上编译：服务器在国内云机房，从阿里云镜像下载更稳，也不用改 Mac 的 Go。写文档时这一步还没跑过，实际部署用的编译方式没有记录在这里。

以下命令以 root 身份执行（先 `sudo -i`）。服务器是 ARM 的话，把下载地址里的 `amd64` 换成 `arm64`。

```bash
curl -fLO https://mirrors.aliyun.com/golang/go1.27.4.linux-amd64.tar.gz
```

```bash
rm -rf /usr/local/go && tar -C /usr/local -xzf go1.27.4.linux-amd64.tar.gz
```

```bash
GOTOOLCHAIN=local GOPROXY=https://goproxy.cn,direct /usr/local/go/bin/go install tailscale.com/cmd/derper@v1.104.7
```

产物在 `/root/go/bin/derper`。如果编译时出现 `signal: killed`，多半是内存不够，加 2 GB swap 后重试：

```bash
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
```

## 4. 在服务器上运行 derper

```bash
install -m 0755 /root/go/bin/derper /usr/local/bin/derper
```

```bash
sudo mkdir -p /var/lib/derper/certs
```

新建 `/etc/systemd/system/derper.service`：

```ini
[Unit]
Description=Tailscale DERP relay
After=network-online.target tailscaled.service
Wants=network-online.target tailscaled.service

[Service]
ExecStart=/usr/local/bin/derper \
  -hostname=GZ_IP \
  -certmode=manual \
  -certdir=/var/lib/derper/certs \
  -a=:33445 \
  -http-port=-1 \
  -stun-port=3478 \
  -verify-clients
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

以 root 运行时，derper 的密钥默认存在 `/var/lib/derper/derper.key`。`-http-port=-1` 关掉 80 端口。

```bash
sudo systemctl daemon-reload
```

```bash
sudo systemctl enable --now derper
```

```bash
sudo journalctl -u derper -n 50 --no-pager | grep -A1 'self-signed'
```

日志里会有一行类似 `{"Name":"custom","RegionID":900,"HostName":"GZ_IP","CertName":"sha256-raw:…"}`，复制 `CertName` 的值。证书保存在 `/var/lib/derper/certs`，**不要删**：删了会生成新证书，指纹变了就得改 derpMap。

## 5. 把广州节点加进 derpMap（本人操作）

Tailscale 管理后台 → Access controls → 编辑策略文件，在最外层加入：

```json
"derpMap": {
  "Regions": {
    "900": {
      "RegionID": 900,
      "RegionCode": "gz",
      "RegionName": "Guangzhou",
      "Nodes": [
        {
          "Name": "900a",
          "RegionID": 900,
          "HostName": "GZ_IP",
          "IPv4": "GZ_IP",
          "CertName": "sha256-raw:（第 4 步复制的值）",
          "DERPPort": 33445,
          "STUNPort": 3478
        }
      ]
    }
  }
},
```

900–999 是留给自建节点的区域编号。**不要**加 `OmitDefaultRegions: true`，官方节点要留作后备。保存后客户端一般一两分钟内拿到新地图。

## 6. 验证

在 Mac 上：

```bash
tailscale netcheck
```

`DERP latency` 里应该出现 `gz`，延迟最低，`Nearest DERP` 变成 Guangzhou。

```bash
tailscale debug derp gz
```

检查能否连上广州节点、证书是否通过。

手机关掉 Wi-Fi、用移动网络，在 Mac 上：

```bash
tailscale ping -c 10 100.86.1.119
```

应该显示 `via DERP(gz)`，延迟在几十毫秒以内；也可能直接打通 `direct`，那更好。最后用一次附近搜索，看截图和读屏是否不再卡顿。

在服务器上可以看实时日志：

```bash
sudo journalctl -u derper -f
```

## 出问题时

- **`netcheck` 里没有 `gz`**：检查安全组是否放行了 UDP 3478 和 TCP 33445、策略文件是否已保存；服务器上 `sudo systemctl status derper` 看是否在运行。
- **证书相关报错**（如 `tls: … certificate`）：`CertName` 和服务器上的证书不一致，重新执行第 4 步的 `journalctl` 那行，把新值填进 derpMap。
- **所有设备都连不上广州节点，日志里有拒绝连接**：多半是服务器上的 tailscaled 掉线或密钥过期，`sudo tailscale status` 检查，并确认第 2 步关了密钥过期。
- **想回退**：从策略文件里删掉整个 `derpMap`，客户端会回到官方节点。

## 维护

- 客户端大版本升级后，按第 3、4 步用新版本号重新编译并替换 `/usr/local/bin/derper`，然后 `sudo systemctl restart derper`。新版本如果要求更高的 Go，编译时会报 `requires go >= …`，按提示换对应版本的 Go 安装包。证书不变，derpMap 不用改。
- Mac 睡眠导致的断线和中转无关，仍按 [mobile.md](mobile.md) 的“Mac 睡眠”一节处理。
