# Page judge: is this page better than today's?

`agent-eval page-judge` shows blind readers today's page, what would replace it and a real company's page for the same job, and returns each page's faults with their place, scores and a verdict: `better than today`, `not better` or `cannot tell`.
It works for a website page and for a screen of an app. It needs `playwright` beside this package; without either installed, start it with `npx -y -p @tangle-network/agent-eval -p playwright agent-eval page-judge …`.

```sh
agent-eval page-judge evals/page-judge.json --with new=https://preview.example.com \
  --reader 'claude-opus-5-6=claude -p --model claude-opus-5-6 --tools Read'
```

The cases stay in the repository that owns the pages:

```json
{
  "pages": {
    "pricing": {
      "kind": "website first screen",
      "job": "What does it cost, and what would my use cost?",
      "contestants": { "live": "https://example.com/pricing", "ref:stripe": "https://stripe.com/pricing" }
    }
  }
}
```

- A contestant is an address or a picture. In a picture's path `{width}` stands for 1440 and 390. `--with <name>=<where>` adds one to every page, from an address, a folder of `<page>-<width>.png`, or a path with `{page}` and `{width}`; `--with live=…` replaces today's page, for screens behind a sign-in.
- `live` and one `ref:<company>` are required. Without them a page is only compared with its own siblings.
- If one contestant has no phone picture, nobody is scored on the phone.
- Look at the pictures before you pay for readers. A sign-up wall or a cookie notice over a page is scored with it.
- `readers` in the cases adds readers or replaces one of the eight in [the source](../src/page-judge.ts). `--private <criteria.json>`, a list of texts kept outside the repository, adds readers of whom the run keeps a digest and scores. A candidate that the private readers do not prefer is never `better than today`.

**A reader** is any command that takes the prompt on stdin, can look at the files in its folder, and prints JSON. Keep it to that folder: the run's own files name the contestants. The command above does, because `claude -p` refuses a file outside its folder unless `Read` is allowed in advance. Without `--reader` the run waits: it writes the packets to a temporary folder and prints where: let your own agents answer each `<page>/<reader>/prompt.md` into the run's `replies/<page>/<reader>@<model>.json`, then run the command on the run's folder. Packets stay outside the run, because its files name the contestants. The same call recomputes a finished run. In CI only that recomputation is allowed.

**Void.** Every packet holds two broken copies of the reference page: one blurred, one pushed out of its window. They are the path's [negative controls](./stages-and-paths.md). If any reader scores a copy as high as its original, on what they scored for both, or a reply is missing, the run is void, says why and exits 2. A blank on a broken copy takes nothing away from the other pages.

**Verdict.** Each reader's number for a page is the mean of their scores. The [paired decision](../src/paired-promotion-decision.ts) over readers compares the candidate with today's page, so with eight readers none may disagree. Add a second model with another `--reader` call on the same folder to give it more to go on. With two models the verdict names the count for each. Readers on one model share its habits: a verdict says what these readers prefer, not what customers do.

**Advice.** The verdict is always advice, and it names a winner only on a kind of page where these readers have been shown to make the owner's choice: at least 75% of the time, with the lower end of the 95% interval above 50%. On any other kind it says `cannot tell`, lists the pages in no order and leaves the faults to work with.
To measure readers, give a page case `picked`, the contestant the owner chose. Such a page gets no verdict. The run prints how often the readers made the owner's choice for each `kind` and writes it as `agreement` in `report.json`; copy that object into a repository's cases. Every report opens with it: the figures, the number of choices and the day. It holds for the same readers, prompt and model only. Repeated pairs and pairs that share a page make the interval look narrower than it is.

Every score is one [measurement row](./stages-and-paths.md) in `rows.jsonl`: the page is the item, the contestant the candidate, `<reader>@<model>` the judge, and the ruler covers the pictures, prompt and readers.
