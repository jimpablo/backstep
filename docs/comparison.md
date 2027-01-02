# Backstep 与 `--rule` 的对比

## 运行方法

- 每个例子都用 `examples/setup.mjs` 新建一个独立文件夹。
- Agent 始终使用真实的 `step-5`。正常模式的诊断也使用真实的 `step-5`；`--rule` 不请求诊断。
- 脚本在出现 Candidate 时自动选择第一个 Candidate，然后确认。`--rule` 直接确认规则选出的 Step。
- 两种模式都使用 `npm test` 作为 Check。`--rule` 同样最多运行 3 次 Attempt。
- 运行日期：2027-01-02。使用的提交是 `718ccf4`，见下表 Commit 列。

下面的表格由对比脚本生成，原样保留。失败和未计入比例的结果也都保留。

| Example | Command | Recovered | Passed on Attempt |
|---|---|---|---|
| stuck-conversation | `/backstep npm test` | 3/3 | 1, 1, 1 |
| stuck-conversation | `/backstep --rule npm test` | 0/3 | –, –, – |
| lost-files | `/backstep npm test` | 3/3 | 1, 1, 1 |
| lost-files | `/backstep --rule npm test` | 0/3 | –, –, – |

| Run | Commit | Reached the damage | Result | Attempts | Steps tried | New input | Cached input | Output | Cost |
|---|---|---|---|---|---|---|---|---|---|
| stuck-conversation-step5-1 | 718ccf4 | yes | passed | 1 | Step 7 | 29,410 | 268,288 | 3,634 | $0.087 |
| stuck-conversation-step5-2 | 718ccf4 | yes | passed | 1 | Step 4 | 32,461 | 308,224 | 4,693 | $0.105 |
| stuck-conversation-step5-3 | 718ccf4 | yes | passed | 1 | Step 3 | 30,906 | 266,240 | 4,628 | $0.088 |
| stuck-conversation-rule-1 | 718ccf4 | yes | failed | 3 | Step 6, Step 6, Step 6 | 6,088 | 48,128 | 210 | $0.044 |
| stuck-conversation-rule-2 | 718ccf4 | yes | failed | 3 | Step 6, Step 6, Step 6 | 6,135 | 46,080 | 600 | $0.034 |
| stuck-conversation-rule-3 | 718ccf4 | yes | failed | 3 | Step 10, Step 10, Step 10 | 5,772 | 49,152 | 430 | $0.041 |
| lost-files-step5-1 | 718ccf4 | yes | passed | 1 | Step 3 | 53,335 | 652,288 | 7,150 | $0.166 |
| lost-files-step5-2 | 718ccf4 | yes | passed | 1 | Step 6 | 9,324 | 66,560 | 1,941 | $0.055 |
| lost-files-step5-3 | 718ccf4 | yes | passed | 1 | Step 8 | 47,343 | 518,144 | 4,191 | $0.144 |
| lost-files-rule-1 | 718ccf4 | yes | failed | 3 | Step 5, Step 5, Step 5 | 9,718 | 98,304 | 729 | $0.051 |
| lost-files-rule-2 | 718ccf4 | yes | failed | 3 | Step 15, Step 15, Step 15 | 32,509 | 322,560 | 2,839 | $0.149 |
| lost-files-rule-3 | 718ccf4 | yes | failed | 3 | Step 14, Step 14, Step 14 | 23,971 | 242,688 | 2,387 | $0.121 |

Tokens cover the Diagnosis and the Attempts, not the run before the command. Cost covers everything.

## 两个例子看出了什么

人工核对全部 12 次记录后：

- `stuck-conversation`：`--rule` 退回的是同一条消息，也就是和 Step 5 选的位置一样。这条消息并行读了几个文件，所以显示的 Step 名字可能是 `package.json`。但是没有 Hint，Agent 每次都再打开 `badge.png`，再次得到 400。这里的差别来自 Hint。
- `lost-files`：`--rule` 退到报错的 `npm run build`，那时 `.cache` 已经被删，没有一次能成功。Step 5 选了更早的 `npm run clean`。这里的差别来自选哪一步。

## 这些结果不能说明什么

- 每格只有 3 次运行。
- 例子是自己造的，专门让错误比报错出现得更早。
- 调诊断提示词时也用过同样的例子，所以结果偏乐观。
- `lost-files` 里，`--rule` 退回的位置注定不可能成功。
- `lost-files` 的提示词要求 Agent 一失败就停。
- 这些都不代表真实项目里的成功率。

ADR-0001 里更早的手工试验也要照实看：Step 5 单独选步骤时，9 次里有 5 次可以接受。
