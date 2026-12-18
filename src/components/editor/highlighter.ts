import { tagHighlighter, tags as t, type Tag } from "@lezer/highlight";

const SPECS: { tag: Tag | Tag[]; class: string }[] = [
  { tag: t.comment, class: "stx-comment" },

  { tag: t.keyword, class: "stx-keyword" },
  { tag: t.modifier, class: "stx-keyword" },
  { tag: t.self, class: "stx-keyword" },

  { tag: t.string, class: "stx-string" },
  { tag: t.attributeValue, class: "stx-string" },
  { tag: [t.regexp, t.escape, t.special(t.string)], class: "stx-regex" },
  { tag: [t.number, t.bool, t.atom, t.null, t.unit, t.literal, t.color], class: "stx-number" },

  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], class: "stx-function" },
  { tag: [t.typeName, t.className, t.namespace], class: "stx-type" },
  { tag: [t.tagName, t.standard(t.tagName)], class: "stx-tag" },
  { tag: [t.attributeName, t.propertyName, t.labelName], class: "stx-property" },
  { tag: t.variableName, class: "stx-variable" },

  { tag: t.operator, class: "stx-operator" },
  { tag: t.function(t.punctuation), class: "stx-operator" },
  { tag: t.derefOperator, class: "stx-punct" },
  { tag: t.punctuation, class: "stx-punct" },

  { tag: t.meta, class: "stx-meta" },
  { tag: t.invalid, class: "stx-invalid" },
  { tag: [t.link, t.url], class: "stx-link" },
  { tag: t.heading, class: "stx-heading" },
  { tag: t.emphasis, class: "stx-emphasis" },
  { tag: t.strong, class: "stx-strong" },
  { tag: t.strikethrough, class: "stx-strike" },
  { tag: t.monospace, class: "stx-string" },
  { tag: t.inserted, class: "stx-addition" },
  { tag: t.deleted, class: "stx-deletion" },
];

export const EDITOR_SYNTAX_CLASSES: string[] = [...new Set(SPECS.map(spec => spec.class))];

export const bridgeHighlighter = tagHighlighter(SPECS);
