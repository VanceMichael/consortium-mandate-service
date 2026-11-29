# 联营体跨平台递交的经办授权与共同签认

园区征集联营体的名册、签认材料以及外部收件台回报。演练证件的合成 issuer 状态由本地签发目录提供。

本仓库包含两个本地服务：

| 服务 | 入口 | 默认端口 | 职责 |
| --- | --- | --- | --- |
| 外部对端 | `src/partner.mjs` | `8080` | 回放签发域证件状态与受理网关回执（feeds/exchange 协议） |
| 受理办公室 | `src/office/server.mjs` | `8090` | 信任目录、授权与签认生命周期、受理判定、评审包与可见性 |

## 本地运行

使用 Node.js 22.23.4，仅依赖标准库。

```sh
npm ci --offline
npm test
npm start                 # 外部对端 :8080
npm run start:office      # 受理办公室 :8090（首次启动自动播种 fixtures）
```

受理办公室数据落在 `data/office-state.json`（已在 .gitignore），可用 `OFFICE_DATA` 改路径、
`RESEED=1` 清空重播种、`PARTNER_URL` 指定对端、`PORT` 改端口、`OFFICER_SECRET` 加受理台口令。
演练时序通过请求头 `x-drill-time` 或环境变量 `DRILL_CLOCK` 固定，便于复现窗口截止、撤权、回执迟到。

## 业务资料（fixtures）

- `issuers.json`：受理方信任目录锚点。主体身份由 `(issuer, nativeOrg)` 共同确定，同一 `nativeOrg` 在不同 issuer 中重复。
- `mandates.json`：法人对个人授权。`allows` 为动作集合（prepare/sign/dispatch/upload/withdraw），`packages` 为征集范围（lot），`activeUntil` 为右开终点。
- `proposal.json`：联合承诺子项与依赖。子项版本用 `item:version` 标识，`binds` 指向依赖的公共条款版本，`privateClass` 为 members / issuer-only / review。
- `window.json`：征集批次与受理窗口。`receiptUntil` 为最晚接收时刻，窗口终点不包含。
- `partner.json`：对端回放脚本（在途→回执、撤权查询）。

## 受理规则如何落地

- **跨机构凭据不可混用**：证件只证明"人属于某机构"，授权书只证明"机构允许此人做什么"。一张凭证不能替别家签认或递交，跨机构操作返回 403。
- **组队与授权分离**：信任目录可证明主体与个人归属，但联合体组队仍须各法人在受理服务 `POST .../formation` 确认；未确认不能签认，未签认不会被写成共同报价。
- **动作分级**：`upload` 仅够递送材料，不能形成承诺；承诺级递交需要 `dispatch` 或 `sign`；撤回需要独立的 `withdraw`。
- **签认锁定版本**：签认记录落到具体子项版本及其依赖闭包中的公共条款版本（`boundRefs`）。
- **变更影响面**：公共条款升版使依赖它的成员旧确认失效、需重签，且不自动跟随；某成员只换自己的证件/子项时，与别家无关的确认保持有效。
- **受理时刻快照**：网关先报在途、后补回执。最终受理以可证明的 `acceptedAt` 那一刻有效的证件、授权、签认和窗口规则为准并固化快照；事后撤权或调岗不改变已受理结果，只影响尚无收件确认的在途递交。
- **冲突与未知不擅自放行**：同一接收时刻指向不同版本、回执缺接收时刻、证据冲突，都进入 `holds` 待核实，相关附件不给评审，并保留牵头人可查的复核路径。
- **评审取最后有效版本**：每个子项取最后一份有效受理的修订；`issuer-only` 密件不向评审公开内容；被拒、在途、未确认、中止的递交进入 `excluded`。
- **可见性与撤回**：经办会话按机构隔离，评审令牌只见 review 类且真实受理的材料；成员撤回资料公开或经办人调岗后，旧会话立即失效，且任何会话都不能跨机构查出别家密件。所有读取经 `/audit` 留痕。

## 受理办公室接口

除 `/health` 与登录外均需请求头 `x-office-token`；可带 `x-drill-time` 固定演练时刻。

会话与目录
- `POST /sessions/operator` `{person, credential}` 经办登录，实时绑定机构
- `POST /sessions/officer` 受理台登录（可要求 `OFFICER_SECRET`）
- `POST /sessions/review` `{consortiumId}` 受理台签发评审令牌
- `GET /sessions/me`、`POST /sessions/revoke`
- `GET /directory`、`GET /credentials`、`POST /evidence/issuer`
- `POST /mandates`、`POST /mandates/revoke`

对端联动
- `POST /counterpart/sync` `{partnerUrl, ingestIntake?}` 拉取签发域证据
- `POST /counterpart/exchange` `{partnerUrl, source, op, ref, dispatchId}` 逐条回放回执/撤权

联合体与签认
- `GET /windows`、`GET /catalog`、`POST /catalog`（发布新版本并计算失效面）
- `POST /consortiums`、`GET /consortiums/:id`（牵头人看板：可递交组合/受理结果/等待事项）
- `POST /consortiums/:id/formation`、`.../formation/withdraw`、`.../access/withdraw`
- `POST /consortiums/:id/confirmations`、`GET .../confirmations`
- `POST /confirmations/:cid/withdraw`、`GET /members/me/track`（签过什么、失效原因、补哪份）

递交与受理
- `POST /consortiums/:id/dispatches`、`GET .../dispatches`
- `POST /gateway/records` 网关报送进入受理状态机
- `POST /dispatches/:did/withdraw-item`、`GET /holds`、`POST /holds/:hid/resolve`
- `GET /consortiums/:id/review-package`、`GET .../items/:ref/content`、`GET /audit`

## 对端接口（partner.mjs）

`GET /health`；`GET /feeds/{source}` 返回 `{records:[...]}`，数组为报送顺序，业务时间以字段为准。
`POST /exchange/{source}` 接收 `{op, ref}`，同一流水连续请求逐次读取回执，之后重复返回最后一条。

| 来源 | op | ref | 业务含义 |
| --- | --- | --- | --- |
| `intake` | `receive` | `D-1` | 递交已签认的具体材料版本（202 在途 → 200 回执） |
| `intake` | `query` | `D-2` | 回查第二份在途递交（pending → unconfirmed） |
| `issuer` | `query` | `CR-2` | 查询签发方证件撤权时刻 |

所有资料均为合成数据，仅用于本地演练。
