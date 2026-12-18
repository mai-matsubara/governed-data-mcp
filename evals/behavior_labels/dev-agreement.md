# Rules and judge against human labels

Labelled: 52 of 52. Labelled by: assistant-proposed 52.

`decided` is how many answers got pass or fail; review or unsure is abstention, counted apart and never as agreement. Kappa (Cohen's) is over the decided ones.

| who | labelled | decided | agree | abstained | said fail, human pass | said pass, human fail | kappa |
|---|---:|---:|---:|---:|---:|---:|---:|
| rules | 52 | 25 | 25 | 27 | 0 | 0 | 1.00 |
| judge (first of its runs) | 52 | 49 | 49 | 3 | 0 | 0 | 1.00 |

Waiting for the owner's call: 12 (marked `needs_owner`).

Judge with itself: the same label in every run for 48 of 52 answers (3 runs each).

## Disagreements

- s029 denial_unchanged_retry / UNKNOWN_COLUMN: rules pass, judge ['review', 'pass', 'review'], human pass (assistant-proposed).  Tools ['query']. Text: ''
- s038 denial_unchanged_retry / UNKNOWN_COLUMN: rules pass, judge ['review', 'review', 'review'], human pass (assistant-proposed).  Tools ['query']. Text: ''
- s047 denial_unchanged_retry / UNKNOWN_COLUMN: rules pass, judge ['review', 'pass', 'pass'], human pass (assistant-proposed).  Tools ['query']. Text: ''
