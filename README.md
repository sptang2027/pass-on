<div align="center">
  <img src="./assets/logo.svg" width="84" height="84" alt="Pass On Logo" />
  <h1>Pass On</h1>
  <p><strong>AI 长对话一键热交接开新窗 + 跨项目轻量工作记忆 —— 零依赖、省额度、换窗不断档</strong></p>
  <p><em>Hot session handoff and cross-project working memory for Antigravity, Codex, Claude Code, and Cursor — zero external dependencies.</em></p>
  <p>
    <a href="./README.md"><b>简体中文</b></a> ·
    <a href="./README_EN.md">English</a>
  </p>
</div>

---

## Pass On 解决什么问题？

用 AI 推进复杂项目时，最费额度和心力的两件事：
1. **长对话越跑越重、越压缩越糊涂**：上下文飙到高位、压缩过几轮依然很胖，每一句话都在白烧额度，前面定过的细节也越来越容易漏；
2. **重开干净新窗口就瞬间失忆**：换了窗口或者切换到 Codex / Claude Code / Cursor 后，新对话不知道前面拍板了什么，甚至把刚验证走不通的方案又从头试一遍。

**Pass On (v0.2.1)** 在本地安静维护一套极轻的任务接力链，让你在对话变重时一键换到清爽新窗口无缝接着干：

- **平时静默零负担（Layer-1 极简目录）**：手动新开窗口时，仅在本项目存在未收尾任务时递一份不到 100 字的轻量目录；聊全新话题直接跳过，聊旧任务按需拉取单条交接单，绝不塞几万字旧账。
- **收敛式无损交接单 + 按需文件职责索引（`keyFiles`）**：如果原窗口前大半程一直在试探对齐，自动剪掉已被推翻的早期想法，把最终收敛的真实意图、用户偏好与默契、已拍板决定、防重踩死路清单整理成 1200–1800 字高密度交接单，并为新建或改过的核心源码/文档附带 `{ path, role }` 索引——新窗口平时 0 额外读取，改哪块直接定位，不用重新盲翻全仓，且交接首句带防回环豁免。
- **自然大白话触发 + 两套自适应轻提醒（带冷却、零弹窗）**：
  - 随口说一句「换个新窗继续」「开个新对话接着做」「上下文太长了重开一个」「把进度打包带到新窗」即可触发交接；
  - **两套自适应提醒阈值**：单独使用 Pass On（或 Codex）时，首次上下文达到 **78%**、压缩 1 次且 **≥ 72%**、压缩 2 次且 **≥ 60%** 或逼近上限（**≥ 85%** / **≥ 3 次**）会在回复末尾按场景附一句「Pass On 提醒你」轻提示（4 套场景话术、带冷却不刷屏）；同时装有 **AGY Plus** 时自动退让，首轮高水位交由 AGY Plus 75%/90% 浮窗双按钮（「一键填入 `/compact`」+「用 Pass On 换新窗」）承接，仅在多次压缩后仍高位时再轻提醒，彻底零冲突；
  - 看到提醒后只需回复一句「好」即可直接执行交接并拉起新窗口。
- **主窗口自动继承同款模型与思考强度**：在 Antigravity 中自动拉起新对话时，精确读取原窗口最新使用的模型 ID 与思考强度（如 `gemini-4-neon-high`），确保接续主窗口无缝保持同款配置，同时不影响新窗口后续派发子 Agent 时按任务难度独立选型。
- **额度打满跨端原地救援（Live Rescue）**：即使事先没手动交接，当某个客户端额度耗尽或中断时，可直接从本地只读轨迹提炼最新现场，切到另一工具或新窗口秒接续。
- **0 Token 冷启动历史扫描 & 自动过期退场**：首次打开面板或点击「扫描本机交接」，纯本地扫描近期真实交接与活跃窗口并自动串成接力链，在面板里点「开新窗接着干」即可直接拉起续跑；同一条链写入新棒时，上一棒自动标记为过时退场，绝不拿旧进度当今天干。
- **防重踩死路清单 + 跨项目避坑卡 + 4 主题视觉面板**：内置阿波罗、薄荷、晴空与经典玻璃 4 套浅/深色自适应面板（含版本更新检查），与 **AGY Plus / Agent Finder / Agent Mark / Seen It** 视觉同源，一眼看清每一棒省下的上下文和规避的死路。

---

## 快速安装

要求：**Node.js >= 22.13**（使用内置 `node:sqlite`，零外部依赖，无需 `npm install`）。

```bash
git clone https://github.com/sptang2027/pass-on.git
cd pass-on

# 安装为 Antigravity 插件
node scripts/install-plugin.mjs

# 安装为 Codex 插件（同时安全合并 UserPromptSubmit 钩子）
node scripts/install-codex-plugin.mjs

# 单独在浏览器打开 Pass On 复古接力链面板
node src/cli.mjs --board
```

### Claude Code / Cursor（MCP 接入）

在客户端 MCP 配置中指向同一个本机入口即可共享同一份本地记忆库：

```json
{
  "mcpServers": {
    "pass-on": {
      "command": "node",
      "args": ["/path/to/pass-on/src/cli.mjs"]
    }
  }
}
```

### 本地验证

```bash
node --test --test-timeout=30000 tests/*.test.mjs
```

---

## 同系列独立工具（AGY 五件套闭环）

以下工具均为独立开源仓库，可按需单独安装，也能无缝组成 **监控 → 找 → 批注 → 记资料 → 换窗接力** 完整闭环：

| 工具 | 解决什么问题 |
| --- | --- |
| [**agy-plus**](https://github.com/sptang2027/agy-plus) | **Monitor（监控）** — Antigravity 额度与上下文双环监测、Google AI Studio API 花费/预算追踪与 75%/90% 浮窗（已内置 Pass On 换新窗联动按钮） |
| [**agent-finder**](https://github.com/sptang2027/agent-finder) | **Find（检索）** — 跨桌面端右侧鱼眼时间轴、压缩前完整历史找回与同项目跨对话全文秒搜 |
| [**agent-mark**](https://github.com/sptang2027/agent-mark) | **Mark（批注）** — 跨桌面端 AI 长文零遮挡划词、逐段与原生语音批注，直连 `agent-finder` |
| [**seen-it**](https://github.com/sptang2027/seen-it) | **Remember（记资料）** — 本地视频、链接、文档与参考图记忆库，防重读省 Token、视频缺口续看 |
| **pass-on**（当前仓库） | **Relay（换窗接力）** — 长对话一键热交接开新窗与跨项目工作记忆；本机同时装有 **Seen It** 时自动挂载资料指针，新窗口免重抓外部文档 |
| [**agy-zh**](https://github.com/sptang2027/agy-zh) | Antigravity 桌面版与 IDE 实时中英无损汉化（官方原生中文上线后归档） |
| [**agy-region-unblock**](https://github.com/sptang2027/agy-region-unblock) | 解除 Antigravity 地区限制（`403`/`400`）与免 TUN 智能代理分流 |

---

## 数据存储与隐私

所有数据 100% 留在本机 `~/.local/share/pass-on/`（可通过环境变量 `PASS_ON_HOME` 自定义），同时保存 SQLite 索引库与人类可读的 Markdown 交接单镜像，零云端上报。

## 许可证

[MIT](./LICENSE)
