# Markdown and Obsidian notes

[render-markdown](../../lua/plugins/render_markdown.lua) handles headings,
code blocks and its own completion integration. For backgrounds see the
[theme guide](../../../theme/docs/features/nvim.md); for wrapping prose on
`gw` see [Prettier](formatting.md).

[Markdown snippets](../../snippets/markdown.lua) include `frontmatter`
(note tags or tutoring title and ID), `link` (wiki link with optional alias),
`table`, `sol` (solution and complexity) and math/LaTeX. Use the
[snippet keys](languages.md) to cycle choices and move between fields.

## Vault-only completions and links

`~/vault` works because it contains `.obsidian/`, not because of the path.
Two features depend on that marker:

- [markdown-oxide](../../lua/plugins/lsp.lua) completes wiki links, headings,
  block references and `#tag`, finds references and diagnoses broken links.
  File watching is explicitly enabled so the server sees edits outside the
  buffer, including Obsidian Sync changes on Linux.
- The [Blink tag source](../../lua/config/frontmatter_tags.lua) handles
  `tags:` in leading YAML frontmatter because `#` starts a YAML comment.
  It rescans saved notes' frontmatter per request and offers existing tags
  in `tags: [a, b]`, `tags: a` or a `- a` list.

## Rename a note without breaking links

Use `grn` to rename the file and update links. The local rename handler
filters edits that would change the note's own `[[#...]]` links into named
links and drop the `^` of block references. Renaming in [Oil](navigation.md)
doesn't update links: the server lacks `willRenameFiles`. Moving a file
between folders without changing its name works for name-based wiki links.

To verify in a disposable vault, create `.obsidian/` and two notes. Link
one to the other and include `[[#Heading]]` and `[[#^block]]` in the target.
Rename the target with `grn`: check the filename and incoming link change
but both local references stay intact. Save a tag in one note and check
that it appears in the other's frontmatter suggestions.
