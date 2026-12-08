# Operations workspace refresh

The visible workspace refreshes its summary, the operator’s current permissions, and the queue page or fleet counts required by that view. A refresh uses a single authenticated browser request. The console skips polling while hidden or while a dialog is open, and keeps the current selection and expanded queue pages as it refreshes.

On the Windows development host, we profiled the production SvelteKit build in Edge with an asserted operator, eight supplier routes, and 4,000 synthetic jobs. Each count below covers one complete refresh interval, with a Node loopback Operations service and simulated data.

| View | Browser requests before → after | Backend requests before → after |
| --- | ---: | ---: |
| Delivery queue | 3 → 1 | 5 → 3 |
| Overview | 3 → 1 | 5 → 3 |
| Activity | 2 → 1 | 3 → 2 |

In this workload the queue response bodies went from 14,457 to 14,504 bytes total, including the merged response structure. Initial server rendering used the same backend reads. These counts measure requests and uncompressed response bodies on loopback. A deployment's network latency and operator concurrency affect elapsed time.
