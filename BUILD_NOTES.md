# BUILD_NOTES — makefun-pumpfun-paper-bot

## 竞赛

- 名称：Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win
- slug：`u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8`
- 奖金：$2 USDC，前 3 名分（第 1 名 $1.00 / 第 2 名 $0.60 / 第 3 名 $0.40）；需净 PnL > 0 SOL 才有资格领奖
- 截止：2026-12-09 13:45 北京时间（05:45 UTC）；终榜窗口为截止后 6 小时链上回放
- 参赛费：无；纯纸面交易，本金 10 SOL，不花真钱
- 评分：net_pnl（6 小时前向回放）；另有门槛：至少 20 个币各完成 ≥0.01 SOL 的 round trip，且最大回撤 ≤50%

## 策略逻辑（main.ts，零依赖，只用 Node 标准库，实际无任何 import）

- 协议：`agent-fun/replay/v2`，NDJSON 走 stdin/stdout；harness 发 hello → batch → done，机器人每批回一个 reply（相同 seq，orders 数组可为空）。hello 里的 caps（持仓上限、每批订单上限、单币买入上限）与 fees 均以 hello 为准，不硬编码。
- 买入（新币动量）：只买首次出现不久（≤6000 slot，约 40 分钟）、至少 3 笔交易且其中 ≥2 笔为买入、净买入量大于卖出量、价格已较首次出现价上涨 ≥5%、且市值 <150 SOL 的币；每币只进一次。价格取虚拟储备比值（virtual quote / virtual token）。
- 下注：每单 0.5 SOL，但受单币上限约束（本批对该币的买入总额 ≤ 真实 SOL 储备的 1%，即 hello 的 max_order_bps_of_real_reserve=100），且不低于 0.02 SOL（高于 0.01 SOL 的 round trip 门槛）；现金不足（扣除待成交买单与每单手续费后）不下单。
- 卖出（全仓退出）：持仓达到止盈 +60% 或止损 −25% 或持有超时约 60 分钟（9000 slot）即全部卖出。入场价取自 account 的 cost_lamports / token_amount，持仓以每批的 account 为准。已毕业（CompleteEvent）的币不再交易。
- 硬性上限：持仓 + 待成交买单 ≤ max_open_positions（5）；每批订单 ≤ max_orders_per_batch（16）；先卖后买；client_id 用计数器 o1、o2……唯一且不以 `_` 开头；不做空、不加杠杆。
- 确定性：不读时钟、环境变量与 Math.random，只依赖输入数据与计数器，两次执行同一输入的回包字节一致。
- 健壮性：每行输入防御性解析；非 JSON 行、字段缺失或类型错误的 batch 都会跳过并记到 stderr，不崩溃、不卡死，仍按时回包。

## 本地验证结果（2026-12-09，用手写最小 NDJSON 输入喂给 main.ts，未跑 kit 的评分器）

- 输入：hello（本金 10 SOL、caps 与竞赛一致）+ 4 个 batch + done；含 CreateEvent / TradeEvent / marks / fills / account，另有一行非 JSON 垃圾行、一个 events 字段为字符串的畸形 batch、一个缺字段的 TradeEvent。
- seq 0：新币 A 三笔买入后价格 +30.6%、净买入、市值约 36.5 SOL → 回包买入 1 单，`quote_lamports "45000000"`（0.045 SOL，恰为真实储备 4.5 SOL 的 1% 上限），client_id `o1`，滑点 500 bps；下跌币 B 未触发买入。
- seq 1：买单成交后持仓 +6.7% → 回包空订单，持仓继续持有；缺字段的 TradeEvent 未导致崩溃。
- seq 2：价格涨至较入场价 +65% → 回包卖出 1 单，全仓卖出持仓代币（token_amount 与持仓一致），client_id `o2`。
- seq 3：畸形 batch → 回包空订单且 seq 一致。
- 垃圾行：stderr 记一条 `skip: input line is not JSON`，进程未崩溃，继续正常回包。
- 空信号复核：hello + 空 batch + done → 回包空订单，exit 0。
- 语法检查：`node --check main.ts` 不支持 TypeScript 类型剥离（直接报 `Unexpected token ':'`，属该命令的已知限制，非代码问题）；改用 Node 内置 `module.stripTypeScriptTypes` 剥离后以 `vm.Script` 解析，确认语法正确、可擦除 TypeScript 无非擦除语法；`node main.ts` 在 Node v24.22.1 下直接运行正常（grader 用 Node 22.23.4，同样支持直接运行）。

## 未做的事

- 未建 GitHub 仓库，未 bundle，未提交。
- 未跑 kit 的 grade-local / check（无 docker / kit 评分），也未运行 kit CLI 的任何命令；kit 目录只读参考，未复制其中任何文件到产出目录。
- 未用 kit 的 dataset 跑评分；dev 窗口只有一个小样本，本策略未针对它拟合。
- 待老大在赏金任务进度对话里确认后，才由主任务走提交流程。
