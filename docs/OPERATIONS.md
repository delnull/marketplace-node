# 节点运维

本文只写日常会用到的操作。配置项见 `.env.example`，部署选项见 `bash deploy.sh --help`。

## 1. 健康与日志

```bash
bash deploy.sh --status       # 容器、数据卷、MySQL/Redis、健康
bash deploy.sh --health       # 健康：一行；不健康才带原因
docker logs -f marketplace-node
```

`/healthz` 返回 200 且 `code=0` 才算健康。链上 watcher 停滞、数据库不可用、schema 不符都会让它返回非 0。Redis 是硬依赖：未连接时探活返回 503（`capabilities.redis` 在完整读数里，而完整读数要带节点主/员工的 `Authorization: Bearer …` 与 `?full=1`——匿名请求只回健康判据与公开读数（身份 / 店铺数 / watcher 游标），见 `.env.example` 的 `MK_REDIS_URL`）。

## 2. 备份

### 2.1 数据库

内置 MySQL：

```bash
cd /opt/marketplace-node  # 普通用户安装目录为 $HOME/marketplace-node
DB="$(sed -n 's/^MK_DB_NAME=//p' .env)"
docker exec -e MYSQL_PWD="$(cat .mysql-root)" marketplace-node-mysql \
  mysqldump -uroot --single-transaction --routines --triggers "$DB" \
  | gzip > "node-db-$(date +%F).sql.gz"
```

`bash deploy.sh --update` 在重建容器前也会对内置 MySQL 自动落一份
`db-backup-<UTC 时间>.sql.gz`（备份失败会明确告警，不假装备份成功）。外部 MySQL 仍按下文手动备份。

外部 MySQL：

```bash
mysqldump -h <host> -u <user> -p --single-transaction --routines --triggers <db> \
  | gzip > "node-db-$(date +%F).sql.gz"
```

### 2.2 附件与商品媒体

```bash
docker run --rm -v marketplace-node-data:/data -v "$PWD":/backup --entrypoint tar \
  marketplace-node:latest czf /backup/node-data-$(date +%F).tar.gz -C /data .
```

### 2.3 要一起保存的文件

- 安装目录 `.env`（含 `MK_TOKEN_SECRET`，丢了会导致所有登录失效）；
- 内置 MySQL 的 `.mysql-root`；
- 内置 Redis 的 `.redis-password`（缺失会导致节点连不上 Redis；`--update` 会沿用）；
- `deploy-constants.json`（本节点 Escrow / Staking / startBlock）；
- 上面两份备份。

## 3. 恢复

先停节点；如果是换机器，先把备份的 `.env` 与 `.mysql-root` 放回安装目录：

```bash
docker stop marketplace-node
```

数据库：

```bash
DB="$(sed -n 's/^MK_DB_NAME=//p' .env)"
gunzip -c node-db-YYYY-MM-DD.sql.gz | \
  docker exec -i -e MYSQL_PWD="$(cat .mysql-root)" marketplace-node-mysql mysql -uroot "$DB"
```

附件：

```bash
docker run --rm -v marketplace-node-data:/data -v "$PWD":/backup --entrypoint tar \
  marketplace-node:latest xzf /backup/node-data-YYYY-MM-DD.tar.gz -C /data
```

再启动：

```bash
docker start marketplace-node
curl http://127.0.0.1:8090/healthz
```

## 4. 升级与回滚

```bash
bash deploy.sh --update
```

会重建镜像，用同一个数据卷和同一套 MySQL 重建容器，数据不动。`--update` 默认只用安装目录里的代码；要拉公开仓最新版用 `bash deploy.sh --update --pull`（不要只重跑 `install.sh`：非更新模式会沿用现有代码目录重建镜像）。新容器健康检查失败时脚本会自动回滚到上一个镜像；回滚也失败时看上面的日志手工介入。

商品规格**恒至少有 1 个维度**（上架/编辑提交空规格会被拒绝）。如果这个库是从"允许无规格商品"的
旧版本升上来的，先对既有库跑一次默认规格迁移（幂等；只补 `specs=[]` 的商品，并重算快照哈希）：

```bash
cd /data/app/marketplace-node   # 或安装目录
node --env-file=.env scripts/migrate-default-spec.mjs          # 只预检
node --env-file=.env scripts/migrate-default-spec.mjs --apply  # 写入
```

不跑迁移就发布，旧商品在编辑时会因“缺少规格维度”被拒绝；商品页也拿不到默认规格。

## 5. 激励计划（节点管理台）

入口：`/node-console/<nodeCode>` 的「激励」tab。管理面只走节点协议的 `/api/incentives/admin`：节点主可写，节点员工只读。

- **用户入口**：`/nodes/<nodeCode>/incentives`（计划/我的参与/邀请码/结算）与 `/invite/<nodeCode>?c=<code>`（邀请落地）。接口协议 schema 1；节点与前端各自带严格校验器，版本不匹配时页面显示「激励协议数据异常」，不会再半渲染。
- **建计划（节点主）**：四种内置——邀请返佣（比例）、邀请首单奖（固定额）、新人奖励（固定额）、购物返现（比例）。USDT 计划要求节点主已配置一个 6 位小数的出金 ERC20（节点库支付资产），否则建不了 USDT 计划。
- **生效范围**：保存配置会追加新版本，只影响之后创建的订单；已创建订单按创建时的版本结算。暂停/结束同样只影响之后创建的订单。
- **预算**：建计划时设定，之后可在「调整预算」追加；新预算低于已用金额会被拒绝。预算不足时对账停在当前订单、不推进水位；同一计划的后续版本也不会越过它继续计佣（计划级先到先得）。追加预算后下一轮对账继续，期间计划显示「预算已满」。
- **计佣口径**：只对终局订单（`confirmed` / `settled` / `expired`）计佣，成熟期从终局时刻起算；计划币种必须与订单定价币种一致；退款会按退款后的店主净额缩小计佣基数。奖励条目**只由对账任务写入**，管理动作不会直接改条目。
- **对账**：后台任务按 `MK_INCENTIVE_RECONCILE_MS`（默认 60000）扫描终局且已过成熟期的订单写奖励条目；管理台「立即对账」可立即跑一轮，概览里的「最近对账/对账状态」是这轮读数。邀请首单奖/新人奖励每个被邀请人只发一次；「首单」指首笔进入终局的合格订单，不按订单创建顺序。
- **邀请码**：每个邀请人一个、永久有效。生成入口在节点激励页（用户动作）。管理台「轮换邀请码」让旧码立即失效并生成新码；已建立的绑定不受影响。
- **改绑**：管理台「改绑邀请人」需要节点主开启「允许管理台改绑」（默认开）；只影响之后创建的订单。开启「允许自助改绑」后，被邀请人接受新的邀请链接即可自助改绑；关闭时二次绑定会被拒绝。改绑不会解除已冻结状态。
- **冻结**：冻结按当前绑定的归因生效——改绑后冻结新邀请人，不会连坐旧邀请人归因的已创建订单；冻结期间成熟并被跳过的订单，解冻后不补。
- **结算**：用户在节点激励页发起结算生成结算单；节点主必须用 **operator 钱包**（即节点 `node.owner`）向结算单收款地址转入对应资产（BTY 原生或计划指定的 6 位 ERC20），然后在管理台「确认结算」填交易哈希。节点只读链上核验：交易成功、确认数达标、from 是 operator、收款地址/金额/币种匹配；不通过不会标记已到账。节点主私钥不写入节点。**取消结算单前先确认 operator 尚未转账**：已转出但未确认就取消会释放条目，用户可再次发起结算。
- **审计与记录**：计划/预算/设置/改绑/冻结/结算确认/邀请码轮换等管理动作入审计；管理台「记录」里有计划、奖励流水、结算单、绑定、改绑历史、邀请码、管理审计。
- **排障**：`/healthz?full=1` 的 `incentives` 读数给出 `lastRunAt` / `lastError` / `stats`；管理台概览同源显示「最近对账/对账状态」。出现对账错误时先看节点日志里的 `[incentive]`，再在管理台点「立即对账」；单个计划的配置/数据错误会被隔离，不会阻断其他计划。前端整页报「激励协议数据异常」时，用下面的检查器对 origin 自检。
- **一致性检查**（只读 GET + 无效探针；参考实现不会落库，在安装目录即节点根执行）：

  ```bash
  node scripts/check-incentive-protocol.mjs <origin> --token=<普通用户令牌> --admin-token=<管理员令牌>
  # 或把令牌放进环境变量 MK_INCENTIVE_TOKEN / MK_INCENTIVE_ADMIN_TOKEN，避免进入 shell 历史
  ```

  退出码 0 为通过；节点实现者与其他节点运维可用它自检协议形状。

激励邀请关系/改绑历史、奖励条目、结算记录属于对账与风控记录，不随个人信息擦除。

## 6. 数据库结构

节点启动时会把期望 schema 在临时库里执行一遍，再与真实库逐项对拍。缺列、缺索引、缺触发器、排序规则不符都会拒绝启动并打印差异。本仓不做结构迁移：全新项目没有历史数据，处置是删除并重建目标库，然后重新导入商品/订单；不要手工改表来“先跑起来”。

激励计划/邀请码/绑定/奖励条目/结算单的表与索引同样在门禁范围内：没有这些表的旧库会被拒绝启动。

## 7. 安全

- `.env` 和 `.mysql-root` 权限保持 `0600`，不要进 Git、不要贴聊天。
- MySQL 只允许节点容器访问，不要对公网开放 3306。
- 公网只暴露 HTTPS；反向代理后按拓扑设置 `MK_TRUST_PROXY`：宿主 nginx 用 `loopback`，Caddy/Docker 反代用代理所在网段（如 `172.16.0.0/12`）。**不要填 `1`**——配置层只接受空、`loopback` 或 IP/CIDR，填 1 会拒绝启动。
- `MK_CORS_ORIGIN` 只填实际前端域名；不要在生产用 `*`。
- 节点主私钥只用于钱包签名，不写入服务器。

## 8. 个人信息

`MK_PII_RETENTION_DAYS` 控制终局订单的收货信息保留期（默认 180 天，0 = 关闭）。到期自动擦除，不可逆。备份里可能保留已擦除的个人信息，需要按自己的保留策略清理备份。

## 9. 卸载

```bash
bash deploy.sh --uninstall   # 移除节点容器，保留数据卷和 MySQL 数据
bash deploy.sh --purge       # 连数据卷一起删（不可逆）
```

`--purge` 会删除节点附件卷、内置 MySQL 数据卷、内置 Redis 容器与 `.redis-password`；确认备份已经做完。`.env` 与 `.mysql-root` 仍保留，移交机器前请自行删除。
