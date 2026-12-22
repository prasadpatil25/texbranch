// The math preview: which formula the cursor is in, and what is drawn for it.
//
// The markup goes into the page as HTML, from a source that may be someone
// else's, so the suite checks first that it is well formed and that nothing
// in a formula can add an element of its own. What a formula looks like is
// the browser's; that the structure is the formula's is checked here.
//
//   node src/test-tex-mathml.mjs

import { toMathML, mathRanges, mathMacros } from "./tex/mathml.js";

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); } else { failed++; console.log(`  FAIL  ${name}${detail ? `   [${detail}]` : ""}`); }
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
const T = String.raw;
const drawn = (tex, options = {}) => toMathML(tex, { display: true, ...options }).markup.replace(/^<math[^>]*>|<\/math>$/g, "");
const words = (tex, options) => drawn(tex, options).replace(/<[^>]*>/g, "");

const ELEMENTS = new Set("math mrow mi mn mo mtext mspace mfrac msqrt mroot msub msup msubsup munder mover munderover mtable mtr mtd".split(" "));
const CHILDREN = { mfrac: 2, mroot: 2, msub: 2, msup: 2, msubsup: 3, munder: 2, mover: 2, munderover: 3 };
/** null when the markup nests, uses MathML's elements alone, and gives each script and fraction its children. */
function wrong(markup) {
  const open = [];
  for (const m of markup.matchAll(/<(\/?)([a-z]+)([^>]*)>|([^<]+)/g)) {
    if (m[4] !== undefined) continue;
    if (m[1]) {
      const top = open.pop();
      if (!top || top.name !== m[2]) return `</${m[2]}> closes ${top?.name}`;
      if (CHILDREN[top.name] && CHILDREN[top.name] !== top.n) return `<${top.name}> has ${top.n} children`;
      continue;
    }
    if (!ELEMENTS.has(m[2])) return `<${m[2]}>`;
    if (/\b(?:on[a-z]+|href|style)\s*=/i.test(m[3])) return m[3];
    if (open.length) open.at(-1).n++;
    open.push({ name: m[2], n: 0 });
  }
  return open.length ? `${open.at(-1).name} left open` : null;
}

console.log("where the formulas are");
{
  const text = T`a $x$ \$5 \(y\) % $no$
\[ z \] $$w$$
\begin{align*} a &= b \end{align*}
\begin{verbatim} $v$ \end{verbatim} $q$`;
  eq("each with its content, comments, \\$ and verbatim passed over", mathRanges(text).map((r) => [text.slice(...r.content).trim(), r.display, r.env]),
    [["x", false, null], ["y", false, null], ["z", true, null], ["w", true, null], ["a &= b", true, "align*"], ["q", false, null]]);
  eq("the range takes in the delimiters", (({ from, to }) => text.slice(from, to))(mathRanges(text)[0]), "$x$");
  eq("a dollar being typed ends with its paragraph", mathRanges("a $x\n\nb $y$").map((r) => r.content[0]), [9]);
  eq("with Windows line endings too", mathRanges("a $x\r\n\r\nb $y$").length, 1);
  eq("an escaped dollar does not end one", mathRanges(T`$a \$ b$`).length, 1);
  eq("inner environments are the formula's", mathRanges(T`\begin{equation}\begin{cases}1\end{cases}\end{equation}`).map((r) => r.env), ["equation"]);
}

console.log("the structure is the formula's");
{
  eq("scripts either way round", drawn("a_1^2"), drawn("a^2_1"));
  eq("a prime is a superscript, with another beside it", drawn("f'^2"), "<msup><mi>f</mi><mrow><mo>′</mo><mn>2</mn></mrow></msup>");
  eq("a script takes one token, as TeX does", drawn("x^10").includes("<mn>1</mn></msup><mn>0</mn>"), true);
  eq("a sum's limits stand above and below when displayed", [/munderover/.test(drawn(T`\sum_{i=1}^n i`)), /msubsup/.test(drawn(T`\sum_{i=1}^n i`, { display: false }))], [true, true]);
  eq("an integral's beside it, unless \\limits", [/msubsup/.test(drawn(T`\int_0^1 x`)), /munderover/.test(drawn(T`\int\limits_0^1 x`))], [true, true]);
  eq("fractions and roots", drawn(T`\frac12+\sqrt[3]{x}`), "<mrow><mfrac><mn>1</mn><mn>2</mn></mfrac><mo>+</mo><mroot><mi>x</mi><mn>3</mn></mroot></mrow>");
  eq("a function's name is upright and apart from its argument, not from a bracket", [drawn(T`\sin x`).includes("mspace"), drawn(T`\sin(x)`).includes("mspace"), drawn(T`\sin^2 x`).includes("mspace")], [true, false, true]);
  eq("letters of the alphabets", [words(T`\mathbb{R}`), words(T`\mathcal{L}`), words(T`\mathbf{x1}`)], ["ℝ", "ℒ", "𝐱𝟏"]);
  eq("text keeps its spaces", words(T`x \text{ if } y`), "x if y");
  eq("\\left and \\right stretch and may be a dot", drawn(T`\left. x \right|`).match(/stretchy="true"/g).length, 1);
  eq("a cell for each &, a row for each \\\\, a last \\\\ no row", [drawn(T`\begin{pmatrix}1&2\\3&4\\\end{pmatrix}`).match(/<mtr>/g).length, drawn(T`\begin{pmatrix}1&2\\3&4\\\end{pmatrix}`).match(/<mtd>/g).length], [2, 4]);
  eq("a matrix in a matrix keeps its own cells", drawn(T`\begin{bmatrix}\begin{matrix}1&2\end{matrix}&3\end{bmatrix}`).match(/<mtr>/g).length, 2);
  eq("the body of an align is one", toMathML(T`a&=b\\c&=d \label{q}`, { display: true, env: "align*" }).markup.match(/<mtd>/g).length, 4);
  eq("a label is not drawn", words(T`x \label{eq:a} \tag{1}`), "x");
  eq("a comment is not either", words("x % y\n z"), "xz");
}

console.log("the document's own macros");
{
  const macros = mathMacros(T`\newcommand{\R}{\mathbb{R}} \newcommand\norm[1]{\left\|#1\right\|} \newcommand{\p}[2][x]{#1_{#2}}
\def\eps{\varepsilon} \def\pair#1#2{(#1,#2)} \DeclareMathOperator*{\argmin}{arg\,min} %\newcommand{\no}{1}
\newcommand{\loop}{\loop x}`);
  eq("each form is read, a commented one is not", [...macros.keys()], ["R", "norm", "p", "eps", "pair", "argmin", "loop"]);
  eq("arguments and an optional one", [words(T`\norm{v}`, { macros }), words(T`\p{1}\p[y]{2}`, { macros }), words(T`\pair ab`, { macros })], ["‖v‖", "x1y2", "(a,b)"]);
  eq("an operator takes its limits", /munder/.test(drawn(T`\argmin_x f`, { macros })), true);
  const start = Date.now();
  toMathML(T`\loop`, { macros });
  check("one that calls itself ends", Date.now() - start < 1000, `${Date.now() - start} ms`);
  const doubling = mathMacros(T`\newcommand{\a}{\a\a}`);
  const again = Date.now();
  check("and one that doubles", toMathML(T`\a`, { macros: doubling }).markup.length < 1e6 && Date.now() - again < 1000, `${Date.now() - again} ms`);
}

console.log("what it does not know, and what it must not let through");
{
  const { markup, unknown } = toMathML(T`\foo + \begin{tikzcd}a\end{tikzcd}`);
  eq("is named", unknown, ["foo", "tikzcd"]);
  check("and drawn as its name", markup.includes(T`class="unknown">\foo`), markup);
  const nasty = [
    T`<img src=x onerror=alert(1)>`, T`\text{<script>alert(1)</script>}`, T`\operatorname{<b>}`, T`\begin{<i>}x\end{<i>}`,
    T`\left<x\right>`, T`\textcolor{"><s>}{x}`, T`\mathbf{<}`, `\\<`, `"&'`
  ];
  eq("no source adds an element", nasty.map((tex) => wrong(toMathML(tex, { display: true }).markup)), nasty.map(() => null));
}

console.log("well formed whatever is typed");
{
  const formulas = [
    T`\hat{H}\psi = i\hbar\frac{\partial}{\partial t}\psi`, T`\lim_{n\to\infty}\left(1+\frac1n\right)^n = e`,
    T`\begin{cases} x & x\ge 0\\ -x & \text{otherwise}\end{cases}`, T`\underbrace{a+b}_{c}\overset{!}{=}\sqrt{x^2+y^2}`,
    T`\binom{n}{k}=\frac{n!}{k!(n-k)!}`, T`\sum_{\substack{i<j\\ j<n}} a_{ij}\pmod{p}`, T`\not= \not\in A \xrightarrow[a]{b}`,
    T`\mathbf{12.5}^{\sin}`, T`\begin{array}{cc}\hline 1&2\\\hline\end{array}`, T`\bigl(\big|x\big|\bigr)`, "^", "_", "x^", "x_", "'", "&", "}", "{", "\\", T`\frac`, T`\sqrt[`, T`\left(`, T`\right`, T`\begin{`, T`\begin{align}`, T`\end{x}`, "a^b^c", ""
  ];
  // Every prefix: the preview is of a formula still being typed.
  const bad = [];
  for (const tex of formulas) for (let n = 0; n <= tex.length; n++) {
    let fault;
    try { fault = wrong(toMathML(tex.slice(0, n), { display: true }).markup); } catch (err) { fault = err.message; }
    if (fault) bad.push(`${tex.slice(0, n)}: ${fault}`);
  }
  check("every prefix of every formula", bad.length === 0, bad.slice(0, 5).join(" | "));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
