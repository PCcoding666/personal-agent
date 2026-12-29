# personal-agent

只服务个人域的本机 Personal Agent（禁止接入公司侧系统）。架构分层、只读/审批不变量、静态守卫与配置契约统一以 `npm run verify` 及 Python 测试（`scripts/mobile`）为准。

## 协作、交付与验收单一事实源

- **12 条核心验收红线与 3 句验真规矩**：以 [docs/ACCEPTANCE_CONSTITUTION.md](docs/ACCEPTANCE_CONSTITUTION.md) 为最高验收契约；凡核心改动或发版交差，禁止只报测试全绿，必须对照列出涉及红线（已验/未验）并附 3 句验真说明。
- **3 道硬闸门交付流程与 PR 体积守卫**：以 [docs/SHIPPING_PLAYBOOK.md](docs/SHIPPING_PLAYBOOK.md) 为准（单 PR 纯生产代码 ≤600 行、≤3 个顶层模块；修 Bug 必带回归测试；须附自包含视觉报告 `docs/pr-reports/pr-<编号>-<主题>.html` 并通过 `pa verify pr-gate` 含独立非作者验收签章后由维护者合并）。
- **验证细节与冒烟复评**：见 [docs/verification.md](docs/verification.md)。
