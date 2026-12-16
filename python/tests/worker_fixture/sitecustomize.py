"""Inject the same isolated Memory boundary in detached test Workers."""
import sys

if "cosens.rsi.worker" in sys.orig_argv:
    from cosens import memory
    from learning_fixture import batch, search

    memory.memory_experience_search = search
    memory.memory_experience_batch = batch
