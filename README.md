# opencode-cotabby-bridge

Cotabby inline completion for the **OpenCode TUI** (OpenCode V2).

This is the OpenCode counterpart to
[`nvim-cotabby-bridge`](https://github.com/iaurman/nvim-cotabby-bridge). It reads the message you are
composing, sends it (plus a bounded excerpt of the session conversation) to the local Cotabby app,
paints Cotabby's suggestion at the caret, and inserts the accepted text. It registers **no accept
keybinding**: Cotabby owns the accept gesture, exactly like the Neovim plugin.

## Why it can use OpenCode context

The plugin sends the last few user/assistant turns to Cotabby alongside the draft. That means the
suggestion is conditioned on what you and the agent just said — not only on the sentence at the
caret. Conversation context is kept **on-device**: the Cotabby request factory drops it when the
selected engine is a remote OpenAI-compatible endpoint.

## Requirements

- macOS with Cotabby running a build that includes the external-editor bridge (the
  [`iaurman/cotabby`](https://github.com/iaurman/cotabby) fork until it lands upstream).
- OpenCode V2 with TUI plugins enabled.

## Install

### From GitHub (recommended)

OpenCode accepts npm-compatible Git package specs, so the plugin does not need to be published to
npm. Add it to your global CLI config (`~/.config/opencode/cli.json`):

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["github:iaurman/opencode-cotabby-bridge"]
}
```

The object form is equivalent and only needs `options` when you want to override a default:

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": [
    {
      "package": "github:iaurman/opencode-cotabby-bridge"
    }
  ]
}
```

The default `placement` is `ghost` (inline at the caret), so no options are required.

The repository ships a `package.json` with a `./tui` export, which is what the GitHub install uses.

> `opencode-cotabby-bridge` is **not on npm yet**. Use the `github:` spec above (or the local clone
> below), not the bare package name.

### From a local clone

```bash
git clone https://github.com/iaurman/opencode-cotabby-bridge ~/plugins/opencode-cotabby-bridge
```

Then use the absolute path to that clone (OpenCode does not expand `~` here):

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["/Users/you/plugins/opencode-cotabby-bridge"]
}
```

OpenCode reloads TUI plugins when `cli.json` changes. If the plugin was added while the TUI was
running, run `/reload` (or restart the TUI) once so the `tui.tsx` part is mounted.

The plugin connects to the Unix socket named in
`~/Library/Application Support/Cotabby/bridge.json`, which Cotabby writes on launch.

## How it works

1. The plugin attaches when the composer gains focus (`focused_editor`) and subscribes to the
   textarea's `content-changed` and `cursor-changed` events — the same events the host UI uses.
   There is no polling and no periodic buffer read; it also attaches once at load if the composer
   is already focused.
2. On content or cursor changes (and when the route is a session or the home composer), it
   debounces for a short pause and sends:
   - the bounded text before/after the caret,
   - the last ~10 conversation turns (bounded),
   to Cotabby over the same Unix-socket bridge the Neovim plugin uses.
3. Cotabby generates through its normal engine/settings pipeline and pushes `suggestion`.
4. By default the plugin draws it as **inline ghost text at the caret**. `placement` also supports
   the model row (`Build auto · model   ⤷ prediction`), the footer status row, and a reserved row
   above the input (see below).
5. Pressing your Cotabby accept key makes Cotabby swallow the key and push `accept`; the plugin
   calls `insertText` on the composer. Repeated Tab advances word by word. The plugin deliberately
   does **not** request a new generation after each accept, so rapid presses consume Cotabby's
   already-generated tail instantly instead of paying model latency per word.

## Hand-off to the external editor (nvim)

OpenCode's **Open external editor** (`<leader>e` by default) writes the prompt to
`$TMPDIR/<digits>.md` and spawns `$EDITOR` as a child of the TUI process. The plugin uses that:

- it sets `COTABBY_OPENCODE_CONTEXT` in the TUI environment, which the spawned nvim inherits;
- it keeps `$TMPDIR/opencode-cotabby-context.json` (mode `0600`) with the last ~10 conversation
  turns, refreshed only when they change and removed when the plugin unloads.

The nvim plugin reads that file **only while editing OpenCode's `<digits>.md` prompt file**, so the
completions you get inside nvim's external editor are conditioned on the OpenCode conversation.
A normal nvim session ignores the hand-off.

## Placement

`placement` controls where the prediction is drawn:

| Value | Where |
| --- | --- |
| `"ghost"` (default) | True inline ghost text at the caret (absolute overlay; shown while the caret is at the end) |
| `"model"` | Sessions: right end of the model row. Home: a reserved row above the input |
| `"footer"` | OpenCode's bottom status row (next to shell/usage) |
| `"composer"` | A reserved fixed row above the input (sessions use the `session.composer.top` slot; home inserts one) |

```json
{
  "plugins": [
    {
      "package": "github:iaurman/opencode-cotabby-bridge",
      "options": { "placement": "model" }
    }
  ]
}
```

From a clone, use the absolute path to the clone as `package` instead. Omit `options` entirely to
keep the default `ghost` placement.

`model` and `footer` reuse an existing row, so they cannot shift layout. `composer` always reserves
one row, which is also shift-free but costs a permanent line.

The model row is a host renderable rather than a documented slot, so the plugin appends a
`TextRenderable` to it and reattaches when the composer attaches or its text changes (composer rows
are recreated per session). If the row cannot be found, the plugin falls back to the footer row
automatically.

## Caveat: renderer access

The documented OpenCode TUI API has no hook to read or write the composer, so the plugin uses
`context.renderer.currentFocusedEditor` (OpenTUI's focused `TextareaRenderable`, which exposes
`plainText`, `getCursor()`, and `insertText()`). This is stable in the OpenCode version this was
built against, but it is **not** part of the stable plugin API. The plugin degrades to "no
suggestions" if the editor cannot be found; it never interferes with normal typing.

## Debugging

Set `COTABBY_OPENCODE_DEBUG=1` in the environment that launches OpenCode, then check
`/tmp/cotabby-opencode.log`. Connection events and context sizes (never the text) are logged.

A palette command **Cotabby: completion status** reports whether the plugin is connected.

## Limitations

- The `"ghost"` overlay is positioned from the textarea's `visualCursor` and `x`/`y` in terminal
  cells. It is not virtual text inside the buffer; it is only shown while the caret is at the end,
  and if OpenTUI changes those geometry fields it is simply hidden. `model`/`footer`/`composer`
  remain available.
- The `"model"` placement appends a renderable to the composer's model row, which is also an
  OpenTUI internal. If a future OpenCode release changes that row, the plugin falls back to the
  footer row instead of breaking.
- If both the Neovim plugin and this plugin are connected, the last editor to send context owns the
  live suggestion. Both run inside the same terminal (Alacritty), so Cotabby cannot tell the two
  windows apart by bundle id; typing in one naturally takes over.
- Unlike Neovim, there is no second completion menu competing for Tab: OpenCode's composer is the
  only editable surface here.
