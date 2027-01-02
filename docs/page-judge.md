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

- A contestant is an address or a picture. In a picture's path `{width}` stands for 1440 and 390. `--with <name>=<where>` adds one to every page, from an address, a folder of `<page>-<width>.png`, or a path with `{page}` and `{width}`; `--with live=…` replaces today's page, for screens behind a sign-in. `--with ref:<company>=<address>` names the company's page for one run. `screen` on a page is the name its pictures carry, when that is another.
- `--window 1288x755 --theme dark` judges in the window and theme your people use. Companies' pages follow when they follow the system.
- `live` and one `ref:<company>` are required. Without them a page is only compared with its own siblings.
- If one contestant has no phone picture, nobody is scored on the phone.
- Look at the pictures before you pay for readers. A sign-up wall or a cookie notice over a page is scored with it.
- `readers` in the cases adds readers or replaces one of the eight in [the source](../src/page-judge.ts). `--private <criteria.json>`, a list of texts kept outside the repository, adds readers of whom the run keeps a digest and scores. A candidate that the private readers do not prefer is never `better than today`.

**A reader** is any command that takes the prompt on stdin, can look at the files in its folder, and prints JSON. Keep it to that folder: the run's own files name the contestants. The command above does, because `claude -p` refuses a file outside its folder unless `Read` is allowed in advance. Without `--reader` the run waits: it writes the packets to a temporary folder and prints where: let your own agents answer each `<page>/<reader>/prompt.md` into the run's `replies/<page>/<reader>@<model>.json`, then run the command on the run's folder. Packets stay outside the run, because its files name the contestants. The same call recomputes a finished run. In CI only that recomputation is allowed.

## Say what is weak

Seven general criteria say which page is better. For pages you change again and again, a **rubric** says what is weak, line by line. The built-in rubric `app` fits pages on which people follow, read and steer work: of agents, builds or jobs. It has [49 lines](../src/page-judge-app.ts), from the speed of a press over words, type, depth, icons and width to code, terminals, teams, states, keyboard and phone, and whether a person can do the job here at all. A program scores 24, five kinds of reader score 25: a first-time visitor, a product designer, a front-end engineer, somebody who runs twenty agents, and somebody with tired eyes and a keyboard.

```json
{
  "pages": {
    "build": {
      "kind": "app screen",
      "job": "Follow a build: see whether it runs, what failed and who is at work on it.",
      "rubric": "app",
      "dimensions": ["measured", "at_once", "words", "workers", "steps"],
      "questions": { "state": "Is it still running?", "failed": "What failed?" },
      "contestants": { "live": "https://example.com/builds/1", "ref:buildkite": "https://buildkite.com/bun/bun/builds/152468" }
    }
  }
}
```

- `dimensions` takes the lines that fit the job; `measured` stands for all that a program scores. Without it a page takes every line, which is too much for one reading. `questions` are what its visitor wants to know, and `at_once` and `clicks` are about them. With `"opening": true` the readers see up to five different pictures of the page while it opens, and nothing else.
- Each line has a described 2 and 9. Readers know the pages by letters, give the place on the picture that earned each score, and sort every fault under a line. The report shows two such places for each weak line.
- Fewer than eight readers need a second model before a verdict is possible. The verdict comes from the readers alone.
- A line with `measured` is scored by a program and never by a reader: a straight line through the values at 2 and at 9. [The source](../src/page-judge-probe.ts) lists the facts. They need an address; for a picture the score stays unknown.
- **`broken` is the control.** Readers get the company's page with that fault made in it, a program measures today's page with it. [The source](../src/page-judge-breaks.ts) lists the faults. The copy must score below 5 and below its original. If one reader misses that, the line does not count on that page, and the report names the reader. Such a page therefore needs a `ref:` with an address.
- Seconds count only on a machine with fewer waiting processes than processors. Measured elsewhere, give them with `--facts`.
- A page with `picked` also counts, for each line, how often the contestant the owner chose was the best one there. Copy `rubrics.<name>.agreement` from `report.json` into the rubric. Until then each line says `unknown`.

**Your own lines** stand in the cases beside `pages`. Under the name `app` they add to the built-in rubric or replace a line or reader of it; under another name they are a rubric of their own, which then needs `readers` too:

```json
{
  "rubrics": {
    "app": {
      "dimensions": {
        "body_size": {
          "asks": "Most words are large enough to read.",
          "at2": "14 px.", "at9": "17 px.",
          "broken": "tiny",
          "measured": { "fact": "body_size", "at2": 14, "at9": 17 }
        }
      }
    }
  }
}
```

**What no look at a page can tell** comes with `--facts`: `reacts`, `first_time`, `again`, `stand_ins` and `dead` need presses on a quiet machine, `own_rules` the app's own checks, `jobs` and `job_presses` somebody who walks through each job. Give them for the page, and as `plant:<fault>` for its broken copy; without the copy the line does not count.

**A screen that only your own test server shows** is measured by the same program. `agent-eval page-judge --scripts` prints it as JSON. Run `measure` in the page for its facts, `keys` after one press of Tab, and `targets` in a window as wide as a phone. Each returns an object that fits into `--facts`. One of `faults` makes the broken copy first: run its `after` when the page stands, its `before` before the page loads.

**A door** opens pages behind a sign-in without signing in. `--door <module>` names a module of the repository that owns the pages. Its default export gets `{ context, address, page, contestant }`, prepares the browser context, for example with recorded answers of the server, and returns `{ address, ready, answers }`. `ready` is a selector. `answers` tells the program how to recognise the answer to each question and what to press for it:

```js
export default async ({ context, address }) => {
  await context.route('**/api/**', answerFromRecording)
  return { address, ready: 'main h1', answers: { cost: { find: '\\$\\d', press: ['Usage'] } } }
}
```

In `press`, `Views > Team` looks only inside what is labelled Views, and `↓` is a look one screen further down. With `drawn`, a canvas one can see after the last press counts as the answer: no program reads the words in it, so look yourself first. A route that does not end at the answer counts as "never".

A company's page is never opened through the door.

## What a run is worth

**Void.** Every packet without a rubric holds two broken copies of the reference page: one blurred, one pushed out of its window. They are the path's [negative controls](./stages-and-paths.md). If any reader scores a copy as high as its original, on what they scored for both, or a reply is missing, the run is void, says why and exits 2. A blank on a broken copy takes nothing away from the other pages.

**Verdict.** Each reader's number for a page is the mean of their scores. The [paired decision](../src/paired-promotion-decision.ts) over readers compares the candidate with today's page, so with eight readers none may disagree. Add a second model with another `--reader` call on the same folder to give it more to go on. With two models the verdict names the count for each. Readers on one model share its habits: a verdict says what these readers prefer, not what customers do.

**Advice.** The verdict is always advice, and it names a winner only on a kind of page where these readers have been shown to make the owner's choice: at least 75% of the time, with the lower end of the 95% interval above 50%. On any other kind it says `cannot tell`, lists the pages in no order and leaves the faults to work with.
To measure readers, give a page case `picked`, the contestant the owner chose. Such a page gets no verdict. The run prints how often the readers made the owner's choice for each `kind` and writes it as `agreement` in `report.json`; copy that object into a repository's cases. Every report opens with it: the figures, the number of choices and the day. It holds for the same readers, prompt and model only. Repeated pairs and pairs that share a page make the interval look narrower than it is.

Every score is one [measurement row](./stages-and-paths.md) in `rows.jsonl`: the page is the item, the contestant the candidate, `<reader>@<model>` the judge, and the ruler covers the pictures, prompt and readers.
