# PA 公网访客网关耦合说明

PA 公网入口与 Super_Error_Log 共用同一台服务器上的 `super-error-log-caddy`（通过 `/etc/super-error-log/sites.d/pa.caddy` 导入，再经 Tailscale 转发至 Mac 的 `web.public` 端口）：

- 每次网关部署或撤下都会重启 `super-error-log-caddy`（导致 SEL 短暂闪断数秒，并使 SEL 尚未重启生效的 Caddyfile 改动一并生效）。
- 若 SEL 回滚到不含 `import /etc/super-error-log/sites.d/*.caddy` 的旧版，PA 公网入口将在下次 Caddy 重启时失效。
- Mac 休眠或 Tailscale 断连期间，访客端固定返回「PA 暂时不可用」。
