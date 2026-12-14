# Review đúng cách: 5 câu hỏi và kế hoạch cải thiện ARW

> Nghiên cứu ngày 2026-11-23; mục 7–8 cập nhật 2026-11-24 từ run lặp 3 lượt. Đối chiếu code ARW (`main` @ d71e452), số liệu thật từ `arw retro --since 60`,
> `arw eval list`, `arw acceptance`, và các nguồn bên ngoài (link ở cuối).
> Ký hiệu: **[Đo]** = có số liệu từ nghiên cứu ngoài; **[ARW]** = đo trên chính run của mình;
> **[Docs]** = tài liệu/blog vendor, chưa kiểm; **[Đề xuất]** = suy luận của bản này.

---

## 0. Kết luận ngắn

1. **Vấn đề lớn nhất không phải là review chưa sâu mà là ta chưa chứng minh được output đúng.** [ARW]
   - `arw acceptance`: **0 run có feedback**. Chưa có finding nào được người thật giữ hay bỏ.
   - Precision trong `arw eval list` luôn là "100%", nhưng chỉ tính trên số ít finding đã gắn nhãn. Ví dụ run
     Luna mới nhất: 12 finding có nhãn, 30 chưa nhãn. Thực chất precision chỉ biết là nằm trong **28,6–100%**.
     (Từ 2026-11-23, CLI và dashboard hiện khoảng này bên cạnh con số chính.)
   - Recall dao động **7,7% → 53,8%** giữa các run gần đây (khác cấu hình, mỗi run chỉ chạy một lần). Đo lặp
     ngày 2026-11-24 (cùng tool, cùng 6 case, 3 lượt) cho **37% → 55,6%**: phần lớn chênh lệch cũ là nhiễu, và
     chính cách chấm cũng sai ở cả hai chiều (mục 7).
2. **Spec: ARW đã kiểm "đủ" theo tổ hợp, nhưng chưa kiểm "đủ" theo biến.** `spec.js` vét cạn mọi tổ hợp giá
   trị của các biến *đã khai báo* để tìm gap/contradiction. Nó không hỏi spec có **quên biến nào** không
   (role, trạng thái, tiền tệ, timezone, retry...). Đây chính là loại thiếu hay gặp nhất ở user story [Đo].
3. **Code legacy là bằng chứng của hành vi hiện tại, không phải requirement.** ARW đã có nguyên tắc này
   (`agents/ticket-analyst.md`, `agents/business-reviewer.md`). Còn thiếu một bước nối: **mỗi chỗ code cũ khác
   spec phải được một người xếp loại** (giữ hành vi cũ / sửa theo spec / bug cũ ngoài phạm vi).
4. **Design trước review: có, nhưng chỉ để chia việc, không phải để đối chiếu.** Planner dựng giả thuyết
   H1..Hn rồi chia unit. Coordinator viết "overview" *sau khi* review. Chưa có một **flow/design dự kiến**
   được đóng băng trước, để reviewer so code với nó.
5. **Security white-box gần như tắt mặc định.** Semgrep chỉ chạy khi repo có `.semgrep.yml`
   (`src/lib/static-evidence.js:59`). Checklist security có 3 dòng (CK-SC-1..3). Không có SCA (thư viện có CVE)
   và không có quét secret.
6. **Complexity chỉ là đếm dòng/nesting/nhánh cho refactor** (`src/lib/refactor.js:37-67`). Nó không dùng để
   **chọn chỗ review kỹ**. Theo nghiên cứu, complexity tĩnh dự đoán khả năng hiểu code kém [Đo]. Nên dùng
   complexity để **phân bổ công sức**, không biến nó thành finding.
7. **Feedback: chuẩn đúng là "hành động được + có bằng chứng + đúng chỗ".** Ở Microsoft, 34,5% comment review
   bị đánh giá không hữu ích [Đo]. Loại hữu ích nhất là lỗi chức năng, validation, logic, interface và hướng
   giải pháp; loại kém hữu ích nhất là doc và tổ chức code [Đo]. ARW đã đi đúng hướng (severity rubric, cấm
   style, `fix.asis/tobe`). Còn thiếu phân loại rõ "blocking / question / suggestion" và vòng đo acceptance.
8. **Khi import một repo, ARW chưa xây được hiểu biết nền về business** của code cũ và tài liệu nội bộ.
   - Hiện ARW chỉ đọc tài liệu *theo từng ticket*: Jira issue, tối đa 5 ticket liên kết, các trang Confluence mà
     ticket nhắc tới (≤10), và tìm Confluence theo mã ticket (≤5).
   - `profile.md` và checklist dự án đều do người viết tay.
   - Vì thiếu một **kho tri thức dự án** (rule cards từ code, đối chiếu với Confluence/Jira), reviewer không
     biết PR đang đổi một luật nghiệp vụ đã có. Xem mục 6.

---

## 1. Phân tích spec: thế nào là đúng, làm sao biết thiếu hay đủ, có nên theo code legacy?

### Hiện trạng ARW
| Bước | Ở đâu | Làm gì |
|---|---|---|
| Trích requirement | `src/lib/requirements.js` | Tier 1 parse mục AC. Tier 2 cho model trích, model thứ hai audit. Câu nào không quote được thì hạ thành `inferred`. Có phân loại rủi ro money/security/data. |
| Ý định khi PR không có ticket | `src/lib/pr-intent.js` | Đọc title/description/issue/commit, **không đọc diff** (đúng: spec đọc từ code chỉ lặp lại code). |
| Spec dạng bảng | `src/lib/spec.js` | Model khai báo biến, lớp giá trị và rule. Runtime kiểm phân hoạch, vét cạn gap/contradiction (≤64 tổ hợp), sinh boundary và review item. |
| So với code hiện tại | `agents/ticket-analyst.md` | Mỗi item: matches / differs / not_implemented / unknown. |

### Nghiên cứu nói gì
- Thiếu hay gặp nhất ở user story: **ý định mơ hồ, thiếu AC/luật validation, thiếu ràng buộc nghiệp vụ** [Đo, LOONA].
  Spec đúng cú pháp chưa chắc đã đủ để lên kế hoạch [Đo, MDPI Computers].
- Chấm "đủ" bằng một khung câu hỏi cố định (5W1H) cho kết quả tốt hơn hỏi tự do. Hiệu quả khác nhau theo model [Đo].
- LLM chấm "code có khớp requirement không" bị **overcorrection**: nó hay kết luận là không khớp, kể cả khi
  code đúng [Đo, arXiv 2603.00539]. Vì vậy verdict "fail" theo AC cần một bước kiểm độc lập.
- Code legacy: **characterization test ghi lại hành vi hiện tại, kể cả bug**. Hành vi đó chỉ thành spec sau
  khi một người xem và xếp loại "cố ý / bug / code chết" [Docs, Feathers].

### Trả lời câu hỏi
- **Spec đủ khi**:
  1. mọi biến ảnh hưởng tới kết quả đều được khai báo;
  2. mọi tổ hợp giá trị có kết quả (ARW đã làm);
  3. mọi kết quả kiểm được bằng một ví dụ cụ thể;
  4. mọi câu hỏi mở đã có người trả lời hoặc được ghi là ngoài phạm vi.
  ARW làm tốt (2), một phần (3), và (4) qua SPEC gate. Còn **thiếu (1)**.
- **Có làm giống business có sẵn trong legacy không?** Không mặc định. Code cũ là *bằng chứng hiện trạng*. Mỗi
  chỗ khác nhau giữa code cũ và spec là một **quyết định**, không phải một finding: giữ tương thích, sửa theo
  spec, hay bug cũ để riêng. Người quyết, ở SPEC gate.

### Ý tưởng
- **S1. Kiểm "biến bị quên" (dimension checklist).** [Đề xuất]
  - Runtime giữ một danh mục chiều nghiệp vụ theo loại rủi ro, dựa trên `classifyRisk`:
    - money: tiền tệ, làm tròn, thuế, hoàn tiền, giới hạn;
    - security: role, owner, tenant, trạng thái đăng nhập;
    - data: trạng thái cũ, migration, xóa mềm;
    - chung: null/empty, lặp lại/retry, đồng thời, timezone.
  - Model phải trả lời với mỗi chiều: "spec có nói (quote)" / "code hiện tại xử lý (file:line)" / "không ai nói → câu hỏi mở".
  - Validator bắt buộc trả lời **đủ mọi chiều**, giống cách `viewpoint-checks` đang bắt buộc với viewpoint.
- **S2. Biến nguồn: lấy biến từ code legacy, không lấy luật.** [Đề xuất]
  - Ticket analyst liệt kê các tham số, field và nhánh `if` mà code hiện tại dùng cho flow đó.
  - Biến nào code cũ phân nhánh mà spec không khai báo → câu hỏi mở bắt buộc.
  - Cách này dùng legacy để **phát hiện thiếu**, chứ không để định nghĩa đúng.
- **S3. Bảng "Legacy vs Spec" ở SPEC gate.** [Đề xuất]
  - Mỗi item `differs` hiện thành một dòng cần người chọn: `keep_legacy` / `follow_spec` / `legacy_bug_out_of_scope`.
  - Lựa chọn được bind hash như gate hiện tại.
  - Review sau đó chấm theo lựa chọn này. Nhờ vậy, trường hợp như ecommerce-jhipter#1 (bug stock cũ ngoài diff,
    đã bị DROP) sẽ được xếp loại trước, không thành finding nhiễu.
- **S4. Điểm "sẵn sàng" của spec, đo bằng con số, không phải model chấm.** [Đề xuất]
  - Gồm: % chiều có câu trả lời, số câu hỏi mở, % item có ví dụ, % item `inferred`.
  - Hiện trên dashboard. Review vẫn chạy khi điểm thấp, nhưng report ghi rõ là "review trên spec chưa đủ".
- **S5. Chống overcorrection khi một AC bị chấm "fail".** [Đề xuất]
  - Mỗi verdict `fail` theo AC phải có một ví dụ given/when/then với giá trị thật (charter đã yêu cầu).
  - Runtime đưa ví dụ đó vào repro (đã có `repro.js`): chạy được thì CONFIRMED, không chạy được thì giữ SUSPECTED.

---

## 2. Có làm design solution / flow trước khi review không?

### Hiện trạng
- Planner (`agents/planner.md`) dựng giả thuyết nghiệp vụ H1..Hn rồi chia unit B/T. Đây là **đọc ngược ý định**,
  không phải design dự kiến.
- Ticket analyst có mục "Implementation options and trade-offs", nhưng không được đóng băng thành chuẩn so sánh.
- Coordinator viết overview theo flow **sau** review.

### Nghiên cứu nói gì
- Ở Microsoft, phần lớn thời gian review là để **hiểu thay đổi và ngữ cảnh**, không phải để tìm lỗi. Công cụ
  hỗ trợ việc hiểu còn kém [Đo, Bacchelli & Bird].
- Lỗi thiết kế bắt ở giai đoạn design chỉ tốn một lần sửa; bắt sau release thì tốn cả chu trình [Docs, SDL/JFrog].
- Threat model nhẹ **theo từng thay đổi** (đặt trong PR/ticket) bắt được lỗi phổ biến sớm. Nhờ vậy, security
  review sâu chỉ cần tập trung vào quyết định rủi ro cao [Docs].

### Trả lời
Có, nhưng ở dạng **flow dự kiến tối thiểu**, không phải một tài liệu design dài:
- **Có ticket/spec:** sinh design *trước khi đọc diff*. Kết quả gồm: luồng gọi (entry point → service → persistence
  → side effect), ranh giới transaction, điểm dữ liệu đi qua ranh giới tin cậy, và các caller bị ảnh hưởng.
  Sau đó review = **so diff với flow dự kiến**. Chỗ lệch là manh mối mạnh nhất.
- **Không có ticket:** flow chỉ đọc ngược được từ diff, nên giá trị thấp hơn. Khi đó, dùng nó để giúp người
  review *hiểu*, đừng dùng làm chuẩn chấm.

### Ý tưởng
- **D1. "Expected flow" đóng băng trước review** (job loose, trước freeze). [Đề xuất]
  - Input: spec đã duyệt + code base (không diff).
  - Output (schema mới, hoặc mở rộng `analysis.schema.json`): danh sách bước, mỗi bước có `path:symbol` hiện tại
    và thay đổi kỳ vọng (`add / change / unchanged`), cộng với ranh giới transaction/trust.
- **D2. Unit "design drift"** (runtime, không cần model): so file/symbol mà diff chạm với file/symbol mà D1 dự kiến.
  - Có trong flow mà diff không chạm → câu hỏi "chưa implement?".
  - Diff chạm mà không có trong flow → "thay đổi không giải thích được" (planner đã có `gaps`, D2 làm nó có số).
- **D3. Threat model theo thay đổi** (chỉ khi rủi ro là security/data, hoặc diff chạm entry point, query hay
  deserialization).
  - Model liệt kê luồng dữ liệu vượt ranh giới tin cậy kèm `file:line`.
  - Với mỗi luồng, trả lời STRIDE ngắn gọn. Mỗi dòng trở thành một viewpoint check bắt buộc cho technical reviewer.
- **D4. Hiện flow trên PR page** (sơ đồ gọi + finding gắn vào bước). Đây là thứ giúp người review *hiểu* nhanh,
  cũng là phần tốn thời gian nhất theo Bacchelli & Bird.

---

## 3. Review functional, security white-box, complexity

### Hiện trạng
| Mảng | ARW có | Thiếu |
|---|---|---|
| Functional | business reviewer theo AC, technical reviewer theo 7 ưu tiên, viewpoint checks, impact checks theo caller, red-team mù, repro → CONFIRMED | recall thấp và nhiễu (7,7–53,8%); job ngắn (Luna đọc 1–2 lệnh/job, DeepSeek 5–10) |
| Security | CK-SC-1..3, technical reviewer mục 6 | semgrep chỉ chạy khi repo có config; không có ruleset mặc định; không SCA; không quét secret; không taint/dataflow |
| Complexity | `refactor.js` đo dòng/nesting/nhánh cho gợi ý refactor | không dùng để phân bổ công sức review |

Số liệu vận hành [ARW, 60 ngày, 12 run]:
- 476 call, trong đó **32% là repair**.
- Lỗi hàng đầu: quote không khớp dòng (245× ở coverage, 143× ở item_verdicts).
- 18 job kết thúc invalid sau mọi lần repair → review không đủ coverage.
- Repro chỉ đạt 29% ngay lần đầu.

### Nghiên cứu nói gì
- Benchmark AI code review trên PR thật cho kết quả **thấp hơn nhiều** so với dữ liệu tổng hợp: một nghiên cứu
  báo F1 0,066 trên PR thật, so với 0,847 trên PR tổng hợp [Đo, arXiv 2606.15689]. Recall công bố thường ở mức
  50–70%, precision 20–65% [Docs, vendor].
- SAST + LLM triage: LLM loại được phần lớn false positive của CodeQL/Semgrep. Trên OWASP Benchmark, tỷ lệ FP
  giảm từ >92% xuống 6,3% ở cấu hình tốt nhất [Đo, "Sifting the Noise"]. Mô hình lai (Semgrep + LLM) đạt
  precision 89,5%, LLM thuần chỉ 65,5% [Đo/Docs, SAST-Genius]. → **Công cụ tìm, LLM lọc**, không phải để LLM tự đi tìm lỗ hổng.
- Cognitive và cyclomatic complexity đều dự đoán khả năng hiểu code kém. Cognitive chỉ hơn một chút và gần như
  suy ra được từ các metric cũ [Đo]. → Dùng complexity để **chọn chỗ cần đọc kỹ**, đừng biến nó thành finding.

### Ý tưởng
- **F1. Sửa gốc lỗi repair, không thêm câu chữ vào prompt.** [ARW → Đề xuất]
  - 245+143 lỗi quote là cùng một bệnh: model chép dòng sai.
  - Cách sửa: runtime cho phép quote theo **anchor** (`path:line` + vài ký tự đầu), rồi tự điền nguyên văn. Hoặc
    canonicalize: tìm quote trong ±N dòng và tự sửa range.
  - Giữ nguyên invariant (mọi quote vẫn được kiểm với `git show`), chỉ bỏ vòng repair tốn kém.
  - Lợi ích: ~30% call thoát khỏi vòng repair; 18 job invalid → có coverage.
- **F2. Độ sâu đọc bắt buộc cho Luna** (đúng memory "Luna quality first").
  - Mỗi viewpoint/caller phải trích ít nhất một quote từ **file ngoài diff** (caller, config, định nghĩa dữ liệu).
  - Validator từ chối verdict `pass` chỉ dựa trên dòng trong diff.
  - Hai miss của Luna so với DeepSeek (vnstock#1, Mindustry#12707) đều là lỗi nằm **ngoài diff**.
- **SEC1. Security baseline mặc định, chạy offline:**
  - semgrep với ruleset đóng gói trong repo ARW (`config/semgrep/`, hash cùng policy), không cần repo có config;
  - quét secret trên diff (gitleaks hoặc regex nội bộ);
  - SCA khi đổi manifest (`pom.xml`, `requirements*.txt`, `package.json`): OSV offline DB hoặc `osv-scanner`.
  Kết quả là **lead**, giống static evidence hiện nay.
- **SEC2. LLM chỉ triage hit của công cụ.**
  - Mỗi hit có một job nhỏ: "reachable từ entry point không? input có tới đây không?", kèm quote.
  - Hit được giữ đi qua red-team như finding thường. Hit bị loại vẫn hiện trong report là "đã triage", không biến mất.
- **SEC3. Mở rộng checklist security:** CK-SC-4 deserialization, CK-SC-5 SSRF/URL do user cung cấp, CK-SC-6 path
  traversal, CK-SC-7 IDOR (owner/tenant check), CK-SC-8 mass assignment, CK-SC-9 CSRF/CORS khi đổi config.
  Mỗi dòng là một viewpoint có trích dẫn.
- **CX1. Complexity dùng để phân bổ, không để chấm.**
  - Với mỗi method bị đổi: tính `Δbranches`, `Δnesting`, độ dài, số caller (đã có từ impact) và churn lịch sử
    (`git log` số lần sửa).
  - Method "nóng" (rủi ro cao) được thêm unit riêng, effort cao hơn, và **bắt buộc có test boundary** (CK-TS-3).
- **CX2. Complexity tăng mạnh mà không có test mới** → finding `test_gap` (P4, suggestion). Không bao giờ chặn verdict.

---

## 4. Feedback thế nào là đúng?

### Chuẩn (từ nghiên cứu + rubric ARW)
Một comment tốt có **đủ 6 phần**:
1. **Loại**: blocking (bug/requirement) · question (spec không nói) · suggestion (test/process/refactor) · praise (hiếm dùng).
2. **Chỗ**: `file:line` trên head, nằm trong diff hoặc chỉ rõ là caller ngoài diff.
3. **Kịch bản cụ thể**: input/trạng thái → kết quả sai, kèm giá trị thật.
4. **Căn cứ**: AC id, checklist id, hoặc "phán đoán kỹ thuật" (chỉ tối đa P2).
5. **Mức chắc chắn**: SUSPECTED / CONFIRMED (test đỏ trên head) / UNRESOLVED.
6. **Cách sửa**: `asis → tobe` ngắn, hoặc một câu hỏi để tác giả trả lời.

Không nên comment: style/naming, "có thể cân nhắc..." mà không có kịch bản, và bug cũ ngoài diff (để vào
mục riêng "pre-existing", không chặn). Comment hữu ích nhất là về lỗi chức năng, validation, logic, interface
và hướng giải pháp [Đo, OpenDev].

### Hiện trạng
ARW đã có (3)(4)(5)(6) và cấm style. Còn thiếu:
- phân biệt rõ **question** với **finding** (spec im lặng thì hiện chỉ là `cannot_determine` / P3 inferred);
- mục **pre-existing** tách riêng;
- **dữ liệu acceptance = 0**.

### Ý tưởng
- **FB1. Loại comment trong schema** (`kind: defect | question | suggestion | pre_existing`).
  - `question` không có severity và không chặn, nhưng hiện ở đầu report.
  - `pre_existing` cần chứng minh dòng đó đã có ở base (`git show base:path`) — runtime kiểm được.
  - Cần theo recipe packet field: schema + validate + prompts + fixtures.
- **FB2. Giới hạn số comment *hiển thị*, không giới hạn số check.**
  - Report đầu tiên chỉ hiện P1/P2 và question. P3/P4 gom vào phần mở rộng.
  - Meta thấy review chậm >5% khi đổ thêm đề xuất AI cho reviewer, và hết chậm khi chỉ cho tác giả thấy [Đo].
- **FB3. Đóng vòng feedback** (quan trọng nhất, xem mục 5): mỗi finding đã publish phải có kết cục
  kept/edited/dropped kèm **lý do drop** (sai / đúng nhưng không quan trọng / ngoài phạm vi / trùng). Lý do drop
  sẽ thành nhãn eval.

---

## 5. Làm sao chứng minh output review là đúng?

Không có một bằng chứng duy nhất. Cần **bậc thang bằng chứng** cho từng finding, và **đo hệ thống** trên một corpus.

### Bậc thang cho từng finding (ARW đã có phần lớn)
| Bậc | Nghĩa | ARW |
|---|---|---|
| L0 | model nói | không được tin |
| L1 | quote khớp `git show sha:path` | có (validator) |
| L2 | red-team mù không bác được | có (`rebuttal`) |
| L3 | test **đỏ trên head**, cùng test **xanh trên base hoặc trên bản sửa** | có một nửa: chỉ có "đỏ trên head" |
| L4 | người giữ comment / tác giả sửa theo | thiếu dữ liệu |

Nghiên cứu: một test chỉ đáng tin khi **fail trước – pass sau**. Test pass ở cả hai phía là test vô nghĩa. Ngay
cả model mạnh cũng chỉ đạt <16% ở việc sinh test fail-to-pass [Đo, TestExplora]. Một biến thể đáng dùng: chạy
code gốc và code đã sửa (`fix.tobe`) trên cùng test. Gốc fail, sửa pass → chấp nhận. Cả hai pass → coi là style.
Cả hai fail → đưa cho người [Đo, arXiv 2603.00539].

### Đo hệ thống
- **Recall** trên corpus có nhãn (Martian + SZZ đã có 35 case).
- **Precision thật**: mỗi finding chưa có nhãn phải được người gắn nhãn `true / false / not_important` trước khi
  báo precision. Hiện con số "100%" là giả.
- **Ổn định**: chạy lại cùng case ≥3 lần, báo khoảng dao động. Hiện một thay đổi 27→31/95 vẫn nằm trong nhiễu.
- **Acceptance thật** trên PR của chính bạn (`arw feedback`).

### Ý tưởng
- **P1. Repro hai phía (L3 đầy đủ).**
  - Test phải fail trên head và pass trên base (với bug do diff gây ra) hoặc pass khi áp `fix.tobe` (với bug cũ).
  - Fail ở cả hai phía → chỉ là `REPRODUCED_UNSCOPED`, không phải CONFIRMED.
  - Việc này cũng sửa lỗi UX "repro với expected sai vẫn tính là REPRODUCED" trong backlog.
- **P2. Precision có mẫu số.** *(đã làm 2026-11-23)*
  - Mọi chỗ in precision giờ kèm khoảng `range lo–hi%`. lo = coi mọi finding chưa nhãn là sai, hi = coi là đúng.
  - Gắn nhãn bằng `arw eval blind` / `blind-import` (đã có sẵn): finding được trộn và giấu nguồn.
  - Đây là thay đổi tool: context cũ cần refresh.
- **P3. Chạy lặp + khoảng tin cậy.** *(đã có sẵn, chỉ cần dùng)*
  - `arw eval run --repeat k` báo mean ± sd theo case và độ ổn định giữa các lần lặp.
  - `arw eval compare` có McNemar và bootstrap 95% CI, và từ chối so hai run chạy trên tool khác nhau.
  - Còn thiếu là **thói quen**: chưa run nào dùng `--repeat` > 1.
- **P4. Bộ "bẫy" (seeded bugs).** Cấy lỗi đã biết vào PR thật, kiểu mutation: đổi `>=` thành `>`, bỏ
  `@Transactional`, bỏ check quyền. Recall trên lỗi cấy là thước đo rẻ, không cần nhãn người, và đo được từng
  viewpoint. Branch `scenarios-k1-k2` đã có `mutate.js` để tái sử dụng.
- **P5. Acceptance trên PR thật của bạn** là thước đo cuối. Mục tiêu đặt trước: ≥60% P1/P2 được giữ, <20% bị
  drop vì "sai". Dưới ngưỡng đó, không thêm tính năng mà quay lại F1/F2.

---

## 6. Kiến thức nền của repo: quét business trong code cũ và tài liệu nội bộ

### Hiện trạng
| Nguồn | ARW đọc lúc nào | Ở đâu |
|---|---|---|
| Jira issue + ticket liên kết | chỉ khi có ticket cho PR (tối đa `ARW_LINKED_ISSUES`=5) | `src/lib/jira.js:199-207` |
| Trang Confluence | chỉ trang mà ticket nhắc tới (≤10) + tìm theo mã ticket (≤5), qua MCP | `src/lib/ticket-mcp.js:12-20` |
| Code cũ | chỉ quanh diff: impact/caller (độ sâu 3, ≤40 symbol), ticket analyst theo từng item | `src/lib/evidence-pack.js`, `src/lib/impact.js` |
| Hiểu biết dự án | `profile.md` (ngữ cảnh) + `checklist.md` (PRJ-*), **người viết tay** | `src/lib/project-policy.js` |
| Setup repo | `arw sandbox discover`: chỉ cách build/test, không có nghiệp vụ | `src/lib/discovery.js` |

Hệ quả:
- **Một PR không có ticket thì không có tài liệu nào.** Một PR đổi luật đã ghi ở Confluence mà ticket không
  nhắc trang đó thì reviewer cũng không biết.
- **Thay đổi âm thầm** ("silent behaviour change", đã có trong charter business reviewer) chỉ bắt được khi
  reviewer tình cờ đọc đúng caller.
- Mỗi review phải hiểu lại hệ thống từ đầu. Tốn token, và đây cũng là lý do Luna chỉ đọc nông.

### Nghiên cứu nói gì
- **Trích business rule từ code legacy bằng LLM là làm được, nhưng chưa đủ để tin ngay.**
  - COBRAIN (EASE 2025, COBOL): LLM đạt F1 0,73 so với ground truth, rule-based chỉ 0,59. Người dùng thấy rule
    do LLM viết dễ hiểu hơn [Đo].
  - Pipeline lai parser + data-flow + LLM ở ngành tài chính đạt 93% khớp với rule do chuyên gia viết [Đo,
    một nghiên cứu, chưa lặp lại].
  - Bài học: **cấu trúc do parser tìm, LLM chỉ diễn đạt**. Đúng triết lý "model đề xuất, runtime quyết" của ARW.
- **Wiki/tài liệu sinh từ repo cần kiểm theo thực thể.**
  - DocAgent đo độ trung thực bằng cách so mọi tên class/method nhắc trong tài liệu với code graph [Đo].
  - CodeWiki/SWD-Bench chấm tài liệu bằng bộ câu hỏi: tài liệu tốt là tài liệu giúp trả lời đúng câu hỏi về repo [Đo].
  - Tài liệu chi tiết tới mức hàm tốt hơn tài liệu mức module [Đo, SWD-Bench].
- **Tài liệu nội bộ cũ và mâu thuẫn là chuyện bình thường.**
  - Cùng một tài liệu thường có nhiều bản. RAG thường chọn bản *gần nghĩa nhất* chứ không phải bản *mới nhất* [Docs].
  - Cách làm được khuyên dùng:
    - kèm ngày sửa cuối khi trích dẫn;
    - phát hiện mâu thuẫn **trước** khi đưa vào model, hiện cả hai bản kèm ngày;
    - nối Jira key → PR đã merge, để biết tài liệu nào đã lỗi thời [Docs].
  - Nội dung trang/ticket phải coi là **dữ liệu không tin cậy** (prompt injection) [Docs].

### Thiết kế đề xuất: Project Knowledge Base (KB)
Nằm ở `config/projects/<owner>/<name>/kb/`. Thư mục này đã gitignored, hợp với dữ liệu nội bộ vì repo ARW là public.

- **K1. Quét code lúc import (`arw kb build --repo o/n`).**
  - **Runtime tìm cấu trúc, không dùng model:**
    - entry point: controller/route, `@Scheduled`, listener/consumer, CLI;
    - entity/bảng, enum trạng thái, hằng số nghiệp vụ, khóa config;
    - chỗ có rule: validation (`@NotNull`, `if … throw`), chuyển trạng thái, phép tính tiền/ngày.
    - Có sẵn `java-ast.js`/`JavaIndex.java`/`impact.js` cho Java; Python dùng `ast`.
  - **Model viết "rule card" cho từng flow** (job loose, có validator), mỗi card gồm:
    - `BR-<n>`: phát biểu luật (given/when/then);
    - flow/entry point;
    - quote `path:line` @sha;
    - biến và giá trị liên quan;
    - test đang khóa luật đó (từ `impacted-tests`).
  - **Validator** kiểm từng quote, và kiểm mọi symbol nhắc tới có tồn tại (kiểu DocAgent). Quote sai thì card bị loại.
  - **Nhãn:**
    - `CODE_ONLY`: chỉ có code;
    - `TESTED`: có test khóa luật đó;
    - `DOCUMENTED`: khớp với tài liệu (K2);
    - `CONFLICT`: tài liệu nói khác.
- **K2. Quét tài liệu nội bộ (`arw kb docs --space X --project Y`).**
  - Dùng lại kết nối Jira REST/MCP sẵn có, thêm **truy vấn theo space/label/CQL** thay vì chỉ theo mã ticket.
  - Mỗi trang/ticket lưu snapshot gồm: id, version, ngày sửa cuối, người sửa, hash nội dung.
  - Model trích "doc claim" có quote, được kiểm với snapshot giống như kiểm `input`.
  - **Runtime nối claim ↔ card** (theo symbol, tên bảng/field, thuật ngữ trong glossary), rồi xếp loại:
    `agree` / `conflict` / `doc_only` (code không có, có thể chưa làm hoặc đã bỏ) / `code_only` (luật không ai ghi lại).
  - Mâu thuẫn giữa hai tài liệu hiện **cả hai kèm ngày**. Model không được tự chọn bản nào đúng.
- **K3. Người duyệt, giống SPEC gate.**
  - KB là **ngữ cảnh, không phải authority** (như `profile.md`).
  - Người có thể **thăng hạng** một card thành viewpoint `PRJ-BZ-<n>` trong `checklist.md`, với `source:` là
    `path:line` hoặc link trang. Chỉ khi đó card mới được làm căn cứ cho P1.
  - Mỗi `conflict` cần người chọn: code đúng / tài liệu đúng / cả hai cũ.
- **K4. Tự phát hiện lỗi thời (không cần model).**
  - Mỗi card bám vào các dòng code đã quote. Khi code đổi (`git log` từ sha đã quét), runtime kiểm lại quote:
    không khớp thì card `STALE` và được quét lại riêng card đó.
  - Trang Confluence có version mới thì claim của trang đó `STALE`.
  - Đây chính là cơ chế quote check sẵn có của ARW, dùng thêm vào việc khác.
- **K5. Dùng KB ở đâu.**
  - **Review:**
    - runtime chọn card có symbol/file nằm trong diff hoặc trong caller bị ảnh hưởng, rồi đóng băng vào context;
    - business reviewer phải trả lời từng card: `preserved` / `changed_as_intended` (có AC) / `changed_silently`;
    - `changed_silently` trên card `TESTED`/`DOCUMENTED` là finding có bằng chứng mạnh.
  - **PR không có ticket:** `pr-intent` dùng thêm card và trang liên quan. Trang Confluence trở thành căn cứ,
    thay cho chỗ trước đây chỉ có mô tả PR.
  - **Spec:** S2 (biến lấy từ legacy) đọc từ KB thay vì quét lại. Ticket analyst nhận sẵn card của flow.
  - **Dashboard:** trang "Business map" liệt kê flow → card → tài liệu → test, kèm số `conflict`/`code_only`/`stale`.
    Đây cũng là sản phẩm phụ có giá trị cho onboarding.
- **K6. Đo KB đúng hay sai.**
  - **Precision card:** người kiểm mẫu ngẫu nhiên 30 card/repo, ghi đúng/sai/mơ hồ. Dưới 80% thì chưa cho KB vào review.
  - **Bộ câu hỏi:** 20 câu "luật X xử lý thế nào khi Y" do người viết. So câu trả lời có KB và không có KB (kiểu SWD-Bench).
  - **Hiệu quả cho review:** chạy eval cùng case với/không có KB (`ARW_KB=on|off`). Xem recall các lỗi loại
    "silent behaviour change" và số lệnh đọc mỗi job.
- **Giới hạn và rủi ro.**
  - Repo lớn quét lâu: quét theo entry point và package nghiệp vụ trước. Phần chưa quét ghi thành **gap** trong
    KB, không im lặng (đúng invariant "work dropped is a gap").
  - Tài liệu nội bộ là dữ liệu riêng: chỉ lưu trong thư mục gitignored. Không bao giờ đưa vào `runs/` dùng cho
    eval công khai.
  - Thêm KB vào context thay đổi frozen hash: context cũ phải refresh. Cần ghi rõ trong commit.

---

## 7. Các run nói gì (repeat3b, 2026-11-24)

Run `20261123-230429Z-repeat3b-luna-multi`: 6 case, Luna effort medium, multi-agent, `--repeat 3`, 500 call,
không dính usage limit. Phân tích từng nhãn bằng cách so finding với nhãn ở từng lượt.

### 7.1 Nhiễu
- Recall từng lượt: **37% → 55,6% → 40,7%** (10, 15, 11 trên 27 nhãn), trung bình 44,4%.
- Baseline pilot2 (51,9%, 1 lượt) nằm trong khoảng này: đó là lượt may, không phải tool tốt hơn.
- Hệ quả: trên bộ 6 case này, một thay đổi phải tăng **hơn ~10–15 điểm** (đo bằng `--repeat 3`) mới
  phân biệt được với nhiễu. Muốn thấy cải thiện nhỏ hơn thì cần nhiều case hơn, không phải nhiều lượt hơn.
- Gộp 3 lượt (tìm được ít nhất một lần): 15/27 = 55,6%. Khoảng cách 44,4% → 55,6% là phần "model thấy được
  nhưng không đều".

### 7.2 Thước đo đang sai ở cả hai chiều [ARW]
| Case | Chuyện gì xảy ra | Hệ quả |
|---|---|---|
| appsmith-817d146c | 8 nhãn E1–E8 là 8 hunk của **một** bản sửa ("sanitizer chạy thời gian tuyến tính", tức ReDoS). Không finding nào nói về regex hay hiệu năng. 4 nhãn "tìm được" là do finding về ISODate timezone có evidence trùng dòng 139, 492–509. | Recall 50% là ảo; lỗi thật 0/3 |
| mindustry-bfa31bf1 | 4 nhãn là 4 hunk của một bản sửa (% yield hiển thị sai). E1 (dòng 18) chỉ là gộp khai báo field. Finding rải 10+ khoảng dòng nên dễ trúng. | Recall 75% bị thổi phồng |
| martian-keycloak-1 M1 | Cả 3 lượt đều có finding "UsernameForm gọi helper thiếu tham số", đúng M1. Scorer không tính vì không có keyword riêng của M1 (`usermodel`); keyword chung bị chia cho M2. | Bị tính sót 2/3 lượt |
| martian-sentry-5 M5 | Cả 3 lượt đều có "age/timestamp = 0 lọt qua kiểm tra loại trừ", đúng M5. Keyword là chuỗi literal `age=0`, `initial_data`. | Bị tính sót 3/3 |
| martian-sentry-5 M4 (lượt 3) | "Feature-enabled dashboard tables discard query results" chính là M4, nhưng thiếu keyword `tablewidgetvisualization`. | Bị tính sót 1/3 |

Kết luận: **sửa thước đo trước khi sửa reviewer.** Nhãn sinh bằng SZZ (mỗi hunk một nhãn, khớp theo dòng)
thưởng cho finding rải nhiều dòng và không kiểm chủ đề. Nhãn prose (khớp theo keyword literal) phạt finding
diễn đạt khác chữ. Mọi so sánh trước đây trên các case này đều chịu sai số đó.

### 7.3 Model thực sự bỏ sót gì
| Nhãn | Loại lỗi | Model có finding trên file đó không |
|---|---|---|
| appsmith (bản sửa ReDoS) | regex backtracking / độ phức tạp thời gian | có, nhưng không nhìn hiệu năng |
| sentry-5 M1 | trả `HttpResponse` trong endpoint DRF cần `Response`: **hợp đồng framework** | có (5 finding) |
| sentry-5 M2 | ghi `validated_data.get('detector_type')` thay vì `'type'`: **khóa ghi ≠ khóa đọc** | không có finding trên `detector.py` |
| sentry-5 M3 | `zip(error_ids, events.values())` giả định thứ tự dict: **giả định thứ tự** | có (2 finding) |
| keycloak-36880 M4 | `getResourceTypeResource` có thể trả null → NPE: **giá trị trả về có thể null** | có |
| keycloak-36880 M1 | listener dọn permission vẫn gác bằng cờ V1 (model thấy cờ V1 ở chỗ khác, không thấy ở listener) | một phần |
| sentry-80168 M3 | hằng số sai trong **file test** (`group_2` = 6, phải là 10) | **không finding nào trên file test** |
| sentry-80168 M2, keycloak-36880 M5 | docstring cũ, method private không dùng (mức Low/cleanup) | ARW cố ý không báo loại này |

Ngoài ra:
- **sentry-5 là case tốn nhất:** 42 unit (20 business, 12 technical), 251/500 call, mỗi lượt 28–40 finding,
  17 trong số đó là P4 "thiếu test". Ở lượt 1, 26/40 finding là `not_challenged` (red-team không xét).
- **F1/F2 cũ đã có tác dụng:** tỷ lệ attempt phải repair còn **15%** (trước 32%), Luna đọc trung bình
  **5,9 lệnh/call** (trước 1–2). Quote cuối cùng bịa: 0/489.

---

## 8. Lộ trình (sửa lại theo số liệu mục 7)

**Bước A: thước đo đúng (không tốn call model, làm ngay)**
- A1. **Nhãn theo defect, không theo hunk.** Mỗi nhãn là một lỗi: prose + keywords + danh sách hunk làm anchor.
  Bỏ hunk chỉ là format/comment/khai báo. Làm lại appsmith-817d146c và mindustry-bfa31bf1 trước, rồi rà các
  case SZZ còn lại (`source.kind: szz`). Người xác nhận, như trường `confirmed` hiện có.
- A2. **Khớp theo dòng phải kèm chủ đề.** Nhãn dòng chỉ khớp khi evidence *chính* (đầu tiên) của finding trùng
  dòng, hoặc có thêm keyword. Finding rải nhiều khoảng dòng không được tính trúng chỉ nhờ một khoảng.
- A3. **Danh sách "suýt trúng" trong scorecard.** Finding nằm đúng file của nhãn nhưng không khớp → in ra để
  người gắn `anchors` (cơ chế đã có trong `assignProse`). Script phân loại FOUND/NEAR/NONE đã chạy được thủ công.
- A4. **Nhãn Low/cleanup** (docstring, code chết) tách khỏi recall chính, báo riêng. ARW cố ý không báo loại này
  (nghiên cứu: comment về doc/tổ chức code ít hữu ích nhất).
- A5. `arw eval rescore` các run cũ (pilot2, repeat3b) với nhãn mới. Viết test hồi quy trước cho 3 sự cố ở 7.2.
- A6. Mở rộng bộ đo: 6 case → 12–15 case (đã có 35 case Martian + SZZ), `--repeat 2`. Nhiều case giảm nhiễu
  tốt hơn nhiều lượt.
- A7. (người) gắn nhãn blind 40 finding + các finding "suýt trúng"; `arw feedback` trên 3–5 PR thật.

**Bước B: nhắm đúng các lỗi bị sót (tool change, context cũ cần refresh)**
- B1. **Viewpoint kỹ thuật bắt buộc cho từng method bị đổi** (không cap, đúng "quality before cost"):
  - giá trị trả về có thể null/empty được dùng mà không kiểm (keycloak M4);
  - hợp đồng framework: kiểu trả về, decorator, lớp cha mong đợi gì (sentry-5 M1);
  - khóa ghi và khóa đọc của cùng dict/payload/serializer phải khớp (sentry-5 M2);
  - giả định thứ tự: zip, dict, set, query không ORDER BY (sentry-5 M3);
  - cờ tính năng / điều kiện gác: mọi chỗ cùng nhánh dùng cùng cờ (keycloak-36880 M1).
  Mỗi viewpoint trả verdict có quote; runtime từ chối `pass` không có quote (như impact checks).
- B2. **File test trong diff được review như code:** hằng số/expected trong test phải khớp fixture và kịch bản
  (sentry-80168 M3). Hiện test chỉ được xem ở góc "đủ coverage chưa".
- B3. **Hiệu năng/ReDoS:** regex mới hoặc bị đổi trong diff → check bắt buộc về backtracking và độ phức tạp theo
  input; thêm rule semgrep ReDoS vào baseline SEC1 (appsmith).
- B4. **Giảm chập chờn:** thử chạy mỗi unit technical 2 lần với góc nhìn khác (cùng model), runtime gộp trùng.
  Số liệu: gộp 3 lượt được 55,6%, trung bình một lượt 44,4%. Đo cả cost; giữ nếu recall tăng vượt nhiễu.
- B5. **PR lớn (sentry-5):** gom unit theo feature, gộp P4 "thiếu test" theo feature trong runtime, để red-team
  xét mọi finding từ P3 trở lên (hiện 26/40 `not_challenged`). Trước khi đổi, đo unit nào thực sự cho TP.
- Đo: thước đo Bước A trên 12–15 case, `--repeat 2–3`, `eval compare` với run sau Bước A.

**Bước C: bằng chứng mạnh hơn.** P1 repro hai phía; P4 bộ lỗi cấy (đo rẻ từng viewpoint B1, không cần nhãn người).

**Bước D: kiến thức nền của repo, rồi spec và design.** Như mục 6: K1+K4 → K6 → K2+K3 → K5; S1–S3; D1–D2.

**Bước E: security và complexity.** SEC1 (gồm ReDoS ở B3) → SEC2 → SEC3; D3; CX1.

**Bước F: feedback.** FB1, FB2, FB3.

Nguyên tắc chung: mỗi ý tưởng phải **có test hồi quy trước** (`incident-to-regression`) và **một con số kỳ vọng**
trên thước đo của Bước A. Không vượt nhiễu thì gỡ ra.

---

## 9. Phân tích requirement: phương pháp thường dùng (có ticket / không có ticket)

> Research 2026-11-24. Đánh giá hiện trạng ARW ở cuối mục.

### 9.1 Có requirement (ticket, AC)
| Phương pháp | Làm gì | Bằng chứng |
|---|---|---|
| **Chấm chất lượng requirement trước khi review** | Kiểm tiêu chí cú pháp, ngữ dụng, ngữ nghĩa (QUS: 13 tiêu chí, công cụ AQUSA). Heck & Zaidman gom thành 3 nhóm: đầy đủ, đồng nhất, nhất quán/đúng. | [Đo] Phần cú pháp tự động được; phần ngữ nghĩa vẫn cần người. LLM có sẵn **không đáng tin** khi tìm lỗi "thiếu" (benchmark "Two Truths and a Lie"). Nhưng dùng LLM gợi ý requirement ngầm cho **recall cao hơn analyst**, và tốt nhất khi kết hợp với người (ESEM 2026). |
| **Example mapping / Specification by Example** | Rule → ví dụ cụ thể → câu hỏi. Thiếu sót lộ ra khi thảo luận ví dụ, đặc biệt ví dụ biên. | [Docs] Thực hành BDD phổ biến (three amigos). ARW đã cơ giới hoá một phần bằng decision table trong `spec.js`. |
| **Truy vết AC ↔ code** | Nối từng AC với đoạn code thực hiện nó. | [Đo] Các nghiên cứu (R2Code, …) tập trung vào khôi phục liên kết, chưa vào việc kiểm AC đúng hay sai. |
| **Chấm tuân thủ ticket (công cụ thương mại)** | CodeRabbit: addressed / not addressed / unclear. Qodo: Fully / Partially / Not compliant / **Requires verification**. Chỉ issue mà PR nhắm tới mới bị chấm; issue chỉ nhắc tới là ngữ cảnh. | [Docs] Có trạng thái "cần kiểm thêm" chứ không ép đúng/sai. |
| **LLM tự phán code đúng spec hay không** | Đọc spec + code, trả verdict. | [Đo] **Không đáng tin:** prompt càng phức tạp, model càng hay bác code đúng ("overcorrection"); lý do đưa ra thường không đỡ được verdict (arXiv 2603.00539, 2508.12358). |
| **Biến intent thành oracle chạy được** | Từ AC/mô tả, sinh test hoặc assertion chạy trên **cả bản cũ lẫn bản mới**, rồi so hành vi. | [Đo] PatchGuru: 400 PR, 39 cảnh báo, precision 0,62, 24 lỗi thật (12 lỗi chưa ai biết, 11 đã được sửa), ~9 phút và $0,07/PR. Testora: 11/13 regression báo lên được dev xác nhận. |

### 9.2 Không có requirement
| Phương pháp | Làm gì | Bằng chứng |
|---|---|---|
| **Suy intent từ văn bản quanh PR** | Tiêu đề, mô tả, commit, issue liên kết, thảo luận (không lấy từ diff). | [Đo] Meta ARCTIC: dự đoán intent được người duyệt chấp nhận 90,2%; đo "drift" giữa intent và code. Sphinx, SpecRover dùng cách tương tự. Khuyến nghị: intent suy ra chỉ là **tư vấn**, không được chặn PR. |
| **Phân loại loại thay đổi trước** | feature / bugfix / refactor / chore → dùng để định hướng review. | [Đo] RAG review (MDPI 2026). Với refactor, requirement chính là "hành vi không đổi". |
| **Diff hành vi + phân loại có chủ đích hay không** | Sinh test chạy trên base và head; mỗi khác biệt được xếp "có chủ đích" (khớp intent) hoặc "vô tình" (regression). | [Đo] Testora, PatchGuru (như trên). Đây là cách đo **requirement ngầm** ("những gì không được đổi") mà không cần ai viết ra. |
| **Diff ngữ nghĩa / invariant** | Rút invariant có khả năng đúng ở từng method, so giữa hai phiên bản (Getty); spec gắn với từng commit (DeltaSpec). | [Đo] Giúp reviewer thấy thay đổi hành vi; DeltaSpec bắt được regression. |
| **Tách PR gom nhiều việc** | Chia thay đổi thành từng mối quan tâm trước khi review (CoRA, ColaUntangle). | [Đo] 11–40% commit bị "rối". Thí nghiệm có đối chứng: tách ra thì **ít báo nhầm hơn** và reviewer tìm ngữ cảnh nhiều hơn. |
| **Thực hành con người (Google)** | Mô tả CL phải nói làm gì và khác trước thế nào; reviewer xét design và code health. Thiếu mô tả thì hỏi tác giả. | [Docs] google/eng-practices. |

### 9.3 Điểm chung của cả hai trường hợp
1. **Requirement viết ra luôn thiếu phần "những gì không được đổi".** Cả hai trường hợp đều cần một lớp requirement
   ngầm: hành vi cũ giữ nguyên, hợp đồng với caller, API công khai, hiệu năng, bảo mật.
2. **Đừng để LLM tự chấm "đúng spec".** Chấm bằng bằng chứng chạy được (oracle hai phía) hoặc quote. Không chắc thì
   trả "cần kiểm thêm", không ép pass/fail.
3. **Intent suy ra chỉ là giả thuyết.** Dùng để định hướng và sinh oracle, không dùng làm căn cứ chặn PR khi chưa
   có người xác nhận.
4. **PR một mối quan tâm thì review tốt hơn.** Tách trước rồi mới suy intent.

### 9.4 Đối chiếu với ARW
| Thực hành | ARW hiện tại | Khoảng trống |
|---|---|---|
| Intent từ văn bản, không từ diff | ✅ `pr-intent.js` | Eval không chạy phần này (PR local bị bỏ qua: `pr-review.js:362`) |
| Intent là tư vấn, người xác nhận | ✅ nhãn unconfirmed, SPEC gate, `ARW_PR_INTENT=confirm` | — |
| Chất lượng requirement | Một phần: `spec.js` tìm gap/contradiction theo tổ hợp | Có mâu thuẫn giả (vnstock#1 R1/R3); chưa kiểm tiêu chí QUS mức cú pháp; chưa hỏi biến bị quên |
| Trạng thái "cần kiểm thêm" | ✅ `cannot_determine` | Verdict `pass` không cần kịch bản thử; 28/32 pass, 0 fail trên 4 PR thật |
| Oracle chạy hai phía | Một nửa: repro chỉ "đỏ trên head" | Chưa sinh test từ AC/intent chạy trên base và head |
| Requirement ngầm ("không được đổi") | Chỉ qua impact/caller checks | Chưa có lớp riêng; refactor chưa được kiểm "hành vi giữ nguyên" |
| Phân loại loại thay đổi | Planner chia unit business/technical | Chưa phân loại feature/refactor/bugfix để chọn cách kiểm |
| Tách PR nhiều việc | Không | sentry-5: 1 giả thuyết, 20 business unit, 251 call |

### 9.5 Đề xuất (thứ tự)
- **RQ1. Đo được đã** (thuộc Bước A): lưu mô tả PR và issue liên kết vào file case để eval chạy pr-intent; A/B
  `ARW_PR_INTENT=review|off`. Thêm chỉ số kiểu ARCTIC: người chấm intent suy ra đúng / sai / thiếu.
- **RQ2. Phân loại + tách thay đổi trước khi suy intent.** Runtime gom file/hunk theo commit, module và tham chiếu
  chéo; model chỉ đặt tên và mô tả nhóm (giống CoRA). Mỗi nhóm có loại (feature/bugfix/refactor/chore) và giả thuyết riêng.
- **RQ3. Lớp requirement ngầm do runtime sinh** từ dữ kiện của diff: symbol public bị bỏ/đổi, signature đổi, regex
  mới, endpoint đổi, nhóm loại refactor. Mỗi cái thành item bắt buộc có verdict kèm quote (trùng B1–B3 ở mục 8).
- **RQ4. Oracle hai phía từ intent (kiểu PatchGuru/Testora).** Với mỗi AC hoặc claim của intent: sinh assertion
  hoặc test so sánh base và head trong sandbox repro sẵn có. Khác biệt không khớp intent → finding có bằng chứng
  chạy được. Đây là nâng cấp của P1 (repro hai phía).
- **RQ5. Verdict item theo hướng tìm cách làm hỏng.** `pass` cần quote đường code + ít nhất một ví dụ biên hoặc âm
  (kiểu example mapping). Không có thì `cannot_determine`.
- **RQ6. Lọc mâu thuẫn giả trong spec:** rule `INFERRED` vượt phạm vi rule `CONFIRMED` thì báo "rule suy diễn quá
  rộng", không thành câu hỏi chặn gate.
- **RQ7.** Kho tri thức dự án (mục 6) là nguồn requirement thật cho PR không có ticket.

Nguồn mục 9:
- QUS framework: https://link.springer.com/article/10.1007/s00766-016-0250-x
- Two Truths and A Lie? (LLM chấm chất lượng requirement): https://arxiv.org/pdf/2609.03230
- Can LLMs Identify Missing Elements in Requirements Elicitation? (ESEM 2026): https://drops.dagstuhl.de/entities/document/10.4230/LIPIcs.ESEM.2026.82
- BERT completeness checking: https://arxiv.org/abs/2308.03784
- Example mapping: https://cucumber.io/blog/example-mapping-introduction ; Specification by example: https://en.wikipedia.org/wiki/Specification_by_example
- R2Code: https://arxiv.org/html/2604.22432v1
- CodeRabbit linked issues: https://docs.coderabbit.ai/guides/linked-issues ; Qodo compliance: https://docs.qodo.ai/v1/tools/tools-list/compliance
- Are LLMs Reliable Code Reviewers? (overcorrection): https://arxiv.org/pdf/2603.00539 ; Systematic failures verifying code against NL specs: https://arxiv.org/html/2508.12358v1
- PatchGuru: https://arxiv.org/html/2602.05270v1 ; Testora: https://arxiv.org/html/2503.18597v3
- ARCTIC (Meta, intent/drift): https://arxiv.org/html/2607.29516v1 ; Sphinx: https://arxiv.org/html/2601.04252v1 ; SpecRover: https://arxiv.org/html/2408.02232v3
- Context-aware review (phân loại thay đổi): https://www.mdpi.com/2076-3417/16/4/1875
- autoreview (intent chỉ tư vấn): https://github.com/pohunekd/autoreview/issues/56
- Specification inference for evolving systems (DeltaSpec): https://arxiv.org/pdf/2301.12403
- Tách thay đổi: CoRA https://www.se.cs.uni-saarland.de/conferences/ASE/ase2019/details/ase-2019-papers/33/CoRA-Decomposing-and-Describing-Tangled-Code-Changes-for-Reviewer.html ; thí nghiệm có đối chứng https://peerj.com/articles/cs-193 ; ColaUntangle https://arxiv.org/html/2507.16395v2
- Google eng-practices: https://google.github.io/eng-practices/review/reviewer/standard.html ; https://google.github.io/eng-practices/review/developer/cl-descriptions.html

---

## 10. Spec → bảng → impact khi hệ thống nằm ở nhiều repo (target: chỉ review backend)

> 2026-11-24. Mục tiêu: từ spec suy ra chính xác **phải đọc gì, phải test gì** ở cả repo đang review lẫn các
> repo liên quan (BFF, lib common, mobile, web), trong khi finding chỉ thuộc về backend.

### 10.1 ARW đang có gì
- **Spec** (`spec.json`): feature → biến → decision table → scenarios → boundaries → review items (có AC, rule, expected).
- **Impact trong repo** (`impact.js`): caller theo AST/javac (độ sâu 3), config, reflection, client HTTP theo literal
  endpoint (kể cả file FE trong cùng repo).
- **Repo liên quan** (`"related"` trong `config/repos.json`): tìm caller import type bị đổi và client của endpoint bị
  đổi, **ở HEAD của checkout**. Chỉ hiện trong impact view; **không thành caller check bắt buộc**
  (`impact-checks.js:7`, `isAsked` loại `e.repo`).
- **Build graph** (`build-graph.js`): repo nào sinh artifact Maven nào, ai dùng version nào.
- Thiếu:
  - spec chưa nối với contract (endpoint, DTO, event) hay với consumer;
  - repo liên quan đọc ở HEAD chứ không ở **version thật đang dùng**;
  - chưa có diff contract (OpenAPI/proto/GraphQL);
  - chưa có khái niệm "app mobile cũ vẫn đang chạy";
  - quote từ repo khác chưa được validator kiểm.

### 10.2 Thực hành phổ biến
- **Consumer-driven contract (Pact):** consumer ghi lại đúng những tương tác nó cần; provider (backend) verify với
  code thật; `can-i-deploy` chặn trong CI. Hợp nhất khi team kiểm soát cả consumer (BFF, app).
- **Diff contract theo schema:** `oasdiff breaking` (OpenAPI, mức ERR/WARN/INFO), `buf breaking` (protobuf/gRPC),
  graphql-inspector (GraphQL). Hợp khi không kiểm soát consumer hoặc consumer chưa có pact. Tất định, không cần model.
- **Diff API thư viện** (Java): japicmp / revapi so binary và source compatibility giữa hai version của lib common.
- **Impact xuyên microservice:** 14/17 practitioner nói đánh giá impact là khó; nhiều team so OpenAPI bằng tay. Phụ
  thuộc **bắc cầu** là nguồn gây vỡ chính, nhưng chỉ một phần nhỏ client "về lý thuyết bị ảnh hưởng" thật sự vỡ, nên
  phải lọc theo client cụ thể (đọc đúng chỗ client dùng field nào).
- **Mobile:** app cũ vẫn chạy rất lâu. Thực hành chuẩn: chính sách min-supported-version có thời hạn, request mang
  version app, và giữ test với request/response của **bản app cũ nhất còn hỗ trợ**.

### 10.3 Bộ bảng của spec (thêm 4 bảng, nối các bảng có sẵn)
| Bảng | Có chưa | Nội dung | Ai làm |
|---|---|---|---|
| AC / Requirement | ✅ | Given/When/Then, quote nguồn | model đề xuất, runtime kiểm quote |
| Decision table, Scenarios, Boundaries | ✅ | biến × giá trị → kết quả | như hiện tại |
| **Contract surface** | mới | mỗi AC/scenario chạm endpoint/method/topic nào, field request/response/event nào, mã lỗi nào | model đề xuất; runtime kiểm symbol/route tồn tại trong code hoặc spec OpenAPI |
| **Impact / traceability** | mới | AC → symbol backend (quote) → contract surface → consumer (repo, file:line @sha) → test | **runtime** ghép từ impact, endpoint search, build graph, contract diff; model không tự điền |
| **Related features** | mới | feature khác dùng chung entity/bảng/enum/endpoint/config/khóa cache; luật nghiệp vụ liên quan (rule card KB, mục 6) | runtime tìm theo symbol; KB cho luật |
| **Test plan** | mới | scenario → mức (unit / integration / contract) → chạy ở đâu (backend / provider verify pact / snapshot contract) → kỳ vọng ở base và head | runtime sinh khung; model viết test; chạy hai phía (P1/RQ4) |

Nguyên tắc: **bảng nào tra được thì runtime tra, model chỉ điền chỗ phải hiểu nghĩa**. Mỗi dòng có nguồn kiểm được.

### 10.4 System map của dự án (một lần cho mỗi dự án, người duyệt)
`config/projects/<owner>/<name>/system.json` (gitignored), một phần của KB (mục 6):
- **repos:** vai trò (`backend-service`, `bff`, `common-lib`, `mobile`, `web`), có phải target review không.
- **edges:**
  - build (artifact Maven/npm, version đang pin; đã có `build-graph.js`);
  - runtime: REST/gRPC/GraphQL/event, theo base URL, client sinh từ OpenAPI, topic;
  - contract: file OpenAPI/proto/pact nằm ở đâu.
- **versions:** consumer đang dùng lib common version nào (tag/sha); mobile min-supported-version và tag release tương ứng.
- Runtime dò phần lớn (discovery, build graph, tìm base URL/client sinh), người xác nhận. Cạnh không dò được ghi là
  **gap**, không im lặng.

### 10.5 Từng kiểu bố trí (target là backend)
| Bố trí | Đọc gì để tìm impact | Test gì | Khó ở đâu |
|---|---|---|---|
| **A. Monorepo FE + BE** | caller trong cùng cây; FE dùng endpoint/field (đã có literal search) | test backend; nếu có e2e trong repo thì chạy | dễ nhất: một sha, một lần checkout |
| **B. Backend + lib common repo riêng** | Lib: đọc **đúng version backend đang pin** (tag/sha từ `pom.xml`/lockfile), không phải HEAD. Nếu PR nâng version lib: diff API lib giữa hai version (japicmp/revapi) và changelog | test backend với version lib mới; test của lib không thuộc phạm vi | version lệch; lib đổi hành vi mà không đổi signature (cần đọc code, không chỉ diff API) |
| **C. Backend đứng sau BFF** | Consumer trực tiếp là BFF. `oasdiff`/`buf breaking` trên contract base↔head. Trong repo BFF: chỗ gọi endpoint (client sinh, base URL + path), field nào được đọc, field nào chuyển thẳng ra app | provider verify pact của BFF nếu có; nếu không: snapshot contract (request → response shape) từ scenarios, chạy base và head | thêm một tầng: đổi ở backend có thể bị BFF "nuốt", hoặc lọt thẳng ra mobile |
| **D. Mobile riêng (qua BFF hoặc gọi thẳng)** | Field mà app đọc **ở các bản còn hỗ trợ** (đọc repo mobile ở tag release cũ nhất còn hỗ trợ và HEAD), hoặc pact theo từng version app | contract test bằng request/response của bản app cũ nhất còn hỗ trợ | app cũ không cập nhật được: mọi thay đổi field/semantics/enum/mã lỗi phải tương thích ngược |

Quy tắc chung cho B–D:
- **Finding chỉ neo vào diff backend.** Bằng chứng từ repo khác là bằng chứng phụ, quote dạng `repo@sha:path:line`,
  và validator phải kiểm nó bằng `git show sha:path` ở checkout của repo đó.
- **Caller xuyên repo trở thành check bắt buộc khi resolve được** (import typed, client sinh, endpoint khớp chính
  xác). Bỏ điều kiện `!e.repo` trong `isAsked` cho các cạnh đó; name-only vẫn chỉ hiện, không hỏi.
- **Requirement ngầm theo contract** (nối RQ3): đổi/bỏ field, đổi kiểu, enum mới, mã lỗi mới, field optional→required,
  đổi semantics của giá trị (đơn vị, timezone, null) → mỗi cái là một item bắt buộc: "consumer X ở version Y còn đúng không".
- **Không có repo consumer trong cấu hình** → report ghi gap "consumer chưa biết", không coi là an toàn.

### 10.6 Đề xuất triển khai (thứ tự)
- **MR1. System map + version thật.** `system.json`; repo liên quan được checkout ở sha/tag đang pin (worktree ngắn
  dưới `ARW_WT_DIR`), không ở HEAD. Ghi version vào frozen context.
- **MR2. Contract diff tất định.** Chạy `oasdiff breaking` / `buf breaking` / graphql-inspector khi PR đổi contract
  hoặc controller; Java lib: japicmp. Kết quả là **lead** như static evidence, kèm consumer bị ảnh hưởng.
- **MR3. Bảng Contract surface + Impact trong spec** (packet-contract-change: schema + validate + prompts + fixtures).
  Runtime ghép bảng Impact; model chỉ đề xuất Contract surface, runtime kiểm route/field tồn tại.
- **MR4. Caller check xuyên repo** cho cạnh resolve được; quote `repo@sha` được validator kiểm.
- **MR5. Test plan theo scenario:** provider verify pact nếu repo có; nếu không, snapshot contract sinh từ scenario
  chạy base và head (Testora/PatchGuru, nối RQ4).
- **MR6. Mobile:** min-supported-version trong `system.json`; checkout repo mobile ở tag tương ứng; item "tương thích
  ngược với app vX".
- **Đo:** cần case eval có nhiều repo. Nguồn: PR backend từng làm vỡ BFF/mobile (incident của team), hoặc lỗi cấy
  (bỏ field, đổi enum) trên bộ repo mẫu có BFF + mobile. Chỉ số: recall lỗi "vỡ consumer", và số caller xuyên repo
  được hỏi so với số thật sự vỡ (lọc nhiễu theo nghiên cứu).

Nguồn mục 10:
- Consumer-driven contracts / breaking changes: https://oneuptime.com/blog/post/2026-08-24-consumer-driven-contract-breaking-changes/view ; Pact breaking change detection: https://support.smartbear.com/swagger/contract-testing/docs/en/swagger-contract-testing-university/bi-directional-contract-testing/workshop/10--breaking-change-detection.html
- oasdiff (OpenAPI contract diff): https://tessl.io/registry/testland/openapi-contract-diff/1.1.9
- Change impact analysis in microservices: https://arxiv.org/html/2501.11778v1 ; Microservice API evolution in practice (17 practitioners): https://arxiv.org/pdf/2311.08175 ; Breaking changes SLR: https://arxiv.org/pdf/2605.24397
- Qodo cross-repo / anatomy of a breaking change: https://www.qodo.ai/blog/the-anatomy-of-a-breaking-change/
- Mobile API versioning: https://appmaster.io/blog/api-versioning-mobile-apps ; https://dev.to/137foundry/how-to-version-mobile-api-contracts-without-breaking-old-app-installs-176k ; Shopify API versioning: https://shopify.dev/docs/api/admin-rest/usage/versioning ; rolling release window: https://medium.com/@jonasuekoetter/rolling-release-window-802d3d8472c4

---

## 11. Cho người đọc hiểu: đang review gì, thay đổi ra sao

> 2026-11-24. Spec và report hiện viết cho máy kiểm; người đọc phải tự ghép lại câu chuyện.

### 11.1 Hiện trạng (ví dụ vndkubi/trading#1)
- **Report** đi theo thứ tự: metadata (sha, context, token) → "Not verified" (8 dòng `EXECUTED_FAIL`) → bảng review
  items → findings → units. **Không có đoạn nào nói PR làm gì và hành vi đổi ra sao.**
- **Spec** viết theo biến và lớp giá trị: một ô kiểu "BOT_CONFIG is not provided; use default BTC configuration" lặp
  lại ở mọi dòng; người đọc phải tự dịch decision table thành câu chuyện.
- Ghi chú của reviewer bị lặp: business và technical nói cùng một ý trong một ô.
- Không có "trước / sau": spec chỉ nói hành vi mong đợi, không đặt cạnh hành vi ở base và ở head.
- Thứ tự file theo đường dẫn, không theo luồng.
- Ngôn ngữ mặc định là English (`ARW_OUTPUT_LANGUAGE`).

### 11.2 Nghiên cứu nói gì
- Reviewer cần nhất: **lý do** của thay đổi, **ai dùng** method/biến bị đổi, và thay đổi có đúng không; có 7 nhóm
  nhu cầu thông tin (Pascarella et al., CSCW 2018, 900 comment).
- Công cụ review xếp file theo bảng chữ cái, để reviewer tự hiểu liên kết. Xếp theo quan hệ (luồng gọi, khai báo
  trước khi dùng) được đề xuất để giảm tải nhận thức; bằng chứng định lượng còn yếu (Baum et al.).
- Tóm tắt PR do AI viết giảm thời gian review (Copilot for PRs, trung bình 19,3 giờ) và được dev muốn có, nhưng
  **tóm tắt chỉ định hướng, không chứng minh người đọc đã hiểu**, và người dùng lo về độ tin cậy.
- Tách thay đổi theo mối quan tâm và mô tả từng phần giúp reviewer (CoRA; mục 9).

### 11.3 Thiết kế: "Review brief" một màn hình, đặt đầu spec và đầu report
Viết bằng `ARW_OUTPUT_LANGUAGE` (đề xuất đặt `Vietnamese`); tên định danh, quote giữ nguyên văn.

1. **PR này làm gì** (2–3 câu): mục đích, loại thay đổi (feature/bugfix/refactor/chore), nguồn intent (ticket /
   suy từ PR, **đã hay chưa xác nhận**).
2. **Các phần của thay đổi** (sau khi tách, RQ2): mỗi phần một dòng: tên, file chính, loại.
3. **Hành vi trước → sau** (phần quan trọng nhất). Mỗi dòng là một rule hoặc scenario **có đổi**:

   | Tình huống (viết thành câu) | Trước (base) | Sau (head) | Spec muốn | Kết luận |
   |---|---|---|---|---|
   | Không đặt BOT_CONFIG, truyền image tag và `--mainnet` | (minh hoạ) | gửi `--config` BTC mặc định + `--mainnet` | mainnet, config BTC | ✅ đúng ý (I2) |
   | Chỉ truyền `--mainnet`, không có image tag | (minh hoạ) | `--mainnet` bị lấy làm IMAGE_TAG → `:--mainnet`, deploy dừng | mainnet, image `latest` | ❌ P2 (finding thật trên trading#1) |

   - Cột Trước/Sau lấy từ verdict có quote ở `base` và `head` (hoặc từ test hai phía khi có, P1/RQ4); không có
     bằng chứng thì ghi "chưa kiểm", không đoán.
   - Rule không đổi gom một dòng "N tình huống giữ nguyên".
   - Đây chính là bảng drift giữa intent và code (giống ARCTIC, mục 9).
4. **Ảnh hưởng tới ai**: caller, consumer (BFF/mobile, mục 10), feature liên quan; mỗi cái "đã kiểm / chưa kiểm".
5. **Cần bạn quyết định**: câu hỏi spec, xung đột legacy vs spec, intent chưa xác nhận. Tối đa vài dòng, mỗi dòng có
   nút ở dashboard.
6. **Kết luận review**: số finding P1/P2 kèm một câu mỗi cái; phần không kiểm được (job fail, item không có verdict)
   viết thành **một câu** về hậu quả ("chưa kiểm phần deploy script trên mainnet") thay vì liệt kê `EXECUTED_FAIL`.
7. **Thứ tự đọc**: file theo luồng: điểm vào (controller/CLI) → logic → dữ liệu/config → test, mỗi file một dòng
   "đổi gì".

Chi tiết máy (input matrix, decision table đầy đủ, units, receipts, token) xuống **phụ lục**, mặc định thu gọn ở dashboard.

### 11.4 Quy tắc để brief không thành "tóm tắt bịa"
- **Mỗi câu của brief trỏ về một nguồn**: id AC/rule/item/finding hoặc quote. Runtime từ chối câu không có nguồn,
  giống cách kiểm quote hiện nay. Model viết lời; runtime ghép bảng và kiểm nguồn.
- **Không tự nâng mức chắc chắn:** cột "Sau (head)" chỉ ghi hành vi khi có quote hoặc test; intent chưa xác nhận
  luôn hiện nhãn.
- **Không giấu phần không kiểm được:** hậu quả được nói bằng lời ở mục 6, chi tiết kỹ thuật ở phụ lục.
- **Viết theo ví dụ cụ thể**, không theo lớp giá trị trừu tượng: "BOT_CONFIG=config/v5.json, có `--mainnet`" thay vì
  "BOT_CONFIG has a value × Mainnet requested".

### 11.5 Đề xuất triển khai
- **UX1.** Bảng "Trước → Sau" trong spec/report: thêm trường `base_behaviour` / `head_behaviour` có quote vào item
  verdict (packet-contract-change: schema + validate + prompts + fixtures); runtime ghép bảng.
- **UX2.** Brief đầu report và spec (`report.js`, `spec.js` render) + dashboard (thu gọn phụ lục). Không đổi gì
  model quyết.
- **UX3.** Tình huống viết thành câu: dùng `scenarios` có sẵn (ví dụ cụ thể) thay vì lớp biến.
- **UX4.** Gộp ghi chú trùng của business/technical khi cùng verdict; khác verdict thì hiện cả hai.
- **UX5.** Thứ tự đọc theo luồng, lấy từ impact graph có sẵn.
- **UX6.** Đặt `ARW_OUTPUT_LANGUAGE=Vietnamese` cho dự án của bạn (setting đã có).
- **Đo:**
  - Người đọc trả lời 3 câu sau khi đọc brief: PR làm gì; hành vi nào đổi; mình cần quyết gì. So với report cũ.
  - Thời gian từ lúc mở report đến lúc quyết gate.
  - Số lần người sửa intent ở SPEC gate.

Nguồn mục 11:
- Information Needs in Contemporary Code Review (CSCW 2018): https://research.tudelft.nl/en/publications/information-needs-in-contemporary-code-review
- On the Optimal Order of Reading Source Code Changes for Review: https://tobiasbaum.github.io/rp/optimalordering.pdf ; Working memory and change ordering (EMSE 2019): https://link.springer.com/10.1007/s10664-022-10123-8 ; File ordering strategies: https://ar5iv.labs.arxiv.org/html/2306.06956
- Rethinking Code Review Workflows with LLM Assistance: https://arxiv.org/pdf/2505.16339 ; Generative AI for PR descriptions (Copilot for PRs): https://arxiv.org/pdf/2402.08967 ; PR summary vs explainability: https://www.coderabbit.ai/guides/pr-summary-vs-pr-explainability
- Code review comprehension strategies: https://arxiv.org/html/2503.21455v1

---

## 12. Todo list phân tích một PR backend (gộp mục 10 và 11)

> Thứ tự làm khi phân tích spec và chuẩn bị review. [R] = runtime tra được, [M] = model đề xuất, runtime kiểm,
> [N] = người quyết.

**0. Ngữ cảnh hệ thống (một lần cho mỗi dự án, cập nhật khi đổi)**
- [ ] [R+N] Vẽ system map: repo nào là backend (target), BFF, lib common, mobile, web.
- [ ] [R] Cạnh build: backend pin lib common version nào (tag/sha).
- [ ] [R+N] Cạnh runtime: ai gọi backend (BFF qua REST/gRPC/GraphQL, event), contract nằm ở đâu (OpenAPI/proto/pact).
- [ ] [N] Mobile: version app cũ nhất còn hỗ trợ và tag release tương ứng.
- [ ] [R] Cạnh nào không dò được → ghi gap.

**1. Hiểu PR làm gì**
- [ ] [R] Gom nguồn intent: ticket/AC, mô tả PR, issue liên kết, commit message (không lấy từ diff).
- [ ] [R+M] Tách PR thành các phần nếu gom nhiều việc; mỗi phần có loại: feature / bugfix / refactor / chore.
- [ ] [M] Viết 2–3 câu "PR này làm gì" cho từng phần, ghi nguồn và nhãn đã/chưa xác nhận.

**2. Bảng spec (cho máy kiểm)**
- [ ] [M] AC (Given/When/Then, có quote nguồn).
- [ ] [M] Decision table → scenarios → boundaries (đã có).
- [ ] [M+R] Contract surface: mỗi AC/scenario chạm endpoint/topic nào, field nào, mã lỗi nào; runtime kiểm route/field tồn tại.
- [ ] [R] Related features: feature khác dùng chung entity/bảng/enum/endpoint/config.
- [ ] [R] Requirement ngầm: symbol public bị bỏ/đổi, signature đổi, regex mới, field đổi kiểu/bắt buộc, enum/mã lỗi mới, refactor phải giữ hành vi.
- [ ] [N] Trả lời câu hỏi spec (gap, mâu thuẫn, legacy khác spec) ở SPEC gate.

**3. Impact (từ diff backend ra ngoài)**
- [ ] [R] Caller trong repo (AST/javac, config, reflection).
- [ ] [R] Lib common: đọc ở **đúng version đang pin**; nếu PR nâng version thì diff API lib (japicmp/revapi) + đọc code đổi hành vi.
- [ ] [R] Contract diff base↔head: `oasdiff breaking` / `buf breaking` / graphql-inspector.
- [ ] [R] BFF: chỗ gọi endpoint bị đổi, field nào được đọc, field nào đi thẳng ra app.
- [ ] [R] Mobile: field/enum/mã lỗi mà bản app cũ nhất còn hỗ trợ đang dùng.
- [ ] [R] Ghép bảng Impact: AC → code backend (quote) → contract → consumer (`repo@sha:path:line`) → test.
- [ ] [R] Caller xuyên repo resolve được → check bắt buộc; name-only → chỉ hiện. Không biết consumer → gap.

**4. Test plan**
- [ ] [R] Mỗi scenario: mức (unit / integration / contract), chạy ở đâu, kỳ vọng ở base và head.
- [ ] [R] Chạy test backend bị ảnh hưởng ở base và head.
- [ ] [R] Có pact của BFF/app → provider verify ở head (và base).
- [ ] [M+R] Không có pact → sinh snapshot contract từ scenario, chạy base và head; khác biệt không khớp intent → finding.
- [ ] [R] Contract test với request/response của bản app cũ nhất còn hỗ trợ.

**5. Review**
- [ ] [M] Mỗi item/caller check: verdict có quote; `pass` phải có ví dụ biên hoặc âm đã thử, không thì `cannot_determine`.
- [ ] [M] Ghi hành vi **trước (base)** và **sau (head)** cho mỗi rule/scenario có đổi, kèm quote.
- [ ] [R] Finding chỉ neo vào diff backend; bằng chứng repo khác là phụ, quote `repo@sha` được validator kiểm.

**6. Review brief cho người đọc (đầu spec và đầu report, một màn hình)**
- [ ] PR này làm gì (2–3 câu, nguồn, đã/chưa xác nhận).
- [ ] Các phần của thay đổi (một dòng mỗi phần).
- [ ] Bảng Trước → Sau: tình huống viết thành câu với giá trị cụ thể | trước | sau | spec muốn | kết luận (✅/❌ + finding id). Rule không đổi gom một dòng.
- [ ] Ảnh hưởng tới ai: caller, BFF, mobile, feature liên quan — đã kiểm / chưa kiểm.
- [ ] Cần bạn quyết định: vài dòng.
- [ ] Kết luận: P1/P2 mỗi cái một câu; phần không kiểm được nói bằng hậu quả.
- [ ] Thứ tự đọc file theo luồng: điểm vào → logic → dữ liệu/config → test.
- [ ] Phụ lục (thu gọn): matrix, decision table đầy đủ, units, token.
- [ ] [R] Kiểm brief: mỗi câu trỏ về id AC/rule/item/finding hoặc quote; câu không có nguồn bị loại.

**7. Đo**
- [ ] Recall lỗi "vỡ consumer" trên case nhiều repo (incident thật hoặc lỗi cấy: bỏ field, đổi enum).
- [ ] Số caller xuyên repo được hỏi so với số thật sự vỡ.
- [ ] Người đọc trả lời 3 câu sau khi đọc brief; thời gian từ lúc mở report đến lúc quyết gate.

---

## 13. Codebase lớn: chỉ mục code xây sẵn (code index)

Mục tiêu: reviewer được đưa đúng phần code liên quan đến thay đổi (caller, test phủ, file hay đổi cùng,
luật kiến trúc), thay vì mỗi review tự grep lại. Chỗ không tìm được thì hiện thành gap.

### 13.1 Hiện trạng (đo ngày 2026-11-24)
- `src/lib/impact.js` dựng lại index ở **mỗi review**:
  - Index cấu trúc chỉ cho Java và Python, dùng thêm javac (`java-ast.js`, `JavaIndex.java`) khi có JDK.
  - Đi ngược caller 3 cấp, tối đa 40 call site mỗi cấp; có báo khi bị cắt.
- **Lỗi thật: index cắt im lặng.**
  - `sourceFiles()` lấy `ls-files` rồi `slice(0, 6000)`; report chỉ ghi "index of 5999 files", không nói đã bỏ bớt.
  - keycloak (6711 file Java/Py): bỏ khoảng 700, phần lớn là `testsuite/integration-arquillian`.
  - sentry (6619 file): bỏ khoảng 620, phần lớn là `tests/sentry` và `tests/snuba`.
  - Caller nằm trong test và trong các module có tên xếp sau sẽ không bao giờ được hỏi. Vi phạm nguyên tắc
    "work dropped by a cap is a gap in the report".
- **TS/JS không được index**: sentry có 7486 file, keycloak 990. Lỗi sentry-5 M4 (TSX) nằm ngoài impact.
- Caller qua DI, reflection, event hoặc message queue: chỉ có `configAndReflection` quét text, còn lại không biết.
- Impacted tests: tìm theo tên hoặc vị trí file test; chưa có bản đồ test↔code thật (từ coverage hoặc import).
- Chưa dùng lịch sử: file hay đổi cùng nhau, hotspot.

### 13.2 Thiết kế
1. **Index là artifact theo sha, không phải công việc của từng review.**
   - Lưu theo `index/<repo>/<sha>/` (gitignored), gồm `symbols`, `edges` (caller→callee kèm confidence),
     `tests` (test↔symbol), `cochange`, `manifest` (engine, version, số file, file bị bỏ và lý do).
   - Dựng đầy đủ một lần trên main. Review sau dựng lại phần chênh: chỉ parse lại file đổi giữa sha đã có
     index và base của PR.
   - Freeze: context lưu `index_digest`; validator kiểm digest như với input khác.
   - Index chỉ là gợi ý nơi cần hỏi. Quote vẫn kiểm bằng `git show`, không tin index.
2. **Không cap im lặng.**
   - Bỏ `MAX_FILES`, thay bằng index tăng dần.
   - Còn giới hạn nào (file quá lớn, file generated) thì ghi `skipped[]` vào manifest, và report/brief
     hiện "không index: N file (lý do)".
3. **Engine theo tầng, ghi rõ confidence:**
   - `ast`: javac (Java, đã có), SCIP (scip-java, scip-python, scip-typescript) nếu cài được. SCIP chính xác,
     nhưng cần build được project.
   - `structural`: index text hiện tại, mở rộng thêm TS/JS (import/export, class, method) và Kotlin.
   - `config`: Spring XML, MyBatis, YAML route, Celery task name, Kafka topic. Nối producer↔consumer theo tên
     topic/queue hoặc route string.
   - Không resolve được thì caller ghi `unknown` kèm lý do (DI, reflection, dynamic import) và hiện thành gap.
4. **Bản đồ test↔code:**
   - Mức 1: import graph và quy ước tên (đã có một phần).
   - Mức 2: coverage per-test khi team cho chạy (JaCoCo per-test, `pytest --cov-context=test`), lưu theo sha.
   - Dùng cho: impacted tests chính xác hơn, check CK-TS ("đã có test phủ dòng đổi chưa"), và brief
     ("test nào chứng minh hành vi này").
5. **Lịch sử (rẻ, chỉ cần `git log`):**
   - `cochange`: file A đổi thì B thường đổi theo (support/confidence trên N commit gần nhất). File hay đổi
     cùng mà PR không đụng thì sinh check "B có cần đổi theo không?" (research: co-change context, Go
     review 2606.01859).
   - `hotspot`: file có nhiều commit fix → tăng độ sâu review cho unit đó (nối với bộ định tuyến).
6. **Luật kiến trúc:**
   - Viewpoint PRJ-* trong `config/projects/<owner>/<name>/`.
   - Luật kiểm được bằng tool thì chạy tool (ArchUnit, import-linter, dependency-cruiser), kết quả vào
     static evidence.
7. **Prompt chỉ nhận phần lân cận:** symbol đổi → caller hoặc callee trong k bước → test phủ → file hay đổi cùng.
   Có thứ tự ưu tiên và không có cap im lặng; phần không đưa vào prompt thì vẫn liệt kê tên.

### 13.3 Thứ tự làm
- [ ] **I0 (incident, làm ngay):** bỏ cắt im lặng. Report và brief ghi số file đã index trên tổng số, và
      file bị bỏ theo thư mục. Test: repo giả có quá ngưỡng file thì gap phải hiện ra.
- [ ] I1: index lưu theo sha và cập nhật tăng dần. Đo thời gian dựng trên keycloak, sentry, appsmith.
- [ ] I2: index cấu trúc cho TS/JS. Kiểm trên sentry-5 M4.
- [ ] I3: co-change và hotspot từ `git log`, sinh check "file hay đổi cùng".
- [ ] I4: nối producer↔consumer qua config và tên (topic, queue, route).
- [ ] I5: SCIP tùy chọn, so số caller `ast` với `structural` trên 3 repo lớn.
- [ ] I6: test map mức 2 (coverage per-test) khi được phép chạy.

### 13.4 Đo
- Số caller tìm được và tỷ lệ `unknown`, trước và sau, trên keycloak, sentry, appsmith.
- Recall các nhãn mà lỗi nằm ở caller hoặc test (gắn nhóm "repo lớn" cho case eval).
- Thời gian dựng index (lần đầu và tăng dần) và token prompt mỗi unit.

---

## Nguồn
- Requirements/user story:
  [LOONA (MDPI Mathematics)](https://doi.org/10.3390/math14193637),
  [Evidence-aware HITL review (MDPI Computers)](https://doi.org/10.3390/computers15090608),
  [LLM requirements extraction](https://www.researchsquare.com/article/rs-7932682/v1),
  [User story quality agents](https://arxiv.org/pdf/2403.09442),
  [Writing aids for agile RE](https://link.springer.com/chapter/10.1007/978-3-032-12089-2_4)
- LLM chấm khớp requirement / verify bằng thực thi:
  [Overcorrection in requirement conformance](https://arxiv.org/pdf/2603.00539),
  [TestExplora](https://arxiv.org/html/2602.10471),
  [Code Review Agent Benchmark](https://arxiv.org/html/2603.23448v2),
  [Echo](https://arxiv.org/pdf/2603.07326)
- Legacy: [Characterization test](https://en.wikipedia.org/wiki/Characterization_test),
  [Characterization tests and agents](https://dev.to/tmfrisinger/characterization-tests-are-how-agents-enter-legacy-code-2e48)
- Code review thực tế:
  [Bacchelli & Bird, Microsoft](https://microsoft.com/en-us/research/?p=164195),
  [Useful code reviews at Microsoft](https://www.microsoft.com/en-us/research/?p=168510),
  [Useful CR comments (OpenDev)](https://arxiv.org/pdf/2307.00692),
  [Google: resolving comments with ML](https://research.google/blog/resolving-code-review-comments-with-ml/),
  [Meta: AI-assisted fixes at scale](https://arxiv.org/pdf/2507.13499)
- Benchmark AI review:
  [Bigger isn't always better](https://arxiv.org/pdf/2606.15689),
  [Augment recall vs precision](https://www.augmentcode.com/guides/deep-code-review-recall-vs-precision),
  [Kodus 2026](https://kodus.io/en/best-llms-for-code-review/),
  [So sánh các benchmark 2026](https://medium.com/@codzee.io/we-compared-the-public-ai-code-review-benchmarks-from-2026-methodology-datasets-metrics-and-269dd35637a6)
- Security:
  [Sifting the Noise](https://arxiv.org/html/2601.22952v3),
  [SAST-Genius](https://arxiv.org/abs/2509.15433),
  [Memoir](https://arxiv.org/pdf/2608.09181),
  [Semgrep Assistant](https://semgrep.dev/blog/2025/semgrep-is-confidently-handling-60-of-all-triage-for-users-without-reducing-coverage/),
  [Microsoft SDL design review](https://www.microsoft.com/en-us/securityengineering/sdl/practices/secure-by-design),
  [GitHub: how we threat model](https://github.blog/engineering/platform-security/how-we-threat-model/),
  [Threat modeling cho developer](https://safeguard.sh/resources/blog/threat-modeling-for-developers),
  [JFrog threat modeling](https://jfrog.com/learn/devsecops/threat-modeling/)
- Trích business rule và tài liệu repo:
  [COBRAIN (EASE 2025)](https://conf.researchr.org/details/ease-2025/ease-2025-research-papers/57/LLM-Vs-Rule-Based-A-Tool-and-Empirical-Study-on-Extracting-Business-Rules-from-COBO),
  [GenAI trích requirement từ COBOL/PL/I](https://openreview.net/forum?id=T2qcKkW5An),
  [CodeWiki](https://arxiv.org/html/2510.24428v5),
  [DocAgent](https://arxiv.org/pdf/2504.08725),
  [SWD-Bench](https://arxiv.org/pdf/2604.06793)
- Tài liệu nội bộ cũ/mâu thuẫn:
  [RAG over SharePoint/Confluence](https://aisuperior.com/blog/rag-sharepoint-confluence/),
  [Docs lỗi thời trong RAG](https://pipeshub.com/blog/why-your-rag-cant-tell-you-which-docs-are-out-of-date),
  [Phát hiện quyết định mâu thuẫn Jira/Confluence](https://dev.to/agebreakcoprog/detecting-contradictory-decisions-in-jira-and-confluence-without-an-llm-3fea),
  [Conflict detection trước generation](https://towardsdatascience.com/your-rag-system-retrieves-the-right-data-but-still-produces-wrong-answers-heres-why-and-how-to-fix-it/),
  [Precedent](https://github.com/talha5978/precedent)
- Complexity:
  [Cognitive vs cyclomatic (Lenarduzzi et al.)](https://arxiv.org/abs/2303.07722v2),
  [Cognitive complexity có thêm thông tin không (JSS)](https://irinsubria.uninsubria.it/bitstream/11383/2143992/1/JAS_2022.pdf)
