# Changelog

## 4.3.0

- **A new look.** Your prompt sits in a box with the time above it, tool calls
  are bordered cards, and a finished thought collapses to "Thought for Ns".
- **The conversation title is in the header.** Click it to rename.
- **Search your history.** The history list drops from the header with a
  search box, short times ("5m", "1d") and rename in place.
- **Diagrams and math.** A `mermaid` code block is drawn as a diagram, with
  its source one click away, and `$...$` / `$$...$$` are typeset. Both load
  only when an answer needs them.
- **Icons in the `/` menu.**

## 4.2.1

- **See your quota.** A gauge next to the `/` button shows how much is left,
  and when it comes back once it runs out. Click it (or type `/usage`) for every
  limit, the size of this chat and how much of it came from cache. Needs agy
  1.5.22 or newer; checking costs no quota.
- **Know what costs you quota.** The model menu says how many tokens a switch
  would send again, and the usage menu suggests compacting a long chat.
- **Lean by default.** New installs use Medium effort until you pick another,
  and a chat is summarized automatically at 100K tokens. Change them with the
  Effort slider and the `antigravity.autoCompact` setting.
- **The out-of-quota banner shows the real reset time** instead of a guess.
- **A retired model no longer blocks every message.** When agy dropped a model
  you had selected (Gemini 3.8 Flash, for example), the panel mistook the error
  for an effort problem and retried with the dead model in an endless loop. It
  now resets to Default.
- **Extra high effort on Default.** The slider offers the levels agy's model
  has, so Gemini 4 Hydrogen gets Low to Extra high.
- **The quota banner only suggests a different model that agy lists**, not a
  retired one or another effort level of the model that ran out.
- **Smoother menus.** Switches slide, the effort knob follows your pointer and
  settles on a level, and menus ease in. Clicking anywhere on a Sandbox or Tool
  access row flips it. All of it respects reduced motion.
- **The model menu stays put.** It no longer reopens after you close it early,
  and no longer rebuilds every second while a quota countdown is showing.
- **History shows names from agy's `/rename`** (#6). Rename in the terminal or
  in the panel; the latest one wins. History also opens faster, because it only
  reads the titles it shows.
- **The `/` menu keeps every command.** Typing part of a command no longer
  shrinks the list afterwards, a search with no match says so, and deleting back
  to `/` no longer closes the menu.
- **The install notice shows its own message** instead of a fixed one.

## 4.2.0

- **Model and effort work like Claude Code.** The model menu lists one row per
  model (Gemini 3.8 Flash, Gemini 3.1 Pro…) instead of one per effort variant,
  with an Effort slider underneath. For Gemini the slider switches between the
  model's `-low`/`-medium`/`-high` variants; on Default it sets `--effort`
  (Low/Medium/High); for models with a fixed level it is
  shown but disabled. Switching model keeps your effort, or the nearest level
  the new model has.
- **The model chip reads "Gemini 3.1 Pro Low"**, like Claude's "Opus High". The
  separate effort chip is gone.
- **The `/` button opens a Claude Code-style action menu**: a filter box, then
  Context, Model (with the effort slider, sandbox and tool-access switches),
  Customize, and every slash command. Arrow keys and Enter work.
- **New panel commands**: `/compact [instructions]` summarizes the conversation
  and continues in a fresh agy conversation seeded with the summary; `/init`
  creates or improves AGENTS.md; `/memory` opens AGENTS.md or GEMINI.md;
  `/review` reviews uncommitted changes; `/export` saves the transcript as
  Markdown; `/context` (alias `/cost`) shows the last turn's token usage;
  `/rename`, `/config`, `/permissions` and `/changelog` now run in the panel.
- **Effort retry resends the real prompt.** After an unsupported `--effort`,
  the retry of `/init`, `/review` or `/compact` sent the command's name.

## 4.1.5

- **The last line of an answer is no longer dropped** when agy ends its output
  without a newline.
- **Conversations are saved and titled again.** The fallback that finds a new
  conversation's id ran after the turn was closed and always gave up.
- **Resuming keeps the title.** It was renamed to the latest prompt on every
  stream event.
- **Saved replies and titles survive the upgrade.** They moved to per-workspace
  storage in 4.1.4 without being copied over.
- **Quota:** the banner's "Switch to" and "Choose model" buttons work; a passed
  reset time no longer re-runs `agy models` every second; "429" only counts as
  a rate limit when it is an HTTP status.
- **Add File/Folder to Chat works**, sending them as `@` references. "Open in
  editor" resolves workspace-relative paths.
- **Queue:** stopping or an error keeps queued attachments and context;
  queuing the same text twice keeps both sets of attachments; sending a queued
  message no longer takes context staged for the next one.
- **Tool rows count up** while running.
- **Slash-command replies are no longer ignored.**
- **Remote images in answers render as links**, not auto-loaded images, so a
  file agy reads cannot leak data through an image URL.

## 4.1.4

- **`/model` lists models again.** `agy models` gained a second column — the
  display name, tab-separated from the id. The header filter dropped any line
  containing whitespace, so a tab now meant every model was discarded and the
  picker read "No models available". The columns are parsed apart: the id is
  what `--model` receives, the name is what the menu and the chip show.
- **An empty model list says why.** "agy not found or `agy models` returned
  nothing" covered two very different problems and helped with neither. The
  row now carries the real reason, including agy's own error line.
- **A quota error no longer empties the model menu.** The message that
  delivered quota availability also carried an empty model list, which wiped
  the very menu its banner tells you to pick a replacement from.

## 3.6.1

- **The `+` browser reaches every workspace folder.** In a multi-root
  workspace it listed only the first, so the other folders were unreachable
  from the panel even though agy already had them in scope via `--add-dir`.

## 3.6.0

- **Tool access switch.** agy starts print mode in `request-review`, and a
  webview cannot answer a permission prompt — so `list_dir`, `view_file` and
  `run_command` were all being denied. The switch (Execution menu, off by
  default) passes `--dangerously-skip-permissions`.
- **A denied tool now says so.** agy does not fail the turn over one; the model
  works around the missing tool and answers anyway, which produced confident
  replies written without reading anything. Such a turn now ends with what
  happened and a button to enable access.

## 3.5.0

- README rewritten around what you get rather than how it works.
- Setting renamed `gemini-cli-vscode.antigravity.command` → **`antigravity.command`**.

## 3.4.1

- **`/mcp` and `/skills` are reachable.** The catalog showed its first twelve
  entries in authored order, so commands that only work in agy's TUI were
  taking the slots from ones that work here. Both rows also carry their count.

## 3.3.4

- Attribution across the listing: `author`, README byline, issues link.
- Marketplace banner in the icon's own palette.

## 3.3.2

- **Effort is a real slider.** One track, one knob, dragging. Snaps to the
  nearest stop while you drag and commits on release, so a full-width drag is
  one change rather than three. Arrow keys, Home and End work.

## 3.3.1

- **Esc stops a running turn.** It still closes an open menu first.
- The composer says what Enter will do: mid-turn it reads
  *"Queue a follow-up… • Esc to stop"*.

## 3.3.0

- **Messages typed mid-turn are queued, not sent instead of the turn.**
  Sending used to cancel the run, so a follow-up destroyed the answer it was
  following up on. Queued messages go out in order once the turn lands, in the
  same conversation. A stop or an error hands them back to the composer rather
  than dropping them.
- Fixed the stop button: the arrow's `<svg>` stayed in the flex flow, which
  pushed the stop square off-centre.
- New mascot icon, and a flat mark for the view tab.

## 3.2.9

- **Past conversations are named by the prompt they opened with**, read from
  agy's own transcript — including conversations started in the terminal.
  Every row used to read "started in terminal".
- Timestamps scope themselves: bare time today, "Yesterday", weekday within a
  week, month and day this year, year beyond that.

## 3.2.8

- Controls draw their contrast from the foreground rather than from theme
  border tokens. The slider track measured 1.34:1 against the menu on VS Code's
  stock dark theme — invisible, not dim.

## 3.2.7

- The effort slider and the sandbox switch live on their menu rows and adjust
  in place, instead of sending you to a separate panel.
- History and New are icons.

## 3.2.4

- **Generated images and video render in the conversation.** agy writes the
  file and does not always name it, so the panel follows any path in the reply
  *and* watches the artifact directory for files written during the turn.

## 3.2.3

- `+` offers "Upload a file" or "Browse workspace".
- Copy under an answer is an icon.

## 3.2.0

- Reasoning-effort slider, sandbox switch, `@` file mentions, MCP server list,
  custom skills, image paste with a thumbnail.

## 3.1.0

- **Tool rows, streaming prose and real token counts**, via agy's undocumented
  `--output-format stream-json`. Every tool row is a step the CLI reported.
- Fixed: stdin is closed on every spawn. agy was waiting on it, which made
  `agy models` hang for 25s instead of answering in 3s.

## 3.0.0

- Rebuilt around the Antigravity CLI (`agy`). The plain `gemini` CLI can no
  longer sign in with a personal Google account.
