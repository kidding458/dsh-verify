# 怎么把它推上去（三步，都要在你有 GitHub 凭据的机器上跑）

本机目前**没有装 git**，所以下面这一步需要你选一种方式。

## 方式 A：我给你一个 GitHub token，我在本机用 API 建仓库并上传

不需要 git，走 GitHub 的 REST API。要的权限最小是 `repo`（或者 fine-grained 的 Contents: Read and write + Administration: Read and write，只对这一个仓库）。

你把 token 贴给我，我会：
1. 建仓库 `kidding458/dsh-verify`（公开、MIT）
2. 把 `桌面\dsh-verify-repo\` 里的 8 个文件逐个上传
3. 建一个 `v0.1.1` tag 与 Release，正文用 README 的三段
4. 回来告诉你仓库地址，并核对页面能匿名打开（HTTP 200 + 标题）

**token 用完就删**：我不会写进任何文件，用完提醒你去 GitHub 撤销。

## 方式 B：你自己在网页上建仓库，然后把文件拖上去

1. 打开 https://github.com/new ，仓库名填 `dsh-verify`，Public，**不要**勾 Initialize with README（我们已经有 README）
2. 建好后在仓库页点「uploading an existing file」，把 `桌面\dsh-verify-repo\` 里的东西整个拖进去，Commit
3. 回来告诉我，我去把 npm 上的 `repository` 字段补上（下次发版生效）

## 方式 C：本机装 git（约 5 分钟）

```
winget install --id Git.Git -e
```

装完我给你三条命令，你自己执行：

```
cd C:\Users\23309\Desktop\dsh-verify-repo
git init -b main
git add . && git commit -m "dsh-verify 0.1.1"
git remote add origin https://github.com/kidding458/dsh-verify.git
git push -u origin main
```

## 建好之后还要做的一件事

npm 页面上的仓库链接来自包里的 `repository` 字段。仓库建好后：
1. 我改 `package.json` 的 `repository` 为真实地址（现在填的是预期地址 `git+https://github.com/kidding458/dsh-verify.git`）
2. 发一版 `0.1.2`（只有元信息变化），npm 页面就会出现仓库链接与 issue 入口
3. 发版前记得 token：`dsh-pub-8` 约 2026-12-01 到期
