// Cotabby completion for the OpenCode TUI.
//
// This is the OpenCode counterpart to nvim-cotabby-bridge. It:
//   1. reads the composer draft from OpenCode's focused editor,
//   2. sends it (plus a bounded excerpt of the session conversation) to the Cotabby app,
//   3. renders Cotabby's suggestion just above the composer, and
//   4. inserts the accepted text when Cotabby sends `accept`.
//
// Division of responsibility matches the Neovim plugin: OpenCode owns the text and the screen,
// Cotabby owns the model and the accept gesture. The plugin registers no accept keymap; Cotabby's
// global tap intercepts the key and pushes `accept` over the bridge.
//
// Caveat: `renderer.currentFocusedEditor` is part of OpenTUI's renderer, not the documented plugin
// API. The documented TUI API has no composer read/write hook, so this is the only way to offer
// real inline completion. Everything is guarded so a future OpenCode change degrades to "no
// suggestions" instead of breaking the TUI.
import { Plugin } from "@opencode/plugin/tui"
import { TextRenderable } from "@opentui/core"
import { Show, createSignal } from "solid-js"
import { createConnection } from "node:net"
import { appendFileSync, chmodSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

type Suggestion = { sequence: number; text: string }

const DISCOVERY_PATH = join(
  homedir(),
  "Library/Application Support/Cotabby/bridge.json",
)
const SOCKET_PATH = join(homedir(), "Library/Application Support/Cotabby/bridge.sock")
// Wire protocol version. One constant so the discovery check and every outgoing message agree.
const PROTOCOL = 2
const DEBUG_LOG = "/tmp/cotabby-opencode.log"
// Hand-off to the external editor: the TUI spawns `$EDITOR` as a child with the inherited
// environment, so this variable reaches the nvim plugin. The file holds the bounded conversation
// the nvim side attaches as `extraContext`.
const CONTEXT_PATH = join(tmpdir(), "opencode-cotabby-context.json")
// Opt-in only: a line per keystroke would otherwise be an I/O tax on the render loop. Set
// COTABBY_OPENCODE_DEBUG=1 in the environment that launches the TUI to enable it.
const DEBUG = process.env.COTABBY_OPENCODE_DEBUG === "1"

function debug(message: string) {
  if (!DEBUG) return
  try {
    appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${message}\n`)
  } catch {
    // Debug logging must never break completion.
  }
}

// Rare, always-on note (attach success/failure only) so a broken internal API is diagnosable
// without turning on per-keystroke debug logging.
function note(message: string) {
  try {
    appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${message}\n`)
  } catch {
    // ignore
  }
}

let warnedProtocolMismatch = false

function discovery(): string | null {
  try {
    const parsed = JSON.parse(readFileSync(DISCOVERY_PATH, "utf8"))
    if (
      typeof parsed.protocol === "number" &&
      parsed.protocol !== PROTOCOL &&
      !warnedProtocolMismatch
    ) {
      // The server rejects a mismatched `hello` too, but there it just closes the socket, which
      // reads as "never connects". Leave a durable breadcrumb instead (once, not per retry).
      warnedProtocolMismatch = true
      note(`protocol mismatch: Cotabby speaks v${parsed.protocol}, plugin speaks v${PROTOCOL}`)
    }
    if (typeof parsed.socket === "string" && parsed.socket !== "") {
      return parsed.socket
    }
  } catch {
    // Cotabby is not running yet.
  }
  return null
}

export default Plugin.define({
  id: "cotabby.completion",
  setup(context) {
    const [suggestion, setSuggestion] = createSignal<Suggestion | null>(null)
    // Inline ghost overlay: absolute position (terminal cells) + text. Empty rect = hidden.
    const [ghostRect, setGhostRect] = createSignal<{ left: number; top: number; width: number } | null>(
      null,
    )
    const [ghostText, setGhostText] = createSignal("")
    // "model" (default): append a text renderable to the composer's own model row, which uses
    // `justifyContent: space-between`, so the prediction lands at the right end of the same line as
    // "Build auto · model". "footer": the bottom status row. "composer": a reserved row above the
    // input. The model row is not a documented slot, so it is attached through OpenTUI renderables
    // and falls back to the footer row if the row cannot be found.
    const requestedPlacement = (context as any).options?.placement
    const placement: "model" | "footer" | "composer" | "ghost" =
      requestedPlacement === "footer"
        ? "footer"
        : requestedPlacement === "composer"
          ? "composer"
          : requestedPlacement === "model"
            ? "model"
            : "ghost"

    // Point any child process (the `prompt.editor` nvim) at the conversation hand-off file.
    try {
      process.env.COTABBY_OPENCODE_CONTEXT = CONTEXT_PATH
    } catch {
      // Environment is read-only in some sandboxes; the file still helps nothing without it.
    }
    let publishedContextKey = ""

    let socket: ReturnType<typeof createConnection> | null = null
    let connected = false
    let stopped = false
    let buffer = ""
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let reconnectDelay = 500
    let sequence = 0
    let lastSignature = ""
    let lastSentSignature = ""
    let lastChangeAt = 0
    let lastDismissed = false
    let loggedEditor = false
    // The composer instance and the exact prefix/suffix we last reported. Kept so an accept can
    // insert into the same editor without re-reading focus (which can briefly be null while the
    // TUI re-renders the inserted text) and so the next poll does not mistake our own insertion
    // for a user edit and trigger a fresh, slow generation.
    let lastEditor: any = null
    let lastDraft = { prefix: "", suffix: "" }
    let ghostLogged = false
    // Accepts are consumed from Cotabby's already-buffered tail. Polling must not race that tail
    // by requesting a fresh generation in the same instant, so the composer is left alone briefly
    // after each insert.
    let suppressPollUntil = 0

    // MARK: - Transport

    const send = (message: unknown): boolean => {
      if (!socket || !connected) return false
      try {
        socket.write(`${JSON.stringify(message)}\n`)
        return true
      } catch {
        return false
      }
    }

    const scheduleReconnect = () => {
      if (stopped || reconnectTimer) return
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        connect()
      }, reconnectDelay)
      reconnectDelay = Math.min(reconnectDelay * 2, 5000)
    }

    const teardown = () => {
      connected = false
      if (socket) {
        try {
          socket.destroy()
        } catch {
          // ignore
        }
        socket = null
      }
      buffer = ""
    }

    const connect = () => {
      if (stopped || socket) return
      const path = discovery() ?? SOCKET_PATH
      let next: ReturnType<typeof createConnection>
      try {
        next = createConnection({ path })
      } catch {
        scheduleReconnect()
        return
      }
      socket = next
      buffer = ""
      next.setEncoding("utf8")

      next.on("connect", () => {
        connected = true
        reconnectDelay = 500
        debug(`connected to ${path}`)
        send({
          type: "hello",
          protocol: PROTOCOL,
          client: { name: "opencode", version: "0.1.0" },
          // `streaming = false`: the TUI paints the final suggestion only. `extraContext = true`:
          // the composer request carries the session's recent conversation.
          capabilities: { streaming: false, extraContext: true },
        })
      })

      next.on("data", (chunk: string) => {
        buffer += chunk
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (!line.trim()) continue
          try {
            handle(JSON.parse(line))
          } catch {
            // A malformed frame is dropped; the next complete line still works.
          }
        }
      })

      const fail = () => {
        const wasConnected = connected
        teardown()
        if (wasConnected) debug("disconnected")
        // Cotabby may have quit: the offer is no longer backed by a buffered tail on its side, so
        // clear it now instead of leaving a ghost that cannot be accepted. The nvim client clears
        // on disconnect for the same reason.
        showSuggestion(null)
        scheduleReconnect()
      }
      next.on("error", fail)
      next.on("close", fail)
    }

    // MARK: - Editor access

    // `currentFocusedEditor` is the composer's TextareaRenderable. It exposes `plainText`,
    // `getCursor()` and `insertText()` in the OpenTUI version OpenCode ships today.
    const focusedEditor = (): any => {
      const renderer = (context as any).renderer
      const editor = renderer?.currentFocusedEditor
      if (!editor || editor.isDestroyed) return null
      if (typeof editor.insertText !== "function") return null
      return editor
    }

    // A focused dialog textarea must never be mistaken for the composer. Dialog surfaces carry an
    // id; the composer does not, so a positive dialog id in the ancestor chain is the signal.
    const insideDialog = (editor: any): boolean => {
      for (let node = editor; node; node = node.parent) {
        const id = node.id
        if (typeof id === "string" && (id.startsWith("dialog") || id.startsWith("session.permission"))) {
          return true
        }
      }
      return false
    }

    const draft = (editor: any): { prefix: string; suffix: string } => {
      const text: string =
        typeof editor.plainText === "string" ? editor.plainText : editor.getText?.() ?? ""
      const cursor = typeof editor.getCursor === "function" ? editor.getCursor() : null
      const lines = text.split("\n")
      let row = typeof cursor?.row === "number" ? cursor.row : lines.length - 1
      row = Math.max(0, Math.min(row, lines.length - 1))
      const line = lines[row] ?? ""
      let col = typeof cursor?.col === "number" ? cursor.col : line.length
      col = Math.max(0, Math.min(col, line.length))

      let prefix = [...lines.slice(0, row), line.slice(0, col)].join("\n")
      let suffix =
        line.slice(col) + (row + 1 < lines.length ? `\n${lines.slice(row + 1).join("\n")}` : "")

      if (prefix.length > 14000) prefix = prefix.slice(-14000)
      if (suffix.length > 2000) suffix = suffix.slice(0, 2000)
      return { prefix, suffix }
    }

    // MARK: - Suggestion rendering

    const [modelAttached, setModelAttached] = createSignal(false)
    const [homeAttached, setHomeAttached] = createSignal(false)
    let modelText: any = null
    let homeRow: any = null

    const formatSuggestion = (value: Suggestion | null): string => {
      if (!value) return ""
      const firstLine = value.text.split("\n")[0]
      return `⤷ ${firstLine}${value.text.includes("\n") ? " …" : ""}`
    }

    // Inline ghost text is drawn at the caret, so it carries no `⤷` marker: it should read as a
    // continuation of the typed line.
    const formatGhost = (value: Suggestion | null): string => {
      if (!value) return ""
      const firstLine = value.text.split("\n")[0]
      return `${firstLine}${value.text.includes("\n") ? " …" : ""}`
    }

    const setModelContent = (value: Suggestion | null) => {
      if (!modelText || modelText.isDestroyed) return
      const text = formatSuggestion(value)
      try {
        modelText.content = text
      } catch {
        try {
          modelText.setText?.(text)
        } catch {
          // The row is gone; the next poll reattaches it.
        }
      }
    }

    const setHomeContent = (value: Suggestion | null) => {
      if (!homeRow || homeRow.isDestroyed) return
      const text = formatSuggestion(value)
      try {
        // A single space keeps the reserved row's height even when there is no suggestion.
        homeRow.content = text === "" ? " " : text
      } catch {
        // Reattached by the next poll.
      }
    }

    const showSuggestion = (value: Suggestion | null) => {
      setSuggestion(value)
      setModelContent(value)
      setHomeContent(value)
      setGhostText(formatGhost(value))
    }

    // OpenTUI text renderables expose `chunks` (their styled content); plain boxes and images do
    // not. This distinguishes the model row from the optional image-preview box.
    const hasText = (node: any, depth = 0): boolean => {
      if (!node || depth > 5) return false
      if (node.chunks !== undefined) return true
      const kids = node.getChildren?.() ?? []
      return kids.some((child: any) => hasText(child, depth + 1))
    }

    // The composer is `[textarea, modelRow]` inside one box. The model row is the only non-editor
    // child that contains text (the optional image-preview box contains images). It uses
    // `justifyContent: "space-between"`, so appending a text renderable puts the prediction at the
    // right end of the same line as the agent/model label — no new row, no layout shift.
    const attachModelText = (editor: any) => {
      if (placement !== "model" || !editor) return
      if (modelText?.isDestroyed) modelText = null
      const parent = editor.parent
      const children = parent?.getChildren?.() ?? []
      if (children.length === 0) return
      const candidates = children.filter((child: any) => child !== editor)
      const row = candidates.find((child: any) => hasText(child)) ?? candidates[0]
      if (!row || typeof row.add !== "function") return
      if (!modelText) {
        try {
          modelText = new TextRenderable((context as any).renderer, {
            content: "",
            fg: context.theme.text.muted,
            wrapMode: "none",
            truncate: true,
            flexShrink: 1,
            minWidth: 0,
            marginLeft: 2,
          })
        } catch (error) {
          note(`model row text could not be created: ${String(error)}`)
          return
        }
      }
      if (modelText.parent && modelText.parent !== row) {
        try {
          modelText.parent.remove(modelText)
        } catch {
          // Parent already gone.
        }
      }
      if (!(row.getChildren?.() ?? []).includes(modelText)) {
        try {
          row.add(modelText)
          note("prediction attached to the model row")
        } catch (error) {
          note(`model row add failed: ${String(error)}`)
          return
        }
      }
      setModelAttached(true)
      setModelContent(suggestion())
    }

    // Home screen: there is no `session.composer.top` slot there, so insert a fixed one-row text
    // renderable immediately before the input. It stays mounted (a single space when idle), so the
    // composer never changes height — the "first version" behaviour, limited to home.
    const attachHomeRow = (editor: any) => {
      if (!editor) return
      if (homeRow?.isDestroyed) homeRow = null
      const parent = editor.parent
      if (!parent || typeof parent.insertBefore !== "function") return
      if (!homeRow) {
        try {
          homeRow = new TextRenderable((context as any).renderer, {
            content: " ",
            fg: context.theme.text.muted,
            wrapMode: "none",
            truncate: true,
            height: 1,
            flexShrink: 0,
            paddingLeft: 3,
          })
        } catch (error) {
          note(`home row could not be created: ${String(error)}`)
          return
        }
      }
      if (homeRow.parent && homeRow.parent !== parent) {
        try {
          homeRow.parent.remove(homeRow)
        } catch {
          // Parent already gone.
        }
      }
      const kids = parent.getChildren?.() ?? []
      const editorIndex = kids.indexOf(editor)
      const rowIndex = kids.indexOf(homeRow)
      if (rowIndex === -1 || (editorIndex >= 0 && rowIndex > editorIndex)) {
        try {
          parent.insertBefore(homeRow, editor)
        } catch (error) {
          note(`home row insert failed: ${String(error)}`)
          return
        }
      }
      setHomeAttached(true)
      setHomeContent(suggestion())
    }

    // Inline ghost overlay. OpenTUI's textarea has no virtual-text API (extmarks only style real
    // text; the placeholder is empty-state only), but it exposes `visualCursor` and its own `x`/`y`
    // in terminal cells. An absolutely positioned renderable at that cell looks like true ghost
    // text. It is shown only with the caret at the end; mid-text edits fall back to hiding it.
    const updateGhost = (editor: any) => {
      if (!editor || editor.isDestroyed) {
        setGhostRect(null)
        return
      }
      const plain = editor.plainText ?? ""
      const atEnd =
        typeof editor.cursorOffset === "number" && editor.cursorOffset === plain.length
      const cursor = editor.visualCursor
      const rendererWidth = (context as any).renderer?.width ?? 0
      if (!atEnd || !cursor || rendererWidth <= 0) {
        setGhostRect(null)
        return
      }
      const originX = Math.trunc(editor.x)
      const originY = Math.trunc(editor.y)
      const left = originX + (cursor.visualCol ?? 0)
      const top = originY + (cursor.visualRow ?? 0)
      if (left < 0 || top < 0 || left >= rendererWidth) {
        setGhostRect(null)
        return
      }
      const editorWidth = typeof editor.width === "number" ? editor.width : rendererWidth
      const width = Math.max(
        1,
        Math.min(editorWidth - (left - originX) - 1, rendererWidth - left - 1),
      )
      // Only publish a new object when the cell actually changed. Setting a fresh object every
      // poll made the overlay re-apply its layout ~7×/s, which read as jitter even while idle.
      setGhostRect((previous) =>
        previous && previous.left === left && previous.top === top && previous.width === width
          ? previous
          : { left, top, width },
      )
      if (!ghostLogged) {
        ghostLogged = true
        note(
          `ghost at ${left},${top} width=${width} editor=${originX},${originY} cursor=${cursor.visualRow},${cursor.visualCol}`,
        )
      }
    }

    const messageText = (message: any): string => {
      if (typeof message.text === "string" && message.text.trim()) return message.text.trim()
      if (Array.isArray(message.content)) {
        return message.content
          .filter((part: any) => part?.type === "text" && typeof part.text === "string")
          .map((part: any) => part.text)
          .join("\n")
          .trim()
      }
      return ""
    }

    // Earlier conversation is the "more accurate completion" ingredient: the model sees what the
    // user and the agent just said, not only the sentence being typed. Bounded so one long tool
    // dump cannot crowd the prompt.
    const sessionContext = (sessionID: string): string | undefined => {
      try {
        const messages = (context as any).data.session.message.list(sessionID) ?? []
        const parts: string[] = []
        for (const message of messages.slice(-10)) {
          const role =
            message.type === "user" ? "User" : message.type === "assistant" ? "Assistant" : null
          if (!role) continue
          const text = messageText(message)
          if (!text) continue
          parts.push(`${role}: ${text.length > 400 ? `${text.slice(0, 400)}…` : text}`)
        }
        const joined = parts.join("\n")
        if (!joined) return undefined
        return joined.length > 2000 ? joined.slice(-2000) : joined
      } catch {
        return undefined
      }
    }

    // Publishes the conversation for the external editor (nvim). Written only when it changes;
    // the file is 0600 in the temp dir and removed when the plugin unloads. The nvim plugin reads
    // it only while editing OpenCode's `$TMPDIR/<digits>.md` prompt file.
    const publishContext = (sessionID: string) => {
      // Cheap change key first: the expensive excerpt/JSON write must not run on every poll.
      let messages: any[] = []
      try {
        messages = (context as any).data.session.message.list(sessionID) ?? []
      } catch {
        messages = []
      }
      const last = messages[messages.length - 1]
      const key = `${sessionID}\u0000${messages.length}\u0000${last?.id ?? ""}`
      if (key === publishedContextKey) return
      publishedContextKey = key
      const conversation = sessionContext(sessionID)
      try {
        writeFileSync(
          CONTEXT_PATH,
          JSON.stringify({
            sessionID,
            extraContext: conversation ?? "",
            updatedAt: Date.now(),
          }),
          { mode: 0o600 },
        )
        try {
          chmodSync(CONTEXT_PATH, 0o600)
        } catch {
          // Best effort.
        }
      } catch (error) {
        debug(`context hand-off write failed: ${String(error)}`)
      }
    }

    // MARK: - Message handling

    const handle = (message: any) => {
      // Replies echo the sequence of the context they answer. A reply for an older sequence
      // describes a caret position the composer has already left; inserting there would put text
      // in the wrong place. `nil` sequences are the unconditional paths (`dismiss`-time hides).
      const current = message.sequence == null || message.sequence === sequence
      if (message.type === "suggestion") {
        if (!current) return
        showSuggestion({ sequence: message.sequence, text: message.text })
        // Anchor the ghost to the caret *now*; otherwise it appears at the position from the last
        // poll and snaps a moment later, which looks like a jump.
        if (placement === "ghost" && lastEditor) updateGhost(lastEditor)
        return
      }
      if (message.type === "hide") {
        if (!current) return
        showSuggestion(null)
        return
      }
      if (message.type === "accept") {
        if (!current) return
        // Prefer the composer captured at poll time. `focusedEditor()` re-reads the renderer, and
        // while the TUI re-renders an inserted chunk that can momentarily return null — which is
        // how rapid repeated accepts were losing a press.
        const editor =
          lastEditor && !lastEditor.isDestroyed && lastEditor.focused !== false
            ? lastEditor
            : focusedEditor()
        if (editor && typeof message.text === "string" && message.text.length > 0) {
          suppressPollUntil = Date.now() + 350
          try {
            editor.insertText(message.text)
            // The insertion lands exactly at the caret boundary we reported. Prefer the editor's
            // own post-insert view when it has already updated; otherwise carry the estimate
            // forward. Either way the next poll sees our own edit on both sides and does NOT send
            // a fresh context, so the rest of the buffered tail stays available for the next Tab
            // and repeated accepts consume it instantly instead of paying model latency per word.
            const after = draft(editor)
            const expectedPrefixLength = lastDraft.prefix.length + message.text.length
            lastDraft =
              after.prefix.length >= expectedPrefixLength
                ? after
                : { prefix: lastDraft.prefix + message.text, suffix: lastDraft.suffix }
            lastSignature = `${lastDraft.prefix}\u0000${lastDraft.suffix}`
            // The insertion came from us; Cotabby still owns the buffered tail. Do not treat it as
            // an unsent edit (that would clear the tail and regenerate after 80 ms).
            lastSentSignature = lastSignature
          } catch {
            debug("insertText failed")
          }
        }
        showSuggestion(null)
        return
      }
      if (message.type === "error") {
        debug(`server error: ${message.message}`)
      }
    }

    // MARK: - Polling the composer

    const poll = () => {
      const route: any = (context.ui.router as any).current?.()
      // The initial screen is `home` (no session yet); its composer still deserves completion.
      const isSession = route?.type === "session"
      const isPrompt = isSession || route?.type === "home"
      // Publish even when the composer is not focused: the external editor has focus in that
      // moment, and the nvim side needs the conversation before the first keystroke.
      if (isSession) publishContext(route.sessionID)
      const editor = focusedEditor()

      if (!isPrompt || !editor || insideDialog(editor)) {
        if (!lastDismissed) {
          lastDismissed = true
          send({ type: "dismiss" })
        }
        showSuggestion(null)
        return
      }
      lastDismissed = false
      lastEditor = editor
      // Reattach every poll: the composer row is recreated when navigating.
      if (isSession) {
        setHomeAttached(false)
        // "composer" uses the real `session.composer.top` slot; "footer" uses the footer.
        if (placement === "model") attachModelText(editor)
      } else {
        setModelAttached(false)
        // Home has no composer slot, so "model"/"composer" reserve a row above the input.
        if (placement === "model" || placement === "composer") attachHomeRow(editor)
      }
      // "ghost" draws an absolute overlay at the caret instead of touching the host layout.
      if (placement === "ghost") updateGhost(editor)
      else setGhostRect(null)

      // Let an accept finish landing (and Cotabby's follow-up `suggestion` arrive) before the poll
      // is allowed to interpret the new text as a user edit and request another generation.
      if (Date.now() < suppressPollUntil) return

      if (!loggedEditor) {
        loggedEditor = true
        debug(`editor found plainText=${(editor.plainText ?? "").length}`)
      }

      const { prefix, suffix } = draft(editor)
      lastDraft = { prefix, suffix }
      const signature = `${prefix}\u0000${suffix}`

      if (signature !== lastSignature) {
        // The visible continuation is stale the moment the caret/text moves. Clearing it in the
        // same tick as the move is what prevents the ghost from lingering and jittering.
        lastSignature = signature
        lastChangeAt = Date.now()
        showSuggestion(null)
        return
      }

      // Generate once per pause, not per keystroke and not per poll.
      if (signature === lastSentSignature || Date.now() - lastChangeAt < 80) return
      lastSentSignature = signature

      if (!prefix.trim()) {
        send({ type: "dismiss" })
        return
      }

      sequence += 1
      const conversation = isSession ? sessionContext(route.sessionID) : undefined
      const okay = send({
        type: "context",
        protocol: PROTOCOL,
        sequence,
        filetype: "opencode-prompt",
        path: null,
        line: 1,
        column: 1,
        prefix,
        suffix,
        surface: "OpenCode",
        applicationName: "OpenCode",
        extraContext: conversation,
      })
      debug(`context seq=${sequence} prefix=${prefix.length} conversation=${conversation?.length ?? 0} sent=${okay}`)
    }

    // 50 ms keeps the stale-ghost window short; the body is cheap now (no per-poll excerpt/write).
    const pollTimer = setInterval(poll, 50)

    // MARK: - UI

    // Composer placement: always mounted, always exactly one row. The suggestion used to be
    // inserted/removed with a `<Show>`, which changed the composer's height on every keystroke
    // and made the whole chat jump up and down.
    const ComposerRow = () => (
      <box height={1} minHeight={1} flexShrink={0} paddingLeft={3}>
        <text fg={context.theme.text.muted} wrapMode="none" truncate>
          {formatSuggestion(suggestion()) || " "}
        </text>
      </box>
    )

    // Footer contribution: the whole UI for `placement: "footer"`, and the fallback for
    // `placement: "model"` until the model row has been found. It stays mounted so the footer
    // height never changes.
    const FooterRow = () => (
      <box
        flexDirection="row"
        height={1}
        flexShrink={1}
        minWidth={0}
        marginLeft={suggestion() ? 2 : 0}
      >
        <text fg={context.theme.text.muted} wrapMode="none" truncate>
          {placement === "footer" || (!modelAttached() && !homeAttached())
            ? formatSuggestion(suggestion())
            : ""}
        </text>
      </box>
    )

    // Inline ghost: mounted in the app root so it can overlay the composer. `onMouseDown` keeps a
    // click on the ghost from swallowing the click — it focuses the editor and jumps to the end.
    const Ghost = () => (
      <Show when={ghostRect()}>
        {(rect) => (
          // Only mounted while there is text, so the idle caret line never intercepts a click.
          <Show when={ghostText()}>
            <box
              position="absolute"
              left={rect().left}
              top={rect().top}
              width={rect().width}
              height={1}
              zIndex={5000}
              backgroundColor="transparent"
              onMouseDown={() => {
                const editor = lastEditor
                if (editor && !editor.isDestroyed) {
                  try {
                    editor.focus()
                    editor.cursorOffset = (editor.plainText ?? "").length
                  } catch {
                    // ignore
                  }
                }
              }}
            >
              <text fg={context.theme.text.muted} wrapMode="none" truncate>
                {ghostText()}
              </text>
            </box>
          </Show>
        )}
      </Show>
    )

    if (placement === "ghost") {
      context.ui.slot({ append: "app", render: () => <Ghost /> })
    } else if (placement === "composer") {
      context.ui.slot({ append: "session.composer.top", render: () => <ComposerRow /> })
    } else {
      context.ui.slot({ append: "prompt.footer.status", render: () => <FooterRow /> })
    }

    context.keymap.layer(() => ({
      commands: [
        {
          id: "cotabby.status",
          title: "Cotabby: completion status",
          group: "Cotabby",
          palette: true,
          run: () =>
            context.ui.toast.show({
              title: "Cotabby",
              message: connected ? "Connected to the local Cotabby app" : "Not connected",
              variant: connected ? "success" : "warning",
            }),
        },
      ],
    }))

    connect()

    return () => {
      stopped = true
      clearInterval(pollTimer)
      if (reconnectTimer) clearTimeout(reconnectTimer)
      teardown()
      try {
        delete process.env.COTABBY_OPENCODE_CONTEXT
      } catch {
        // ignore
      }
      try {
        unlinkSync(CONTEXT_PATH)
      } catch {
        // The file may never have been written.
      }
    }
  },
})
