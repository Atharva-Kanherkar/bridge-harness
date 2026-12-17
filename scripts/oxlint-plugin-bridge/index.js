// Bridge's own design rules for oxlint. They cover what @shadcn/lint does not:
// feature code reaching past the primitives in src/components/ui.
//
// button-standard holds every button outside chat to one table of looks and
// sizes (docs/design/design-system.md). It reads names, not pixels: the pixels
// belong to src/components/ui/button.tsx.
//
// no-native-title-tooltip follows the rule of the same name in T3 Code
// (MIT, see THIRD_PARTY_NOTICES.md).

const INTRINSIC = /^[a-z]/u;

// On these elements `title` names the embedded content for assistive tech and
// is not a hover tooltip, so the Tooltip primitive is not a replacement.
const TITLE_IS_AN_ACCESSIBLE_NAME = new Set(["embed", "frame", "iframe", "math", "object"]);

const RAW_CONTROLS = {
  button: "Button from @/components/ui/button (or a row/menu primitive that renders one)",
  input: "Input from @/components/ui/input, or Checkbox / Switch for a toggle",
  select: "Select from @/components/ui/select",
  textarea: "Textarea from @/components/ui/textarea",
};

function attribute(node, name) {
  for (const candidate of node.attributes) {
    if (candidate.type !== "JSXAttribute") continue;
    if (candidate.name.type !== "JSXIdentifier") continue;
    if (candidate.name.name === name) return candidate;
  }
  return undefined;
}

function literalValue(attr) {
  const value = attr?.value;
  if (!value) return undefined;
  if (value.type === "Literal") return value.value;
  if (value.type === "JSXExpressionContainer" && value.expression.type === "Literal") {
    return value.expression.value;
  }
  return undefined;
}

const BUTTON_VARIANTS = ["default", "outline", "secondary", "ghost", "destructive", "destructive-ghost", "link"];
const BUTTON_SIZES = ["default", "compact", "icon", "icon-compact", "inline"];
const STANDARD_DOC = "docs/design/design-system.md";

/** Every string a prop can be, or null when the source does not say. Follows
 *  literals and the branches of conditionals; anything else is unreadable. */
function possibleStrings(attr) {
  const value = attr?.value;
  if (!value) return null;
  const read = (node) => {
    switch (node.type) {
      case "Literal": return typeof node.value === "string" ? [node.value] : null;
      case "JSXExpressionContainer": return read(node.expression);
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSSatisfiesExpression": return read(node.expression);
      case "Identifier": return node.name === "undefined" ? [] : null;
      case "ConditionalExpression": {
        const then = read(node.consequent);
        const other = read(node.alternate);
        return then && other ? [...then, ...other] : null;
      }
      default: return null;
    }
  };
  return read(value);
}

const elementName = (opening) => (opening.name.type === "JSXIdentifier" ? opening.name.name : undefined);
const hasSpread = (opening) => opening.attributes.some((candidate) => candidate.type === "JSXSpreadAttribute");

function isPrimaryButton(opening) {
  if (elementName(opening) !== "Button") return false;
  const variant = attribute(opening, "variant");
  return !variant || (possibleStrings(variant) ?? []).includes("default");
}

/** The most primary buttons a piece of a toolbar can show at once: branches of
 *  a conditional never show together, siblings do. */
function primaryCount(node) {
  if (!node || typeof node !== "object") return 0;
  switch (node.type) {
    case "JSXElement":
      return (isPrimaryButton(node.openingElement) ? 1 : 0) + sum(node.children);
    case "JSXFragment": return sum(node.children);
    case "JSXExpressionContainer":
    case "ParenthesizedExpression": return primaryCount(node.expression);
    case "ConditionalExpression": return Math.max(primaryCount(node.consequent), primaryCount(node.alternate));
    case "LogicalExpression": return Math.max(primaryCount(node.left), primaryCount(node.right));
    default: return 0;
  }
}
const sum = (nodes) => nodes.reduce((total, node) => total + primaryCount(node), 0);

/** Every class a className names in the source, through cn() and conditions. */
function classNames(attr) {
  const found = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    switch (node.type) {
      case "Literal": if (typeof node.value === "string") found.push(...node.value.split(/\s+/u)); return;
      case "TemplateLiteral": for (const part of node.quasis) found.push(...String(part.value.raw).split(/\s+/u)); return;
      case "JSXExpressionContainer":
      case "ParenthesizedExpression": walk(node.expression); return;
      case "ConditionalExpression": walk(node.consequent); walk(node.alternate); return;
      case "LogicalExpression": walk(node.left); walk(node.right); return;
      case "CallExpression": node.arguments.forEach(walk); return;
      default:
    }
  };
  walk(attr?.value);
  return found.filter(Boolean);
}

/** A class that sets how tall a button is, with or without a condition on it. */
const SETS_HEIGHT = /(?:^|:)!?(?:h|min-h|max-h|size)-/u;

/** A link wearing a button's box: side padding with a fill or a border. */
const SIDE_PADDING = /(?:^|\s)px-[\d.]+(?=\s|$)/u;
const HAS_A_BOX = /(?:^|\s)(?:border|bg-[\w/-]+)(?=\s|$)/u;

const buttonStandard = {
  meta: {
    type: "problem",
    docs: { description: "Hold every button outside chat to the button standard." },
    schema: [{ type: "object", properties: { chat: { type: "boolean" } }, additionalProperties: false }],
  },
  create(context) {
    // `chat`: a file chat also draws. It keeps chat's names, which the
    // primitive maps to the standard everywhere else.
    const chat = context.options[0]?.chat === true;
    const checkNames = (node, name, allowed) => {
      const attr = attribute(node, name);
      if (!attr) return;
      const values = possibleStrings(attr);
      if (!values) {
        context.report({ node: attr, message: `Write Button ${name} as a plain string, or a condition between two, so the standard can be checked. See ${STANDARD_DOC}.` });
        return;
      }
      for (const value of values) {
        if (allowed.includes(value)) continue;
        context.report({ node: attr, message: `"${value}" is not a Button ${name} in the standard. Use one of: ${allowed.join(", ")}. See ${STANDARD_DOC}.` });
      }
    };
    return {
      ImportDeclaration(node) {
        const source = String(node.source.value);
        const raw = source.endsWith("components/ui/button-chat")
          || (source.endsWith("components/ui/button") && node.specifiers.some((item) => item.imported?.name?.endsWith("ariants")));
        if (raw) context.report({ node, message: `Do not draw a button from its class table. Render <Button>, with render= to change the element. See ${STANDARD_DOC}.` });
      },
      JSXElement(node) {
        // The toolbar's own children, and what a screen hands to it.
        const actions = attribute(node.openingElement, "actions")?.value;
        const count = elementName(node.openingElement) === "AppToolbar" ? sum(node.children)
          : elementName(node.openingElement) === "AppScreen" ? primaryCount(actions) : 0;
        if (count < 2) return;
        context.report({ node: node.openingElement, message: `A toolbar has one filled button: the screen's main action. Make the others outline or ghost, or put them in MoreMenu. See ${STANDARD_DOC}.` });
      },
      JSXOpeningElement(node) {
        if (!chat && elementName(node) === "a") {
          const classes = literalValue(attribute(node, "className"));
          if (typeof classes === "string" && SIDE_PADDING.test(classes) && HAS_A_BOX.test(classes)) {
            context.report({ node: node.name, message: `Do not style a link as a button. Use <Button render={<a href=… />}>. See ${STANDARD_DOC}.` });
          }
          return;
        }
        if (elementName(node) !== "Button") return;
        if (!chat) {
          checkNames(node, "variant", BUTTON_VARIANTS);
          checkNames(node, "size", BUTTON_SIZES);
          const shape = attribute(node, "shape");
          if (shape) context.report({ node: shape, message: `Buttons have one shape outside chat: 4px corners. Remove shape. See ${STANDARD_DOC}.` });
          const height = classNames(attribute(node, "className")).find((name) => SETS_HEIGHT.test(name));
          if (height) context.report({ node: attribute(node, "className"), message: `"${height}" changes how tall a Button is. Its height comes from size: ${BUTTON_SIZES.join(", ")}. See ${STANDARD_DOC}.` });
        }
        const iconOnly = (possibleStrings(attribute(node, "size")) ?? []).some((value) => value.startsWith("icon"));
        if (iconOnly && !hasSpread(node) && !["aria-label", "aria-labelledby", "tooltip"].some((name) => attribute(node, name))) {
          context.report({ node: node.name, message: `An icon-only button needs a name: add aria-label, or a tooltip string. See ${STANDARD_DOC}.` });
        }
      },
    };
  },
};

const noNativeTitleTooltip = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow the native title attribute as a tooltip; use the Tooltip primitive.",
    },
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXIdentifier") return;
        if (!INTRINSIC.test(node.name.name)) return;
        if (TITLE_IS_AN_ACCESSIBLE_NAME.has(node.name.name)) return;
        const title = attribute(node, "title");
        if (!title) return;
        context.report({
          node: title,
          message:
            "Do not use the native title attribute as a tooltip: it is slow, unstyled and ignores the theme. Wrap the element in <Tooltip label=...> from @/components/ui/tooltip, or pass tooltip= to Button.",
        });
      },
    };
  },
};

const noRawControls = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow hand-styled native controls in feature code; components/ui owns how controls look.",
    },
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXIdentifier") return;
        const tag = node.name.name;
        if (INTRINSIC.test(tag) && literalValue(attribute(node, "role")) === "button") {
          context.report({ node: node.name, message: `Do not turn <${tag}> into a button with role="button". Use Button, or RowButton for a whole line; both take render= to change the element.` });
          return;
        }
        const replacement = RAW_CONTROLS[tag];
        if (!replacement) return;
        if (tag === "input") {
          // A hidden or file input has no look to own.
          const type = literalValue(attribute(node, "type"));
          if (type === "hidden" || type === "file") return;
        }
        context.report({
          node: node.name,
          message: `Do not hand-style a raw <${tag}> in feature code. Use ${replacement}. If no primitive fits, add a variant or a new primitive under src/components/ui first.`,
        });
      },
    };
  },
};

export default {
  meta: { name: "bridge" },
  rules: {
    "button-standard": buttonStandard,
    "no-native-title-tooltip": noNativeTitleTooltip,
    "no-raw-controls": noRawControls,
  },
};
