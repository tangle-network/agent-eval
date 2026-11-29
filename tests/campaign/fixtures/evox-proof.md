# SkyDiscover EvoX proof

The proof runs SkyDiscover's official EvoX controller on synthetic Python code. Agent Eval owns the independent cases, candidate scoring, bounded model calls, and final paired assessment. The deterministic local model fixture supplies known code and charges zero dollars. This proof exercises solution evolution and the external worker boundary. Its single EvoX iteration leaves generated search strategy evolution unmeasured.

EvoX can import generated Python into its controller. Run this fixture only through the isolated Linux launcher, which mounts the official Python source and Eval checkout read-only and gives both the evaluator and optimizer a private loopback network with no external egress.

On the Beelink gate after the frozen Eval install, prepare the pinned upstream checkout and run the proof:

```bash
sky=$(mktemp -d)
git clone https://github.com/skydiscover-ai/skydiscover "$sky"
git -C "$sky" checkout --detach 0d932b690670a7e544388ad362e9876c8bd256a0
uv sync --project "$sky" --frozen --no-dev --python 3.12
bash tests/campaign/fixtures/run-evox-proof.sh "$sky"
```

Only training and selection case IDs reach the Python controller. The final paired case scores and model usage come from Agent Eval's existing report. The fixture fails if the official child declines to produce a changed candidate or if the independently measured code fails to preserve the sum while reducing executed lines.
