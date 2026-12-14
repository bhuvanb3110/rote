# Load test: throughput from 1 to 8 workers

Written by `scripts/load-report.ts` from the run folders here (2026-12-14T03:57:27.475Z). Code: `991981f`.
Each measured run: 200 transfers, no chaos (no kills, no pauses, no bank faults), the observability stack off, the per-bank cap (`tenants.max_concurrent`) set to 8 for every bank. Figures: the median of the repetitions, with the min–max in brackets.

**RESULT: PASS**: 16/16 runs finished (the warm-up included).

## Throughput and job duration

| Workers | Runs (oracle PASS) | Jobs/min | Speed-up vs 1 (ideal) | Efficiency | Gain vs previous count | p50 job (s) | p95 job (s) | Worker idle gap p50 (ms) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | [run-01-w1](run-01-w1/check.txt), [run-06-w1](run-06-w1/check.txt), [run-11-w1](run-11-w1/check.txt) (3/3) | 33.4 (24.3–34.3) | 1.00× (1×) | 100 % | – | 1.7 (1.5–2.4) | 2.5 (2.2–2.8) | 9 (8–12) |
| 2 | [run-02-w2](run-02-w2/check.txt), [run-07-w2](run-07-w2/check.txt), [run-12-w2](run-12-w2/check.txt) (3/3) | 56.3 (49.4–57.8) | 1.68× (2×) | 84 % | +68 % | 2.0 (1.9–2.3) | 2.9 (2.6–3.4) | 11 (10–11) |
| 4 | [run-03-w4](run-03-w4/check.txt), [run-08-w4](run-08-w4/check.txt), [run-13-w4](run-13-w4/check.txt) (3/3) | 74.7 (61.4–92.6) | 2.24× (4×) | 56 % | +33 % | 3.1 (2.5–3.3) | 3.8 (3.2–6.7) | 15 (13–17) |
| 6 | [run-04-w6](run-04-w6/check.txt), [run-09-w6](run-09-w6/check.txt), [run-14-w6](run-14-w6/check.txt) (3/3) | 77.4 (73.2–97.1) | 2.32× (6×) | 39 % | +4 % | 4.4 (3.5–4.5) | 6.0 (4.6–7.3) | 22 (17–23) |
| 8 | [run-05-w8](run-05-w8/check.txt), [run-10-w8](run-10-w8/check.txt), [run-15-w8](run-15-w8/check.txt) (3/3) | 79.2 (76.2–95.3) | 2.37× (8×) | 30 % | +2 % | 5.5 (4.6–5.7) | 7.9 (5.7–9.4) | 28 (23–29) |

## Where the time and memory go (means over each run's busy window)

CPU: `docker stats`, 100 % = one CPU. The Docker VM has 8 CPUs. "VM busy" is the share of all of them, read from the VM kernel's `/proc/stat`. The bank is one Node process, so about 100 % is its ceiling.

| Workers | VM busy (all CPUs) | VM CPU-seconds per job | Per worker CPU | Bank CPU (peak) | Postgres CPU | API CPU | Peak memory per worker (MiB) | Whole stack peak (MiB) | VM min available (MiB) | Host min free (MiB) | OOM |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 22 (21–24) % | 3.16 (2.95–4.71) | 123 (116–136) % | 7 (6–8) % (40 %) | 5 (5–6) % | 7 (6–9) % | 240 (235–242) | 548 (507–595) | 2556 (2553–2572) | 663 (518–891) | none |
| 2 | 38 (38–39) % | 3.27 (3.16–3.80) | 127 (125–128) % | 9 (8–10) % (48 %) | 6 (6–8) % | 10 (9–11) % | 231 (228–235) | 760 (745–809) | 2326 (2306–2336) | 762 (429–832) | none |
| 4 | 65 (62–66) % | 4.15 (3.21–5.17) | 116 (116–119) % | 13 (9–19) % (81 %) | 8 (7–10) % | 14 (12–16) % | 228 (227–230) | 1179 (1143–1216) | 1905 (1882–1931) | 684 (615–772) | none |
| 6 | 77 (75–79) % | 4.80 (3.68–5.15) | 95 (93–96) % | 14 (10–15) % (81 %) | 10 (7–12) % | 16 (12–17) % | 220 (219–222) | 1567 (1559–1626) | 1481 (1471–1487) | 485 (466–635) | none |
| 8 | 86 (85–88) % | 5.31 (4.30–5.44) | 77 (74–78) % | 16 (13–19) % (70 %) | 11 (10–12) % | 18 (17–19) % | 230 (228–230) | 1997 (1955–2019) | 1083 (1060–1083) | 469 (432–645) | none |

The warm-up (`warmup-w4`, 46.1 jobs/min) is discarded: it is in no figure above.

## Every run, in the order it ran

Drift over the matrix shows here: compare a worker count's runs across the passes.

| Run | Pass | Workers | Started (UTC) | Jobs/min | p50 job (s) | VM busy | Per worker CPU | Host CPU busy | VM CPU-seconds per job | Oracle |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| [warmup-w4](warmup-w4/check.txt) | warm-up | 4 | 02:49:22 | 46.1 | 5.2 | 67 % | 119 % | 90 % | 6.97 | PASS |
| [run-01-w1](run-01-w1/check.txt) | 1 | 1 | 02:51:07 | 24.3 | 2.4 | 24 % | 136 % | 35 % | 4.71 | PASS |
| [run-02-w2](run-02-w2/check.txt) | 1 | 2 | 02:59:57 | 57.8 | 1.9 | 38 % | 127 % | 49 % | 3.16 | PASS |
| [run-03-w4](run-03-w4/check.txt) | 1 | 4 | 03:03:58 | 92.6 | 2.5 | 62 % | 116 % | 74 % | 3.21 | PASS |
| [run-04-w6](run-04-w6/check.txt) | 1 | 6 | 03:06:38 | 97.1 | 3.5 | 75 % | 93 % | 84 % | 3.68 | PASS |
| [run-05-w8](run-05-w8/check.txt) | 1 | 8 | 03:09:14 | 95.3 | 4.6 | 85 % | 74 % | 92 % | 4.30 | PASS |
| [run-06-w1](run-06-w1/check.txt) | 2 | 1 | 03:11:52 | 34.3 | 1.5 | 21 % | 116 % | 32 % | 2.95 | PASS |
| [run-07-w2](run-07-w2/check.txt) | 2 | 2 | 03:18:12 | 56.3 | 2.0 | 38 % | 125 % | 51 % | 3.27 | PASS |
| [run-08-w4](run-08-w4/check.txt) | 2 | 4 | 03:22:16 | 74.7 | 3.1 | 65 % | 119 % | 77 % | 4.15 | PASS |
| [run-09-w6](run-09-w6/check.txt) | 2 | 6 | 03:25:26 | 77.4 | 4.4 | 77 % | 96 % | 87 % | 4.80 | PASS |
| [run-10-w8](run-10-w8/check.txt) | 2 | 8 | 03:28:33 | 76.2 | 5.7 | 86 % | 77 % | 93 % | 5.44 | PASS |
| [run-11-w1](run-11-w1/check.txt) | 3 | 1 | 03:31:48 | 33.4 | 1.7 | 22 % | 123 % | 33 % | 3.16 | PASS |
| [run-12-w2](run-12-w2/check.txt) | 3 | 2 | 03:38:16 | 49.4 | 2.3 | 39 % | 128 % | 54 % | 3.80 | PASS |
| [run-13-w4](run-13-w4/check.txt) | 3 | 4 | 03:42:50 | 61.4 | 3.3 | 66 % | 116 % | 80 % | 5.17 | PASS |
| [run-14-w6](run-14-w6/check.txt) | 3 | 6 | 03:46:38 | 73.2 | 4.5 | 79 % | 95 % | 88 % | 5.15 | PASS |
| [run-15-w8](run-15-w8/check.txt) | 3 | 8 | 03:49:54 | 79.2 | 5.5 | 88 % | 78 % | 94 % | 5.31 | PASS |

Definitions (scripts/lib/load.ts):
- Jobs/min: terminal jobs ÷ (the last job's end − the first attempt's start), from the database's timestamps.
- Job duration: a job's first attempt start to its last recorded end. p50 and p95 are nearest-rank.
- Worker idle gap: one attempt's end to the same worker's next attempt start (closing the context, the poll, the dequeue).
- The busy window for the resource figures: from the first enqueue to the moment every job was settled (host clock).
- VM CPU-seconds per job: VM busy × the VM's CPUs × 60 ÷ jobs/min. Every job does the same work, so a rise means each CPU-second did less (CPUs shared by more processes, hyperthreads, or a slower clock).

![Throughput against workers](throughput.svg)
