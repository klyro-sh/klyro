import { useSyncExternalStore } from "react";
import { Table, type TableColumn } from "../components/display";
import { type DesignToken, parseTokens, sampleClass, sampleShape } from "../design-tokens";
import { appliedTheme, onThemeChange } from "../theme";
import tokensCss from "../tokens.css?raw";
import "./design.css";

/** Every token, read once from tokens.css as the bundle carries it. */
const TOKENS = parseTokens(tokensCss);

/** The groups in file order, each with its tokens. */
function groups(tokens: readonly DesignToken[]): Array<[string, DesignToken[]]> {
  const byGroup = new Map<string, DesignToken[]>();
  for (const token of tokens) byGroup.set(token.group, [...(byGroup.get(token.group) ?? []), token]);
  return [...byGroup];
}

/** The /design page: every design token in light and dark, with a sample in the theme the page shows. */
export function Design() {
  const theme = useSyncExternalStore(onThemeChange, appliedTheme);
  const columns: TableColumn<DesignToken>[] = [
    { key: "name", header: "Token", render: (t) => <code>{t.name}</code> },
    {
      key: "sample",
      header: "Sample",
      render: (t) => {
        const shape = sampleShape(t);
        if (shape === undefined) return null;
        return (
          <span className={`sample ${shape} ${sampleClass(t)}`} aria-hidden="true">
            {t.group === "Type" ? "Aa" : null}
          </span>
        );
      },
    },
    { key: "light", header: theme === "light" ? "Light (shown)" : "Light", render: (t) => <code>{t.light}</code> },
    { key: "dark", header: theme === "dark" ? "Dark (shown)" : "Dark", render: (t) => <code>{t.dark}</code> },
  ];
  return (
    <div className="design-page">
      <h1>Design tokens</h1>
      <p className="muted">
        Every token in <code>web/src/tokens.css</code>, in both themes. The samples show the theme the page shows now.
      </p>
      {groups(TOKENS).map(([group, tokens]) => (
        <section key={group}>
          <h2>{group}</h2>
          <Table caption={`${group} tokens`} captionHidden columns={columns} rows={tokens} rowKey={(t) => t.name} />
        </section>
      ))}
    </div>
  );
}
