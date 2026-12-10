import type { ReactNode } from "react";

function detectLanguage(code: string, declared?: string): string {
  if (declared) return declared.toLowerCase();
  if (/^\s*[\[{]/.test(code) && /[}\]]\s*$/.test(code.trim())) return "json";
  if (/\b(def|import|from)\b|:\s*(str|int|bool)\b/.test(code)) return "python";
  if (/\b(const|let|function|interface|console\.log)\b|=>/.test(code)) return "typescript";
  if (/^\s*(npm|pnpm|yarn|git|uv|curl)\b/m.test(code)) return "bash";
  return "text";
}

function inline(text: string): ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^\)]+\))/g);
  return parts.map((part, index) => {
    if (part.startsWith("`") && part.endsWith("`")) return <code key={index}>{part.slice(1, -1)}</code>;
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={index}>{part.slice(2, -2)}</strong>;
    const link = part.match(/^\[([^\]]+)\]\(([^\)]+)\)$/);
    if (link) return <a key={index} href={link[2]} target="_blank" rel="noreferrer">{link[1]}</a>;
    return <span key={index}>{part}</span>;
  });
}

function highlightCode(source: string, language: string): ReactNode[] {
  const pattern = /(\/\/.*$|#.*$|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b(?:def|return|import|from|as|if|else|for|in|class|True|False|None|const|let|var|function|interface|type|export|async|await|new|throw|try|catch|of|extends|public|private)\b|\b[A-Za-z_$][\w$]*(?=\s*\())/gm;
  const nodes: ReactNode[] = [];
  let last = 0;
  source.replace(pattern, (token, _match, offset: number) => {
    if (offset > last) nodes.push(source.slice(last, offset));
    const kind = /^\/\//.test(token) || /^#/.test(token) || /^\/\*/.test(token)
      ? "comment"
      : /^[\"'`]/.test(token) ? "string"
      : /^\d/.test(token) ? "number"
      : /^(def|const|let|var|function|class|interface|type|import|from|return|export|async|await|if|else|for|in|new|throw|try|catch|of|extends|public|private)$/.test(token) ? "keyword"
      : "function";
    nodes.push(<span key={`${language}-${offset}`} className={`syntax-${kind}`}>{token}</span>);
    last = offset + token.length;
    return token;
  });
  if (last < source.length) nodes.push(source.slice(last));
  return nodes;
}

export function MarkdownMessage({ content, isLight }: { content: string; isLight: boolean }) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const nodes: ReactNode[] = [];
  let list: ReactNode[] = [];
  let code: string[] | null = null;
  let language = "";
  const flushList = () => { if (list.length) { nodes.push(<ul key={`list-${nodes.length}`}>{list}</ul>); list = []; } };
  lines.forEach((line, index) => {
    const fence = line.match(/^\s*```\s*([\w+-]*)\s*$/);
    if (fence) {
      if (code) {
        const source = code.join("\n");
        const detected = detectLanguage(source, language);
        nodes.push(<pre key={`code-${index}`} className="markdown-code"><code data-language={detected}>{highlightCode(source, detected)}</code></pre>);
        code = null;
        language = "";
      } else { flushList(); code = []; language = fence[1]; }
      return;
    }
    if (code) { code.push(line); return; }
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    if (bullet) { list.push(<li key={`${index}-${bullet[1]}`}>{inline(bullet[1])}</li>); return; }
    flushList();
    if (!line.trim()) { nodes.push(<div key={`space-${index}`} className="markdown-spacer" />); return; }
    const heading = line.match(/^\s*(#{1,3})\s+(.*)$/);
    if (heading) { const Tag = `h${heading[1].length}` as "h1" | "h2" | "h3"; nodes.push(<Tag key={index}>{inline(heading[2])}</Tag>); return; }
    nodes.push(<p key={index}>{inline(line)}</p>);
  });
  flushList();
  const finalCode = code;
  if (finalCode) {
    const source = (finalCode as string[]).join("\n");
    const detected = detectLanguage(source, language);
    nodes.push(<pre key="code-final" className="markdown-code"><code data-language={detected}>{highlightCode(source, detected)}</code></pre>);
  }
  return <div className={`markdown-message${isLight ? "" : " markdown-message--dark"}`}>{nodes}</div>;
}
