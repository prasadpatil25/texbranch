// A TeX Live container unpacked off the page's thread: the xz of a font
// package is seconds of work (Lato's 11.8 MB, 1,834 files, 7 s measured in
// Node), and on the page's thread the editor would freeze for it. The
// answer's buffers are transferred, not copied.

import { containerFilesInPage } from "./archive.js";

self.onmessage = ({ data }) => {
  try {
    const files = containerFilesInPage(new Uint8Array(data.bytes));
    const entries = [...files].map(([name, bytes]) => [name, bytes]);
    self.postMessage({ id: data.id, entries }, entries.map(([, bytes]) => bytes.buffer));
  } catch (err) {
    self.postMessage({ id: data.id, error: err.message });
  }
};
