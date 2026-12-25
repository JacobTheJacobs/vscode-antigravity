/* Runs every panel suite in headless Chrome, plus the title checks in Node. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

const root = path.join(__dirname, '..');
let failed = 0;

/* ---------- titles (out/ is built by `npm test` first) ---------- */
const { parseAnnotationTitle, pickTitle } = require(path.join(root, 'out', 'agy', 'titles.js'));
const eq = (name, got, want) => {
  if (got === want) return;
  failed++;
  console.log(`FAIL  node: ${name}: ${JSON.stringify(got)} [want ${JSON.stringify(want)}]`);
};
eq('quotes and accents', parseAnnotationTitle('title:"panel \\"quote\\" tést"'), 'panel "quote" tést');
eq('octal bytes', parseAnnotationTitle('title: "caf\\303\\251 \\\\ x"'), 'café \\ x');
eq('after other fields', parseAnnotationTitle('archived:true  title:"B"'), 'B');
eq('no title', parseAnnotationTitle('archived:true  subtitle:"x"'), '');
const t = { panel: 'panel', panelRenamedAt: 0, agy: 'agy', agyRenamedAt: 5 };
eq('agy name beats an automatic title', pickTitle(t), 'agy');
eq('a later panel rename wins', pickTitle({ ...t, panelRenamedAt: 9 }), 'panel');
eq('an earlier panel rename loses', pickTitle({ ...t, panelRenamedAt: 2 }), 'agy');
eq('never renamed in agy', pickTitle({ ...t, agy: '', agyRenamedAt: 0 }), 'panel');

/* ---------- quota ---------- */
const { parseQuota, supportsUsage } = require(path.join(root, 'out', 'agy', 'quota.js'));
const usage = (...buckets) => JSON.stringify({ command: { data: { groups: [{ name: 'Gemini Models', description: 'Models within this group: Gemini 4 Hydrogen', buckets }] } } });
const read = (b) => JSON.stringify((parseQuota(usage(b)) || [])[0]?.buckets[0]);
eq('quota used up', read({ name: 'Weekly Limit Remaining', remaining_fraction: 0, reset_time: '2026-12-13T14:51:36Z' }),
  JSON.stringify({ name: 'Weekly Limit', remaining: 0, resetAt: Date.UTC(2026, 11, 13, 14, 51, 36) }));
eq('counted quota', read({ name: 'Daily', remaining_amount: '12' }), '{"name":"Daily","amount":12}');
eq('a missing balance is not 0%', read({ name: 'Weekly Limit Remaining' }), undefined);
eq('not JSON', parseQuota('Please sign in'), undefined);
eq('an error reply', parseQuota('{"status":"ERROR"}'), undefined);
eq('usage needs agy 1.5.22', ['1.5.21', '1.5.22', '1.5.29', '1.10.0', '2.0.0', 'dev'].map(supportsUsage).join(), 'false,true,true,true,true,false');

/* ---------- lean defaults ---------- */
const { chatEnv } = require(path.join(root, 'out', 'agy', 'lean.js'));
const VAR = 'AGY_CLI_AUTO_COMPACT_OVERRIDE';
eq('auto-compact values', ['100K', '0.5m', '80%', '90000', 'off', '', '0', 'x1', undefined].map((v) => chatEnv({}, v)[VAR] || '-').join(),
  '100K,0.5M,80%,90000,-,-,-,-,-');
eq('an exported value wins', chatEnv({ [VAR]: '800K' }, '100K')[VAR], '800K');

/* ---------- models & --effort gating ---------- */
const {
  parseModels,
  isOrchestratorModel,
  modelEncodesEffort,
  supportsOrchestratorSettings,
  readOrchestratorDefaults,
  buildOrchestratorSettingsArg,
} = require(path.join(root, 'out', 'agy', 'models.js'));
eq('orchestrator slugs detected',
  ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'gemini-4-neon-high', 'gemini-4-neon', ''].map(isOrchestratorModel).join(),
  'true,true,true,false,false,false');
eq('modelEncodesEffort excludes --effort for orchestrator',
  ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-4-neon-high', 'claude-opus-5-5', 'gemini-4-neon', ''].map(modelEncodesEffort).join(),
  'true,true,true,true,false,false');
const parsedModels = parseModels('gemini-pro-orchestrator-neon\tOrchestrator (Neon)\ngemini-4-neon-high\tGemini 4 Neon (High)\n');
eq('parseModels parses id and label', parsedModels.map((m) => `${m.id}=${m.label}`).join('|'),
  'gemini-pro-orchestrator-neon=Orchestrator (Neon)|gemini-4-neon-high=Gemini 4 Neon (High)');

eq('supportsOrchestratorSettings checks 1.5.14+',
  ['1.5.30', '1.5.14', '1.5.13', '1.4.99', '2.0.0', ''].map(supportsOrchestratorSettings).join(),
  'true,true,false,false,true,false');

eq('readOrchestratorDefaults handles BOM, valid JSON, and malformed JSON',
  JSON.stringify([
    readOrchestratorDefaults('\uFEFF{"orchestrator":{"planner":"Gemini 4 Neon (High)","executor":"Claude Opus 5.5"}}'),
    readOrchestratorDefaults('not valid json'),
    readOrchestratorDefaults('{"orchestrator":{"planner":123,"executor":""}}'),
  ]),
  '[{"planner":"Gemini 4 Neon (High)","executor":"Claude Opus 5.5"},{},{}]');

const orchLabels = {
  'gemini-pro-orchestrator-neon': 'Orchestrator (Neon)',
  'gemini-4-neon-low': 'Gemini 4 Neon (Low)',
  'gemini-4-neon-high': 'Gemini 4 Neon (High)',
  'claude-opus-5-5': 'Claude Opus 5.5',
};
eq('buildOrchestratorSettingsArg resolves labels and guards non-orchestrator/old CLI/unset',
  JSON.stringify([
    buildOrchestratorSettingsArg({
      model: 'gemini-pro-orchestrator-neon',
      planner: 'gemini-4-neon-low',
      executor: 'claude-opus-5-5',
      labels: orchLabels,
      agyVersion: '1.5.30',
    }),
    buildOrchestratorSettingsArg({
      model: 'gemini-pro-orchestrator-neon',
      planner: 'gemini-4-neon-low',
      executor: '',
      labels: orchLabels,
      agyVersion: '1.5.30',
    }),
    buildOrchestratorSettingsArg({
      model: 'gemini-pro-orchestrator-neon',
      planner: '',
      executor: '',
      labels: orchLabels,
      agyVersion: '1.5.30',
    }),
    buildOrchestratorSettingsArg({
      model: 'gemini-4-neon-high',
      planner: 'gemini-4-neon-low',
      executor: 'claude-opus-5-5',
      labels: orchLabels,
      agyVersion: '1.5.30',
    }),
    buildOrchestratorSettingsArg({
      model: 'gemini-pro-orchestrator-neon',
      planner: 'gemini-4-neon-low',
      executor: 'claude-opus-5-5',
      labels: orchLabels,
      agyVersion: '1.5.13',
    }),
  ]),
  JSON.stringify([
    JSON.stringify({ orchestrator: { planner: 'Gemini 4 Neon (Low)', executor: 'Claude Opus 5.5' } }),
    JSON.stringify({ orchestrator: { planner: 'Gemini 4 Neon (Low)' } }),
    undefined,
    undefined,
    undefined,
  ]));
/* ---------- transcript replay & pagination ---------- */
const { extractUserPrompt, parseTranscriptLines, sliceReplayPage, extractFirstUserTitle } = require(path.join(root, 'out', 'agy', 'transcript.js'));
eq('extractUserPrompt preserves newlines', extractUserPrompt('<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA><USER_REQUEST>line 1\n\nline 2</USER_REQUEST>'), 'line 1\n\nline 2');
eq('extractUserPrompt strips /compact wrapper', extractUserPrompt('<USER_REQUEST><previous_conversation_summary>\nsummary here\n</previous_conversation_summary>\n\nThis conversation continues from the summary above.\n\nnext prompt</USER_REQUEST>'), 'next prompt');

const parsedMixed = parseTranscriptLines([
  'not json',
  JSON.stringify({ type: 'GENERIC', content: 'ignored' }),
  JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>first\nprompt</USER_REQUEST>' }),
  JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Let me check.', tool_calls: [{ name: 'view_file' }, { name: 'grep_search' }] }),
  JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Done.' }),
  JSON.stringify({ type: 'ERROR_MESSAGE', error: 'rate limited' }),
]);
eq('parseTranscriptLines turns count', parsedMixed.turns.length, 6);
eq('parseTranscriptLines preserves role order', parsedMixed.turns.map((x) => `${x.role}:${x.text}`).join('|'),
  'user:first\nprompt|assistant:Let me check.|tool:view_file|tool:grep_search|assistant:Done.|error:rate limited');
eq('parseTranscriptLines detects assistant content', parsedMixed.hasAssistantText, true);

const parsedLegacy = parseTranscriptLines([
  JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>hi</USER_REQUEST>' }),
  JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'list_dir' }] }),
]);
eq('legacy tool-only sets hasAssistantText false', parsedLegacy.hasAssistantText, false);
eq('legacy sliceReplayPage marks full=false', sliceReplayPage(parsedLegacy).full, false);

const manyTurns = {
  turns: Array.from({ length: 500 }, (_, i) => ({ role: 'user', text: 't' + i })),
  hasAssistantText: true,
  hasPlannerResponses: true,
};
const page1 = sliceReplayPage(manyTurns, undefined, 200);
eq('tail page1 range', `${page1.startIndex}-${page1.turns.length}-${page1.hasMore}`, '300-200-true');
eq('tail page1 first/last', `${page1.turns[0].text}..${page1.turns[199].text}`, 't300..t499');
const page2 = sliceReplayPage(manyTurns, page1.startIndex, 200);
eq('tail page2 range', `${page2.startIndex}-${page2.turns.length}-${page2.hasMore}`, '100-200-true');
const page3 = sliceReplayPage(manyTurns, page2.startIndex, 200);
eq('tail page3 range', `${page3.startIndex}-${page3.turns.length}-${page3.hasMore}`, '0-100-false');
eq('tail page3 first', page3.turns[0].text, 't0');

const paddedLines = [
  JSON.stringify({ type: 'GENERIC', content: 'z'.repeat(80000) }),
  JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>past\n64kb</USER_REQUEST>' }),
];
eq('extractFirstUserTitle scans past 64KB', extractFirstUserTitle(paddedLines), 'past 64kb');

/* ---------- markdown tables ---------- */
require(path.join(root, 'media', 'agy', 'markdown.js'));
const renderMd = globalThis.AgyMarkdown.render;

/* ---------- mermaid fences and math ---------- */
eq('closed mermaid fence -> diagram slot', /class="md-mermaid" data-state="pending"/.test(renderMd('```mermaid\ngraph TD; A-->B\n```')), true);
eq('MERMAID fence name is case-insensitive', /md-mermaid/.test(renderMd('```Mermaid\ngraph TD; A-->B\n```')), true);
eq('unclosed mermaid fence stays code', [/md-mermaid/.test(renderMd('```mermaid\ngraph TD; A-->')), /md-code/.test(renderMd('```mermaid\ngraph TD; A-->'))].join(), 'false,true');
eq('empty mermaid fence stays code', /md-mermaid/.test(renderMd('```mermaid\n\n```')), false);
eq('mermaid source is escaped', renderMd('```mermaid\ngraph TD; A["<img src=x onerror=alert(1)>"]\n```').includes('<img'), false);
eq('inline math', renderMd('x $a+b$ y'), '<p>x <span class="md-math" data-tex="a+b">a+b</span> y</p>');
eq('display math', /md-math-display" data-tex="\\sum_i i" data-display="1"/.test(renderMd('$$\\sum_i i$$')), true);
eq('\\( \\) and \\[ \\]', (renderMd('\\(a\\) and \\[b\\]').match(/md-math/g) || []).length, 3);
eq('money is not math', renderMd('costs $5 and $10, or $3.50'), '<p>costs $5 and $10, or $3.50</p>');
eq('code spans stay literal', renderMd('use `$HOME` and `$x$`'), '<p>use <code>$HOME</code> and <code>$x$</code></p>');
eq('math inside a fence stays code', /md-math/.test(renderMd('```\n$x$\n```')), false);
eq('tex cannot inject', renderMd('$<img src=x onerror=1>$').includes('<img'), false);

eq('basic GFM table markup',
  renderMd('| Name | Role |\n| --- | --- |\n| Ada | Eng |'),
  '<div class="md-table-wrap"><table class="md-table"><thead><tr><th>Name</th><th>Role</th></tr></thead><tbody><tr><td>Ada</td><td>Eng</td></tr></tbody></table></div>');

eq('table alignment classes',
  renderMd('| L | C | R | D |\n| :--- | :---: | ---: | --- |\n| 1 | 2 | 3 | 4 |'),
  '<div class="md-table-wrap"><table class="md-table"><thead><tr><th class="md-align-left">L</th><th class="md-align-center">C</th><th class="md-align-right">R</th><th>D</th></tr></thead><tbody><tr><td class="md-align-left">1</td><td class="md-align-center">2</td><td class="md-align-right">3</td><td>4</td></tr></tbody></table></div>');

eq('table without outer pipes',
  renderMd('A | B\n---|---\n1 | 2'),
  '<div class="md-table-wrap"><table class="md-table"><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table></div>');

const inlineTable = renderMd('| Col |\n| --- |\n| **b** *i* `c` [x](https://example.com) |');
eq('table cell inline formatting',
  [
    inlineTable.includes('<strong>b</strong>'),
    inlineTable.includes('<em>i</em>'),
    inlineTable.includes('<code>c</code>'),
    inlineTable.includes('href="https://example.com"'),
  ].join(),
  'true,true,true,true');

eq('escaped and inline-code pipes do not split cells',
  renderMd('| Expr | Esc |\n| --- | --- |\n| `a | b` and `c \\| d` | x \\| y |'),
  '<div class="md-table-wrap"><table class="md-table"><thead><tr><th>Expr</th><th>Esc</th></tr></thead><tbody><tr><td><code>a | b</code> and <code>c | d</code></td><td>x | y</td></tr></tbody></table></div>');

eq('uneven body rows pad and truncate to header width',
  renderMd('| A | B |\n| --- | --- |\n| 1 |\n| 1 | 2 | 3 |'),
  '<div class="md-table-wrap"><table class="md-table"><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td></td></tr><tr><td>1</td><td>2</td></tr></tbody></table></div>');

eq('header-only table omits empty tbody',
  renderMd('| A | B |\n| --- | --- |'),
  '<div class="md-table-wrap"><table class="md-table"><thead><tr><th>A</th><th>B</th></tr></thead></table></div>');

eq('streaming partial table and hr stay clean',
  [
    renderMd('| A | B |'),
    renderMd('| A | B |\n| ---'),
    renderMd('---'),
  ].join('|'),
  '<p>| A | B |</p>|<p>| A | B |\n| ---</p>|<hr>');

const fencedTable = renderMd('```md\n| A | B |\n| --- | --- |\n| 1 | 2 |\n```');
eq('pipes inside fenced code stay literal',
  `${fencedTable.includes('<table')}:${fencedTable.includes('<pre><code>| A | B |')}`,
  'false:true');

const xssTable = renderMd('| <img src=x onerror=alert(1)> |\n| --- |\n| <script>alert(1)</script> |');
eq('table XSS stays escaped',
  `${xssTable.includes('<img')}:${xssTable.includes('<script')}:${xssTable.includes('&lt;img')}:${xssTable.includes('&lt;script')}`,
  'false:false:true:true');

/* ---------- markdown lists ---------- */
eq('ordered list keeps numbering with nested bullets',
  renderMd('1. First\n   - sub a\n   - sub b\n2. Second\n   - sub c\n3. Third'),
  '<ol><li>First<ul><li>sub a</li><li>sub b</li></ul></li><li>Second<ul><li>sub c</li></ul></li><li>Third</li></ol>');

eq('3-level nested list closes cleanly',
  renderMd('- Top\n  - Mid\n    1. Deep 1\n    2. Deep 2\n  - Mid 2\n- Top 2'),
  '<ul><li>Top<ul><li>Mid<ol><li>Deep 1</li><li>Deep 2</li></ol></li><li>Mid 2</li></ul></li><li>Top 2</li></ul>');

eq('loose ordered list preserves start number',
  renderMd('1. First\n\n2. Second'),
  '<ol><li>First</li></ol><ol start="2"><li>Second</li></ol>');

const splitOrdered = renderMd('1. First\n```\ncmd\n```\n2. Second');
eq('code-split ordered list preserves start number',
  `${splitOrdered.includes('<ol><li>First</li></ol>')}:${splitOrdered.includes('<ol start="2"><li>Second</li></ol>')}`,
  'true:true');

eq('explicit non-1 ordered list start',
  renderMd('4. Fourth\n5. Fifth'),
  '<ol start="4"><li>Fourth</li><li>Fifth</li></ol>');

eq('indented continuation stays inside list item',
  renderMd('1. First\n   continued\n2. Second'),
  '<ol><li>First continued</li><li>Second</li></ol>');

eq('same-indent ul then ol switches list tag',
  renderMd('- Bullet\n1. Num'),
  '<ul><li>Bullet</li></ul><ol><li>Num</li></ol>');

const xssNestedList = renderMd('1. Ok\n   - <img src=x onerror=alert(1)>');
eq('nested list XSS stays escaped',
  `${xssNestedList.includes('<img')}:${xssNestedList.includes('&lt;img')}`,
  'false:true');

/* ---------- panel suites ---------- */
const candidates = [
  process.env.CHROME, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);
const onPath = (c) => /[\\/]/.test(c)
  ? fs.existsSync(c)
  : (process.env.PATH || '').split(path.delimiter).some((d) => fs.existsSync(path.join(d, c)));
const chrome = candidates.find(onPath);
if (!chrome) {
  console.error('No Chrome, Chromium or Edge found. Set CHROME to its path.');
  process.exit(1);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-panel-'));
const media = path.join(root, 'media', 'agy');
fs.copyFileSync(path.join(media, 'panel.js'), path.join(dir, 'panel.js'));
fs.copyFileSync(path.join(media, 'markdown.js'), path.join(dir, 'markdown.js'));
fs.copyFileSync(path.join(media, 'panel.css'), path.join(dir, 'ag.css'));

for (const file of fs.readdirSync(__dirname).filter((f) => f.endsWith('.suite.html'))) {
  const html = fs.readFileSync(path.join(__dirname, file), 'utf8') +
    '\n<script>window.__run && window.__run();</script>\n';
  fs.writeFileSync(path.join(dir, file), html);
  const r = spawnSync(chrome, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--user-data-dir=' + path.join(dir, 'profile'),
    '--virtual-time-budget=15000', '--dump-dom', pathToFileURL(path.join(dir, file)).href,
  ], { encoding: 'utf8', timeout: 90000, maxBuffer: 64 * 1024 * 1024 });
  const m = /<pre id="result"[^>]*>([\s\S]*?)<\/pre>/.exec(r.stdout || '');
  const lines = m ? m[1].split('\n') : [];
  const bad = lines.filter((l) => /^FAIL|THREW/.test(l));
  if (!lines.length) bad.push('no result: ' + (r.error ? r.error.message : 'the suite did not finish'));
  failed += bad.length;
  console.log(`${bad.length ? 'FAIL' : 'ok  '}  ${file}  ${lines.filter((l) => /^(PASS|FAIL)/.test(l)).length || lines.length} checks`);
  bad.forEach((l) => console.log('      ' + l));
}
try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Chrome may still hold it */ }
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
