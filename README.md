# dsh-verify · 当它说「做完了」，谁来核对真的生效了

[![npm version](https://img.shields.io/npm/v/dsh-verify-layer?color=0b6)](https://www.npmjs.com/package/dsh-verify-layer)
[![license](https://img.shields.io/npm/l/dsh-verify-layer?color=0b6)](LICENSE)
[![node](https://img.shields.io/node/v/dsh-verify-layer?color=0b6)](package.json)
[![install](https://img.shields.io/badge/install-plugin__manager%20install__bundle-0b6)](https://github.com/kidding458/dsh-verify#一条命令装)

**报错会自己站出来，假成功不会。**这个插件只做一件事：一个动作发出之后，站到外面去核一遍，然后把判定记下来。

## 这是什么

AI 干活时，系统回一句「成功」——回执成功、镜像报 3/3、登录回 200。但这些只说明**请求被接受了**，不等于**事情真的发生了**。这个插件用第三方视角再问三个问题：

- 文件真写进去了吗？→ 比 SHA-256
- 服务真在给东西吗？→ 匿名 GET，断言状态码与正文
- 别人真能看见吗？→ 以登出游客身份查 B 站楼中楼

它**只核对，不执行**。四个工具：

| 工具 | 回答什么问题 | 怎么判 |
|---|---|---|
| `verify_hash` | 文件真被写进去了吗？ | SHA-256 对得上 / 两份文件字节相同 |
| `verify_http` | 服务真的在对外供东西吗？ | 匿名 GET（不带 cookie），断言状态码与必须包含/不包含的文本 |
| `verify_visible` | 评论别人真的看得见吗？ | 游客身份查楼中楼，最多翻 3 页，命中即停 |
| `verify_log` | 今天到底通过几条、失败几条？ | 读本地判定台账，零网络请求 |

## 一条命令装

```
plugin_manager install_bundle dsh-verify-layer@0.1.2
```

装完即热生效，不需要重启。判定结果写到本地 `whale-home/日志/verdicts.jsonl`，一个判定一行。

## 它不做什么

- **不替你做事**：不写文件、不改配置、不发评论、不点按钮
- **不碰凭证**：`verify_http` 与 `verify_visible` 用的是**匿名请求**，不带你的 cookie，不带 Authorization
- **不上传**：没有任何外发请求，判定只落在本机
- **不是规范检查器**：它只核对「你写的断言有没有在这一次运行里成立」，不证明需求全覆盖、不证明安全、不证明规范作者独立

最后一条尤其重要，抄一遍它自己的说明：**网页和规范可能出自同一个 agent 之手，需要独立性的时候，应当另行审核规范**。

## 什么时候该用它

- 备份/镜像脚本说「3/3 完成」之后
- 部署脚本说「服务已启动」之后
- 评论说「发布成功」之后
- 任何你**只能看到回执、看不到结果**的场合

## 已知限制

- `verify_visible` 只支持 B 站评论（视频 oid 或动态 id），其他平台请用 `verify_http`
- `verify_http` 只断状态码与文本，不做 DOM 断言；需要点击/填表/截图的场景它做不了（那是浏览器自动化的事）
- 失败一律返回 `ok:false + detail`，不会静默返回「成功」

## 许可

MIT。作者：番茄炖肥鱼（B 站）。内容由 AI 参与生成，已在发布处标注。
