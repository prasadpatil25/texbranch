// The projects page's "New project > From a template": small documents a new
// project can start from instead of the one-line starter.
//
// They live here as text, not as folders under texs/: most of those folders
// are not tracked, several are someone's own papers or CV, and a template has
// to be in every checkout. Each one sticks to what a stock TeX Live carries
// (the classes, amsmath, graphicx, hyperref, TikZ, beamer's own themes) and
// draws its figure with TikZ, so it compiles on the machine and in the tab
// with nothing to fetch, and carries no image file of anyone's.

const article = {
  id: "article",
  title: "Article",
  description: "A paper with an abstract, sections, an equation, a figure and a bibliography.",
  main: "main.tex",
  files: {
    "main.tex": String.raw`\documentclass[11pt,a4paper]{article}
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage{amsmath, amssymb}
\usepackage{graphicx}
\usepackage{tikz}
\usepackage[margin=2.5cm]{geometry}
\usepackage{hyperref}

\title{The Title of Your Article}
\author{Your Name \\ \small Your Institution}
\date{\today}

\begin{document}
\maketitle

\begin{abstract}
One paragraph that says what the article is about, what was done, and what was found.
\end{abstract}

\section{Introduction}
\label{sec:intro}
Start here. Cite earlier work like this \cite{knuth1984}, and point to a later
section like this: Section~\ref{sec:results}.

\section{Method}
An equation, numbered so it can be referred to:
\begin{equation}
  \label{eq:energy}
  E = m c^2 .
\end{equation}
Equation~\eqref{eq:energy} is referred to by its label.

\section{Results}
\label{sec:results}
Figure~\ref{fig:sketch} is drawn with TikZ, so it needs no image file.

\begin{figure}[h]
  \centering
  \begin{tikzpicture}
    \draw[->] (0,0) -- (4.2,0) node[right] {$x$};
    \draw[->] (0,0) -- (0,3.2) node[above] {$y$};
    \draw[thick, blue] (0,0.3) .. controls (1.5,3) and (2.5,0.5) .. (4,2.6);
  \end{tikzpicture}
  \caption{A sketch of the result.}
  \label{fig:sketch}
\end{figure}

\section{Conclusion}
What the reader should take away.

\bibliographystyle{plain}
\bibliography{references}

\end{document}
`,
    "references.bib": String.raw`@book{knuth1984,
  author    = {Donald E. Knuth},
  title     = {The {\TeX}book},
  publisher = {Addison-Wesley},
  year      = {1984}
}
`
  }
};

const report = {
  id: "report",
  title: "Report or thesis",
  description: "A report with a title page, a table of contents and one file per chapter.",
  main: "main.tex",
  files: {
    "main.tex": String.raw`\documentclass[11pt,a4paper,oneside]{report}
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage{amsmath}
\usepackage{graphicx}
\usepackage[margin=2.5cm]{geometry}
\usepackage{hyperref}

\title{The Title of Your Report}
\author{Your Name}
\date{\today}

\begin{document}
\maketitle
\tableofcontents

% One file per chapter, under chapters/. \include starts each on a new page.
\include{chapters/introduction}
\include{chapters/background}
\include{chapters/conclusion}

\end{document}
`,
    "chapters/introduction.tex": String.raw`\chapter{Introduction}
\label{chap:intro}
What the report is about, and how it is organised: Chapter~\ref{chap:background}
gives the background and Chapter~\ref{chap:conclusion} concludes.
`,
    "chapters/background.tex": String.raw`\chapter{Background}
\label{chap:background}
\section{Earlier work}
What others have done.

\section{Definitions}
\begin{equation}
  f(x) = \sum_{k=0}^{\infty} \frac{x^k}{k!}
\end{equation}
`,
    "chapters/conclusion.tex": String.raw`\chapter{Conclusion}
\label{chap:conclusion}
What was found, and what is left to do.
`
  }
};

const presentation = {
  id: "presentation",
  title: "Presentation",
  description: "Beamer slides with a title slide, an outline, columns and a TikZ figure.",
  main: "main.tex",
  files: {
    "main.tex": String.raw`\documentclass[aspectratio=169]{beamer}
\usetheme{Madrid}
\usepackage{tikz}

\title{The Title of Your Talk}
\author{Your Name}
\institute{Your Institution}
\date{\today}

\begin{document}

\begin{frame}
  \titlepage
\end{frame}

\begin{frame}{Outline}
  \tableofcontents
\end{frame}

\section{Motivation}
\begin{frame}{Why this matters}
  \begin{itemize}
    \item The first point
    \item The second point, shown on the next click \pause
    \item The third point
  \end{itemize}
\end{frame}

\section{Results}
\begin{frame}{Two columns}
  \begin{columns}
    \column{0.5\textwidth}
      Text on the left.
    \column{0.5\textwidth}
      \begin{tikzpicture}
        \draw[fill=blue!20] (0,0) rectangle (2,1.5);
        \draw[fill=red!20] (2.4,0) rectangle (4,2.5);
      \end{tikzpicture}
  \end{columns}
\end{frame}

\begin{frame}{Summary}
  \begin{block}{Take-away}
    One sentence the audience should remember.
  \end{block}
\end{frame}

\end{document}
`
  }
};

const letter = {
  id: "letter",
  title: "Letter",
  description: "A formal letter with addresses, an opening and a closing.",
  main: "main.tex",
  files: {
    "main.tex": String.raw`\documentclass[11pt,a4paper]{letter}
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}

\signature{Your Name}
\address{Your Street 1 \\ 12345 Your Town}

\begin{document}

\begin{letter}{Recipient Name \\ Their Street 2 \\ 67890 Their Town}

\opening{Dear Recipient,}

The first paragraph says why you are writing.

The second paragraph gives the details.

\closing{Yours sincerely,}

\end{letter}

\end{document}
`
  }
};

const cv = {
  id: "cv",
  title: "CV",
  description: "A one-page curriculum vitae with sections for education, experience and skills.",
  main: "main.tex",
  files: {
    "main.tex": String.raw`\documentclass[10pt,a4paper]{article}
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage[margin=2cm]{geometry}
\usepackage{enumitem}
\usepackage{hyperref}
\usepackage{titlesec}

\pagestyle{empty}
\setlength{\parindent}{0pt}
\titleformat{\section}{\large\bfseries}{}{0pt}{}[\titlerule]
\newcommand{\entry}[3]{\textbf{#1} \hfill #2 \\ #3 \par\medskip}

\begin{document}

{\LARGE\bfseries Your Name} \\[2pt]
Your Town \quad | \quad \href{mailto:you@example.org}{you@example.org} \quad | \quad +00 000 000 000

\section{Education}
\entry{Degree, University}{2020 -- 2024}{Thesis: the title of your thesis.}

\section{Experience}
\entry{Role, Organisation}{2024 -- now}{%
  \begin{itemize}[leftmargin=*, nosep]
    \item What you did, and what came of it.
    \item Another thing you did.
  \end{itemize}}

\section{Skills}
\begin{itemize}[leftmargin=*, nosep]
  \item Languages: \dots
  \item Tools: \dots
\end{itemize}

\end{document}
`
  }
};

export const TEMPLATES = [article, report, presentation, letter, cv];

/**
 * A template's files as a project's first files.
 * @returns {{main: string, files: Array<{path: string, bytes: Uint8Array}>}}
 */
export function templateFiles(id) {
  const template = TEMPLATES.find((t) => t.id === id);
  if (!template) throw new Error(`there is no template called ${id}`);
  const encoder = new TextEncoder();
  return {
    main: template.main,
    files: Object.entries(template.files).map(([path, text]) => ({ path, bytes: encoder.encode(text) }))
  };
}
