# dsh-skill-router

[English](README.md) | **中文**

DeepSeek Harness 技能路由器：把长尾技能移出模型目录，但**不让它们变成找不到的坟场**。

## 它解决什么问题

DSH 会把每个「模型可调用」的技能以 `name + description` 一行注入每个会话——设计是对的（模型只挑它看得见的），但成本随技能数线性增长，而且没有任何总量预算。本机 2026-11-13 实测：

| 指标 | 数值 |
|---|---|
| 目录里模型可调用的技能 | **573** |
| 每次请求的目录字符 | **161,761**（≈ 43k token） |
| 1,557 个会话里真正被调用的 | **32 个（5.6%）** |
| 目录字符中付给「从未调用过的技能」的比例 | **94.2%** |

标准解法是给长尾技能加 `disable-model-invocation: true`。但这会带来两个副作用：

1. **模型彻底看不见它**——它不知道自己不知道什么，于是拿通用能力硬做；
2. **内置 `skill` 工具也加载不了它**——该工具要求 `modelInvocable`，会报 `not available for model invocation`。

本插件正好补这两个洞。

## 七个工具

| 工具 | 行为 |
|---|---|
| `search_skills(query, limit?)` | 检索已归档技能的索引，结果带上游来源（`owner/repo#ref @sha`）；内置中英别名表（`幻灯片`→`html-ppt`） |
| `load_skill(name, max_chars?)` | 按名字读任意技能正文，**不受 invocation 策略限制** |
| `rebuild_skill_index(include_catalog?)` | 扫本地技能根重建索引并归因来源，不依赖外部脚本 |
| `archive_skills(names, reason?)` | 加一行 flag 移出目录，写账本；幂等 |
| `restore_skills(names)` | 放回目录，**文件若被改过则拒绝**（不吞你的编辑） |
| `promote_skill(name, project_root?)` | 复制到 `<项目>/.dsh/skills/<name>`，只在该项目进目录；已存在拒绝，>2000 文件 / >50MB 拒绝 |
| `demote_skill(name, project_root?)` | 只删账本记录过的那份副本 |

`archive`/`restore` 成对，`promote`/`demote` 成对。**不删任何技能。**

## 安装

```sh
dsh plugin --profile <profile> add github:lion231226/dsh-skill-router
```

或走应用内：**设置 → 插件 → 从 GitHub 源安装**。DSH 桌面端的 profile 由应用管理，请用应用内的插件管理器安装。

## 快速上手

1. 先跑一次 `rebuild_skill_index`，让索引反映当前机器状态；
2. `archive_skills("html-ppt, card-xiaohongshu, gsap-core")` 把不用的挪出去；
3. 提相关需求时，模型看到目录里的 `skill-librarian`，会调 `search_skills` → `load_skill`；
4. 需要长期放回目录：`restore_skills("html-ppt")`。

**建议同时保留一个「地图技能」**：它的描述里写明「有索引存在」以及「哪些情况不该检索」（纯计算、常识问答、单文件小改）。没有这一句，模型没有理由相信自己漏看了什么。本插件的 `skill-librarian` 就是这条线索。

## 安全边界

- **不删除**：归档/恢复只加删一行 frontmatter；提升/撤销只复制或删除账本记录过的那份副本。
- **恢复前校验哈希**：归档后被改过的技能，恢复会报错而不是覆盖。
- **提升有上限**：单技能 2000 文件 / 50MB，目标已存在不覆盖。
- **不联网**：不抓取、不遥测、不读凭据。

## 测试

```sh
npm test
```

27 条断言：接线（mock ctx 下 7 个工具注册、必填参数归一、disposer 回收）、索引与账本逻辑（幂等、哈希校验、篡改拒绝、提升/撤销、上限、账本回填）、检索质量（对真实 448 条索引）。

## 兼容性

- 宿主：`dsh >= 0.2.0-rc.1`；Host-only 插件，无前端。
- 读 `~/.dsh/skills-INDEX.json`，缺失时降级读 `.md`。

## 许可

MIT
