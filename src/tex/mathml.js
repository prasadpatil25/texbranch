// A formula drawn while it is typed: LaTeX math to MathML, for the preview
// under the cursor (app/tools.js).
//
// Browsers draw MathML themselves (Chrome since 109, Firefox and Safari long
// before), so a preview needs a translator and no typesetter: KaTeX is 280 KB
// of script and 300 KB of fonts, and this app has no dependency but v86 and
// CodeMirror. It is a preview, not the document: spacing is the browser's,
// and what it does not know is drawn as its own name in a marked colour, so a
// formula is never shown wrong without saying so. The compile has the word.
//
// The output is markup built here from escaped text alone, so nothing in a
// shared project's source reaches the page as HTML.

const map = (text) => new Map(text.trim().split(/\s+/).map((pair) => { const at = pair.indexOf(":"); return [pair.slice(0, at), pair.slice(at + 1)]; }));

const LETTERS = map(`alpha:α beta:β gamma:γ delta:δ epsilon:ϵ varepsilon:ε zeta:ζ eta:η theta:θ vartheta:ϑ iota:ι kappa:κ lambda:λ mu:μ nu:ν xi:ξ
  pi:π varpi:ϖ rho:ρ varrho:ϱ sigma:σ varsigma:ς tau:τ upsilon:υ phi:ϕ varphi:φ chi:χ psi:ψ omega:ω ell:ℓ hbar:ℏ imath:ı jmath:ȷ`);
const UPRIGHT = map(`Gamma:Γ Delta:Δ Theta:Θ Lambda:Λ Xi:Ξ Pi:Π Sigma:Σ Upsilon:Υ Phi:Φ Psi:Ψ Omega:Ω infty:∞ emptyset:∅ varnothing:∅ partial:∂
  nabla:∇ Re:ℜ Im:ℑ aleph:ℵ wp:℘ forall:∀ exists:∃ nexists:∄ top:⊤ bot:⊥ angle:∠ triangle:△ square:□ Box:□ blacksquare:■ checkmark:✓ dagger:†
  ddagger:‡ degree:° prime:′ S:§ P:¶ ldots:… dots:… dotsc:… dotso:… cdots:⋯ dotsb:⋯ dotsm:⋯ vdots:⋮ ddots:⋱ clubsuit:♣ diamondsuit:♢ heartsuit:♡ spadesuit:♠ flat:♭ natural:♮ sharp:♯`);
const OPERATORS = map(`pm:± mp:∓ times:× div:÷ cdot:⋅ ast:∗ star:⋆ circ:∘ bullet:∙ cap:∩ cup:∪ uplus:⊎ sqcap:⊓ sqcup:⊔ vee:∨ lor:∨ wedge:∧ land:∧ setminus:∖
  smallsetminus:∖ wr:≀ oplus:⊕ ominus:⊖ otimes:⊗ oslash:⊘ odot:⊙ amalg:⨿ leq:≤ le:≤ leqslant:⩽ geq:≥ ge:≥ geqslant:⩾ neq:≠ ne:≠ equiv:≡ approx:≈ sim:∼ simeq:≃ cong:≅
  propto:∝ ll:≪ gg:≫ lll:⋘ ggg:⋙ prec:≺ succ:≻ preceq:⪯ succeq:⪰ subset:⊂ supset:⊃ subseteq:⊆ supseteq:⊇ subsetneq:⊊ supsetneq:⊋ sqsubseteq:⊑ sqsupseteq:⊒ in:∈ notin:∉ ni:∋
  mid:∣ nmid:∤ parallel:∥ perp:⊥ vdash:⊢ dashv:⊣ models:⊨ vDash:⊨ asymp:≍ doteq:≐ coloneqq:≔ triangleq:≜ lesssim:≲ gtrsim:≳ to:→ rightarrow:→ leftarrow:← gets:← leftrightarrow:↔
  Rightarrow:⇒ Leftarrow:⇐ Leftrightarrow:⇔ implies:⟹ impliedby:⟸ iff:⟺ longrightarrow:⟶ longleftarrow:⟵ longleftrightarrow:⟷ Longrightarrow:⟹ Longleftarrow:⟸ Longleftrightarrow:⟺
  mapsto:↦ longmapsto:⟼ hookrightarrow:↪ hookleftarrow:↩ uparrow:↑ downarrow:↓ updownarrow:↕ Uparrow:⇑ Downarrow:⇓ nearrow:↗ searrow:↘ swarrow:↙ nwarrow:↖ rightleftharpoons:⇌
  rightharpoonup:⇀ leftharpoonup:↼ neg:¬ lnot:¬ colon:: backslash:∖ therefore:∴ because:∵ bowtie:⋈ ltimes:⋉ rtimes:⋊ boxplus:⊞ boxtimes:⊠ dotplus:∔ And:&`);
const BIG = map(`sum:∑ prod:∏ coprod:∐ bigcup:⋃ bigcap:⋂ bigvee:⋁ bigwedge:⋀ bigoplus:⨁ bigotimes:⨂ bigodot:⨀ biguplus:⨄ bigsqcup:⨆`);
const INTEGRALS = map(`int:∫ iint:∬ iiint:∭ oint:∮`);
const DELIMITERS = map(`lbrace:{ rbrace:} langle:⟨ rangle:⟩ lvert:| rvert:| vert:| lVert:‖ rVert:‖ Vert:‖ lfloor:⌊ rfloor:⌋ lceil:⌈ rceil:⌉ lbrack:[ rbrack:]
  ulcorner:⌜ urcorner:⌝ llcorner:⌞ lrcorner:⌟ uparrow:↑ downarrow:↓ updownarrow:↕ backslash:∖ lgroup:⟮ rgroup:⟯`);
const FUNCTIONS = new Set(`arccos arcsin arctan arg cos cosh cot coth csc deg dim exp gcd hom ker lg ln log sec sin sinh tan tanh`.split(" "));
/** Named operators that take their limits below in display math. */
const LIMITS = map(`lim:lim limsup:lim\u2009sup liminf:lim\u2009inf max:max min:min sup:sup inf:inf det:det Pr:Pr gcd:gcd argmax:arg\u2009max argmin:arg\u2009min`);
const ACCENTS = map(`hat:^ widehat:^ tilde:~ widetilde:~ bar:¯ vec:→ dot:˙ ddot:¨ check:ˇ breve:˘ acute:´ grave:\` mathring:˚ overrightarrow:→ overleftarrow:←`);
/** Mathematical alphabets, by the first code points of A, a and 0, with the letters Unicode had elsewhere already. */
const ALPHABETS = {
  mathbf: [0x1d400, 0x1d41a, 0x1d7ce], boldsymbol: [0x1d468, 0x1d482, 0x1d7ce], bm: [0x1d468, 0x1d482, 0x1d7ce],
  mathbb: [0x1d538, 0x1d552, 0x1d7d8, "C:ℂ H:ℍ N:ℕ P:ℙ Q:ℚ R:ℝ Z:ℤ"],
  mathcal: [0x1d49c, 0x1d4b6, 0, "B:ℬ E:ℰ F:ℱ H:ℋ I:ℐ L:ℒ M:ℳ R:ℛ e:ℯ g:ℊ o:ℴ"],
  mathfrak: [0x1d504, 0x1d51e, 0, "C:ℭ H:ℌ I:ℑ R:ℜ Z:ℨ"],
  mathsf: [0x1d5a0, 0x1d5ba, 0x1d7e2], mathtt: [0x1d670, 0x1d68a, 0x1d7f6]
};
ALPHABETS.mathscr = ALPHABETS.mathcal;
const SPACES = map(`,:0.167em ::0.222em >:0.222em ;:0.278em !:-0.167em quad:1em qquad:2em thinspace:0.167em medspace:0.222em thickspace:0.278em enspace:0.5em`);
/** Commands that change nothing a preview shows. */
const QUIET = new Set(`displaystyle textstyle scriptstyle scriptscriptstyle limits nolimits nonumber notag left. right. allowbreak relax protect bigl bigr bigm Bigl Bigr Bigm biggl biggr Biggl Biggr big Big bigg Bigg middle strut mathstrut hfill noindent centering`.split(" "));
/** Commands whose argument is not drawn. */
const DROPPED = new Set(["label", "tag", "vspace", "hspace", "vphantom", "hphantom", "phantom", "intertext", "shortintertext", "color", "tag*", "hspace*"]);
const TEXT = new Set(["text", "textrm", "textnormal", "mbox", "hbox", "textit", "textbf", "textsf", "texttt", "textup"]);
const FENCES = { matrix: ["", ""], smallmatrix: ["", ""], pmatrix: ["(", ")"], bmatrix: ["[", "]"], Bmatrix: ["{", "}"], vmatrix: ["|", "|"], Vmatrix: ["‖", "‖"], cases: ["{", ""], dcases: ["{", ""], array: ["", ""] };
const ALIGNED = new Set(["align", "aligned", "alignat", "alignedat", "split", "flalign", "eqnarray"]);
const STACKED = new Set(["gather", "gathered", "multline"]);

/** The environments that are formulas of their own. */
export const MATH_ENVIRONMENTS = new Set(["equation", "align", "gather", "multline", "flalign", "alignat", "eqnarray", "displaymath", "math"].flatMap((n) => [n, `${n}*`]));
const VERBATIM = /^(?:verbatim|Verbatim|lstlisting|minted|comment|filecontents)\*?$/;

const esc = (text) => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/**
 * The formulas of a source: where each starts and ends, its content and
 * whether it is displayed. One pass: comments, `\$` and verbatim blocks are
 * passed over, and inline math ends at a blank line, as TeX ends it, so a
 * dollar being typed does not turn the rest of the file inside out.
 */
export function mathRanges(text) {
  const ranges = [];
  const token = /\\begin\s*\{([^}]*)\}|\\[\s\S]|%[^\n]*|\$\$?/g;
  let m;
  while ((m = token.exec(text))) {
    const start = m.index;
    let close = null;
    let display = true;
    if (m[1] !== undefined) {
      if (VERBATIM.test(m[1])) {
        const end = text.indexOf(`\\end{${m[1]}}`, token.lastIndex);
        token.lastIndex = end === -1 ? text.length : end;
        continue;
      }
      if (!MATH_ENVIRONMENTS.has(m[1])) continue;
      close = `\\end{${m[1]}}`;
      display = m[1] !== "math";
    } else if (m[0] === "\\[") close = "\\]";
    else if (m[0] === "\\(") { close = "\\)"; display = false; }
    else if (m[0][0] === "$") { close = m[0]; display = m[0] === "$$"; }
    else continue;
    const from = token.lastIndex;
    const end = closing(text, from, close);
    if (end === -1) continue;
    ranges.push({ from: start, to: end + close.length, content: [from, end], display, env: m[1] || null });
    token.lastIndex = end + close.length;
  }
  return ranges;
}

function closing(text, from, close) {
  for (let i = from; i < text.length; i++) {
    if (text.startsWith(close, i)) return i;
    if (text[i] === "\\") i++;
    else if (text[i] === "%") { const end = text.indexOf("\n", i); if (end === -1) return -1; i = end; }
    // Inline math and \[ \] end with their paragraph, in TeX too.
    if (text[i] === "\n" && /^\n[ \t\r]*\n/.test(text.slice(i, i + 80))) return -1;
  }
  return -1;
}

/** The macros a source defines that a formula may use: name -> {args, body, optional?, operator?}. */
export function mathMacros(text) {
  const macros = new Map();
  const code = String(text).replace(/(^|[^\\])%.*$/gm, "$1");
  const define = /\\(?:(newcommand|renewcommand|providecommand|DeclareRobustCommand)\*?\s*(?:\{\s*\\([A-Za-z]+)\s*\}|\\([A-Za-z]+))\s*(?:\[(\d)\])?\s*(?:\[([^\]]*)\])?|(DeclareMathOperator)(\*?)\s*(?:\{\s*\\([A-Za-z]+)\s*\}|\\([A-Za-z]+))|def\s*\\([A-Za-z]+)((?:#\d)*))\s*\{/g;
  let m;
  while ((m = define.exec(code))) {
    const from = define.lastIndex;
    let depth = 1;
    let end = from;
    for (; end < code.length && depth; end++) {
      if (code[end] === "\\") end++;
      else if (code[end] === "{") depth++;
      else if (code[end] === "}") depth--;
    }
    if (depth) break;
    const body = code.slice(from, end - 1);
    define.lastIndex = end;
    if (m[6]) macros.set(m[8] || m[9], { args: 0, body, operator: m[7] ? "limits" : "plain" });
    else if (m[10]) macros.set(m[10], { args: m[11].length / 2, body });
    else macros.set(m[2] || m[3], { args: Number(m[4] || 0), body, ...(m[5] !== undefined ? { optional: m[5] } : {}) });
  }
  return macros;
}

/** Steps a macro may take to expand: one that calls itself stops here. */
const EXPANSIONS = 500;

class Parser {
  constructor(text, macros) {
    this.text = text;
    this.at = 0;
    this.macros = macros;
    this.expanded = 0;
    this.unknown = new Set();
  }

  space() {
    for (;;) {
      const c = this.text[this.at];
      if (c === "%") { const end = this.text.indexOf("\n", this.at); this.at = end === -1 ? this.text.length : end + 1; }
      else if (c && /\s/.test(c)) this.at++;
      else return;
    }
  }

  peekCommand() {
    const m = /^\\([A-Za-z]+\*?|[\s\S])/.exec(this.text.slice(this.at, this.at + 60));
    return m ? m[1] : null;
  }

  command() {
    const name = this.peekCommand();
    this.at += name.length + 1;
    return name;
  }

  /** The raw text of the next argument: a group's inside, a command, or a character. */
  raw() {
    this.space();
    if (this.text[this.at] === "{") {
      let depth = 0;
      const from = this.at + 1;
      for (; this.at < this.text.length; this.at++) {
        const c = this.text[this.at];
        if (c === "\\") this.at++;
        else if (c === "{") depth++;
        else if (c === "}" && --depth === 0) return this.text.slice(from, this.at++);
      }
      return this.text.slice(from);
    }
    if (this.text[this.at] === "\\" && this.peekCommand()) return `\\${this.command()}`;
    return this.text[this.at] === undefined ? "" : this.text[this.at++];
  }

  optional() {
    this.space();
    if (this.text[this.at] !== "[") return null;
    const end = this.text.indexOf("]", this.at);
    if (end === -1) return null;
    const inside = this.text.slice(this.at + 1, end);
    this.at = end + 1;
    return inside;
  }

  /** Another text drawn with the same macros, as one element. */
  inner(text) {
    const parser = new Parser(text, this.macros);
    parser.expanded = this.expanded;
    parser.unknown = this.unknown;
    parser.font = this.font;
    parser.display = this.display;
    const out = parser.row(() => false);
    this.expanded = parser.expanded;
    return out;
  }

  argument() { return this.inner(this.raw()); }

  /** Atoms until `stop` says so or the text ends, as one <mrow>. */
  row(stop) {
    const atoms = [];
    for (;;) {
      this.space();
      if (this.at >= this.text.length || stop()) break;
      const atom = this.scripted();
      if (atom) atoms.push(atom);
    }
    return atoms.length === 1 && !atoms[0].endsWith("</mspace>") ? atoms[0] : `<mrow>${atoms.join("")}</mrow>`;
  }

  /** An atom and the scripts after it. */
  scripted() {
    this.limits = false;
    this.spaced = false;
    let base = this.text[this.at] === "^" || this.text[this.at] === "_" ? "<mrow></mrow>" : this.atom();
    let limits = this.limits;
    // sin x, not sinx: after the scripts, and not before a bracket.
    const gap = () => (this.spaced && !/^\s*(?:[([]|\\left|$)/.test(this.text.slice(this.at, this.at + 12)) ? '<mspace width="0.167em"></mspace>' : "");
    let sub = null;
    let sup = null;
    let primes = "";
    for (;;) {
      this.space();
      const c = this.text[this.at];
      if (c === "'") { primes += "′"; this.at++; continue; }
      if (c === "^" && sup === null) { this.at++; sup = this.argument(); continue; }
      if (c === "_" && sub === null) { this.at++; sub = this.argument(); continue; }
      const next = c === "\\" ? this.peekCommand() : null;
      if (next === "limits") { this.command(); limits = true; continue; }
      if (next === "nolimits") { this.command(); limits = false; continue; }
      break;
    }
    if (primes) sup = sup === null ? `<mo>${primes}</mo>` : `<mrow><mo>${primes}</mo>${sup}</mrow>`;
    if (sub === null && sup === null) return base + gap();
    if (!base) base = "<mrow></mrow>";
    const under = limits && this.display !== false;
    const tag = under ? (sub === null ? "mover" : sup === null ? "munder" : "munderover") : (sub === null ? "msup" : sup === null ? "msub" : "msubsup");
    return `<${tag}>${base}${sub ?? ""}${sup ?? ""}</${tag}>${gap()}`;
  }

  letter(c) {
    const font = this.font;
    if (font === "mathrm") return `<mi mathvariant="normal">${esc(c)}</mi>`;
    const set = ALPHABETS[font];
    if (set) {
      const other = set[3] && map(set[3]).get(c);
      const n = c.codePointAt(0);
      const code = c >= "A" && c <= "Z" ? set[0] + n - 65 : c >= "a" && c <= "z" ? set[1] + n - 97 : c >= "0" && c <= "9" && set[2] ? set[2] + n - 48 : 0;
      const drawn = other || (code ? String.fromCodePoint(code) : c);
      return /[0-9]/.test(c) ? `<mn>${esc(drawn)}</mn>` : `<mi>${esc(drawn)}</mi>`;
    }
    return `<mi>${esc(c)}</mi>`;
  }

  atom() {
    const c = this.text[this.at];
    if (c === "\\") return this.commandAtom();
    if (c === "{") return this.inner(this.raw());
    if (/[0-9]/.test(c)) {
      const number = /^\d+(?:[.,]\d+)*/.exec(this.text.slice(this.at))[0];
      this.at += number.length;
      return this.font && ALPHABETS[this.font] ? `<mrow>${[...number].map((d) => (/\d/.test(d) ? this.letter(d) : `<mn>${d}</mn>`)).join("")}</mrow>` : `<mn>${number}</mn>`;
    }
    const letter = String.fromCodePoint(this.text.codePointAt(this.at));
    this.at += letter.length;
    if (letter === "}") return "";
    if (letter === "&") return "";
    if (letter === "~") return `<mspace width="0.333em"></mspace>`;
    if (/\p{L}/u.test(letter)) return this.letter(letter);
    if (letter === "-") return "<mo>−</mo>";
    if (letter === "*") return "<mo>∗</mo>";
    // Not stretched to the row's height: only \left and \right ask for that.
    return /[()[\]|]/.test(letter) ? `<mo stretchy="false">${letter}</mo>` : `<mo>${esc(letter)}</mo>`;
  }

  delimiter() {
    this.space();
    if (this.text[this.at] === "\\") {
      if (!this.peekCommand()) { this.at++; return ""; }
      const name = this.command();
      return name === "{" || name === "}" ? name : name === "|" ? "‖" : DELIMITERS.get(name) ?? "";
    }
    const c = this.text[this.at++] ?? "";
    return c === "." ? "" : c === "<" ? "⟨" : c === ">" ? "⟩" : c;
  }

  commandAtom() {
    // A backslash with nothing after it yet: the command is being typed.
    if (!this.peekCommand()) { this.at++; return ""; }
    const name = this.command();
    const macro = this.macros.get(name);
    if (macro && this.expanded < EXPANSIONS) {
      this.expanded++;
      if (macro.operator) {
        this.limits = macro.operator === "limits";
        return this.operatorName(macro.body);
      }
      const given = [];
      if (macro.optional !== undefined) given.push(this.optional() ?? macro.optional);
      while (given.length < macro.args) given.push(this.raw());
      const body = macro.body.replace(/#(\d)/g, (_, n) => given[Number(n) - 1] ?? "");
      return this.inner(body);
    }
    if (LETTERS.has(name)) return `<mi>${LETTERS.get(name)}</mi>`;
    if (UPRIGHT.has(name)) return `<mi mathvariant="normal">${UPRIGHT.get(name)}</mi>`;
    if (OPERATORS.has(name)) return `<mo>${esc(OPERATORS.get(name))}</mo>`;
    if (BIG.has(name)) { this.limits = true; return `<mo movablelimits="false" largeop="true">${BIG.get(name)}</mo>`; }
    if (INTEGRALS.has(name)) return `<mo largeop="true">${INTEGRALS.get(name)}</mo>`;
    if (LIMITS.has(name)) { this.limits = true; return `<mo form="prefix" movablelimits="false">${LIMITS.get(name)}</mo>`; }
    if (FUNCTIONS.has(name)) { this.spaced = true; return `<mi>${name}</mi>`; }
    if (DELIMITERS.has(name)) return `<mo stretchy="false">${esc(DELIMITERS.get(name))}</mo>`;
    if (SPACES.has(name)) return `<mspace width="${SPACES.get(name)}"></mspace>`;
    if (name === " " || name === "\n") return `<mspace width="0.333em"></mspace>`;
    if ("{}%$#&_".includes(name)) return `<mo stretchy="false">${esc(name)}</mo>`;
    if (name === "|") return `<mo stretchy="false">‖</mo>`;
    if (name === "\\") { this.optional(); return ""; }
    if (QUIET.has(name)) return "";
    if (DROPPED.has(name)) { this.raw(); return ""; }
    if (TEXT.has(name)) return `<mtext>${esc(this.raw().replace(/\\([%$#&_{} ])/g, "$1").replace(/[$~]/g, " "))}</mtext>`;
    if (ACCENTS.has(name)) return `<mover accent="true">${this.argument()}<mo stretchy="${/^wide|arrow$/.test(name)}">${ACCENTS.get(name)}</mo></mover>`;
    if (name === "mathrm" || name === "mathnormal" || name === "mathit" || ALPHABETS[name]) {
      const was = this.font;
      this.font = name === "mathrm" || ALPHABETS[name] ? name : null;
      const out = this.argument();
      this.font = was;
      return out;
    }
    switch (name) {
      case "frac": case "dfrac": case "tfrac": case "cfrac": return `<mfrac>${this.argument()}${this.argument()}</mfrac>`;
      case "binom": case "dbinom": case "tbinom":
        return `<mrow><mo>(</mo><mfrac linethickness="0">${this.argument()}${this.argument()}</mfrac><mo>)</mo></mrow>`;
      case "sqrt": {
        const index = this.optional();
        return index === null ? `<msqrt>${this.argument()}</msqrt>` : `<mroot>${this.argument()}${this.inner(index)}</mroot>`;
      }
      case "overline": return `<mover>${this.argument()}<mo stretchy="true">‾</mo></mover>`;
      case "underline": return `<munder>${this.argument()}<mo stretchy="true">_</mo></munder>`;
      case "overbrace": this.limits = true; return `<mover>${this.argument()}<mo stretchy="true">⏞</mo></mover>`;
      case "underbrace": this.limits = true; return `<munder>${this.argument()}<mo stretchy="true">⏟</mo></munder>`;
      case "overset": case "stackrel": { const over = this.argument(); return `<mover>${this.argument()}${over}</mover>`; }
      case "underset": { const under = this.argument(); return `<munder>${this.argument()}${under}</munder>`; }
      case "xrightarrow": case "xleftarrow": {
        this.optional();
        return `<mover><mo stretchy="true">${name === "xrightarrow" ? "→" : "←"}</mo>${this.argument()}</mover>`;
      }
      case "operatorname": case "operatorname*": this.limits = name.endsWith("*"); return this.operatorName(this.raw());
      case "mod": case "pmod": case "bmod": {
        if (name === "bmod") return "<mo>mod</mo>";
        const n = this.argument();
        return name === "pmod" ? `<mrow><mspace width="1em"></mspace><mo stretchy="false">(</mo><mi>mod</mi><mspace width="0.333em"></mspace>${n}<mo stretchy="false">)</mo></mrow>` : `<mrow><mi>mod</mi><mspace width="0.333em"></mspace>${n}</mrow>`;
      }
      case "not": { const next = this.argument(); return next.replace(/(<m[oi][^>]*>)([^<]+)(<\/m[oi]>)/, "$1$2\u0338$3"); }
      case "textcolor": this.raw(); return this.argument();
      case "boxed": case "ensuremath": case "mathop": case "mathbin": case "mathrel": case "mathord": case "mathopen": case "mathclose": return this.argument();
      case "substack": return this.table(this.raw(), { align: "center" });
      case "left": return this.fenced();
      case "right": this.delimiter(); return "";
      case "begin": return this.environment();
      case "end": this.raw(); return "";
      default:
        this.unknown.add(name);
        return `<mtext class="unknown">\\${esc(name)}</mtext>`;
    }
  }

  operatorName(raw) {
    return `<mi mathvariant="normal">${esc(raw.replace(/\\[,;: ]|~/g, "\u2009").replace(/\\(?:mathrm|text|rm)\b|[{}]/g, "").replace(/\\/g, "").trim())}</mi>`;
  }

  fenced() {
    const open = this.delimiter();
    const inside = this.row(() => this.text[this.at] === "\\" && this.peekCommand() === "right");
    let close = "";
    if (this.at < this.text.length) { this.command(); close = this.delimiter(); }
    return fence(open, inside, close);
  }

  environment() {
    const name = this.raw().trim();
    const plain = name.replace(/\*$/, "");
    if (plain === "array" || plain === "alignat" || plain === "alignedat") { this.optional(); this.raw(); }
    else if (plain === "aligned" || plain === "gathered") this.optional();
    // Its own end, past those of the same name inside it.
    const marker = /\\(begin|end)\s*\{([^}]*)\}/g;
    marker.lastIndex = this.at;
    let depth = 1;
    let end = this.text.length;
    let after = end;
    let m;
    while ((m = marker.exec(this.text))) {
      if (m[2].trim() !== name) continue;
      depth += m[1] === "begin" ? 1 : -1;
      if (!depth) { end = m.index; after = marker.lastIndex; break; }
    }
    const body = this.text.slice(this.at, end);
    this.at = after;
    const fences = FENCES[plain];
    if (fences) {
      return fence(fences[0], this.table(body, { align: /cases/.test(plain) ? "left" : "center" }), fences[1]);
    }
    if (ALIGNED.has(plain)) return this.table(body, { align: "aligned", display: true });
    if (STACKED.has(plain)) return this.table(body, { align: "center", display: true });
    this.unknown.add(name);
    return `<mtext class="unknown">${esc(name)}</mtext>`;
  }

  table(body, { align, display = false }) {
    const rows = splitRows(body);
    return `<mtable${display ? ' displaystyle="true"' : ""} class="${align}">${rows.map((cells) =>
      `<mtr>${cells.map((cell) => `<mtd>${this.inner(cell)}</mtd>`).join("")}</mtr>`).join("")}</mtable>`;
  }
}

function fence(open, inside, close) {
  const side = (c, form) => (c ? `<mo fence="true" stretchy="true" form="${form}">${esc(c)}</mo>` : "");
  return `<mrow>${side(open, "prefix")}${inside}${side(close, "postfix")}</mrow>`;
}

/** An alignment's cells, by & and \\ outside groups and inner environments. */
function splitRows(body) {
  const rows = [[]];
  let from = 0;
  let depth = 0;
  const cell = (to) => rows.at(-1).push(body.slice(from, to));
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "%") { const end = body.indexOf("\n", i); if (end === -1) break; i = end; continue; }
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === "&" && depth === 0) { cell(i); from = i + 1; }
    else if (c === "\\") {
      if (body.startsWith("begin", i + 1)) depth++;
      else if (body.startsWith("end", i + 1) && /^end\s*\{/.test(body.slice(i + 1))) depth--;
      else if (body[i + 1] === "\\" && depth === 0) {
        cell(i);
        const rest = /^\\\\\*?\s*(?:\[[^\]]*\])?/.exec(body.slice(i))[0];
        i += rest.length - 1;
        from = i + 1;
        rows.push([]);
        continue;
      }
      i++;
    }
  }
  cell(body.length);
  if (rows.at(-1).every((text) => !text.replace(/\\(?:hline|bottomrule)\b/g, "").trim())) rows.pop();
  return rows.map((cells) => cells.map((text) => text.replace(/\\(?:hline|toprule|midrule|bottomrule)\b/g, "")));
}

/**
 * A formula's markup and the commands it does not know.
 * @param {string} content what stands between the math delimiters
 * @param {{display?: boolean, env?: string|null, macros?: Map}} [options]
 *   `env`: the math environment it is the body of (mathRanges())
 * @returns {{markup: string, unknown: string[]}}
 */
export function toMathML(content, { display = false, env = null, macros = new Map() } = {}) {
  const plain = env ? env.replace(/\*$/, "") : null;
  const text = plain && (ALIGNED.has(plain) || STACKED.has(plain)) ? `\\begin{${env}}${content}\\end{${env}}` : content;
  const parser = new Parser(text, macros);
  parser.display = display;
  const row = parser.row(() => false);
  return {
    markup: `<math${display ? ' display="block"' : ""}>${row}</math>`,
    unknown: [...parser.unknown]
  };
}
