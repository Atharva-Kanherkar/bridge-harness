# feat/why-behind-behavior: test contract

Asked why the app does something, a chat answers from what the person asked for
in earlier chats, without being told to look there.

- A top-level Claude, Codex or OpenCode chat whose host serves the chat tools
  gets `history_tools::WHY_GUIDANCE` in its session context. Workers, agents
  without the `bridge` server and hosts without the route do not.
- The paragraph names `chats_search` and `chats_read` and stays under 700 bytes.
- `live_why`: every "why" question looks in past chats, and the three with a
  recorded reason name it. The one without a reason looks before it says so.
- `live_why`: a question about how the code works causes no lookup.
- `live_why` with `_WHY=off` is the comparison. A run reports both.
- `only_a_chat_holds_the_reason`: neither the project, its commits nor the
  question gives a reason away, so naming it proves the lookup.
- `offline` still passes with the three added chats in the corpus.
