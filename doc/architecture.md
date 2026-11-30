# 架構說明（v2，2026-10-24）

給想了解程式怎麼組成的人看：有哪些部分、跑在哪裡、資料存在哪裡、彼此怎麼關聯。設計的理由在規格（`running-coach-spec2_0.md`）與 KI 紀錄；這份只講「現在長什麼樣子」。程式有大改時請一起更新這份。

## 一句話

所有教練的邏輯都在一個 TypeScript 核心套件（`packages/core`）裡；網頁版和 Discord bot 只是兩個不同的「外殼」，各自提供資料庫與介面，呼叫同一個核心。資料留在使用者自己的裝置上，只有要問 AI 時才把需要的內容送給使用者選的 AI 服務。

## 全貌

```mermaid
flowchart LR
  subgraph phone["使用者的手機或電腦（瀏覽器）"]
    web["網頁版 apps/web<br/>React + Vite"]
    core1["核心 packages/core"]
    db1[("SQLite（sqlite-wasm）<br/>存在瀏覽器的 OPFS")]
    ls[("localStorage<br/>設定、API key、天氣城市")]
    web --> core1 --> db1
    web --> ls
  end
  subgraph vm["VM（Docker）"]
    bot["Discord bot apps/discord"]
    core2["核心 packages/core"]
    db2[("SQLite（better-sqlite3）<br/>data/coach.db")]
    bot --> core2 --> db2
  end
  subgraph cf["Cloudflare（正式環境）"]
    pages["Pages：網頁版的檔案<br/>app.zone2mate.com"]
    sync["Workers：同步服務 apps/sync"]
    d1[("D1：加密後的同步資料")]
    sync --> d1
    proxy["Workers：免費試用的代理 apps/proxy"]
    d1p[("D1：邀請碼與憑證的雜湊、<br/>每天的次數、每月的用量")]
    proxy --> d1p
  end
  llm["AI 服務<br/>Anthropic、OpenAI、Gemini 或相容服務"]
  icu["Intervals.icu<br/>跑步與恢復資料（選用：沒有手錶的人手動記）"]
  meteo["Open-Meteo<br/>天氣"]
  discord["Discord"]
  pages -. 下載網頁 .-> web
  core1 --> llm
  core1 -- 選了免費試用時 --> proxy
  proxy -- 作者的 API key --> llm
  core1 --> icu
  core1 --> meteo
  core1 -- 加密後才送出 --> sync
  core2 --> llm
  core2 --> icu
  core2 --> meteo
  bot <--> discord
```

- 網頁版是純前端：從 Cloudflare Pages 下載後，直接在瀏覽器裡跑核心與資料庫，瀏覽器自己去連 AI 服務、Intervals.icu、Open-Meteo。我們沒有一台「存使用者資料的伺服器」。
- 多裝置同步服務只存加密後的內容，伺服器看不到明文（12.10）。
- Discord bot 是另一份獨立的資料，和網頁版不同步。
- 免費試用（邀請碼，規格 12.39，功能開關 `trial`）：選了的人，對話經過 `apps/proxy`（Cloudflare Worker）用作者的 Anthropic key 轉送；代理不存對話的內容，只存邀請碼與憑證的雜湊、帳號代號、每天的次數、每月的用量。沒選的人不經過它。
- 另外有一套 staging（`staging.zone2mate.com`）：另一個 Pages 專案、另一個 Worker 與 D1，和正式環境的網頁、同步資料完全分開，`v2` 推上去就自動更新（見下面的「部署與 CI」）。

## Repo 的組成

| 目錄 | 內容 | 程式行數（約） |
|---|---|---|
| `packages/core` | 核心：教練、對話與工具、資料庫、同步、課表、賽事、天氣……所有規則 | 10,500 |
| `packages/sqlite-node` | 給 Node 用的資料庫驅動（better-sqlite3），Discord bot、測試、模擬服務用 | 30 |
| `apps/web` | 網頁版：React 介面、瀏覽器的資料庫驅動（sqlite-wasm 跑在 Web Worker） | 6,200 |
| `apps/discord` | Discord bot：讀 `.env`、把 Discord 的訊息與指令接到核心 | 300 |
| `apps/sync` | 多裝置同步服務：Cloudflare Worker + D1（本機開發用 Node 版） | 500 |
| `apps/ios` | iOS App 的試做（規格 12.49）：Capacitor 把 `apps/web` 的建置包成 App，加上試做用的 Apple 健康外掛與測試頁；建置在使用者的 Mac（`apps/ios/README.md`） | 400 |
| `apps/proxy` | 免費試用的代理：邀請碼、每天的則數、每人與合計的每月預算、固定的模型；Cloudflare Worker + D1（本機開發用 Node 版） | 1,100 |
| `tools/` | 模擬上游（`mock-upstream.ts`，本機開發與實測用）、網頁實測腳本（`e2e/`）、各種本機用的小工具（共用的讀 zip 與 FIT 在 `lib/fit.ts`）、模型對照＋高風險問題的測試（`model-eval.ts` 與 `model-eval/`：假的選手資料＋核心的教練，只連 AI，規格 12.43） | |
| `doc/` | 規格、KI 紀錄、這份架構說明 | |
| `src/` | v1 的 Python 版，觀察期結束後移除 | |

## 用到的技術

| 用途 | 技術 |
|---|---|
| 語言 | TypeScript（全部），npm workspaces 管多個套件 |
| 網頁介面 | React 19、Vite（建置）、react-markdown（顯示教練的 Markdown） |
| 資料庫 | SQLite：瀏覽器用官方的 sqlite-wasm（存在 OPFS），Node 用 better-sqlite3；兩邊共用同一份 SQL 與 schema |
| AI | 自己寫的轉接層（`packages/core/src/llm`）：Anthropic 用官方 SDK，其他走 OpenAI 相容的 Chat Completions |
| Discord | discord.js |
| 同步服務 | Cloudflare Workers + D1（SQLite） |
| 部署 | GitHub Actions：網頁版 → Cloudflare Pages；同步服務 → Cloudflare Workers；Discord bot → 建 Docker 映像放到 GHCR，再到 VM 上更新 |
| 測試 | Vitest（單元測試）、Playwright（網頁實測，接模擬上游） |

## 核心（packages/core）怎麼分

```mermaid
flowchart TB
  coach["coach.ts<br/>Coach：外殼唯一要用的入口"]
  subgraph talk["對話"]
    context["context.ts<br/>組系統提示（不常變的在前）與對話（五層）"]
    tools["tools.ts<br/>教練能用的工具與執行"]
    llm["llm/<br/>各家 AI 的轉接、價格"]
    summarizer["summarizer.ts<br/>舊對話整理成摘要"]
    guide["app-guide/<br/>使用說明"]
  end
  subgraph domain["訓練的規則"]
    tv["training-values.ts / sports.ts / coaching-method.ts<br/>配速、心率區間、VDOT；各運動的區間；跑步與單車的教練方法"]
    plan["plan.ts / planning.ts / plan-match.ts / plan-timeline.ts / plan-history.ts / allocation.ts<br/>課表、檢查器、和實際紀錄對照、課表頁的時間軸、之前的週與最近 4 週的摘要、多運動的每週額度"]
    races["races.ts<br/>賽事的規則"]
    recovery["recovery.ts / injuries.ts / red-flags.ts<br/>恢復狀況的判讀、傷病紀錄、就醫提示的字詞"]
    feed["feed.ts<br/>教練動態"]
    history["history.ts<br/>紀錄頁與累積"]
    weather["weather.ts、race-weather.ts<br/>天氣、比賽日的天氣"]
  end
  subgraph data["資料"]
    db["db.ts<br/>schema、migration、所有 SQL"]
    acts["activities.ts / load.ts<br/>不分來源的紀錄、來源原始資料的轉換；負荷與體能疲勞"]
    sync["sync.ts / history-import.ts / dedupe.ts<br/>從 Intervals.icu 同步、匯入、去重"]
    ds["device-sync/<br/>多裝置同步：加密、配對、合併"]
    icu["intervals.ts<br/>Intervals.icu 的 API"]
  end
  coach --> talk
  coach --> domain
  coach --> data
  tools --> domain
  tools --> db
  domain --> db
```

- **Coach** 是外殼唯一要用的入口：`chat()`、`sync()`、`reportRun()`、`feed()`、`activePlan()`、賽事的操作等。網頁版與 Discord 不直接碰規則。
- **規則寫在程式，不交給 AI 判斷**：課表的檢查、配速換算、恢復狀況的判讀、賽事能不能改、教練動態要提醒什麼、傷病時不能排的課、要不要出現就醫提示（`red-flags.ts` 比對選手寫的字），都是固定、可測試的程式。AI 負責聊天、解釋、在規則允許的範圍內排課。
- **教練能做的事都是「工具」**（`tools.ts`）：例如查最近的訓練、存課表、記錄比賽成績。教練說要做某件事，就是呼叫工具；工具裡再套用和網頁按鈕一樣的規則，所以選手和教練能做的事一致。
- **寫課表的工具開 strict**（規格 12.31 第 2 點）：`save_training_plan` 與 `edit_planned_session` 的 schema 寫完整（步驟與重複組放在 `$defs`），Claude 送 `strict: true`，模型的輸入一定符合格式；程式照樣用 `parseSessions` 驗證（strict 管不到的規則，例如距離或時間至少一個、重複 1–30 次）。strict 在一次請求裡有上限（20 個工具、選填參數合計 24 個、聯集 16 個），所以只開這兩個；API 不接受時轉接層拿掉 strict 再送一次。OpenAI 相容的供應商不送 strict，`$ref` 展開、拿掉 `additionalProperties`。

### 一則對話怎麼跑

```mermaid
sequenceDiagram
  participant U as 選手
  participant W as 網頁版
  participant C as Coach
  participant DB as 資料庫
  participant AI as AI 服務
  U->>W: 送出訊息
  W->>C: chat(訊息)
  C->>DB: 存下這則訊息
  C->>C: 需要時更新恢復資料、天氣
  C->>DB: 讀選手資料、賽事、記住的事、摘要、最近的對話
  C->>AI: 系統提示 + 對話 + 工具清單
  loop 教練要用工具時（最多幾輪）
    AI-->>C: 呼叫工具（例：查最近 14 天的訓練）
    C->>DB: 執行工具
    C->>AI: 工具的結果
  end
  AI-->>C: 回覆（串流）
  C->>DB: 存下回覆與依據
  C-->>W: 回覆、用量、參考了哪些資料
  C->>C: 對話太長時在背景整理成摘要
```

**Prompt Caching**（規格 12.23 第 2 點）：API 沒有狀態，工具迴圈的每一輪都要重送整段請求（工具清單 → 系統提示 → 對話），快取讓重複的開頭只收約一成。

- 系統提示分成兩段（`context.ts` 的 `buildSystemParts`）：不常變的在前（角色、教練方法、工具與回覆的規則，只依設定、功能開關與選手練的運動決定），每天或每次會變的在後（今天日期、選手資料、記住的事、賽事與距今天數、身體狀況、手錶資料、天氣）。
- Claude（`llm/anthropic.ts`）：不常變的那段結尾放明確的快取斷點（工具清單在它前面，一起快取），請求上另外加 `cache_control`（自動快取，斷點跟著對話與工具迴圈往後移）。TTL 是預設的 5 分鐘。單次生成（跑後摘要、整理對話）不加。
- OpenRouter 上的 Claude（`llm/openai-compatible.ts`，網址是 openrouter.ai、模型是 `anthropic/…`）：系統訊息分成兩個內容區塊，同樣的斷點與請求上的 `cache_control`；用量讀 `cache_write_tokens`。OpenAI、Gemini 自動快取，不帶標記。
- 會讓快取失效的：工具清單（同一個設定下內容與順序固定）、不常變的那段（不放日期、時間、選手資料），有單元測試檢查（`packages/core/test/prompt-cache.test.ts`）。工具的結果在同一則回覆的每一輪都要重送，所以盡量精簡（例：`get_recent_workouts` 7 天以前的 AI 摘要只帶結論）。
- 頁尾分開顯示快取的讀與寫，金額依各自的單價算（`llm/pricing.ts`）。模擬上游也依快取標記回傳快取的用量（E2E `verify-cache`）。

## 資料：存在哪裡

| 資料 | 存在哪裡 | 會同步到其他裝置嗎 |
|---|---|---|
| 對話、選手資料、賽事、課表、跑步紀錄、恢復資料、記住的事…… | 資料庫（SQLite，瀏覽器的 OPFS） | 只有 App 裡才有的部分會（見下面） |
| API key、AI 的設定、Intervals.icu 的 key 或登入的 token（規格 12.37）、時區、天氣的城市 | 瀏覽器的 localStorage（可以用密碼鎖加密 API key 與 token）；每樣 key 在這台的同步狀態在 `running-coach.secret-stamps.v1`（只有時間與旗標） | 設定本身不會；API key 與 Intervals.icu 的連線在開同步、勾了「帶到其他裝置」（預設不勾）時另外同步（下一列） |
| 跟著同步的 API key 與 Intervals.icu 的連線（規格 12.47） | 資料庫的 `synced_secrets`（名稱 `llm`／`intervals`、用同步金鑰再加密一次的內容、那台改的時間；`share` 是這個同步空間要不要帶，on／off） | 會（`sk:llm`、`sk:intervals`、`sk:share`）；新的裝置同步後套進自己的設定（密碼鎖開著時用那台的密碼加密後才存） |
| 教練動態「知道了」、收起等小狀態、確認過的使用須知版本、還沒收起的就醫提示 | localStorage | 不會 |
| 從 Intervals.icu 來的跑步、恢復資料、其他運動 | 資料庫 | 不會：每台自己去 Intervals.icu 抓 |
| 手動記的跑步（沒有手錶也能用，規格 12.36） | 資料庫 | 會（整筆，`mw:`） |
| 回報沒有紀錄的課時記的活動（規格 12.48）：跑步在 `workouts`、其他運動在 `other_activities`（`manual:`） | 資料庫 | 會（整筆，`ma:`） |
| 匯入的活動檔（FIT、GPX、TCX、zip，規格 12.40）：只存摘要，檔案本身不存、不上傳 | 資料庫 | 會（跑步 `fw:`、其他運動 `fo:`，整筆的摘要） |
| 多裝置同步的雲端副本 | Cloudflare D1，加密後的內容 | 這就是同步本身 |
| 免費試用的憑證（規格 12.39） | localStorage 的設定（`proxy.token`，密碼鎖開著時加密；`proxy.account` 是帳號代號） | 不會：每台一個自己的憑證 |
| 免費試用帳號的復原密鑰（規格 12.44 第 1 步） | 資料庫的 `trial_accounts`（代理的網址、帳號、用同步金鑰再加密一次的密鑰） | 會（`ta:帳號`）；新的裝置用它向代理換自己的憑證 |
| 免費試用的帳號與用量 | 代理的 D1，以帳號為中心：`accounts`（代號、狀態、預算）、`account_tokens`（每台裝置一個憑證：雜湊、粗略的裝置名稱、加入與最後使用的時間、可以單獨撤銷）、`identities`（怎麼建立或登入：這次只有 invite，subject 存雜湊；之後的 Google／Apple 登入加在同一個帳號上）、`link_codes`（在另一台使用的連結碼的雜湊，10 分鐘、用一次）、`accounts.recovery_hash`（帳號的復原密鑰的雜湊，規格 12.44）、`invites`（邀請碼的雜湊、批次名稱、到期日、用過沒）、`daily_usage`（每天的對話／自動分析／壓縮／工具迴圈接續的次數，留 90 天）、`rate_limits`（每個帳號、每個來源 IP 的雜湊每分鐘的次數，時間窗過了就刪，規格 12.39）、`usage`（每月的 token 與金額，留 13 個月）、`totals`（所有帳號每月合計，用來擋總預算）、`human_pass_counts`（每個帳號每月要了幾張通行證：建立空間、配對各一欄，沒有時間或內容，刪帳號時一起刪，規格 12.49）、`human_pass_totals`（整個代理每月的張數）；沒有對話的內容、email、名字或 IP | — |
| 設定精靈走到哪一步（規格 12.35 的 A，功能開關 `onboarding`） | localStorage（`running-coach.wizard.v1`） | 不會 |
| 測試模式（規格 6.1、9.4） | 另一個資料庫檔（OPFS 的 `/coach-test.db`）；設定與上面那些小狀態也是自己一份（localStorage 的 `running-coach.test.` 開頭，`apps/web/src/storage-scope.ts`），第一次進測試模式時從正常模式複製（密碼鎖的密文照原樣），之後各改各的 | 不會：測試模式不同步 |
| 「先看看」的範例（規格 12.35 的 B） | 記憶體裡的另一個資料庫（worker 的 `:memory:`），範例的狀態在 sessionStorage | 不會；不碰真的資料庫，離開就清掉 |

App 打開時呼叫 `navigator.storage.persist()`，要求瀏覽器不要在空間不足或閒置時自動清掉這些資料；設定頁的「資料」顯示瀏覽器有沒有答應（`apps/web/src/update-check.ts`，規格 12.18）。

OPFS 的資料庫同時只能一個分頁打開（KI-046）。`apps/web/src/tab-lock.ts` 用 Web Locks（鎖的名稱 `zone2mate-db`）記哪個分頁在用：拿到鎖才打開 App（`views/TabGate.tsx`）；拿不到時顯示「已經在另一個分頁開著」。按「在這裡使用」時先排進鎖的佇列，再用 BroadcastChannel（`zone2mate-tabs`）請正在用的分頁交出來；那個分頁先收起 App、關掉資料庫並放開 OPFS 的檔案（worker 的 `close`：`db.close()` 與 `pauseVfs()`，`db/driver.ts` 的 `closeBrowserDb`），才放開鎖，所以不會兩邊同時寫。被接手的分頁按「在這裡繼續」時重新載入並直接接手。瀏覽器沒有這兩個 API 時照舊直接打開；真的沒有 OPFS（例如無痕視窗）才退回記憶體資料庫。

用 Intervals.icu 登入（規格 12.37，OAuth）：網頁帶著 client_id、回呼網址（網站的根目錄）與只有讀的權限到 Intervals.icu 同意；回來時 `main.tsx` 在任何請求之前讀走網址上的 code 並清掉（`apps/web/src/intervals-login.ts`）；code 送到同步服務的 `POST /v1/intervals/token`（`apps/sync/src/intervals-token.ts`：帶上 Worker 的 secret `INTERVALS_CLIENT_SECRET` 向 Intervals.icu 換 token，只轉送、不存、不碰 D1），token 存進這台的設定；之後 `IntervalsClient` 用 Bearer 直接讀。沒有設定 client_id 時按鈕不出現。

新的使用者第一次打開時（`onboarding` 開著）先走設定精靈（`apps/web/src/wizard.ts` 判斷誰是新的使用者、記進度；畫面在 `views/Wizard.tsx`，整頁取代平常的分頁）。貼上 AI 的 key 時用核心的 `checkLlmKey`（`llm/check.ts`）打一次最小的請求再存。「先看看」（`apps/web/src/demo.ts`）打開時換成記憶體裡的資料庫、預設的設定（沒有 key、沒有同步）、假的活動來源與不會送出請求的 AI 替身，由核心的 `seedDemo`（`demo.ts`）寫進範例；不走分頁的鎖與密碼鎖。

免費試用（規格 12.39）：設定或精靈貼上邀請碼 → `POST {代理}/v1/redeem`（`apps/web/src/trial.ts`）→ 代理把邀請碼標成用過、建帳號（`identities` 記 invite）、發這台的憑證（`account_tokens`，只回一次）→ 存進這台的設定（`llmMode: "proxy"`）。另一台：已登入的那台 `POST /v1/link-codes` 拿連結碼，另一台 `POST /v1/link` 換到自己的憑證（同一個帳號、同一份額度）；`GET /v1/devices` 列出、`DELETE /v1/devices/:id` 撤銷某一台；刪除帳號時撤銷所有憑證。開著多裝置同步時（規格 12.44 第 1 步，`apps/web/src/trial-sync.ts`、`use-trial-sync.ts`）：用著試用的裝置 `POST /v1/recovery-secret`（憑證）拿一把帳號的復原密鑰（32 bytes 隨機，代理只存雜湊在 `accounts.recovery_hash`，只回一次；再要一次就換新、舊的作廢），用同步金鑰再加密一次存成同步的 `ta:帳號`；新的裝置同步拿到後 `POST /v1/recover {account, secret}` 換到自己的憑證（和兌換、連結碼共用每個 IP 的頻率限制；錯了一律回「不對」，帳號暫停時拒絕）。這台沒有設定 AI 時自動取回，用自己的 API key 的、或自己按過「移除這台」的要在設定裡按；記錄的代理網址和這個建置的不同時不取回。同步換金鑰（移除某台）後，換金鑰的那台用憑證（或沒有憑證時用換之前的那一把）換一把新的復原密鑰、用新的同步金鑰加密，被移除的那台知道的舊的就不能用；刪除試用帳號時刪掉 `ta:`。代理不知道同步空間，同步服務只看到密文。之後 `AnthropicProvider` 的 baseURL 指向代理、帶 `x-coach-meter`（`chat`／`auto`／`compress`，核心的 `Llm` 依用途給：主對話 chat、跑後與騎車的摘要 auto、壓縮 compress、從其他 AI 帶入 chat）。代理（`apps/proxy/src/handler.ts`）換成政策的模型與思考強度（預設 Haiku、`output_config.effort` 固定 low、不送 `thinking`，和模型對照的 haiku-low 一樣；政策可以改回 thinking disabled；輸出夾到上限），先檢查總預算與這個帳號的每月預算，再看次數：chat 只在最後一則是選手的文字（不是只有 tool_result）時算一則，所以工具迴圈不重複算；加一與比較在同一個 SQL 敘述裡，上游回錯誤時退回。計費先預扣、後結算：送出前用帶條件的單一 SQL 敘述把這次最多可能的花費（輸出照 `max_tokens`、輸入照請求的位元組數）加進帳號與合計，還沒到上限才加得上；拿到上游最後的用量再改成實際的，沒拿到就結束的維持預扣的輸出，上游回錯誤時退回。用完時回 403 與 `error.type`（`daily_limit`、`daily_auto_limit`、`account_budget`、`beta_budget`）和恢復的時間；對話頁用 `GET /v1/usage` 顯示「今天還剩 N 則」、用完時換掉輸入框。每天與每月照台灣時間（UTC+8）。管理端點（`/admin/*`，`ADMIN_TOKEN`）由作者在本機用 `tools/proxy-admin.ts` 產生邀請碼、看用量、停用帳號；Worker 每天的 cron 刪掉過了保存期限的紀錄。

使用須知與隱私說明是建置時輸出的靜態頁（`/terms`、`/privacy`，給從外面打開的人）；App 裡的連結攔下來在面板打開，內容是同一份頁面的 `<main>`（`vite.config.ts` 的 `virtual:legal-pages`、`apps/web/privacy/in-app.ts`），不開新分頁。

## 資料庫的 schema（目前是第 20 版）

所有表都在 `packages/core/src/db.ts`：開頭的 `SCHEMA` 建表，`init()` 裡的 migration 依版本補欄位（舊資料庫打開時自動升級）。日期一律是使用者時區的 `YYYY-MM-DD`，時間是 ISO 字串。

```mermaid
erDiagram
  workouts ||--o{ workout_summaries : "AI 分析（取最新一筆）"
  workouts ||--o{ workouts : "duplicate_of：重複的那筆指向保留的"
  workouts ||--o{ workout_distinct : "a、b：選手說不是同一趟"
  training_plans ||--o{ planned_sessions : "plan_id：一週的每一堂課"
  races }o--o| workouts : "result_activity = intervals_id：比賽當天那趟"
  conversations ||--o| summaries : "covers_up_to_id：摘要整理到哪一則"
  conversations ||--o| conversations : "reply_to：回覆哪一則（存摘錄）"
  pending_subjective }o--o| workouts : "同步時依日期配對"
  workouts }o--o| planned_sessions : "session_id = sync_id：回報那堂課時手動記的跑步"
  other_activities }o--o| planned_sessions : "session_id = sync_id：回報那堂課時手動記的其他運動"
  activity_feedback |o--o| other_activities : "intervals_id：騎車等的體感"
  activity_summaries |o--o| other_activities : "intervals_id：騎後分析"
  races }o--o| other_activities : "result_activity = intervals_id：單車賽事當天那趟"
  daily_checkins }o--o| wellness : "同一天：選手自評與手錶數據"
```

（`planned_sessions` 和實際跑步、騎車的對應不存在資料庫裡，每次依日期與內容重新比對算出來。過去的週也一樣：課表頁的「之前的週」與教練系統提示裡的【最近 4 週照課表的情形】由 `plan-history.ts` 拿每週最新的一份課表〔已停用的也算〕重新比對，規格 12.34。）

**選手與目標**
- `athlete_profile`：選手資料，key-value（例：`goal_long_term`、`pb_10k`、`injuries`、`pref_*` 訓練偏好、`region`）；多運動的共通設定與騎車的卡也是 `pref_*`（`pref_sports`、`pref_primary_sport`、`pref_days_per_week`、`pref_intensity_ride`、`pref_ride_hours` 等，跑步的卡沿用原本的鍵）。
- `races`：賽事。名稱、日期、距離、目標、已確認或考慮中；結局 `outcome`（完賽、沒有完賽、沒有出賽）、`outcome_reason`、個人成績 `result_time`、大會成績 `gun_time`、`result_source`、連到比賽當天跑步的 `result_activity`；`cancelled` 留給 v1 相容；賽事的運動 `sport`（`ride` 是單車的賽事，跑步是 NULL；schema 13，多運動）；比賽地點 `place_label`、`place_lat`、`place_lon`（只用來查比賽日的天氣，座標四捨五入到 0.1°，不給教練看）與起跑時間 `start_time`（schema 15，規格 12.31）。
- `memories`：記住的事（選手記的或教練記的）。
- `injuries`：傷病紀錄（schema 17，規格 12.33）：部位 `area`、哪一側 `side`、開始日期、狀態（進行中、好轉中、好了）、會痛的運動 `sports`（逗號分隔，空的是不知道、當成全部）、紅旗 `red_flag`、備註，疼痛的分數 `scores`（JSON：`[{date, score, when}]`，同一天同一個時間點蓋掉舊的）。教練用 `record_injury`、`update_injury` 寫，選手在「選手 → 身體」改；檢查器依它擋課（`plan.ts` 的 `injuryWarnings`：會痛的運動在疼痛超過 3/10 或超過 3 天沒有分數時，強度課與長課不能存；有紅旗時所有課都不能存），已經排好的課算出「先不要做」（`planning.ts` 的 `injuryHolds`）。

**訓練紀錄**
- `workouts`：每一趟跑步。客觀數據（距離、時間、心率、配速、爬升、負荷）、選手的體感與感受、原始資料 `raw_json`；`intervals_id` 是跨裝置共通的 id；`duplicate_of` 標記重複的那筆（多個裝置上傳同一趟），`removed_at` 標記 Intervals.icu 上已刪除的。手動新增的（`source` 是 `manual`，規格 12.36「沒有手錶也能用」）沒有 `intervals_id` 與 `raw_json`（所以沒有開始時間，不會自動合併；同一天距離與時間相近的由教練動態問），改用 `sync_id` 當跨裝置的 id、`updated_at` 是修改時間（schema 19）；可以整筆改與刪（`Db.addManualWorkout`、`updateManualWorkout`、`deleteManualWorkout`，`Coach` 的同名方法先檢查欄位、存了用跑後摘要的模型產生分析）。
- `workout_summaries`：教練對每一趟的分析，同一趟可能有多次（補填體感後重新分析），讀的時候取最新的。
- `workout_distinct`：選手說「不是同一趟」的兩筆，之後不再提醒或合併。
- `pending_subjective`：手錶還沒上傳時先暫存的跑後感受，同步時依日期合併進 `workouts`。
- 沒有紀錄的課的回報（schema 22，規格 12.48，`manual-activities.ts`）：選手回報手錶沒記到的課時，「做了什麼」存成一筆手動的活動，帶那堂課的 `sync_id`（`session_id`）與做到多少（`completion`：`done`／`partial`／`changed`）。跑步存進 `workouts`（`source` 是 `manual`、有 `sync_id` 與 `session_id`，距離可以沒有），其他運動存進 `other_activities`（`intervals_id` 是 `manual:`＋sync_id、`updated_at`），體感與備註在 `activity_feedback`（和其他運動的回報同一處）。課上照舊記 `done_at`。比對（`matchWeek`）先找連到那堂課的紀錄、以選手說的做到多少為準；紀錄頁、累積、負荷（沒有心率時用時間 × 體感）、教練讀紀錄都經過原本的查詢。和裝置的同一趟：其他運動同一天、同一種運動的一筆就只留裝置的（`coverManualOthers`，只在讀取時合併、體感與回報的課帶過去）；跑步照手動跑步的規則由教練動態問。Intervals.icu 的「來源已刪除」不動 `manual:`。
- 匯入的活動檔（規格 12.40「讀 FIT 檔」）：跑步存進 `workouts`（`source` 是 `file`，`sync_id` 是「運動＋開始時間到分鐘」的雜湊，同一個檔再匯或兩台各匯一次都是同一個），其他運動存進 `other_activities`（`intervals_id` 是 `file:`＋同一個雜湊）。`raw_json` 用和 Intervals.icu 一樣的欄位名稱（`source: "FILE"`、開始時間、經過與移動時間、距離、心率、爬升、`device_name`、分圈；知道心率區間時算好的 `icu_hr_zone_times` 與 `hr_zones_source`），只有摘要、沒有每秒的資料。和 Intervals.icu 的同一趟：跑步照原本的時間重疊規則合併（`Db.importFileActivity`）；其他運動匯入時有就不存，之後同步進來的同一趟刪掉檔案那筆、體感與分析搬過去（`dropCoveredFileOthers`）。Intervals.icu 的「來源已刪除」不動匯入的。
- `other_activities`：跑步以外的運動（騎車、游泳、肌力），不算跑量；同步時整批更新、跟著來源的刪除（匯入的檔案 `file:` 除外）。多運動開著時，騎車也是一級的運動：配對單車的課、紀錄頁的騎車卡片、單車的檢查器規則都讀它。
- `activity_feedback`：騎車等其他運動的體感與感受（運動回報，schema 13）。`other_activities` 每次同步整批更新，回報另外存才不會被蓋掉；用 `intervals_id` 對應，那趟還沒同步到這台也先存著。
- `activity_summaries`：騎車的 AI 分析（騎後分析，schema 16，規格 12.31）。和體感一樣另外存、用 `intervals_id` 對應；用跑後摘要的模型，存了騎車的體感（回報、補填、教練的 `save_activity_feedback`）或按「請教練分析」時產生（`ride-analysis.ts`）。
- **不分來源的紀錄**（`activities.ts`，規格 12.37「不分來源的核心」）：跑步（`workouts`）與其他運動（`other_activities`，含 `activity_feedback`、`activity_summaries`）在 `Db.getActivities(days, { sports })` 合成同一個格式 `ActivityRecord`（運動、來源 `intervals`／`manual`／`file`／`strava`／`fake`／`import`、日期、時間、距離、心率、配速、體感、分析）。來源的原始資料 `raw_json` 只在 `detailsOf` 裡解讀，轉成 `SourceDetails`（開始時間、經過時間、心率區間的時間與閾值心率、Intervals.icu 算好的負荷與體能疲勞、功率、氣溫）；去重、強度分配、比對課表、騎車的數字、天氣、比賽成績都讀 `SourceDetails`，不自己 parse。資料表這一版不變：搬成一張表的時機與步驟見規格 12.37 的「實作」。之後加一個來源（Apple 健康）只要寫一個轉換；FIT／GPX／TCX 檔就是這樣加的（`activity-files/`：`fit.ts`、`gpx.ts` 解析，`zip.ts` 隨機讀大 zip，`scan.ts` 掃一批檔，`convert.ts` 轉成紀錄，`import.ts` 存與說明；只用標準的 JavaScript，瀏覽器與 Node 都能跑）。
- **負荷與體能疲勞**（`load.ts`，規格 12.37）：每一趟的負荷有 Intervals.icu 算好的就用，沒有時依心率（hrSS）、配速（rTSS，只有跑步）或體感估，都是 TSS 的尺度；體能（42 天）與疲勞（7 天）是每天負荷合計的指數平均，有 Intervals.icu 的值時照舊用它的。估負荷的依據（各運動量到的最大心率與閾值心率、靜止心率、閾值配速）由 `training-values.ts` 的 `loadContextOf` 組好，放在 `TrainingValues.loadContext`，紀錄卡片與檢查器用同一份。都是算出來的，不存進資料庫。
- `wellness`：手錶的恢復資料（靜息心率、HRV、睡眠），一天一筆。
- `daily_checkins`：選手每天的自評（精神、痠痛、睡眠，1–5 分）。
- `source_snapshots`：同步時存的 Intervals.icu 設定與最佳配速曲線，算訓練數值用：`run_settings`（跑步的閾值心率、區間）、`sport_settings`（各運動的設定：騎車的閾值心率、心率區間、FTP、功率區間等，只留閾值與區間，規格 12.24）、`pace_curve`；`activity_coverage`（這台從 Intervals.icu 抓過哪些日期的跑步與其他運動，同步、匯入完整歷史、之前的週的補抓後加上；之前的週判斷「這台沒有這段時間的紀錄」，規格 12.34）；`activity_fetch`（這台上次抓紀錄的時間與最近一次的錯誤，自動抓的間隔與設定的訓練紀錄用，規格 12.34）；`activity_fetch`（這台上次抓紀錄的時間與最近一次的錯誤，自動抓的間隔與設定的訓練紀錄用，規格 12.34）；另有 `unavailable_activities`（最近 14 天拿不到內容的活動〔空殼〕的 id、日期與原本的來源，看板提示用，KI-048）。

**課表**
- `training_plans`：一週一份。舊的文字課表只有 `content`；結構化的課表另有 `week_start`、`style`（固定或彈性）、`reason`、`outline`（之後幾週的大綱）、`notes`（檢查器的提醒與教練的理由）。`is_active` 標記還在用的。
- `planned_sessions`：結構化課表的每一堂課：日期、種類、標題、步驟（JSON，目標寫代號，顯示時才換算成配速）、目的、完成的標準、替代的課、狀態（照原本、跳過、改用替代）；交叉訓練的運動 `sport`（ride、swim、other，心率與功率的目標用那項運動的設定換算；單車的課 `ride_*` 一律是 ride）、選手回報做完了的時間 `done_at`（肌力等沒有手錶紀錄的課）（schema 12，規格 12.24）；教練只改這堂課的內容的時間 `edited_at`（`edit_planned_session`，課表頁標「已調整」，原因寫在 `note`；schema 14，規格 12.31）。選手自己改短或換成輕鬆的紀錄 `self_change`（JSON：改法、幾成、原因、時間、原本的內容與估計的時間距離；課的內容換成改過的，「恢復」時換回；schema 18，規格 12.34 第 3 點 B）。

**對話**
- `conversations`：每則訊息（角色、內容、時間），加上教練回覆的依據 `sources`、回覆的引用 `reply_to`、是否已整理進摘要 `archived`。
- `summaries`：舊對話整理成的摘要，教練每次對話時帶入最新的一份。

**多裝置同步的記帳**（不同步本身）
- `sync_state`：上次同步時每一筆的雜湊、伺服器序號與版本號，用來判斷哪些要送出、拒絕被倒回的舊版本。
- `sync_pending`：別台傳來、但這台還沒有對應紀錄的（例如那趟跑步還沒從 Intervals.icu 抓到）。
- `trial_accounts`（schema 20，規格 12.44 第 1 步）：同步的 `ta:` 紀錄在這台的樣子：帳號、代理的網址、加密過的復原密鑰（`box`，要有同步金鑰才解得開）、修改時間。
- `synced_secrets`（schema 21，規格 12.47）：同步的 `sk:` 紀錄在這台的樣子：名稱、加密過的內容（`box`，要有同步金鑰才解得開；`share` 這一筆是 on／off）、那台改的時間。
- `sync_meta`：同步空間的 id 等設定；換到一半的換金鑰的進度（`rekey_pending`：新空間、複製到哪裡、幾點之後接著做，規格 12.10）。新的同步金鑰不在資料庫：網頁版和同步金鑰一起存在設定的 secrets（密碼鎖開著時加密）。「匯出資料庫」匯出的是複製的一份，`sync_meta` 只留不含金鑰的鍵（`apps/web/src/db/export-copy.ts`）。換金鑰（規格 12.27）完成時清掉 `sync_state` 與 `sync_meta`、留著 `sync_pending`，在新的空間重新開始。

## 多裝置同步的資料

只同步「只存在 App 裡的資料」；從 Intervals.icu 來的每台自己抓。每一筆在各裝置上要有共通的名字（`packages/core/src/device-sync/entities.ts`）：

| 名字 | 內容 |
|---|---|
| `p:欄位名` | 選手資料的一個欄位 |
| `r:sync_id` | 一場賽事 |
| `pl:sync_id`、`ps:sync_id` | 一份課表、一堂課 |
| `ck:日期` | 一天的自評 |
| `m:sync_id` | 一則記住的事 |
| `in:sync_id` | 一個傷（含疼痛的分數；schema 17，舊版不認得，不套用也不刪） |
| `c:內容雜湊`、`cs:內容雜湊` | 一則對話、一份對話摘要 |
| `w:跑步 id`、`ws:跑步 id`、`wd:兩筆跑步 id` | 某一趟跑步上的體感、教練的分析、「不是同一趟」（跑步 id：`i`＋Intervals.icu 的活動 id、`s`＋Strava 的 id，手動新增的是 `m`＋sync_id、匯入的檔案是 `f`＋sync_id） |
| `mw:sync_id` | 手動新增的一趟跑步，整筆（日期、距離、時間、平均心率、配速、體感與感受、修改時間；schema 19，舊版不認得，不套用也不刪）；體感在這裡，不另外送 `w:` |
| `fw:sync_id`、`fo:雜湊` | 匯入的活動檔（規格 12.40）：跑步整筆（日期、距離、時間、心率、配速、爬升、卡路里、`raw_json` 的摘要、體感與感受、修改時間；跑步 id 是 `f`＋sync_id）、其他運動整筆（日期、類型、時間、距離、平均心率、`raw_json`；體感與分析照舊用 `af:`、`as:`，id 是 `file:雜湊`）。套用時這台已經有同一趟的：跑步標成重複、其他運動留 Intervals.icu 的。舊版不認得，不套用也不刪 |
| `ma:sync_id` | 回報沒有紀錄的課時手動記的一筆活動（規格 12.48，schema 22）：整筆（運動、日期、時間、距離、體感、備註、那堂課的 `sync_id`、做到多少、修改時間）；跑步存在 `workouts`、其他運動存在 `other_activities`。其他運動的體感在這裡，不另外送 `af:`。這版看不懂的內容（例如新版才有的運動）先暫存、不當成刪除。舊版不認得，不套用也不刪 |
| `af:活動 id` | 騎車等其他運動的體感與感受（schema 13；舊版不認得，不套用也不刪） |
| `as:活動 id` | 騎車的分析（schema 16；舊版不認得，不套用也不刪） |
| `ta:帳號` | 免費試用的帳號（規格 12.44 第 1 步，schema 20 的 `trial_accounts`）：代理的網址、帳號的復原密鑰（用同步金鑰 HKDF 分出的另一把再加密一次，AAD 綁網址與帳號，`device-sync/trial-account.ts`）、修改時間；舊版不認得，不套用也不刪 |
| `sk:llm`、`sk:intervals`、`sk:share` | API key 與 Intervals.icu 的連線（規格 12.47，schema 21 的 `synced_secrets`）：`llm` 是自己的 API key（供應商、key、服務網址、模型），`intervals` 是 Intervals.icu 的 API key、Athlete ID 或登入的 token 與帳號；清掉時是「已清除」。內容用同步金鑰 HKDF 分出的另一把（info `synced-secret`）再加密一次，AAD 綁名稱（`device-sync/synced-secret.ts`）。`share` 是 on／off：沒有或 off 時不帶，off 時每台刪掉 `llm`、`intervals`。只認得這三個名稱。`updated_at` 是那台的時間，比較時最多算到這台的現在＋5 分鐘；誰為準、什麼時候問使用者、服務網址要 https、同意綁網址等規則在 `apps/web/src/secret-sync.ts`。免費試用的憑證不放進來。換金鑰（與用新的復原碼接手）時用新的金鑰重新加密；被移除的那台刪掉這些密文。舊版不認得，不套用也不刪 |

每一筆用同步金鑰加密後才送出（AES-GCM）。伺服器的 D1：
- `spaces`：同步空間與存取憑證的雜湊（換金鑰建立的新空間記下從哪個空間換來，`rekey_from`，換到一半時最後一次有進度的時間 `progress_at`、開始換金鑰的那台 `rekey_by`、以新的同步金鑰加密的接手資訊 `handoff`；建立者的網段的代碼，`network`，以秘密金鑰的 HMAC 計算、記下的時間 `network_at`，30 天後清掉；同一個網段建立的空間有總容量上限）。 每個空間另記最後一次有裝置連線的日期 `seen_on`（只到日，通過驗證的讀寫都算，一天最多寫一次；規格 12.10「不活躍的空間到期刪除」）。
- `records`：加密後的每一筆與序號。
- `pair_slots`：配對新裝置時的暫存，幾分鐘後過期。
- 裝置（規格 12.27，功能開關 `devices`）：
  - `space_modes`：哪些空間是裝置模式、從什麼時候開始。
  - `devices`：每台的公開金鑰、加密的名稱、加入與最後同步的時間、移除的時間與證明、換金鑰完成前就先移除時移除的那台簽的聲明（`removed_by`、`removal_statement`、`removal_signature`）、換金鑰後給它的新金鑰。
  - `moves`：換過金鑰的空間搬到哪個新空間。
  - `sig_nonces`：簽章用過的一次性亂數，十分鐘後過期。App 裡代替人機驗證的通行證用過的 id 也記在這裡（`hp:` 加亂數，到期後 60 秒過期，規格 12.49）；每小時的整理每次最多刪 10000 筆。
- `rate_limits`：依來源的頻率限制的計數（來源的每一層——IPv6 的 /64、/56、/48，IPv4 的位址與 /24——的代碼（有 `RATE_LIMIT_HASH_KEY` 時是 HMAC）、時間窗、次數或位元組），以及整個服務每天估算的寫入列數（`sync:daily-writes`）、每個來源與每個空間每天的寫入與位元組（`sync:writes`、`sync:space-writes`、`sync:space-bytes`）、每台每天開換金鑰新空間的次數（`sync:rekey-create`）、換金鑰的複製（整個服務的 `sync:rekey-writes`、每台裝置的 `sync:rekey-device`、每個來源的 `sync:rekey-source`、每個舊空間的 `sync:rekey-copy`），時間窗過了就刪（規格 12.10「頻率限制與容量」「多層計數、人機驗證與免費方案的容量」「每個來源與每個空間的份額」）。
- 上限對齊 Cloudflare 免費方案：總共 300 MB、每個空間 25 MB（每筆的內容加上 200 bytes 的固定額外）；每天的寫入估算到一半時停止新的空間與配對碼，到上限時停止送出。
- 人機驗證（Turnstile，有設定時）：建立同步空間與開配對碼的請求帶 `x-turnstile`，Worker 送到 Turnstile 的 siteverify 確認（`apps/sync/src/turnstile.ts`；網頁版的方塊在 `apps/web/src/human-check.tsx`）。token 的主機名稱只接受允許的來源裡 https 的（本機的 http://localhost 例外）。
- App 裡代替 Turnstile 的通行證（規格 12.49，`packages/core/src/human-pass.ts`）：App 裡（`apps/web/src/platform.ts` 判斷）有試用帳號時，向代理 `POST /v1/human-pass` 要一張這一步的通行證，放在 `x-human-pass`。代理用私鑰（ECDSA P-256）簽 `hp1.<內容>.<簽章>`，內容只有 aud、env、act、iat、exp（5 分鐘）、jti、kid，沒有帳號；同步服務只拿公鑰驗，全部通過才記 jti（用一次）與整個服務每天的張數（30）。帶了通行證就只看通行證；來源與網段的份額和 Turnstile 一樣算。
- 每小時的排程（`wrangler.toml` 的 crons）：刪掉所有裝置 12 個月都沒有連線的空間（連同紀錄、裝置、換金鑰之前的舊空間；有換到一半的新空間時兩邊都沒有連線才刪，`expireInactiveSpaces()`；每次最多 3 個、排在最後，每一項各自執行，一項失敗不影響其他項），清掉建立超過 24 小時、沒有紀錄也沒有裝置的空空間（換到一半的新空間不算），7 天沒有進度的換到一半的新空間，過期的配對碼、亂數與計數；用量到上限的 80% 時在 log 留警告。

**裝置與換金鑰**（規格 12.27，`device-sync/device.ts`；網頁版在功能開關 `devices` 後面）

```mermaid
sequenceDiagram
    participant A as 留下的裝置 A（換金鑰）
    participant S as 同步服務
    participant B as 留下的裝置 B
    participant C as 被移除的 C
    A->>S: 建新空間（換到一半）、登記 A
    A->>S: remove：C 的移除證明、A 簽的聲明（馬上生效：之後拒絕 C）
    A->>S: 取回舊空間的紀錄，用新金鑰重新加密送過去（每日額度用完時隔天接著送）
    A->>S: rekey：給 A／B 的加密新金鑰、A 簽的聲明、已經複製到的序號
    Note over S: 一個交易：舊空間在那個序號之後沒有新的寫入才換；搬 A／B、舊空間刪紀錄、記「搬到哪裡」與聲明
    B->>S: 同步（舊空間）
    S-->>B: 410 moved＋給 B 的加密新金鑰＋聲明
    Note over B: 聲明是記得的裝置（A）簽的才解開、改用新空間
    C->>S: 同步（舊空間）
    S-->>C: 410 removed＋證明＋聲明
    Note over C: 聲明是記得的裝置簽的、證明用舊同步金鑰驗得過，才清掉這台的資料
```

- 每台有自己的簽章與收件金鑰（P-256，私鑰不可匯出，網頁版存在 IndexedDB `zone2mate-device`）。每個請求簽方法、路徑、時間、一次性亂數與內容的雜湊；伺服器檢查時間在前後 5 分鐘內、亂數沒用過。
- 登記：同步金鑰導出的舊憑證，加上這台的簽章。空間一旦有裝置登記（裝置模式），舊憑證只能用來登記，不能讀寫；沒有登記過的空間照舊（舊版的用戶端）。
- 冷卻期由伺服器執行：加入未滿 24 小時的不能換金鑰、刪除雲端資料（升級時才登記的也一樣）。
- 伺服器假造不出：裝置的名稱與公開金鑰（以同步金鑰加密並綁定）、給每台的新金鑰（混了舊同步金鑰導出的值）、移除的證明（舊同步金鑰的 HMAC）。換金鑰的聲明由換金鑰的那台簽章，每台只接受記得的裝置簽的（`sync_meta` 的 `known_devices`），只拿到復原碼的人也假造不出來。
- 移除馬上生效（伺服器先拒絕那台、換好金鑰之前不能加入新的裝置）；換金鑰先把資料複製到新空間（可以跨好幾天，每天從斷掉的地方接著送），最後才一個交易切換：中途斷掉等於沒換，之後接著做（規格 12.10「移除馬上生效、換金鑰跨天完成」）。

## 部署與 CI

| 觸發 | 做什麼 |
|---|---|
| 推到 `v2` | CI（`v2-ci.yml`）：型別檢查、測試、建置、建 Discord 映像。網頁版、同步服務、代理或核心有改時另外部署 **staging**（`staging.yml`）：staging 的同步服務（Worker `running-coach-sync-staging` 與它的 D1）、代理（Worker `running-coach-proxy-staging` 與它的 D1，有設定時）與網頁版（另一個 Pages 專案，正式分支是 `v2`，`staging.zone2mate.com`） |
| 合併到 `main` | **正式環境**：網頁版或核心有改：部署到 Cloudflare Pages（`web.yml`，`app.zone2mate.com`）；同步服務有改：部署 Worker（`sync.yml`）；代理有改：部署 Worker（`proxy.yml`，沒設定 `PROXY_D1_DATABASE_ID` 時只跑測試）；bot 用到的檔案有改：建映像並更新 VM 上的 bot（`deploy.yml`）；依版號打標籤（`tag-release.yml`） |

流程：開發 session 推 `v2` → staging 自動更新 → 使用者在 staging 實際試 → 說「合併部署」→ 正式環境。Discord bot 沒有 staging（只有使用者自己用）。

兩個環境怎麼分（規格 12.19）：
- 網址、Pages 專案、D1 的 id 都在 repo 的 Variables（正式：`WEB_PAGES_PROJECT`、`WEB_URL`、`SYNC_URL`、`SYNC_D1_DATABASE_ID`；staging：前面加 `STAGING_`），不寫進 repo。沒設定 staging 的 Variables 時，`staging.yml` 整個跳過、不失敗。
- 用 Intervals.icu 登入（規格 12.37，選填）：Variables 的 `INTERVALS_CLIENT_ID`（staging：`STAGING_INTERVALS_CLIENT_ID`）在部署同步服務時寫進 `wrangler.toml` 的 var、建置網頁時是 `VITE_INTERVALS_CLIENT_ID`；Secrets 的 `INTERVALS_CLIENT_SECRET`（staging：`STAGING_INTERVALS_CLIENT_SECRET`）在部署同步服務後用 `wrangler secret put` 從 stdin 寫入，不印出。沒設定時登入的按鈕不出現。
- 免費試用的代理（規格 12.39）：Variables 的 `PROXY_D1_DATABASE_ID`、`PROXY_URL`（網頁版建置時是 `VITE_PROXY_URL`）、選填的 `PROXY_POLICY`（覆寫政策的 JSON）；Secrets 的 `PROXY_ANTHROPIC_API_KEY`、`PROXY_ADMIN_TOKEN`，部署後用 `wrangler secret put` 從 stdin 寫入，不印出。staging 前面加 `STAGING_`（Anthropic 的 key 沒有 staging 的就用正式的）。`tools/proxy-config.ts` 填 `wrangler.toml`（名稱、D1、允許的來源和同步服務一樣、政策先檢查過）。網頁版要有 `VITE_PROXY_URL` 且功能開關開了 `trial` 才出現免費試用。
- 同步服務允許的網頁來源在部署時由 `tools/sync-config.ts` 填進 `wrangler.toml`：正式的是 `WEB_URL`（搬家期間的舊網址 `OLD_WEB_URL` 在 2026-11-11 拿掉），staging 的只有 `STAGING_WEB_URL`；不是 https 或一個都沒有時部署失敗，上一次的設定照舊。
- 功能開關（規格 12.25，`packages/core/src/features.ts`）：建置時決定哪些功能開著。網頁版讀 `VITE_FEATURES`（逗號分隔或 `all`）；staging 的建置不論設定都全開；正式版由 Variables 的 `WEB_FEATURES` 決定，沒設定時全關。開著的功能放進 `CoachSettings.features`，核心用 `featureOn()` 判斷（例：`multisport` 開著時教練方法是 v5、選手練騎車時加上單車的教練方法與單車的課、工具多了交叉訓練的 `sport` 與 `save_activity_feedback`、教練的角色是耐力運動教練、教練動態會問課表外的運動要不要調整）；設定頁最下面列出開著的。`testmode`（測試模式）只在 staging 與開發用的建置開著，正式版沒有。Discord bot 讀 `.env` 的 `FEATURES`（預設全關）。關著時 App 與教練的行為和沒有那個功能時一樣；資料庫只做向下相容的新增，不擋在開關後面。
- 建置的差別：staging 建置時有 `VITE_STAGING=1`（標題列與每一頁上方標示 Staging，`_headers` 加 `X-Robots-Tag: noindex`），`VITE_SYNC_URL` 指向 staging 的同步服務。正式版建置時有 `VITE_WEB_URL`（正式的網址）：同一份建置也在舊網址 `running-coach-bgb.pages.dev` 上，從正式網址以外的地方打開時，每一頁上方與設定的最上面顯示搬家的提示（`views/Moved.tsx`）。

### GitHub 的 Secrets 與 Variables（清單）

repo → Settings → Secrets and variables → Actions。這裡只列名稱與用途，值不寫進 repo；workflow 用到的就是全部，不在這裡的都已經不用了，可以刪（2026-11-11 對過 `.github/workflows/`）。

Secrets：

| 名稱 | 給誰 | 用途 | 必填 |
|---|---|---|---|
| `CLOUDFLARE_API_TOKEN` | 全部的部署（正式與 staging） | 部署 Pages 與 Workers | 是 |
| `CLOUDFLARE_ACCOUNT_ID` | 同上 | Cloudflare 的帳號 | 是 |
| `INTERVALS_CLIENT_SECRET` | 正式的同步服務 | 用 Intervals.icu 登入 | 有 `INTERVALS_CLIENT_ID` 時 |
| `STAGING_INTERVALS_CLIENT_SECRET` | staging 的同步服務 | 同上 | 有 `STAGING_INTERVALS_CLIENT_ID` 時 |
| `TURNSTILE_SECRET_KEY` | 正式的同步服務（staging 沒有自己的時也用它） | 人機驗證的 secret key，部署時寫成 Worker 的 secret（規格 12.10） | 有 `TURNSTILE_SITE_KEY` 時 |
| `STAGING_TURNSTILE_SECRET_KEY` | staging 的同步服務 | 同上（staging 另外建 widget 時） | 否 |
| `PROXY_ANTHROPIC_API_KEY` | 正式的代理（staging 沒有自己的時也用它） | 代理轉送用的 Anthropic key | 部署代理時 |
| `STAGING_PROXY_ANTHROPIC_API_KEY` | staging 的代理 | 同上，分開計用量 | 否 |
| `PROXY_ADMIN_TOKEN` | 正式的代理 | 管理端點（`tools/proxy-admin.ts`） | 部署代理時 |
| `STAGING_PROXY_ADMIN_TOKEN` | staging 的代理 | 同上 | 部署 staging 的代理時 |
| `STAGING_HUMAN_PASS_SIGNING_KEY` | staging 的代理 | App 裡代替人機驗證的通行證的簽章私鑰（PKCS#8 的 base64url），部署時寫成 Worker 的 secret `HUMAN_PASS_SIGNING_KEY`（規格 12.49）；**不退回用正式的** | 否（沒有時不發通行證） |
| `STAGING_HUMAN_PASS_PUBLIC_KEY` | staging 的同步服務 | 上面那把的公鑰（可以逗號分隔好幾把，換金鑰用），部署時寫成 Worker 的 secret `HUMAN_PASS_PUBLIC_KEYS`；**不退回用正式的** | 否（沒有時不接受通行證） |

`GITHUB_TOKEN` 是 GitHub 自動給的，不用設。

Variables：

| 名稱 | 給誰 | 用途 |
|---|---|---|
| `WEB_PAGES_PROJECT` | 正式的網頁版 | Pages 專案名稱；沒有就不部署網頁版 |
| `WEB_URL` | 正式的網頁版、同步服務、代理 | 正式的網址（同步服務與代理只允許它） |
| `WEB_FEATURES` | 正式的網頁版 | 正式版開哪些功能開關（逗號分隔）；沒有就全關 |
| `SYNC_URL` | 正式的網頁版；staging 用來檢查沒有連到正式的 | 正式的同步服務網址 |
| `SYNC_D1_DATABASE_ID` | 正式的同步服務 | D1 的 id；沒有就不部署 |
| `INTERVALS_CLIENT_ID` | 正式的網頁版、同步服務 | 用 Intervals.icu 登入（選填） |
| `TURNSTILE_SITE_KEY` | 正式的網頁版、同步服務（staging 沒有自己的時也用它） | 人機驗證的 site key（公開的）；和 `TURNSTILE_SECRET_KEY` 都有時才驗證（選填） |
| `SYNC_DAILY_WRITE_BUDGET` | 正式的同步服務 | 每天估算的寫入列數上限（選填，預設 40000） |
| `PROXY_URL` | 正式的網頁版；staging 用來檢查 | 正式的代理網址；沒有就不出現免費試用 |
| `PROXY_D1_DATABASE_ID` | 正式的代理 | D1 的 id；沒有就只跑測試、不部署 |
| `PROXY_POLICY` | 正式的代理 | 覆寫政策的 JSON（選填） |
| `STAGING_PAGES_PROJECT` | staging 的網頁版 | Pages 專案名稱 |
| `STAGING_WEB_URL` | staging 的網頁版、同步服務、代理 | staging 的網址 |
| `STAGING_SYNC_URL` | staging 的網頁版 | staging 的同步服務網址（不能和 `SYNC_URL` 相同） |
| `STAGING_SYNC_D1_DATABASE_ID` | staging 的同步服務 | D1 的 id |
| `STAGING_INTERVALS_CLIENT_ID` | staging 的網頁版、同步服務 | 用 Intervals.icu 登入（選填） |
| `STAGING_TURNSTILE_SITE_KEY` | staging 的網頁版、同步服務 | 人機驗證的 site key（選填；沒有時用 `TURNSTILE_SITE_KEY`） |
| `STAGING_SYNC_DAILY_WRITE_BUDGET` | staging 的同步服務 | 每天估算的寫入列數上限（選填，預設 10000） |
| `STAGING_PROXY_URL` | staging 的網頁版 | staging 的代理網址（不能和 `PROXY_URL` 相同） |
| `STAGING_PROXY_D1_DATABASE_ID` | staging 的代理 | D1 的 id |
| `STAGING_PROXY_POLICY` | staging 的代理 | 覆寫政策的 JSON（選填） |

staging 沒有 `WEB_FEATURES`（建置時全開）。Discord bot 的部署（`deploy.yml`）只用 `GITHUB_TOKEN`；bot 自己的設定在 VM 上的 `.env`（欄位見 `.env.example`）。

版號只有一個來源：repo 根目錄 `package.json` 的 `version`。網頁版建置時讀它（標題列只顯示 Beta，設定頁最下面是完整的版號、commit 與建置日期），Discord bot 建置時由 esbuild 打包進去（`/status` 顯示）。改版號用 `npm run version:bump -- minor|patch`，一次改好各套件的 `package.json` 與 lockfile；每次合併部署發一版，在 `main` 的合併 commit 打 `vX.Y.Z` 標籤（`CLAUDE.md`、規格 12.19）。

網頁版的建置另外輸出隱私說明頁 `privacy.html`（Cloudflare Pages 提供在 `/privacy`）：不用 JavaScript 的靜態頁，範本在 `apps/web/privacy/`，建置時填入 staging 的標示與同步服務的網址；測試會檢查網頁版預設會連的外部網址都寫在上面（規格 12.20）。資料流向（存在哪裡、送到哪裡）改了時要一起改這一頁。同樣的方式另外輸出使用須知 `terms.html`（`/terms`，範本在 `apps/web/terms/`，共用 `privacy.css`）；精簡版與版本號在 `packages/core/src/terms.ts`，網頁版與 Discord 共用（規格 12.32）。

網頁版的建置另外輸出 `version.json`（這次建置的 commit 與日期，`_headers` 設成不快取）。網頁打開時、回到前景時、前景中每 30 分鐘讀一次，和自己的 commit 不同就在上方提示「有新版本，點這裡更新」，點了才重新載入；讀不到時不提示（規格 12.18）。

開發一律在 `v2`（推上去只更新 staging），合併到 `main` 就是上線，所以只在使用者說「合併部署」時合併（`CLAUDE.md`）。

## 測試

- 單元測試：`npm test`（Vitest），主要在 `packages/core/test`，用記憶體裡的 SQLite 與假的 AI 回應（照腳本回覆、可以呼叫工具）。
- 網頁實測：`tools/e2e/`，用 Playwright 照使用者的操作點一遍，接模擬上游（假的 AI、Intervals.icu、同步服務、Open-Meteo），不需要任何金鑰。做法見 `tools/e2e/README.md`。
