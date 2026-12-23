// Guard for the "no browser-native UI" rule in docs/ui-rules.md. Parses every
// console/src/**/*.tsx file with the TypeScript compiler and fails on:
//   - a native <select> element (use components/select.tsx),
//   - confirm(), alert() or prompt() calls, bare or on window/globalThis
//     (use ConfirmDialog or a toast),
//   - a native date or time picker: <input type="datetime-local">, "date",
//     "time", "month" or "week" (use components/date-range.tsx),
//   - a <meter> element, which each engine draws its own way (use a div bar
//     with role="meter", like .usage-meter),
//   - a <form> without noValidate, which shows the browser's validation
//     bubbles (use components/form.tsx, which sets it and shows field
//     errors in the design system's style),
//   - a `title` attribute on a lowercase (DOM) JSX element, which the browser
//     shows as a native tooltip (use components/tooltip.tsx, or drop it when
//     the text is already visible). react-router's Link/NavLink count as DOM
//     elements because they forward `title` to <a>. `title` props on React
//     components such as
//     <Panel title> or <Empty title> are headings, not tooltips, and pass.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const root = join(import.meta.dirname, "..");
const source = join(root, "src");

// Each entry needs a reason. Keys are "file:rule".
const allowed: Record<string, string> = {
  // The custom Select renders a hidden native <select> (aria-hidden,
  // tabIndex -1) only so forms keep FormData, reset and required validation.
  // Users never see or reach it.
  "src/components/select.tsx:native-select":
    "hidden form proxy behind the custom combobox",
};

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return files(path);
    return entry.name.endsWith(".tsx") ? [path] : [];
  });
}

type Finding = { file: string; line: number; rule: string; text: string };

export function scan(file: string, text: string): Finding[] {
  const sourceFile = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const findings: Finding[] = [];
  const report = (node: ts.Node, rule: string) =>
    findings.push({
      file,
      rule,
      line:
        sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
          .line + 1,
      text: node.getText(sourceFile).split("\n")[0].slice(0, 100),
    });
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sourceFile);
      // react-router's Link and NavLink pass `title` straight to an <a>.
      const dom = /^[a-z]/.test(tag) || tag === "Link" || tag === "NavLink";
      if (tag === "select") report(node, "native-select");
      if (tag === "meter") report(node, "native-meter");
      const attribute = (name: string) =>
        node.attributes.properties.find(
          (item): item is ts.JsxAttribute =>
            ts.isJsxAttribute(item) && item.name.getText(sourceFile) === name,
        );
      if (tag === "form") {
        const flag = attribute("noValidate");
        // Bare `noValidate` or `noValidate={true}`; anything else may be false.
        const set =
          flag &&
          (!flag.initializer ||
            (ts.isJsxExpression(flag.initializer) &&
              flag.initializer.expression?.kind === ts.SyntaxKind.TrueKeyword));
        if (!set) report(node, "native-validation");
      }
      if (tag === "input") {
        const type = attribute("type")?.initializer;
        const value =
          type && ts.isStringLiteral(type)
            ? type.text
            : type &&
                ts.isJsxExpression(type) &&
                type.expression &&
                ts.isStringLiteralLike(type.expression)
              ? type.expression.text
              : "";
        if (["datetime-local", "date", "time", "month", "week"].includes(value))
          report(node, "native-date-picker");
      }
      if (dom)
        for (const attribute of node.attributes.properties)
          if (
            ts.isJsxAttribute(attribute) &&
            attribute.name.getText(sourceFile) === "title"
          )
            report(attribute, "dom-title");
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee) &&
            ts.isIdentifier(callee.expression) &&
            ["window", "globalThis", "self"].includes(callee.expression.text)
          ? callee.name.text
          : "";
      if (["confirm", "alert", "prompt"].includes(name))
        report(node, "native-dialog");
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
}

test("the guard recognises each kind of native UI", () => {
  const rules = scan(
    "sample.tsx",
    `const a = <select><option /></select>;
     const b = <span title="Full name">x</span>;
     const c = <Panel title="Heading">x</Panel>;
     const e = <Link to="/" title="Opens">x</Link>;
     window.confirm("Sure?"); alert("x"); globalThis.prompt("y");
     const d = toast.confirm;
     const f = <input name="from" type="datetime-local" />;
     const g = <input type={"date"} />;
     const h = <input type="number" />;
     const i = <meter value={0.5} />;
     const j = <form onSubmit={submit}><input /></form>;
     const k = <form noValidate={false} />;
     const l = <form noValidate onSubmit={submit} />;
     const m = <Form onSubmit={submit} />;`,
  ).map((finding) => finding.rule);
  assert.deepEqual(rules, [
    "native-select",
    "dom-title",
    "dom-title",
    "native-dialog",
    "native-dialog",
    "native-dialog",
    "native-date-picker",
    "native-date-picker",
    "native-meter",
    "native-validation",
    "native-validation",
  ]);
});

test("console source has no browser-native selects, dialogs, tooltips, pickers, meters or validation bubbles", () => {
  const findings = files(source)
    .flatMap((path) => {
      const file = relative(root, path).replaceAll("\\", "/");
      return scan(file, readFileSync(path, "utf8"));
    })
    .filter((finding) => !allowed[`${finding.file}:${finding.rule}`]);
  assert.deepEqual(
    findings.map(
      (finding) =>
        `${finding.file}:${finding.line} ${finding.rule} ${finding.text}`,
    ),
    [],
  );
});

test("no page shows the engine's disclosure triangle or search clear glyph", () => {
  // Global rules in base.css (loaded by Login and the dashboard alike);
  // disclosures draw their own chevron instead.
  const css = readFileSync(join(source, "styles", "base.css"), "utf8").replace(
    /\s+/g,
    " ",
  );
  assert.match(css, /summary \{ list-style: none; \}/);
  assert.match(css, /summary::-webkit-details-marker \{ display: none; \}/);
  assert.match(
    css,
    /input\[type="search"\]::-webkit-search-cancel-button, input\[type="search"\]::-webkit-search-decoration \{ -webkit-appearance: none; appearance: none; \}/,
  );
});
