# relay-eval (v1.5.0)

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Node >= 18](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org)
[![Live Production Monitor](https://img.shields.io/badge/Live_Monitor-api.star1age.cn%2Fstatus-2563eb.svg)](https://api.star1age.cn/status)

Zero-dependency multi-route **LLM API relay / proxy benchmark & anti-downgrade verification tool** supporting **Claude, GPT, and Gemini** across four native protocols:

- Anthropic Messages (`/v1/messages`)
- OpenAI Chat Completions (`/v1/chat/completions`)
- OpenAI Responses (`/v1/responses`)
- Google Gemini Native (`/v1beta/models/...:generateContent`)

**中文簡介**：零依賴多線路 AI API 中轉站評測與防降智驗真工具，支援 Claude / GPT / Gemini 三大家族與四種原生協議。重點實測「思考等級透傳、Prompt 快取命中與穩定性、SSE 串流首字延遲與空輸出、計費一致性與 Tool Calling」，內建命令列（CLI）與本機 Web UI，金鑰僅存於本機記憶體不落盤。

---

## Live Production Example / 公開實戰範例

We run automated 15-minute SSE heartbeats and daily deep verification probes (System Prompt retention, 3-shot prompt cache hit, reasoning effort ladder, and Tool Calling) on **[Wanyra API (`api.star1age.cn`)](https://api.star1age.cn)**:

- **Live Status & Verification Dashboard**: [https://api.star1age.cn/status](https://api.star1age.cn/status)
- **Public No-Auth Health JSON**: `https://api.star1age.cn/api/portal/public-api/model-health`
- **Public No-Auth Pricing Catalog JSON**: `https://api.star1age.cn/api/portal/public-api/catalog`

---

## Quick Start / 快速開始

Requires **Node.js ≥ 18** (`npm install` not required — zero external runtime dependencies).

### 1. Local Web UI（單站或多線路並排對照）

```bash
node src/server.mjs
# Open http://127.0.0.1:7331
```

- Compare up to **12 routes side-by-side** and designate any route as an **official baseline**
- Auto-selects the matching native protocol per model family when none are checked
- Generates a **priority recommendation table** and **cross-route same-origin detection**
- **Privacy by design**: API keys stay strictly in local Node process memory — never written to disk, never saved to `localStorage`, and never included in reports

### 2. CLI Mode（命令列批次評測）

```bash
# 1) Export keys via environment variables (never hardcode keys in config files)
export WANYRA_API_KEY="sk-..."

# 2) Dry-run to inspect the test plan without spending tokens
node src/cli.mjs --config configs/wanyra.example.json --dry-run

# 3) Quick single-route evaluation
node src/cli.mjs --config configs/wanyra.example.json --relay Wanyra-Claude --quick

# 4) Concurrent multi-route benchmark against an official baseline
node src/cli.mjs --config relays.config.example.json --quick --concurrency 3
```

Reports are written to `out/<timestamp>/REPORT.md` and `out/<timestamp>/result.json`.

---

## 8-Dimension Scoring Rubric / 八項評測維度（0–100，A ≥ 85）

Designed for modern closed-source reasoning models (never penalizes models that do not expose raw chain-of-thought text):

| Dimension / 測試維度 | Weight | What It Verifies / 驗證重點 |
|---|---|---|
| **Reasoning Effort & Budget**（思考等級與推理預算） | **30%** | Verifies monotonic scaling across `low / medium / high` effort (Claude `adaptive` + `output_config.effort` with `budget_tokens` fallback; GPT `reasoning_tokens`; Gemini `thoughtsTokenCount`) + invalid effort validation |
| **Prompt Cache Hit & Stability**（快取命中與穩定性） | **25%** | Fires repeated calls with a unique session tag + 4.3k-token prefix (1.5s spacing) to measure true cache hit rate, input token stability, and cache usage transparency |
| **SSE Streaming & Empty Output**（SSE 串流與空輸出） | **15%** | Measures real TTFT, detects silent HTTP 200 empty responses, verifies stream termination events and terminal `usage` chunks |
| **Billing Transparency & Consistency**（計費透明度與一致性） | **10%** | Uses non-thinking deterministic echo prompts to detect token inflation, verifies protocol usage fields and cross-protocol parity |
| **Tool Calling Passthrough**（Tool Calling 透傳） | **10%** | Round-1 tool trigger & valid JSON arguments, Round-2 `tool_result` round-trip, plus a no-tool control prompt |
| **Output Control & Truncation**（輸出控制與截斷） | 4% | Stop sequence handling, long-output truncation detection, `finish_reason` integrity |
| **Model Inventory & Availability**（模型清單與可用性） | 3% | Filters non-text models and samples within family to detect inflated listings or upstream error leaks |
| **Tier & Alias Differentiation**（模型分層與別名偵測） | 3% | Checks whether cheap / main / strong tiers in the same family actually differ instead of silently aliasing the same backend |

---

## Offline Self-Test / 本機零費用單元測試

All 6 mock scenarios (including Claude 5.5 adaptive thinking, GPT reasoning tokens, Gemini native `thoughtsTokenCount`, and malicious downgrade/cache-stripping relays) run completely offline at zero API cost:

```bash
npm test
# or: node --test test/mock-eval.test.mjs
```

---

## License

MIT © 2026 Star1Age / Wanyra
