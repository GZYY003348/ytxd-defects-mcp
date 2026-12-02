# 银通缺陷系统 · magpie 插件

把北京银通先达内部管理系统（缺陷系统）接进 magpie，所有 agent 共用。查项目、缺陷、需求；改状态、记日志都带**强制确认链**，AI 绕不过去。

## 安装（同事）

```bash
magpie plugin add github:GZYY003348/ytxd-defects-mcp
```

私有仓库，需要先被加为协作者（仓库 Settings › Collaborators）。

装完到 **magpie › 设置 › 插件 › ytxd-defects** 填：

| 项 | 说明 |
|---|---|
| 账号 | 内部系统登录名（姓名） |
| 密码 | 登录密码 |

填了账号密码就自动登录，token 缓存 12 小时、过期自动重登。地址默认内网 `192.1.1.176`，连不上自动切公网 `82.156.0.139`，不用改。

## 工具

**只读**

| 工具 | 作用 |
|---|---|
| `list_projects` | 全部合同项目 |
| `list_workitems` | 查缺陷/需求/任务（`type`: 02 缺陷 03 需求 01 任务） |
| `get_workitem` | 快速看一条 |
| `list_users` | 人员字典 |
| `list_statuses` | 状态/处理结果/严重程度码表 |
| `download_attachment` | 下载附件（返回 base64） |
| `get_system_info` | 连接状态与数据概览 |

**写（带确认）**

| 工具 | 作用 |
|---|---|
| `show_workitem` | **处理缺陷的第一步**：标题、描述、附件、处理日志完整呈现 |
| `add_workitem_log` | 追加日志：文字 + 图片 + 工时 |
| `update_workitem_status` | 改状态/处理结果（对应页面「修改状态」弹窗） |
| `update_workitem` | 改优先级、严重程度、期望时间等 |

### 确认链是怎么强制的

三个写工具都有 `confirmed` 参数，**默认 false**：

- 不传 → **不执行**，返回"将要改什么"的预览
- 传 `true` → 才真正写入

这是工具层的拦截，AI 没法绕过。它必须先把预览给你看、你点头，才能带 `confirmed: true` 再调一次。

### 工作流（写在 `show_workitem` 的描述里，AI 每次都看到）

```
1. show_workitem(id)  → 原题呈现给你
2. 改代码
3. 一次性问：「需要我跑测试吗？」「需要我验证测试结果吗？」
   ├ 都要   → 跑测试 → 验证 → 这两步不再问
   ├ 只要测试 → 跑测试 → 再问「要验证吗？」
   ├ 只要验证 → 先回头确认「测试还跑吗？」→ 按答执行 → 再验证
   └ 都不要  → 直接进第 4 步
4. 问：「按什么状态关闭？」并给建议，由你定
5. 你确认 → update_workitem_status(confirmed: false) 拿预览 → 给你看 → confirmed: true 执行
6. 问：「要不要在日志里记一笔？」
```

## 接口备忘（实测）

| 操作 | 接口 | 备注 |
|---|---|---|
| 登录 | `POST /signin_vue` | `username` + `userpwd`；token 在响应**顶层** |
| 列表 | `POST {模块}/{视图}/GetList` | `page/rows/listview` + `search*` |
| 详情 | `POST /Task/Task/View_PC` | 不含状态字段 |
| 编辑表单 | `GET /Task/Task/Edit_PC?id=` | 字段名小写 camelCase |
| 保存 | `POST /Task/Task/Save` | **必须 multipart**；只认 Edit_PC 里的字段 |
| 改状态 | `POST /Task/Task_Log/Save` + `taskstatus` | 就是页面「修改状态」弹窗；自动写日志 |
| 记日志 | `POST /Task/Task_Log/Save` | 要显式传 `submittime/submitman` |
| 上传 | `POST /Common/UpFile` | 字段 `files` + `isimage=true`；返回 `data[0].url`，拼 `/nbglxt/file` |
| 日志列表 | `POST /Task/Task_Log/GetList` | **忽略所有筛选参数**，只能按 id 倒序翻页找 |

**坑**：
- `SubmitCheck` 是审核流接口，对 Task 状态**无效**（返回 200 但什么都不做）
- 不带 `User-Agent` 时登录失败只返回 `code:500, msg:null`，看不到原因
- 内网地址要走 `agent: false` 绕过系统代理

## 开发

```bash
node test/e2e.mjs   # 端到端：建测试缺陷 → 完整流转 → 删除
```

e2e 会在内部系统建一条标题带 `【MCP写接口验证-可删除】` 的缺陷，跑完全部流程后删除。
