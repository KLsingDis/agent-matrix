# Agent × 模型矩阵

同一件事，换不同的 Agent 和模型各跑一遍，把结果摆在一张表里。

修 Agent 接入时最费时间的问题不是「跑不跑」，而是「跑起来到底差在哪」：同一个任务，A 模型两次就收尾，B 模型跑到第三轮还在改同一句；有的 CLI 根本不报 Token，有的报的是会话累计。一张表比一句「能跑」有用得多。

## 怎么跑

```bash
# 只看计划，不真的调用模型
node scripts/agent-matrix.ts --dry

# 按 scripts/matrix.example.json 里的组合跑
npm run matrix

# 只跑某一个组合、换个清单、报告写到别处
node scripts/agent-matrix.ts --only opencode
node scripts/agent-matrix.ts --matrix my-matrix.json --out reports
```

每个组合都在**自己的临时目录里从零起一套中台**，互不影响；一个组合崩了不会拖累别的，也不碰你正在用的 `~/.agent-autoloop`。

## 清单长什么样

```json
{
  "timeoutSec": 180,
  "prompt": "……交给 Agent 的任务……",
  "cells": [
    { "use": "claude", "model": "claude-haiku-5-5", "label": "claude · haiku" },
    { "use": "codex", "effort": "low", "label": "codex · 默认模型" },
    {
      "use": "command",
      "label": "opencode · deepseek-v4-pro",
      "command": ["opencode", "run", "--auto", "-m", "deepseek/deepseek-v4-pro", "{prompt}"]
    }
  ]
}
```

- `use` 是插件名：内置有 `claude`、`codex`、`dsh`、`zcode`、`acp`，以及「什么都行」的 `command`。
- `model`、`effort` 原样传给插件，插件支持才生效（见 [插件文档](plugins.md)）。
- `command` 只给 `command` 插件用，`{prompt}`、`{model}`、`{cwd}` 会被替换；想比两个模型又不想为每个模型写插件时就用它。
- `program` 可以指定可执行文件路径，适合装在非默认位置的 CLI。

## 表里有什么

| 列           | 意思                                                                     |
| ------------ | ------------------------------------------------------------------------ |
| 结果         | 走完「提问 → 拍板 → 收尾」才算通过；失败会带上最后一段原因               |
| 进程数       | 起了几次 Agent 进程（三轮上限内）                                        |
| 轮数         | 中台真的派了几轮                                                         |
| 会话续接     | 第二轮是否接回原会话；`—` 表示这个插件根本不报会话（`command` 就是这样） |
| 耗时         | 从发事件到收尾                                                           |
| Token(入/出) | 插件报了多少；`—` 表示没报                                               |

报告写在 `--out` 指定的目录（默认当前目录）下的 `agent-matrix.md` 与 `agent-matrix.csv`。

## 实测记录（2026-11-28，Windows 11 / Node 24.14）

| 组合                                    | 结果                 | 备注                                                  |
| --------------------------------------- | -------------------- | ----------------------------------------------------- |
| opencode · deepseek-v4-pro（`command`） | 通过，16s / 2 次进程 | 通用 `command` 插件不报会话与 Token                   |
| kimi（`command`，`-p`）                 | 失败：180s 没跑完    | `-p` 与 `--auto`/`-y` 互斥，prompt 模式下会卡在等许可 |
| dsh（内置插件 + `dsh.cmd`）             | 失败：找不到 dsh     | 需在 PATH 上有 dsh，或让 `check` 认识 `program`       |

把这几行留着，是因为它们说明这张表能报出真实差异；补上对应环境后重跑即可变绿。

## 想加一个 Agent

在 `plugins/<名字>/agent.ts` 里实现 `command` 与 `read` 就能进矩阵，不需要改内核。`command` 插件是最省事的入口：能接收提示词、把最后一条消息打到 stdout 的命令行工具都能比。
