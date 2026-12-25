# iOS Portal 可行性结论归档

- 归档日期：2026-12-26
- 状态：可行性结论已达成；是否立项留待 owner 决定
- 工作树：`Mobile-Portal-方案在IOS复现的可行性评估`
- 约束：本归档只记录结论与后续入口，不改代码逻辑

## 结论摘要

最接近可行的是 **iCTRL 双组件路线**：一个普通 Portal App 加一个独立的 XCUITest Runner。备选为 **cell-use**、**Pinky** 和 **MobileRun**。三条候选路线（iCTRL、cell-use、Pinky）均**未在 owner 的 iPhone 实测**，当前结论属于方案与证据评估，不是 owner 真机验收结果。

## 路线评估

| 路线 | 形态与关键能力 | 代价与限制 | owner iPhone 实测 |
| --- | --- | --- | --- |
| **iCTRL（首选）** | 双组件：普通 Portal App + 独立 XCUITest Runner。Runner 从桌面启动、后台自动化、通过 HTTP 接收 Agent 指令；备妥开发环境后可脱离 Mac | 需要开发签名、开发者模式与私有 API；**不能上架 App Store** | 未实测 |
| **cell-use（备选）** | iOS 27 原生开发服务 + 本机隧道 | 依赖 iOS 27 原生开发服务与本机隧道；成熟度与长期可用性待核验 | 未实测 |
| **Pinky（备选）** | 第三方真机验证：在 iOS 27.0.1 上后台操作前台计算器，隧道运行 20 分钟 | 仅有第三方验证样本；长时间稳定性与通用性待核验 | 未实测（非 owner 设备） |
| **MobileRun（官方原生）** | 官方原生方案 | 依赖外部主机 | 未实测 |

## 未解决问题

- ⚠️ **Agent 操作后台目标 App**：例如用户在前台使用微信、Agent 在后台操作 B 站。该场景尚未验证/解决。
- ❌ **独立虚拟屏**：iCTRL 拒绝查询离屏 App，当前无法提供类似 Android 独立虚拟屏的能力。

## 建议下一步

1. **优先 iCTRL**：以双组件路线作为首个验证对象。
2. 把已经验证的后台语义操作（控件读取、中文输入、搜索等）移植到独立的 XCUITest Runner。
3. **第一阶段验收标准**：拔掉 USB、退出 Xcode 后，由 Agent 发出指令，在手机上完成控件读取、中文输入与搜索。

## 重启入口与证据边界

- 早期本地评估与实验产出保存在本工作树的忽略目录 `data/` 中（未随本报告提交），重启时可直接查阅：
  - `data/ios-feasibility-20261217/ios-portal-evaluation.html`（初始可行性评估）
  - `data/ios-usb-20261219/`（USB 真机评估与记录）
  - `data/ios-wda-20261219/`（WDA 后台交互实测）
  - `data/ios-parallel-20261219/`（后台交互三条路线实测）
  - `data/ios-bili-target-20261225/`（原版 B 站小窗与后台搜索实测）
- 上述本地实验只覆盖此前验证范围（如 USB 前台操作、WDA/后台语义操作的局部验证），不能替代 iCTRL、cell-use、Pinky、MobileRun 在 owner iPhone 上的实测。
- 本报告不改变任何产品代码或运行逻辑。
