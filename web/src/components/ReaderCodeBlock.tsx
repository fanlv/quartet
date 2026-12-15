import { Children, isValidElement, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import type { ReaderAppearance } from '../hooks/useReaderPreferences';
import { tokenizeLine } from '../utils/syntaxHighlight';
import { MermaidDiagram } from './MermaidDiagram';

function nodeText(node: ReactNode): string {
  return Children.toArray(node).map(child => {
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    if (isValidElement<{ children?: ReactNode }>(child)) return nodeText(child.props.children);
    return '';
  }).join('');
}

export function ReaderCodeBlock({ appearance, children, ...props }: ComponentPropsWithoutRef<'pre'> & {
  appearance: ReaderAppearance;
}) {
  const child = Children.toArray(children)[0];
  if (!isValidElement<{ className?: string; children?: ReactNode }>(child)) return <pre {...props}>{children}</pre>;
  const language = child.props.className?.match(/\blanguage-([\w+.-]+)/)?.[1].toLowerCase();
  const code = child.props.children;
  if (language === 'mermaid') return <MermaidDiagram appearance={appearance} source={nodeText(code).trimEnd()} />;
  if (!language || typeof code !== 'string') return <pre {...props}>{children}</pre>;

  const lines = code.length <= 60_000 ? code.split('\n') : null;
  return (
    <div className="reader-code">
      <div className="reader-code-language">{language}</div>
      <pre {...props}><code>{lines ? lines.map((line, index) => (
        <span key={index}>{index > 0 && '\n'}{tokenizeLine(line, language).map((token, tokenIndex) => (
          token.type ? <span key={tokenIndex} className={`hl-${token.type}`}>{token.value}</span> : token.value
        ))}</span>
      )) : code}</code></pre>
    </div>
  );
}
