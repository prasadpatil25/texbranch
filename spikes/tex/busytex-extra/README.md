# BusyTeX extra files

The BusyTeX data packs that `node spikes/tex/busytex.mjs` downloads are TeX
Live 2026 scheme-basic plus `collection-latex`, `latexrecommended`,
`latexextra`, `luatex`, `xetex`, `fontsrecommended` and `fontutils`. They do not
carry `collection-publishers` or `collection-science`, and they omit Lato from
`collection-fontsextra`, so the sample IEEE paper (`texs/fqdoa`) and the resume
(`texs/resume`) need files the packs do not have:

- `IEEEtran.cls` (IEEEtran 2015/08/26 v1.8b)
- `algorithm2e.sty` (algorithm2e 5.2)
- Lato (`lato.sty`, fonts, maps and encodings)

The packs do carry Font Awesome 5, but the extra pack includes the machine's
copy so the resume uses the same version both lanes do.

All were extracted from the served TeX image (`spikes/tex/image/tex-disk.img`,
TeX Live 2024 on Alpine), the versions the machine engine compiles with. The
two single files are copied into `spikes/tex/image/busytex/extra/`; the font
packages come from the tracked `spikes/tex/extras/` APKs and are flattened
into `extra/texmf.tar.gz` by the prepare script. They are injected into the
BusyTeX project only when the project itself does not already contain a file of
that name.

The two single files are distributed under the LaTeX Project Public License,
version 1.3 or later; the notices are in the files. The Lato and Font Awesome 5
packages combine LPPL code with SIL Open Font License fonts, and their licence
files travel with the APKs and in `texmf.tar.gz`. They are kept here, not in
`vendor/`, because they are inputs to the TeX spike pipeline, not a general
dependency.
