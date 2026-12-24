# feat/composer-attach-files — Test Contract

The paperclip attaches any file on the machine, not only images. It reuses the
`@path` mention that `fix-composer-attaches-any-file.md` made work in every chat.

## Expected behavior

- One click on the paperclip opens one native dialog, with no type filter and no
  menu, in the main, new-chat and side-chat composers. It takes several files.
- Bridge sorts the files by their bytes, not their names. A PNG, JPEG, GIF or WebP
  up to 20 MB becomes an image attachment, as a pasted one does. Every other file
  is appended to the draft as an `@path` mention. The draft is kept.
- A browser tab cannot see the agent's disk, so its paperclip stays images only.
- Cancel changes nothing.
- A text file reaches the agent with its contents, bounded and redacted.
- A binary file (NUL in the first 8000 bytes, or a PDF header) reaches the agent
  as its path and a notice, never as replacement characters.
- Image paste behaves as before.

## Tests

- `ComposerPill.test.tsx`: one click opens the dialog, and the draft is untouched.
- `App.attachFiles.test.tsx`: picked files join the new-chat draft and an open
  chat's draft; cancel does not; one pick splits into an image and a mention.
- `AsideChat.test.tsx`: the picked files join the side-chat draft; cancel does not.
- `pathPicker.test.ts`: several files, cancel, not offered in a browser tab.
- `fileMentions.test.ts`: several files keep the draft and quote spaces.
- `workspace_files`: a JSON file is inlined whole; a binary one gives the notice; an image is
  known by its bytes and refused past the limit.

## Out of scope

Drag and drop, pasting a copied file, and text extraction from PDF or Office files.
