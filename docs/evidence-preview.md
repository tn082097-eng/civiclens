# Reviewing trade and vote cards

Run `npx tsx render/evidence-preview.ts < "$input" > "$preview"` with a local JSON file and an HTML destination outside the repository. The input fields are defined in [the renderer](../render/evidence-preview.ts). The preview reads reviewed records from standard input. It does not select examples, infer impacts or publish pages.

## Selection

Document the time window, vote types, eligible records, exclusions and sample size in the selection note. Disclose handpicked examples and any missing filings. For comparisons, set one rule in advance across members and parties. Include ordinary timing, opposing votes and ambiguous or contrary evidence. Keep the same ordering regardless of impact. A selected sample cannot establish a pattern.

## Company impact

Review the exact House-passed text and a primary company source. Identify the holder and transaction separately from the member’s recorded vote. Explain the mechanism, evidence against it and limits of the evidence. Date later disclosures so readers can distinguish them from information available on the trade date.

| Assessment | Evidence needed |
| --- | --- |
| Potential benefit | A provision could improve the company’s position through a documented activity. |
| Potential disadvantage | A provision could increase costs or otherwise harm a documented activity. |
| Mixed | Credible mechanisms point in both directions. |
| Unclear | Applicability or direction remains unresolved. |
| No identifiable impact | The reviewed sources establish no concrete mechanism affecting the company. |

A shared topic alone cannot establish an effect. Assess the company separately from any stock return, personal interest or motive. Retain uncertainty even when a direction seems plausible.
