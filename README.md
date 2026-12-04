# 乡镇金融服务点 IPv6 首跳防护核验

分散服务点用这个命令行工具核对已经收录的 IPv6 路由器通告、邻居和采集端运行摘要。它根据交换口、登记设备与网段政策检查观察归属，计算默认路由、在链前缀及登记邻居的当前依据。需要处置的明确异常、待补资料和无采集覆盖分别显示。

工具不会发起网络访问，也不会配置路由器或生成报文。输入由受信采集人或上游受控系统写入，采集人和操作员标签由本地文件及账号访问权限保障。示例只用文档专用 IPv6 地址、合成证据与独立临时库。状态是对证据的判断，不能证明终端实际完成业务连接。

## 使用

运行环境为 Node.js 22.23.4，无第三方应用依赖。使用 `node --disable-warning=ExperimentalWarning bin/townlink.mjs --help` 查询命令。每次办理从标准输入接受一个 UTF-8 JSON 对象。命令前可用 `--db` 指定 SQLite 路径，`--at` 提供受控办理时间，默认使用系统时间。所有时间使用带毫秒的 UTC。

入口 `npm test` 运行业务测试，`npm run build` 检查源文件语法，`npm run acceptance` 用独立 CLI 进程先跑既有登记证据、异常处置、恢复、历史复查和日志重放，再在同一条合成时间线上跑一次分阶段改号演练（新段证据迟到、旧段提前失效收口、终端持续接入新段）。示例 JSON 的结构由 `examples/lab.mjs` 展示。

## 登记与来件

- `initial` 接收 `id`、`activeFrom`、`sites`。场站含 `id` 和 `segments`。每个网段有 `id`、`requireDefault`、`heartbeatSeconds` 及 `prefixes`、`routers`、`neighbors`、`collectors`。前缀声明 `cidr`、`autonomous`、`required`，路由器登记 `id`、`port`、链路本地 `address`、`mac`、`default` 与允许通告的 `prefixes`。登记邻居含 `id`、`port`、`address`、`mac` 和 `required`；采集端含 `id`、`ports`、`kinds`、`maxAgeSeconds`。
- `capture` 接收 `id`、站点/网段二元组 `scope` 及 `entries`。每项除了 `id`、`collector`、`port`、`kind`、`capturedAt`，还提供 `body`。通告 `advertisement` 的属性为 `source`、`mac`、`hopLimit`、`routerSeconds`、`preference`、`prefixes`。每个前缀注明 `prefix`、`validSeconds`、`preferredSeconds`、`autonomous` 和 `onLink`。邻居 `neighbor` 含 `address`、`mac`、`state`（present 或 gone）。心跳 `heartbeat` 含 `healthy` 和采集端记录的 `sequence`。
- 只在来件中逐条核对采集端的端口、站点与类别权限。批次中出现无法授权或重复编号的条目时，会整体拒收。格式与来源符合归档合同但违反现行首跳政策的观察，仍保留为异常证据。相同输入反复提交不会追加历史。同批中可收录在不同政策期采集的观察，各自按实际采集生效时刻归档。

## 核验与处置

- `status` 根据 `scope` 核验网段，`region` 汇总场站或全域。可提供 `reference` 和 `knownAt`，区分采集时刻与系统何时知道。默认只使用参考时间已经收到的证据。需有当前健康心跳、获准的默认路由、必需前缀和对应邻居才能报告 ready。明确异常为 blocked，采集条件无法确认时为 unobserved，仍缺必要运行证据时为 incomplete。路由器零有效期仅撤回该默认路由；有单独期限的前缀到期前仍可保留。前缀优选和可用期分开。对同一目标在同刻互相矛盾的采集，保留冲突并等待更新，不能按入库先后选一个。
- `timeline` 使用 `scope`、`start`、`end` 查询历史。它按当时已经收录的材料与各期限变化划分状态。`horizon` 查询已知观察能支持网段到什么时间，`district-horizon` 对各网段按最早缺口排序。两者以当前无更多来件为假设，使用 `end` 和可选 `start`。已批准的政策生效后需要新证据，预估不会自动为新政策担保。
- `inventory` 查场站登记清单，`ports` 查某个交换口的设备许可、采集端和运行状态。`observation` 按 `id` 查一条证据。`evidence` 按 `scope`、`from`、`to` 查询采集时间区间，可按 `kind`、`policy` 或 `collector` 筛选。分页沿用响应中的 `reference` 并把 `next` 传为 `after`。`reasoning` 给出当前或历史状态实际引用了哪些来件和所承担的用途。
- `proposal` 使用 `id`、`operator`、`expectedPolicy` 与完整 `candidate` 预览政策影响。另一位操作员使用 `review`，提交 `id`、`operator`、`decision`（approve 或 reject）及预览 `digest`。政策不能追溯生效。影响被新来件改变时，旧批准不成立。预览仅用于比较，正式新政策需要重新取证。
- `incident` 使用 `id`、`scope`、异常的 `code`、`key`、`owner` 和 `operator` 登记实际发现。`incident-resolve` 使用 `id`、`operator`、`decision`（recovered 或 closed）与 `note`。确认恢复要求网段现行就绪并有登记以后采集的业务证据。closed 只记录办结理由。`proposal-status` 和 `incident-status` 按编号查询。
- `audit` 支持 `kind`、`after`、`limit` 与独立保存的 `anchor`。锚点包含 `sequence` 和 `digest`。`verify` 使用原始办理重放比对事件和物化数据，可带锚点检验日志是否被截短或改写。

## 分阶段改号

同一办理点更换 IPv6 地址段时，用 `migration`、`migration-switch`、`migration-retire` 三次办理和 `migration-status` 查询组成一次分阶段改号。办理状态全部从 operations 日志与已收录证据推导，不另建可变状态，`verify` 可逐条重放。命令同时提供 `renumber`、`migrate` 系列别名（如 `renumber-switch`、`migrate-retire`、`migrate-status`、裸 `switch`/`retire`）。

- `migration` 登记改号（准备阶段）：接收 `id`、`operator`、`scope`、`oldPrefix`、`newPrefix`、`renewUntil`（批准续用期限，带毫秒 UTC）与可选 `note`。旧前缀必须是该网段现行政策已登记前缀，新前缀必须是互不重叠的不同网段，续用期限必须晚于办理时刻；同一办理点只允许一个尚未退场的改号，编号不可复用。登记只立账：新地址段的拓扑、路由器授权与终端登记仍经 `proposal`/`review` 安装政策，准备阶段可以先批准政策、先收录新前缀观察。
- `migration-switch` 开始切换：接收 `id`、`operator` 与可选 `note`。办理时刻必须核验到新段确有合格通告——来源路由器身份、MAC、跳限、前缀标志与授权全部无违例，且新前缀当前处于优选——以及新段登记终端有当前在场、端口/MAC 相符的邻居观察。政策已批准或已生效但证据迟到或缺项时整体拒收（`migration_new_prefix_unverified`，消息列出缺项），失败不写日志，不能仅凭政策批准认定迁移成功。通过后把切换时刻现行政策中落在旧前缀内的登记邻居锁定为续用快照；这份快照是此后旧地址有限使用的唯一清单，旧前缀报告停止优选（deprecated）不影响快照内地址继续使用。
- `migration-retire` 完成旧段退场：要求已办理切换且未重复退场，记录 `operator` 与 `note`。退场后当前视图不再开放旧地址续用；退场本身是办理记录，旧段是否已提前失效由证据判定并即时反映。
- `migration-status` 按 `id` 查询，可带 `reference`、`knownAt` 区分参考时刻与已知材料时刻。返回 `phase`（registered/switched/retired）、登记/切换/退场办理序号与时间；`old` 给出旧前缀判定与证据、批准续用期限 `renewUntil`、与实际有效期取交集后的 `continuationUntil`、提前撤回或过期的 `closure`（含 `code`、时刻和证据编号）、快照内旧地址终端逐项 `allowed`/`closed`/`retired`/`blocked` 及各自依据；不在切换快照内的旧地址观察一律判为 `late_join_denied`——同一旧前缀证据不能给切换后才加入的终端开旧地址，即使观察本身合格或该地址后来被补登记进政策。`new` 给出新前缀通告判定、合格性与每台新段终端（含未登记但在段内的观察地址）的 `connected`/`missing`/`blocked` 等状态和证据编号，`summary` 汇总允许/收口/拒入/新段接入数量。退场后才收录的旧段有效观察保留在 `old.lateArrivals` 中，只在早于退场或失效点的 `reference` 历史复查里解释过去，不重新打开当前续用范围。

`examples/acceptance.mjs` 的改号演练在同一临时库、同一受控时间线上把三件事放进一次合成演练：切换前新段证据缺席被拒、新段证据迟到（采集早于收录）后核验通过；旧前缀先以短优选期报告停止优选，再以零有效期撤回提前失效，续用范围即时收口到撤回时刻；一台后来冒领旧地址的终端被拒，而两台自助终端始终凭新段通告与邻居证据接入新段；退场后晚到的合格旧观察只出现在历史解释中。演练最后用 `verify`、按类型 `audit` 与别名查询收尾。`test/migration.test.mjs` 以进程内 `execute` 覆盖同一组规则、状态机错误、快照锁定、别名与重放一致性。
