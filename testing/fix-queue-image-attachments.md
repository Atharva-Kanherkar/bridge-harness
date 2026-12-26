# Contract: queued messages keep their images

Branch: `fix/queue-image-attachments`.

## Investigation

| Case | Before | After |
|---|---|---|
| Image, pasted or picked, with Queue | Refused at `InputRoute::Queue` | Held; delivered with the text at the boundary |
| Image with no text, with Queue | Refused | Held; delivered with the `(image)` text block |
| Image with Steer, provider without native steering | Took the queue branch, so refused | Held at the front; the turn is stopped and the image runs next |
| Image with Steer, provider refuses the steer | Returned the refusal; the guard skipped the hold | Held at the front like text |
| Other files (PDF, text) | `@` mentions; file context is added to the provider text at submission | Unchanged: a later edit or delete of the file does not change the queued message |
| Appshot | Picture refused with the image; window text is in the provider text | Picture and window text both queue |
| Selected browser elements | Added to the prompt text | Unchanged: they queue as text |
| Side chat | The runtime path above, plus a local list during a send. If a follow-up from the list failed, the message already sent came back to the box and the failed follow-up was lost. If the first send failed, the list stayed hidden and was sent after the next send | The failed message and every follow-up behind it come back, with their images |
| Refused message (main composer) | Text and attachments come back (`failedDraft`) | Unchanged |

## Rules

- A queued message stores its images in `queued_session_input_image`, by position.
- Delivery sends the text and every image once, in the attached order.
- The images survive a restart: they are rows in SQLite, read at delivery.
- A provider without image support refuses at queue time, with the reason.
- If the chat's agent loses image support while the message waits, the message
  is abandoned and the person is told in the chat. Messages behind it still go.
- One chat holds at most `MAX_QUEUED_IMAGE_BYTES` of base64 image data in its
  queue. A message over the limit is refused with the reason.
- A trigger deletes the image rows when their message is delivered, abandoned
  or deleted. A released row keeps them.
- Text rows queued before migration 151 deliver as before.

## Tests

- `live_turn`: queue then deliver (order, once, cleanup), image only, Steer on a
  provider without steering, refused native steer, no image support, budget,
  restart, provider switch, discard.
- `session_input`: order, text-only rows, cleanup triggers, release, budget.
- `store`: migration 151 keeps a text-only row.
- `AsideChat`: a failed follow-up comes back with its image; a failed first
  send brings back the follow-ups behind it.
