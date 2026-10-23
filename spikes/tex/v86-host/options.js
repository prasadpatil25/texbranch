// The machine the bench restores in Chrome, page and Worker alike: the page's
// bootOptions with the disk streamed from the raw image and the saved state
// in place of the kernel, as app/tex.js builds it (minus the zstd parts,
// which are a transport and would only add fetch noise to a CPU timing).

import { bootOptions } from "../../../app/guest-image.js";

export function v86Options({ image, state, bytes, ramMb, chunkSize }) {
  const options = {
    ...bootOptions({ root: "", bios: "/spike-c/bios" }),
    memory_size: ramMb * 1024 * 1024,
    hda: { url: image, size: bytes, async: true, fixed_chunk_size: chunkSize },
    initial_state: { url: state }
  };
  delete options.bzimage;
  delete options.initrd;
  return options;
}
