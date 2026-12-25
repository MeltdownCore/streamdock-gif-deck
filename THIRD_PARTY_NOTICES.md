# Third-party notices

GIF Deck's runtime bundle contains one third-party component. Everything else
in the plugin (WebSocket client, PNG writer, GIF compositing and tiling engine,
settings panel, artwork and demo animation) was written for this project.

## omggif 1.0.10

Used for GIF decoding and bundled into `plugin/index.js`.

- Project: https://github.com/deanm/omggif
- Author: Dean McNamee <dean@gmail.com>
- License: MIT

```text
(c) Dean McNamee <dean@gmail.com>, 2013.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to
deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
IN THE SOFTWARE.
```

## Development tools (not included in the plugin)

- **Bun** bundles the backend at build time.
- **Python + Pillow** generate the icons, splash tiles, demo GIF and preview images during development. The generated images are original artwork for this project.
- **Node.js** runs the build preview and the self-test.
- The demo artwork was drawn with the Segoe UI font available on Windows; no font files are distributed with the plugin.
