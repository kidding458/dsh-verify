// 三个最常见用法（复制到自己的脚本里改路径即可）
import { verify_hash, verify_http, verify_visible, verify_log } from 'dsh-verify-layer'

// 1) 备份脚本说「3/3 完成」，再问一遍：两份文件真的一样吗
await verify_hash({ path: 'C:/backup/diary.md', compareTo: 'E:/backup/diary.md', note: 'mirror 之后核一份' })

// 2) 部署脚本说「服务已启动」，再问一遍：外面真能拿到吗（不带任何凭证）
await verify_http({ url: 'http://127.0.0.1:3081/', expectStatus: 200, expectContains: '访问验证', note: '部署后匿名冒烟' })

// 3) 评论说「发布成功」，再问一遍：游客看得见吗
await verify_visible({ oid: '117677053974006', root: '321296856705', find: '325116611232', pages: 2, note: '发布后复核可见' })

// 4) 今天到底几条通过、几条失败
await verify_log({ days: 1 })