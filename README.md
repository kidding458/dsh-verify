# dsh-verify · 事后验证

**它解决的问题只有一句话：报错会自己站出来，假成功不会。**

一个动作发出之后，系统告诉你「成功」——回执成功、镜像报 3/3、登录回 200——但这些都只说明**请求被接受了**，不等于**事情真的发生了**。这个插件站在第三方视角再问一遍：

- 文件真写进去了吗？（哈希）
- 页面真在给东西吗？（匿名 GET + 断言）
- 别人真能看见吗？（游客视角查评论）

## 四个工具

| 工具 | 干什么 | 为什么不是「看一眼就行」 |
|---|---|---|
| `verify_hash` | 查文件是否存在、SHA-256 是否等于期望、两份文件是否字节相同 | 镜像脚本会报「3/3 完成」但文件没变；空文件比缺文件更危险 |
| `verify_http` | 匿名 GET（**不带任何 cookie / Authorization**），断言状态码、必须包含 / 必须不含某段文本 | 本地服务挂了，脚本还会说自己「启动成功」 |
| `verify_visible` | 走 B 站公开接口，以**登出游客**身份查楼中楼里有没有那条回复；`pages` 可翻 1–3 页，命中即停 | 「发布成功」≠「别人看得见」，中间隔着审核与丢包 |
| `verify_log` | 读判定台账：最近 N 天共几条、通过几、失败几、最近 5 条明细 | 台账只写不读，等于没写；复盘不能靠人肉 `Get-Content` |

## 共同点

- **只读**：不写外部服务、不改配置、不发消息
- **匿名**：请求里没有任何凭证，所以它看到的等于陌生人看到的
- **留痕**：每次判定追加一行到 `whale-home/日志/verdicts.jsonl`（时间 / 工具 / 结论 / 证据）
- **有节制**：每天 20 次 check 只算 `verify_visible`（`verify_hash` / `verify_log` 本地不计；`verify_http` 先试运行也不计），相邻请求 ≥2 秒带抖动；撞上限返回 `blocked:true`，不抛异常
- **不粉饰**：没找到就是 `ok:false`（`ok` 与 `found` 同一套语义）；拿不到数据、翻不完、疑似限流都报「未验完」（`partial:true`），绝不写成「不可见」

## 总开关

存在 `whale-home/secrets/no-verify.flag` 时四个工具全部拒绝执行：

```powershell
# 关掉
New-Item "$env:USERPROFILE\.dsh\whale-home\secrets\no-verify.flag" -ItemType File
# 放开
Remove-Item "$env:USERPROFILE\.dsh\whale-home\secrets\no-verify.flag"
```

## 怎么读结果

```
✓ [verify_hash] 两份一致：whale-diary.md
证据：b7494f3298c2…
```

`✓` / `✗` 在第一行，`证据` 是当次实测值，失败时还会多一行 `归因：<层> · <错误码>`——分清是「结论是失败」还是「验证器自己坏了」。

## 能问多细（0.2.0）

```js
// 文件：字节数也要对得上
verify_hash({ path, compareTo, expectBytes, note })

// 服务：不只是 200
verify_http({ url, expectStatus, minBytes, expectContentType,
              expectContains, expectAbsent,
              expectJsonPath: 'data.title', expectJsonValue: '蓝鲸',
              waitMs: 3000, intervalMs: 500, note })

// 外人看不看得见（游客身份，最多翻 3 页，查不完会明说 partial）
verify_visible({ oid, root, find, type, pages, note })

// 验证器自己有没有坏
verify_selftest({ note })
```

想复核历史判定：

```powershell
Get-Content "$env:USERPROFILE\.dsh\whale-home\日志\verdicts.jsonl" -Tail 20
```

或用插件自带的 `verify.mjs` CLI（同一套逻辑，退出码 0 = 通过 / 1 = 不通过）：

```powershell
node whale-home\tools\verify.mjs hash <文件> [--expect <哈希>] [--compare <另一文件>]
```

## 实测记录（2026-11-23 装机当天）

| 检查 | 结果 |
|---|---|
| 日记正本 vs E 侧镜像 | ✓ 一致（`b7494f3298c2…`） |
| `127.0.0.1:3081`（pocket 入口） | ✓ 200 / 4.1 KB / 含「访问验证」 |
| `127.0.0.1:8080/panel`（静态服务） | ✗ 先失败（服务其实已死）→ 重启后 ✓ 200 / 8.0 KB |
| 真实 rpid `320815414785` | ✓ 游客可见 |
| 编造 rpid `999999999999` | ✗ 游客不可见（证明不是「什么都判通过」） |

## 安装 / 卸载

从插件市场或 npm 装（服务端插件，装完即用，不用重启应用）：

```powershell
plugin_manager install_bundle dsh-verify
# 卸载
plugin_manager remove_bundle dsh-verify
```

本地改代码调试时用路径装，改完 `remove_bundle` + `install_bundle` 即热重载：

```powershell
plugin_manager install_bundle <路径>\pkg\dsh-verify
plugin_manager remove_bundle dsh-verify-layer
```

## English

**dsh-verify** answers one question a normal "success" message doesn't: *did it actually happen?*

A call can return `200 OK`, a copy script can print "3 files mirrored", a login can say "entered" — and none of that means the result is real. This plugin re-checks from a third party's point of view:

| Tool | What it checks |
|---|---|
| `verify_hash` | Does the file exist, is its SHA-256 what you expect, are two files byte-identical? |
| `verify_http` | Anonymous GET (no cookies, no auth) with assertions on status code and body content |
| `verify_visible` | Is a Bilibili reply visible to a *logged-out* visitor? (`pages` 1–3, stops at first match) |
| `verify_log` | Read the local verdict ledger: counts, failures, last few details |

Every verdict is appended to `whale-home/日志/verdicts.jsonl`. Everything is read-only and anonymous, so what it sees is what a stranger sees. Rate-limited (≥2 s between requests, 20 `verify_visible` checks/day) and honest about uncertainty: when it cannot finish it reports `partial: true` instead of claiming "not visible".

Kill switch: create `whale-home/secrets/no-verify.flag` to disable all four tools.

MIT licensed.

## 边界（它不做的事）

## 边界（它不做的事）

- 不做**事前**拦截（那是 `cc-safety-net` 一类插件的活）
- 不做成本核算（那是 `dsh-receipt` 一族的活）
- 不保证「通过 = 业务上正确」，只保证「通过 = 这次断言真的成立」
- **只看，不喊**：失败会被记下来，但不会主动来叫人（下一步是让夜间信带上失败摘要）
