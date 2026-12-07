# Workbench components
- Every delete in the UI goes through `ConfirmDelete`, whose body states what is removed and what is kept; wipe-style deletes require the typed confirm word.
- Rich text is one component, `DocArea` (Tiptap, lazy and client-only via `DocEditor`); stored content stays Markdown text in existing columns; copy-out uses `plainText` from `src/lib/doc-text.ts`.
