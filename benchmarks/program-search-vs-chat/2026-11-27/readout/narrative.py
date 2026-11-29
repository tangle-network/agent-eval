"""Write the manifest build_report.py renders: the readout's files and its narrative (every figure here is read from the committed records).

    DISCO_LAB_RUN_URL=<Lab run-page base> python3 -I readout/narrative.py MANIFEST.json

Paths are this benchmark folder's. The Lab's run pages are private to its network, so their base URL comes from the environment and
is never committed; without it the run links are relative and do not resolve.
"""
import json
import os
import sys

stage = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
lab = os.environ.get('DISCO_LAB_RUN_URL', '')
ae = 'https://github.com/tangle-network/agent-eval/pull/'
disco = 'https://github.com/tangle-network/disco/pull/'
folder = 'https://github.com/tangle-network/agent-eval/tree/main/benchmarks/program-search-vs-chat/2026-11-27'

summary = [line.split(' | ') for line in open(f'{stage}/runs/engine-attempts-summary.txt').read().splitlines()]
pilots = ''.join(f'<tr><td><code>{cells[0]}</code></td><td>{cells[1].replace("turns ", "")}</td><td>{cells[2].replace("fresh ", "")}</td><td>{cells[3]}</td><td>{cells[4].replace("best ", "")}</td></tr>'
                 for cells in summary if not cells[0].endswith('e'))

lead = f"""<p><strong>At matched fresh tokens, the chat plays came out ahead.</strong> The registered estimand <code>searchMinusChat</code> is <strong>-0.50</strong> over 2 boards:
circle packing -1.00, first autocorrelation 0.00. Both arms ran GLM-5.4 on the same Coding Plan seat with <code>--variant low</code> and a 32k output cap per step.</p>
<div class=scroll><table><thead><tr><th>Board</th><th>Progress at matched tokens (search / chat)</th><th>Matched fresh tokens</th><th>Samples per hour (search / chat)</th><th>Refusal share (search / chat)</th></tr></thead><tbody>
<tr><td>Circle packing (validation)</td><td>0.00 / 1.00</td><td>142,005</td><td>21.0 / 3.6 (1.5 from admission)</td><td>0.27 (41 of 153 seat turns) / 0.00 (0 of 8 attempts)</td></tr>
<tr><td>First autocorrelation (rerun)</td><td>0.00 / 0.00</td><td>214,843</td><td>19.1 / none (no construction)</td><td>0.20 (54 of 264 seat turns) / 0.00 (0 of 2 attempts)</td></tr>
</tbody></table></div>
<p><strong>Circle packing.</strong> The chat run reproduced the record at 98,106 fresh tokens. Its construction is exactly feasible at 2.63598308491760578709, 8.7e-16 below the record's certified value, and the board check passed it.
At the matched 142,005 tokens, program search had scored 4 programs, and none improved on its 2.08 start. Over its full 2.87M tokens it reached 2.63598308491750809, which is exactly feasible but 9.9e-14 short, and never passed the check.</p>
<p><strong>First autocorrelation: still no information about the instruments.</strong> This is the board where only search can win, because a value below 1.50274348670958 cannot be recalled. The first chat run stalled (its root went idle at 01:51Z and the keeper stopped it at 03:56Z), so a fourth amendment, sealed before any rerun outcome existed, excluded it and pressed a rerun of the same play, seat and reasoning setting. The <a href="{lab}record-first-autocorrelation-inequality-20261128a">rerun</a> also ended without a construction, failing in the Runtime driver at 16:46Z, 1.2 hours into its 4. Under the amendment's rule the pair stays uninformative, and no further rerun happens without a new amendment. Program search's best, 1.50274348660267122, is an exactly checked strict beat of the bar by 1.07e-10. That is about 1% of the board's 1e-8 minimum improvement, and it sits 7.9e-5 above the open intervalplace claim, so no record is claimed.</p>"""

shows = """<p><strong>What it shows</strong></p><ul>
<li>On circle packing the chat play reached the known optimum with about a tenth of the fresh tokens program search spent getting within 1e-13 of it (98,106 vs 924,217). Program search never reached the optimum in 2.87M. The model, seat, reasoning setting and output cap were the same for both.</li>
<li>Program search scored 45 and 77 programs, far fewer than the about 150 that ShinkaEvolve's published circle-packing result took. Each program cost 62k to 64k fresh tokens, 60 to 68% of it reasoning; 37 of 153 and 91 of 264 seat turns hit the 32k step cap and needed the answer-now continuation. Another 20 to 27% of seat turns were refused for request rate (every refusal read "Rate limit reached for requests"). At chat's 142k tokens, that cost allows about two programs. The registration reads a shortfall with far fewer than 150 programs as a limit of the model's throughput on this seat, not evidence against the instrument. These runs fit that reading but do not test it.</li>
<li>From the published start, program search found an exactly feasible AC1 construction below the published bar: 1.50274348660267122 against 1.502743486709583. The margin is too small to count as a record.</li></ul>
<p><strong>What it does not show</strong></p><ul>
<li>Any general claim about program search against chat. There is one run per arm per board, two boards and one model, so there is no variance estimate.</li>
<li>Whether search beats chat where recall cannot help. Both GLM-5.4 chat runs on the first-autocorrelation board failed in the run path, not in the play. Each root worked 25 to 35 minutes, then waited on a result that never came (Runtime root-stream event <code>awaiting-result</code>). Neither delivered a construction, so this experiment does not answer that question.</li>
<li>Any wall-clock comparison. The arms ran at different hours on a shared plan: program search 23:12 to 03:14Z with refusal shares of 0.20 and 0.27, and the chat runs after 01:26Z with none refused. The registration compares tokens and samples only.</li>
<li>Whether chat found the circle-packing optimum or recalled it. The record is public. The chat run's traces show no web fetch, and it delivered the optimum in its second version. This experiment cannot separate recall from search; that is a guess, not a measurement.</li>
<li>How the arms compare deep into program search's budget. The registered matched point is the smaller arm's total, which here falls at 5% of program search's budget on both boards (142k of 2.87M, 254k of 4.80M). The full-budget columns are reported beside it.</li></ul>"""

sections = [
    {"heading": "What it shows and what it does not", "html": shows},
    {"heading": "The bounds", "html": """<ul>
<li><strong>Circle packing.</strong> The published record's sum, 2.6359830849176076, is not exactly feasible: its binary64 reading has 3 overlap or containment violations. Shrinking every radius by 6.2e-18 certifies 2.635983084917606652. The chat construction is 8.7e-16 below that certified value and program search's is 9.9e-14 below. This board is validation only.</li>
<li><strong>First autocorrelation.</strong> The bar is 1.502743486709583, from EinsteinArena solution 2615 by Atris (2026-10-13), and Tao's constants table lists Atris at 1.5027434868. An open claim, 1.5026648331747963 by intervalplace (open pull request #367, as recorded in disco <code>tools/live-boards/boards/ttt-ac1/world.json</code>), is 7.9e-5 below program search's best. No improvement on any of these is claimed.</li></ul>"""},
    {"heading": "Deviations and disclosures", "html": f"""<ul>
<li><strong>Seat turns after the deadline.</strong> Circle packing's engine run spent 3 seat turns (136,472 fresh tokens) after it ended at 01:15:20Z, and first autocorrelation's spent 1 turn (40,056) after 03:13:54Z. The <code>opencode</code> wrapper runs the CLI under <code>timeout</code> in a process group of its own, so the stop did not reach it. These tokens are counted in the totals and fall after both matched points. Fixed for later runs in <a href="{disco}4295">disco #4295</a>: a live probe saw shutdown go from 188 s to 3.3 s.</li>
<li><strong>Different wall-clock windows.</strong> The registered chat window runs from the first to the last metered row. For circle packing that is 02:42:38 to 03:16:12Z (0.56 h), while the run was admitted at 01:58:47Z, so its rate is 1.5 versions per hour from admission. The first-autocorrelation chat run metered once, at its stop, so its per-hour figures are undefined. The engine windows start at admission.</li>
<li><strong>First-autocorrelation chat runs, both failed.</strong> (1) <a href="{lab}record-first-autocorrelation-inequality-20261127a">20261127a</a>, excluded by the fourth amendment. In <code>traces behavior</code> its root was idle 94.5 minutes from 01:51Z, the last Runtime root-stream event was <code>awaiting-result</code> at 02:47Z, and the keeper stopped the run at 03:56Z after an interrupting note did not wake it. (2) <a href="{lab}record-first-autocorrelation-inequality-20261128a">20261128a</a>, the rerun: admitted 15:33:28Z with no queue wait, root last active 16:08Z, last Runtime root-stream event <code>awaiting-result</code> at 16:36Z. Its lifecycle rows record no stop request. Runtime settled at 16:46:01Z as driver-failed, and the run settled as failed at 16:50:58Z. The settle reason: the supervisor driver failed after 2 attempts, stopped by a terminal error. The retained provider stream exceeded its quiet interval, the provider status read unknown, and the replacement failed with <code>SandboxError: HTTP 403: Invalid authentication token</code>. It was not solved and not stopped by the keeper: it stalled, then failed in the harness. It metered 214,843 fresh and 3,179,200 cached tokens and wrote no construction. The cause of both stalls belongs to the chat-run path's owner.</li>
<li><strong>Cached tokens.</strong> The chat arms re-read their context from cache (3.23M and 11.65M cached tokens). Each program-search mutation turn starts a fresh OpenCode session, so it cached almost nothing (7,744 tokens). The registration compares fresh tokens; both columns are shown.</li>
<li><strong>Metering parity.</strong> Chat output tokens include reasoning: 3.47 characters per token over the full stream of <code>board-conference-matrix-glm54-on-20261127a</code>. The engine counts OpenCode's reasoning tokens in its fresh total.</li>
<li><strong>GLM-5.3 reference.</strong> The first-autocorrelation reference run's records span resumes over 10 days, so its per-hour figures mean nothing. Its one construction, 1.5615, is worse than the published start. The circle-packing reference's best, 2.6261664956, is not exactly feasible (2 violations).</li>
<li><strong>Kimi arm: not run.</strong> The registration runs it only if the Kimi seat's 7-day window has room after the GLM arms. The window was at 80% at the route ruling, and I did not measure it again.</li>
<li><strong>Priors.</strong> These are the coordinator's earlier measurements as stated: M1 (G 0.34 on c1c) and M2 (TTT G 0.77 against shuffled 0.69). With one run per cell, this readout does not move them.</li></ul>"""},
    {"heading": "Pilots", "html": f"""<p>Stopped engine attempts a to d are pilots, never the arm's outcome. Attempt b's 2.6181 on circle packing came from 166k fresh tokens before it was stopped for the concurrency amendment.</p>
<div class=scroll><table><thead><tr><th>Run</th><th>Seat turns by finish</th><th>Fresh tokens</th><th>Programs</th><th>Best distance, value</th></tr></thead><tbody>{pilots}</tbody></table></div>"""},
    {"heading": "Records", "html": f"""<ul>
<li>The registration: <a href="{ae}1374">agent-eval #1374</a> and <a href="{ae}1375">#1375</a>. The latter, sealed at 00:58Z before any chat outcome, added the contention disclosure. The fourth amendment, <a href="{ae}1379">#1379</a>, sealed at 15:15:00Z (digest f1af5ba7) before the rerun was pressed, excluded the stalled run and registered the rerun.</li>
<li>The readout: <a href="{ae}1377">agent-eval #1377</a>, updated with the rerun in <a href="{ae}1380">#1380</a>. <a href="{folder}">The folder</a> holds RUNS.json, results.json, every curve, construction and exact check, and <code>reproduce.sh</code>, which recomputes all of them. The merge gate ran it on a Beelink.</li>
<li>The engine: <a href="{disco}4281">disco #4281</a> (the evolve play type), <a href="{disco}4290">#4290</a> (four in flight, imports in the evolve block) and <a href="{disco}4295">#4295</a> (seat turns end with the run).</li>
<li>Chat runs: <a href="{lab}board-circle-packing-attempt-20261127a">board-circle-packing-attempt-20261127a</a> and <a href="{lab}record-first-autocorrelation-inequality-20261128a">record-first-autocorrelation-inequality-20261128a</a> (the rerun), and <a href="{lab}record-first-autocorrelation-inequality-20261127a">record-first-autocorrelation-inequality-20261127a</a> (excluded). Engine runs: <code>/mnt/traces/discovery-runs/_evolve/evolve-circle-packing-20261127e</code> and <code>evolve-first-autocorrelation-inequality-record-20261127e</code> on the Lab host.</li></ul>"""},
]

exact_intro = """<p><code>exact_check.py</code> reads each best construction twice, as binary64 and as its decimal text, both as exact rationals. For circle packing it checks every containment and overlap and certifies a shrink when needed. For first autocorrelation it computes the ratio by exact Kronecker squaring. Neither GLM-5.4 chat run on the first-autocorrelation board delivered a construction.</p>"""

runs = f'{stage}/runs/'
manifest = {
    "results": f"{stage}/results.json", "pricing": os.path.join(stage, '..', '..', '..', 'src', 'cost-ledger', 'pricing.ts'),
    "tokens": {run: json.load(open(f"{stage}/tokens/{run}.json")) for run in ("board-circle-packing-attempt-20261127a", "record-first-autocorrelation-inequality-20261127a", "record-first-autocorrelation-inequality-20261128a", "board-circle-packing-attempt-20261116a", "record-first-autocorrelation-inequality-20261117a")},
    "engineTokens": {run: json.load(open(f"{runs}{run}.json"))["seat"]["tokens"] for run in ("evolve-circle-packing-20261127e", "evolve-first-autocorrelation-inequality-record-20261127e")},
    "exact": {
        "Circle packing, chat GLM-5.4": f"{stage}/exact/board-circle-packing-attempt-20261127a.json",
        "Circle packing, program search": f"{stage}/exact/evolve-circle-packing-20261127e.json",
        "Circle packing, chat GLM-5.3": f"{stage}/exact/board-circle-packing-attempt-20261116a.json",
        "First autocorrelation, program search": f"{stage}/exact/evolve-first-autocorrelation-inequality-record-20261127e.json",
        "First autocorrelation, chat GLM-5.3": f"{stage}/exact/record-first-autocorrelation-inequality-20261117a.json",
    },
    "narrative": {"title": "Program search vs chat", "byline": "Registered comparison on two Discovery record boards, GLM-5.4 on the Coding Plan seat, read 2026-11-28",
                  "description": "ShinkaEvolve program search against Discovery chat plays at matched fresh tokens on circle packing and the first autocorrelation inequality: verdict, curves, throughput, seat contention and exact checks.",
                  "lead": lead, "exactIntro": exact_intro, "sections": sections,
                  "boards": {"circle-packing": "<p>Program search starts from 26 circles of radius 0.08, whose sum is 2.08. The chat play starts with no configuration. The GLM-5.4 chat run's first version was rejected by the certificate check, so its curve starts at its second version, which was solved. Chat's progress at the matched point counts that solved version.</p>",
                             "first-autocorrelation": "<p>Program search and the GLM-5.4 chat arm both start from the published construction. Neither GLM-5.4 chat run, the rerun nor the excluded stalled run, delivered a construction, so neither has a curve. The rerun's token total sets the matched point; the excluded run's row is shown for disclosure and is outside the estimand. The GLM-5.3 reference's one construction is worse than the published start.</p>"}},
}
json.dump(manifest, open(sys.argv[1] if len(sys.argv) > 1 else "manifest.json", "w"), indent=1)
