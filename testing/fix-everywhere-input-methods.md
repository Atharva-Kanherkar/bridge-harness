# fix/everywhere-input-methods: Test Contract

Japanese, Chinese, Korean and some other input methods hold typed text as
unconfirmed until the person picks the characters. Everywhere must not take
part in that.

## Functional Behavior

- **Which input sources count.** An input method's modes, except its Latin
  letters mode. Keyboard layouts never count.
- **When a word is open.** A typed letter opens it. Return closes it. Space
  closes it, except in Japanese and Chinese. A click, an app switch and a
  change of input source close it. Moving, deleting and shortcuts change nothing.
- **Keys.** While a word is open, Tab and Esc reach the app and Everywhere
  neither holds nor answers them. Ask's keys still work.
- **Pauses.** While text is unconfirmed, a pause asks for nothing and Last try
  says it is waiting. A field that reports its unconfirmed text is believed;
  one that cannot say is judged by the keys.
- **When unsure, stay quiet.** Chinese confirmed with Space in Slack or Chrome
  gets no suggestion until Return, a click or a switch.

- **In the background.** A change of input source is heard while another app is
  in front, where AppKit holds ordinary notices back. It is read again at every
  app switch, click and pause.

## Tests

- `src-tauri/bridge-everywhere/tests/main.swift`: the installed input sources,
  the key kinds, the open word and the router.
- `src/everywhere.test.ts`: the new words for Last try.
- By hand: Japanese in TextEdit and Slack, Korean in Slack.

## Out of scope

- How accepted text is typed into apps that refuse a direct write while an
  input method is on.
- Apple's inline predictions.
