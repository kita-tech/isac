// esbuild の --loader:.md=text で、Markdown を文字列として取り込むための宣言。
declare module "*.md" {
  const text: string;
  export default text;
}
