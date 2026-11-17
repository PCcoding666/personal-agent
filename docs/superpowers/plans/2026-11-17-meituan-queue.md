# 美团等位助手 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans.

**Goal:** 按用户提供的顺序实现可在微信使用的美团等位助手，先完成真实只读链路。

**Architecture:** 复用 mobile_task、Mobilerun 和 Portal，增加 meituan_queue 场景及严格页面证据。后续写操作只能依据实际页面收敛的动作和单独审批开放。

**Tech Stack:** TypeScript、Python、SQLite、Mobilerun、ADB/Portal。

**Spec:** docs/superpowers/specs/2026-11-17-meituan-queue-design.md

## Global Constraints
- 保留现有两个预览场景、供应商和模型，不发送额外第三方消息。
- 本次真人只授权查等位；真实取号必须再单独同意。
- 所有手机号、地址、令牌、页面证据只存忽略目录，不能写入测试夹具或提交。
- 手机串行控制；只有主代理操作真机。

## Review Focus
- 订位与排队必须区分；取号按钮仍阻断。
- 多桌型页面不能混合桌数和预计分钟；人数不匹配停止。
- 搜索、其他门店、隐藏标签不可伪造完成。
- 结构化结果缺失/过期/模型自称完成不可变成成功回报。
- 服务重启前核对在途任务，微信发送需有实测回执，不能仿冒用户发微信。

### Task 1: 只读等位场景
**Files:** scripts/mobile/scenarios.py, policy.py, run.py; src/mobile/runtime.ts; src/plugins/workers/mobile.ts; src/router/router.ts; src/main.ts; test/mobile*.test.ts; scripts/mobile/test_*.py.
**Interfaces:** 新增 meituan_queue 场景；MobileRequest 可带 queueTarget {restaurant:string, partySize:number}；MobileResult 可带结构化 queue 快照。缺失必填证据返回 incomplete/blocked，不能声称已经排队。
- [ ] 先写失败测试：有目标门店+排队上下文+唯一适用桌型+等待桌数才 ready；预计时间缺失显示未知。错误门店、错误桌型、搜索页、隐藏节点、提交按钮、验证码/收费/手机号要求均拒绝或未完成。
- [ ] 跑失败测试，再实现解析、只读政策、CLI queue、Router 分派、结果格式化与 Worker 兼容。
- [ ] 跑 Node 全套、Python 全套和 typecheck；保留测试结果。

### Task 2: 真机与微信验收
**Files:** docs/mobile.md, docs/mobile-acceptance-2026-11-17.md；证据 data/mobile/runs。
**Interfaces:** 消费 Task 1 的 meituan_queue 与 queueTarget；主代理采集真实界面供实现者修正解析。
- [ ] 找后海附近的真实排队门店，4 人，记录开放/距离/等待情况；不取号。
- [ ] 独立审查 Task 1，修复问题后启动新服务，验证状态。
- [ ] 请用户从微信发送实际查询，核对入站路由、手机执行和出站结果。

### Task 3: 基于真实页面推进后续阶段
- [ ] 仅在取得实际可用取号页时细化提交/取消精确约束及测试，审批后才做取号验收。
- [ ] 根据真实号码回执实现 waiting_event 与关键阈值通知；未取得数据则明确留为未验收，不虚构完成。
