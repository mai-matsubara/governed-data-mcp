"""Trace-to-eval: record what the model saw, cut a trace before a decision, score the next turn.

Records only runs of this project's own harness on synthetic data (``gdm-compare --capture-traces``).
The audit log stays the record of what happened; a trace is what the model was shown and answered.
"""
