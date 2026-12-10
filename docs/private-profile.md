# 手机私密资料填充边界

- **端侧配套依赖**：Android 端依赖包含 `POST /private_input` 接口的定制 Portal（相邻工程 `../mobilerun-portal-pa`，版本 `0.7.28-pa2` / code `555`）；Mac 端本地弹窗由 `scripts/private/build.sh` 构建。
- **零模型接触与复用域**：真实字段值仅存于本机 `~/Library/Application Support/Personal Agent/PrivateProfiles/`（目录 `0700`、文件 `0600`）并直传受保护 Portal，绝不进入模型上下文、任务日志或访客任务。基础身份按同一 owner 复用；账号密码按 `(owner, Android 包名, 应用签名)` 绑定；一次性验证码仅当次有效。
