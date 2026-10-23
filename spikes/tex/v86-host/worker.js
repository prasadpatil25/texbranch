// The bench's Worker host: the same workload, with v86 off the page's thread.
// Classic, because libv86.js is a script that sets self.V86 under
// importScripts; the ES modules come in by dynamic import.

importScripts("/vendor/v86/libv86.js");

onmessage = async ({ data: config }) => {
  try {
    const { runWorkload } = await import("./workload.js");
    const { v86Options } = await import("./options.js");
    const result = await runWorkload({
      V86: self.V86, v86Options: v86Options(config), passes: config.passes,
      log: (line) => postMessage({ log: line })
    });
    postMessage({ result });
  } catch (err) {
    postMessage({ error: err.message });
  }
};
