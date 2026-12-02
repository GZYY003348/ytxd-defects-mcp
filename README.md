# 银通缺陷系统 · magpie 插件

把内部管理系统（缺陷系统）接进 magpie，所有 agent 共用。查项目、缺陷、需求；改状态、记日志都带**强制确认链**：AI 必须先给你看预览、你点头才真正写入。

## 安装（3 步）

前提：电脑上装了 magpie。

1. **装插件**（已开 magpie GitHub 同步的电脑跳过这步，插件会自动到位）：

   ```
   magpie plugin add github:GZYY003348/ytxd-defects-mcp
   ```

   私有仓库需先被加为协作者；也可以从压缩包本地装：`magpie plugin add "解压后的路径"`。

2. **填账号密码**：magpie › 设置 › 插件 › ytxd-defects，填「账号」（登录姓名）和「密码」，保存。用的是你自己的缺陷系统账号，权限和日志署名都是你本人。

   ⚠️ 设置框里预填的那段带 `default/description/title/type` 的 JSON 是**字段说明书，不是让你照抄的内容**。直接整段保存不会生效。要填的是简单的键值对，只填这两项即可（host 等其它项有默认值，不用写）：

   ```json
   {"username": "你的登录名", "password": "你的密码"}
   ```

3. **验证**：

   ```
   magpie tool ytxd-defects-mcp_get_system_info --includeProjectBreakdown false
   ```

   返回 `authenticated: true` 即成功。若报「未配置访问凭据」，彻底退出 magpie（托盘右键退出，不是关窗口）再打开。

装完 magpie 会自动生成 `ytxd-defects-mcp` 的 Library 条目，在 Library 里勾给要用的 agent（Claude Code、Codex、DSH 等），重启会话即可。地址默认内网 `192.1.1.176`，连不上自动切公网 `82.156.0.139`，不用配。

## 使用：对 agent 说人话

不用记工具名和状态码，直接说：

| 你说 | agent 做 |
|---|---|
| 「我名下有哪些没处理的缺陷？」 | 查列表给你 |
| 「处理 BUG2026120087」 | 展示原题 → 改代码 → 问你测试/验证 → 预览确认后改状态、记日志 |
| 「把 12190 转给某某，记一笔工时 30 分钟」 | 先给预览，你确认才执行 |

写操作（改状态、记日志、改字段）都有 `confirmed` 拦截：不带确认只返回「将要改什么」的预览，AI 绕不过去。

<details>
<summary>工具清单（11 个）</summary>

**只读**：`list_projects` 项目 / `list_workitems` 查缺陷需求任务（type: 02 缺陷 03 需求 01 任务）/ `get_workitem` 快速看一条 / `show_workitem` 处理第一步·完整呈现 / `list_users` 人员 / `list_statuses` 码表 / `download_attachment` 附件 / `get_system_info` 连接状态

**写（带确认）**：`add_workitem_log` 记日志（文字+图片+工时）/ `update_workitem_status` 改状态·关闭缺陷 / `update_workitem` 改优先级等字段

</details>

## 多台电脑

开了同一 magpie GitHub 同步的电脑，插件和 Library 设置自动到位，**每台只需填一次自己的账号密码**（凭据存本机，不随同步走）。

## 常见问题

- **填了密码还报「未配置访问凭据」**：彻底退出 magpie 再开；任务管理器里若有残留 magpie.exe 进程，全部结束后再启动。
- **命令行填凭据**（cmd）：注意 cmd 不认单引号——

  ```bat
  magpie plugin options ytxd-defects-mcp "{\"username\":\"你的登录名\",\"password\":\"你的密码\"}"
  ```

  此命令整体替换该插件的 options（不影响其它配置）；配过 host 等其它项的要一起写进 JSON。
- **v2.0.0 升级**：v2.0.0 有凭据读不到的 bug，执行 `magpie plugin update` 升到 v2.0.1。

## 开发

- 全链路回归：`node test/full-chain.mjs`（前提：插件已配好凭据并登录过）。走与 agent 相同的 MCP 通道，自建自删带【MCP写接口验证-可删除】标记的测试缺陷，覆盖 建→展示→改状态(预览→确认)→带图日志→待验证→关闭→删除，不碰真实数据。
- 接口备忘（实测）：登录 `POST /signin_vue`（token 在响应顶层，必须带 User-Agent）；保存必须 multipart；改状态走 `Task/Task_Log/Save` + taskstatus（`SubmitCheck` 无效）；日志列表接口忽略筛选参数只能翻页找；内网请求 `agent: false` 绕过系统代理。详见 `plugin/client.mjs` 头注释。
