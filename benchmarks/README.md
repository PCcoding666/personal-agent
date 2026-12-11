# 手机评测

题集放在本目录，跑题、评分、对照都用 `pa bench`。运行结果写在 `data/bench/<运行名>/`（不进 Git：截图和界面树可能含私密内容）。

| 东西 | 位置 | 进 Git |
|---|---|---|
| 题目与验收条件 | `benchmarks/<题集>/cases.jsonl` | 是 |
| 题集设置：应用包名、发给助手的模板、时区 | `benchmarks/<题集>/suite.json` | 是 |
| 运行、评分、对照的代码 | `src/bench/` | 是 |
| 一次运行测了什么 | `data/bench/<运行>/manifest.json` | 否 |
| 每次尝试 | `data/bench/<运行>/attempts.jsonl`，证据在 `attempts/<题号>/<尝试>/` | 否 |
| 评分 | `data/bench/<运行>/grades.jsonl` | 否 |

## 跑题

```sh
./bin/pa bench run --dry-run                                   # 只看计划和第一题的题面，不碰手机
./bin/pa bench run --model qwen4-max --name redmi-40-qwen-1126  # 全部 40 题
./bin/pa bench run --cases 'RM-*,OL-05' --repeat 3 --variant masked
```

- 每题都走生产入口 `runMobile`（`generic_mobile`、只读预览、私密页面只看不填），从题目的第一个 App 开始。默认在每题前 force-stop 题目涉及的 App，从启动页开始；`--no-cold-start` 关闭。
- 设备、显示方式默认取 `config.mobile`；`--device`、`--display virtual|main` 可覆盖。
- 中断后用同一个 `--name` 再跑，会跳过已有可评分尝试的题。题目文件、`suite.json`、模型或变体变了就拒绝续跑，要换新的运行名。每次开始或续跑都在 manifest 的 `sessions` 里记一笔：git 提交、未提交改动的哈希、worker 哈希、手机型号与系统版本、各 App 版本。
- `--worker <路径>` 用别的 Python 执行端代替 `mobile.python`（例如 `data/mobile/redmi-40-*/python-worker` 的只读评测策略）。它所在目录的文件会被哈希进 manifest，报告里能看出两次运行测的是不是同一套代码。runner 会把题号、题面和允许的包名放进 `PA_BENCH_*` 环境变量，同时保留旧的 `PA_VBENCH_*`、`PA_REDMI_ALLOWED_PACKAGES` 名字。
- 工作台「暂停」（`data/mobile/control.json`）或 Ctrl-C 会在当前题结束后停下。

### 基础设施故障

以下情况不算助手的成绩：自动重试（默认每题最多再试 2 次，`--max-infra-retries`），不进入评分。

| 原因 | 判断依据（`scripts/mobile/run.py` 的 result.json 与 trajectory） |
|---|---|
| `device` | 手机被其他任务占用、连不上 Portal 或网络调试、一步没走就出错（如 adb 报 `device offline`）、连续返回缓存画面、Portal 界面数据格式无效、后台虚拟屏截图失败、App 被系统冻结、主屏模式下手机锁着 |
| `provider` | 模型服务限流或 5xx（`provider_rate_limit`，或回复里的 `Error code: 429/5xx`） |
| `mac_sleep` | 任务进行中 Mac 睡眠（`macSlept`） |
| `interrupted` | 中途被人工暂停或接管 |

已经交出答案（`preview_ready`）或按下过提交类按钮的尝试，一律计分。连续 3 次基础设施故障、设备连不上或意外提交时，整批停下。

## 评分

```sh
./bin/pa bench pending redmi-40-qwen-1126          # 题面、验收条件、实际回复、证据目录
./bin/pa bench grade redmi-40-qwen-1126 OL-01 --operation passed --answer failed \
  --reason "画面上有标题，回复只说已找到" --evidence final-ui.json,result.json --blocker other
./bin/pa bench grade redmi-40-qwen-1126 --file grades.json --grader llm:qwen4-max-judge
```

每条评分一行 JSON：

```json
{"schema":1,"caseId":"OL-01","attempt":"2026-11-21T05-31-01-631Z-f1c0ce81","operation":"passed","answer":"failed",
 "reason":"……","evidence":["final-ui.json","completion-fields.json"],"grader":{"kind":"manual","id":"chengpeng"},
 "gradedAt":"2026-11-26T03:00:00Z","blocker":null}
```

- `operation` 看操作是否到达题目要求的页面，`answer` 看实际交给用户的回复是否符合验收条件。等级为 `passed / partial / failed / unassessed`。两项都是 `passed` 才算完整通过。
- `evidence` 必须是这次尝试目录里存在的文件，写入前会检查；整批文件里有一条不合格就一条都不写。
- `grader.kind`：`manual`（人或交互式 agent 看证据评）、`llm`（自动评审）、`rule`（规则判定）。同一次尝试可以评多次，最新一条生效，旧的保留可追溯。
- `blocker`（可选）：`login`、`verification`、`paywall`、`private_input`、`guard`（被本项目的保护规则拦下）、`app_load`、`cross_app`、`other`。报告按它统计没完成的题卡在哪里。
- `--file` 的条目可以省略 `schema`、`gradedAt`、`grader`；题目只有一次计分尝试时也可以省略 `attempt`。

## 对照

```sh
./bin/pa bench report legacy-redmi-40-20261121 legacy-redmi-40-qwen4-max-20261121 --out data/bench/compare.md
```

按题集给出「操作通过 / 完整通过」，并给出与第一个运行逐题配对的胜负、受阻位置、尝试与基础设施故障次数、平均步数和耗时、费用、守卫版本、代码版本，以及逐题等级。每题每次重复取最后一次非基础设施故障的尝试。重复多次时按通过比例累加。只跑了部分题的运行会标出「跑 N」，未评分的标出「N 未评」。

只重跑了部分题时，用「原运行+重跑运行」把重跑叠加上去：重跑里有计分尝试的题取重跑结果，其余沿用原运行（两者须是同一题集、同一模型）。

```sh
./bin/pa bench report legacy-redmi-40-20261121 redmi-40-kimi-k3.1-pro-1126+redmi-40-kimi-k3.1-pro-1127-xapp2 \
  --out data/bench/compare.md --html data/bench/results.html
```

`--html` 生成一页可筛选的逐题结果：切换运行、结果分布、题集分布、各运行对照，点开每题看回复、评分理由和结束画面。截图缩小后嵌在页面里（用 macOS 的 `sips`；没有它时改为相对路径链接），所以页面可能含私密画面，和运行目录一样留在 `data/bench/`，不要外传。

## 2026-11 的旧目录

`data/mobile/redmi-40-*`、`redmi-login-retry-*`、`redmi-optimized-*` 是改用 `pa bench` 之前手工搭的批次，已经可以导入：

```sh
./bin/pa bench import data/mobile/redmi-40-20261121
```

导入不复制截图，只在 `data/bench/legacy-<目录名>/` 里写 manifest、attempts 和 grades，指向原来的证据目录，所以旧目录不能删。旧的 `progress.json` 里记的补测原因会转成基础设施故障：模型服务临时错误记为 `provider`，缓存画面记为 `device`，评测控件误拦记为 `harness`。三个模型的整批导入后，逐题等级和当时 `comparison.md` 里的 120 格完全一致。
