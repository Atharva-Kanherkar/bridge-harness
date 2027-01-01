# fix/everywhere-key-harm: Test Contract

Everywhere swallows and answers keys in other people's apps, so a wrong answer
changes text nobody asked to change. These six cases were found by reading
`KeyRouter.swift`, `Controller.swift` and `Field.swift`.

## Functional Behavior

- **A held key is one press.** Repeats of a Tab that took a phrase, or of an
  Esc that hid a suggestion, are swallowed and do nothing. Repeats never make
  Tab twice. A held Tab that Everywhere gave back repeats in the app as usual.
- **One Tab too many.** For half a second after the last piece of a suggestion
  is taken, Tab and Shift+Tab are swallowed and do nothing. Any other key, a
  click or an app switch ends that early.
- **Undo stays where it was made.** A click or an app switch ends Tab twice's
  undo window: Esc belongs to the app again. A Tab still held at that moment is
  dropped, never sent to the new place.
- **Select all is ⌘A on every layout.** The key comes from the current keyboard
  layout. When no key types "a" with ⌘ down, the text is left alone.
- **Typed text is never cut inside a character.** Emoji, flags and joined
  emoji go out whole, in pieces of at most 16 UTF-16 units. A single character
  longer than that is cut between code points, never inside one.
- **Tab twice wins over a suggestion on its way.** The pending or showing
  suggestion is dropped and the writing starts. Tab twice while a reply is
  already being written changes nothing.

## Tests

- `src-tauri/bridge-everywhere/tests/main.swift` covers the router, the text
  pieces and the layout lookup (US, French, Dvorak).
- CI runs `bun run test:everywhere` in the macOS job. Before this branch no job
  ran it.

## Out of scope

- Input methods with marked text (Japanese, Chinese, Korean).
- Moving the event tap off the main thread.
- Tabbing fast through empty form fields, which can still be Tab twice.
