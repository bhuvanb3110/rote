# Load test: throughput from 1 to 8 workers

Written by `scripts/load-report.ts` from the run folders here (2026-12-14T02:24:46.378Z). Code: `3d3230f, 3d3230f+dirty`.
Each measured run: 200 transfers, no chaos (no kills, no pauses, no bank faults), the observability stack off, the per-bank cap (`tenants.max_concurrent`) set to 8 for every bank. Figures: the median of the repetitions, with the min–max in brackets.

**RESULT: PASS**: 16/16 runs finished (the warm-up included).

## Throughput and job duration

| Workers | Runs (oracle PASS) | Jobs/min | Speed-up vs 1 (ideal) | Efficiency | Gain vs previous count | p50 job (s) | p95 job (s) | Worker idle gap p50 (ms) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | [run-01-w1](run-01-w1/check.txt), [run-06-w1](run-06-w1/check.txt), [run-11-w1](run-11-w1/check.txt) (3/3) | 35.3 (29.0–35.5) | 1.00× (1×) | 100 % | – | 1.6 (1.6–2.2) | 2.1 (2.0–2.8) | 9 (9–9) |
| 2 | [run-02-w2](run-02-w2/check.txt), [run-07-w2](run-07-w2/check.txt), [run-12-w2](run-12-w2/check.txt) (3/3) | 53.8 (48.9–67.0) | 1.53× (2×) | 76 % | +53 % | 2.1 (1.7–2.2) | 2.7 (2.2–2.7) | 11 (10–11) |
| 4 | [run-03-w4](run-03-w4/check.txt), [run-08-w4](run-08-w4/check.txt), [run-13-w4](run-13-w4/check.txt) (3/3) | 71.9 (68.9–90.7) | 2.04× (4×) | 51 % | +34 % | 3.2 (2.6–3.2) | 4.6 (3.1–5.1) | 16 (13–16) |
| 6 | [run-04-w6](run-04-w6/check.txt), [run-09-w6](run-09-w6/check.txt), [run-14-w6](run-14-w6/check.txt) (3/3) | 79.7 (78.0–80.2) | 2.26× (6×) | 38 % | +11 % | 4.2 (3.9–4.3) | 5.6 (5.3–6.7) | 20 (19–22) |
| 8 | [run-05-w8](run-05-w8/check.txt), [run-10-w8](run-10-w8/check.txt), [run-15-w8](run-15-w8/check.txt) (3/3) | 81.4 (80.2–89.2) | 2.31× (8×) | 29 % | +2 % | 5.6 (5.0–5.6) | 7.1 (7.0–7.2) | 28 (24–28) |

## Where the time and memory go (means over each run's busy window)

CPU: `docker stats`, 100 % = one CPU. The Docker VM has 8 CPUs. "VM busy" is the share of all of them, read from the VM kernel's `/proc/stat`. The bank is one Node process, so about 100 % is its ceiling.

| Workers | VM busy (all CPUs) | Per worker CPU | Bank CPU (peak) | Postgres CPU | API CPU | Peak memory per worker (MiB) | Whole stack peak (MiB) | VM min available (MiB) | Host min free (MiB) | OOM |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 21 (21–23) % | 122 (117–127) % | 7 (6–7) % (27 %) | 5 (4–5) % | 7 (6–8) % | 240 (240–243) | 509 (496–609) | 2551 (2513–2560) | 720 (652–779) | none |
| 2 | 38 (37–39) % | 122 (120–127) % | 9 (7–9) % (50 %) | 6 (6–7) % | 10 (9–12) % | 233 (230–236) | 737 (709–814) | 2323 (2293–2327) | 599 (415–753) | none |
| 4 | 64 (63–65) % | 117 (116–118) % | 12 (11–14) % (42 %) | 8 (6–9) % | 11 (10–13) % | 227 (224–229) | 1154 (1139–1205) | 1893 (1890–1905) | 397 (227–540) | none |
| 6 | 77 (76–77) % | 95 (94–96) % | 14 (14–16) % (82 %) | 10 (9–11) % | 15 (13–18) % | 224 (222–230) | 1568 (1521–1575) | 1482 (1480–1531) | 398 (375–569) | none |
| 8 | 86 (85–88) % | 78 (76–79) % | 14 (13–15) % (58 %) | 10 (10–11) % | 16 (13–16) % | 224 (221–228) | 1997 (1975–1998) | 1085 (1074–1089) | 488 (440–773) | none |

The warm-up (`warmup-w4`, 42.4 jobs/min) is discarded: it is in no figure above.

Definitions (scripts/lib/load.ts):
- Jobs/min: terminal jobs ÷ (the last job's end − the first attempt's start), from the database's timestamps.
- Job duration: a job's first attempt start to its last recorded end. p50 and p95 are nearest-rank.
- Worker idle gap: one attempt's end to the same worker's next attempt start (closing the context, the poll, the dequeue).
- The busy window for the resource figures: from the first enqueue to the moment every job was settled (host clock).

![Throughput against workers](throughput.svg)
