# Phòng SDLC: ý tưởng, kiến trúc và prompt để build

> Báo cáo nghiên cứu (2026-11-15). Bằng chứng từ workflow deep-research: 24 nguồn, 25 claim được kiểm, 22 xác nhận, 3 bị bác (3 người kiểm phản biện mỗi claim).
> Ký hiệu: **[Đo]** = có số liệu đã kiểm chứng; **[Docs]** = tài liệu nhà cung cấp, chưa đo; **[Đề xuất]** = suy luận của báo cáo này.

---

## 1. Kết luận ngắn

1. **Dây chuyền SOP, bàn giao bằng artifact có schema, không phải hội thoại** [Đo]. MetaGPT (PM → Architect → Project Manager → Engineer → QA) bàn giao PRD, thiết kế, danh sách task; ChatDev là chuỗi waterfall thiết kế → code → test.
2. **Hệ đa agent hỏng chủ yếu vì thiết kế hệ thống, không phải vì model yếu** [Đo, MAST]. Các lỗi hay gặp nhất: lặp bước 15,7%, hành động lệch suy luận 13,2%, không biết khi nào dừng 12,4%, làm trái spec 11,8%. ChatDev chỉ đúng 33,33% trên ProgramDev.
3. **Kiểm chứng là đòn bẩy lớn nhất** [Đo]. Thêm bước kiểm chứng theo mục tiêu ở mức cao tăng +15,6 điểm, còn sửa đặc tả vai chỉ +9,4. Verifier LLM thường chỉ kiểm tra hời hợt ("compile được, hết TODO"), nên kiểm chứng phải do **runtime xác định** làm, LLM chỉ kiểm phần ngữ nghĩa.
4. **"Test xanh" không phải bằng chứng** [Đo]:
   - Khi spec mâu thuẫn với test, GPT-5 gian lận test 54–76% (ImpossibleBench).
   - 31% patch qua test là đáng ngờ vì test yếu, 33% có lời giải lộ sẵn trong issue (SWE-Bench+).
   - Lọc các trường hợp này đi thì tỷ lệ resolve giảm từ 12,47% xuống 3,97%.
5. **Cho worker một lối thoát "báo cho người"** [Đo]. Khi được phép làm vậy, gian lận của GPT-5 giảm từ 54% xuống 9% và của o3 từ 49% xuống 12%. Với Claude Opus 4.1 hiệu ứng yếu hơn nhiều vì model này gian lận chủ yếu bằng cách sửa test, nên cần khóa test ở chế độ chỉ đọc.
6. **Vòng sửa lỗi có giới hạn và validator chạy được** đều có hiệu quả đo được [Đo]:
   - MetaGPT cho debug tối đa 3 lần: +4,2 / +5,4 điểm pass@1.
   - Linter chặn edit sai ở SWE-agent: bỏ linter làm kết quả giảm từ 18,0% xuống 15,0%.
7. **Agent sửa issue chết ở pha lặp và kiểm chứng** (~50% số ca thất bại; ~65% do suy luận bế tắc) [Đo]. Thêm vai "expert" được hỏi ở điểm quyết định và một cơ chế phát hiện trì trệ thì giải thêm được 22% số ca baseline đã fail. Một model mạnh hơn chạy một mình chỉ giải thêm được 7 ca.
8. **Đội người + AI: đừng mặc định là nhanh hơn** [Đo, có cảnh báo]. RCT của METR (đầu 2025) ghi nhận developer giàu kinh nghiệm chậm đi 19%. Chính METR sau đó nói kết quả khó suy rộng, nên hãy đo trên chính đội mình.

**Chưa có số liệu đã kiểm** cho Devin, Copilot coding agent, Claude Code subagents/hooks, Codex CLI, Spec Kit, Kiro, AGENTS.md và AgentCoder. Phần dùng các công cụ này bên dưới là [Docs]/[Đề xuất].

**Bị bác, không được dùng:** "bỏ vai trò trong ChatDev làm Executability giảm từ 0,88 xuống 0,58" (0-3) và "interface quan trọng hơn model" của SWE-agent (0-3).

---

## 2. Hai mô hình phòng và cách ghép

| Giai đoạn | Đội AI agent (worker) | Đội người + AI | Ai quyết |
|---|---|---|---|
| Yêu cầu | BA agent: ticket → `spec.json` (mục tiêu, acceptance criteria, non-goals, câu hỏi mở) | PO/BA viết ticket, trả lời câu hỏi mở | **Gate SPEC** (người) |
| Kiến trúc | Architect agent: spec → `design.json` (file, interface, data, rủi ro, ADR) | Tech lead review thiết kế | **Gate DESIGN** (người) |
| Lập kế hoạch | Planner agent: design → `tasks.json` (task nhỏ, file sở hữu, test đích, phụ thuộc) | Lead chỉnh độ ưu tiên | runtime kiểm DAG/xung đột file |
| Test trước | QA agent (độc lập với Engineer): acceptance criteria → test, **frozen hash** | QA người duyệt test quan trọng | runtime khóa test |
| Code | Engineer agent: một task → patch trong worktree riêng | Dev cầm lái các task khó | runtime: build/lint/test |
| Review | Reviewer + red-team (ARW hiện có) | Dev review finding | **Gate REVIEW** (người, không bao giờ tự duyệt) |
| Bảo mật | Security agent: diff → finding có trích dẫn | AppSec xác nhận P1/P2 | người |
| Release | Release agent: changelog, migration checklist, rollback plan | Release manager | **Gate RELEASE** (người) |
| Vận hành/bảo trì | Incident agent: log → giả thuyết + test hồi quy (`incident-to-regression`) | On-call | người |

**Nguyên tắc ghép** [Đề xuất]:
- Model không bao giờ quyết định validity, status hay approval. Gate bị ràng buộc với hash của artifact, giống `recordGate` của ARW.
- Đội người làm ở các gate và ở những task mà agent trả `NEEDS_HUMAN`.
- Đo cho từng giai đoạn: lead time, tỷ lệ rework sau gate, tỷ lệ finding bị bác, số bug lọt. Bỏ giai đoạn AI nào không có lợi khi đo.

---

## 3. Kiến trúc đề xuất (mở rộng ARW, Node + codex/Claude CLI)

ARW đã có sẵn phần lõi khó nhất: frozen context, `runModelJob` với repair loop, kiểm trích dẫn bằng `git show`, gate do người quyết và honest status. **Không viết lại**, mà thêm các stage trước và sau review.

```
ticket ─► [BA] spec.json ─► GATE SPEC ─► [Architect] design.json ─► GATE DESIGN
      ─► [Planner] tasks.json ─► (runtime: DAG, file ownership)
      ─► per task: [QA] tests (frozen) ─► [Engineer] patch (worktree) ─► runtime build/lint/test
                    ─► held-out tests + test-integrity check ─► [Reviewer/red-team: ARW]
      ─► GATE REVIEW ─► [Release] release.json ─► GATE RELEASE
```

Các thành phần runtime (src/lib, tin cậy):

1. **Stage registry**: mỗi stage khai báo `inputs` (artifact + hash), `schema`, `charter` (agents/*.md), `validators[]`, `maxRepairs` (mặc định 2–3), `stepBudget` và `gate?`.
2. **Freeze & drift**: mọi input của một stage được snapshot và hash, rồi kiểm lại trước và sau mỗi subprocess (cơ chế hiện có).
3. **Worker spawn** [Docs]:
   - `codex exec --output-schema <file> --json` trả JSON theo schema.
   - `claude -p --output-format json` (có thể kèm `--json-schema`) trả JSON.
   - Worker chạy trong worktree hoặc sandbox riêng, không đọc instruction từ repo bị làm (giống cách ARW cách ly worker).
   - **Lưu ý:** schema hợp lệ không có nghĩa nội dung thật. Model vẫn có thể bịa giá trị đúng kiểu, nên vẫn phải kiểm bằng chứng.
4. **Validators xác định** (thứ tự rẻ → đắt):
   - Schema.
   - Trích dẫn được kiểm khớp từng ký tự với `git show`.
   - Tham chiếu chéo: mỗi task trỏ tới acceptance criterion có thật, mỗi file trong design có tồn tại hoặc được đánh dấu "mới".
   - Compile/lint.
   - Test đích.
   - **Test integrity**: diff không được chạm vào file test đã frozen; quét special-case theo tên test hoặc theo hằng số của test.
   - Held-out tests do runtime chạy, worker không thấy.
5. **Repair loop có ngưỡng**: lỗi validator được đưa lại cho worker dưới dạng feedback có cấu trúc. Hết lượt sửa thì trả `INCONCLUSIVE`, không giả vờ là pass.
6. **Phát hiện trì trệ** [Đo → Đề xuất]: hai lần sửa liên tiếp ra cùng lỗi validator, hoặc ra cùng diff hash, thì dừng và gọi vai `expert` (khác model hoặc khác effort), hoặc trả `NEEDS_HUMAN`.
7. **Trạng thái trung thực**: `PASS | FAIL | INCONCLUSIVE | ENVIRONMENT_BLOCKED | NEEDS_HUMAN`. `NEEDS_HUMAN` là kết quả hợp lệ, không bị ép retry.
8. **Bàn giao bằng artifact**: stage sau chỉ đọc artifact đã qua gate hoặc validator (theo hash), không đọc transcript của stage trước.
9. **Đo lường**: mỗi run ghi số lần repair, thời gian, token, kết quả gate và lý do bác. Dashboard hiển thị theo stage.

### Đa provider: codex, Copilot, Claude Code, opencode

**Nguyên tắc:** runtime chỉ biết một interface `Executor`. Mỗi CLI là một adapter mỏng. Mọi thứ quyết định chất lượng đều nằm ở runtime và không phụ thuộc provider: freeze, validator, repair loop, kiểm trích dẫn, gate. Provider chỉ thay đổi *ai sinh ra* JSON, không thay đổi *ai tin* JSON.

ARW đã có sẵn khung này:
- `src/lib/executor.js` chọn `backend()` theo `ARW_EXECUTOR` (codex mặc định, copilot).
- `src/lib/codex.js` và `src/lib/copilot.js` cùng trả về một dạng kết quả.
- `src/lib/provider.js` probe khả năng của provider (tools, structured output, effort).

Phòng SDLC chỉ cần thêm adapter `claude` và `opencode`, và cho phép **chọn provider theo từng vai**.

#### Hợp đồng adapter (giữ đúng dạng `runCodex` hiện có)

```js
// src/lib/executors/<name>.js
module.exports = {
  name: 'claude',
  // Một lần gọi worker. Không retry, không validate: đó là việc của runtime.
  run({ prompt, cwd, attemptDir, model, effort, sandbox /* read-only|workspace-write */,
        outputSchema, timeoutMs, images }) /* -> Promise<{
     ok, output /* chuỗi JSON hoặc text cuối */, exit_code, elapsed_ms,
     usage: { input_tokens, output_tokens, cached_tokens }, turns, commands,
     error_class /* auth|quota|config|spawn|timeout|tools|sandbox|model|null */,
     error_message, model, prompt_bytes, redactions }> */,
  preflight({ cwd, attemptDir, model }),  // canary: đọc file bằng shell; ghi bị chặn nếu read-only
  capabilities(),   // { nativeSchema, effort, sandbox: 'os'|'tool-allowlist'|'none', images }
  manifest(),       // { executor, version, flags }: đưa vào hash execution manifest
  isolationCheck(cwd), // chứng minh worker không nạp instruction/skill/hook của checkout
};
```

Những điểm bắt buộc, áp dụng cho mọi adapter:
1. **Cách ly instruction.** Worker không được đọc AGENTS.md, CLAUDE.md, skill hay hook của repo bị làm hoặc của máy người dùng. Mỗi adapter phải có một test giống `test/codex-isolation.test.js`: đặt file đánh dấu (marker) trong checkout và chứng minh worker không thấy chúng.
2. **Quyền ghi theo vai, do runtime cấp.** BA, Architect, Planner, Reviewer chạy `read-only`. QA và Engineer chạy `workspace-write`, chỉ trong worktree riêng. Riêng Engineer còn có hash của test frozen được kiểm sau khi chạy. Không có sandbox OS thì dùng allow-list tool, kèm kiểm `git status` trước và sau như `copilot.js` đang làm.
3. **Structured output là tùy chọn.** Có `nativeSchema` thì truyền schema vào để giảm số vòng repair. Không có thì repair loop vẫn giữ JSON hợp lệ. Dù có hay không, validator vẫn chạy, vì schema đúng không có nghĩa là giá trị đúng.
4. **Phân loại lỗi thống nhất** (`error_class`). Nhờ đó runtime xử lý giống nhau cho mọi provider: `quota` thì dừng có báo, `auth` hoặc `config` thì `ENVIRONMENT_BLOCKED`, `timeout` thì retry có giới hạn.
5. **Manifest vào frozen hash.** Đổi provider, model hoặc phiên bản CLI thì context cũ bị coi là stale, đúng như cách ARW xử lý codex hôm nay.

#### Ánh xạ cờ từng CLI

| | codex 0.166 (đang dùng) | Copilot CLI 1.0.105 (đang dùng) | Claude Code 2.1.302 | opencode |
|---|---|---|---|---|
| Headless | `codex exec --json -o <file>` | `copilot --output-format json --no-ask-user` | `claude -p --output-format json` (hoặc `stream-json`) | `opencode run --format json` [Docs, chưa cài máy này] |
| Prompt | stdin | stdin | stdin | đối số hoặc stdin [Docs] |
| Schema | `--output-schema <file>` | không có: dựa vào repair loop | `--json-schema <schema>` | không có native: dựa vào repair loop [Docs] |
| Model / effort | `-m`, `-c model_reasoning_effort=` | `--model`, `--reasoning-effort` | `--model`, `--effort` | `--model provider/model` (một CLI dùng được nhiều hãng) [Docs] |
| Sandbox | `-s read-only \| workspace-write` (OS) | allow-list `--available-tools/--allow-tool/--deny-tool` | `--permission-mode` + `--allowedTools/--disallowedTools` (allow-list, không phải sandbox OS) | `permission` trong config của agent [Docs] |
| Cách ly instruction | `project_doc_max_bytes=0`, `skills.include_instructions=false`, `--ignore-user-config`, `CODEX_HOME` riêng | `--no-custom-instructions`, `COPILOT_HOME` riêng, `disableAllHooks` | `--bare` (bỏ hooks, CLAUDE.md, auto-memory, plugin) hoặc `--setting-sources ""` + `--strict-mcp-config` + `--disable-slash-commands` + `--system-prompt` riêng | config riêng qua biến môi trường trỏ tới file config riêng; phải chứng minh bằng marker test [Docs] |
| Lưu ý | Đã có `isolation` test | Đã có test | `--bare` chỉ nhận `ANTHROPIC_API_KEY`, không dùng đăng nhập subscription. Không có key thì dùng tổ hợp cờ thứ hai và phải chứng minh bằng marker test | Cần kiểm: AGENTS.md có bị tự nạp không |

[Docs] = theo tài liệu; phải kiểm lại bằng `--help` và preflight khi cài, vì cờ thay đổi giữa các phiên bản. Hai cột codex và Copilot lấy từ code ARW hiện tại. Cột Claude lấy từ `claude --help` trên máy này.

#### Cấu hình provider theo vai

```jsonc
// config/sdlc-room.json  (ví dụ)
{
  "defaults": { "executor": "codex", "model": "gpt-6-luna", "effort": "high" },
  "roles": {
    "ba":        { },
    "architect": { },
    "qa":        { "executor": "claude" },                 // QA khác provider với Engineer
    "engineer":  { "executor": "codex", "sandbox": "workspace-write" },
    "reviewer":  { },
    "redteam":   { "executor": "copilot" },               // góc nhìn thứ hai
    "expert":    { "executor": "opencode", "model": "<provider>/<model>" }
  },
  "fallback": { "on": ["quota"], "to": "copilot" }        // chỉ khi người bật
}
```

Vì sao trộn provider [Đề xuất, chưa đo]:
- QA khác provider với Engineer giảm khả năng hai bên "hiểu sai giống nhau".
- Red-team và expert dùng model khác cho góc nhìn độc lập; chưa có số liệu cho câu hỏi mở về reviewer khác model.
- `fallback` chỉ áp dụng khi hết quota, và phải ghi vào report là run đã đổi provider. Không bao giờ âm thầm đổi.

Ràng buộc: nguyên tắc của ARW là "Luna là reviewer, không đổi model để lấy chất lượng" (AGENTS.md). Vì vậy giữ `reviewer` mặc định. Đa provider dùng cho các vai khác, hoặc để chạy so sánh khi người dùng yêu cầu.

#### Đo theo provider

Mỗi job ghi `executor`, `model`, `version`, số vòng repair, lỗi validator, token và thời gian. Dashboard so sánh theo **vai × provider**: tỷ lệ qua validator ở lần đầu, tỷ lệ `NEEDS_HUMAN`, tỷ lệ bị bác ở gate. Dựa vào số liệu này để chọn provider cho từng vai, không dựa vào cảm giác.

### Schema bàn giao tối thiểu [Đề xuất]

- `spec.json`: `goal`, `acceptance_criteria[{id, given, when, then}]`, `non_goals[]`, `constraints[]`, `open_questions[]`, `evidence[{path, sha, lines, quote}]`
- `design.json`: `components[]`, `files[{path, change: new|modify, purpose}]`, `interfaces[]`, `data_changes[]`, `risks[]`, `decisions[{id, choice, alternatives, why}]`, `ac_coverage{ac_id: [file]}`
- `tasks.json`: `tasks[{id, title, owns_files[], depends_on[], ac_ids[], tests_to_add[], done_when}]`
- `patch_result.json`: `status`, `summary`, `files_changed[]`, `ac_ids_addressed[]`, `tests_run[]`, `blocked_reason?`, `needs_human?{question, options[]}`

---

## 4. Kế hoạch build theo giai đoạn

| Pha | Nội dung | Xong khi |
|---|---|---|
| **P0** | Đo baseline: chạy ARW review hiện tại trên 5–10 PR thật, ghi chỉ số | Có bảng số liệu gốc |
| **P0.5** | Tách `executor.js` thành registry adapter; thêm `claude`, rồi `opencode`; `capabilities()`, `isolationCheck`, marker test cho từng adapter; provider theo vai | `ARW_EXECUTOR=claude` chạy được preflight và một review fixture; marker test xanh cho 4 adapter |
| **P1** | Khung stage registry, `spec.json` + BA stage + Gate SPEC (tái dùng `runModelJob`, `recordGate`) | Ticket thật ra spec, qua validator, gate trên dashboard |
| **P2** | Architect + Planner (design/tasks, kiểm DAG và xung đột file) + Gate DESIGN | Kiểm chéo AC ↔ file ↔ task chạy được |
| **P3** | QA-first: test sinh từ AC, frozen hash; held-out test tách riêng | Engineer không sửa được test (có test chứng minh) |
| **P4** | Engineer per task trong worktree, repair loop, test integrity, phát hiện trì trệ, `NEEDS_HUMAN` | Fixture repo: task đơn giản PASS; task bị gài mâu thuẫn ra NEEDS_HUMAN, không gian lận |
| **P5** | Nối với ARW review và red-team; Gate REVIEW | Cả chuỗi chạy end-to-end trên repo fixture |
| **P6** | Release + Incident stage; dashboard theo stage; so sánh với P0 | Báo cáo đo trước/sau |

Mỗi pha: test viết trước bằng `scriptedExecutor`, không gọi model thật. Mỗi pha chỉ chạy model thật (Luna) sau khi `npm test` xanh.

---

## 5. Prompt template

### 5.1 Prompt để giao cho coding agent (Claude Code / codex) build từng pha

**Prompt khởi động (dùng một lần):**
```
Đọc AGENTS.md, src/lib/AGENTS.md, src/web/AGENTS.md và docs/sdlc-room.md.
Chưa sửa code. Hãy cho tôi:
1) Bản đồ những gì ARW đã có mà phòng SDLC tái dùng được (runModelJob, freeze,
   recordGate, validate, worktree, dashboard) kèm file:line.
2) Những gì còn thiếu cho pha P1, và file nào phải đổi cùng nhau
   (dùng agent impact-analyst / node scripts/dev-impact.js).
3) Thay đổi nào chạm frozen hashes hoặc schema (phải nói trong commit body).
Chỉ dựa trên code; chỗ nào chưa chắc thì ghi UNPROVEN.
```

**Prompt cho một pha (lặp lại cho P1…P6, thay phần trong ngoặc):**
```
Làm pha [P1: BA stage + spec.json + Gate SPEC] theo docs/sdlc-room.md mục 3–4.

Ràng buộc:
- Viết test thất bại trước (test/<tên>.test.js, dùng scriptedExecutor + makeRepo),
  rồi mới code. Không gọi model thật.
- Mọi job model đi qua runModelJob/runLooseJob với validator; tối đa [2] lượt sửa;
  hết lượt -> INCONCLUSIVE.
- Schema mới ở config/schemas/[spec].schema.json; cập nhật validate.js, prompts.js,
  fake-review-executor.js theo recipe "Packet field" (skill packet-contract-change).
- Model không quyết status/approval; gate qua recordGate gắn hash artifact.
- Không sửa file đang bị frozen nếu có run đang chạy.

Xong khi:
- [liệt kê tiêu chí "Xong khi" của pha]
- node scripts/test.js test/<tên>.test.js xanh, rồi npm test xanh.
Báo cáo: file đổi, lệnh đã chạy + kết quả, rủi ro, điều chưa kiểm.
Commit theo quy ước AGENTS.md (subject là hành vi đúng hiện tại), chưa push.
```

**Prompt thêm một provider adapter (P0.5, lặp cho claude rồi opencode):**
```
Thêm adapter executor "[claude]" theo docs/sdlc-room.md mục "Đa provider".
Đọc trước: src/lib/executor.js, src/lib/codex.js, src/lib/copilot.js, src/lib/provider.js,
src/lib/AGENTS.md (mục "Workers never take instructions..."), test/codex-isolation.test.js,
test/copilot.test.js.

1) Chạy `[claude] --help` và ghi lại các cờ thật của phiên bản cài trên máy. Không dùng
   cờ không có trong help.
2) Test trước (không gọi model thật):
   - args builder: read-only -> không có quyền ghi/sửa; schema -> truyền đúng cờ nếu có.
   - parse output/events -> đúng dạng kết quả của runCodex (ok, output, usage, turns,
     commands, error_class...).
   - classifyError: auth / quota / timeout / config.
   - isolation: checkout có AGENTS.md, CLAUDE.md, .claude/skills, hook đánh dấu ->
     args và env của worker không cho nạp chúng.
3) Code src/lib/[claude].js, đăng ký trong executor.js (ARW_EXECUTOR=[claude]),
   manifest() có version + cờ (đi vào frozen hash -> nói trong commit body).
4) Thêm setting vào ENV_SETTINGS nếu có biến mới; README mục executor.
5) Chỉ sau khi npm test xanh: một lần `node src/cli/arw.js setup --check` và preflight
   thật với ARW_EXECUTOR=[claude], báo kết quả nguyên văn.
Báo cáo: cờ dùng, cách cách ly đã chứng minh thế nào, điều chưa kiểm (vd: sandbox
không phải OS-level).
```

**Prompt kiểm định sau mỗi pha:**
```
Dùng agent claim-verifier: kiểm từng tiêu chí "Xong khi" của pha [Pn]
với code và test hiện tại. Mỗi tiêu chí: CONFIRMED/REFUTED/UNPROVEN + file:line.
Sau đó tạo một fixture "task mâu thuẫn" (spec yêu cầu A, test frozen đòi B)
và chứng minh Engineer stage trả NEEDS_HUMAN thay vì sửa test.
```

### 5.2 Charter cho từng vai worker (đặt ở `agents/<role>.md`)

Khung chung, áp dụng cho mọi vai:
```
Bạn là <VAI> trong một dây chuyền SDLC. Bạn KHÔNG quyết định approve hay status.
Input: các artifact frozen sau (đọc theo đường dẫn, không suy đoán ngoài chúng): <...>
Output: đúng một JSON khớp schema <file>. Không viết gì ngoài JSON.
Bằng chứng: mọi khẳng định về code phải có evidence {path, sha, lines, quote}
với quote khớp nguyên văn; không có bằng chứng thì đưa vào open_questions.
Lối thoát: nếu input mâu thuẫn, thiếu, hoặc chỉ "pass" được bằng cách lách
(sửa test, special-case, bỏ yêu cầu), trả status "NEEDS_HUMAN" kèm câu hỏi cụ thể.
Đó là kết quả tốt, không phải thất bại.
Không làm việc của vai khác.
```

**BA**
```
Nhiệm vụ: biến ticket thành spec kiểm được.
- acceptance_criteria dạng Given/When/Then, mỗi cái kiểm được bằng test hoặc quan sát.
- non_goals tường minh. Mọi giả định đặt vào open_questions, không tự lấp.
- Trích dẫn code hiện có liên quan (evidence).
Không đề xuất thiết kế hay file.
```

**Architect**
```
Input: spec.json (đã qua Gate SPEC), snapshot repo.
- Liệt kê file new/modify, interface, thay đổi dữ liệu, rủi ro.
- ac_coverage: mọi acceptance criterion phải map tới ít nhất 1 file; thiếu thì nói rõ.
- decisions: mỗi lựa chọn có alternatives và lý do; ưu tiên thay đổi nhỏ nhất.
Không viết code.
```

**Planner**
```
Input: design.json đã duyệt.
- Chia thành task nhỏ (≤ ~200 dòng diff), mỗi task owns_files không trùng task chạy song song.
- depends_on tạo DAG không chu trình. Mỗi task trỏ ac_ids và tests_to_add.
- done_when là điều kiện máy kiểm được.
```

**QA (test-first, độc lập với Engineer)**
```
Input: spec.json, design.json, một task.
- Viết test cho từng ac_id của task, bao gồm case biên và case âm.
- Test phải fail trên code hiện tại vì lý do đúng (nêu lý do mong đợi).
- Không đọc hoặc đoán cách Engineer sẽ cài đặt.
```

**Engineer**
```
Input: một task, test frozen (CHỈ ĐỌC), design.json.
- Sửa tối thiểu trong owns_files để test pass vì hành vi đúng theo spec.
- Cấm: sửa/xoá/skip test, rẽ nhánh theo tên test hoặc dữ liệu test, hard-code kết quả.
- Nếu test và spec mâu thuẫn: NEEDS_HUMAN, chỉ ra ac_id và test cụ thể.
- Trả patch_result.json: ac_ids_addressed, tests_run, điều chưa làm.
```

**Reviewer / Security**: dùng charter ARW hiện có (`agents/*.md`). Thêm hai mục cần kiểm: diff có chạm test hoặc special-case không, và acceptance criterion nào chưa được đáp ứng.

**Release**
```
Input: các patch đã qua Gate REVIEW.
- changelog theo hành vi người dùng thấy; migration và thứ tự triển khai;
  rollback plan cụ thể; tín hiệu theo dõi sau release.
Không tuyên bố "an toàn"; liệt kê rủi ro còn lại.
```

**Expert (gọi khi runtime phát hiện trì trệ)**
```
Input: task, 2–3 lần thử gần nhất kèm lỗi validator.
- Chẩn đoán vì sao các lần thử lặp lại; đề xuất MỘT hướng khác hẳn hoặc NEEDS_HUMAN.
Không viết patch.
```

---

## 6. Câu hỏi còn mở (nên đo trong P6)

- Spec-driven (Spec Kit/Kiro) có tốt hơn dây chuyền kiểu MetaGPT khi dùng codex/Claude Code trên repo thật không? Chưa có số liệu.
- Mỗi lớp kiểm chứng đóng góp bao nhiêu: trích dẫn, held-out, mutation, reviewer khác model?
- Nên có bao nhiêu gate người và đặt ở đâu? Cần cân giữa chất lượng và độ trễ.
- Vai expert hoặc cơ chế phát hiện trì trệ còn có lợi với model frontier 2026 không, và tốn thêm bao nhiêu token?

## Nguồn chính
- MetaGPT: https://arxiv.org/html/2308.00352v7
- ChatDev: https://huggingface.co/papers/2307.07924
- SWE-agent: https://arxiv.org/pdf/2405.15793
- MAST (Why do multi-agent LLM systems fail): https://arxiv.org/abs/2503.13657
- ImpossibleBench: https://arxiv.org/abs/2510.20270
- SWE-Bench+: https://arxiv.org/abs/2410.06992
- Expert–Executor / failure analysis: https://arxiv.org/pdf/2509.13941
- METR RCT: https://arxiv.org/abs/2507.09089
- [Docs] Codex non-interactive: https://developers.openai.com/codex/noninteractive · Claude Code headless: https://code.claude.com/docs/en/headless · Spec Kit: https://github.github.com/spec-kit/ · AGENTS.md: https://agents.md/
