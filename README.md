# 终极日历 · Ultimate Calendar

一个把日历、课表、任务、群通知和记账放在一起的开源应用，提供本地桌面版，以及自行部署的服务器版与手机端。

**推荐使用「终极日历本地版」：下载安装即可使用，无需部署服务器、注册日历账号或进行设备配对。** 资料保存在自己的电脑上；需要 AI 时，可登录 ChatGPT 账号或填写自己的 DeepSeek API Key，由本机直接调用。它只提供桌面端，没有手机端或跨设备同步。

[下载本地版 0.10.9（Windows x64）](https://github.com/Albert071006/ultimate-calendar/releases/download/v0.10.9/UltimateCalendar-Local-Setup-0.10.9.exe) · [服务器版与手机端 0.10.9](https://github.com/Albert071006/ultimate-calendar/releases/tag/server-v0.10.9) · [反馈问题](https://github.com/Albert071006/ultimate-calendar/issues)

| 版本 | 适合谁 | 资料与 AI |
| --- | --- | --- |
| [本地版](https://github.com/Albert071006/ultimate-calendar/releases/tag/v0.10.9) | 只在 Windows 电脑使用，下载安装即可 | 资料在本机，本机可选 ChatGPT 账号或 DeepSeek API |
| [服务器版与手机端](https://github.com/Albert071006/ultimate-calendar/releases/tag/server-v0.10.9) | 希望手机与电脑共用资料，愿意维护常在线服务器 | 资料在自己的服务器，手机通过 HTTPS 网页/PWA 使用。服务端使用 DeepSeek API，Windows 本机采集可另选 ChatGPT 账号 |

## 开始使用

1. 下载 `UltimateCalendar-Local-Setup-*.exe`，按提示安装并打开「终极日历本地版」。使用安装包不需要安装 Node.js。
2. 直接添加日程、任务、课表和账目。这些手动功能不需要 API Key，也不依赖网络。
3. 如需 AI 助手，在「我的 → AI 与费用」选择 AI 服务，登录 ChatGPT 账号或填写 DeepSeek API Key，选择模型及支持的推理强度后保存。AI 请求需要联网，使用所选账号的额度或按 API 计费。
4. 如需自动整理 QQ 群通知，参见 [Windows QQ 采集安装指南](docs/qq-capture.md)。已有 OneBot 桥接的用户可直接连接，新用户可按指南试用 LLBot。也可以在「待判断 → 导入消息」手动粘贴通知。
5. 如需微信采集，先按[微信配置指南](docs/wechat-capture.md)配置独立 Python 运行时，再在「我的 → 微信采集」连接、选择群并启用。Python、微信客户端及可选的 FFmpeg 不包含在安装包中。

本地版从空白资料开始，没有预置私人课表、账单、群名单或密钥。日程和账目按北京时间处理。安装包当前未购买代码签名证书。

## 可以做什么

- **日历和课表**：按分钟安排、拖动和调整时段，支持教学周、节次、单双周与重复活动。
- **任务和目标**：普通任务默认只安排一个时段，完成或恢复该时段时同步任务状态。需要分次执行时，明确勾选「安排多个时段」；多时段任务保留各时段与整项任务的独立完成状态。「今天」列表按截止、安排或通知活动时间分组排序，未安排活动也能按时间显示。
- **生活助手**：用中文查询和修改安排、任务及账目，支持选择或粘贴多图，每次请求合计最多 4 张图片；桌面可通过「读取文件」提取 Excel、Word、文字 PDF 等内容，手机暂不支持直接选择文档。需核对的操作先展示预览。桌面聊天框可滚轮翻看历史、拖动顶部调整高度。支持的模型可选关闭、低、高、最高思考强度，默认关闭；图片分析取决于模型的视觉能力。确定失败的请求可主动重试，结果未知时先核对回执。
- **通知整理**：从手动导入、本机 QQ 或微信采集的消息、图片与文件中提取事项，先进入待判断列表，再由你接受、忽略或稍后决定。不同日期消息中的「明天」按各自发送日期解析；本机采集的晚到补充须关联可验证的原事项，避免把原因课程变成新活动。采集消息默认等待 5 分钟合批，可在采集页调整。AI 优先分析正文，再分轮补充附件，总延迟仍取决于采集、排队和模型响应。
- **个人背景**：在「我的 → 学期与节次」补充姓名、学号、班级、职务或负责事项，辅助判断通知是否相关。可结合同群近期已解析的名单与后续通知；身份或附件不完整时保留不确定性，不自动重跑历史消息。
- **账本与借款**：分别记录实际付款与个人开销，支持 AA、代垫、退款、报销、转账及 CSV 导出；借入、借出、归还和收回本金单独统计，支持部分、跨月结清，并显示待还、待收和每笔剩余。已发生的亲情卡归还本金计入卡的已使用额，不重复计个人消费或收入。
- **固定生活费**：启用并保存规则后，运行期间每 30 秒空闲检查已到月份，按指定账户记账；已有、撤销或作废月份不重记。本地版需保持应用运行，服务器版由常驻服务检查，不依赖打开账单，也不向支付平台核验到账。
- **独立账户**：在「账单 → 账户」新增银行、支付余额或店铺储值账户，编辑名称与别名；同银行多卡可用尾号区分。新账户余额未知，需要时再核对余额，不虚构初始金额或自动改归历史流水。
- **资料关联**：给任务和日程关联网页、电脑文件与文件夹，查看仍保留在本机的通知原文和附件。
- **外部 Agent 计划**：导出忙碌时间或目标上下文，导入其他 Agent 生成的计划；支持新建、追加和修订已有计划，导入过程无需再次调用 AI。
- **提醒、备份与更新**：提供 Windows 提醒、后台自动备份、备份状态与恢复、空间管理和应用内更新。普通操作先保存数据库，本机完整自动备份每天一次；服务器版约一分钟合并备份，减少操作等待。

QQ 与微信采集都是需另行配置的可选功能。微信只读采集已同步到电脑的消息及已缓存、下载的附件，不自动操作微信下载；未就绪附件独立等待，不拖住其他消息。语音、视频不做内容分析。提醒需要日历进程保持运行，关机、休眠或退出期间不能即时通知。附件格式与其他边界见[本地版说明](docs/local-desktop.md)。

**0.10.9 精简 AI 记账校验并大幅降低后台 CPU 占用。** 生活助手彻底移除本地正则与型号词典的二次金额/现金流拦截，将记账语义拆分交还大模型，消除简写记账与多轮确认误拦，同时保留重复交易提醒、账户校验、乐观锁与撤销保护；重写摘要桥与 QQ/微信采集统计中的高开销 SQLite 查询并跳过空闲轮询，显著降低常驻 CPU 与内存占用。详见[纯本地版](docs/release-notes/0.10.9.md)和[服务器版与手机端](docs/release-notes/server-0.10.9.md)发布说明。

**0.10.8 支持用 ChatGPT 账号分析群消息。** 本地版可为所有 AI 功能切换服务，Windows 标准版可单独为本机采集切换账号。QQ 和微信可按群选择分析哪些内容、单独补发附件、筛选并批量重试失败批次，也可分别设置原文和附件的保留时间。退出时可查看保存进度并取消退出。详见[纯本地版](docs/release-notes/0.10.8.md)和[服务器版与手机端](docs/release-notes/server-0.10.8.md)发布说明。

**0.10.7 修复记账误判，改进群消息采集。** 生活助手误把记账指令当作查询时，会明确提示尚未保存并请你核对。QQ 和微信群通知可连同随文图片一起分析。电脑上有多个微信账号时，首次连接可从脱敏列表中选择当前登录账号。详见[本地版发布说明](docs/release-notes/0.10.7.md)和[服务器版发布说明](docs/release-notes/server-0.10.7.md)。

**0.10.6 改善账单核对和群采集用量。** 生活助手区分型号、规格与付款金额，同名消费也逐笔核对付款账户。QQ 和微信采集页可调整合批时间、单独设置群分析思考强度，也可只在空闲半价时段自动分析。详见[本地版发布说明](docs/release-notes/0.10.6.md)和[服务器版发布说明](docs/release-notes/server-0.10.6.md)。

**0.10.5 新增番茄钟和时间账单。** 从「今天」、任务或执行时段开始番茄倒计时或正向计时，切换页面后仍可在迷你计时条查看进度。「我的 → 专注统计」按日、周、月汇总实际投入。也可以请生活助手查时长、补录记录或启停本机计时。详见[本地版发布说明](docs/release-notes/0.10.5.md)和[服务器版发布说明](docs/release-notes/server-0.10.5.md)。

**0.10.4 改善了记账和日历操作。** 手工更正账单时，修改记录会自动列出改前和改后的值，作废说明也可留空。桌面与手机都在底部显示操作结果，可撤销的操作可以直接从提示中撤销。桌面日历支持滚轮和横滑翻页，电脑与手机各自记住上次使用的日历视图。详见[本地版发布说明](docs/release-notes/0.10.4.md)和[服务器版发布说明](docs/release-notes/server-0.10.4.md)。

**0.10.3 完成全项目审计修复与稳定性升级。** 隔离截图导入隐藏草稿、拦截过期设备推送并彻底清理安全备份与本机来源原文；加固手工改账分摊/报销关联、AI 记账金额与付款账户校验、图片追问及手机离线重提；修复在线恢复后通知修订冲突、QQ 附件警告连坐、微信延迟补采与超长 @ 名单截断，并支持 64 MiB 分块云端更新前备份与向后兼容的差量账本日志。详见[本地版发布说明](docs/release-notes/0.10.3.md)和[服务器版发布说明](docs/release-notes/server-0.10.3.md)。

## 数据与隐私

- 本地版资料默认保存在系统「文档/终极日历本地版/数据」，备份默认位于「文档/终极日历本地版/备份」。数据不会同步到日历服务器。
- ChatGPT 登录凭据、API Key 和 QQ 桥接令牌由本机系统加密保存。仓库和安装包不包含任何人的真实资料或凭据。
- 使用 AI 时，完成请求所需的文字、图片、附件内容或相关日历、账本上下文会直接发送给所选的 AI 服务（OpenAI 或 DeepSeek）。手动管理资料无需调用 AI。
- 本地版与标准版使用独立的安装身份、资料目录和更新通道；安装本地版不会自动导入旧本地资料或云端资料。
- 自动清理保留正式记录及必要的最新有效备份。备份也包含私人资料，请妥善保存，勿上传到 Issue 或代码仓库。

详细规则见[本地版说明](docs/local-desktop.md)和[空间管理说明](docs/storage-management.md)。

## 用其他 Agent 制定计划

在「导入计划 → 导出忙碌时间」选择日期，让 Agent 避开现有课表和活动；已有目标可从目标列表或详情「导出给外部智能体」。生成的 `.calendar-plan.json` 在应用中预览后保存。

新目标用 v1，只追加用 v2，明确修改或删除已有内容用 v3。已有计划应先导出最新上下文，保留来源和版本核对信息。

[计划文件标准](docs/plan-file-format.md) · [Agent 规划指南](docs/agent-planning-guide.md) · [新计划示例](docs/examples/study-plan.calendar-plan.json) · [v2 追加示例](docs/examples/guarded-supplement.calendar-plan.json) · [v3 修订示例](docs/examples/revise-existing-plan.calendar-plan.json)

## 从源码构建

需要 Windows、Git 和 **Node.js 24 或更高版本**。

```powershell
git clone https://github.com/Albert071006/ultimate-calendar.git
cd ultimate-calendar
npm ci
npm run typecheck
npm test
npm run package:local
```

独立本地版安装包与解包应用生成在 `release-local/`。本地版使用 `local.yml` 更新元数据及 `SHA256SUMS-local.txt` 校验文件；打包命令只构建，不会上传 GitHub。

只构建本地版使用 `npm run build:local`。日常开发可运行：

```powershell
npm run dev:local -- --planner-profile="$env:TEMP\ultimate-calendar-dev"
```

该命令使用独立测试目录。开发环境请用虚构资料，不填写真实密钥或连接真实群。`npm ci` 会下载 Electron；若主动跳过了安装脚本，可运行 `node node_modules/electron/install.js` 补齐运行时。

应用冒烟测试使用临时资料和模拟 QQ 服务，不调用付费 AI。验证本地版安装包中的程序：

```powershell
$env:PLANNER_SMOKE_EXE = (Resolve-Path 'release-local/win-unpacked/终极日历本地版.exe').Path
npm run smoke
```

## 服务器版与手机端

[服务器版 Release](https://github.com/Albert071006/ultimate-calendar/releases/tag/server-v0.10.9) 单独提供 `UltimateCalendar-Server-Mobile-0.10.9.tar.gz`，内含已构建的 Node 后端、后台备份 worker、手机网页、systemd 配置、NGINX 示例与部署说明。你需要自行部署并维护常在线的 Linux 云服务器，项目不提供公共托管账号。目标服务器安装 Node.js 24 后即可运行部署包，无需再执行 `npm ci`；管理员还需配置域名、HTTPS 和持久资料目录。部署时完整保留 `cli.mjs` 和同次构建的 `backup-worker.cjs`。

部署后，手机打开自己的 HTTPS 地址，输入服务器生成的一次性码配对，再添加到主屏幕。服务器持续运行时，Windows 电脑可以关机；服务器停机或不可达时，共享读写与 AI 会受影响。每个服务实例是一套共享资料，适合自己或可信设备使用。

同一 Release 还提供可选 Windows 标准版 `UltimateCalendar-Setup-0.10.9.exe`，可配置为连接该服务器；独立本地版不会连接服务器。两种桌面版分别安装、保存资料和更新，标准版继续使用 `latest.yml`。

[Linux 部署与手机使用步骤](docs/server-mobile-deployment.md) · [Windows 连接说明](docs/windows-cloud-mode.md) · [自托管开发与接口说明](docs/self-hosted.md)

## 发布与贡献

两种产品分成两个 GitHub Release：本地版使用 `v<version>` 标签与 `docs/release-notes/<version>.md`；服务器版与手机端使用 `server-v<version>` 标签与 `docs/release-notes/server-<version>.md`。发布前完成版本、类型检查、测试、构建和隔离冒烟验证；发布流水线分别核对安装包或部署包、更新元数据和校验文件，上传两个草稿并验证全部附件后公开。

普通本地构建不上传；已发布附件不覆盖。维护约定见 [AGENTS.md](AGENTS.md)。欢迎通过 Issue 或 Pull Request 反馈，复现材料请使用虚构数据并移除密钥、QQ 账号及私人账目。

项目采用 [MIT](LICENSE) 许可证。第三方依赖遵循各自许可证；微信适配器的 Apache-2.0 来源与边界见 [NOTICE](scripts/wechat/NOTICE.md)，图标与界面字体声明保留在 [public/third-party](public/third-party)。
