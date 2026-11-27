# 联营体跨平台递交的经办授权与共同签认

园区征集联营体的名册、签认材料以及外部收件台回报。演练证件的合成 issuer 状态由本地签发目录提供。

## 本地运行

使用 Node.js 22.23.4 与 npm。项目使用 Node.js 标准库。

```sh
npm ci --offline
npm test
npm start
```

启动入口是本地合作方演练服务，默认监听 `127.0.0.1:8080`，可通过 `PORT` 更改端口。
测试会实际请求合作方接口，并核对各来源记录间的标识与时间。所有资料均为合成数据。

## 业务资料

- [`issuers.json`](fixtures/issuers.json) 记录受理方信任目录。subjectIssuer 是外部域内的主体类型，nativeOrg 会在不同 issuer 中重复。
- [`mandates.json`](fixtures/mandates.json) 记录法人对个人授权。allows 是允许经办的业务动作，packages 是允许的征集范围，activeUntil 是右开终点。
- [`proposal.json`](fixtures/proposal.json) 记录联合承诺的子项和依赖。binds 由公共条款标识与修订组成，amountCents 是整分；privateClass 为 members、issuer-only 或 review。
- [`window.json`](fixtures/window.json) 记录征集组别以及受理窗口。receiptUntil 是外部记录可接受的最晚接收时刻，窗口终点不包含。

## 对端接口

`GET /health` 返回对端运行状态。`GET /feeds/{source}` 返回 `{ records: [...] }`。数组是源端报送顺序，业务发生时间以记录字段为准。

- `issuer-status` 提供字段 `credential`、`issuer`、`nativeOrg`、`person`、`validityAt`、`status`。
- `intake` 提供字段 `receipt`、`dispatch`、`proposal`、`acceptedAt`、`reportedAt`、`state`。

`POST /exchange/{source}` 接收 JSON 中的 `op` 和 `ref`，对应外部操作与流水。单个流水的连续请求逐次读取该流水的回执，之后重复返回最后一条。对端重启会重置本地回放位置。其他字段可随请求传给本地对端。回执的业务状态以正文为准，响应码仅表明本次交互。

| 来源 | op | ref | 业务含义 |
| --- | --- | --- | --- |
| `intake` | `receive` | `D-1` | 递交已签认的具体材料版本 |
| `intake` | `query` | `D-2` | 回查第二份在途递交 |
| `issuer` | `query` | `CR-2` | 查询签发方证件状态 |
