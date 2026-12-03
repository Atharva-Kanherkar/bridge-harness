# The verdict where people decide

The gate's verdict shows only inside the chat and the Work pane overview. This
slice adds it to the sidebar, the pull request card and the merge box, and
makes it honest about which commit the proof covers. Locked before
implementation.

## Behavior

- Sidebar row: Verifying, Verified, Checks passed (not reviewed), Changes
  requested, Failed, Superseded, Waived. No gate, no badge.
- A chat that is only verifying reads "verifying" and sits with working chats,
  not under "Waiting on you". It asks for the person when the gate needs them
  (changes requested, failed, superseded with no new attempt) or when anything
  else waits on them, such as an approval or a question. That always wins.
- Pull request card and merge box: a separate row labelled
  "Bridge verification". "Verified at abc1234" only when the proof was taken at
  the pull request head with nothing uncommitted. Otherwise:
  "Proof covers abc1234, pull request head is def5678" or
  "Proof covers abc1234 plus uncommitted changes".
- A pull request with no linked chat: "No Bridge verification".
- A gate that ran out of time: "Failed: not all checks ran", never green.
- The verification card gets "Verify again" for a superseded or failed attempt,
  or one that covers an earlier commit. Superseded uses the rerun method of the
  superseded-proof slice; otherwise `completion/verify_session_changes`.
- The verdict never blocks a merge.
- Protocol: optional verification summary on a session (verdict, escalation,
  reviewed, proof head commit, dirty-at-proof or unknown). Additive minor;
  artifacts regenerated. One query for the session list, refreshed on the
  attempt-changed event.

## Tests

1. Each verdict on the sidebar row.
2. A verifying chat is not under "Waiting on you"; with a pending approval it is.
3. Card and merge box say "Verified" only on a head match with a clean tree.
4. A proof of an earlier commit names both commits.
5. A pull request with no chat.
6. A timed-out gate reads failed while the chat is ready.
7. "Verify again" calls the right method.
8. The session list summary is one query, not one per chat.
9. Protocol drift test.
